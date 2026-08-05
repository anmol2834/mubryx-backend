import { Injectable, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';

@Injectable()
export class PromotionsService {
  constructor(private prisma: PrismaService) {}

  async validateCouponCode(code: string, subtotal: number) {
    const coupon = await this.prisma.coupon.findFirst({
      where: {
        code: code.toUpperCase(),
        isActive: true,
      },
    });

    if (!coupon) {
      throw new BadRequestException('Invalid or inactive coupon code');
    }

    if (coupon.expiresAt && coupon.expiresAt < new Date()) {
      throw new BadRequestException('Coupon code has expired');
    }

    if (subtotal < coupon.minAmount) {
      throw new BadRequestException(
        `Coupon requires a minimum order amount of ₹${coupon.minAmount}`,
      );
    }

    return coupon;
  }
}
