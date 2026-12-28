import {
  Injectable,
  OnModuleDestroy,
  OnModuleInit,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private client!: Redis;

  constructor(private readonly config: ConfigService) {}

  onModuleInit(): void {
    const url = this.config.get<string>('REDIS_URL');
    if (url && url !== 'mock') {
      try {
        const parsed = new URL(url);
        this.logger.log(
          `Redis configuration loaded (host: ${parsed.hostname}:${parsed.port || '6379'}, tls: ${parsed.protocol === 'rediss:' ? 'enabled' : 'disabled'})`,
        );
      } catch {
        this.logger.log('Redis configuration loaded');
      }
    }

    if (url === 'mock') {
      this.logger.warn('Using ioredis-mock because REDIS_URL is mock');
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const RedisMock = require('ioredis-mock');
      this.client = new RedisMock();
    } else {
      const isTls = (url || '').startsWith('rediss://');
      this.client = new Redis(url as string, {
        lazyConnect: false,
        enableReadyCheck: true,
        maxRetriesPerRequest: 3,
        tls: isTls ? { rejectUnauthorized: false } : undefined,
        family: 4,
        keepAlive: 10000,
        connectTimeout: 5000,
        commandTimeout: 3000,
        enableOfflineQueue: true, // Buffer commands during transient connection resets
        retryStrategy: (times) => Math.min(times * 100, 3000),
      });
    }

    let isConnected = false;
    this.client.on('connect', () => {
      if (!isConnected) {
        isConnected = true;
        this.logger.log('Redis connected successfully');
      }
    });

    this.client.on('close', () => {
      isConnected = false;
    });

    this.client.on('error', (err: any) => {
      if (err?.code === 'ECONNRESET' || err?.message?.includes('ECONNRESET')) {
        this.logger.warn(`Redis connection reset: ${err.message}. Reconnecting...`);
        return;
      }
      if (err?.message?.includes('max requests limit exceeded')) {
        this.logger.error('Redis quota exceeded. Operating in cache-bypass mode.');
        return;
      }
      this.logger.warn(`Redis notice: ${err.message}`);
    });
  }

  async onModuleDestroy(): Promise<void> {
    try {
      if (this.client) {
        await this.client.quit();
      }
    } catch {
      this.client?.disconnect();
    }
    this.logger.log('Redis disconnected');
  }

  isReady(): boolean {
    return Boolean(this.client && this.client.status === 'ready');
  }

  async get(key: string): Promise<string | null> {
    if (!this.isReady()) return null;
    try {
      return await this.client.get(key);
    } catch {
      return null;
    }
  }

  async mget(...keys: string[]): Promise<(string | null)[]> {
    if (!keys || keys.length === 0) return [];
    if (!this.isReady()) return new Array(keys.length).fill(null);
    try {
      return await this.client.mget(...keys);
    } catch {
      return new Array(keys.length).fill(null);
    }
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    if (!this.isReady()) return;
    try {
      if (ttlSeconds) {
        await this.client.set(key, value, 'EX', ttlSeconds);
      } else {
        await this.client.set(key, value);
      }
    } catch {
      // Safe no-op on cache write failure
    }
  }

  async setNx(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    if (!this.isReady()) return true;
    try {
      const res = await this.client.set(key, value, 'EX', ttlSeconds, 'NX');
      return res === 'OK';
    } catch {
      return true;
    }
  }

  /** Strict fail-closed distributed lock for scheduled jobs/sweeps. */
  async tryAcquireLock(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    if (!this.isReady()) return false;
    try {
      const res = await this.client.set(key, value, 'EX', ttlSeconds, 'NX');
      return res === 'OK';
    } catch {
      return false;
    }
  }

  /** Atomic owner-checked lock release via Lua so an expired tick never deletes another pod's lock. */
  async releaseLock(key: string, value: string): Promise<boolean> {
    if (!this.isReady()) return false;
    try {
      const lua = `if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) else return 0 end`;
      if (typeof this.client.eval === 'function') {
        const res = await this.client.eval(lua, 1, key, value);
        return Number(res) === 1;
      }
      const cur = await this.client.get(key);
      if (cur === value) {
        await this.client.del(key);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  async del(...keys: string[]): Promise<void> {
    if (!this.isReady()) return;
    try {
      if (keys.length > 0) await this.client.del(...keys);
    } catch {
      // Safe no-op
    }
  }

  async delByPattern(pattern: string): Promise<void> {
    if (!this.isReady()) return;
    try {
      // SCAN (non-blocking) + UNLINK (async free) instead of KEYS / blocking DEL.
      let cursor = '0';
      let iterations = 0;
      const MAX_ITERATIONS = 40;
      do {
        const [next, keys] = await this.client.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
        cursor = next;
        iterations += 1;
        if (keys && keys.length > 0) {
          if (typeof (this.client as any).unlink === 'function') {
            await (this.client as any).unlink(...keys);
          } else {
            await this.client.del(...keys);
          }
        }
      } while (cursor !== '0' && iterations < MAX_ITERATIONS);
    } catch (err: any) {
      this.logger.warn(`Redis delByPattern error: ${err?.message}`);
    }
  }

  async exists(key: string): Promise<boolean> {
    if (!this.isReady()) return false;
    try {
      const result = await this.client.exists(key);
      return result === 1;
    } catch {
      return false;
    }
  }

  async incr(key: string): Promise<number> {
    if (!this.isReady()) return 1;
    try {
      return await this.client.incr(key);
    } catch {
      return 1;
    }
  }

  async expire(key: string, ttlSeconds: number): Promise<void> {
    if (!this.isReady()) return;
    try {
      await this.client.expire(key, ttlSeconds);
    } catch {
      // Safe no-op
    }
  }

  async ttl(key: string): Promise<number> {
    if (!this.isReady()) return -1;
    try {
      return await this.client.ttl(key);
    } catch {
      return -1;
    }
  }

  getClient(): Redis {
    return this.client;
  }

  async ping(): Promise<boolean> {
    if (!this.isReady()) return false;
    try {
      const result = await this.client.ping();
      return result === 'PONG';
    } catch {
      return false;
    }
  }
}
