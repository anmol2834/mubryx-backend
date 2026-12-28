import { Injectable, Logger, Optional } from '@nestjs/common';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { bumpNearbyVersion } from './nearby-cache.util';
import { PrismaService } from '../../prisma/prisma.service';
import { RealtimeService } from '../../realtime/services/realtime.service';
import { REALTIME_EVENTS } from '../../realtime/constants/realtime-events.constant';
import { OnboardingStatus } from '../../generated/prisma/client';
import { NotificationsService } from '../notifications/notifications.service';
import {
  calculateHaversineDistanceKm,
  isCityMatch,
  isStateMatch,
} from '../../common/utils/geo.util';
import { technicianHasCategorySkill } from '../../common/utils/skill-match.util';

export const TECHNICIAN_DISPATCH_RADIUS_KM = 25.0; // Strictly 25 km radius
export const TECHNICIAN_LOCATION_MAX_AGE_SECONDS = 7200; // 2 hours max location staleness (background GPS tracks every 10 min)
export const DISPATCH_EXPIRATION_SECONDS = 900; // 15 minutes offer window (keeps offer active while booking searches)
/**
 * While a booking item is still unassigned, every eligible technician within
 * the radius is re-notified at this interval (until someone accepts). A
 * technician who rejected is snoozed for one interval, then reminded again.
 */
export const DISPATCH_REMINDER_INTERVAL_SECONDS = 600; // 10 minutes

const OPEN_ITEM_STATUSES = ['TECHNICIAN_SEARCHING', 'PENDING_MATCHING'];
const OPEN_BOOKING_STATUSES = ['TECHNICIAN_SEARCHING', 'PENDING_MATCHING', 'PARTIALLY_ASSIGNED'];
const CLOSED_DISPATCH_STATUSES = ['ACCEPTED', 'SUPERSEDED', 'CANCELLED'];

/** Why a dispatch round runs (logged; reminders use reminder wording). */
export type DispatchReason = 'new' | 'rejection' | 'reminder' | 'manual';

export interface DispatchResult {
  bookingId: string;
  candidateCount: number;
  dispatchedCount: number;
  excludedBreakdown: {
    missingLocation: number;
    staleLocation: number;
    outOfRange: number;
    skillMismatch: number;
    statusOrAvailability: number;
  };
  dispatchedOffers: Array<{
    dispatchId: string;
    bookingItemId: string;
    technicianId: string;
    distanceKm: number;
    expiresAt: Date;
  }>;
}

@Injectable()
export class DispatchService {
  private readonly logger = new Logger(DispatchService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtimeService: RealtimeService,
    private readonly notificationsService: NotificationsService,
    @Optional() private readonly redis?: RedisService,
  ) {}

