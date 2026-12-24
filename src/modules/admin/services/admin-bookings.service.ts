import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Logger,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { RealtimeService } from '../../../realtime/services/realtime.service';
import { REALTIME_EVENTS } from '../../../realtime/constants/realtime-events.constant';
import { AuditLogService } from './audit-log.service';
import { RedisService } from '../../../infrastructure/redis/redis.service';
import { AdminBookingsQueryDto } from '../dto/admin-query.dto';
import { AdminUpdateBookingStatusDto } from '../dto/update-booking-status.dto';
import { BookingStatus, Prisma } from '../../../generated/prisma/client';

import { withdrawDispatchOffers } from '../../booking/offer-withdrawal.util';
import { NotificationsService } from '../../notifications/notifications.service';
import { InvoiceService } from '../../booking/invoice.service';
import { signInvoicePath } from '../../../common/security/signed-url.util';
import { BookingPartsPricingService } from '../../booking/booking-parts-pricing.service';
import { OffersService } from '../../offers/offers.service';
import { lineTotalOf } from '../../parts-catalog/part-usage.util';
@Injectable()
export class AdminBookingsService {
  private readonly logger = new Logger(AdminBookingsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtimeService: RealtimeService,
    private readonly auditLogService: AuditLogService,
    private readonly redis: RedisService,
    @Optional() private readonly notificationsService?: NotificationsService,
    @Optional() private readonly invoiceService?: InvoiceService,
    @Optional() private readonly partsPricing?: BookingPartsPricingService,
    @Optional() private readonly offersService?: OffersService,
  ) {}

