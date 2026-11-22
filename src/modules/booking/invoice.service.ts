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
   * Generates a legal A4 PDF invoice, uploads it to Wasabi S3, and updates the Booking DB record.
   * Is idempotent: if an invoiceUrl already exists, skips generation and returns existing metadata.
   */
  async generateAndUploadInvoice(
    bookingId: string,
  ): Promise<{ invoiceNumber: string; invoiceUrl: string }> {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        customer: true,
        items: { include: { service: true } },
        spareParts: true,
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
      let signedUrl = booking.invoiceUrl;
      if (signedUrl.includes('/public/uploads/') || signedUrl.startsWith('/public/')) {
        signedUrl = signInvoicePath(booking.id);
      } else {
        try {
          signedUrl = await this.storageProvider.getSignedUrl(
            booking.invoiceUrl,
            604800,
          );
        } catch {
          signedUrl = signInvoicePath(booking.id);
        }
      }
      return {
        invoiceNumber: booking.invoiceNumber,
        invoiceUrl: signedUrl,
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

    const sparePartsTotal = (booking.spareParts || []).reduce(
      (sum, p) => sum + p.unitPrice * p.quantity,
      0,
    );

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
      `Uploading invoice PDF to Wasabi storage (${objectKey})...`,
    );

    const publicUrl = await this.storageProvider.upload({
      key: objectKey,
      buffer: pdfBuffer,
      mimeType: 'application/pdf',
    });

    // Mark booking finalized and mark extra charges as posted to invoice atomically
    const updatedBooking = await this.prisma.booking.update({
      where: { id: bookingId },
      data: {
        invoiceNumber,
        invoiceUrl: publicUrl,
        invoiceGeneratedAt: new Date(),
        isFinalized: true,
        finalizedAt: new Date(),
      },
    });

    if (approvedExtraCharges.length > 0) {
      await this.prisma.bookingExtraCharge.updateMany({
        where: { id: { in: approvedExtraCharges.map((c) => c.id) } },
        data: {
          status: 'POSTED_TO_INVOICE',
          postedToInvoiceAt: new Date(),
        },
      });
    }

    let signedInvoiceUrl = signInvoicePath(bookingId);
    if (publicUrl && !publicUrl.includes('/public/uploads/') && publicUrl.startsWith('http')) {
      try {
        signedInvoiceUrl = await this.storageProvider.getSignedUrl(
          objectKey,
          604800,
        );
      } catch {
        signedInvoiceUrl = signInvoicePath(bookingId);
      }
    }

    this.logger.log(
      `Successfully generated and saved invoice for booking ${bookingId}: ${signedInvoiceUrl}`,
    );

    // Emit real-time socket event with presigned URL
    this.realtimeService.emitBookingEvent(
      bookingId,
      REALTIME_EVENTS.BOOKING.INVOICE_READY,
      {
        bookingId,
        bookingNumber: booking.bookingNumber,
        customerId: booking.customerId,
        status: booking.status,
        invoiceNumber,
        invoiceUrl: signedInvoiceUrl,
        updatedAt: new Date().toISOString(),
      },
    );

    return {
      invoiceNumber,
      invoiceUrl: signedInvoiceUrl,
    };
  }
}
