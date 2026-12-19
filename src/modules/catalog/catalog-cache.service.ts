import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type Redis from 'ioredis';
import { RedisService } from '../../infrastructure/redis/redis.service';

export const CATALOG_INVALIDATION_CHANNEL = 'mubryx:catalog:invalidated';
export const CATALOG_REVISION_KEY = 'catalog:rev';
export const CATALOG_L1_TTL_MS = 30_000; // 30 seconds max L1 lifetime
export const CATALOG_REDIS_TTL_SECONDS = 300; // 5 minutes Redis TTL
export const CATALOG_STATS_REDIS_TTL_SECONDS = 600; // 10 minutes stats Redis TTL

export interface CatalogInvalidationEvent {
  rev: number;
  entity: 'CATEGORY' | 'SUBCATEGORY' | 'SERVICE' | 'MEDIA' | 'BULK';
  entityId?: string;
  serviceIds?: string[];
  ts: number;
}

type InvalidationListener = (event: CatalogInvalidationEvent) => void;

/**
 * Coordinates versioned L1 + Redis catalogue caching across single and multi-instance
 * deployments using monotonic revision numbers and Redis pub/sub invalidation.
 *
 * Guarantees:
 * - Requests that start before a mutation cannot repopulate L1/Redis with stale data
 *   because every write checks `currentRevision === readRevision`.
 * - Redis outages degrade gracefully to bounded 30s L1 caching without crashing reads.
 */
