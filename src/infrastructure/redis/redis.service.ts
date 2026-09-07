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
      this.client = new Redis(url as string, {
        lazyConnect: false,
        enableReadyCheck: true,
        maxRetriesPerRequest: 3,
        tls: { rejectUnauthorized: false }, // Explicitly allow Upstash TLS
        family: 4, // Force IPv4 to avoid Upstash IPv6 resolution issues
        keepAlive: 10000,
        connectTimeout: 20000,
        retryStrategy: (times) => Math.min(times * 100, 3000),
      });
    }

    this.client.on('connect', () => this.logger.log('Redis connected'));
    this.client.on('error', (err: any) => {
      if (err?.code === 'ECONNRESET' || err?.message?.includes('ECONNRESET')) {
        this.logger.warn(`Redis TLS connection reset: ${err.message}. Reconnecting...`);
        return;
      }
      this.logger.error('Redis error', err.stack);
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.client.quit();
    this.logger.log('Redis disconnected');
  }

  async get(key: string): Promise<string | null> {
    return this.client.get(key);
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    if (ttlSeconds) {
      await this.client.set(key, value, 'EX', ttlSeconds);
    } else {
      await this.client.set(key, value);
    }
  }

  async del(...keys: string[]): Promise<void> {
    if (keys.length > 0) await this.client.del(...keys);
  }

  async exists(key: string): Promise<boolean> {
    const result = await this.client.exists(key);
    return result === 1;
  }

  async incr(key: string): Promise<number> {
    return this.client.incr(key);
  }

  async expire(key: string, ttlSeconds: number): Promise<void> {
    await this.client.expire(key, ttlSeconds);
  }

  async ttl(key: string): Promise<number> {
    return this.client.ttl(key);
  }

  getClient(): Redis {
    return this.client;
  }

  async ping(): Promise<boolean> {
    try {
      const result = await this.client.ping();
      return result === 'PONG';
    } catch {
      return false;
    }
  }
}
