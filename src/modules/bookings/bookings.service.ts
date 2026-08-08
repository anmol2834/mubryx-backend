import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateBookingDto } from './dto/create-booking.dto';
import { BookingStatus, PaymentStatus } from '@prisma/client';

@Injectable()
export class BookingsService {
  constructor(private prisma: PrismaService) {}

  async createBooking(userId: string, dto: CreateBookingDto) {
    if (!dto.items || dto.items.length === 0) {
      throw new BadRequestException('Booking must contain at least one item');
    }

    // Calculate subtotal
    const subtotal = dto.items.reduce(
      (sum, item) => sum + item.price * (item.quantity || 1),
      0,
    );

    let discount = 0;
    let couponId: string | undefined = undefined;

    if (dto.couponCode) {
      const coupon = await this.prisma.coupon.findFirst({
        where: { code: dto.couponCode.toUpperCase(), isActive: true },
      });
      if (coupon) {
        couponId = coupon.id;
        if (coupon.discountPercent) {
          discount = (subtotal * coupon.discountPercent) / 100;
          if (coupon.maxDiscount && discount > coupon.maxDiscount) {
            discount = coupon.maxDiscount;
          }
        } else if (coupon.flatDiscount) {
          discount = coupon.flatDiscount;
        }
      }
    }

    const tax = Math.round((subtotal - discount) * 0.05); // 5% GST tax estimate
    const total = Math.max(0, subtotal - discount + tax);

    // Generate unique booking number (e.g. MBX-829104)
    const bookingNumber = `MBX-${Math.floor(100000 + Math.random() * 900000)}`;

    // Create booking and items in a transaction
    const booking = await this.prisma.booking.create({
      data: {
        bookingNumber,
        userId,
        addressId: dto.addressId || null,
        scheduleMode: dto.scheduleMode || 'NOW',
        scheduledDate: dto.scheduledDate || null,
        scheduledTime: dto.scheduledTime || null,
        paymentMethod: dto.paymentMethod || 'CASH',
        paymentStatus: PaymentStatus.PENDING,
        subtotal,
        discount,
        tax,
        total,
        notes: dto.notes || null,
        couponId: couponId || null,
        status: BookingStatus.ASSIGNED, // Auto-assign simulated technician
        technicianName: 'Rajesh Kumar',
        technicianPhone: '+91 98765 43210',
        technicianAvatar: 'https://images.unsplash.com/photo-1540569014015-19a7be504e3a?auto=format&fit=crop&w=300&q=80',
        items: {
          create: dto.items.map((item) => ({
            serviceId: item.serviceId || null,
            title: item.title,
            unitPrice: item.price,
            price: item.price,
            quantity: item.quantity || 1,
          })),
        },
      },
      include: {
        items: true,
        address: true,
      },
    });

    return booking;
  }

  async getUserBookings(userId: string) {
    return this.prisma.booking.findMany({
      where: { userId },
      include: {
        items: true,
        address: true,
        review: true,
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async getBookingById(id: string, userId: string) {
    const booking = await this.prisma.booking.findFirst({
      where: { id, userId },
      include: {
        items: true,
        address: true,
        review: true,
      },
    });

    if (!booking) {
      throw new NotFoundException(`Booking not found`);
    }

    return booking;
  }

  async cancelBooking(id: string, userId: string) {
    const booking = await this.prisma.booking.findFirst({
      where: { id, userId },
    });

    if (!booking) {
      throw new NotFoundException(`Booking not found`);
    }

    if (booking.status === BookingStatus.COMPLETED) {
      throw new BadRequestException('Completed bookings cannot be cancelled');
    }

    return this.prisma.booking.update({
      where: { id },
      data: { status: BookingStatus.CANCELLED },
      include: { items: true, address: true },
    });
  }

  async trackBooking(id: string, userId: string) {
    const booking = await this.prisma.booking.findFirst({
      where: { id, userId },
      include: { items: true, address: true },
    });

    if (!booking) {
      throw new NotFoundException(`Booking not found`);
    }

    return {
      bookingId: booking.id,
      bookingNumber: booking.bookingNumber,
      status: booking.status,
      technician: {
        name: booking.technicianName || 'Assigning Technician...',
        phone: booking.technicianPhone || '',
        avatar: booking.technicianAvatar || '',
        rating: 4.9,
        jobsCompleted: 142,
        estimatedArrival: '15-20 mins',
        currentLat: 28.628,
        currentLng: 77.375,
      },
      scheduleDate: booking.scheduledDate,
      scheduleTime: booking.scheduledTime,
    };
  }
}
