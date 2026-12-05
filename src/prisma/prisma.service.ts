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

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(PrismaService.name);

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
    const pool = new Pool({
      connectionString,
      ssl:
        process.env.NODE_ENV === 'production' ||
        connectionString?.includes('neon.tech')
          ? { rejectUnauthorized: false }
          : undefined,
      max: process.env.DATABASE_POOL_MAX
        ? parseInt(process.env.DATABASE_POOL_MAX, 10)
        : 25,
      connectionTimeoutMillis: 30000,
      idleTimeoutMillis: 120000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10000,
    });

    // Catch idle connection errors gracefully (e.g. cloud PostgreSQL socket drops)
    pool.on('error', (err) =>
      this.logger.warn(
        `Idle pg client connection closed gracefully: ${err.message}`,
      ),
    );

    const adapter = new PrismaPg(pool);
    super({ adapter });
  }

  async onModuleInit(): Promise<void> {
    if (
      process.env.NODE_ENV !== 'test' &&
      process.env.PRISMA_AUTO_MIGRATE !== 'false'
    ) {
      await applyPendingPrismaMigrations(this.logger);
    }
    await this.$connect();
    this.logger.log('Database connected');
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
    this.logger.log('Database disconnected');
  }
}
