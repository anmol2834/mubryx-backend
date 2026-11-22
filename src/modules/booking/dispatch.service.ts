import { Injectable, Logger } from '@nestjs/common';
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

export const TECHNICIAN_DISPATCH_RADIUS_KM = 25.0; // Strictly 25 km radius
export const TECHNICIAN_LOCATION_MAX_AGE_SECONDS = 7200; // 2 hours max location staleness (background GPS tracks every 10 min)
export const DISPATCH_EXPIRATION_SECONDS = 900; // 15 minutes offer window (keeps offer active while booking searches)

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
  ) {}

  async dispatchBooking(bookingId: string): Promise<DispatchResult> {
    this.logger.log(
      `[DispatchService] Starting dispatch for booking=${bookingId}`,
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
              include: { subCategory: true },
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

    for (const item of unassignedItems) {
      const categoryId = item.service?.categoryId;
      if (!categoryId) {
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

      // Retrieve all active and approved candidate technicians
      const eligibleTechnicians = await this.prisma.technicianProfile.findMany({
        where: {
          onboardingStatus: {
            in: [OnboardingStatus.APPROVED, OnboardingStatus.SUBMITTED],
          },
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

      result.candidateCount += eligibleTechnicians.length;

      // Multi-Tier Never-Fail Evaluator
      const evaluateTech = (
        tech: any,
        maxRadiusKm: number,
        requireSkill: boolean,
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

        // Skill check
        if (requireSkill && Array.isArray(techAny.skills) && techAny.skills.length > 0) {
          const hasSkill = techAny.skills.some((s: any) => s.id === categoryId);
          if (!hasSkill) return null;
        }

        // Check location staleness (max 2 hours staleness window since background GPS tracks every 10 min)
        if (techAny.lastLocationUpdatedAt && new Date(techAny.lastLocationUpdatedAt) < freshnessCutoff) {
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

      // Tier 1: Strictly within 25 km radius with Skill Match
      let matches: Array<{ tech: any; distance: number }> = [];
      for (const tech of eligibleTechnicians) {
        const m = evaluateTech(tech, TECHNICIAN_DISPATCH_RADIUS_KM, true, false);
        if (m) matches.push(m);
      }

      // Tier 2: Within 25 km radius - Generalist / Cross-Skilling Fallback (if no strict skill match)
      if (matches.length === 0 && !isVrvService) {
        this.logger.log(
          `[DispatchService] Tier 1 found 0 candidates. Checking Tier 2 generalist technicians within ${TECHNICIAN_DISPATCH_RADIUS_KM} km for itemId=${item.id}`,
        );
        for (const tech of eligibleTechnicians) {
          const m = evaluateTech(tech, TECHNICIAN_DISPATCH_RADIUS_KM, false, false);
          if (m) matches.push(m);
        }
      }

      // A technician who already rejected this item must never be offered it
      // again (re-dispatch after rejection used to resurrect their offer).
      const rejected = await this.prisma.bookingDispatch.findMany({
        where: { bookingItemId: item.id, status: 'REJECTED' },
        select: { technicianId: true },
      });
      if (Array.isArray(rejected) && rejected.length > 0) {
        const rejectedIds = new Set(rejected.map((r) => r.technicianId));
        const before = matches.length;
        matches = matches.filter((m) => !rejectedIds.has(m.tech.id));
        if (before !== matches.length) {
          this.logger.log(
            `[DispatchService] Skipped ${before - matches.length} technician(s) who already rejected item ${item.id}`,
          );
        }
      }

      // Sort by nearest technician
      matches.sort((a, b) => a.distance - b.distance);

      this.logger.log(
        `[DispatchService] Found ${matches.length} eligible technicians within ${TECHNICIAN_DISPATCH_RADIUS_KM}km for item ${item.id} (${item.serviceTitleSnapshot}).`,
      );

      // Process eligible technician offers concurrently in parallel
      await Promise.all(
        matches.map(async (match) => {
          const dispatch = await this.prisma.bookingDispatch.upsert({
            where: {
              bookingItemId_technicianId: {
                bookingItemId: item.id,
                technicianId: match.tech.id,
              },
            },
            update: {
              status: 'OFFERED',
              expiresAt,
              distanceKm: match.distance,
              bookingId: booking.id,
            },
            create: {
              bookingId: booking.id,
              bookingItemId: item.id,
              technicianId: match.tech.id,
              distanceKm: match.distance,
              status: 'OFFERED',
              expiresAt,
            },
          });

          result.dispatchedCount++;
          result.dispatchedOffers.push({
            dispatchId: dispatch.id,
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
            dispatchId: dispatch.id,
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

          // Persist Notification in DB
          await this.prisma.notification.create({
            data: {
              recipientId: match.tech.user.id,
              type: 'booking:incoming',
              title: isOutsideCoverage
                ? `⚠️ Out of Area Request: ${item.serviceTitleSnapshot}`
                : `New Service Request: ${item.serviceTitleSnapshot}`,
              message: isOutsideCoverage
                ? `[Outside Standard Area - ${match.distance.toFixed(1)} km away] Customer requested service outside standard coverage. You can accept exceptionally.`
                : `${item.serviceTitleSnapshot} • Distance: ${match.distance.toFixed(1)} km`,
              bookingId: booking.id,
              metadata: payload,
            },
          });

          // Emit live socket modal/request events if technician is online or connected
          if (match.tech.isOnline !== false) {
            // One packet per technician-app socket (technician rooms only — the
            // customer app of the same person must never see job offers).
            this.realtimeService.emitToRooms(
              [`technician:${match.tech.user.id}`, `technician:${match.tech.id}`],
              'booking:incoming',
              payload,
            );
            this.realtimeService.emitToTechnician(
              match.tech.user.id,
              'booking:dispatch_offer',
              payload,
            );
            this.realtimeService.emitToTechnician(
              match.tech.user.id,
              'booking:new_nearby',
              payload,
            );
            this.realtimeService.emitNotification(match.tech.user.id, {
              id: dispatch.id,
              userId: match.tech.user.id,
              type: 'booking:incoming',
              title: `New Service Request: ${item.serviceTitleSnapshot}`,
              body: `${item.serviceTitleSnapshot} • Distance: ${match.distance.toFixed(1)} km`,
              data: payload,
              createdAt: new Date().toISOString(),
            });
          }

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
