import { BILLABLE_BOOKING_PART, sumBilled } from '../parts-catalog/part-usage.util';
import {
  Injectable,
  Logger,
  NotFoundException,
  ForbiddenException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  CreateEstimateRevisionDto,
  CreateExtraChargeDto,
} from './dto/estimate-revision.dto';
import {
  BookingStatus,
  EstimateRevisionStatus,
  EstimateItemStatus,
  EstimatePayer,
  Prisma,
} from '../../generated/prisma/client';
import { RealtimeService } from '../../realtime/services/realtime.service';
import { REALTIME_EVENTS } from '../../realtime/constants/realtime-events.constant';

import { resolveBookingAccess } from '../../common/security/booking-access';
@Injectable()
export class EstimateRevisionService {
  private readonly logger = new Logger(EstimateRevisionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtimeService: RealtimeService,
  ) {}

  /**
   * Technician or Admin submits an itemized estimate revision for extra issues (e.g. physical damage).
   * Enforces:
   * 1. Assigned technician / assigned item permissions.
   * 2. Finalization guard (prevents changing finalized invoices).
   * 3. Controlled rate adjustment reason requirement.
   * 4. Single posting key and immutable revision creation.
   */
  async recordEstimateRevision(
    userId: string,
    userRole: string,
    bookingId: string,
    dto: CreateEstimateRevisionDto,
  ) {
    if (!dto.charges || dto.charges.length === 0) {
      throw new BadRequestException('Estimate revision must include at least one charge item.');
    }

    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        items: true,
      },
    });

    if (!booking) {
      throw new NotFoundException(`Booking '${bookingId}' not found.`);
    }

    if (booking.status === BookingStatus.CANCELLED) {
      throw new BadRequestException('Cannot record estimate revision for a cancelled booking.');
    }

    // Finalization Guard: Prevent late or offline diagnostic tampering once invoice is locked
    if (booking.isFinalized || booking.invoiceGeneratedAt != null) {
      throw new ConflictException(
        'Booking invoice has already been finalized. Late or offline estimate submissions cannot alter a finalized invoice.',
      );
    }

    let recordedTechId = userId;

    if (userRole === 'TECHNICIAN') {
      const techProfile = await this.prisma.technicianProfile.findUnique({
        where: { userId },
      });

      if (!techProfile) {
        throw new ForbiddenException('Only verified technicians can record estimates.');
      }

      // Check booking assignment
      const isBookingTech = booking.technicianId === techProfile.id;

      // Check item-level assignment if specified
      for (const charge of dto.charges) {
        if (charge.bookingItemId) {
          const item = booking.items.find((i) => i.id === charge.bookingItemId);
          if (!item) {
            throw new BadRequestException(
              `Booking item '${charge.bookingItemId}' does not belong to booking '${bookingId}'.`,
            );
          }
          const isItemTech = item.technicianId === techProfile.id;
          if (!isBookingTech && !isItemTech) {
            throw new ForbiddenException(
              `Technician is not assigned to booking item '${charge.bookingItemId}'.`,
            );
          }
        } else if (!isBookingTech) {
          throw new ForbiddenException(
            'Technician is not assigned to this booking.',
          );
        }
      }

      recordedTechId = techProfile.id;
    }

    // Validate charges and compute financial figures with integer paise precision
    const computedCharges = dto.charges.map((charge, idx) => {
      if (charge.rateAdjusted) {
        if (!charge.rateAdjustmentReason || charge.rateAdjustmentReason.trim().length < 5) {
          throw new BadRequestException(
            `A valid rate adjustment reason (min 5 characters) is required when rate is adjusted for '${charge.title}'.`,
          );
        }
      }

      const qty = charge.quantity && charge.quantity > 0 ? charge.quantity : 1;
      const discount = charge.discount && charge.discount > 0 ? charge.discount : 0;
      const rate = Math.round(charge.rate * 100) / 100;
      const taxableAmount = Math.round((rate * qty - discount) * 100) / 100;

      if (taxableAmount < 0) {
        throw new BadRequestException(
          `Taxable amount cannot be negative for charge '${charge.title}'.`,
        );
      }

      const tax = Math.round(taxableAmount * 0.18 * 100) / 100;
      const totalAmount = Math.round((taxableAmount + tax) * 100) / 100;
      const payer = charge.payer || EstimatePayer.CUSTOMER;

      return {
        ...charge,
        rate,
        quantity: qty,
        discount,
        taxableAmount,
        tax,
        totalAmount,
        payer,
        idx,
      };
    });

    const revisionSubtotal = Math.round(
      computedCharges.reduce((sum, c) => sum + c.taxableAmount, 0) * 100,
    ) / 100;
    const revisionTax = Math.round(
      computedCharges.reduce((sum, c) => sum + c.tax, 0) * 100,
    ) / 100;
    const revisionTotal = Math.round(
      computedCharges.reduce((sum, c) => sum + c.totalAmount, 0) * 100,
    ) / 100;

    const customerCharge = Math.round(
      computedCharges
        .filter((c) => c.payer === EstimatePayer.CUSTOMER)
        .reduce((sum, c) => sum + c.totalAmount, 0) * 100,
    ) / 100;

    const warrantyCharge = Math.round(
      computedCharges
        .filter((c) => c.payer === EstimatePayer.WARRANTY)
        .reduce((sum, c) => sum + c.totalAmount, 0) * 100,
    ) / 100;

    const oemCharge = Math.round(
      computedCharges
        .filter((c) => c.payer === EstimatePayer.CONTRACT_OEM)
        .reduce((sum, c) => sum + c.totalAmount, 0) * 100,
    ) / 100;

    // Atomically persist revision and extra charges in database transaction
    const txResult = await this.prisma.$transaction(async (tx) => {
      const latestRev = await tx.bookingEstimateRevision.findFirst({
        where: { bookingId },
        orderBy: { revisionNumber: 'desc' },
      });

      const nextRevNumber = (latestRev?.revisionNumber || 0) + 1;

      // Supersede any previous pending revision
      await tx.bookingEstimateRevision.updateMany({
        where: { bookingId, status: EstimateRevisionStatus.PENDING_APPROVAL },
        data: { status: EstimateRevisionStatus.SUPERSEDED },
      });

      const revision = await tx.bookingEstimateRevision.create({
        data: {
          bookingId,
          revisionNumber: nextRevNumber,
          status: EstimateRevisionStatus.PENDING_APPROVAL,
          subtotal: revisionSubtotal,
          tax: revisionTax,
          totalAmount: revisionTotal,
          customerCharge,
          warrantyCharge,
          oemCharge,
          itemsSnapshot: computedCharges as any,
          createdBy: recordedTechId,
          actorRole: userRole,
          changeReason: dto.changeReason || 'On-site diagnostic estimate',
        },
      });

      const createdCharges = [];
      const timestamp = Date.now();

      for (const item of computedCharges) {
        const postingKey = `${bookingId}:rev${nextRevNumber}:${item.idx}:${timestamp}`;
        const charge = await tx.bookingExtraCharge.create({
          data: {
            bookingId,
            bookingItemId: item.bookingItemId || null,
            diagnosticId: item.diagnosticId || null,
            estimateRevisionId: revision.id,
            revisionNumber: nextRevNumber,
            issueType: item.issueType,
            title: item.title,
            description: item.description || null,
            evidenceNotes: item.evidenceNotes || null,
            requiredSkill: item.requiredSkill || null,
            rate: item.rate,
            quantity: item.quantity,
            laborCost: item.laborCost || 0,
            partsCost: item.partsCost || 0,
            discount: item.discount,
            taxableAmount: item.taxableAmount,
            tax: item.tax,
            totalAmount: item.totalAmount,
            rateAdjusted: item.rateAdjusted || false,
            rateAdjustmentReason: item.rateAdjustmentReason || null,
            payer: item.payer,
            status: EstimateItemStatus.ESTIMATED,
            postingKey,
            recordedByTechId: recordedTechId,
          },
        });
        createdCharges.push(charge);
      }

      this.logger.log(
        `Created estimate revision #${nextRevNumber} for booking ${bookingId} with ${createdCharges.length} charges`,
      );

      return {
        ...revision,
        charges: createdCharges,
      };
    });

    // Realtime notification AFTER transaction commits so REST refetches see committed rows
    this.realtimeService.emitBookingEvent(
      bookingId,
      REALTIME_EVENTS.BOOKING.ESTIMATE_CREATED,
      {
        bookingId,
        bookingNumber: booking.bookingNumber,
        customerId: booking.customerId,
        technicianId: booking.technicianId ?? (userRole === 'TECHNICIAN' ? recordedTechId : null),
        status: booking.status,
        revisionNumber: txResult.revisionNumber,
        totalAmount: revisionTotal,
        customerCharge,
        chargesCount: txResult.charges.length,
        updatedAt: new Date().toISOString(),
      },
    );

    return txResult;
  }

  /**
   * Customer or Admin approves or rejects an estimate revision.
   * Technicians CANNOT approve customer charges.
   * On approval, the single authoritative ledger updates and recalculates tax/total.
   */
  async approveOrRejectRevision(
    userId: string,
    userRole: string,
    bookingId: string,
    revisionNumber: number,
    decision: 'APPROVED' | 'REJECTED',
    reason?: string,
  ) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
    });

    if (!booking) {
      throw new NotFoundException(`Booking '${bookingId}' not found.`);
    }

    if (booking.isFinalized || booking.invoiceGeneratedAt != null) {
      throw new ConflictException(
        'Booking invoice has already been finalized. Cannot modify estimates on a finalized booking.',
      );
    }

    // Role verification: Customers can approve their booking; Admins can approve any booking.
    if (userRole === 'CUSTOMER') {
      if (booking.customerId !== userId) {
        throw new ForbiddenException('Forbidden: You can only approve estimates for your own booking.');
      }
    } else if (userRole === 'TECHNICIAN') {
      throw new ForbiddenException(
        'Forbidden: Technicians are not permitted to approve or reject customer-facing estimates.',
      );
    }

    const revision = await this.prisma.bookingEstimateRevision.findUnique({
      where: {
        bookingId_revisionNumber: {
          bookingId,
          revisionNumber,
        },
      },
      include: {
        charges: true,
      },
    });

    if (!revision) {
      throw new NotFoundException(
        `Estimate revision #${revisionNumber} not found for booking '${bookingId}'.`,
      );
    }

    if (revision.status !== EstimateRevisionStatus.PENDING_APPROVAL) {
      throw new ConflictException(
        `Estimate revision #${revisionNumber} is already ${revision.status}. Only pending revisions can be acted upon.`,
      );
    }

    const txResult = await this.prisma.$transaction(async (tx) => {
      if (decision === 'APPROVED') {
        const updatedRevision = await tx.bookingEstimateRevision.update({
          where: { id: revision.id },
          data: {
            status: EstimateRevisionStatus.APPROVED,
            approvedBy: userId,
            approvedAt: new Date(),
          },
        });

        await tx.bookingExtraCharge.updateMany({
          where: { estimateRevisionId: revision.id },
          data: {
            status: EstimateItemStatus.APPROVED,
            approvedBy: userId,
            approvedAt: new Date(),
          },
        });

        // Reconcile booking totals with integer paise precision
        const reconciled = await this.reconcileBookingTotals(bookingId, tx);

        this.logger.log(
          `Estimate revision #${revisionNumber} APPROVED for booking ${bookingId}. Reconciled total: ₹${reconciled.totalAmount}`,
        );

        return {
          revision: updatedRevision,
          reconciledTotals: reconciled,
        };
      } else {
        // REJECTED
        const updatedRevision = await tx.bookingEstimateRevision.update({
          where: { id: revision.id },
          data: {
            status: EstimateRevisionStatus.REJECTED,
            rejectedBy: userId,
            rejectedAt: new Date(),
            rejectionReason: reason || 'Declined by customer',
          },
        });

        await tx.bookingExtraCharge.updateMany({
          where: { estimateRevisionId: revision.id },
          data: {
            status: EstimateItemStatus.REJECTED,
            rejectionReason: reason || 'Declined by customer',
          },
        });

        this.logger.log(
          `Estimate revision #${revisionNumber} REJECTED for booking ${bookingId}. Reason: ${reason || 'Declined'}`,
        );

        return {
          revision: updatedRevision,
        };
      }
    });

    if (decision === 'APPROVED') {
      this.realtimeService.emitBookingEvent(
        bookingId,
        REALTIME_EVENTS.BOOKING.ESTIMATE_APPROVED,
        {
          bookingId,
          bookingNumber: booking.bookingNumber,
          customerId: booking.customerId,
          technicianId: booking.technicianId,
          status: booking.status,
          revisionNumber,
          approvedBy: userId,
          reconciledTotals: (txResult as any).reconciledTotals,
          pricing: (txResult as any).reconciledTotals
            ? {
                subtotal: (txResult as any).reconciledTotals.subtotal,
                discount: (txResult as any).reconciledTotals.discount,
                tax: (txResult as any).reconciledTotals.tax,
                total: (txResult as any).reconciledTotals.totalAmount,
              }
            : undefined,
          updatedAt: new Date().toISOString(),
        },
      );
    } else {
      this.realtimeService.emitBookingEvent(
        bookingId,
        REALTIME_EVENTS.BOOKING.ESTIMATE_REJECTED,
        {
          bookingId,
          bookingNumber: booking.bookingNumber,
          customerId: booking.customerId,
          technicianId: booking.technicianId,
          status: booking.status,
          revisionNumber,
          rejectedBy: userId,
          reason,
          updatedAt: new Date().toISOString(),
        },
      );
    }

    return txResult;
  }

  /**
   * Unified Single Ledger Reconciliation.
   * Recalculates taxable base, spare parts, and approved customer extra charges.
   * Computes exact 18% GST (9% CGST + 9% SGST) in integer paise.
   */
  async reconcileBookingTotals(
    bookingId: string,
    txClient?: Prisma.TransactionClient,
  ) {
    const client = txClient || this.prisma;

    const booking = await client.booking.findUnique({
      where: { id: bookingId },
      include: {
        items: true,
        spareParts: { where: BILLABLE_BOOKING_PART },
        extraCharges: {
          where: {
            status: { in: [EstimateItemStatus.APPROVED, EstimateItemStatus.POSTED_TO_INVOICE] },
            payer: EstimatePayer.CUSTOMER,
          },
        },
      },
    });

    if (!booking) {
      throw new NotFoundException(`Booking '${bookingId}' not found during financial reconciliation.`);
    }

    const baseSubtotal = Math.round(
      booking.items.reduce(
        (sum, item) => sum + item.unitPrice * item.quantity,
        0,
      ) * 100,
    ) / 100;

    const sparePartsTotal = sumBilled(booking.spareParts);

    const extraChargesTotal = Math.round(
      (booking.extraCharges || []).reduce(
        (sum, c) => sum + c.taxableAmount,
        0,
      ) * 100,
    ) / 100;

    const discount = Math.min(baseSubtotal, Math.max(0, booking.discount || 0));
    const totalTaxable = Math.round(
      Math.max(0, baseSubtotal - discount + sparePartsTotal + extraChargesTotal) * 100,
    ) / 100;

    const tax = Math.round(totalTaxable * 0.18 * 100) / 100;
    const grandTotal = Math.round((totalTaxable + tax) * 100) / 100;

    await client.booking.update({
      where: { id: bookingId },
      data: {
        subtotal: baseSubtotal,
        tax,
        totalAmount: grandTotal,
      },
    });

    return {
      subtotal: baseSubtotal,
      sparePartsTotal,
      extraChargesTotal,
      totalTaxable,
      tax,
      discount,
      totalAmount: grandTotal,
    };
  }

  /**
   * Fetches all estimate revisions and charges for a booking.
   */
  /**
   * Returns estimate revisions only to the booking's customer, an assigned
   * technician or an admin.
   */
  async getEstimateRevisionsForUser(user: any, bookingId: string) {
    const access = await resolveBookingAccess(
      this.prisma,
      {
        userId: user?.userId || user?.id || user?.sub,
        role: user?.role,
        roles: user?.roles,
      },
      bookingId,
    );
    if (!access) {
      throw new ForbiddenException('You do not have access to this booking');
    }
    return this.getEstimateRevisions(bookingId);
  }

  async getEstimateRevisions(bookingId: string) {
    return this.prisma.bookingEstimateRevision.findMany({
      where: { bookingId },
      include: {
        charges: true,
      },
      orderBy: { revisionNumber: 'desc' },
    });
  }
}
