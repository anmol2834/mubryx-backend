import {
  Injectable,
  Inject,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RealtimeService } from '../../realtime/services/realtime.service';
import { REALTIME_EVENTS } from '../../realtime/constants/realtime-events.constant';
import { BookingStatus, BookingSparePart, ApplianceCategory, Prisma } from '../../generated/prisma/client';
import { BookingPartsPricingService } from '../booking/booking-parts-pricing.service';
import { PartCatalogService } from '../parts-catalog/part-catalog.service';
import {
  BILLABLE_BOOKING_PART,
  checkIdempotencyKey,
  checkQuantity,
  checkUnit,
  lineTotalOf,
  sumBilled,
  usageError,
} from '../parts-catalog/part-usage.util';
import { WalletService } from '../wallet/wallet.service';
import { NotificationsService } from '../notifications/notifications.service';
import {
  STORAGE_PROVIDER,
  StorageProvider,
} from '../../infrastructure/storage/storage.provider';
import { calculateHaversineDistanceKm } from '../../common/utils/distance.util';
import * as crypto from 'crypto';

import { InvoiceService } from '../booking/invoice.service';
import { withdrawDispatchOffers } from '../booking/offer-withdrawal.util';
import { RedisService } from '../../infrastructure/redis/redis.service';

import { signInvoicePath } from '../../common/security/signed-url.util';
import { resolveStoredMediaUrl } from '../../infrastructure/storage/media-key.util';
@Injectable()
export class TechnicianBookingService {
  private readonly logger = new Logger(TechnicianBookingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtimeService: RealtimeService,
    private readonly walletService: WalletService,
    private readonly notificationsService: NotificationsService,
    private readonly invoiceService: InvoiceService,
    private readonly redis: RedisService,
    @Inject(STORAGE_PROVIDER) private readonly storageProvider: StorageProvider,
    private readonly partCatalog: PartCatalogService,
    private readonly partsPricing: BookingPartsPricingService,
  ) {}

  private async getTechnicianProfile(userId: string) {
    const cacheKey = `tech:profile:${userId}`;
    const cached = await this.redis.get(cacheKey).catch(() => null);
    if (cached) {
      try {
        return JSON.parse(cached);
      } catch {}
    }

    const technician = await this.prisma.technicianProfile.findUnique({
      where: { userId },
      include: { user: true },
    });
    if (!technician) {
      throw new ForbiddenException('Technician profile not found');
    }

    await this.redis
      .set(cacheKey, JSON.stringify(technician), 300)
      .catch(() => {});
    return technician;
  }

  async getTechnicianBookings(userId: string, tab?: 'active' | 'completed') {
    const technician = await this.getTechnicianProfile(userId);

    let statusFilter: any = {};
    if (tab === 'active') {
      statusFilter = {
        in: [
          'TECHNICIAN_ASSIGNED',
          'TECHNICIAN_ACCEPTED',
          'TECHNICIAN_ON_THE_WAY',
          'TECHNICIAN_ARRIVED',
          'SERVICE_STARTED',
          'PAYMENT_PENDING',
        ],
      };
    } else if (tab === 'completed') {
      statusFilter = {
        in: ['SERVICE_COMPLETED', 'COMPLETED', 'CANCELLED', 'FAILED'],
      };
    }

    const bookings = await this.prisma.booking.findMany({
      where: {
        OR: [
          { technicianId: technician.id },
          { items: { some: { technicianId: technician.id } } },
        ],
        ...(Object.keys(statusFilter).length > 0
          ? { status: statusFilter }
          : {}),
      },
      include: {
        customer: true,
        address: true,
        items: { include: { service: true } },
      },
      orderBy: { scheduledAt: 'asc' },
    });

    return bookings.map((booking) => {
      const bLat = booking.serviceLatitude ?? booking.address?.latitude ?? null;
      const bLng =
        booking.serviceLongitude ?? booking.address?.longitude ?? null;
      const distanceKm = calculateHaversineDistanceKm(
        technician.latitude,
        technician.longitude,
        bLat,
        bLng,
      );
      return {
        ...booking,
        otp: null, // Strictly hidden from technicians
        happyCode:
          booking.status === 'SERVICE_COMPLETED' || booking.status === 'COMPLETED'
            ? booking.happyCode
            : null,
        distanceKm,
      };
    });
  }

