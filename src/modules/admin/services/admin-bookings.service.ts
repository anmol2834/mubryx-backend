import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { RealtimeService } from '../../../realtime/services/realtime.service';
import { REALTIME_EVENTS } from '../../../realtime/constants/realtime-events.constant';
import { AuditLogService } from './audit-log.service';
import { AdminBookingsQueryDto } from '../dto/admin-query.dto';
import { AdminUpdateBookingStatusDto } from '../dto/update-booking-status.dto';
import { BookingStatus, Prisma } from '../../../generated/prisma/client';

@Injectable()
export class AdminBookingsService {
  private readonly logger = new Logger(AdminBookingsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtimeService: RealtimeService,
    private readonly auditLogService: AuditLogService,
  ) {}

  async getBookings(query: AdminBookingsQueryDto) {
    const page = Math.max(1, query.page || 1);
    const limit = Math.min(100, Math.max(1, query.limit || 20));
    const skip = (page - 1) * limit;

    const where: Prisma.BookingWhereInput = {};

    if (query.status && Object.values(BookingStatus).includes(query.status as BookingStatus)) {
      where.status = query.status as BookingStatus;
    } else if (query.tab === 'active') {
      where.status = {
        in: [
          BookingStatus.PENDING_MATCHING,
          BookingStatus.TECHNICIAN_SEARCHING,
          BookingStatus.PARTIALLY_ASSIGNED,
          BookingStatus.TECHNICIAN_ASSIGNED,
          BookingStatus.TECHNICIAN_ACCEPTED,
          BookingStatus.TECHNICIAN_ON_THE_WAY,
          BookingStatus.TECHNICIAN_ARRIVED,
          BookingStatus.SERVICE_STARTED,
          BookingStatus.PAYMENT_PENDING,
        ],
      };
    } else if (query.tab === 'completed') {
      where.status = {
        in: [BookingStatus.COMPLETED, BookingStatus.SERVICE_COMPLETED],
      };
    } else if (query.tab === 'cancelled') {
      where.status = {
        in: [BookingStatus.CANCELLED, BookingStatus.FAILED],
      };
    }

    if (query.search && query.search.trim().length > 0) {
      const s = query.search.trim();
      where.OR = [
        { bookingNumber: { contains: s, mode: 'insensitive' } },
        { customer: { name: { contains: s, mode: 'insensitive' } } },
        { customer: { phone: { contains: s } } },
        { technician: { fullName: { contains: s, mode: 'insensitive' } } },
        { technician: { user: { phone: { contains: s } } } },
      ];
    }

    const [total, items] = await Promise.all([
      this.prisma.booking.count({ where }),
      this.prisma.booking.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          customer: {
            select: { id: true, name: true, phone: true, email: true },
          },
          technician: {
            select: {
              id: true,
              fullName: true,
              currentCity: true,
              rating: true,
              user: { select: { phone: true } },
            },
          },
          address: true,
          items: {
            include: {
              service: {
                select: { id: true, title: true, price: true, image: true },
              },
            },
          },
        },
      }),
    ]);

    return {
      items,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  async getBookingById(id: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id },
      include: {
        customer: true,
        technician: {
          include: { user: true, bankDetails: true },
        },
        address: true,
        items: { include: { service: true } },
        statusHistory: { orderBy: { createdAt: 'asc' } },
        spareParts: true,
        dispatches: {
          include: { technician: { include: { user: true } } },
        },
        review: true,
        diagnostics: {
          include: {
            brand: true,
            applianceAsset: true,
            symptoms: true,
            findings: true,
            evidences: true,
            faults: true,
            resolutions: true,
            revisions: {
              orderBy: { revisionNumber: 'asc' },
            },
          },
        },
      },
    });

    if (!booking) {
      throw new NotFoundException(`Booking with ID "${id}" not found`);
    }

    return booking;
  }

  async updateBookingStatus(
    id: string,
    dto: AdminUpdateBookingStatusDto,
    adminUserId: string,
    ipAddress?: string,
    userAgent?: string,
  ) {
    const currentBooking = await this.prisma.booking.findUnique({
      where: { id },
      select: { id: true, status: true, bookingNumber: true, customerId: true, technicianId: true },
    });

    if (!currentBooking) {
      throw new NotFoundException(`Booking with ID "${id}" not found`);
    }

    const updatedBooking = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.booking.update({
        where: { id },
        data: {
          status: dto.status,
          cancellationReason:
            dto.status === BookingStatus.CANCELLED
              ? dto.reason || 'Cancelled by Administrator'
              : undefined,
          cancelledAt: dto.status === BookingStatus.CANCELLED ? new Date() : undefined,
          completedAt: dto.status === BookingStatus.COMPLETED ? new Date() : undefined,
        },
      });

      // Update associated booking items status
      if (dto.status === BookingStatus.CANCELLED) {
        await tx.bookingItem.updateMany({
          where: { bookingId: id },
          data: {
            status: 'CANCELLED',
            cancelledAt: new Date(),
            cancellationReason: dto.reason || 'Cancelled by Administrator',
          },
        });
      }

      // Record in status history
      await tx.bookingStatusHistory.create({
        data: {
          bookingId: id,
          fromStatus: currentBooking.status,
          toStatus: dto.status,
          changedBy: adminUserId,
          changedByType: 'ADMIN',
          reason: dto.reason || 'Status updated via Administrator Portal',
        },
      });

      return updated;
    });

    // Write persistent security audit log
    await this.auditLogService.log({
      userId: adminUserId,
      action: 'ADMIN_BOOKING_STATUS_UPDATE',
      resourceType: 'BOOKING',
      resourceId: id,
      details: {
        fromStatus: currentBooking.status,
        toStatus: dto.status,
        reason: dto.reason,
        bookingNumber: currentBooking.bookingNumber,
      },
      ipAddress,
      userAgent,
      status: 'SUCCESS',
    });

    // Emit real-time WebSocket events to customer and technicians
    this.realtimeService.emitBookingEvent(
      id,
      REALTIME_EVENTS.BOOKING.STATUS_CHANGED,
      {
        bookingId: id,
        bookingNumber: currentBooking.bookingNumber,
        customerId: currentBooking.customerId,
        technicianId: currentBooking.technicianId,
        status: dto.status,
        previousStatus: currentBooking.status,
        updatedAt: new Date().toISOString(),
      } as any,
    );

    this.realtimeService.emitToAdmins(REALTIME_EVENTS.BOOKING.STATUS_CHANGED, {
      bookingId: id,
      bookingNumber: currentBooking.bookingNumber,
      status: dto.status,
    });

    return updatedBooking;
  }
}
