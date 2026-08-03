import { Injectable, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { ValidateCouponDto } from './dto/validate-coupon.dto';

@Injectable()
export class CouponsService {
  constructor(private prisma: PrismaService) {}

  async getActiveCoupons() {
    return this.prisma.coupon.findMany({
      where: {
        isActive: true,
        OR: [{ expiresAt: null }, { expiresAt: { gte: new Date() } }],
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async validateCoupon(dto: ValidateCouponDto) {
    const coupon = await this.prisma.coupon.findFirst({
      where: {
        code: dto.code.toUpperCase(),
        isActive: true,
      },
    });

    if (!coupon) {
      throw new BadRequestException('Invalid or expired coupon code');
    }

    if (coupon.expiresAt && coupon.expiresAt < new Date()) {
      throw new BadRequestException('Coupon code has expired');
    }

    if (dto.subtotal < coupon.minAmount) {
      throw new BadRequestException(
        `Coupon requires a minimum order amount of ₹${coupon.minAmount}`,
      );
    }

    let discount = 0;
    if (coupon.discountPercent) {
      discount = (dto.subtotal * coupon.discountPercent) / 100;
      if (coupon.maxDiscount && discount > coupon.maxDiscount) {
        discount = coupon.maxDiscount;
      }
    } else if (coupon.flatDiscount) {
      discount = coupon.flatDiscount;
    }

    // Ensure discount does not exceed subtotal
    discount = Math.min(discount, dto.subtotal);

    return {
      valid: true,
      code: coupon.code,
      discount: Math.round(discount),
      description: coupon.description,
      couponId: coupon.id,
    };
  }
}
