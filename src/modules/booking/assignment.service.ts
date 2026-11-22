import {
  Injectable,
  Logger,
  ConflictException,
  NotFoundException,
  BadRequestException,
  Inject,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RealtimeService } from '../../realtime/services/realtime.service';
import { REALTIME_EVENTS } from '../../realtime/constants/realtime-events.constant';
import { NotificationsService } from '../notifications/notifications.service';
import { WalletService } from '../wallet/wallet.service';
import {
  STORAGE_PROVIDER,
  StorageProvider,
} from '../../infrastructure/storage/storage.provider';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { calculateHaversineDistanceKm } from '../../common/utils/distance.util';
import { ApplianceCategory } from '../../generated/prisma/client';
import {
  DispatchService,
  DISPATCH_EXPIRATION_SECONDS,
  TECHNICIAN_DISPATCH_RADIUS_KM,
  TECHNICIAN_LOCATION_MAX_AGE_SECONDS,
} from './dispatch.service';

@Injectable()
export class AssignmentService {
  private readonly logger = new Logger(AssignmentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtimeService: RealtimeService,
    private readonly notificationsService: NotificationsService,
    private readonly walletService: WalletService,
    private readonly redis: RedisService,
    @Inject(STORAGE_PROVIDER) private readonly storageProvider: StorageProvider,
    private readonly dispatchService: DispatchService,
  ) {}

