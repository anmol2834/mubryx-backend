import { Injectable, Logger } from '@nestjs/common';
import { RedisService } from '../../../infrastructure/redis/redis.service';

/**
 * Fixed-window counters for source-based throttles (IP, login ID).
 *
 * Authority: these are abuse brakes, not security decisions. The decisions
 * that must never be re-enabled by a cache fault (member status, challenge
 * consumption, per-challenge/per-destination OTP budgets) are made from
 * PostgreSQL. If Redis is unavailable we fall back to an in-process window
 * (the API runs as a single instance) rather than failing open or locking
 * every business out.
 */
@Injectable()
export class B2bThrottleService {
  private readonly logger = new Logger(B2bThrottleService.name);
  private readonly local = new Map<
    string,
    { count: number; resetAt: number }
  >();

  constructor(private readonly redis: RedisService) {}

  /** Increments the window and returns true while within `limit`. */
  async hit(
    key: string,
    limit: number,
    windowSeconds: number,
  ): Promise<boolean> {
    const fullKey = `b2b:throttle:${key}`;
    try {
      if (this.redis.isReady()) {
        const count = await this.redis.incr(fullKey);
        if (count === 1) await this.redis.expire(fullKey, windowSeconds);
        return count <= limit;
      }
    } catch (err: any) {
      this.logger.warn(
        `Redis throttle unavailable, using local window: ${err?.message}`,
      );
    }
    return this.hitLocal(fullKey, limit, windowSeconds);
  }

  private hitLocal(key: string, limit: number, windowSeconds: number): boolean {
    const now = Date.now();
    if (this.local.size > 50_000) {
      for (const [k, v] of this.local)
        if (v.resetAt <= now) this.local.delete(k);
    }
    const entry = this.local.get(key);
    if (!entry || entry.resetAt <= now) {
      this.local.set(key, { count: 1, resetAt: now + windowSeconds * 1000 });
      return 1 <= limit;
    }
    entry.count += 1;
    return entry.count <= limit;
  }
}