  async getBookings(query: AdminBookingsQueryDto, forceRefresh = false) {
    const page = Math.max(1, query.page || 1);
    const limit = Math.min(100, Math.max(1, query.limit || 20));
    const skip = (page - 1) * limit;

    const cacheKey = `cache:admin:bookings:p=${page}:l=${limit}:t=${query.tab || 'all'}:s=${query.status || 'all'}:q=${query.search ? encodeURIComponent(query.search.trim()) : ''}`;

    if (!forceRefresh) {
      try {
        const cached = await this.redis.get(cacheKey);
        if (cached) {
          return JSON.parse(cached);
        }
      } catch (err: any) {
        this.logger.warn(`Redis get error: ${err?.message}`);
      }
    }

    const where: Prisma.BookingWhereInput = {};

    if (query.status && Object.values(BookingStatus).includes(query.status as BookingStatus)) {
      where.status = query.status as BookingStatus;
    } else if (query.tab === 'active') {
      where.status = {
        in: [
          BookingStatus.PENDING_MATCHING,
          BookingStatus.TECHNICIAN_SEARCHING,
          BookingStatus.PARTIALLY_ASSIGNED,
          BookingStatus.TECHNICIAN_ASSIGNED,
          BookingStatus.TECHNICIAN_ACCEPTED,
          BookingStatus.TECHNICIAN_ON_THE_WAY,
          BookingStatus.TECHNICIAN_ARRIVED,
          BookingStatus.SERVICE_STARTED,
          BookingStatus.PAYMENT_PENDING,
        ],
      };
    } else if (query.tab === 'completed') {
      where.status = {
        in: [BookingStatus.COMPLETED, BookingStatus.SERVICE_COMPLETED],
      };
    } else if (query.tab === 'cancelled') {
      where.status = {
        in: [BookingStatus.CANCELLED, BookingStatus.FAILED],
      };
    }

    if (query.search && query.search.trim().length > 0) {
      const s = query.search.trim();
      where.OR = [
        { bookingNumber: { contains: s, mode: 'insensitive' } },
        { customer: { name: { contains: s, mode: 'insensitive' } } },
        { customer: { phone: { contains: s } } },
        { technician: { fullName: { contains: s, mode: 'insensitive' } } },
        { technician: { user: { phone: { contains: s } } } },
      ];
    }

    const [total, items] = await Promise.all([
      this.prisma.booking.count({ where }),
      this.prisma.booking.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          bookingNumber: true,
          bookingType: true,
          status: true,
          snapshotLabel: true,
          snapshotAddress: true,
          snapshotCity: true,
          snapshotState: true,
          snapshotPostalCode: true,
          serviceLatitude: true,
          serviceLongitude: true,
          scheduledAt: true,
          createdAt: true,
          paymentMethod: true,
          paymentStatus: true,
          subtotal: true,
          discount: true,
          tax: true,
          totalAmount: true,
          otp: true,
          happyCode: true,
          invoiceNumber: true,
          invoiceUrl: true,
          invoiceGeneratedAt: true,
          completedAt: true,
          customerNotes: true,
          cancellationReason: true,
          customer: {
            select: { id: true, name: true, phone: true, email: true },
          },
          technician: {
            select: {
              id: true,
              fullName: true,
              currentCity: true,
              rating: true,
              user: { select: { phone: true } },
            },
          },
          items: {
            select: {
              id: true,
              serviceTitleSnapshot: true,
              quantity: true,
              unitPrice: true,
              lineTotal: true,
              status: true,
              durationSnapshot: true,
              service: {
                select: { id: true, title: true, price: true, image: true },
              },
            },
          },
        },
      }),
    ]);

    const formattedItems = items.map((item) => {
      const invoiceEligible = ['SERVICE_COMPLETED', 'PAYMENT_PENDING', 'COMPLETED'].includes(
        item.status as string,
      );
      return {
        ...item,
        hasInvoice: Boolean(item.invoiceUrl),
        invoiceUrl:
          item.invoiceUrl || invoiceEligible ? signInvoicePath(item.id) : null,
      };
    });

    const result = {
      items: formattedItems,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };

    try {
      await this.redis.set(cacheKey, JSON.stringify(result), 15);
    } catch {}

    return result;
  }

  async getBookingById(id: string, forceRefresh = false) {
    const cacheKey = `cache:admin:booking:${id}`;
    if (!forceRefresh) {
      try {
        const cached = await this.redis.get(cacheKey);
        if (cached) return JSON.parse(cached);
      } catch {}
    }

    const booking = await this.prisma.booking.findUnique({
      where: { id },
      include: {
        customer: true,
        technician: {
          include: { user: true, bankDetails: true },
        },
        address: true,
        items: { include: { service: true } },
        statusHistory: { orderBy: { createdAt: 'asc' } },
        // Every line, removed and pending included: the admin sees the full record.
        spareParts: {
          orderBy: { createdAt: 'asc' },
          include: {
            bookingItem: { select: { id: true, serviceTitleSnapshot: true, categoryNameSnapshot: true } },
            part: { select: { kind: true, partCode: true, familyKey: true, oemNumbers: true } },
          },
        },
        dispatches: {
          include: { technician: { include: { user: true } } },
        },
        review: true,
        diagnostics: {
          include: {
            brand: true,
            applianceAsset: true,
            symptoms: true,
            findings: true,
            evidences: true,
            faults: true,
            resolutions: true,
            revisions: {
              orderBy: { revisionNumber: 'asc' },
            },
          },
        },
      },
    });

    if (!booking) {
      throw new NotFoundException(`Booking with ID "${id}" not found`);
    }

    const invoiceEligible = ['SERVICE_COMPLETED', 'PAYMENT_PENDING', 'COMPLETED'].includes(
      booking.status as string,
    );
    const enrichedBooking = {
      ...booking,
      hasInvoice: Boolean(booking.invoiceUrl),
      invoiceUrl:
        booking.invoiceUrl || invoiceEligible ? signInvoicePath(booking.id) : null,
    };

    try {
      await this.redis.set(cacheKey, JSON.stringify(enrichedBooking), 30);
    } catch {}

    return enrichedBooking;
  }

  async updateBookingStatus(
    id: string,
    dto: AdminUpdateBookingStatusDto,
    adminUserId: string,
    ipAddress?: string,
    userAgent?: string,
  ) {
    const currentBooking = await this.prisma.booking.findUnique({
      where: { id },
      select: { id: true, status: true, bookingNumber: true, customerId: true, technicianId: true },
    });

    if (!currentBooking) {
      throw new NotFoundException(`Booking with ID "${id}" not found`);
    }

    const updatedBooking = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.booking.update({
        where: { id },
        data: {
          status: dto.status,
          cancellationReason:
            dto.status === BookingStatus.CANCELLED
              ? dto.reason || 'Cancelled by Administrator'
              : undefined,
          cancelledAt: dto.status === BookingStatus.CANCELLED ? new Date() : undefined,
          completedAt: dto.status === BookingStatus.COMPLETED ? new Date() : undefined,
        },
      });

      // Update associated booking items status
      if (dto.status === BookingStatus.CANCELLED) {
        await tx.bookingItem.updateMany({
          where: { bookingId: id },
          data: {
            status: 'CANCELLED',
            cancelledAt: new Date(),
            cancellationReason: dto.reason || 'Cancelled by Administrator',
          },
        });

        // Close every still-open dispatch offer so no technician can accept it.
        await tx.bookingDispatch.updateMany({
          where: { bookingId: id, status: { in: ['OFFERED', 'VIEWED'] } },
          data: { status: 'SUPERSEDED' },
        });

        // Release coupon redemption only if policy allows and work had not started.
        if (this.offersService) {
          await this.offersService.releaseOnCancelInTx(
            tx,
            id,
            currentBooking.status,
            dto.reason || 'Cancelled by Administrator',
          );
        }
      }

      // Record in status history
      await tx.bookingStatusHistory.create({
        data: {
          bookingId: id,
          fromStatus: currentBooking.status,
          toStatus: dto.status,
          changedBy: adminUserId,
          changedByType: 'ADMIN',
          reason: dto.reason || 'Status updated via Administrator Portal',
        },
      });

      return updated;
    });

    // Write persistent security audit log
    await this.auditLogService.log({
      userId: adminUserId,
      action: 'ADMIN_BOOKING_STATUS_UPDATE',
      resourceType: 'BOOKING',
      resourceId: id,
      details: {
        fromStatus: currentBooking.status,
        toStatus: dto.status,
        reason: dto.reason,
        bookingNumber: currentBooking.bookingNumber,
      },
      ipAddress,
      userAgent,
      status: 'SUCCESS',
    });

    // Emit real-time WebSocket events to customer, technicians, and admins (single broadcast)
    const statusEventPayload: any = {
      bookingId: id,
      bookingNumber: currentBooking.bookingNumber,
      customerId: currentBooking.customerId,
      technicianId: currentBooking.technicianId,
      status: dto.status,
      previousStatus: currentBooking.status,
      updatedAt: new Date().toISOString(),
    };
    this.realtimeService.emitBookingEvent(
      id,
      REALTIME_EVENTS.BOOKING.STATUS_CHANGED,
      statusEventPayload,
    );

    if (dto.status === BookingStatus.CANCELLED) {
      this.realtimeService.emitBookingEvent(
        id,
        REALTIME_EVENTS.BOOKING.CANCELLED,
        statusEventPayload,
      );
      void withdrawDispatchOffers(
        this.prisma,
        this.realtimeService,
        { bookingId: id, reason: 'BOOKING_CANCELLED' },
        this.notificationsService,
      );
    } else if (
      dto.status === BookingStatus.COMPLETED ||
      dto.status === BookingStatus.SERVICE_COMPLETED
    ) {
      this.realtimeService.emitBookingEvent(
        id,
        dto.status === BookingStatus.COMPLETED
          ? REALTIME_EVENTS.BOOKING.COMPLETED
          : REALTIME_EVENTS.BOOKING.SERVICE_COMPLETED,
        statusEventPayload,
      );
      this.invoiceService?.queueInvoiceGeneration(id).catch((err) => {
        this.logger.warn(
          `[AdminBookingsService] Failed to queue invoice on status=${dto.status}: ${err?.message}`,
        );
      });
    }

    // Invalidate live-ops and dashboard overview caches on booking state changes
    try {
      await Promise.all([
        this.redis.del('cache:admin:live-ops'),
        this.redis.del('cache:admin:dashboard:operations-overview'),
        this.redis.del('cache:admin:dashboard:stats'),
        this.redis.del(`cache:admin:booking:${id}`),
        this.redis.delByPattern('cache:admin:bookings:*'),
      ]);
    } catch {}

    return updatedBooking;
  }

  async getLiveOps(forceRefresh: boolean = false) {
    const cacheKey = 'cache:admin:live-ops';
    if (!forceRefresh) {
      try {
        const cached = await this.redis.get(cacheKey);
        if (cached) {
          return JSON.parse(cached);
        }
      } catch {}
    }

    const activeStatuses: BookingStatus[] = [
      BookingStatus.PENDING_MATCHING,
      BookingStatus.TECHNICIAN_SEARCHING,
      BookingStatus.PARTIALLY_ASSIGNED,
      BookingStatus.TECHNICIAN_ASSIGNED,
      BookingStatus.TECHNICIAN_ACCEPTED,
      BookingStatus.TECHNICIAN_ON_THE_WAY,
      BookingStatus.TECHNICIAN_ARRIVED,
      BookingStatus.SERVICE_STARTED,
      BookingStatus.PAYMENT_PENDING,
    ];

    const items = await this.prisma.booking.findMany({
      where: {
        status: { in: activeStatuses },
      },
      take: 100,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        bookingNumber: true,
        status: true,
        paymentStatus: true,
        totalAmount: true,
        snapshotAddress: true,
        snapshotCity: true,
        scheduledAt: true,
        createdAt: true,
        updatedAt: true,
        customer: {
          select: {
            id: true,
            name: true,
            phone: true,
          },
        },
        technician: {
          select: {
            id: true,
            fullName: true,
            currentCity: true,
            rating: true,
            user: {
              select: {
                phone: true,
              },
            },
          },
        },
      },
    });

    try {
      await this.redis.set(cacheKey, JSON.stringify(items), 8); // 8-second real-time TTL
    } catch {}

    return items;
  }

  /**
   * Confirms a retail part line waiting for verification at an authorised
   * price per unit, or rejects it. Bills that are already issued never change.
   */
  async decideSparePart(
    adminUserId: string,
    bookingId: string,
    partId: string,
    body: { decision?: string; unitPrice?: unknown; reason?: unknown },
  ) {
    const decision = body?.decision;
    if (decision !== 'CONFIRM' && decision !== 'REJECT') {
      throw new BadRequestException({ message: 'decision must be CONFIRM or REJECT.', field: 'decision' });
    }
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      select: { id: true, status: true, isFinalized: true, invoiceNumber: true, customerId: true },
    });
    if (!booking) throw new NotFoundException('Booking not found.');
    if (booking.isFinalized || booking.invoiceNumber || ['COMPLETED', 'CANCELLED', 'FAILED'].includes(booking.status)) {
      throw new ConflictException({
        message: 'The bill for this booking is already final; its parts can no longer change.',
        errorCode: 'BOOKING_FINAL',
      });
    }
    const part = await this.prisma.bookingSparePart.findFirst({ where: { id: partId, bookingId } });
    if (!part) throw new NotFoundException('Part not found.');
    if (part.removedAt || part.status !== 'PENDING_VERIFICATION') {
      throw new ConflictException({ message: 'Only parts waiting for verification can be decided.', errorCode: 'PART_STATE' });
    }
    let data: Prisma.BookingSparePartUpdateManyMutationInput;
    if (decision === 'CONFIRM') {
      const price = Number(body.unitPrice);
      if (!Number.isFinite(price) || price <= 0 || price > 1_000_000 || Math.round(price * 100) !== price * 100) {
        throw new BadRequestException({ message: 'Enter the selling price per unit in rupees (e.g. 450 or 450.50).', field: 'unitPrice' });
      }
      data = {
        status: 'CONFIRMED',
        unitPrice: price,
        lineTotal: lineTotalOf(price, part.quantity),
        verifiedAt: new Date(),
        verifiedByAdminId: adminUserId,
      };
    } else {
      const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
      if (reason.length < 3 || reason.length > 300) {
        throw new BadRequestException({ message: 'Add a reason (3–300 characters).', field: 'reason' });
      }
      data = {
        status: 'REJECTED',
        removedAt: new Date(),
        removedReason: `Rejected by Mubryx: ${reason}`,
        verifiedAt: new Date(),
        verifiedByAdminId: adminUserId,
      };
    }
    // Compare-and-set: two admins deciding at once cannot both win.
    const res = await this.prisma.bookingSparePart.updateMany({
      where: { id: part.id, status: 'PENDING_VERIFICATION', removedAt: null },
      data,
    });
    if (res.count !== 1) {
      throw new ConflictException({ message: 'Someone else already decided this part.', errorCode: 'PART_STATE' });
    }
    await this.auditLogService.log({
      userId: adminUserId,
      action: decision === 'CONFIRM' ? 'BOOKING_PART_CONFIRMED' : 'BOOKING_PART_REJECTED',
      resourceType: 'BOOKING',
      resourceId: bookingId,
      details: { partId: part.id, name: part.name, quantity: part.quantity, unit: part.unit, unitPrice: (data as any).unitPrice ?? null },
    });
    if (this.partsPricing) await this.partsPricing.recalculate(bookingId);
    else await this.redis.del(`cache:admin:booking:${bookingId}`).catch(() => undefined);
    return this.getBookingById(bookingId, true);
  }
}
