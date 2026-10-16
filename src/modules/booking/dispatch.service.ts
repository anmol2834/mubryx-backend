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

const TECHNICIAN_DISPATCH_RADIUS_KM = 30; // Configurable radius (30 km)
const TECHNICIAN_LOCATION_MAX_AGE_SECONDS = 3600; // 1 hour freshness
const DISPATCH_EXPIRATION_SECONDS = 60; // 60 seconds to accept

@Injectable()
export class DispatchService {
  private readonly logger = new Logger(DispatchService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtimeService: RealtimeService,
    private readonly notificationsService: NotificationsService,
  ) {}

  async dispatchBooking(bookingId: string) {
    this.logger.log(
      `[DispatchService] Starting dispatch for booking=${bookingId}`,
    );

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
      return;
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
      return;
    }

    if (!booking.serviceLatitude || !booking.serviceLongitude) {
      this.logger.error(
        `[DispatchService] Booking ${bookingId} lacks service coordinates`,
      );
      return;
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
      return;
    }

    const bookingCity = (booking.snapshotCity || '').trim();
    const bookingState = (booking.snapshotState || '').trim();
    const expiresAt = new Date(Date.now() + DISPATCH_EXPIRATION_SECONDS * 1000);

    for (const item of unassignedItems) {
      const categoryId = item.service?.categoryId;
      if (!categoryId) {
        this.logger.warn(
          `[DispatchService] BookingItem ${item.id} (${item.serviceTitleSnapshot}) has no resolvable categoryId. Skipping item dispatch.`,
        );
        continue;
      }

      this.logger.log(
        `[DispatchService] Dispatching BookingItem ${item.id} (${item.serviceTitleSnapshot}) for categoryId=${categoryId} in city=${bookingCity || 'all'}`,
      );

      // Two-Stage Geographic Algorithm:
      // Stage 1: Bounding-box database prefilter capable of containing the 30 km radius circle
      // 1 deg latitude ≈ 111.32 km.
      const hasCoords =
        typeof booking.serviceLatitude === 'number' &&
        typeof booking.serviceLongitude === 'number' &&
        booking.serviceLatitude !== 0 &&
        booking.serviceLongitude !== 0;

      const whereCondition: any = {
        isOnline: true,
        onboardingStatus: {
          in: [OnboardingStatus.APPROVED, OnboardingStatus.SUBMITTED],
        },
        latitude: { not: null },
        longitude: { not: null },
        skills: {
          some: {
            id: categoryId,
          },
        },
      };

      if (hasCoords) {
        const lat0 = booking.serviceLatitude!;
        const lng0 = booking.serviceLongitude!;
        const deltaLat = TECHNICIAN_DISPATCH_RADIUS_KM / 111.32;
        const radLat = (lat0 * Math.PI) / 180;
        const cosLat = Math.cos(radLat);
        const safeCos = Math.abs(cosLat) > 0.01 ? Math.abs(cosLat) : 1;
        const deltaLng = TECHNICIAN_DISPATCH_RADIUS_KM / (111.32 * safeCos);

        whereCondition.latitude = {
          gte: lat0 - deltaLat,
          lte: lat0 + deltaLat,
        };
        whereCondition.longitude = {
          gte: lng0 - deltaLng,
          lte: lng0 + deltaLng,
        };
      } else if (bookingCity) {
        // Fallback: If service coordinates are absent, use administrative city filtering
        whereCondition.OR = [
          { currentCity: { contains: bookingCity, mode: 'insensitive' } },
          { currentCity: { equals: bookingCity, mode: 'insensitive' } },
        ];
      }

      const eligibleTechnicians = await this.prisma.technicianProfile.findMany({
        where: whereCondition,
        include: {
          user: true,
        },
      });

      const matches = [];
      for (const tech of eligibleTechnicians) {
        // Stage 2: Exact radial verification (Haversine distance <= 30.0 km)
        if (hasCoords && tech.latitude && tech.longitude) {
          const distance = calculateHaversineDistanceKm(
            booking.serviceLatitude,
            booking.serviceLongitude,
            tech.latitude,
            tech.longitude,
          );

          if (distance > TECHNICIAN_DISPATCH_RADIUS_KM) {
            this.logger.debug(
              `[DispatchService] Excluded techId=${tech.id} (${tech.fullName}): distance ${distance.toFixed(1)}km > ${TECHNICIAN_DISPATCH_RADIUS_KM}km limit`,
            );
            continue;
          }

          matches.push({ tech, distance });
        } else {
          // Coordinate-less fallback: administrative checks
          if (bookingCity && tech.currentCity && !isCityMatch(bookingCity, tech.currentCity)) {
            continue;
          }
          if (bookingState && tech.currentState && !isStateMatch(bookingState, tech.currentState)) {
            continue;
          }
          matches.push({ tech, distance: 2.5 });
        }
      }

      // Sort by nearest technician
      matches.sort((a, b) => a.distance - b.distance);

      this.logger.log(
        `[DispatchService] Found ${matches.length} eligible technicians within ${TECHNICIAN_DISPATCH_RADIUS_KM}km for item ${item.id} (${item.serviceTitleSnapshot}).`,
      );

      for (const match of matches) {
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
          this.realtimeService.emitToTechnician(
            match.tech.id,
            'booking:incoming',
            payload,
          );
          this.realtimeService.emitToTechnician(
            match.tech.user.id,
            'booking:dispatch_offer',
            payload,
          );
          this.realtimeService.emitToTechnician(
            match.tech.id,
            'booking:dispatch_offer',
            payload,
          );
          this.realtimeService.emitToTechnician(
            match.tech.user.id,
            'booking:new_nearby',
            payload,
          );
          this.realtimeService.emitToTechnician(
            match.tech.id,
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

        // Always dispatch background OS push notification & inbox record for history
        this.notificationsService.sendBookingRequest(
          match.tech.user.id,
          payload,
        );

        this.logger.log(
          `[DispatchService] Emitted booking:incoming & notification for itemId=${item.id} to techId=${match.tech.id} userId=${match.tech.user.id} (${match.distance.toFixed(1)}km)`,
        );
      }
    }
  }
}