  /**
   * Atomically decides which nearby technicians get an offer this round and
   * writes those offers, holding the booking row lock (the same lock
   * accept uses), then returns technicianId -> dispatchId for exactly the
   * offers this round created or reopened. Rules:
   *  - item or booking no longer open        -> nobody (someone accepted / cancelled)
   *  - ACCEPTED / SUPERSEDED / CANCELLED     -> never again
   *  - REJECTED less than one interval ago   -> snoozed ("not now")
   *  - OFFERED / VIEWED notified < interval  -> already has a live offer
   *  - new, lapsed, or snooze over           -> offered now
   * Reopens are compare-and-set on the status that was read, so a racing
   * accept/reject always wins over a stale reminder.
   */
  private async claimOffers(args: {
    bookingId: string;
    bookingItemId: string;
    candidates: Array<{ technicianId: string; distanceKm: number }>;
    expiresAt: Date;
  }): Promise<Map<string, string>> {
    const claimed = new Map<string, string>();
    if (args.candidates.length === 0) return claimed;

    const run = async (tx: any): Promise<Map<string, string>> => {
      if (typeof tx.$queryRaw === 'function') {
        await tx.$queryRaw`SELECT id FROM "bookings" WHERE id = ${args.bookingId} FOR UPDATE`;
      }
      if (tx.bookingItem?.findUnique) {
        const live = await tx.bookingItem.findUnique({
          where: { id: args.bookingItemId },
          select: { status: true, booking: { select: { status: true } } },
        });
        const itemOpen = live && OPEN_ITEM_STATUSES.includes(String(live.status));
        const bookingOpen = !live?.booking || OPEN_BOOKING_STATUSES.includes(String(live.booking.status));
        if (!itemOpen || !bookingOpen) return claimed;
      }

      const nowMs = Date.now();
      const ids = args.candidates.map((c) => c.technicianId);
      const existing: Array<{
        id: string;
        technicianId: string;
        status: string;
        expiresAt: Date | null;
        respondedAt: Date | null;
      }> =
        (await tx.bookingDispatch.findMany({
          where: { bookingItemId: args.bookingItemId, technicianId: { in: ids } },
          select: { id: true, technicianId: true, status: true, expiresAt: true, respondedAt: true },
        })) ?? [];
      const byTech = new Map(existing.map((d) => [d.technicianId, d]));
      // Allow a 20s jitter grace so a reminder firing right around the 10m TTL
      // never skips all technicians and doubles the interval to 20 minutes.
      const liveCutoff =
        nowMs +
        Math.max(
          0,
          (DISPATCH_EXPIRATION_SECONDS - DISPATCH_REMINDER_INTERVAL_SECONDS - 20) *
            1000,
        );

      const toCreate: Array<{ technicianId: string; distanceKm: number }> = [];
      const toReopen: Array<{ id: string; technicianId: string; status: string; distanceKm: number }> = [];
      for (const c of args.candidates) {
        const d = byTech.get(c.technicianId);
        if (!d) {
          toCreate.push(c);
          continue;
        }
        const status = String(d.status);
        if (CLOSED_DISPATCH_STATUSES.includes(status)) continue;
        if (status === 'REJECTED') {
          const at = d.respondedAt ? new Date(d.respondedAt).getTime() : 0;
          if (nowMs - at < DISPATCH_REMINDER_INTERVAL_SECONDS * 1000) continue;
        } else if (
          (status === 'OFFERED' || status === 'VIEWED') &&
          d.expiresAt &&
          new Date(d.expiresAt).getTime() > liveCutoff
        ) {
          continue;
        }
        toReopen.push({ id: d.id, technicianId: c.technicianId, status, distanceKm: c.distanceKm });
      }

      if (toCreate.length > 0) {
        const rows = {
          data: toCreate.map((c) => ({
            bookingId: args.bookingId,
            bookingItemId: args.bookingItemId,
            technicianId: c.technicianId,
            distanceKm: c.distanceKm,
            status: 'OFFERED',
            expiresAt: args.expiresAt,
          })),
          skipDuplicates: true,
        };
        if (typeof tx.bookingDispatch.createManyAndReturn === 'function') {
          const created = await tx.bookingDispatch.createManyAndReturn({
            ...rows,
            select: { id: true, technicianId: true },
          });
          for (const row of created ?? []) claimed.set(row.technicianId, row.id);
        } else {
          for (const c of toCreate) {
            const row = await tx.bookingDispatch.upsert({
              where: {
                bookingItemId_technicianId: {
                  bookingItemId: args.bookingItemId,
                  technicianId: c.technicianId,
                },
              },
              update: {},
              create: {
                bookingId: args.bookingId,
                bookingItemId: args.bookingItemId,
                technicianId: c.technicianId,
                distanceKm: c.distanceKm,
                status: 'OFFERED',
                expiresAt: args.expiresAt,
              },
            });
            if (row?.id) claimed.set(c.technicianId, row.id);
          }
        }
      }

      for (const d of toReopen) {
        const res = await tx.bookingDispatch.updateMany({
          where: { id: d.id, status: d.status },
          data: {
            status: 'OFFERED',
            expiresAt: args.expiresAt,
            distanceKm: d.distanceKm,
          },
        });
        if (res?.count === 1) claimed.set(d.technicianId, d.id);
      }
      return claimed;
    };

    if (typeof (this.prisma as any).$transaction === 'function') {
      return (this.prisma as any).$transaction(run, { timeout: 15000 });
    }
    return run(this.prisma);
  }