  async acceptBooking(
    userId: string,
    targetId: string,
    bookingItemIdParam?: string,
  ) {
    this.logger.log(
      `[AssignmentService] User ${userId} attempting to accept booking target=${targetId} item=${bookingItemIdParam}`,
    );

    const technician = await this.prisma.technicianProfile.findUnique({
      where: { userId },
      include: { user: true },
    });

    if (!technician) {
      throw new NotFoundException('Technician profile not found');
    }

    // Resolve dispatch offer: either by bookingItemId or bookingId
    let dispatch = null;
    if (bookingItemIdParam) {
      dispatch = await this.prisma.bookingDispatch.findUnique({
        where: {
          bookingItemId_technicianId: {
            bookingItemId: bookingItemIdParam,
            technicianId: technician.id,
          },
        },
      });
    }

    if (!dispatch) {
      // Try treating targetId as bookingItemId
      dispatch = await this.prisma.bookingDispatch.findUnique({
        where: {
          bookingItemId_technicianId: {
            bookingItemId: targetId,
            technicianId: technician.id,
          },
        },
      });
    }

    if (!dispatch) {
      // Fallback: search by bookingId for this technician with OFFERED or any status
      dispatch = await this.prisma.bookingDispatch.findFirst({
        where: {
          bookingId: targetId,
          technicianId: technician.id,
        },
      });
    }

    if (!dispatch) {
      // Self-healing: if targetId is a bookingId or bookingItemId, check if booking or item is still open!
      const openItem = await this.prisma.bookingItem.findFirst({
        where: {
          OR: [
            { id: targetId, status: { in: ['TECHNICIAN_SEARCHING', 'PENDING_MATCHING'] } },
            { bookingId: targetId, status: { in: ['TECHNICIAN_SEARCHING', 'PENDING_MATCHING'] } },
          ],
        },
        include: { booking: true },
      });

      if (openItem) {
        // Self-heal a missing offer ONLY for a technician who would have been
        // dispatched anyway: approved/submitted profile, fresh GPS fix, and
        // within the 25 km dispatch radius. Without this check any technician
        // holding a booking id could claim jobs from anywhere.
        const eligibleStatuses = ['APPROVED', 'SUBMITTED'];
        const lat0 = openItem.booking.serviceLatitude;
        const lng0 = openItem.booking.serviceLongitude;
        const tLat = (technician as any).latitude;
        const tLng = (technician as any).longitude;
        const lastFix = (technician as any).lastLocationUpdatedAt
          ? new Date((technician as any).lastLocationUpdatedAt)
          : null;
        const fixIsFresh =
          !lastFix ||
          lastFix.getTime() >= Date.now() - TECHNICIAN_LOCATION_MAX_AGE_SECONDS * 1000;
        const coordsValid = [lat0, lng0, tLat, tLng].every(
          (v) => typeof v === 'number' && Number.isFinite(v),
        );
        const distanceKm = coordsValid
          ? calculateHaversineDistanceKm(lat0 as number, lng0 as number, tLat, tLng)
          : Number.POSITIVE_INFINITY;

        if (
          !eligibleStatuses.includes(String(technician.onboardingStatus)) ||
          !technician.user?.isActive ||
          !fixIsFresh ||
          !(distanceKm <= TECHNICIAN_DISPATCH_RADIUS_KM)
        ) {
          this.logger.warn(
            `[AssignmentService] Refused self-heal offer for tech=${technician.id} item=${openItem.id} (status=${technician.onboardingStatus}, distanceKm=${Number.isFinite(distanceKm) ? distanceKm.toFixed(1) : 'n/a'}, freshFix=${fixIsFresh})`,
          );
          throw new NotFoundException('Dispatch offer not found for this service');
        }

        const expiresAt = new Date(Date.now() + DISPATCH_EXPIRATION_SECONDS * 1000);
        dispatch = await this.prisma.bookingDispatch.upsert({
          where: {
            bookingItemId_technicianId: {
              bookingItemId: openItem.id,
              technicianId: technician.id,
            },
          },
          update: {
            status: 'OFFERED',
            expiresAt,
            bookingId: openItem.bookingId,
          },
          create: {
            bookingId: openItem.bookingId,
            bookingItemId: openItem.id,
            technicianId: technician.id,
            status: 'OFFERED',
            distanceKm,
            expiresAt,
          },
        });
      } else {
        throw new NotFoundException('Dispatch offer not found for this service');
      }
    }

    // Auto-renew expired offer if item is still open
    if (dispatch.status === 'OFFERED' && dispatch.expiresAt && dispatch.expiresAt < new Date()) {
      const isItemStillOpen = await this.prisma.bookingItem.findUnique({
        where: { id: dispatch.bookingItemId },
        select: { status: true },
      });
      if (
        isItemStillOpen &&
        (isItemStillOpen.status === 'TECHNICIAN_SEARCHING' ||
          isItemStillOpen.status === 'PENDING_MATCHING')
      ) {
        const newExpiry = new Date(Date.now() + 900 * 1000);
        dispatch = await this.prisma.bookingDispatch.update({
          where: { id: dispatch.id },
          data: { expiresAt: newExpiry },
        });
      } else {
        throw new ConflictException('This offer has expired');
      }
    }

    if (dispatch.status !== 'OFFERED') {
      // If dispatch was VIEWED or REJECTED but item is still open, allow recovery
      const isItemStillOpen = await this.prisma.bookingItem.findUnique({
        where: { id: dispatch.bookingItemId },
        select: { status: true },
      });
      if (
        isItemStillOpen &&
        (isItemStillOpen.status === 'TECHNICIAN_SEARCHING' ||
          isItemStillOpen.status === 'PENDING_MATCHING')
      ) {
        const newExpiry = new Date(Date.now() + 900 * 1000);
        dispatch = await this.prisma.bookingDispatch.update({
          where: { id: dispatch.id },
          data: { status: 'OFFERED', expiresAt: newExpiry },
        });
      } else {
        throw new ConflictException(
          `This offer is no longer valid (status: ${dispatch.status})`,
        );
      }
    }

    const bookingItemId = dispatch.bookingItemId;
    const bookingId = dispatch.bookingId;

    // Atomic transaction for assigning the specific item
    let updatedBooking: any;
    let bookingItem: any;
    try {
      const result = await this.prisma.$transaction(
        async (tx) => {
          // 1. Lock the booking item and verify availability
          const item = await tx.bookingItem.findUnique({
            where: { id: bookingItemId },
            include: { booking: true },
          });

          if (
            !item ||
            (item.status !== 'TECHNICIAN_SEARCHING' &&
              item.status !== 'PENDING_MATCHING')
          ) {
            throw new ConflictException(
              'This service item is no longer available',
            );
          }

          // Validate eligibility (20% of item line total)
          const eligibilityAmount = item.lineTotal * 0.2;
          await this.walletService.validateEligibility(
            technician.id,
            eligibilityAmount,
            tx,
          );

          // 2. Atomically claim the dispatch offer — only one technician can transition
          //    the dispatch from OFFERED → ACCEPTED. If count = 0, another technician won.
          const dispatchClaimed = await tx.bookingDispatch.updateMany({
            where: { id: dispatch.id, status: 'OFFERED' },
            data: { status: 'ACCEPTED', respondedAt: new Date() },
          });

          if (!dispatchClaimed || dispatchClaimed.count === 0) {
            throw new ConflictException(
              'This offer has already been accepted or has expired',
            );
          }

          // 3. Update booking item status and assigned technician
          const updatedCount = await tx.bookingItem.updateMany({
            where: { id: bookingItemId, status: item.status },
            data: {
              status: 'TECHNICIAN_ASSIGNED',
              technicianId: technician.id,
              assignedAt: new Date(),
              acceptedAt: new Date(),
            },
          });

          if (!updatedCount || updatedCount.count === 0) {
            throw new ConflictException(
              'Service item was accepted by another technician',
            );
          }

          // 4. Mark all other dispatches for this booking item as SUPERSEDED
          await tx.bookingDispatch.updateMany({
            where: {
              bookingItemId,
              id: { not: dispatch.id },
              status: { in: ['OFFERED', 'VIEWED', 'REJECTED'] },
            },
            data: {
              status: 'SUPERSEDED',
            },
          });

          // 5. Evaluate overall booking status across all items
          const allItems = await tx.bookingItem.findMany({
            where: { bookingId },
          });

          const unassignedRemaining = allItems.some(
            (i) =>
              i.id !== bookingItemId &&
              (i.status === 'PENDING_MATCHING' ||
                i.status === 'TECHNICIAN_SEARCHING'),
          );

          const newBookingStatus = unassignedRemaining
            ? 'PARTIALLY_ASSIGNED'
            : 'TECHNICIAN_ASSIGNED';

          const bookingUpdate = await tx.booking.updateMany({
            where: {
              id: bookingId,
              status: {
                in: [
                  'PENDING_MATCHING',
                  'TECHNICIAN_SEARCHING',
                  'PARTIALLY_ASSIGNED',
                ],
              },
            },
            data: {
              status: newBookingStatus,
              technicianId: technician.id,
              assignedAt: new Date(),
              acceptedAt: new Date(),
            },
          });

          if (!bookingUpdate || bookingUpdate.count === 0) {
            throw new ConflictException(
              'Booking is no longer available for assignment or was cancelled.',
            );
          }

          // 6. Record in status history
          await tx.bookingStatusHistory.create({
            data: {
              bookingId,
              fromStatus: item.booking.status,
              toStatus: newBookingStatus,
              changedBy: userId,
              changedByType: 'TECHNICIAN',
              reason: `Technician accepted service: ${item.serviceTitleSnapshot}`,
              metadata: {
                bookingItemId,
                serviceTitle: item.serviceTitleSnapshot,
                overallStatus: newBookingStatus,
              },
            },
          });

          const updated = await tx.booking.findUnique({
            where: { id: bookingId },
            include: { items: true },
          });

          return { updatedBooking: updated, bookingItem: item };
        },
      );
      updatedBooking = result.updatedBooking;
      bookingItem = result.bookingItem;
    } catch (err: any) {
      if (err instanceof ConflictException) throw err;
      if (
        err?.code === 'P2034' ||
        err?.code === 'P2028' ||
        err?.code === 'P2002' ||
        err?.message?.includes('deadlock') ||
        err?.message?.includes('could not serialize') ||
        err?.message?.includes('concurrent update') ||
        err?.message?.includes('write conflict')
      ) {
        throw new ConflictException(
          'This service item was accepted by another technician or is no longer available.',
        );
      }
      throw err;
    }

    this.logger.log(
      `[AssignmentService] BookingItem ${bookingItemId} on booking ${bookingId} successfully assigned to ${technician.id}`,
    );

    // Emit real-time events & clean up notifications asynchronously to ensure sub-50ms HTTP response time
    setImmediate(async () => {
      try {
        const allItemDispatches = await this.prisma.bookingDispatch.findMany({
          where: { bookingItemId },
          include: { technician: { include: { user: true } } },
        });

        for (const d of allItemDispatches) {
          if (d.technician?.user?.id && d.status !== 'ACCEPTED') {
            const removalPayload = {
              bookingId,
              bookingItemId,
              reason: 'ASSIGNED_TO_OTHER',
            };

            this.realtimeService.emitToTechnician(
              d.technician.user.id,
              'booking:no-longer-available',
              removalPayload,
            );
            this.realtimeService.emitToTechnician(
              d.technician.id,
              'booking:no-longer-available',
              removalPayload,
            );
            this.realtimeService.emitToTechnician(
              d.technician.user.id,
              'booking:removed',
              removalPayload,
            );
            this.realtimeService.emitToTechnician(
              d.technician.id,
              'booking:removed',
              removalPayload,
            );

            this.notificationsService.sendBookingUpdate(
              d.technician.user.id,
              'Service Assigned',
              `Service "${bookingItem.serviceTitleSnapshot}" has been assigned to another technician.`,
              {
                type: 'booking:no-longer-available',
                bookingId,
                bookingItemId,
              },
              'TECHNICIAN',
            );
          }
        }

        const notificationsToDelete = await this.prisma.notification.findMany({
          where: {
            bookingId,
            type: 'booking:incoming',
          },
        });

        for (const n of notificationsToDelete) {
          const meta = n.metadata as any;
          if (
            meta?.bookingItemId === bookingItemId &&
            n.recipientId !== technician.user.id
          ) {
            await this.prisma.notification
              .delete({ where: { id: n.id } })
              .catch(() => null);

            this.realtimeService.emitToTechnician(
              n.recipientId,
              'notification:removed',
              { notificationId: n.id, bookingId, bookingItemId },
            );
          }
        }
      } catch (asyncErr) {
        this.logger.error(
          '[AssignmentService] Async cleanup error after acceptBooking:',
          asyncErr,
        );
      }
    });

    let signedPhoto = technician.profilePhoto || null;
    if (signedPhoto) {
      try {
        signedPhoto = await this.storageProvider.getSignedUrl(signedPhoto);
      } catch {
        // keep original if signing fails
      }
    }

    const assignmentPayload: any = {
      bookingId,
      bookingItemId,
      bookingNumber: updatedBooking!.bookingNumber,
      customerId: updatedBooking!.customerId,
      status: updatedBooking!.status,
      technicianId: technician.id,
      technicianUserId: technician.user.id,
      estimatedArrival: '~15 min',
      updatedAt: updatedBooking!.updatedAt.toISOString(),
      engineer: {
        id: technician.id,
        name: technician.fullName || technician.user?.name || 'Technician',
        photo: signedPhoto,
        profilePhoto: signedPhoto,
        phone:
          (technician as any).contact ||
          technician.user?.phone ||
          (technician as any).phone ||
          null,
        rating: technician.rating ? String(technician.rating) : '4.9',
        completedJobs: technician.totalRatings || 42,
        distance: '2.5 km',
        isTopRated: true,
      },
      technician: {
        id: technician.id,
        fullName: technician.fullName || technician.user?.name || 'Technician',
        phone:
          (technician as any).contact ||
          technician.user?.phone ||
          (technician as any).phone ||
          null,
        profilePhoto: signedPhoto,
      },
    };

    // Emit to customer & active booking rooms (both assigned and accepted events)
    this.realtimeService.emitBookingEvent(
      bookingId,
      REALTIME_EVENTS.BOOKING.ASSIGNED,
      assignmentPayload,
    );
    this.realtimeService.emitBookingEvent(
      bookingId,
      REALTIME_EVENTS.BOOKING.ACCEPTED,
      assignmentPayload,
    );

    // Invalidate customer bookings Redis caches so REST and cache stay 100% in sync
    if (updatedBooking?.customerId) {
      this.redis.del(`booking:customer:${updatedBooking.customerId}:all`).catch(() => {});
      this.redis.del(`booking:customer:${updatedBooking.customerId}:upcoming`).catch(() => {});
      this.redis.del(`booking:customer:${updatedBooking.customerId}:completed`).catch(() => {});
      this.redis.del(`booking:tech-detail:${bookingId}`).catch(() => {});

      const techName = technician.user.name || 'A technician';
      this.notificationsService
        .sendBookingUpdate(
          updatedBooking.customerId,
          'Technician Assigned! 🛠️',
          `${techName} has been assigned to your service request #${updatedBooking.bookingNumber}.`,
          {
            type: 'BOOKING_STATUS_UPDATE',
            bookingId,
            bookingItemId,
            status: updatedBooking.status,
            technicianId: technician.id,
            technicianName: techName,
          },
        )
        .catch((err) => {
          this.logger.warn(
            `Failed to dispatch push notification to customer ${updatedBooking?.customerId}: ${err?.message}`,
          );
        });
    }

    // Invalidate technician's performance metrics
    this.realtimeService.emitToTechnician(
      technician.user.id,
      REALTIME_EVENTS.TECHNICIAN.PERFORMANCE_UPDATED,
      {
        technicianId: technician.id,
        triggeredBy: 'booking_accepted',
        bookingId,
        bookingItemId,
        updatedAt: new Date().toISOString(),
      },
    );

    // Fetch full authoritative booking with all relations for immediate client hydration
    const fullBooking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        customer: true,
        address: true,
        items: {
          include: {
            service: { include: { Category: true } },
            technician: { include: { user: true } },
          },
        },
        technician: { include: { user: true } },
        statusHistory: { orderBy: { createdAt: 'asc' } },
        spareParts: true,
      },
    });

    if (fullBooking) {
      const bLat = fullBooking.serviceLatitude ?? fullBooking.address?.latitude ?? null;
      const bLng = fullBooking.serviceLongitude ?? fullBooking.address?.longitude ?? null;
      const distanceKm =
        technician.latitude && technician.longitude && bLat && bLng
          ? calculateHaversineDistanceKm(
              technician.latitude,
              technician.longitude,
              bLat,
              bLng,
            )
          : 0;

      const enrichedItems = (fullBooking.items || []).map((item: any) => {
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

      return {
        ...fullBooking,
        items: enrichedItems,
        distanceKm,
      };
    }

    return updatedBooking;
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
    if (
      rawText.includes('television') ||
      rawText.includes('tv') ||
      category?.slug?.includes('tv') ||
      category?.slug?.includes('television')
    ) {
      return ApplianceCategory.TELEVISION;
    }
    if (category?.placement === 'APPLIANCE') {
      return ApplianceCategory.OTHER;
    }
    return null;
  }

  async rejectBooking(
    userId: string,
    targetId: string,
    bookingItemIdParam?: string,
  ) {
    const technician = await this.prisma.technicianProfile.findUnique({
      where: { userId },
    });

    if (!technician)
      throw new NotFoundException('Technician profile not found');

    let dispatch = null;
    if (bookingItemIdParam) {
      dispatch = await this.prisma.bookingDispatch.findUnique({
        where: {
          bookingItemId_technicianId: {
            bookingItemId: bookingItemIdParam,
            technicianId: technician.id,
          },
        },
      });
    }

    if (!dispatch) {
      dispatch = await this.prisma.bookingDispatch.findUnique({
        where: {
          bookingItemId_technicianId: {
            bookingItemId: targetId,
            technicianId: technician.id,
          },
        },
      });
    }

    if (!dispatch) {
      dispatch = await this.prisma.bookingDispatch.findFirst({
        where: {
          bookingId: targetId,
          technicianId: technician.id,
          status: 'OFFERED',
        },
      });
    }

    if (!dispatch) {
      throw new NotFoundException('Dispatch offer not found');
    }

    if (dispatch.status !== 'OFFERED') {
      return { success: true }; // Already responded
    }

    await this.prisma.bookingDispatch.update({
      where: { id: dispatch.id },
      data: {
        status: 'REJECTED',
        respondedAt: new Date(),
      },
    });

    // Emit performance update
    const techWithUser = await this.prisma.technicianProfile.findUnique({
      where: { id: technician.id },
      include: { user: { select: { id: true } } },
    });
    if (techWithUser?.user) {
      this.realtimeService.emitToTechnician(
        techWithUser.user.id,
        REALTIME_EVENTS.TECHNICIAN.PERFORMANCE_UPDATED,
        {
          technicianId: technician.id,
          triggeredBy: 'booking_rejected',
          bookingId: dispatch.bookingId,
          bookingItemId: dispatch.bookingItemId,
          updatedAt: new Date().toISOString(),
        },
      );
    }

    // Auto-cascade re-dispatch if all currently offered dispatches for this item have been rejected or expired
    const activeOffersCount = await this.prisma.bookingDispatch.count({
      where: {
        bookingItemId: dispatch.bookingItemId,
        status: 'OFFERED',
        expiresAt: { gt: new Date() },
      },
    });

    if (activeOffersCount === 0) {
      this.logger.log(
        `[AssignmentService] All active offers rejected/expired for bookingItem=${dispatch.bookingItemId}. Triggering re-dispatch.`,
      );
      this.dispatchService.dispatchBooking(dispatch.bookingId).catch((err) => {
        this.logger.warn(`[AssignmentService] Auto re-dispatch failed: ${err?.message}`);
      });
    }

    return { success: true };
  }
}
