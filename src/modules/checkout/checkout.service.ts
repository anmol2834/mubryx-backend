import {
  Injectable,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CartService } from '../cart/cart.service';
import { PricingService } from '../pricing/pricing.service';
import { PromotionsService } from '../promotions/promotions.service';
import { CheckoutStatus } from '@prisma/client';

@Injectable()
export class CheckoutService {
  constructor(
    private prisma: PrismaService,
    private cartService: CartService,
    private pricingService: PricingService,
    private promotionsService: PromotionsService,
  ) {}

  /**
   * Pipeline Step 6 & 7: Price Recalculation & Snapshot
   */
  private async recalculateAndSnapshot(cart: any) {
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
      // Pipeline Step 5: Coupon Revalidation
      verifiedCoupon = await this.promotionsService.validateCouponCode(
        couponPromotion.coupon.code,
        rawSubtotal,
      );
    }

    const financials = this.pricingService.calculateCartSummary(
      pricingItems,
      verifiedCoupon,
    );

    return financials;
  }

  async initializeSession(userId: string) {
    // Pipeline Step 1: Cart Validation
    const cart = await this.cartService.getOrCreateActiveCart(userId);

    if (!cart.items || cart.items.length === 0) {
      throw new BadRequestException('Cart is empty. Add services before checking out.');
    }

    // Pipeline Step 2: Catalog Integrity (Are services still active?)
    const inactiveItems = cart.items.filter(item => !item.service.isActive);
    if (inactiveItems.length > 0) {
      throw new BadRequestException('Some services in your cart are no longer available. Please remove them to proceed.');
    }

    // Check if an IN_PROGRESS session already exists
    let session = await this.prisma.checkoutSession.findFirst({
      where: { cartId: cart.id, status: CheckoutStatus.IN_PROGRESS },
    });

    // If session is expired by time (e.g., > 30 minutes old), mark it expired
    if (session && session.expiresAt < new Date()) {
      await this.prisma.checkoutSession.update({
        where: { id: session.id },
        data: { status: CheckoutStatus.EXPIRED }
      });
      session = null; // Force creation of a new one
    }

    // Recalculate Prices securely
    const financials = await this.recalculateAndSnapshot(cart);

    if (session) {
      // Update existing session with fresh prices
      session = await this.prisma.checkoutSession.update({
        where: { id: session.id },
        data: {
          subtotal: financials.subtotal,
          discount: financials.discount,
          tax: financials.tax,
          platformFee: financials.platformFee,
          total: financials.total,
          expiresAt: new Date(Date.now() + 30 * 60 * 1000), // Refresh TTL to 30 mins
        }
      });
      return session;
    }

    // Create new session
    session = await this.prisma.checkoutSession.create({
      data: {
        userId,
        cartId: cart.id,
        subtotal: financials.subtotal,
        discount: financials.discount,
        tax: financials.tax,
        platformFee: financials.platformFee,
        total: financials.total,
        expiresAt: new Date(Date.now() + 30 * 60 * 1000), // 30 minutes TTL
      }
    });

    return session;
  }

  async getSession(userId: string, sessionId: string) {
    const session = await this.prisma.checkoutSession.findUnique({
      where: { id: sessionId },
      include: { cart: { include: { items: { include: { service: true, options: true } }, promotions: { include: { coupon: true } } } } }
    });

    if (!session || session.userId !== userId) {
      throw new NotFoundException('Checkout session not found');
    }

    if (session.status !== CheckoutStatus.IN_PROGRESS || session.expiresAt < new Date()) {
      throw new BadRequestException('This checkout session has expired. Please restart checkout.');
    }

    // Auto-refresh prices just in case
    const financials = await this.recalculateAndSnapshot(session.cart);
    
    return this.prisma.checkoutSession.update({
      where: { id: session.id },
      data: {
        subtotal: financials.subtotal,
        discount: financials.discount,
        tax: financials.tax,
        platformFee: financials.platformFee,
        total: financials.total,
      }
    });
  }

  async attachAddress(userId: string, sessionId: string, addressId: string) {
    const session = await this.getSession(userId, sessionId); // Ensures it's valid and active

    // Pipeline Step 4: Address Check
    const address = await this.prisma.address.findUnique({
      where: { id: addressId }
    });

    if (!address || address.userId !== userId) {
      throw new BadRequestException('Invalid address selected.');
    }

    return this.prisma.checkoutSession.update({
      where: { id: session.id },
      data: { addressId }
    });
  }

  async attachSchedule(userId: string, sessionId: string, scheduledDate: string, scheduledTime: string) {
    const session = await this.getSession(userId, sessionId);

    // Pipeline Step 5: Slot Check (Basic check for now, could integrate AvailabilityService later)
    const selectedDate = new Date(scheduledDate);
    if (isNaN(selectedDate.getTime()) || selectedDate < new Date(new Date().setHours(0,0,0,0))) {
      throw new BadRequestException('Scheduled date must be today or in the future.');
    }

    return this.prisma.checkoutSession.update({
      where: { id: session.id },
      data: { scheduledDate, scheduledTime }
    });
  }

  async validateSession(userId: string, sessionId: string) {
    const session = await this.getSession(userId, sessionId);

    if (!session.addressId) {
      throw new BadRequestException('Please select an address before proceeding.');
    }

    if (!session.scheduledDate || !session.scheduledTime) {
      throw new BadRequestException('Please select a time slot before proceeding.');
    }

    return {
      valid: true,
      totalToPay: session.total,
      sessionId: session.id,
      cartId: session.cartId
    };
  }

  async directCheckout(userId: string, payload: any) {
    const cart = await this.cartService.getOrCreateActiveCart(userId);

    if (!cart.items || cart.items.length === 0) {
      throw new BadRequestException('Cart is empty. Add services before checking out.');
    }

    const inactiveItems = cart.items.filter(item => !item.service.isActive);
    if (inactiveItems.length > 0) {
      throw new BadRequestException('Some services in your cart are no longer available. Please remove them to proceed.');
    }

    const financials = await this.recalculateAndSnapshot(cart);

    const bookingNumber = `MBX-${Math.floor(100000 + Math.random() * 900000)}`;

    const couponPromotion = cart.promotions.find(
      (p) => p.promotionType === 'COUPON' && p.couponId,
    );

    const booking = await this.prisma.booking.create({
      data: {
        bookingNumber,
        userId,
        addressId: payload.addressId || null,
        scheduleMode: payload.scheduleMode || 'NOW',
        scheduledDate: payload.scheduledDate || null,
        scheduledTime: payload.scheduledTime || null,
        paymentMethod: payload.paymentMethod || 'CASH',
        paymentStatus: 'PENDING',
        subtotal: financials.subtotal,
        discount: financials.discount,
        tax: financials.tax,
        total: financials.total,
        notes: payload.notes || null,
        couponId: couponPromotion?.couponId || null,
        status: 'ASSIGNED',
        technicianName: 'Rajesh Kumar',
        technicianPhone: '+91 98765 43210',
        technicianAvatar: 'https://images.unsplash.com/photo-1540569014015-19a7be504e3a?auto=format&fit=crop&w=300&q=80',
        items: {
          create: cart.items.map((item) => {
            const optionsPrice = item.options.reduce(
              (sum, opt) => sum + (opt.additionalPrice || 0),
              0,
            );
            return {
              serviceId: item.serviceId,
              title: item.service.title,
              unitPrice: item.service.price,
              price: item.service.price + optionsPrice,
              quantity: item.quantity || 1,
            };
          }),
        },
      },
      include: {
        items: true,
        address: true,
      },
    });

    await this.prisma.cart.update({
      where: { id: cart.id },
      data: { status: 'CHECKED_OUT' }
    });

    return { message: 'Booking confirmed', booking };
  }
}
