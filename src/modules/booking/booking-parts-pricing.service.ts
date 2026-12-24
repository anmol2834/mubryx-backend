/**
 * Recomputes a retail booking's totals after its spare parts change, then
 * clears the cached views and tells connected apps. Only confirmed, not
 * removed lines are billed; lines waiting for verification add nothing.
 */
import { Injectable } from '@nestjs/common';

import { RedisService } from '../../infrastructure/redis/redis.service';
import { PrismaService } from '../../prisma/prisma.service';
import { REALTIME_EVENTS } from '../../realtime/constants/realtime-events.constant';
import { RealtimeService } from '../../realtime/services/realtime.service';
import { BILLABLE_BOOKING_PART, sumBilled } from '../parts-catalog/part-usage.util';

@Injectable()
export class BookingPartsPricingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly realtime: RealtimeService,
  ) {}

  async recalculate(bookingId: string, technicianId?: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        items: true,
        spareParts: { where: BILLABLE_BOOKING_PART },
        extraCharges: {
          where: { status: { in: ['APPROVED', 'POSTED_TO_INVOICE'] }, payer: 'CUSTOMER' },
        },
      },
    });
    if (!booking) return;

    const subtotal = Math.round(booking.items.reduce((s, i) => s + i.unitPrice * i.quantity, 0) * 100) / 100;
    const sparePartsTotal = sumBilled(booking.spareParts);
    const extraChargesTotal = Math.round((booking.extraCharges || []).reduce((s, c) => s + c.taxableAmount, 0) * 100) / 100;
    const discount = Math.min(subtotal, Math.max(0, booking.discount || 0));
    const totalTaxable = Math.round(Math.max(0, subtotal - discount + sparePartsTotal + extraChargesTotal) * 100) / 100;
    const tax = Math.round(totalTaxable * 0.18 * 100) / 100;
    const totalAmount = Math.round((totalTaxable + tax) * 100) / 100;

    await this.prisma.booking.update({ where: { id: bookingId }, data: { subtotal, tax, totalAmount } });
    await this.invalidate(bookingId, booking.customerId);

    // Apps replace their parts list with this one: send every line still on the job.
    const visible = await this.prisma.bookingSparePart.findMany({
      where: { bookingId, removedAt: null },
      orderBy: { createdAt: 'asc' },
    });
    this.realtime.emitBookingEvent(bookingId, REALTIME_EVENTS.BOOKING.STATUS_CHANGED, {
      bookingId,
      bookingNumber: booking.bookingNumber,
      customerId: booking.customerId,
      technicianId: technicianId || booking.technicianId,
      status: booking.status,
      pricing: { subtotal, discount: booking.discount, tax, total: totalAmount },
      totalAmount,
      spareParts: visible,
      updatedAt: new Date().toISOString(),
    } as any);
    return { subtotal, sparePartsTotal, tax, totalAmount };
  }

  async invalidate(bookingId: string, customerId?: string | null) {
    const keys = [`booking:tech-detail:${bookingId}`, `cache:admin:booking:${bookingId}`];
    if (customerId)
      keys.push(
        `booking:customer:${customerId}:all`,
        `booking:customer:${customerId}:upcoming`,
        `booking:customer:${customerId}:detail:${bookingId}`,
      );
    await Promise.all(keys.map((k) => this.redis.del(k).catch(() => undefined)));
  }
}
