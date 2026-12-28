import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { RealtimeService } from '../../realtime/services/realtime.service';
import { NotificationsService } from '../notifications/notifications.service';
import { calculateHaversineDistanceKm } from '../../common/utils/geo.util';
import {
  DISPATCH_REMINDER_INTERVAL_SECONDS,
  DispatchService,
  TECHNICIAN_DISPATCH_RADIUS_KM,
  TECHNICIAN_LOCATION_MAX_AGE_SECONDS,
} from './dispatch.service';

/** How often the fast alarm repeater checks open unaccepted bookings (10s). */
const RAPID_ALARM_EVERY_MS = 10_000;
/** How often the full re-dispatch sweep runs (60s). */
const FULL_SWEEP_EVERY_MS = 60_000;
/** Open bookings get 10-second repeating alarms for up to 2 hours until accepted. */
const MAX_RAPID_ALARM_AGE_MS = 2 * 60 * 60 * 1000;
/** Bookings handled per sweep (oldest round first). */
const SWEEP_BATCH = 100;
/** Open bookings older than this stop being re-broadcast (stale requests). */
const MAX_BOOKING_AGE_MS = 3 * 24 * 60 * 60 * 1000;
/** A scheduled booking whose slot passed this long ago stops being re-broadcast. */
const SCHEDULE_GRACE_MS = 6 * 60 * 60 * 1000;

/**
 * Re-broadcasts unassigned bookings:
 *  - Every **10 seconds** (for up to 2 hours, until accepted/cancelled/rejected):
 *    re-sends loud FCM alarm push + socket offer to every eligible nearby
 *    technician (<= 25 km, online, approved, active) with zero extra DB writes.
 *  - Every **10 minutes** (up to 3 days): runs a full re-dispatch round so
 *    newly online / newly moved-in technicians and expired snoozes are offered.
 */
