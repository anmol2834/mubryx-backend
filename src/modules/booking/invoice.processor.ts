import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import {
  QUEUE_NAMES,
  JOB_NAMES,
} from '../../infrastructure/queues/queues.constants';
import { InvoiceService } from './invoice.service';

@Processor(QUEUE_NAMES.INVOICE)
export class InvoiceProcessor extends WorkerHost {
  private readonly logger = new Logger(InvoiceProcessor.name);

  constructor(private readonly invoiceService: InvoiceService) {
    super();
  }

  async process(job: Job<{ bookingId: string }>): Promise<any> {
    if (job.name === JOB_NAMES.GENERATE_INVOICE) {
      this.logger.log(
        `[InvoiceProcessor] Processing invoice generation for booking=${job.data.bookingId} (jobId=${job.id})`,
      );
      try {
        const result = await this.invoiceService.generateAndUploadInvoice(
          job.data.bookingId,
        );
        this.logger.log(
          `[InvoiceProcessor] Successfully generated invoice for booking=${job.data.bookingId}`,
        );
        return result;
      } catch (err: any) {
        this.logger.error(
          `[InvoiceProcessor] Error processing invoice for booking=${job.data.bookingId}: ${err?.message}`,
          err?.stack,
        );
        throw err;
      }
    }
  }
}
