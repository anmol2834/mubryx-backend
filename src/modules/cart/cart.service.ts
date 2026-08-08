import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { PricingService } from '../pricing/pricing.service';
import { AddCartItemDto } from './dto/add-cart-item.dto';
import { UpdateCartItemDto } from './dto/update-cart-item.dto';
import { CartStatus } from '@prisma/client';

@Injectable()
export class CartService {
  constructor(
    private prisma: PrismaService,
    private pricingService: PricingService,
  ) {}

  async getOrCreateActiveCart(userId: string) {
    let cart = await this.prisma.cart.findFirst({
      where: { userId, status: CartStatus.ACTIVE },
      include: {
        items: {
          include: {
            service: true,
            options: true,
          },
        },
        promotions: {
          include: {
            coupon: true,
          },
        },
      },
    });

    if (!cart) {
      cart = await this.prisma.cart.create({
        data: {
          userId,
          status: CartStatus.ACTIVE,
          version: 1,
          lastActivityAt: new Date(),
        },
        include: {
          items: {
            include: {
              service: true,
              options: true,
            },
          },
          promotions: {
            include: {
              coupon: true,
            },
          },
        },
      });
    }

    return cart;
  }

  async getCartSummary(userId: string) {
    const cart = await this.getOrCreateActiveCart(userId);

    // Map items for PricingService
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

    // Check attached active coupon promotion
    const activeCouponPromotion = cart.promotions.find(
      (p) => p.promotionType === 'COUPON' && p.coupon && p.coupon.isActive,
    );

    const breakdown = this.pricingService.calculateCartSummary(
      pricingItems,
      activeCouponPromotion?.coupon || null,
    );

    return {
      cartId: cart.id,
      status: cart.status,
      version: cart.version,
      lastActivityAt: cart.lastActivityAt,
      items: cart.items.map((item) => {
        const optionsPrice = item.options.reduce(
          (sum, opt) => sum + (opt.additionalPrice || 0),
          0,
        );
        const unitPrice = item.service.price + optionsPrice;
        return {
          id: item.id,
          quantity: item.quantity,
          specialNotes: item.specialNotes,
          options: item.options,
          service: {
            id: item.service.id,
            title: item.service.title,
            description: item.service.description,
            image: item.service.image,
            duration: item.service.duration,
          },
          pricing: {
            listPrice: item.service.price,
            unitPrice,
            lineTotal: unitPrice * item.quantity,
          },
        };
      }),
      appliedCoupon: activeCouponPromotion?.coupon
        ? {
            code: activeCouponPromotion.coupon.code,
            description: activeCouponPromotion.coupon.description,
            discount: breakdown.discount,
          }
        : null,
      summary: breakdown,
    };
  }

  private hashOptions(options?: { optionKey: string; optionValue: string }[]): string {
    if (!options || options.length === 0) return '';
    const canonical = [...options]
      .map(o => ({
        optionKey: o.optionKey,
        optionValue: o.optionValue,
      }))
      .sort((a, b) => a.optionKey.localeCompare(b.optionKey));

    return createHash('sha256')
      .update(JSON.stringify(canonical))
      .digest('hex');
  }

  async addItem(userId: string, dto: AddCartItemDto) {
    console.log("Incoming DTO", dto);
    console.log("serviceId =", dto.serviceId);

    const cart = await this.getOrCreateActiveCart(userId);

    // Verify optimistic concurrency version if specified
    if (dto.expectedVersion && dto.expectedVersion !== cart.version) {
      throw new ConflictException(
        `Cart state modified by another session. Expected v${dto.expectedVersion}, but current is v${cart.version}`,
      );
    }

    // Verify service exists
    const service = await this.prisma.service.findUnique({
      where: { id: dto.serviceId },
    });

    console.log("Found service:", service);

    if (!service) {
      throw new NotFoundException('Service not found');
    }

    if (!service.isActive) {
      throw new BadRequestException('Service inactive');
    }

    const optionHash = this.hashOptions(dto.options);

    // Add item to cart
    await this.prisma.$transaction(async (tx) => {
      await tx.cartItem.upsert({
        where: {
          cartId_serviceId_optionHash: {
            cartId: cart.id,
            serviceId: dto.serviceId,
            optionHash,
          }
        },
        update: {
          quantity: {
            increment: dto.quantity || 1,
          },
        },
        create: {
          cartId: cart.id,
          serviceId: dto.serviceId,
          quantity: dto.quantity || 1,
          specialNotes: dto.specialNotes || null,
          optionHash,
          options: dto.options
            ? {
                create: dto.options.map((opt) => ({
                  optionKey: opt.optionKey,
                  optionValue: opt.optionValue,
                  additionalPrice: 0,
                })),
              }
            : undefined,
        },
      });

      // Increment version & lastActivityAt
      await tx.cart.update({
        where: { id: cart.id },
        data: {
          version: { increment: 1 },
          lastActivityAt: new Date(),
        },
      });
    });

    return this.getCartSummary(userId);
  }

