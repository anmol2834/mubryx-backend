import {
  Injectable,
  OnModuleInit,
  OnModuleDestroy,
  Logger,
} from '@nestjs/common';
import { PrismaClient } from '../generated/prisma/client';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { installCloudDnsFallback } from './cloud-dns';
import { applyPendingPrismaMigrations } from './prisma-migrations';

installCloudDnsFallback();

function isTransientConnectionError(err: unknown): boolean {
  const message =
    err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  const code = (err as { code?: string } | undefined)?.code ?? '';
  return (
    /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|ENETUNREACH/i.test(
      `${code} ${message}`,
    ) ||
    /Connection terminated|timeout|terminating connection|socket|Cannot read properties of null/i.test(
      message,
    )
  );
}

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(PrismaService.name);
  private readonly pool: Pool;
  private keepAliveTimer: NodeJS.Timeout | null = null;
  private readonly keepAliveIntervalMs: number;

  constructor() {
    installCloudDnsFallback();
    let connectionString = process.env.DATABASE_URL;
    // Replace deprecated sslmode aliases ('require', 'prefer') with libpq compliant 'verify-full' for node pg
    if (connectionString && connectionString.includes('sslmode=require')) {
      connectionString = connectionString.replace(
        'sslmode=require',
        'sslmode=verify-full',
      );
    }
    const isNeon = Boolean(connectionString?.includes('neon.tech'));
    const idleTimeoutMs = process.env.DATABASE_IDLE_TIMEOUT_MS
      ? parseInt(process.env.DATABASE_IDLE_TIMEOUT_MS, 10)
      : isNeon
        ? 25000
        : 60000;

    const pool = new Pool({
      connectionString,
      ssl:
        process.env.NODE_ENV === 'production' || isNeon
          ? { rejectUnauthorized: false }
          : undefined,
      max: process.env.DATABASE_POOL_MAX
        ? parseInt(process.env.DATABASE_POOL_MAX, 10)
        : 25,
      connectionTimeoutMillis: 30000,
      idleTimeoutMillis: Number.isFinite(idleTimeoutMs) ? idleTimeoutMs : 25000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10000,
      allowExitOnIdle: false,
    });

    // Catch idle connection errors gracefully (e.g. cloud PostgreSQL socket drops)
    pool.on('error', (err) =>
      this.logger.warn(
        `Idle pg client connection closed gracefully: ${err.message}`,
      ),
    );

    const adapter = new PrismaPg(pool);
    super({ adapter });
    this.pool = pool;

    const rawKeepAlive = process.env.DATABASE_KEEPALIVE_INTERVAL_MS;
    if (rawKeepAlive !== undefined && rawKeepAlive !== '') {
      const parsed = parseInt(rawKeepAlive, 10);
      this.keepAliveIntervalMs = Number.isFinite(parsed) ? parsed : 0;
    } else {
      this.keepAliveIntervalMs = isNeon ? 45000 : 0;
    }
  }

  async onModuleInit(): Promise<void> {
    const maxAttempts = process.env.NODE_ENV === 'test' ? 1 : 5;
    let lastErr: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        if (
          process.env.NODE_ENV !== 'test' &&
          process.env.PRISMA_AUTO_MIGRATE !== 'false'
        ) {
          await applyPendingPrismaMigrations(this.logger);
        }
        await this.$connect();
        await this.pool.query('SELECT 1');
        this.logger.log('Database connected');
        this.startKeepAlive();
        return;
      } catch (err) {
        lastErr = err;
        if (attempt >= maxAttempts || !isTransientConnectionError(err)) {
          throw err;
        }
        const delayMs = attempt * 2000;
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          `Database connection attempt ${attempt}/${maxAttempts} failed (${msg}); retrying in ${delayMs}ms...`,
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }

    throw lastErr;
  }

  private startKeepAlive(): void {
    if (
      process.env.NODE_ENV === 'test' ||
      this.keepAliveIntervalMs <= 0 ||
      this.keepAliveTimer
    ) {
      return;
    }
    this.keepAliveTimer = setInterval(() => {
      this.pool.query('SELECT 1').catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(`Neon DB keepalive ping failed cleanly: ${msg}`);
      });
    }, this.keepAliveIntervalMs);
    this.keepAliveTimer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
    await this.$disconnect();
    await this.pool.end().catch(() => undefined);
    this.logger.log('Database disconnected');
  }
}
