import { Test, TestingModule } from '@nestjs/testing';
import { PricingService, PricingItemInput } from './pricing.service';
import { ConfigService } from '@nestjs/config';

describe('PricingService', () => {
  let service: PricingService;
  let configService: jest.Mocked<ConfigService>;

  beforeEach(async () => {
    // Mock ConfigService to return predictable values for tests
    configService = {
      get: jest.fn((key: string, defaultValue: any) => {
        if (key === 'FINANCIAL_GST_RATE') return 0.05; // 5% GST
        if (key === 'FINANCIAL_PLATFORM_FEE') return 29; // ₹29 fee
        return defaultValue;
      }),
    } as any;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PricingService,
        { provide: ConfigService, useValue: configService },
      ],
    }).compile();

    service = module.get<PricingService>(PricingService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('calculateCartSummary', () => {
    it('should return 0 for all fields when cart is empty', () => {
      const result = service.calculateCartSummary([]);
      expect(result).toEqual({
        subtotal: 0,
        discount: 0,
        taxableAmount: 0,
        tax: 0,
        platformFee: 0,
        total: 0,
      });
    });

    it('should calculate subtotal correctly with multiple items and options', () => {
      const items: PricingItemInput[] = [
        { serviceId: 's1', unitPrice: 1000, quantity: 2, optionsAdditionalPrice: 200 }, // (1000 + 200) * 2 = 2400
        { serviceId: 's2', unitPrice: 500, quantity: 1, optionsAdditionalPrice: 0 },    // 500 * 1 = 500
      ];
      const result = service.calculateCartSummary(items);
      
      expect(result.subtotal).toBe(2900);
      expect(result.discount).toBe(0);
      expect(result.taxableAmount).toBe(2900);
      expect(result.tax).toBe(145); // 5% of 2900
      expect(result.platformFee).toBe(29);
      expect(result.total).toBe(3074); // 2900 + 145 + 29
    });

    it('should apply discountPercent up to maxDiscount', () => {
      const items: PricingItemInput[] = [
        { serviceId: 's1', unitPrice: 1000, quantity: 1 },
      ];
      // 20% of 1000 = 200. Max is 150.
      const result = service.calculateCartSummary(items, { discountPercent: 20, maxDiscount: 150, minAmount: 0 });
      
      expect(result.subtotal).toBe(1000);
      expect(result.discount).toBe(150);
      expect(result.taxableAmount).toBe(850);
      expect(result.tax).toBe(43); // 5% of 850 = 42.5 -> round to 43
      expect(result.platformFee).toBe(29);
      expect(result.total).toBe(922);
    });

    it('should not apply promotion if minAmount is not met', () => {
      const items: PricingItemInput[] = [
        { serviceId: 's1', unitPrice: 1000, quantity: 1 },
      ];
      const result = service.calculateCartSummary(items, { flatDiscount: 500, minAmount: 1500 });
      
      expect(result.subtotal).toBe(1000);
      expect(result.discount).toBe(0);
    });

    it('should apply flatDiscount correctly but never exceed subtotal', () => {
      const items: PricingItemInput[] = [
        { serviceId: 's1', unitPrice: 500, quantity: 1 },
      ];
      const result = service.calculateCartSummary(items, { flatDiscount: 1000, minAmount: 0 });
      
      expect(result.subtotal).toBe(500);
      expect(result.discount).toBe(500);
      expect(result.taxableAmount).toBe(0);
      expect(result.tax).toBe(0);
      expect(result.platformFee).toBe(29);
      expect(result.total).toBe(29);
    });
  });
});
