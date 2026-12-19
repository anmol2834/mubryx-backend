import {
  Injectable,
  NotFoundException,
  BadRequestException,
  UnauthorizedException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import {
  effectiveUnitPrice,
  isServiceDirectlyAvailable,
  roundCurrency,
} from '../catalog/catalog-availability.util';
import { AddCartItemDto } from './dto/add-cart-item.dto';
import { UpdateCartItemDto } from './dto/update-cart-item.dto';
import { MergeCartDto } from './dto/merge-cart.dto';

const CART_SERVICE_INCLUDE = {
  include: {
    Category: {
      select: {
        id: true,
        name: true,
        slug: true,
        isActive: true,
        parent: { select: { id: true, isActive: true } },
      },
    },
    subCategory: {
      select: {
        id: true,
        name: true,
        slug: true,
        isActive: true,
        parent: { select: { id: true, isActive: true } },
      },
    },
    parent: {
      select: {
        id: true,
        title: true,
        isActive: true,
      },
    },
  },
} as const;

export interface CartReconciliationChange {
  serviceId: string;
  title: string;
  type: 'PRICE_CHANGED' | 'UNAVAILABLE';
  previousUnitPrice: number;
  currentUnitPrice: number | null;
}

@Injectable()
export class CartService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  private getCartCacheKey(customerId: string): string {
    return `cart:user:${customerId}`;
  }

  private async setCachedCart(customerId: string, formattedCart: any): Promise<void> {
    try {
      await this.redis.set(this.getCartCacheKey(customerId), JSON.stringify(formattedCart), 300);
    } catch {
      // Ignore Redis write errors
    }
  }

  public async invalidateCachedCart(customerId: string): Promise<void> {
    try {
      await this.redis.del(this.getCartCacheKey(customerId));
    } catch {
      // Ignore Redis del errors
    }
  }

  /**
   * Formats a Cart database record into a canonical response structure,
   * including reconciliation change flags when catalogue pricing or availability drifted.
   */
  private formatCartResponse(
    cart: any,
    changes: CartReconciliationChange[] = [],
  ) {
    const items = (cart.items || []).map((item: any) => {
      const liveAvailable = isServiceDirectlyAvailable(item.service);
      const uPrice = roundCurrency(
        item.unitPrice !== null && item.unitPrice !== undefined
          ? item.unitPrice
          : item.service
            ? effectiveUnitPrice(item.service.price, item.service.discountPrice)
            : 0,
      );
      const lTotal = roundCurrency(
        item.lineTotal !== null && item.lineTotal !== undefined
          ? item.lineTotal
          : uPrice * item.quantity,
      );
      return {
        id: item.id,
        cartId: item.cartId,
        serviceId: item.serviceId,
        quantity: item.quantity,
        unitPrice: uPrice,
        lineTotal: lTotal,
        specialNotes: item.specialNotes ?? null,
        isAvailable: liveAvailable,
        pricing: {
          listPrice: item.service?.price ?? uPrice,
          unitPrice: uPrice,
          lineTotal: lTotal,
        },
        service: item.service
          ? {
              id: item.service.id,
              categoryId: item.service.categoryId,
              title: item.service.title,
              description: item.service.description,
              price: item.service.price,
              discountPrice: item.service.discountPrice ?? null,
              image: item.service.image ?? null,
              duration: item.service.duration ?? '45 mins',
              isActive: Boolean(item.service.isActive),
            }
          : {
              id: item.serviceId,
              title: 'Service',
              description: '',
              price: uPrice,
              isActive: false,
            },
      };
    });

    const itemCount = items.reduce((sum: number, i: any) => sum + i.quantity, 0);
    const subtotal = roundCurrency(
      items.reduce((sum: number, item: any) => sum + item.lineTotal, 0),
    );
    const tax = roundCurrency(Math.round(subtotal * 0.18));
    const total = roundCurrency(subtotal + tax);

    const priceChanged = changes.some((c) => c.type === 'PRICE_CHANGED');
    const availabilityChanged = changes.some((c) => c.type === 'UNAVAILABLE');

    return {
      id: cart.id,
      cartId: cart.id,
      customerId: cart.customerId,
      status: cart.status,
      currency: cart.currency,
      version: cart.version,
      lastActivityAt: cart.lastActivityAt,
      items,
      itemCount,
      priceChanged,
      availabilityChanged,
      changes,
      summary: {
        subtotal,
        discount: 0,
        taxableAmount: subtotal,
        tax,
        platformFee: 0,
        total,
      },
    };
  }

  /**
   * Reconciles persisted CartItem unitPrice/lineTotal against authoritative live Service rows
   * and detects any items that became unavailable due to service/category/subcategory/parent pause.
   */
  private async reconcileCartWithLiveCatalog(cart: any): Promise<{
    cart: any;
    changes: CartReconciliationChange[];
  }> {
    if (!cart?.items || cart.items.length === 0) {
      return { cart, changes: [] };
    }

    const changes: CartReconciliationChange[] = [];
    const updates: Array<{ id: string; unitPrice: number; lineTotal: number }> = [];

    for (const item of cart.items) {
      const svc = item.service;
      if (!isServiceDirectlyAvailable(svc)) {
        changes.push({
          serviceId: item.serviceId,
          title: svc?.title ?? 'Service',
          type: 'UNAVAILABLE',
          previousUnitPrice: roundCurrency(item.unitPrice ?? 0),
          currentUnitPrice: null,
        });
        continue;
      }

      const liveUnitPrice = effectiveUnitPrice(svc.price, svc.discountPrice);
      const expectedLineTotal = roundCurrency(liveUnitPrice * item.quantity);
      const storedUnitPrice = roundCurrency(item.unitPrice ?? 0);
      const storedLineTotal = roundCurrency(item.lineTotal ?? 0);

      if (
        Math.abs(storedUnitPrice - liveUnitPrice) > 0.005 ||
        Math.abs(storedLineTotal - expectedLineTotal) > 0.005
      ) {
        changes.push({
          serviceId: item.serviceId,
          title: svc.title,
          type: 'PRICE_CHANGED',
          previousUnitPrice: storedUnitPrice,
          currentUnitPrice: liveUnitPrice,
        });
        updates.push({
          id: item.id,
          unitPrice: liveUnitPrice,
          lineTotal: expectedLineTotal,
        });
        item.unitPrice = liveUnitPrice;
        item.lineTotal = expectedLineTotal;
      }
    }

    if (updates.length > 0) {
      await this.prisma.$transaction(async (tx) => {
        for (const u of updates) {
          await tx.cartItem.update({
            where: { id: u.id },
            data: { unitPrice: u.unitPrice, lineTotal: u.lineTotal },
          });
        }
        await tx.cart.update({
          where: { id: cart.id },
          data: { version: { increment: 1 }, lastActivityAt: new Date() },
        });
      });
      cart.version = (cart.version ?? 1) + 1;
    }

    return { cart, changes };
  }

  /**
   * Internal helper to find or create the single ACTIVE cart for a customer.
   */
  async getOrCreateActiveCart(customerId: string) {
    if (!customerId) {
      throw new BadRequestException('Customer ID is required to access cart');
    }

    let cart = await this.prisma.cart.findFirst({
      where: { customerId, status: 'ACTIVE' },
      include: {
        items: {
          include: { service: CART_SERVICE_INCLUDE },
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!cart) {
      try {
        cart = await this.prisma.cart.create({
          data: {
            customerId,
            status: 'ACTIVE',
            currency: 'INR',
            version: 1,
          },
          include: {
            items: {
              include: { service: CART_SERVICE_INCLUDE },
              orderBy: { createdAt: 'asc' },
            },
          },
        });
      } catch (err: any) {
        if (err?.code === 'P2003') {
          throw new UnauthorizedException(
            'User account no longer exists or session is invalid',
          );
        }
        throw err;
      }
    }

    const reconciled = await this.reconcileCartWithLiveCatalog(cart);
    const formatted = this.formatCartResponse(reconciled.cart, reconciled.changes);
    this.setCachedCart(customerId, formatted).catch(() => {});
    return formatted;
  }

  /**
   * Get current active cart for customer.
   * Always reconciles against live catalog if Redis entry was invalidated.
   */
  async getCart(customerId: string) {
    if (!customerId) {
      throw new BadRequestException('Customer ID is required to access cart');
    }
    const cacheKey = this.getCartCacheKey(customerId);
    try {
      const cached = await this.redis.get(cacheKey);
      if (cached) {
        const parsed = JSON.parse(cached);
        if (parsed && parsed.status === 'ACTIVE' && parsed.customerId === customerId) {
          return parsed;
        }
        await this.redis.del(cacheKey);
      }
    } catch {}

    return this.getOrCreateActiveCart(customerId);
  }

  /**
   * Add item to active cart (Server authoritative pricing from PostgreSQL Service table).
   * Fixes lineTotal consistency bug: recomputes `lineTotal = currentEffectiveUnitPrice * newQty`.
   * Enforces Single-Category Cart Isolation and unified effective availability.
   */
  async addCartItem(customerId: string, dto: AddCartItemDto) {
    const qtyToAdd = dto.quantity ?? 1;

    return this.prisma.$transaction(async (tx) => {
      const service = await tx.service.findUnique({
        where: { id: dto.serviceId },
        select: {
          id: true,
          categoryId: true,
          title: true,
          price: true,
          discountPrice: true,
          isActive: true,
          Category: {
            select: {
              id: true,
              isActive: true,
              parent: { select: { id: true, isActive: true } },
            },
          },
          subCategory: {
            select: {
              id: true,
              isActive: true,
              parent: { select: { id: true, isActive: true } },
            },
          },
          parent: {
            select: { id: true, isActive: true },
          },
        },
      });

      if (!service || !isServiceDirectlyAvailable(service)) {
        throw new NotFoundException('Service not available or does not exist');
      }

      const unitPrice = effectiveUnitPrice(service.price, service.discountPrice);

      let cart = await tx.cart.findFirst({
        where: { customerId, status: 'ACTIVE' },
        select: { id: true },
      });

      if (!cart) {
        cart = await tx.cart.create({
          data: {
            customerId,
            status: 'ACTIVE',
            currency: 'INR',
            version: 1,
          },
          select: { id: true },
        });
      }

      // Strict Single-Category Cart Isolation
      await tx.cartItem.deleteMany({
        where: {
          cartId: cart.id,
          service: {
            categoryId: { not: service.categoryId },
          },
        },
      });

      const existingItem = await tx.cartItem.findUnique({
        where: {
          cartId_serviceId: {
            cartId: cart.id,
            serviceId: service.id,
          },
        },
        select: { id: true, quantity: true, specialNotes: true },
      });

      const newQty = (existingItem?.quantity ?? 0) + qtyToAdd;
      const newLineTotal = roundCurrency(unitPrice * newQty);

      if (existingItem) {
        await tx.cartItem.update({
          where: { id: existingItem.id },
          data: {
            quantity: newQty,
            unitPrice,
            lineTotal: newLineTotal,
            specialNotes: dto.specialNotes ?? existingItem.specialNotes ?? undefined,
          },
        });
      } else {
        await tx.cartItem.create({
          data: {
            cartId: cart.id,
            serviceId: service.id,
            quantity: newQty,
            unitPrice,
            lineTotal: newLineTotal,
            specialNotes: dto.specialNotes,
          },
        });
      }

      await tx.cart.update({
        where: { id: cart.id },
        data: {
          version: { increment: 1 },
          lastActivityAt: new Date(),
        },
      });

      const updatedCart = await tx.cart.findUnique({
        where: { id: cart.id },
        include: {
          items: {
            include: { service: CART_SERVICE_INCLUDE },
            orderBy: { createdAt: 'asc' },
          },
        },
      });

      const formatted = this.formatCartResponse(updatedCart);
      this.setCachedCart(customerId, formatted).catch(() => {});
      return formatted;
    });
  }

  /**
   * Update item quantity in active cart.
   * Re-validates effective availability and recomputes exact lineTotal inside transaction.
   */
  async updateCartItem(
    customerId: string,
    cartItemIdOrServiceId: string,
    dto: UpdateCartItemDto,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const cart = await tx.cart.findFirst({
        where: { customerId, status: 'ACTIVE' },
        select: { id: true, version: true },
      });

      if (!cart) {
        throw new NotFoundException('Active cart not found');
      }

      const item = await tx.cartItem.findFirst({
        where: {
          cartId: cart.id,
          OR: [{ id: cartItemIdOrServiceId }, { serviceId: cartItemIdOrServiceId }],
        },
        include: { service: CART_SERVICE_INCLUDE },
      });

      if (!item) {
        throw new NotFoundException('Cart item not found in active cart');
      }

      if (!isServiceDirectlyAvailable(item.service)) {
        throw new BadRequestException({
          message: `"${item.service?.title || 'This service'}" is no longer available. Please remove it from your cart.`,
          errorCode: 'SERVICE_UNAVAILABLE',
        });
      }

      const unitPrice = effectiveUnitPrice(item.service.price, item.service.discountPrice);
      const newQty = dto.quantity;
      const lineTotal = roundCurrency(unitPrice * newQty);

      await tx.cartItem.update({
        where: { id: item.id },
        data: {
          quantity: newQty,
          unitPrice,
          lineTotal,
        },
      });

      await tx.cart.update({
        where: { id: cart.id },
        data: {
          version: { increment: 1 },
          lastActivityAt: new Date(),
        },
      });

      const updatedCart = await tx.cart.findUnique({
        where: { id: cart.id },
        include: {
          items: {
            include: { service: CART_SERVICE_INCLUDE },
            orderBy: { createdAt: 'asc' },
          },
        },
      });

      const formatted = this.formatCartResponse(updatedCart);
      this.setCachedCart(customerId, formatted).catch(() => {});
      return formatted;
    });
  }

  /**
   * Remove item from active cart.
   */
  async removeCartItem(customerId: string, cartItemIdOrServiceId: string) {
    const cart = await this.prisma.cart.findFirst({
      where: { customerId, status: 'ACTIVE' },
      select: { id: true },
    });

    if (!cart) {
      throw new NotFoundException('Active cart not found');
    }

    const item = await this.prisma.cartItem.findFirst({
      where: {
        cartId: cart.id,
        OR: [{ id: cartItemIdOrServiceId }, { serviceId: cartItemIdOrServiceId }],
      },
      select: { id: true },
    });

    if (!item) {
      throw new NotFoundException('Cart item not found in active cart');
    }

    return this.prisma.$transaction(async (tx) => {
      await tx.cartItem.deleteMany({
        where: { id: item.id },
      });

      await tx.cart.update({
        where: { id: cart.id },
        data: {
          version: { increment: 1 },
          lastActivityAt: new Date(),
        },
      });

      const updatedCart = await tx.cart.findUnique({
        where: { id: cart.id },
        include: {
          items: {
            include: { service: CART_SERVICE_INCLUDE },
            orderBy: { createdAt: 'asc' },
          },
        },
      });

      const formatted = this.formatCartResponse(updatedCart);
      this.setCachedCart(customerId, formatted).catch(() => {});
      return formatted;
    });
  }

  /**
   * Clear all items from active cart.
   */
  async clearCart(customerId: string) {
    const cart = await this.prisma.cart.findFirst({
      where: { customerId, status: 'ACTIVE' },
      select: { id: true },
    });

    if (!cart) {
      return this.getOrCreateActiveCart(customerId);
    }

    return this.prisma.$transaction(async (tx) => {
      await tx.cartItem.deleteMany({
        where: { cartId: cart.id },
      });

      await tx.cart.update({
        where: { id: cart.id },
        data: {
          version: { increment: 1 },
          lastActivityAt: new Date(),
        },
      });

      const updatedCart = await tx.cart.findUnique({
        where: { id: cart.id },
        include: {
          items: {
            include: { service: CART_SERVICE_INCLUDE },
            orderBy: { createdAt: 'asc' },
          },
        },
      });

      const formatted = this.formatCartResponse(updatedCart);
      this.setCachedCart(customerId, formatted).catch(() => {});
      return formatted;
    });
  }

  /**
   * Merge guest cart items into customer's active cart upon login.
   */
  async mergeGuestCart(customerId: string, dto: MergeCartDto) {
    if (!dto.items || dto.items.length === 0) {
      return this.getCart(customerId);
    }

    for (const item of dto.items) {
      try {
        await this.addCartItem(customerId, {
          serviceId: item.serviceId,
          quantity: item.quantity,
          specialNotes: item.specialNotes,
        });
      } catch {
        // Ignore unavailable/deleted items during merge gracefully
      }
    }

    return this.getCart(customerId);
  }
}
