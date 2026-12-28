import {
  Injectable,
  Logger,
  ConflictException,
  ForbiddenException,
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
import { technicianHasCategorySkill } from '../../common/utils/skill-match.util';
import { ApplianceCategory } from '../../generated/prisma/client';
import { withdrawDispatchOffers } from './offer-withdrawal.util';
import { bumpNearbyVersion } from './nearby-cache.util';
import {
  DispatchService,
  DISPATCH_EXPIRATION_SECONDS,
  TECHNICIAN_DISPATCH_RADIUS_KM,
  TECHNICIAN_LOCATION_MAX_AGE_SECONDS,
} from './dispatch.service';

/** Offer states a technician can still accept from (item permitting). */
const ACCEPTABLE_DISPATCH_STATES = ['OFFERED', 'VIEWED', 'REJECTED', 'EXPIRED'];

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
      include: {
        user: true,
        skills: { select: { id: true, slug: true } },
        experiences: true,
      },
    });

    if (!technician) {
      throw new NotFoundException('Technician profile not found');
    }

    // Eligibility gate: approved, active, and ONLINE technicians (both TASK_BASED
    // and online JOB_BASED) may claim nearby retail task-based bookings.
    if (
      String(technician.onboardingStatus) !== 'APPROVED' ||
      !technician.user?.isActive
    ) {
      throw new ForbiddenException('Your technician account is not active for bookings.');
    }
    if (technician.isOnline !== true) {
      throw new ConflictException(
        'Please go online to accept task-based service requests.',
      );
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
      // Fallback: prefer an active offer for this booking before falling back to any row.
      dispatch =
        (await this.prisma.bookingDispatch.findFirst({
          where: {
            bookingId: targetId,
            technicianId: technician.id,
            status: { in: ACCEPTABLE_DISPATCH_STATES as any },
          },
          orderBy: { createdAt: 'desc' },
        })) ??
        (await this.prisma.bookingDispatch.findFirst({
          where: {
            bookingId: targetId,
            technicianId: technician.id,
          },
          orderBy: { createdAt: 'desc' },
        }));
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
        include: {
          booking: true,
          service: {
            select: {
              categoryId: true,
              subCategory: { select: { slug: true } },
              Category: { select: { id: true, slug: true, parentId: true } },
            },
          },
        },
      });

      if (openItem) {
        // Self-heal a missing offer ONLY for an approved, online technician
        // with a matching category skill and fresh GPS fix inside 25 km.
        const openCategoryId = openItem.categoryIdSnapshot ?? openItem.service?.categoryId ?? null;
        const openParentCategoryId = openItem.service?.Category?.parentId ?? null;
        const openCategorySlug = openItem.service?.Category?.slug ?? null;
        if (
          (openCategoryId || openCategorySlug) &&
          !technicianHasCategorySkill((technician as any).skills, {
            categoryId: openCategoryId,
            parentCategoryId: openParentCategoryId,
            categorySlug: openCategorySlug,
          })
        ) {
          this.logger.warn(
            `[AssignmentService] Refused self-heal offer due to skill mismatch tech=${technician.id} item=${openItem.id} categoryId=${openCategoryId}`,
          );
          throw new ForbiddenException(
            'This service category is not in your selected skills.',
          );
        }

        const isVrvOpen =
          (openItem.service as any)?.subCategory?.slug === 'vrv-ac' ||
          openItem.serviceTitleSnapshot?.toLowerCase().includes('vrv') ||
          openItem.serviceTitleSnapshot?.toLowerCase().includes('vrf');
        if (isVrvOpen && !this.hasVrvCapability(technician)) {
          throw new ForbiddenException(
            'This commercial VRV/VRF request requires specialized capability.',
          );
        }

        const eligibleStatuses = ['APPROVED'];
        const lat0 = openItem.booking.serviceLatitude;
        const lng0 = openItem.booking.serviceLongitude;
        const tLat = (technician as any).latitude;
        const tLng = (technician as any).longitude;
        const lastFix = (technician as any).lastLocationUpdatedAt
          ? new Date((technician as any).lastLocationUpdatedAt)
          : null;
        const fixIsFresh = Boolean(
          lastFix &&
          lastFix.getTime() >= Date.now() - TECHNICIAN_LOCATION_MAX_AGE_SECONDS * 1000,
        );
        const coordsValid = [lat0, lng0, tLat, tLng].every(
          (v) => typeof v === 'number' && Number.isFinite(v),
        );
        const distanceKm = coordsValid
          ? calculateHaversineDistanceKm(lat0 as number, lng0 as number, tLat, tLng)
          : Number.POSITIVE_INFINITY;

        if (
          !eligibleStatuses.includes(String(technician.onboardingStatus)) ||
          !technician.user?.isActive ||
          technician.isOnline !== true ||
          !fixIsFresh ||
          !(distanceKm <= TECHNICIAN_DISPATCH_RADIUS_KM)
        ) {
          this.logger.warn(
            `[AssignmentService] Refused self-heal offer for tech=${technician.id} item=${openItem.id} (status=${technician.onboardingStatus}, online=${technician.isOnline}, distanceKm=${Number.isFinite(distanceKm) ? distanceKm.toFixed(1) : 'n/a'}, freshFix=${fixIsFresh})`,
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

    // Validate only; no writes outside the transaction below. Writing here
    // (renewing or reopening the offer) raced with a concurrent accept by
    // another technician and could resurrect a superseded offer.
    if (dispatch.status === 'ACCEPTED') {
      // Idempotent accept: a double tap / retried request by the technician
      // who already won returns the same success instead of "taken".
      const mine = await this.prisma.bookingItem.findUnique({
        where: { id: dispatch.bookingItemId },
        select: { technicianId: true },
      });
      if (mine?.technicianId === technician.id) {
        return this.fullAssignedBooking(dispatch.bookingId, technician);
      }
      throw new ConflictException('This offer has already been accepted');
    }
    if (!ACCEPTABLE_DISPATCH_STATES.includes(String(dispatch.status))) {
      throw new ConflictException(
        `This offer is no longer valid (status: ${dispatch.status})`,
      );
    }
    // Always enforce current 25 km proximity on accept (prevents a technician who
    // received an offer in Ahmedabad and moved to Surat from accepting it).
    {
      const openItemLoc = await this.prisma.bookingItem.findUnique({
        where: { id: dispatch.bookingItemId },
        select: {
          booking: { select: { serviceLatitude: true, serviceLongitude: true } },
        },
      });
      if (!this.isWithinRadiusNow(technician, openItemLoc?.booking, dispatch.distanceKm)) {
        throw new ConflictException(
          'This service request is outside your 25 km service radius.',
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
          // 0. Serialize concurrent item acceptances on the same parent booking
          // to prevent write-skew races between multi-item transitions.
          if (typeof (tx as any).$queryRaw === 'function') {
            await (tx as any).$queryRaw`SELECT id FROM "bookings" WHERE id = ${bookingId} FOR UPDATE`;
          }

          // 1. Lock the booking item and verify availability
          const item = await tx.bookingItem.findUnique({
            where: { id: bookingItemId },
            include: {
              booking: true,
              service: {
                select: {
                  categoryId: true,
                  subCategory: { select: { slug: true } },
                  Category: { select: { id: true, slug: true, parentId: true } },
                },
              },
            },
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

          // Enforce current skill match even if a stale dispatch existed prior
          // to a skill removal from the technician's profile.
          const itemCategoryId = (item as any).categoryIdSnapshot ?? (item as any).service?.categoryId ?? null;
          const itemParentCategoryId = (item as any).service?.Category?.parentId ?? null;
          const itemCategorySlug = (item as any).service?.Category?.slug ?? null;
          if (
            (itemCategoryId || itemCategorySlug) &&
            Array.isArray((technician as any).skills) &&
            !technicianHasCategorySkill((technician as any).skills, {
              categoryId: itemCategoryId,
              parentCategoryId: itemParentCategoryId,
              categorySlug: itemCategorySlug,
            })
          ) {
            throw new ForbiddenException(
              'This service category is not in your selected skills.',
            );
          }

          const isVrvItem =
            (item as any).service?.subCategory?.slug === 'vrv-ac' ||
            item.serviceTitleSnapshot?.toLowerCase().includes('vrv') ||
            item.serviceTitleSnapshot?.toLowerCase().includes('vrf');
          if (isVrvItem && !this.hasVrvCapability(technician)) {
            throw new ForbiddenException(
              'This commercial VRV/VRF request requires specialized capability.',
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
          // Claim from any still-acceptable state (live, viewed, passed on,
          // lapsed) under the booking row lock: exactly one technician wins;
          // count = 0 means it was superseded or withdrawn meanwhile.
          const dispatchClaimed = await tx.bookingDispatch.updateMany({
            where: { id: dispatch!.id, status: { in: ACCEPTABLE_DISPATCH_STATES as any } },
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
              id: { not: dispatch!.id },
              status: { in: ['OFFERED', 'VIEWED', 'REJECTED', 'EXPIRED'] },
            },
            data: {
              status: 'SUPERSEDED',
            },
          });

          // 5. Evaluate overall booking status across all items (serialized by FOR UPDATE)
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
              ...(item.booking.technicianId
                ? {}
                : {
                    technicianId: technician.id,
                    assignedAt: new Date(),
                    acceptedAt: new Date(),
                  }),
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

    // Withdraw competing offers once per socket (deduplicated across technician rooms)
    // and bump Nearby Leads cache versions for winner & competitors.
    void bumpNearbyVersion(this.redis, technician.id);
    void withdrawDispatchOffers(
      this.prisma,
      this.realtimeService,
      {
        bookingId,
        bookingItemId,
        exceptTechnicianProfileId: technician.id,
        reason: 'ASSIGNED_TO_OTHER',
      },
      this.notificationsService,
      this.redis,
    );

    let signedPhoto = technician.profilePhoto || null;
    if (signedPhoto) {
      if (signedPhoto.startsWith('mock://')) {
        signedPhoto = null;
      } else {
        try {
          const resolved = await this.storageProvider.getSignedUrl(signedPhoto);
          signedPhoto = resolved && !resolved.startsWith('mock://') ? resolved : null;
        } catch {
          // keep original if signing fails
        }
      }
    }

    const computedDistanceKm =
      typeof technician.latitude === 'number' &&
      typeof technician.longitude === 'number' &&
      typeof updatedBooking?.serviceLatitude === 'number' &&
      typeof updatedBooking?.serviceLongitude === 'number'
        ? calculateHaversineDistanceKm(
            technician.latitude,
            technician.longitude,
            updatedBooking.serviceLatitude,
            updatedBooking.serviceLongitude,
          )
        : (typeof dispatch.distanceKm === 'number' ? dispatch.distanceKm : null);
    const etaMins =
      computedDistanceKm !== null && Number.isFinite(computedDistanceKm)
        ? Math.max(5, Math.round(computedDistanceKm * 3) + 5)
        : null;

    const assignmentPayload: any = {
      bookingId,
      bookingItemId,
      bookingNumber: updatedBooking!.bookingNumber,
      customerId: updatedBooking!.customerId,
      status: updatedBooking!.status,
      technicianId: technician.id,
      technicianUserId: technician.user.id,
      estimatedArrival: etaMins !== null ? `~${etaMins} min` : null,
      distanceKm: computedDistanceKm !== null ? Number(computedDistanceKm.toFixed(1)) : null,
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
        completedJobs: technician.totalRatings ?? 0,
        distance: computedDistanceKm !== null ? `${computedDistanceKm.toFixed(1)} km` : null,
        isTopRated: Number(technician.rating || 0) >= 4.7,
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
      this.redis.del(`booking:customer:${updatedBooking.customerId}:detail:${bookingId}`).catch(() => {});
      this.redis.del(`booking:tech-detail:${bookingId}`).catch(() => {});
      this.redis.del(`technician:p0:${technician.user.id}`).catch(() => {});
      this.redis.del(`technician:profile:${technician.user.id}`).catch(() => {});
      this.redis.del(`tech:profile:${technician.user.id}`).catch(() => {});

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
        spareParts: { where: { removedAt: null }, orderBy: { createdAt: 'asc' } },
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

  /** Full booking (with relations) for an assignment the technician already holds. */
  private async fullAssignedBooking(bookingId: string, technician: any) {
    const full = await this.prisma.booking.findUnique({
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
        spareParts: { where: { removedAt: null }, orderBy: { createdAt: 'asc' } },
      },
    });
    if (!full) throw new NotFoundException('Booking not found');
    const bLat = full.serviceLatitude ?? full.address?.latitude ?? null;
    const bLng = full.serviceLongitude ?? full.address?.longitude ?? null;
    const distanceKm =
      technician.latitude && technician.longitude && bLat && bLng
        ? calculateHaversineDistanceKm(technician.latitude, technician.longitude, bLat, bLng)
        : 0;
    return {
      ...full,
      items: (full.items || []).map((item: any) => {
        const canonicalApplianceCategory = this.resolveApplianceCategory(item);
        return {
          ...item,
          canonicalApplianceCategory,
          isAppliance: canonicalApplianceCategory !== null,
          diagnosticStatus: 'NOT_RECORDED',
          diagnostic: null,
        };
      }),
      distanceKm,
      idempotentReplay: true,
    };
  }

  private hasVrvCapability(tech: any): boolean {
    const capabilities = Array.isArray(tech?.capabilities) ? tech.capabilities : [];
    return Boolean(
      capabilities.includes('VRV_AC') ||
      capabilities.includes('COMMERCIAL_AC') ||
      capabilities.includes('VRF_SYSTEMS') ||
      tech?.bio?.toLowerCase().includes('vrv') ||
      tech?.bio?.toLowerCase().includes('vrf') ||
      tech?.experiences?.some((e: any) =>
        e.role?.toLowerCase().includes('vrv') ||
        e.role?.toLowerCase().includes('commercial') ||
        e.responsibilities?.toLowerCase().includes('vrv'),
      ),
    );
  }

  /**
   * Is the technician inside the 25 km dispatch radius of the booking right now?
   * Strictly refuses acceptance if valid current coordinates show >25 km (even
   * if GPS fix is older than the freshness threshold).
   */
  private isWithinRadiusNow(
    technician: any,
    booking: { serviceLatitude: number | null; serviceLongitude: number | null } | null | undefined,
    offeredDistanceKm: number | null | undefined,
  ): boolean {
    const coordsValid =
      typeof booking?.serviceLatitude === 'number' &&
      typeof booking?.serviceLongitude === 'number' &&
      typeof technician?.latitude === 'number' &&
      typeof technician?.longitude === 'number' &&
      Number.isFinite(booking.serviceLatitude) &&
      Number.isFinite(booking.serviceLongitude) &&
      Number.isFinite(technician.latitude) &&
      Number.isFinite(technician.longitude) &&
      !(technician.latitude === 0 && technician.longitude === 0);

    if (coordsValid) {
      const km = calculateHaversineDistanceKm(
        booking!.serviceLatitude as number,
        booking!.serviceLongitude as number,
        technician.latitude,
        technician.longitude,
      );
      if (!Number.isFinite(km) || km > TECHNICIAN_DISPATCH_RADIUS_KM) {
        return false;
      }
      const lastFix = technician?.lastLocationUpdatedAt
        ? new Date(technician.lastLocationUpdatedAt).getTime()
        : 0;
      const fresh = lastFix >= Date.now() - TECHNICIAN_LOCATION_MAX_AGE_SECONDS * 1000;
      if (fresh) return true;
      return typeof offeredDistanceKm === 'number' && offeredDistanceKm <= TECHNICIAN_DISPATCH_RADIUS_KM;
    }
    return false;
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
          status: { in: ['OFFERED', 'VIEWED'] },
        },
        orderBy: { createdAt: 'desc' },
      });
    }

    if (!dispatch) {
      throw new NotFoundException('Dispatch offer not found');
    }

    if (dispatch.status !== 'OFFERED' && dispatch.status !== 'VIEWED') {
      return { success: true }; // Already responded
    }

    // Conditional: a reject racing this technician's own accept (or a
    // supersede) must never overwrite the newer state.
    const rejected = await this.prisma.bookingDispatch.updateMany({
      where: { id: dispatch.id, status: { in: ['OFFERED', 'VIEWED'] } },
      data: {
        status: 'REJECTED',
        respondedAt: new Date(),
      },
    });
    if (!rejected || rejected.count === 0) {
      return { success: true };
    }
    // The technician's Nearby list must reflect the "not now" at once.
    void bumpNearbyVersion(this.redis, technician.id);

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
        status: { in: ['OFFERED', 'VIEWED'] },
        expiresAt: { gt: new Date() },
      },
    });

    if (activeOffersCount === 0) {
      this.logger.log(
        `[AssignmentService] All active offers rejected/expired for bookingItem=${dispatch.bookingItemId}. Triggering re-dispatch.`,
      );
      this.dispatchService.dispatchBooking(dispatch.bookingId, { reason: 'rejection' }).catch((err) => {
        this.logger.warn(`[AssignmentService] Auto re-dispatch failed: ${err?.message}`);
      });
    }

    return { success: true };
  }
}