  async dispatchBooking(
    bookingId: string,
    opts: { reason?: DispatchReason } = {},
  ): Promise<DispatchResult> {
    const reason: DispatchReason = opts.reason ?? 'new';
    const isReminder = reason === 'reminder';
    this.logger.log(
      `[DispatchService] Starting dispatch for booking=${bookingId} reason=${reason}`,
    );

    const result: DispatchResult = {
      bookingId,
      candidateCount: 0,
      dispatchedCount: 0,
      excludedBreakdown: {
        missingLocation: 0,
        staleLocation: 0,
        outOfRange: 0,
        skillMismatch: 0,
        statusOrAvailability: 0,
      },
      dispatchedOffers: [],
    };

    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        customer: true,
        address: true,
        items: {
          include: {
            service: {
              include: {
                subCategory: true,
                Category: {
                  select: { id: true, slug: true, parentId: true },
                },
              },
            },
          },
        },
      },
    });

    if (!booking) {
      this.logger.error(`[DispatchService] Booking ${bookingId} not found`);
      return result;
    }

    const eligibleBookingStatuses = [
      'TECHNICIAN_SEARCHING',
      'PENDING_MATCHING',
      'PARTIALLY_ASSIGNED',
    ];
    if (!eligibleBookingStatuses.includes(booking.status)) {
      this.logger.log(
        `[DispatchService] Booking ${bookingId} is in status ${booking.status}. Skipping dispatch.`,
      );
      return result;
    }

    if (
      typeof booking.serviceLatitude !== 'number' ||
      typeof booking.serviceLongitude !== 'number' ||
      !Number.isFinite(booking.serviceLatitude) ||
      !Number.isFinite(booking.serviceLongitude) ||
      (booking.serviceLatitude === 0 && booking.serviceLongitude === 0)
    ) {
      // Auto-heal missing service coordinates using PostalDirectory or CityDirectory
      let healedLat: number | null = null;
      let healedLng: number | null = null;
      const pin =
        booking.servicePostalCode ||
        booking.snapshotPostalCode ||
        booking.address?.verifiedPostalCode ||
        booking.address?.postalCode ||
        booking.snapshotAddress?.match(/\b([1-9][0-9]{5})\b/)?.[1];

      if (pin) {
        const postalRec = await this.prisma.postalDirectory.findFirst({
          where: { postalCode: pin },
          include: { primaryCity: true },
        });
        if (postalRec?.latitude && postalRec?.longitude) {
          healedLat = postalRec.latitude;
          healedLng = postalRec.longitude;
        } else if (
          postalRec?.primaryCity?.centerLat &&
          postalRec?.primaryCity?.centerLng
        ) {
          healedLat = postalRec.primaryCity.centerLat;
          healedLng = postalRec.primaryCity.centerLng;
        }
      }

      if (!healedLat && booking.serviceCityId) {
        const cityRec = await this.prisma.cityDirectory.findUnique({
          where: { id: booking.serviceCityId },
        });
        if (cityRec?.centerLat && cityRec?.centerLng) {
          healedLat = cityRec.centerLat;
          healedLng = cityRec.centerLng;
        }
      }

      if (healedLat && healedLng) {
        booking.serviceLatitude = healedLat;
        booking.serviceLongitude = healedLng;
        await this.prisma.booking.update({
          where: { id: bookingId },
          data: { serviceLatitude: healedLat, serviceLongitude: healedLng },
        });
        this.logger.log(
          `[DispatchService] Healed missing service coordinates for booking ${bookingId} to (${healedLat}, ${healedLng})`,
        );
      } else {
        this.logger.error(
          `[DispatchService] Booking ${bookingId} lacks verified authoritative service coordinates (lat=${booking.serviceLatitude}, lng=${booking.serviceLongitude})`,
        );
        return result;
      }
    }

    // Identify items that still require technician matching
    const unassignedItems = booking.items.filter(
      (item) =>
        item.status === 'PENDING_MATCHING' ||
        item.status === 'TECHNICIAN_SEARCHING',
    );

    if (unassignedItems.length === 0) {
      this.logger.log(
        `[DispatchService] No unassigned items needing dispatch for booking=${bookingId}`,
      );
      return result;
    }

    const expiresAt = new Date(Date.now() + DISPATCH_EXPIRATION_SECONDS * 1000);
    const freshnessCutoff = new Date(
      Date.now() - TECHNICIAN_LOCATION_MAX_AGE_SECONDS * 1000,
    );

    // Retrieve all online, active, and approved candidate technicians once per booking.
    // Online JOB_BASED engineers are eligible for nearby retail task-based requests too;
    // offline JOB_BASED engineers are strictly excluded here (`isOnline: true`).
    const eligibleTechnicians = await this.prisma.technicianProfile.findMany({
      where: {
        onboardingStatus: OnboardingStatus.APPROVED,
        isOnline: true,
        user: {
          isActive: true,
        },
      },
      include: {
        user: true,
        skills: true,
        experiences: true,
      },
    });

    result.candidateCount = eligibleTechnicians.length;

    for (const item of unassignedItems) {
      const categoryId = (item as any).categoryIdSnapshot ?? item.service?.categoryId;
      const categoryObj = (item.service as any)?.Category ?? (item.service as any)?.category;
      const parentCategoryId = categoryObj?.parentId ?? null;
      const categorySlug = categoryObj?.slug ?? null;
      if (!categoryId && !categorySlug) {
        this.logger.warn(
          `[DispatchService] BookingItem ${item.id} (${item.serviceTitleSnapshot}) has no resolvable categoryId. Skipping item dispatch.`,
        );
        continue;
      }

      const isVrvService =
        (item.service as any)?.subCategory?.slug === 'vrv-ac' ||
        item.serviceTitleSnapshot?.toLowerCase().includes('vrv') ||
        item.serviceTitleSnapshot?.toLowerCase().includes('vrf');

      this.logger.log(
        `[DispatchService] Dispatching BookingItem ${item.id} (${item.serviceTitleSnapshot}) for categoryId=${categoryId} isVrv=${isVrvService} within ${TECHNICIAN_DISPATCH_RADIUS_KM}km`,
      );

      const lat0 = booking.serviceLatitude;
      const lng0 = booking.serviceLongitude;
      const targetPin = (booking.servicePostalCode || booking.snapshotPostalCode || booking.snapshotAddress?.match(/\b([1-9][0-9]{5})\b/)?.[1] || '').trim();
      const targetCity = (booking.snapshotCity || '').toLowerCase().trim();

      // Strict Skill + Geo Evaluator (never cross-skills to unrelated categories)
      const evaluateTech = (
        tech: any,
        maxRadiusKm: number,
        allowCoordHeal: boolean,
      ) => {
        const techAny = tech as any;

        // Specialized commercial VRV/VRF check
        if (isVrvService) {
          const capabilities = Array.isArray(techAny.capabilities) ? techAny.capabilities : [];
          const hasVrvCapability =
            capabilities.includes('VRV_AC') ||
            capabilities.includes('COMMERCIAL_AC') ||
            capabilities.includes('VRF_SYSTEMS') ||
            techAny.bio?.toLowerCase().includes('vrv') ||
            techAny.bio?.toLowerCase().includes('vrf') ||
            techAny.experiences?.some((e: any) =>
              e.role?.toLowerCase().includes('vrv') ||
              e.role?.toLowerCase().includes('commercial') ||
              e.responsibilities?.toLowerCase().includes('vrv')
            );
          if (!hasVrvCapability) return null;
        }

        // Strict mandatory skill check: only technicians who explicitly hold
        // this service category skill may receive offers or notifications.
        const hasSkill = technicianHasCategorySkill(techAny.skills, {
          categoryId,
          parentCategoryId,
          categorySlug,
        });
        if (!hasSkill) {
          result.excludedBreakdown.skillMismatch++;
          return null;
        }

        // Reject missing or stale GPS fixes (> 2 hours old)
        if (
          !techAny.lastLocationUpdatedAt ||
          new Date(techAny.lastLocationUpdatedAt) < freshnessCutoff
        ) {
          result.excludedBreakdown.staleLocation++;
          return null;
        }

        // Coordinate Resolution (Strict real coordinates, no artificial drift jump)
        let tLat = techAny.latitude;
        let tLng = techAny.longitude;

        const hasValidCoords =
          typeof tLat === 'number' &&
          typeof tLng === 'number' &&
          Number.isFinite(tLat) &&
          Number.isFinite(tLng) &&
          (tLat !== 0 || tLng !== 0);

        if (!hasValidCoords) {
          if (allowCoordHeal) {
            const techCity = (techAny.currentCity || '').toLowerCase().trim();
            const isCityMatch = targetCity && techCity && (techCity.includes(targetCity) || targetCity.includes(techCity));
            if (isCityMatch) {
              tLat = lat0;
              tLng = lng0;
            } else {
              result.excludedBreakdown.missingLocation++;
              return null;
            }
          } else {
            result.excludedBreakdown.missingLocation++;
            return null;
          }
        }

        // Real Physical Haversine Distance
        const distance = calculateHaversineDistanceKm(lat0, lng0, tLat, tLng);
        if (!Number.isFinite(distance) || distance > maxRadiusKm) {
          result.excludedBreakdown.outOfRange++;
          return null;
        }

        return { tech, distance };
      };

      // Strictly within 25 km radius AND strict Skill Match (no cross-category fallback)
      const matches: Array<{ tech: any; distance: number }> = [];
      for (const tech of eligibleTechnicians) {
        const m = evaluateTech(tech, TECHNICIAN_DISPATCH_RADIUS_KM, false);
        if (m) matches.push(m);
      }

      // Sort by nearest technician
      matches.sort((a, b) => a.distance - b.distance);

      // Decide AND write this round's offers atomically, under the same
      // booking-row lock accept takes (see claimOffers). Concurrent rounds for
      // one booking (new, reminder, post-rejection, manual) and accepts are
      // serialized, so a technician is never double-notified within a round
      // window and an offer is never re-opened after someone accepted.
      const claimed = await this.claimOffers({
        bookingId: booking.id,
        bookingItemId: item.id,
        candidates: matches.map((m) => ({
          technicianId: m.tech.id,
          distanceKm: m.distance,
        })),
        expiresAt,
      });
      const toNotify = matches.filter((m) => claimed.has(m.tech.id));

      this.logger.log(
        `[DispatchService] item ${item.id} (${item.serviceTitleSnapshot}): ${matches.length} nearby within ${TECHNICIAN_DISPATCH_RADIUS_KM}km, ${toNotify.length} offered this round (${reason}).`,
      );

      // Notify after the claim committed (pushes/sockets never run under a lock).
      await Promise.all(
        toNotify.map(async (match) => {
          const dispatchId = claimed.get(match.tech.id)!;
          result.dispatchedCount++;
          result.dispatchedOffers.push({
            dispatchId,
            bookingItemId: item.id,
            technicianId: match.tech.id,
            distanceKm: match.distance,
            expiresAt,
          });

          const itemTax = Math.round(item.lineTotal * 0.18 * 100) / 100;
          const itemTotalWithTax =
            Math.round((item.lineTotal + itemTax) * 100) / 100;

          const isOutsideCoverage =
            booking.coverageStatus === 'UNAVAILABLE' ||
            booking.coverageStatus === 'TEMPORARILY_UNVERIFIABLE' ||
            Boolean(booking.customerNotes && booking.customerNotes.includes('[OUT_OF_STANDARD_COVERAGE]'));

          const payload = {
            type: 'NEW_BOOKING',
            eventType: 'booking:incoming',
            isReminder,
            dispatchId,
            // Monotonic per offer write: clients keep the newest event only.
            offerVersion: expiresAt.getTime(),
            bookingId: booking.id,
            bookingItemId: item.id,
            bookingNumber: booking.bookingNumber,
            status: item.status,
            bookingStatus: booking.status,
            bookingType: booking.bookingType,
            scheduledAt: booking.scheduledAt,
            customerName: booking.customer?.name || 'Customer',
            customerPhone: booking.customer?.phone || null,
            customer: {
              name: booking.customer?.name || 'Customer',
              phone: booking.customer?.phone || null,
            },
            serviceLocation: {
              latitude: booking.serviceLatitude,
              longitude: booking.serviceLongitude,
              address: booking.snapshotAddress,
              landmark: booking.snapshotLandmark,
              city: booking.snapshotCity,
            },
            address: {
              completeAddress: booking.snapshotAddress,
              landmark: booking.snapshotLandmark,
              latitude: booking.serviceLatitude,
              longitude: booking.serviceLongitude,
            },
            serviceSummary: item.serviceTitleSnapshot,
            categoryName: item.categoryNameSnapshot,
            itemQuantity: item.quantity,
            itemPrice: item.unitPrice,
            itemTotal: item.lineTotal,
            customerArea: booking.snapshotCity || 'Nearby',
            distanceKm: Number(match.distance.toFixed(1)),
            isOutsideCoverage,
            coverageNotice: isOutsideCoverage ? 'OUT_OF_STANDARD_AREA' : 'STANDARD_COVERAGE',
            pricing: {
              subtotal: item.lineTotal,
              discount: item.discount,
              tax: itemTax,
              totalAmount: itemTotalWithTax,
            },
            totalAmount: itemTotalWithTax,
            expiresAt: expiresAt.toISOString(),
          };

          const title = isOutsideCoverage
            ? `⚠️ Out of Area Request: ${item.serviceTitleSnapshot}`
            : isReminder
              ? `Still waiting for a technician: ${item.serviceTitleSnapshot}`
              : `New Service Request: ${item.serviceTitleSnapshot}`;
          const message = isOutsideCoverage
            ? `[Outside Standard Area - ${match.distance.toFixed(1)} km away] Customer requested service outside standard coverage. You can accept exceptionally.`
            : `${item.serviceTitleSnapshot} • Distance: ${match.distance.toFixed(1)} km`;

          // Persist the notification. A reminder refreshes the technician's
          // existing request notification for THIS booking item instead of
          // overwriting another item or adding a new row every 10 minutes.
          const prior = isReminder
            ? await this.prisma.notification.findFirst({
                where: {
                  recipientId: match.tech.user.id,
                  bookingId: booking.id,
                  type: 'booking:incoming',
                  metadata: { path: ['bookingItemId'], equals: item.id },
                },
                select: { id: true },
                orderBy: { createdAt: 'desc' },
              })
            : null;
          if (prior) {
            await this.prisma.notification.update({
              where: { id: prior.id },
              data: { title, message, isRead: false, metadata: payload },
            });
          } else {
            await this.prisma.notification.create({
              data: {
                recipientId: match.tech.user.id,
                type: 'booking:incoming',
                title,
                message,
                bookingId: booking.id,
                metadata: payload,
              },
            });
          }

          // Emit live socket modal/request events ONLY to technician rooms (never customer user room)
          if (match.tech.isOnline === true) {
            const techRooms = [`technician:${match.tech.user.id}`, `technician:${match.tech.id}`];
            this.realtimeService.emitToRooms(techRooms, 'booking:incoming', payload);
            this.realtimeService.emitToRooms(techRooms, 'booking:dispatch_offer', payload);
            this.realtimeService.emitToRooms(techRooms, 'booking:new_nearby', payload);
            this.realtimeService.emitToRooms(
              techRooms,
              REALTIME_EVENTS.NOTIFICATION.CREATED,
              {
                id: dispatchId,
                userId: match.tech.user.id,
                type: 'booking:incoming',
                title,
                body: message,
                data: payload,
                createdAt: new Date().toISOString(),
              },
            );
          }

          void bumpNearbyVersion(this.redis, match.tech.id);

          // Always dispatch background OS push notification asynchronously without blocking
          // High-importance booking_requests channel with new_job_alert alarm sound
          this.notificationsService.sendBookingRequest(
            match.tech.user.id,
            payload,
          ).catch((e) => {
            this.logger.debug(`Push dispatch failure for tech ${match.tech.id}: ${e?.message}`);
          });

          this.logger.log(
            `[DispatchService] Emitted booking:incoming, dispatch_offer & push for itemId=${item.id} to techId=${match.tech.id} userId=${match.tech.user.id} (${match.distance.toFixed(1)}km)`,
          );
        }),
      );
    }

    return result;
  }
}