@Injectable()
export class DispatchReminderService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(DispatchReminderService.name);
  private timer: NodeJS.Timeout | null = null;
  private alarmTimer: NodeJS.Timeout | null = null;
  private running = false;
  private alarmRunning = false;
  /** Fallback pacing when Redis is down: bookingId -> last round (ms). */
  private readonly lastRoundAt = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly dispatchService: DispatchService,
    @Optional() private readonly realtimeService?: RealtimeService,
    @Optional() private readonly notificationsService?: NotificationsService,
  ) {}

  onApplicationBootstrap(): void {
    if (
      process.env.NODE_ENV === 'test' ||
      process.env.DISPATCH_REMINDERS === 'off'
    ) {
      return;
    }
    this.timer = setInterval(() => {
      void this.sweep();
    }, FULL_SWEEP_EVERY_MS);
    this.timer.unref?.();

    this.alarmTimer = setInterval(() => {
      void this.repeatOpenBookingAlarms();
    }, RAPID_ALARM_EVERY_MS);
    this.alarmTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.alarmTimer) clearInterval(this.alarmTimer);
    this.alarmTimer = null;
  }

  /**
   * 10-second loud alarm repeater for unaccepted task-based bookings.
   * Stops immediately when a technician accepts, cancels, or rejects the offer.
   */
  async repeatOpenBookingAlarms(now = Date.now()): Promise<{ alerted: number }> {
    if (this.alarmRunning) return { alerted: 0 };
    if (!this.realtimeService && !this.notificationsService) return { alerted: 0 };
    this.alarmRunning = true;
    let alerted = 0;

    const lockKey = 'dispatch:alarm-repeat:lock';
    const lockToken = `${process.pid}-${now}-${Math.random().toString(36).slice(2, 10)}`;
    let acquired = false;

    try {
      acquired = await this.redis.tryAcquireLock(lockKey, lockToken, 25);
      if (!acquired) return { alerted: 0 };

      const freshnessCutoff = new Date(
        now - TECHNICIAN_LOCATION_MAX_AGE_SECONDS * 1000,
      );
      const openDispatches = await this.prisma.bookingDispatch.findMany({
        where: {
          status: { in: ['OFFERED', 'VIEWED'] },
          createdAt: { gte: new Date(now - MAX_RAPID_ALARM_AGE_MS) },
          booking: {
            status: {
              in: [
                'TECHNICIAN_SEARCHING',
                'PENDING_MATCHING',
                'PARTIALLY_ASSIGNED',
              ],
            },
          },
          bookingItem: {
            status: { in: ['TECHNICIAN_SEARCHING', 'PENDING_MATCHING'] },
          },
          technician: {
            onboardingStatus: 'APPROVED',
            isOnline: true,
            lastLocationUpdatedAt: { gte: freshnessCutoff },
            user: { isActive: true },
          },
        },
        select: {
          id: true,
          bookingId: true,
          bookingItemId: true,
          technicianId: true,
          distanceKm: true,
          expiresAt: true,
          technician: {
            select: {
              userId: true,
              latitude: true,
              longitude: true,
            },
          },
          bookingItem: {
            select: {
              serviceTitleSnapshot: true,
              categoryNameSnapshot: true,
              unitPrice: true,
              lineTotal: true,
              quantity: true,
              status: true,
            },
          },
          booking: {
            select: {
              bookingNumber: true,
              status: true,
              bookingType: true,
              scheduledAt: true,
              snapshotAddress: true,
              snapshotLandmark: true,
              snapshotCity: true,
              serviceLatitude: true,
              serviceLongitude: true,
              coverageStatus: true,
              customerNotes: true,
              customer: { select: { name: true, phone: true } },
            },
          },
        },
        orderBy: { createdAt: 'asc' },
        take: 150,
      });

      const repeatBucket = String(Math.floor(now / RAPID_ALARM_EVERY_MS));

      await Promise.allSettled(
        openDispatches.map(async (d) => {
          const bLat = d.booking.serviceLatitude;
          const bLng = d.booking.serviceLongitude;
          const tLat = d.technician.latitude;
          const tLng = d.technician.longitude;
          if (
            typeof bLat !== 'number' ||
            typeof bLng !== 'number' ||
            typeof tLat !== 'number' ||
            typeof tLng !== 'number'
          ) {
            return;
          }
          const km = calculateHaversineDistanceKm(bLat, bLng, tLat, tLng);
          if (!Number.isFinite(km) || km > TECHNICIAN_DISPATCH_RADIUS_KM) {
            return;
          }

          const itemTax = Math.round(d.bookingItem.lineTotal * 0.18 * 100) / 100;
          const itemTotalWithTax =
            Math.round((d.bookingItem.lineTotal + itemTax) * 100) / 100;
          const isOutsideCoverage =
            d.booking.coverageStatus === 'UNAVAILABLE' ||
            d.booking.coverageStatus === 'TEMPORARILY_UNVERIFIABLE' ||
            Boolean(d.booking.customerNotes?.includes('[OUT_OF_STANDARD_COVERAGE]'));

          const payload = {
            type: 'NEW_BOOKING',
            eventType: 'booking:incoming',
            isReminder: true,
            isRepeatAlarm: true,
            repeatBucket,
            dispatchId: d.id,
            offerVersion: now,
            bookingId: d.bookingId,
            bookingItemId: d.bookingItemId,
            bookingNumber: d.booking.bookingNumber,
            status: d.bookingItem.status,
            bookingStatus: d.booking.status,
            bookingType: d.booking.bookingType,
            scheduledAt: d.booking.scheduledAt,
            // Privacy & security: do NOT expose customer phone/name on unaccepted offers.
            customerName: 'Customer',
            customerPhone: null,
            serviceSummary: d.bookingItem.serviceTitleSnapshot,
            categoryName: d.bookingItem.categoryNameSnapshot,
            customerArea: d.booking.snapshotCity || 'Nearby',
            distanceKm: Number(km.toFixed(1)),
            isOutsideCoverage,
            totalAmount: itemTotalWithTax,
            expiresAt: d.expiresAt?.toISOString() ?? new Date(now + 900_000).toISOString(),
          };

          const rooms = [
            `technician:${d.technician.userId}`,
            `technician:${d.technicianId}`,
          ];
          this.realtimeService?.emitToRooms(rooms, 'booking:incoming', payload);
          this.realtimeService?.emitToRooms(rooms, 'booking:dispatch_offer', payload);
          await this.notificationsService
            ?.sendBookingRequest(d.technician.userId, payload)
            .catch(() => null);
          alerted += 1;
        }),
      );
    } catch (e: unknown) {
      this.logger.warn(
        `[DispatchReminder] 10s alarm repeat failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    } finally {
      if (acquired) {
        await (typeof (this.redis as any).releaseLock === 'function'
          ? (this.redis as any).releaseLock(lockKey, lockToken)
          : this.redis.del(lockKey)
        ).catch(() => undefined);
      }
      this.alarmRunning = false;
    }

    return { alerted };
  }

  /** One sweep: re-dispatch every open booking whose last round is ≥ 10 min old. */
  async sweep(now = Date.now()): Promise<{ reminded: number }> {
    if (this.running) return { reminded: 0 };
    this.running = true;
    let reminded = 0;
    try {
      const gotLock = await this.redis.tryAcquireLock(
        'dispatch:reminder:sweep-lock',
        String(process.pid),
        Math.floor(FULL_SWEEP_EVERY_MS / 1000) - 5,
      );
      if (!gotLock) return { reminded: 0 };

      const open = await this.prisma.booking.findMany({
        where: {
          status: {
            in: [
              'TECHNICIAN_SEARCHING',
              'PENDING_MATCHING',
              'PARTIALLY_ASSIGNED',
            ],
          },
          createdAt: { gte: new Date(now - MAX_BOOKING_AGE_MS) },
          items: {
            some: {
              status: { in: ['TECHNICIAN_SEARCHING', 'PENDING_MATCHING'] },
            },
          },
          OR: [
            { scheduledAt: null },
            { scheduledAt: { gte: new Date(now - SCHEDULE_GRACE_MS) } },
          ],
        },
        select: { id: true, createdAt: true },
        orderBy: { createdAt: 'asc' },
        take: SWEEP_BATCH,
      });

      for (const b of open) {
        // The initial dispatch at creation counts as round one.
        if (
          now - new Date(b.createdAt).getTime() <
          DISPATCH_REMINDER_INTERVAL_SECONDS * 1000
        ) {
          continue;
        }
        if (!(await this.claimRound(b.id, now))) continue;
        try {
          const res = await this.dispatchService.dispatchBooking(b.id, {
            reason: 'reminder',
          });
          reminded += 1;
          if (res.dispatchedCount > 0) {
            this.logger.log(
              `[DispatchReminder] booking=${b.id}: re-notified ${res.dispatchedCount} nearby technician(s)`,
            );
          }
        } catch (e: unknown) {
          this.logger.warn(
            `[DispatchReminder] booking=${b.id} reminder failed: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }

      // Forget pacing entries for bookings no longer open.
      const openIds = new Set(open.map((b) => b.id));
      for (const id of this.lastRoundAt.keys()) {
        if (!openIds.has(id)) this.lastRoundAt.delete(id);
      }
    } catch (e: unknown) {
      this.logger.warn(
        `[DispatchReminder] sweep failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    } finally {
      this.running = false;
    }
    return { reminded };
  }

  /** At most one round per booking per interval, cluster-wide. */
  private async claimRound(bookingId: string, now: number): Promise<boolean> {
    const ttl = DISPATCH_REMINDER_INTERVAL_SECONDS - 5;
    const local = this.lastRoundAt.get(bookingId) ?? 0;
    if (now - local < ttl * 1000) return false;
    const claimed = await this.redis.setNx(
      `dispatch:reminder:${bookingId}`,
      '1',
      ttl,
    );
    if (claimed) this.lastRoundAt.set(bookingId, now);
    return claimed;
  }
}
