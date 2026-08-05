import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { PricingService } from './pricing.service';

describe('PricingService', () => {
  let service: PricingService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PricingService,
        {
          provide: ConfigService,
          useValue: {
            get: (key: string, defaultValue: any) => {
              if (key === 'FINANCIAL_GST_RATE') return 0.05;
              if (key === 'FINANCIAL_PLATFORM_FEE') return 29;
              return defaultValue;
            },
          },
        },
      ],
    }).compile();

    service = module.get<PricingService>(PricingService);
  });

  it('should calculate subtotal, 5% GST, ₹29 platform fee and total correctly without promotion', () => {
    const items = [
      { serviceId: 's1', unitPrice: 500, quantity: 2, optionsAdditionalPrice: 0 }, // 1000
    ];

    const result = service.calculateCartSummary(items, null);

    expect(result.subtotal).toBe(1000);
    expect(result.discount).toBe(0);
    expect(result.taxableAmount).toBe(1000);
    expect(result.tax).toBe(50); // 5% of 1000
    expect(result.platformFee).toBe(29);
    expect(result.total).toBe(1079); // 1000 + 50 + 29
  });

  it('should apply percentage discount with max discount cap', () => {
    const items = [
      { serviceId: 's1', unitPrice: 2000, quantity: 1, optionsAdditionalPrice: 0 },
    ];
    const promotion = {
      discountPercent: 20, // 20% of 2000 = 400
      maxDiscount: 250, // Capped at 250
      minAmount: 500,
    };

    const result = service.calculateCartSummary(items, promotion);

    expect(result.subtotal).toBe(2000);
    expect(result.discount).toBe(250);
    expect(result.taxableAmount).toBe(1750);
    expect(result.tax).toBe(88); // 5% of 1750 = 87.5 -> 88
    expect(result.platformFee).toBe(29);
    expect(result.total).toBe(1867); // 1750 + 88 + 29
  });
});