  async getTechnicianBookingById(userId: string, bookingId: string) {
    const technician = await this.getTechnicianProfile(userId);

    const cacheKey = `booking:tech-detail:${bookingId}`;
    const cached = await this.redis.get(cacheKey).catch(() => null);
    if (cached) {
      try {
        const parsed = JSON.parse(cached);
        const hasAccess =
          parsed.technicianId === technician.id ||
          parsed.items?.some(
            (item: any) => item.technicianId === technician.id,
          );
        if (hasAccess) {
          return this.withMine(parsed, technician.id);
        }
      } catch {}
    }

    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        customer: true,
        address: true,
        review: true,
        items: {
          include: {
            service: {
              include: {
                Category: true,
              },
            },
          },
        },
        statusHistory: { orderBy: { createdAt: 'asc' } },
        spareParts: { where: { removedAt: null }, orderBy: { createdAt: 'asc' } },
      },
    });

    if (!booking) {
      throw new NotFoundException('Booking not found');
    }

    const hasAccess =
      booking.technicianId === technician.id ||
      booking.items?.some((item: any) => item.technicianId === technician.id);

    if (!hasAccess) {
      throw new ForbiddenException('You do not have access to this booking');
    }

    const bLat = booking.serviceLatitude ?? booking.address?.latitude ?? null;
    const bLng = booking.serviceLongitude ?? booking.address?.longitude ?? null;
    const distanceKm = calculateHaversineDistanceKm(
      technician.latitude,
      technician.longitude,
      bLat,
      bLng,
    );

    const enrichedItems = (booking.items || []).map((item: any) => {
      const canonicalApplianceCategory = this.resolveApplianceCategory(item);
      const isAppliance = canonicalApplianceCategory !== null;

      return {
        ...item,
        canonicalApplianceCategory,
        isAppliance,
        diagnosticStatus: 'NOT_RECORDED',
        diagnostic: null,
      };
    });

    const isReviewReq = await this.redis
      .get(`booking:review_requested:${bookingId}`)
      .catch(() => null);
    const hasReviewed = Boolean(booking.review);
    const canSeeHappyCode =
      booking.status === 'SERVICE_COMPLETED' ||
      booking.status === 'COMPLETED';

    const enrichedBooking = {
      ...booking,
      otp: null, // Strictly hidden from technicians; customer must verbally provide it
      happyCode: canSeeHappyCode ? booking.happyCode : null,
      reviewRequested: Boolean(isReviewReq === 'true') && !hasReviewed,
      isReviewSubmitted: hasReviewed,
      items: enrichedItems,
      distanceKm,
    };

    await this.redis
      .set(cacheKey, JSON.stringify(enrichedBooking), 30)
      .catch(() => {});

    return this.withMine(enrichedBooking, technician.id);
  }

  /** Marks the items the caller holds; the cache is shared, so this is per request. */
  private withMine<T extends { items?: any[] }>(booking: T, technicianId: string): T {
    return {
      ...booking,
      items: (booking.items ?? []).map((i: any) => ({ ...i, isMine: i.technicianId === technicianId })),
    };
  }

  private resolveApplianceCategory(item: any): ApplianceCategory | null {
    const service = item.service;
    const category = service?.Category;
    const rawText = `${item.serviceTitleSnapshot || ''} ${item.categoryNameSnapshot || ''} ${category?.name || ''} ${category?.slug || ''} ${service?.title || ''}`.toLowerCase();

    if (
      rawText.includes('air conditioner') ||
      rawText.includes('ac ') ||
      rawText.includes('split ac') ||
      rawText.includes('window ac') ||
      category?.slug?.includes('ac') ||
      category?.slug?.includes('air-conditioner')
    ) {
      return ApplianceCategory.AIR_CONDITIONER;
    }
    if (
      rawText.includes('washing machine') ||
      rawText.includes('washer') ||
      category?.slug?.includes('washing-machine')
    ) {
      return ApplianceCategory.WASHING_MACHINE;
    }
    if (
      rawText.includes('refrigerator') ||
      rawText.includes('fridge') ||
      category?.slug?.includes('refrigerator')
    ) {
      return ApplianceCategory.REFRIGERATOR;
    }
    if (
      rawText.includes('water purifier') ||
      rawText.includes('ro ') ||
      rawText.includes('ro service') ||
      category?.slug?.includes('water-purifier') ||
      category?.slug?.includes('ro')
    ) {
      return ApplianceCategory.WATER_PURIFIER;
    }
    if (
      rawText.includes('geyser') ||
      rawText.includes('water heater') ||
      category?.slug?.includes('geyser')
    ) {
      return ApplianceCategory.GEYSER;
    }
    if (
      rawText.includes('microwave') ||
      rawText.includes('oven') ||
      category?.slug?.includes('microwave')
    ) {
      return ApplianceCategory.MICROWAVE_OVEN;
    }
    if (category?.placement === 'APPLIANCE') {
      return ApplianceCategory.OTHER;
    }
    return null;
  }

  private resolveDiagnosticStatus(
    diagnostic: any,
  ): 'CONFIRMED' | 'PENDING_VERIFICATION' | 'DRAFT' | 'NOT_RECORDED' {
    if (!diagnostic) return 'NOT_RECORDED';
    if (diagnostic.dataQualityStatus === 'COMPLETE') {
      return 'CONFIRMED';
    }
    if (diagnostic.dataQualityStatus === 'PENDING_VERIFICATION') {
      return 'PENDING_VERIFICATION';
    }
    if (diagnostic.dataQualityStatus === 'INCOMPLETE') {
      return 'DRAFT';
    }
    return 'NOT_RECORDED';
  }

  async updateBookingStatus(
    userId: string,
    bookingId: string,
    nextStatus: BookingStatus,
    otp?: string,
  ) {
    const technician = await this.getTechnicianProfile(userId);

    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: { items: true, review: { select: { id: true } } },
    });

    const isAssigned =
      booking &&
      (booking.technicianId === technician.id ||
        booking.items?.some((i: any) => i.technicianId === technician.id));
    if (!booking || !isAssigned) {
      throw new ForbiddenException('You do not have access to this booking');
    }

    // Terminal state protection: cannot transition already completed or cancelled bookings
    if (
      booking.status === 'SERVICE_COMPLETED' ||
      booking.status === 'COMPLETED' ||
      booking.status === 'CANCELLED'
    ) {
      throw new ConflictException(
        `Cannot transition booking in terminal status: ${booking.status}`,
      );
    }

    // Idempotency: if already in the target status (for in-flight transitions), just return the booking
    if (booking.status === nextStatus) {
      return booking;
    }

    const VALID_TECHNICIAN_TRANSITIONS: Record<string, string[]> = {
      PARTIALLY_ASSIGNED: ['TECHNICIAN_ON_THE_WAY', 'CANCELLED'],
      TECHNICIAN_ASSIGNED: ['TECHNICIAN_ON_THE_WAY', 'CANCELLED'],
      TECHNICIAN_ACCEPTED: ['TECHNICIAN_ON_THE_WAY', 'CANCELLED'],
      TECHNICIAN_ON_THE_WAY: ['TECHNICIAN_ARRIVED', 'CANCELLED'],
      TECHNICIAN_ARRIVED: ['SERVICE_STARTED', 'CANCELLED'],
      SERVICE_STARTED: ['SERVICE_COMPLETED', 'COMPLETED'],
      SERVICE_COMPLETED: [],
      COMPLETED: [],
      CANCELLED: [],
    };

    const allowedNext = VALID_TECHNICIAN_TRANSITIONS[booking.status];
    if (!allowedNext || !allowedNext.includes(nextStatus)) {
      throw new ConflictException(
        `Invalid status transition from ${booking.status} to ${nextStatus}. Operations must follow the authorized lifecycle sequence.`,
      );
    }

    if (nextStatus === 'SERVICE_STARTED') {
      if (booking.status !== 'TECHNICIAN_ARRIVED') {
        throw new ConflictException(
          'Technician must mark arrival before starting service',
        );
      }
      if (!otp) {
        throw new BadRequestException('OTP is required to start service');
      }
      // Strict backend validation against the actual OTP stored in the DB.
      if (!booking.otp || otp !== booking.otp) {
        throw new BadRequestException(
          'Invalid OTP. Please ask the customer for the 4-digit code.',
        );
      }
    }

    if (nextStatus === 'SERVICE_COMPLETED' || nextStatus === 'COMPLETED') {
      if (booking.status !== 'SERVICE_STARTED') {
        throw new ConflictException(
          'Service must be started before it can be completed',
        );
      }
      const hasReview =
        Boolean((booking as any).review) ||
        Boolean(
          await this.prisma.review.findUnique({ where: { bookingId } }),
        );
      if (!hasReview) {
        throw new BadRequestException(
          'Customer has not submitted a review yet. The Happy Code will be generated after customer submits their review.',
        );
      }
      if (!booking.happyCode) {
        throw new BadRequestException(
          'Customer has not submitted a review yet. The Happy Code will be generated after customer submits their review.',
        );
      }
      if (!otp) {
        throw new BadRequestException(
          'Happy Code is required to complete service',
        );
      }
      if (otp !== booking.happyCode) {
        throw new BadRequestException(
          'Invalid Happy Code. Please ask the customer for the 4-digit code shown on their review modal.',
        );
      }
    }

    const updatedBooking = await this.prisma.$transaction(
      async (tx) => {
        const updatedCount = await tx.booking.updateMany({
          where: { id: bookingId, status: booking.status },
          data: {
            status: nextStatus,
            ...(nextStatus === 'SERVICE_STARTED'
              ? { startedAt: new Date() }
              : {}),
            ...(nextStatus === 'SERVICE_COMPLETED' || nextStatus === 'COMPLETED'
              ? { completedAt: new Date() }
              : {}),
            ...(nextStatus === 'CANCELLED'
              ? {
                  cancelledAt: new Date(),
                  cancellationReason: 'Cancelled by technician',
                }
              : {}),
          },
        });

        if (!updatedCount || updatedCount.count === 0) {
          const checkBooking = await tx.booking.findUnique({
            where: { id: bookingId },
          });
          if (checkBooking && checkBooking.status === nextStatus) {
            return checkBooking;
          }
          throw new ConflictException(
            'Booking status was already changed by another request',
          );
        }

        // Synchronize booking items assigned to this technician
        if (tx.bookingItem) {
          await tx.bookingItem.updateMany({
            where: {
              bookingId,
              ...(nextStatus === 'CANCELLED' ? {} : { technicianId: technician.id }),
            },
            data: {
              status: nextStatus as any,
              ...(nextStatus === 'SERVICE_STARTED' ? { startedAt: new Date() } : {}),
              ...(nextStatus === 'SERVICE_COMPLETED' || nextStatus === 'COMPLETED'
                ? { completedAt: new Date() }
                : {}),
              ...(nextStatus === 'CANCELLED'
                ? {
                    cancelledAt: new Date(),
                    cancellationReason: 'Cancelled by technician',
                  }
                : {}),
            },
          });
        }

        if (nextStatus === 'CANCELLED' && (tx as any).bookingDispatch?.updateMany) {
          await (tx as any).bookingDispatch.updateMany({
            where: { bookingId, status: { in: ['OFFERED', 'VIEWED'] } },
            data: { status: 'SUPERSEDED' },
          });
        }

        const isCompleting =
          nextStatus === 'SERVICE_COMPLETED' || nextStatus === 'COMPLETED';
        const b = await tx.booking.findUnique({
          where: { id: bookingId },
          ...(isCompleting
            ? {
                include: {
                  spareParts: { where: BILLABLE_BOOKING_PART },
                  extraCharges: {
                    where: {
                      status: { in: ['APPROVED', 'POSTED_TO_INVOICE'] },
                      payer: 'CUSTOMER',
                    },
                  },
                },
              }
            : {}),
        });
        if (!b) throw new ConflictException('Booking not found after update');

        // Handle Financial Settlement Atomically
        if (isCompleting) {
          const fullBooking = b as any;

          const sparePartsTotal = sumBilled(fullBooking?.spareParts);
          const customerExtraChargesTotal =
            fullBooking?.extraCharges?.reduce(
              (sum: number, c: any) => sum + c.taxableAmount,
              0,
            ) || 0;
          const commissionableAmount =
            Math.round(
              (b.subtotal + sparePartsTotal + customerExtraChargesTotal) * 100,
            ) / 100;

          const companyCommission =
            Math.round(commissionableAmount * 0.2 * 100) / 100;
          const technicianEarnings =
            Math.round((commissionableAmount - companyCommission) * 100) / 100;

          // Add technician earnings directly to available balance
          await this.walletService.addEarning(
            technician.id,
            technicianEarnings,
            bookingId,
            tx,
          );

          // Save GST (tax) and company commission to the Admin Wallet separately
          await this.walletService.addAdminSettlement(
            companyCommission,
            b.tax,
            bookingId,
            tx,
          );
        }

        await tx.bookingStatusHistory.create({
          data: {
            bookingId,
            fromStatus: booking.status,
            toStatus: nextStatus,
            changedBy: userId,
            changedByType: 'TECHNICIAN',
            reason: `Technician updated status to ${nextStatus}`,
          },
        });

        return b;
      },
      { maxWait: 10000, timeout: 30000 },
    );

    this.redis.del(`booking:tech-detail:${bookingId}`).catch(() => {});
    this.redis.del(`technician:profile:${userId}`).catch(() => {});
    this.redis.del(`technician:performance:${userId}`).catch(() => {});
    this.redis.del(`technician:p0:${userId}`).catch(() => {});
    if (booking.customerId) {
      this.redis.del(`booking:customer:${booking.customerId}:all`).catch(() => {});
      this.redis.del(`booking:customer:${booking.customerId}:upcoming`).catch(() => {});
      this.redis.del(`booking:customer:${booking.customerId}:completed`).catch(() => {});
      this.redis.del(`booking:customer:${booking.customerId}:detail:${bookingId}`).catch(() => {});
    }

    // Auto-generate legal PDF invoice asynchronously via BullMQ on service completion
    if (nextStatus === 'SERVICE_COMPLETED' || nextStatus === 'COMPLETED') {
      this.redis.del(`booking:review_requested:${bookingId}`).catch(() => {});
      this.invoiceService
        .queueInvoiceGeneration(bookingId)
        .catch((invoiceErr: any) => {
          this.logger.error(
            `Failed to queue PDF invoice for booking ${bookingId}:`,
            invoiceErr,
          );
        });
    }

    const techName = technician.user?.name || 'Your technician';
    const signedPhoto = await resolveStoredMediaUrl(this.storageProvider, technician.profilePhoto);

    let signedInvoiceUrl: string | null = (updatedBooking as any)?.invoiceUrl || null;
    const isInvoiceEligible = [
      'SERVICE_COMPLETED',
      'PAYMENT_PENDING',
      'COMPLETED',
    ].includes(nextStatus);

    if (signedInvoiceUrl || isInvoiceEligible) {
      signedInvoiceUrl = signInvoicePath(bookingId);
    }

    const canExposeHappyCode =
      nextStatus === 'SERVICE_COMPLETED' ||
      nextStatus === 'COMPLETED';

    const isServiceFinished = [
      'SERVICE_COMPLETED',
      'PAYMENT_PENDING',
      'COMPLETED',
      'CANCELLED',
      'FAILED',
    ].includes(nextStatus);

    const techBroadcastPhone = isServiceFinished
      ? null
      : (technician as any).contact ||
        technician.user?.phone ||
        (technician as any).phone ||
        null;

    const bLat = booking.serviceLatitude ?? null;
    const bLng = booking.serviceLongitude ?? null;
    const computedDistKm =
      typeof technician.latitude === 'number' &&
      typeof technician.longitude === 'number' &&
      typeof bLat === 'number' &&
      typeof bLng === 'number'
        ? calculateHaversineDistanceKm(technician.latitude, technician.longitude, bLat, bLng)
        : null;
    const etaMins =
      computedDistKm !== null && Number.isFinite(computedDistKm)
        ? Math.max(5, Math.round(computedDistKm * 3) + 5)
        : null;

    const eventPayload = {
      bookingId,
      bookingNumber: booking.bookingNumber,
      customerId: booking.customerId,
      technicianId: technician.id,
      status: nextStatus,
      previousStatus: booking.status,
      otp: null, // Strictly redact OTP from status update broadcasts
      happyCode: canExposeHappyCode
        ? (updatedBooking.happyCode ?? booking.happyCode ?? null)
        : null,
      invoiceNumber: (updatedBooking as any)?.invoiceNumber || null,
      invoiceUrl: signedInvoiceUrl,
      estimatedArrival: etaMins !== null ? `~${etaMins} min` : null,
      distanceKm: computedDistKm !== null ? Number(computedDistKm.toFixed(1)) : null,
      engineer: {
        id: technician.id,
        name: techName,
        photo: signedPhoto,
        profilePhoto: signedPhoto,
        phone: techBroadcastPhone,
        rating: technician.rating ? String(technician.rating) : '4.9',
        completedJobs: technician.totalRatings ?? 0,
        distance: computedDistKm !== null ? `${computedDistKm.toFixed(1)} km` : null,
        isTopRated: Number(technician.rating || 0) >= 4.7,
      },
      technician: {
        id: technician.id,
        fullName: techName,
        phone: techBroadcastPhone,
        profilePhoto: signedPhoto,
      },
      updatedAt: new Date().toISOString(),
    };

    this.realtimeService.emitBookingEvent(
      bookingId,
      REALTIME_EVENTS.BOOKING.STATUS_CHANGED,
      eventPayload,
    );

    // Also emit specific lifecycle event for pinpoint real-time reactions
    if (nextStatus === 'TECHNICIAN_ON_THE_WAY') {
      this.realtimeService.emitBookingEvent(bookingId, REALTIME_EVENTS.BOOKING.ON_THE_WAY, eventPayload);
    } else if (nextStatus === 'TECHNICIAN_ARRIVED') {
      this.realtimeService.emitBookingEvent(bookingId, REALTIME_EVENTS.BOOKING.ARRIVED, eventPayload);
    } else if (nextStatus === 'SERVICE_STARTED') {
      this.realtimeService.emitBookingEvent(bookingId, REALTIME_EVENTS.BOOKING.SERVICE_STARTED, eventPayload);
    } else if (nextStatus === 'SERVICE_COMPLETED') {
      this.realtimeService.emitBookingEvent(bookingId, REALTIME_EVENTS.BOOKING.SERVICE_COMPLETED, eventPayload);
    } else if (nextStatus === 'COMPLETED') {
      this.realtimeService.emitBookingEvent(bookingId, REALTIME_EVENTS.BOOKING.COMPLETED, eventPayload);
    } else if (nextStatus === 'CANCELLED') {
      this.realtimeService.emitBookingEvent(bookingId, REALTIME_EVENTS.BOOKING.CANCELLED, eventPayload);
      void withdrawDispatchOffers(
        this.prisma,
        this.realtimeService,
        { bookingId, reason: 'BOOKING_CANCELLED' },
        this.notificationsService,
      );
    }

    // Invalidate Redis customer cache so REST and socket stay 100% in sync
    if (booking.customerId) {
      this.redis.del(`booking:customer:${booking.customerId}:all`).catch(() => {});
      this.redis.del(`booking:customer:${booking.customerId}:upcoming`).catch(() => {});
      this.redis.del(`booking:customer:${booking.customerId}:completed`).catch(() => {});
      this.redis.del(`booking:customer:${booking.customerId}:detail:${bookingId}`).catch(() => {});
    }

    // Asynchronous non-blocking push notification to customer
    if (booking.customerId) {
      let pushTitle = 'Booking Update';
      let pushBody = `Your booking #${booking.bookingNumber} status was updated to ${nextStatus}.`;

      switch (nextStatus) {
        case 'TECHNICIAN_ON_THE_WAY':
          pushTitle = 'Technician En Route 🚗';
          pushBody = `${techName} is on the way to your address.`;
          break;
        case 'TECHNICIAN_ARRIVED':
          pushTitle = 'Technician Arrived 📍';
          pushBody = `${techName} has arrived at your location.`;
          break;
        case 'SERVICE_STARTED':
          pushTitle = 'Service Started ⚡';
          pushBody = `Your service has officially begun.`;
          break;
        case 'SERVICE_COMPLETED':
        case 'COMPLETED':
          pushTitle = 'Service Completed 🎉';
          pushBody = `Your service #${booking.bookingNumber} has been successfully completed.`;
          break;
      }

      this.notificationsService
        .sendBookingUpdate(
          booking.customerId,
          pushTitle,
          pushBody,
          {
            type: 'BOOKING_STATUS_UPDATE',
            bookingId,
            status: nextStatus,
            happyCode: updatedBooking?.happyCode,
            technicianId: technician.id,
            technicianName: techName,
          },
          'CUSTOMER',
        )
        .catch((err) => {
          this.logger.warn(
            `Failed to dispatch customer push notification: ${err?.message}`,
          );
        });
    }

    // After any terminal status transition, invalidate the technician's performance cache
    // so the UI reflects updated metrics (jobsCompleted, completionRate) in realtime
    const terminalStatuses: string[] = [
      'SERVICE_COMPLETED',
      'COMPLETED',
      'CANCELLED',
      'FAILED',
    ];
    if (terminalStatuses.includes(nextStatus)) {
      this.realtimeService.emitToTechnician(
        userId,
        REALTIME_EVENTS.TECHNICIAN.PERFORMANCE_UPDATED,
        {
          technicianId: technician.id,
          triggeredBy: 'booking_status_change',
          bookingId,
          newStatus: nextStatus,
          updatedAt: new Date().toISOString(),
        },
      );
    }

    return this.getTechnicianBookingById(userId, bookingId);
  }

  /**
   * Request review from customer when technician clicks 'End Service'.
   * Emits real-time socket event 'booking:review_requested' to customer.
   */
  async requestReview(userId: string, bookingId: string) {
    const technician = await this.getTechnicianProfile(userId);

    let booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        review: true,
        items: true,
      },
    });

    if (
      !booking ||
      (booking.technicianId !== technician.id &&
        !booking.items?.some((i: any) => i.technicianId === technician.id))
    ) {
      throw new ForbiddenException('You do not have access to this booking');
    }

    if (booking.status !== 'SERVICE_STARTED') {
      throw new BadRequestException(
        'Cannot request review unless service is in progress (SERVICE_STARTED)',
      );
    }

    // Atomic Happy Code generation if not already generated
    if (!booking.happyCode) {
      const generatedCode = crypto.randomInt(1000, 10000).toString();
      booking = await this.prisma.booking.update({
        where: { id: bookingId },
        data: { happyCode: generatedCode },
        include: {
          review: true,
          items: true,
        },
      });
    }

    if (booking.review && booking.happyCode) {
      return {
        reviewRequested: false,
        reviewAlreadySubmitted: true,
        happyCode: booking.happyCode,
        message: 'Customer has already submitted a review for this booking.',
      };
    }

    const techName =
      technician.fullName || technician.user?.name || 'Your technician';
    const signedPhoto = await resolveStoredMediaUrl(this.storageProvider, technician.profilePhoto);

    // Save review requested state in Redis and immediately invalidate customer caches
    await this.redis.set(`booking:review_requested:${bookingId}`, 'true', 86400).catch(() => {});
    if (booking.customerId) {
      await Promise.all([
        this.redis.del(`booking:customer:${booking.customerId}:all`).catch(() => {}),
        this.redis.del(`booking:customer:${booking.customerId}:upcoming`).catch(() => {}),
        this.redis.del(`booking:customer:${booking.customerId}:completed`).catch(() => {}),
        this.redis.del(`booking:customer:${booking.customerId}:detail:${bookingId}`).catch(() => {}),
      ]);
    }

    const reviewReqDistKm =
      typeof technician.latitude === 'number' &&
      typeof technician.longitude === 'number' &&
      typeof booking.serviceLatitude === 'number' &&
      typeof booking.serviceLongitude === 'number'
        ? calculateHaversineDistanceKm(
            technician.latitude,
            technician.longitude,
            booking.serviceLatitude,
            booking.serviceLongitude,
          )
        : null;

    const realTimePayload = {
      bookingId,
      bookingNumber: booking.bookingNumber,
      customerId: booking.customerId,
      technicianId: technician.id,
      status: booking.status,
      otp: null, // Strictly redact OTP from review request broadcasts
      happyCode: null, // Happy Code is strictly revealed only after customer submits review
      reviewRequested: true,
      serviceTitle: booking.items[0]?.serviceTitleSnapshot || 'Service',
      technician: {
        id: technician.id,
        fullName: techName,
        profilePhoto: signedPhoto,
        phone: (technician as any).contact || technician.user?.phone || null,
      },
      engineer: {
        id: technician.id,
        name: techName,
        photo: signedPhoto,
        profilePhoto: signedPhoto,
        phone: (technician as any).contact || technician.user?.phone || null,
        rating: technician.rating ? String(technician.rating) : '4.9',
        completedJobs: technician.totalRatings ?? 0,
        distance: reviewReqDistKm !== null ? `${reviewReqDistKm.toFixed(1)} km` : null,
        isTopRated: Number(technician.rating || 0) >= 4.7,
      },
      updatedAt: new Date().toISOString(),
    };

    // Emit real-time event to booking & customer rooms so modal opens automatically
    this.realtimeService.emitBookingEvent(
      bookingId,
      REALTIME_EVENTS.BOOKING.REVIEW_REQUESTED,
      realTimePayload,
    );

    // Asynchronous non-blocking push notification to customer
    if (booking.customerId) {
      this.notificationsService
        .sendBookingUpdate(
          booking.customerId,
          'Rate Your Experience ⭐️',
          `${techName} has finished the service! Please rate your experience to get your Happy Code.`,
          {
            type: 'REVIEW_REQUESTED',
            bookingId,
            technicianId: technician.id,
            technicianName: techName,
          },
          'CUSTOMER',
        )
        .catch((err) => {
          this.logger.warn(
            `Failed to dispatch customer review request push notification: ${err?.message}`,
          );
        });
    }

    return {
      success: true,
      reviewRequested: true,
      message:
        'Review request sent to customer in real-time. Waiting for customer review...',
    };
  }

  async generateHappyCode(userId: string, bookingId: string) {
    const technician = await this.getTechnicianProfile(userId);

    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: { review: true, items: { select: { technicianId: true } } },
    });

    if (
      !booking ||
      (booking.technicianId !== technician.id &&
        !booking.items?.some((i: any) => i.technicianId === technician.id))
    ) {
      throw new ForbiddenException('You do not have access to this booking');
    }

    if (booking.status !== 'SERVICE_STARTED') {
      throw new BadRequestException(
        'Cannot generate Happy Code unless service is started',
      );
    }

    if (!booking.review) {
      throw new BadRequestException(
        'Customer has not submitted a review yet. Happy Code is generated automatically once customer submits a review.',
      );
    }

    if (booking.happyCode) {
      return { happyCode: booking.happyCode }; // Return existing if already generated
    }

    const happyCode = crypto.randomInt(1000, 10000).toString();

    await this.prisma.booking.update({
      where: { id: bookingId },
      data: { happyCode },
    });

    this.realtimeService.emitBookingEvent(
      bookingId,
      REALTIME_EVENTS.BOOKING.HAPPY_CODE_GENERATED,
      {
        bookingId,
        bookingNumber: booking.bookingNumber,
        customerId: booking.customerId,
        technicianId: technician.id,
        status: booking.status,
        happyCode,
        updatedAt: new Date().toISOString(),
      },
    );

    return { happyCode };
  }

  // ─── Spare parts (retail) ─────────────────────────────────────────────────
  // Every write re-checks: the technician holds the service item, the job is
  // still editable, and a catalogue part fits that item's category.

  private static readonly LOCKED_BOOKING = ['SERVICE_COMPLETED', 'PAYMENT_PENDING', 'COMPLETED', 'CANCELLED', 'FAILED'];
  private static readonly LOCKED_ITEM = ['SERVICE_COMPLETED', 'CANCELLED'];

  /** The booking and (when given) the service item, if this technician may change parts on it. */
  private async partsContext(technicianId: string, bookingId: string, bookingItemId?: string | null) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      select: {
        id: true,
        status: true,
        isFinalized: true,
        invoiceNumber: true,
        technicianId: true,
        items: {
          select: { id: true, technicianId: true, status: true, serviceId: true, serviceTitleSnapshot: true },
        },
      },
    });
    const mine = booking?.items.filter((i) => i.technicianId === technicianId) ?? [];
    if (!booking || (booking.technicianId !== technicianId && !mine.length)) {
      throw new ForbiddenException('You do not have access to this booking');
    }
    if (booking.isFinalized || booking.invoiceNumber || TechnicianBookingService.LOCKED_BOOKING.includes(booking.status)) {
      throw new ConflictException(`Cannot modify spare parts when booking is ${booking.status}`);
    }
    let item: (typeof booking.items)[number] | null = null;
    if (bookingItemId) {
      item = booking.items.find((i) => i.id === bookingItemId) ?? null;
      if (!item) throw new NotFoundException('This service item is not part of the booking.');
      if (item.technicianId !== technicianId) {
        throw new ForbiddenException('This service item is assigned to another technician.');
      }
      if (TechnicianBookingService.LOCKED_ITEM.includes(item.status)) {
        throw new ConflictException('This service item is already closed.');
      }
    }
    return { booking, item, mine };
  }

  /** Parts that fit one service item of the booking, searchable. */
  async searchSpareParts(
    userId: string,
    bookingId: string,
    bookingItemId: string,
    query: { q?: string; cursor?: string; limit?: number },
  ) {
    const technician = await this.getTechnicianProfile(userId);
    const { item } = await this.partsContext(technician.id, bookingId, bookingItemId);
    const scope = await this.partCatalog.scopeForService(item!.serviceId, { title: item!.serviceTitleSnapshot });
    const page = await this.partCatalog.search(scope, { ...query, channel: 'RETAIL' });
    return {
      item: {
        id: item!.id,
        serviceTitle: item!.serviceTitleSnapshot,
        category: scope.categoryName,
        subCategory: scope.subCategoryName,
      },
      available: scope.available,
      reason: scope.reason ?? null,
      ...page,
    };
  }

  async addSparePart(
    userId: string,
    bookingId: string,
    body: {
      bookingItemId?: string;
      partId?: string;
      name?: string;
      category?: string;
      unitPrice?: number;
      quantity: number | string;
      unit?: string;
      idempotencyKey?: string;
    },
  ) {
    const technician = await this.getTechnicianProfile(userId);
    const key = checkIdempotencyKey(body.idempotencyKey);
    const { item, mine } = await this.partsContext(technician.id, bookingId, body.bookingItemId);

    if (key) {
      const prior = await this.prisma.bookingSparePart.findUnique({
        where: { bookingId_idempotencyKey: { bookingId, idempotencyKey: key } },
      });
      if (prior) return this.replayed(prior, body);
    }

    let data: Prisma.BookingSparePartUncheckedCreateInput;
    if (body.partId) {
      if (!item) {
        throw usageError(HttpStatus.BAD_REQUEST, 'Choose the service item the part was used on.', 'ITEM_REQUIRED', 'bookingItemId');
      }
      const scope = await this.partCatalog.scopeForService(item.serviceId, { title: item.serviceTitleSnapshot });
      const resolved = await this.partCatalog.resolveForUse(scope, body.partId, 'RETAIL');
      const unit = resolved.entry.unit;
      const quantity = checkQuantity(body.quantity, unit);
      const unitPrice = resolved.confirm ? (resolved.unitPrice as number) : 0;
      data = {
        bookingId,
        bookingItemId: item.id,
        partId: resolved.entry.id,
        partCode: resolved.entry.partCode,
        name: resolved.entry.name,
        category: resolved.entry.subsystem ?? resolved.entry.familyName ?? null,
        unit,
        quantity,
        unitPrice,
        lineTotal: lineTotalOf(unitPrice, quantity),
        status: resolved.confirm ? 'CONFIRMED' : 'PENDING_VERIFICATION',
      };
    } else {
      // Free text (older app versions, or a part not in the list): recorded for
      // verification. The typed price is kept for the admin and never billed.
      const name = String(body.name ?? '').trim();
      if (name.length < 2 || name.length > 120) {
        throw usageError(HttpStatus.BAD_REQUEST, 'Enter the part name (2–120 characters).', 'INVALID_NAME', 'name');
      }
      const unit = checkUnit(body.unit);
      const quantity = checkQuantity(body.quantity, unit);
      const typed = Number(body.unitPrice);
      data = {
        bookingId,
        bookingItemId: item?.id ?? (mine.length === 1 ? mine[0].id : null),
        name,
        category: body.category ? String(body.category).slice(0, 60) : null,
        unit,
        quantity,
        unitPrice: 0,
        lineTotal: 0,
        status: 'PENDING_VERIFICATION',
        requestedUnitPrice: Number.isFinite(typed) && typed > 0 ? Math.round(typed * 100) / 100 : null,
      };
    }

    let created;
    try {
      created = await this.prisma.bookingSparePart.create({
        data: {
          ...data,
          technicianId: technician.id,
          technicianName: technician.fullName ?? technician.user?.name ?? null,
          idempotencyKey: key,
        },
      });
    } catch (e: any) {
      // Same key sent twice at once: the first write wins, the replay returns it.
      if (key && e?.code === 'P2002') {
        const prior = await this.prisma.bookingSparePart.findUnique({
          where: { bookingId_idempotencyKey: { bookingId, idempotencyKey: key } },
        });
        if (prior) return this.replayed(prior, body);
      }
      throw e;
    }
    await this.partsPricing.recalculate(bookingId, technician.id);
    return created;
  }

  /** A retry of the same add returns the line already recorded. */
  private replayed(prior: BookingSparePart, body: { partId?: string; bookingItemId?: string; name?: string }) {
    const same =
      (body.partId ? prior.partId === body.partId : !prior.partId && prior.name === String(body.name ?? '').trim()) &&
      (!body.bookingItemId || prior.bookingItemId === body.bookingItemId);
    if (!same) {
      throw usageError(HttpStatus.CONFLICT, 'This request key was already used for a different part.', 'IDEMPOTENCY_MISMATCH');
    }
    return prior;
  }

  /** A line this technician may change: on their item (or an older line without one). */
  private async ownLine(technicianId: string, bookingId: string, partId: string) {
    const part = await this.prisma.bookingSparePart.findUnique({ where: { id: partId } });
    if (!part || part.bookingId !== bookingId || part.removedAt) {
      throw new NotFoundException('This spare part is not on the booking.');
    }
    await this.partsContext(technicianId, bookingId, part.bookingItemId);
    if (part.status === 'REJECTED') throw new ConflictException('This part was rejected and cannot be changed.');
    return part;
  }

  async removeSparePart(userId: string, bookingId: string, partId: string) {
    const technician = await this.getTechnicianProfile(userId);
    await this.ownLine(technician.id, bookingId, partId);
    // Kept on record (who used what), but no longer billed or shown on the job.
    await this.prisma.bookingSparePart.update({
      where: { id: partId },
      data: { removedAt: new Date(), removedReason: 'Removed by technician' },
    });
    await this.partsPricing.recalculate(bookingId, technician.id);
    return { success: true };
  }

  async updateSparePartQuantity(userId: string, bookingId: string, partId: string, quantity: number | string) {
    const technician = await this.getTechnicianProfile(userId);
    const part = await this.ownLine(technician.id, bookingId, partId);
    const q = checkQuantity(quantity, part.unit);
    const updated = await this.prisma.bookingSparePart.update({
      where: { id: partId },
      data: {
        quantity: q,
        lineTotal: part.status === 'CONFIRMED' ? lineTotalOf(part.unitPrice, q) : 0,
      },
    });
    await this.partsPricing.recalculate(bookingId, technician.id);
    return updated;
  }

}
