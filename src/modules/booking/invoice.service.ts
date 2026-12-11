import { BILLABLE_BOOKING_PART, sumBilled } from '../parts-catalog/part-usage.util';
import {
  Injectable,
  Logger,
  Inject,
  Optional,
  NotFoundException,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { PrismaService } from '../../prisma/prisma.service';
import {
  STORAGE_PROVIDER,
  StorageProvider,
} from '../../infrastructure/storage/storage.provider';
import { PdfInvoiceService } from './pdf-invoice.service';
import { RealtimeService } from '../../realtime/services/realtime.service';
import { REALTIME_EVENTS } from '../../realtime/constants/realtime-events.constant';
import { RedisService } from '../../infrastructure/redis/redis.service';
import {
  QUEUE_NAMES,
  JOB_NAMES,
} from '../../infrastructure/queues/queues.constants';

import { signInvoicePath } from '../../common/security/signed-url.util';
const STATE_GST_CODES: Record<string, string> = {
  'GUJARAT': '24',
  'MAHARASHTRA': '27',
  'TAMIL NADU': '33',
  'DELHI': '07',
  'KARNATAKA': '29',
  'HARYANA': '06',
  'UTTAR PRADESH': '09',
  'RAJASTHAN': '08',
  'WEST BENGAL': '19',
  'TELANGANA': '36',
  'ANDHRA PRADESH': '37',
  'PUNJAB': '03',
  'KERALA': '32',
  'MADHYA PRADESH': '23',
};

@Injectable()
export class InvoiceService {
  private readonly logger = new Logger(InvoiceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly pdfInvoiceService: PdfInvoiceService,
    private readonly realtimeService: RealtimeService,
    @Inject(STORAGE_PROVIDER) private readonly storageProvider: StorageProvider,
    @Optional()
    @InjectQueue(QUEUE_NAMES.INVOICE)
    private readonly invoiceQueue?: Queue,
    @Optional()
    private readonly redis?: RedisService,
  ) {}

  /**
   * Asynchronously queues invoice generation in BullMQ background worker (non-blocking).
   * Falls back to non-blocking promise if queue is unavailable.
   */
  async queueInvoiceGeneration(bookingId: string): Promise<void> {
    try {
      if (this.invoiceQueue) {
        await this.invoiceQueue.add(
          JOB_NAMES.GENERATE_INVOICE,
          { bookingId },
          {
            attempts: 3,
            backoff: { type: 'exponential', delay: 2000 },
            removeOnComplete: true,
          },
        );
        this.logger.log(
          `[InvoiceService] Queued invoice generation job for booking ${bookingId}`,
        );
        return;
      }
    } catch (err: any) {
      this.logger.warn(
        `[InvoiceService] Failed to queue invoice into BullMQ: ${err?.message}. Executing async fallback.`,
      );
    }

    // Resilient fallback: asynchronous execution without blocking caller
    this.generateAndUploadInvoice(bookingId).catch((err) => {
      this.logger.error(
        `[InvoiceService] Async invoice fallback failed for booking ${bookingId}: ${err?.message}`,
        err?.stack,
      );
    });
  }

  /**
   * Generates a legal A4 PDF invoice, uploads it to S3, and updates the Booking DB record.
   * Serialized with a short-lived Redis lock + DB conditional update so concurrent BullMQ
   * and on-demand stream requests never delete each other's S3 PDF.
   */
  async generateAndUploadInvoice(
    bookingId: string,
  ): Promise<{ invoiceNumber: string; invoiceUrl: string }> {
    const lockKey = `lock:invoice:${bookingId}`;
    let lockAcquired = false;

    if (this.redis?.isReady()) {
      for (let attempt = 0; attempt < 8; attempt++) {
        lockAcquired = await this.redis.setNx(lockKey, '1', 30);
        if (lockAcquired) break;

        // Another worker is currently generating the invoice; wait briefly then re-check DB.
        await new Promise((resolve) => setTimeout(resolve, 350));
        const existing = await this.prisma.booking.findUnique({
          where: { id: bookingId },
          select: { id: true, invoiceNumber: true, invoiceUrl: true },
        });
        if (existing?.invoiceUrl && existing?.invoiceNumber) {
          return {
            invoiceNumber: existing.invoiceNumber,
            invoiceUrl: signInvoicePath(existing.id),
          };
        }
      }
    }

    try {
      const booking = await this.prisma.booking.findUnique({
        where: { id: bookingId },
        include: {
          customer: true,
          items: { include: { service: true } },
          // Only confirmed lines are billed; pending or removed ones never are.
          spareParts: { where: BILLABLE_BOOKING_PART, orderBy: { createdAt: 'asc' } },
          extraCharges: true,
          technician: { include: { user: true } },
        },
      });

      if (!booking) {
        throw new NotFoundException(
          `Booking '${bookingId}' not found for invoice generation`,
        );
      }

      // Idempotency check: Never regenerate if invoice already exists
      if (booking.invoiceUrl && booking.invoiceNumber) {
        this.logger.log(
          `Invoice already exists for booking ${bookingId}: ${booking.invoiceNumber}`,
        );
        return {
          invoiceNumber: booking.invoiceNumber,
          invoiceUrl: signInvoicePath(booking.id),
        };
      }

      // Generate unique sequential invoice number
      const now = new Date();
      const yyyy = now.getFullYear();
      const mm = String(now.getMonth() + 1).padStart(2, '0');
      const dd = String(now.getDate()).padStart(2, '0');
      const seq = booking.bookingNumber.includes('-')
        ? booking.bookingNumber.split('-').pop()
        : booking.id.slice(-6).toUpperCase();

      const invoiceNumber = `INV-MBX-${yyyy}${mm}${dd}-${seq}`;

      const sparePartsTotal = sumBilled(booking.spareParts);

      const approvedExtraCharges = (booking.extraCharges || []).filter(
        (c) => c.status === 'APPROVED' || c.status === 'POSTED_TO_INVOICE',
      );

      const customerExtraChargesTotal = approvedExtraCharges
        .filter((c) => c.payer === 'CUSTOMER')
        .reduce((sum, c) => sum + c.taxableAmount, 0);

      const invoiceDateFormatted = now.toLocaleDateString('en-IN', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
      });

      const stateName = (booking.snapshotState || 'Gujarat').trim();
      const stateCode = STATE_GST_CODES[stateName.toUpperCase()] || '24';
      const cityName = booking.snapshotCity || 'Ahmedabad';

      const preparedBooking = {
        ...booking,
        invoiceNumber,
        invoiceDateFormatted,
        customerName: booking.customer?.name || 'Valued Customer',
        customerPhone: booking.customer?.phone || 'N/A',
        customerAddress: booking.snapshotAddress || 'N/A',
        placeOfSupply: `${cityName}, ${stateName} (${stateCode})`,
        sparePartsTotal,
        extraCharges: approvedExtraCharges,
        customerExtraChargesTotal,
        technicianName:
          booking.technician?.fullName || booking.technician?.user?.name || null,
      };

      this.logger.log(
        `Generating PDF invoice for booking ${bookingId} (${invoiceNumber})...`,
      );
      const pdfBuffer =
        await this.pdfInvoiceService.generateInvoicePdf(preparedBooking);

      const objectKey = `invoices/${booking.id}/${invoiceNumber}.pdf`;
      this.logger.log(
        `Uploading invoice PDF to object storage (${objectKey})...`,
      );

      const storedRef = await this.storageProvider.upload({
        key: objectKey,
        buffer: pdfBuffer,
        mimeType: 'application/pdf',
      });

      // Mark booking finalized and post approved extra charges atomically; guard against concurrent winner
      let finalInvoiceNumber = invoiceNumber;
      let wonRace = true;
      try {
        await this.prisma.$transaction(async (tx) => {
          const updated = await tx.booking.updateMany({
            where: { id: bookingId, invoiceUrl: null },
            data: {
              invoiceNumber,
              invoiceUrl: storedRef,
              invoiceGeneratedAt: new Date(),
              isFinalized: true,
              finalizedAt: new Date(),
            },
          });

          if (updated.count === 0) {
            wonRace = false;
            const current = await tx.booking.findUnique({
              where: { id: bookingId },
              select: { invoiceNumber: true },
            });
            if (current?.invoiceNumber) {
              finalInvoiceNumber = current.invoiceNumber;
            }
            return;
          }

          if (approvedExtraCharges.length > 0) {
            await tx.bookingExtraCharge.updateMany({
              where: { id: { in: approvedExtraCharges.map((c) => c.id) } },
              data: {
                status: 'POSTED_TO_INVOICE',
                postedToInvoiceAt: new Date(),
              },
            });
          }
        });
      } catch (dbErr) {
        // Only delete S3 object if no DB row points to it
        const existing = await this.prisma.booking
          .findUnique({ where: { id: bookingId }, select: { invoiceUrl: true } })
          .catch(() => null);
        if (!existing?.invoiceUrl) {
          await this.storageProvider.delete(objectKey).catch(() => null);
        }
        throw dbErr;
      }

      const signedInvoiceUrl = signInvoicePath(bookingId);

      if (!wonRace) {
        return {
          invoiceNumber: finalInvoiceNumber,
          invoiceUrl: signedInvoiceUrl,
        };
      }

      this.logger.log(
        `Successfully generated and saved invoice for booking ${bookingId}: ${signedInvoiceUrl}`,
      );

      // Emit real-time socket event with signed path and technicianId so both apps receive it
      this.realtimeService.emitBookingEvent(
        bookingId,
        REALTIME_EVENTS.BOOKING.INVOICE_READY,
        {
          bookingId,
          bookingNumber: booking.bookingNumber,
          customerId: booking.customerId,
          technicianId: booking.technicianId,
          status: booking.status,
          invoiceNumber: finalInvoiceNumber,
          invoiceUrl: signedInvoiceUrl,
          updatedAt: new Date().toISOString(),
        },
      );

      return {
        invoiceNumber: finalInvoiceNumber,
        invoiceUrl: signedInvoiceUrl,
      };
    } finally {
      if (lockAcquired && this.redis?.isReady()) {
        await this.redis.del(lockKey).catch(() => {});
      }
    }
  }
}
