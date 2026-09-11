import { Controller, Get } from '@nestjs/common';
import {
  HealthCheck,
  HealthCheckService,
  PrismaHealthIndicator,
} from '@nestjs/terminus';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisHealthIndicator } from './redis.health';
import { StorageHealthIndicator } from './storage.health';

@Controller('health')
export class HealthController {
  constructor(
    private health: HealthCheckService,
    private prismaHealth: PrismaHealthIndicator,
    private redisHealth: RedisHealthIndicator,
    private storageHealth: StorageHealthIndicator,
    private prisma: PrismaService,
  ) {}

  /**
   * Liveness probe – lightweight check that the application process is
   * running and can accept HTTP requests. Returns 200 even if downstream
   * services are temporarily unavailable.
   */
  @Get()
  @HealthCheck()
  check() {
    return this.health.check([
      () => this.prismaHealth.pingCheck('database', this.prisma),
      () => this.redisHealth.isHealthy('redis'),
      () => this.storageHealth.isHealthy('storage'),
    ]);
  }

  /**
   * Readiness probe – verifies all critical dependencies (PostgreSQL,
   * Redis, S3/Wasabi storage) are reachable. Returns 503 if any check
   * fails, signalling the service should be taken out of rotation.
   */
  @Get('ready')
  @HealthCheck()
  ready() {
    return this.health.check([
      () => this.prismaHealth.pingCheck('database', this.prisma),
      () => this.redisHealth.isHealthy('redis'),
      () => this.storageHealth.isHealthy('storage'),
    ]);
  }
}
