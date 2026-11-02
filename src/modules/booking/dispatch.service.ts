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
export const TECHNICIAN_LOCATION_MAX_AGE_SECONDS = 86400; // 24-hour freshness window for active dispatch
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
            service: true,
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
      this.logger.error(
        `[DispatchService] Booking ${bookingId} lacks verified authoritative service coordinates (lat=${booking.serviceLatitude}, lng=${booking.serviceLongitude})`,
      );
      return result;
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

      this.logger.log(
        `[DispatchService] Dispatching BookingItem ${item.id} (${item.serviceTitleSnapshot}) for categoryId=${categoryId} within ${TECHNICIAN_DISPATCH_RADIUS_KM}km`,
      );

      // Two-Stage Geographic Algorithm:
      // Stage 1: Bounding-box database prefilter capable of containing the 25.0 km radius circle
      const lat0 = booking.serviceLatitude;
      const lng0 = booking.serviceLongitude;
      const deltaLat = TECHNICIAN_DISPATCH_RADIUS_KM / 110.574; // ~110.574 km per degree latitude
      const radLat = (lat0 * Math.PI) / 180;
      const cosLat = Math.cos(radLat);
      const safeCos = Math.abs(cosLat) > 0.01 ? Math.abs(cosLat) : 1;
      const deltaLng = TECHNICIAN_DISPATCH_RADIUS_KM / (111.32 * safeCos);

      const whereCondition: any = {
        isOnline: true,
        onboardingStatus: {
          in: [OnboardingStatus.APPROVED, OnboardingStatus.SUBMITTED],
        },
        latitude: {
          gte: lat0 - deltaLat,
          lte: lat0 + deltaLat,
        },
        longitude: {
          gte: lng0 - deltaLng,
          lte: lng0 + deltaLng,
        },
        OR: [
          { lastLocationUpdatedAt: { gte: freshnessCutoff } },
          { lastLocationUpdatedAt: null },
        ],
        skills: {
          some: {
            id: categoryId,
          },
        },
      };

      const eligibleTechnicians = await this.prisma.technicianProfile.findMany({
        where: whereCondition,
        include: {
          user: true,
          skills: true,
        },
      });

      result.candidateCount += eligibleTechnicians.length;

      const matches: Array<{ tech: any; distance: number }> = [];
      for (const tech of eligibleTechnicians) {
        const techAny = tech as any;
        // Status & availability check
        const isApproved =
          techAny.onboardingStatus !== undefined
            ? techAny.onboardingStatus === OnboardingStatus.APPROVED ||
              techAny.onboardingStatus === OnboardingStatus.SUBMITTED
            : techAny.user?.isApproved !== undefined
              ? techAny.user.isApproved
              : true;
        const isActive =
          techAny.user?.isActive !== false && techAny.user?.isSuspended !== true;
        const isOnline = techAny.isOnline !== false;

        if (!isApproved || !isActive || !isOnline) {
          result.excludedBreakdown.statusOrAvailability++;
          continue;
        }

        // Skill check if skills are populated
        if (Array.isArray(techAny.skills) && techAny.skills.length > 0) {
          const hasSkill = techAny.skills.some((s: any) => s.id === categoryId);
          if (!hasSkill) {
            result.excludedBreakdown.skillMismatch++;
            continue;
          }
        }

        // Coordinate validity check
        if (
          typeof techAny.latitude !== 'number' ||
          typeof techAny.longitude !== 'number' ||
          !Number.isFinite(techAny.latitude) ||
          !Number.isFinite(techAny.longitude) ||
          (techAny.latitude === 0 && techAny.longitude === 0)
        ) {
          result.excludedBreakdown.missingLocation++;
          continue;
        }

        // Freshness check (verified if timestamp is present)
        const locTime =
          techAny.lastLocationUpdatedAt || techAny.locationUpdatedAt;
        if (locTime) {
          const ageSeconds = (Date.now() - new Date(locTime).getTime()) / 1000;
          if (ageSeconds > TECHNICIAN_LOCATION_MAX_AGE_SECONDS) {
            result.excludedBreakdown.staleLocation++;
            continue;
          }
        }

        // Radial Geodesic Verification (Haversine <= 25.0 km)
        const distance = calculateHaversineDistanceKm(
          lat0,
          lng0,
          tech.latitude,
          tech.longitude,
        );

        if (
          distance > TECHNICIAN_DISPATCH_RADIUS_KM ||
          !Number.isFinite(distance)
        ) {
          this.logger.debug(
            `[DispatchService] Excluded techId=${tech.id} (${tech.fullName}): distance ${distance.toFixed(1)}km > ${TECHNICIAN_DISPATCH_RADIUS_KM}km limit`,
          );
          result.excludedBreakdown.outOfRange++;
          continue;
        }

        matches.push({ tech, distance });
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
              title: `New Service Request: ${item.serviceTitleSnapshot}`,
              message: `${item.serviceTitleSnapshot} • Distance: ${match.distance.toFixed(1)} km`,
              bookingId: booking.id,
              metadata: payload,
            },
          });

          // Only emit live socket modal/request events if technician is online
          if (match.tech.isOnline) {
            this.realtimeService.emitToTechnician(
              match.tech.user.id,
              'booking:incoming',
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
          this.notificationsService.sendBookingRequest(
            match.tech.user.id,
            payload,
          ).catch((e) => {
            this.logger.debug(`Push dispatch failure for tech ${match.tech.id}: ${e?.message}`);
          });

          this.logger.log(
            `[DispatchService] Emitted booking:incoming & notification for itemId=${item.id} to techId=${match.tech.id} userId=${match.tech.user.id} (${match.distance.toFixed(1)}km)`,
          );
        }),
      );
    }

    return result;
  }
}
