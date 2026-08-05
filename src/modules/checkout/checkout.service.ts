import {
  Injectable,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CartService } from '../cart/cart.service';
import { AvailabilityService } from '../availability/availability.service';
import { PricingService } from '../pricing/pricing.service';
import { PromotionsService } from '../promotions/promotions.service';
import { CheckoutDto } from './dto/checkout.dto';
import { CartStatus, BookingStatus, PaymentStatus } from '@prisma/client';

@Injectable()
export class CheckoutService {
  constructor(
    private prisma: PrismaService,
    private cartService: CartService,
    private availabilityService: AvailabilityService,
    private pricingService: PricingService,
    private promotionsService: PromotionsService,
  ) {}

  async processCheckout(userId: string, dto: CheckoutDto) {
    // 0. Clean infrastructure idempotency lookup via dedicated table
    if (dto.idempotencyKey) {
      const existingRecord = await this.prisma.idempotencyRecord.findUnique({
        where: { key: dto.idempotencyKey },
        include: {
          booking: {
            include: { items: true, address: true },
          },
        },
      });

      if (existingRecord) {
        return {
          message: 'Checkout completed successfully (idempotent cached response)',
          booking: existingRecord.booking,
        };
      }
    }

    // 1. Fetch active cart
    const cart = await this.cartService.getOrCreateActiveCart(userId);

    if (!cart.items || cart.items.length === 0) {
      throw new BadRequestException('Cart is empty. Add services before checking out.');
    }

    if (dto.expectedCartVersion && dto.expectedCartVersion !== cart.version) {
      throw new ConflictException(
        `Cart modified prior to checkout. Expected v${dto.expectedCartVersion}, current v${cart.version}`,
      );
    }

    // 2. Validate availability across selected services
    const serviceIds = cart.items.map((item) => item.serviceId);
    await this.availabilityService.validateAvailability({
      addressId: dto.addressId,
      scheduleMode: dto.scheduleMode,
      scheduledDate: dto.scheduledDate,
      scheduledTime: dto.scheduledTime,
      serviceIds,
    });

    // 3. Re-evaluate pricing & coupon promotion
    const pricingItems = cart.items.map((item) => {
      const optionsPrice = item.options.reduce(
        (sum, opt) => sum + (opt.additionalPrice || 0),
        0,
      );
      return {
        serviceId: item.serviceId,
        unitPrice: item.service.price,
        quantity: item.quantity,
        optionsAdditionalPrice: optionsPrice,
      };
    });

    const couponPromotion = cart.promotions.find(
      (p) => p.promotionType === 'COUPON' && p.couponId,
    );

    let verifiedCoupon: any = null;
    if (couponPromotion?.coupon) {
      const rawSubtotal = pricingItems.reduce(
        (s, i) => s + (i.unitPrice + (i.optionsAdditionalPrice || 0)) * i.quantity,
        0,
      );
      verifiedCoupon = await this.promotionsService.validateCouponCode(
        couponPromotion.coupon.code,
        rawSubtotal,
      );
    }

    const financials = this.pricingService.calculateCartSummary(
      pricingItems,
      verifiedCoupon,
    );

    // 4. Generate unique booking number
    const bookingNumber = `MBX-${Math.floor(100000 + Math.random() * 900000)}`;

    // 5. Execute atomic transaction (Create Booking + Items, close Cart)
    const booking = await this.prisma.$transaction(async (tx) => {
      // Create Booking record
      const createdBooking = await tx.booking.create({
        data: {
          bookingNumber,
          userId,
          addressId: dto.addressId || null,
          status: BookingStatus.ASSIGNED,
          scheduleMode: dto.scheduleMode || 'NOW',
          scheduledDate: dto.scheduledDate || null,
          scheduledTime: dto.scheduledTime || null,
          paymentMethod: dto.paymentMethod || 'CASH',
          paymentStatus: PaymentStatus.PENDING,
          subtotal: financials.subtotal,
          discount: financials.discount,
          tax: financials.tax,
          total: financials.total,
          notes: dto.idempotencyKey
            ? `${dto.notes || ''} [IDEM:${dto.idempotencyKey}]`.trim()
            : dto.notes || null,
          couponId: verifiedCoupon ? verifiedCoupon.id : null,
          technicianName: 'Rajesh Kumar',
          technicianPhone: '+91 98765 43210',
          technicianAvatar:
            'https://images.unsplash.com/photo-1540569014015-19a7be504e3a?auto=format&fit=crop&w=300&q=80',
          items: {
            create: cart.items.map((item) => {
              const optionsPrice = item.options.reduce(
                (sum, opt) => sum + (opt.additionalPrice || 0),
                0,
              );
              const effectiveUnitPrice = item.service.price + optionsPrice;

              return {
                serviceId: item.serviceId,
                title: item.service.title,
                description: item.service.description,
                image: item.service.image,
                duration: item.service.duration,
                unitPrice: item.service.price,
                price: effectiveUnitPrice,
                quantity: item.quantity,
                optionsSnapshot: item.options.length > 0 ? (item.options as any) : null,
              };
            }),
          },
        },
        include: {
          items: true,
          address: true,
        },
      });

      // Update Cart status to CHECKED_OUT (Archive, never delete)
      await tx.cart.update({
        where: { id: cart.id },
        data: {
          status: CartStatus.CHECKED_OUT,
          lastActivityAt: new Date(),
        },
      });

      // Record idempotency key mapping if provided
      if (dto.idempotencyKey) {
        await tx.idempotencyRecord.create({
          data: {
            key: dto.idempotencyKey,
            userId,
            bookingId: createdBooking.id,
          },
        });
      }

      return createdBooking;
    });

    return {
      message: 'Checkout completed successfully',
      booking,
    };
  }
}
