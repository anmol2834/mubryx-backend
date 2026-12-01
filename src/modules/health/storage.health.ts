import { Inject, Injectable } from '@nestjs/common';
import {
  HealthIndicator,
  HealthIndicatorResult,
  HealthCheckError,
} from '@nestjs/terminus';
import {
  STORAGE_PROVIDER,
  StorageProvider,
} from '../../infrastructure/storage/storage.provider';

/**
 * Health indicator for object storage readiness (S3 / Wasabi / Mock).
 *
 * Uses checkHealth() when provided by the active StorageProvider so that:
 * - Missing sentinel object fails readiness cleanly (distinct from AccessDenied / WrongRegion / Timeout)
 * - A provider that swallows errors inside exists() and returns `false` cannot fake readiness.
 */
@Injectable()
export class StorageHealthIndicator extends HealthIndicator {
  constructor(
    @Inject(STORAGE_PROVIDER)
    private readonly storageProvider: StorageProvider,
  ) {
    super();
  }

  async isHealthy(key: string): Promise<HealthIndicatorResult> {
    try {
      if (typeof this.storageProvider.checkHealth === 'function') {
        const status = await this.storageProvider.checkHealth();
        if (!status?.healthy) {
          throw new Error('Storage provider reported unhealthy state');
        }
        return this.getStatus(key, true, {
          provider: status.provider,
          bucket: status.bucket,
          region: status.region,
        });
      }

      const sentinel = process.env['AWS_S3_HEALTHCHECK_KEY'] || '.health-check';
      const exists = await this.storageProvider.exists(sentinel);
      if (!exists) {
        throw new Error(
          `Storage sentinel "${sentinel}" missing or provider swallowed existence check`,
        );
      }
      return this.getStatus(key, true);
    } catch (error) {
      const result = this.getStatus(key, false, {
        message: error instanceof Error ? error.message : 'Storage unreachable',
      });
      throw new HealthCheckError('Storage health check failed', result);
    }
  }
}
