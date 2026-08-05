import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export interface PricingItemInput {
  serviceId: string;
  unitPrice: number;
  quantity: number;
  optionsAdditionalPrice?: number;
}

export interface PricingPromotionInput {
  discountPercent?: number | null;
  flatDiscount?: number | null;
  maxDiscount?: number | null;
  minAmount?: number;
}

export interface PricingBreakdown {
  subtotal: number;
  discount: number;
  taxableAmount: number;
  tax: number;
  platformFee: number;
  total: number;
}

@Injectable()
export class PricingService {
  constructor(private configService: ConfigService) {}

  private get gstRate(): number {
    return this.configService.get<number>('FINANCIAL_GST_RATE', 0.05);
  }

  private get defaultPlatformFee(): number {
    return this.configService.get<number>('FINANCIAL_PLATFORM_FEE', 29);
  }

  calculateCartSummary(
    items: PricingItemInput[],
    promotion?: PricingPromotionInput | null,
  ): PricingBreakdown {
    // 1. Calculate subtotal strictly from DB unit prices & options
    const subtotal = items.reduce((sum, item) => {
      const itemPrice = item.unitPrice + (item.optionsAdditionalPrice || 0);
      return sum + itemPrice * item.quantity;
    }, 0);

    // 2. Calculate promotion discount
    let discount = 0;
    if (promotion && subtotal >= (promotion.minAmount || 0)) {
      if (promotion.discountPercent) {
        discount = (subtotal * promotion.discountPercent) / 100;
        if (promotion.maxDiscount && discount > promotion.maxDiscount) {
          discount = promotion.maxDiscount;
        }
      } else if (promotion.flatDiscount) {
        discount = promotion.flatDiscount;
      }
    }
    discount = Math.min(discount, subtotal);

    // 3. Taxable amount
    const taxableAmount = Math.max(0, subtotal - discount);

    // 4. Config-driven GST tax
    const tax = Math.round(taxableAmount * this.gstRate);

    // 5. Config-driven Platform fee
    const platformFee = items.length > 0 ? this.defaultPlatformFee : 0;

    // 6. Grand total
    const total = taxableAmount + tax + platformFee;

    return {
      subtotal,
      discount: Math.round(discount),
      taxableAmount,
      tax,
      platformFee,
      total,
    };
  }
}
