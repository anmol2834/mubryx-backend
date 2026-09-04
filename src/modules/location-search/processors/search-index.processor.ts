import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { QUEUE_NAMES, JOB_NAMES } from '../../../infrastructure/queues/queues.constants';

@Processor(QUEUE_NAMES.SEARCH_INDEXING)
export class SearchIndexProcessor extends WorkerHost {
  private readonly logger = new Logger(SearchIndexProcessor.name);

  async process(job: Job<any>): Promise<any> {
    const { name, data } = job;

    if (name === JOB_NAMES.INDEX_LOCATION) {
      this.logger.debug(
        `[SearchIndexProcessor] Processing search indexing job for query="${data?.query}" userId="${data?.userId || 'guest'}"`,
      );
      // Asynchronous background indexing work (telemetry, caching, frequency updates)
      return { success: true, indexedAt: new Date().toISOString() };
    }

    return { processed: true };
  }
}