  async updateItem(userId: string, itemId: string, dto: UpdateCartItemDto) {
    const cart = await this.getOrCreateActiveCart(userId);

    if (dto.expectedVersion && dto.expectedVersion !== cart.version) {
      throw new ConflictException(
        `Cart state modified by another session. Expected v${dto.expectedVersion}, current v${cart.version}`,
      );
    }

    const item = await this.prisma.cartItem.findFirst({
      where: { id: itemId, cartId: cart.id },
    });

    if (!item) {
      throw new NotFoundException('Cart item not found');
    }

    if (dto.quantity <= 0) {
      return this.removeItem(userId, itemId, dto.expectedVersion);
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.cartItem.update({
        where: { id: itemId },
        data: { quantity: dto.quantity },
      });

      const updated = await tx.cart.updateMany({
        where: {
          id: cart.id,
          ...(dto.expectedVersion ? { version: dto.expectedVersion } : {}),
        },
        data: {
          version: { increment: 1 },
          lastActivityAt: new Date(),
        },
      });

      if (dto.expectedVersion && updated.count === 0) {
        throw new ConflictException(
          `Concurrent modification error: Cart version mismatch during update.`,
        );
      }
    });

    return this.getCartSummary(userId);
  }

  async removeItem(userId: string, itemId: string, expectedVersion?: number) {
    const cart = await this.getOrCreateActiveCart(userId);

    if (expectedVersion && expectedVersion !== cart.version) {
      throw new ConflictException(
        `Cart state modified by another session. Expected v${expectedVersion}, current v${cart.version}`,
      );
    }

    const item = await this.prisma.cartItem.findFirst({
      where: { id: itemId, cartId: cart.id },
    });

    if (!item) {
      throw new NotFoundException('Cart item not found');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.cartItem.delete({ where: { id: itemId } });
      await tx.cart.update({
        where: { id: cart.id },
        data: {
          version: { increment: 1 },
          lastActivityAt: new Date(),
        },
      });
    });

    return this.getCartSummary(userId);
  }

  async applyCoupon(userId: string, code: string) {
    const cart = await this.getOrCreateActiveCart(userId);

    const coupon = await this.prisma.coupon.findFirst({
      where: { code: code.toUpperCase(), isActive: true },
    });

    if (!coupon) {
      throw new BadRequestException('Invalid or expired coupon code');
    }

    // Delete old promotions on cart and attach new
    await this.prisma.$transaction(async (tx) => {
      await tx.cartPromotion.deleteMany({ where: { cartId: cart.id } });
      await tx.cartPromotion.create({
        data: {
          cartId: cart.id,
          promotionType: 'COUPON',
          couponId: coupon.id,
        },
      });
      await tx.cart.update({
        where: { id: cart.id },
        data: {
          version: { increment: 1 },
          lastActivityAt: new Date(),
        },
      });
    });

    return this.getCartSummary(userId);
  }

  async removeCoupon(userId: string) {
    const cart = await this.getOrCreateActiveCart(userId);

    await this.prisma.$transaction(async (tx) => {
      await tx.cartPromotion.deleteMany({ where: { cartId: cart.id } });
      await tx.cart.update({
        where: { id: cart.id },
        data: {
          version: { increment: 1 },
          lastActivityAt: new Date(),
        },
      });
    });

    return this.getCartSummary(userId);
  }
}
