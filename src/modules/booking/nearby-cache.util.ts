import type { RedisService } from '../../infrastructure/redis/redis.service';

/**
 * Per-technician version of the Nearby Jobs cache.
 *
 * The Nearby response is cached for a few seconds under a key that includes
 * this version. Anything that changes what a technician should see (a new
 * offer, a reminder, "not now", an accept, a withdrawal) bumps the version
 * with one atomic INCR, so the very next request misses the cache. This
 * replaces pattern deletes (SCAN + DEL, racy and O(keyspace)) and closes the
 * window where a request cached just before a dispatch hid the new offer.
 */
export function nearbyVersionKey(technicianProfileId: string): string {
  return `nearby:ver:${technicianProfileId}`;
}

export async function bumpNearbyVersion(
  redis: Pick<RedisService, 'incr' | 'expire'> | undefined | null,
  technicianProfileId: string,
): Promise<void> {
  if (!redis || typeof redis.incr !== 'function') return;
  try {
    const key = nearbyVersionKey(technicianProfileId);
    await redis.incr(key);
    // Versions only need to outlive the cache entries they guard.
    await redis.expire(key, 24 * 60 * 60);
  } catch {
    // Cache freshness is best effort; the short TTL still bounds staleness.
  }
}

export async function readNearbyVersion(
  redis: Pick<RedisService, 'get'> | undefined | null,
  technicianProfileId: string,
): Promise<string> {
  if (!redis || typeof redis.get !== 'function') return '0';
  try {
    return (await redis.get(nearbyVersionKey(technicianProfileId))) ?? '0';
  } catch {
    return '0';
  }
}
