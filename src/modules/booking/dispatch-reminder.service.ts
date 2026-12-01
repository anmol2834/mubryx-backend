import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import {
  DISPATCH_REMINDER_INTERVAL_SECONDS,
  DispatchService,
} from './dispatch.service';

/** How often the sweep looks for bookings due a reminder round. */
const SWEEP_EVERY_MS = 60_000;
/** Bookings handled per sweep (oldest round first). */
const SWEEP_BATCH = 100;
/** Open bookings older than this stop being re-broadcast (stale requests). */
const MAX_BOOKING_AGE_MS = 3 * 24 * 60 * 60 * 1000;
/** A scheduled booking whose slot passed this long ago stops being re-broadcast. */
const SCHEDULE_GRACE_MS = 6 * 60 * 60 * 1000;

/**
 * Re-broadcasts unassigned bookings: every 10 minutes, until a technician
 * accepts, each open booking is dispatched again to every eligible
 * technician within the dispatch radius (push + socket + in-app list).
 *
 * Multi-instance safe: one sweep per minute cluster-wide (Redis lock), and
 * at most one round per booking per 10 minutes (Redis key per booking).
 * If Redis is unavailable, an in-process clock keeps the same pacing.
 */
@Injectable()
export class DispatchReminderService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(DispatchReminderService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  /** Fallback pacing when Redis is down: bookingId -> last round (ms). */
  private readonly lastRoundAt = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly dispatchService: DispatchService,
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
    }, SWEEP_EVERY_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One sweep: re-dispatch every open booking whose last round is ≥ 10 min old. */
  async sweep(now = Date.now()): Promise<{ reminded: number }> {
    if (this.running) return { reminded: 0 };
    this.running = true;
    let reminded = 0;
    try {
      const gotLock = await this.redis.setNx(
        'dispatch:reminder:sweep-lock',
        String(process.pid),
        Math.floor(SWEEP_EVERY_MS / 1000) - 5,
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