@Injectable()
export class CatalogCacheService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CatalogCacheService.name);
  private localRevision = 1;
  private listeners = new Set<InvalidationListener>();
  private subscriber: Redis | null = null;
  private isMockRedis = false;

  constructor(private readonly redis: RedisService) {}

  onModuleInit(): void {
    try {
      const client = this.redis.getClient?.();
      if (!client) return;
      // ioredis-mock does not safely support duplicate() pub/sub connections across Jest workers
      this.isMockRedis =
        process.env['REDIS_URL'] === 'mock' ||
        typeof client.duplicate !== 'function' ||
        client.constructor?.name === 'RedisMock';

      if (this.isMockRedis) return;

      const sub = client.duplicate();
      this.subscriber = sub;
      sub.on('error', (err: any) => {
        this.logger.warn(`Catalog cache subscriber notice: ${err?.message}`);
      });
      sub.subscribe(CATALOG_INVALIDATION_CHANNEL).catch((err: any) => {
        this.logger.warn(`Failed to subscribe to catalog invalidations: ${err?.message}`);
      });
      sub.on('message', (channel: string, message: string) => {
        if (channel !== CATALOG_INVALIDATION_CHANNEL) return;
        try {
          const event = JSON.parse(message) as CatalogInvalidationEvent;
          if (typeof event?.rev === 'number' && event.rev > this.localRevision) {
            this.localRevision = event.rev;
          }
          this.notifyListeners(event);
        } catch {
          // Ignore malformed pub/sub payloads
        }
      });
    } catch (err: any) {
      this.logger.warn(`CatalogCacheService pub/sub init skipped: ${err?.message}`);
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.subscriber) {
      try {
        await this.subscriber.unsubscribe(CATALOG_INVALIDATION_CHANNEL);
        await this.subscriber.quit();
      } catch {
        this.subscriber.disconnect();
      }
      this.subscriber = null;
    }
  }

  onInvalidation(listener: InvalidationListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notifyListeners(event: CatalogInvalidationEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Non-blocking listener isolation
      }
    }
  }

  getLocalRevision(): number {
    return this.localRevision;
  }

  /**
   * Reads the authoritative catalogue revision from Redis (falls back to localRevision).
   */
  async getRevision(): Promise<number> {
    try {
      if (this.redis.isReady()) {
        const raw = await this.redis.get(CATALOG_REVISION_KEY);
        if (raw) {
          const parsed = Number.parseInt(raw, 10);
          if (Number.isFinite(parsed) && parsed > 0) {
            if (parsed > this.localRevision) {
              // Another instance bumped the revision; notify local L1 caches to drop stale entries
              this.localRevision = parsed;
              this.notifyListeners({
                rev: parsed,
                entity: 'BULK',
                ts: Date.now(),
              });
            }
            return Math.max(parsed, this.localRevision);
          }
        }
      }
    } catch {
      // Fallback gracefully to localRevision
    }
    return this.localRevision;
  }

  /**
   * Builds a revision-scoped Redis cache key so stale in-flight readers cannot overwrite
   * freshly invalidated keys.
   */
  versionedKey(baseKey: string, rev: number): string {
    return `${baseKey}:r${rev}`;
  }

  /**
   * Writes to Redis only if the caller's read revision is still current.
   */
  async setIfCurrent(
    baseKey: string,
    readRev: number,
    value: unknown,
    ttlSeconds = CATALOG_REDIS_TTL_SECONDS,
  ): Promise<boolean> {
    if (readRev !== this.localRevision) return false;
    try {
      const currentRev = await this.getRevision();
      if (currentRev !== readRev) return false;
      await this.redis.set(
        this.versionedKey(baseKey, readRev),
        JSON.stringify(value),
        ttlSeconds,
      );
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Increments the catalogue revision after DB commit, clears local L1 caches immediately,
   * clears legacy unversioned keys and affected stats keys, and broadcasts invalidation
   * to sibling instances over Redis pub/sub.
   */
  async invalidate(options: {
    entity: CatalogInvalidationEvent['entity'];
    entityId?: string;
    serviceIds?: string[];
  }): Promise<number> {
    let nextRev = this.localRevision + 1;
    try {
      if (this.redis.isReady()) {
        const redisRev = await this.redis.incr(CATALOG_REVISION_KEY);
        if (Number.isFinite(redisRev) && redisRev > nextRev) {
          nextRev = redisRev;
        }
        // Keep revision counter from colliding back to 1 on short expiry (no TTL needed)
        const current = await this.redis.get(CATALOG_REVISION_KEY);
        if (!current || Number.parseInt(current, 10) < nextRev) {
          await this.redis.set(CATALOG_REVISION_KEY, String(nextRev));
        }
      }
    } catch {
      // Fall back to monotonic local revision increment
    }

    this.localRevision = nextRev;

    const event: CatalogInvalidationEvent = {
      rev: nextRev,
      entity: options.entity,
      entityId: options.entityId,
      serviceIds: options.serviceIds,
      ts: Date.now(),
    };

    // Synchronously flush local L1 caches on the mutating instance
    this.notifyListeners(event);

    // Best-effort Redis cleanup for legacy keys + stats + cross-instance broadcast
    try {
      const keysToDelete = [
        'catalog:home_v2',
        'catalog:home_v3',
        'catalog:home_v4',
        'catalog:unified_v2',
        'catalog:unified_v3',
        'catalog:unified_v4',
      ];
      if (options.entityId && options.entity === 'SERVICE') {
        keysToDelete.push(`service:stats:${options.entityId}`);
        keysToDelete.push(`catalog:service:${options.entityId}`);
      }
      if (options.serviceIds?.length) {
        for (const sid of options.serviceIds) {
          keysToDelete.push(`service:stats:${sid}`);
          keysToDelete.push(`catalog:service:${sid}`);
        }
      }
      await this.redis.del(...keysToDelete);
      if (options.entity === 'CATEGORY' || options.entity === 'SUBCATEGORY') {
        await this.redis.delByPattern('slug:*');
      }
      // Also broadcast over pub/sub for sibling instances
      if (this.redis.isReady() && !this.isMockRedis) {
        const client = this.redis.getClient?.();
        if (client && typeof client.publish === 'function') {
          await client.publish(CATALOG_INVALIDATION_CHANNEL, JSON.stringify(event));
        }
      }
    } catch (err: any) {
      this.logger.warn(`Catalog cache invalidation cleanup notice: ${err?.message}`);
    }

    return nextRev;
  }

  /**
   * Clears cached customer carts specifically affected by modified services (never flushes
   * unrelated Redis keys).
   */
  async invalidateAffectedCarts(customerIds: string[]): Promise<void> {
    if (!customerIds || customerIds.length === 0) return;
    const uniqueIds = Array.from(new Set(customerIds.filter(Boolean)));
    const keys = uniqueIds.map((id) => `cart:user:${id}`);
    try {
      // Chunk to keep Redis DEL commands small
      for (let i = 0; i < keys.length; i += 200) {
        await this.redis.del(...keys.slice(i, i + 200));
      }
    } catch {
      // Non-blocking; CartService still reconciles against DB on read
    }
  }
}
