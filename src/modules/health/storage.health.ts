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
 * Health indicator for S3/Wasabi object storage connectivity.
 *
 * Performs a lightweight existence check on a known sentinel key.
 * The exists() call issues a HeadObject request (or equivalent)
 * which validates credentials, network connectivity, and bucket
 * accessibility without any data transfer.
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
      // exists() issues a HeadObject against the configured bucket.
      // A successful call (true or false) proves the storage backend
      // is reachable and credentials are valid.
      await this.storageProvider.exists('.health-check');
      const result = this.getStatus(key, true);
      return result;
    } catch (error) {
      const result = this.getStatus(key, false, {
        message: error instanceof Error ? error.message : 'Storage unreachable',
      });
      throw new HealthCheckError('Storage health check failed', result);
    }
  }
}
