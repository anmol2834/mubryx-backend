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
import {
  normalizePgConnectionString,
  resolvePgSslOptions,
} from './prisma-tls';

installCloudDnsFallback();

function isTransientConnectionError(err: unknown): boolean {
  const message =
    err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  const code = (err as { code?: string } | undefined)?.code ?? '';
  return (
    /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|ENETUNREACH/i.test(
      `${code} ${message}`,
    ) ||
    /Connection terminated|timeout|terminating connection|socket/i.test(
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
  private readonly isLocalTunnel: boolean;
  private readonly warmTarget: number;
  private keepAliveTimer: NodeJS.Timeout | null = null;
  private readonly keepAliveIntervalMs: number;

  constructor() {
    installCloudDnsFallback();
    const rawConnectionString = process.env.DATABASE_URL;
    const connectionString = normalizePgConnectionString(rawConnectionString);
    const isNeon = Boolean(connectionString?.includes('neon.tech'));
    let isLocalTunnel = false;
    if (connectionString) {
      try {
        const parsed = new URL(connectionString);
        const host = parsed.hostname.toLowerCase();
        const port = parsed.port || '5432';
        isLocalTunnel =
          (host === '127.0.0.1' || host === 'localhost' || host === '::1') &&
          port !== '5432';
      } catch {
        isLocalTunnel = false;
      }
    }
    const isLocalTunnelVal = isLocalTunnel;

    const configuredPoolMax = process.env.DATABASE_POOL_MAX
      ? parseInt(process.env.DATABASE_POOL_MAX, 10)
      : NaN;
    // Windows OpenSSH tunnels stall on cold bursts > ~6-8 concurrent TLS handshakes.
    // Keep the tunnel pool compact and sequentially warmed; direct RDS/prod keeps 25.
    const poolMax =
      Number.isFinite(configuredPoolMax) && configuredPoolMax > 0
        ? configuredPoolMax
        : isLocalTunnelVal
          ? 6
          : 25;
    const warmTargetVal = isLocalTunnelVal ? Math.min(4, poolMax) : 0;

    const idleTimeoutMs = process.env.DATABASE_IDLE_TIMEOUT_MS
      ? parseInt(process.env.DATABASE_IDLE_TIMEOUT_MS, 10)
      : isNeon
        ? 25000
        : isLocalTunnel
          ? 120000
          : 60000;

    const pool = new Pool({
      connectionString,
      ssl: resolvePgSslOptions(rawConnectionString),
      max: poolMax,
      connectionTimeoutMillis: isLocalTunnel ? 15000 : 10000,
      idleTimeoutMillis: Number.isFinite(idleTimeoutMs) ? idleTimeoutMs : 25000,
      statement_timeout: isLocalTunnel ? 15000 : 10000,
      idle_in_transaction_session_timeout: 15000,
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
    this.isLocalTunnel = isLocalTunnelVal;
    this.warmTarget = warmTargetVal;

    const rawKeepAlive = process.env.DATABASE_KEEPALIVE_INTERVAL_MS;
    if (rawKeepAlive !== undefined && rawKeepAlive !== '') {
      const parsed = parseInt(rawKeepAlive, 10);
      this.keepAliveIntervalMs = Number.isFinite(parsed) ? parsed : 0;
    } else {
      this.keepAliveIntervalMs = isNeon || isLocalTunnel ? 45000 : 0;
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
        if (this.warmTarget > 1 && process.env.NODE_ENV !== 'test') {
          await this.warmTunnelPool();
        }
        this.logger.log(
          this.isLocalTunnel
            ? `Database connected (local tunnel pool warmed: up to ${this.warmTarget})`
            : 'Database connected',
        );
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

  /**
   * Opens local SSH-tunneled TLS connections sequentially so requests never
   * trigger a burst of simultaneous handshakes that stall Windows OpenSSH.
   */
  private async warmTunnelPool(): Promise<void> {
    const held: import('pg').PoolClient[] = [];
    try {
      for (let i = 0; i < this.warmTarget; i++) {
        const client = await this.pool.connect();
        held.push(client);
        await client.query('SELECT 1');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Tunnel pool pre-warm stopped early (${held.length}/${this.warmTarget}): ${msg}`);
    } finally {
      for (const client of held) {
        client.release();
      }
    }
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
