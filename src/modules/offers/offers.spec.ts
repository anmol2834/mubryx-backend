import { ConflictException, HttpException } from '@nestjs/common';
import {
  computeOfferBreakdown,
  formatOfferLabel,
  generateSecureCouponCode,
  isValidCouponCode,
  normalizeCouponCode,
  normalizePhoneSnapshot,
} from './offers.utils';
import { OffersService } from './offers.service';

describe('Offers Utils', () => {
  describe('normalizeCouponCode & isValidCouponCode', () => {
    it('normalizes whitespace and case', () => {
      expect(normalizeCouponCode('  save 20  ')).toBe('SAVE20');
      expect(normalizeCouponCode('mubryx-10_off')).toBe('MUBRYX-10_OFF');
      expect(normalizeCouponCode(null)).toBe('');
    });

    it('validates allowed coupon syntax', () => {
      expect(isValidCouponCode('SAVE20')).toBe(true);
      expect(isValidCouponCode('MUBRYX-AB12CD')).toBe(true);
      expect(isValidCouponCode('A')).toBe(false);
      expect(isValidCouponCode('-BAD')).toBe(false);
      expect(isValidCouponCode('BAD!CODE')).toBe(false);
    });
  });

  describe('normalizePhoneSnapshot', () => {
    it('collapses equivalent Indian phone formats to the same fingerprint', () => {
      expect(normalizePhoneSnapshot('+91 98765 43210')).toBe('9876543210');
      expect(normalizePhoneSnapshot('09876543210')).toBe('9876543210');
      expect(normalizePhoneSnapshot('919876543210')).toBe('9876543210');
      expect(normalizePhoneSnapshot('98765-43210')).toBe('9876543210');
    });
  });

  describe('generateSecureCouponCode', () => {
    it('generates valid uppercase codes with safe alphabet', () => {
      const code = generateSecureCouponCode('FEST', 6);
      expect(code).toMatch(/^FEST-[A-HJ-NP-Z2-9]{6}$/);
      expect(isValidCouponCode(code)).toBe(true);
    });
  });

  describe('computeOfferBreakdown', () => {
    const baseLines = [
      {
        id: 'line-1',
        serviceId: 'svc-1',
        categoryId: 'cat-ac',
        subCategoryId: 'sub-ac-service',
        quantity: 2,
        unitPrice: 500,
        isAlreadyDiscounted: false,
      },
      {
        id: 'line-2',
        serviceId: 'svc-2',
        categoryId: 'cat-wm',
        subCategoryId: null,
        quantity: 1,
        unitPrice: 300,
        isAlreadyDiscounted: true,
      },
    ];

    it('computes percentage discount with max cap and 18% GST AFTER discount', () => {
      const res = computeOfferBreakdown(baseLines, {
        type: 'PERCENTAGE',
        value: 20,
        maxDiscountAmount: 200,
        minOrderAmount: 0,
        maxOrderAmount: null,
        excludeAlreadyDiscounted: false,
        scope: 'ALL_SERVICES',
        applicableCategoryIds: [],
        applicableSubCategoryIds: [],
        applicableServiceIds: [],
      });

      // Full subtotal = 1000 + 300 = 1300; 20% = 260 capped to 200
      expect(res.fullSubtotal).toBe(1300);
      expect(res.eligibleSubtotal).toBe(1300);
      expect(res.discountAmount).toBe(200);
      expect(res.taxableAmount).toBe(1100);
      // 18% GST on 1100 = 198
      expect(res.taxAfterCoupon).toBe(198);
      expect(res.taxBeforeCoupon).toBe(234);
      expect(res.finalTotalAmount).toBe(1298);

      const allocatedSum = Object.values(res.perItemDiscountPaise).reduce(
        (sum, p) => sum + p,
        0,
      );
      expect(allocatedSum).toBe(20000);
    });

    it('caps flat discount at eligible subtotal so total never goes negative', () => {
      const res = computeOfferBreakdown(baseLines, {
        type: 'FLAT',
        value: 500,
        maxDiscountAmount: null,
        minOrderAmount: 0,
        maxOrderAmount: null,
        excludeAlreadyDiscounted: false,
        scope: 'SPECIFIC_CATEGORIES',
        applicableCategoryIds: ['cat-wm'],
        applicableSubCategoryIds: [],
        applicableServiceIds: [],
      });

      expect(res.eligibleSubtotal).toBe(300);
      expect(res.discountAmount).toBe(300);
      expect(res.taxableAmount).toBe(1000);
      expect(res.taxAfterCoupon).toBe(180);
      expect(res.finalTotalAmount).toBe(1180);
      expect(res.eligibleItemIds).toEqual(['line-2']);
    });

    it('excludes already discounted services when excludeAlreadyDiscounted is true', () => {
      const res = computeOfferBreakdown(baseLines, {
        type: 'PERCENTAGE',
        value: 10,
        maxDiscountAmount: null,
        minOrderAmount: 0,
        maxOrderAmount: null,
        excludeAlreadyDiscounted: true,
        scope: 'ALL_SERVICES',
        applicableCategoryIds: [],
        applicableSubCategoryIds: [],
        applicableServiceIds: [],
      });

      expect(res.eligibleSubtotal).toBe(1000);
      expect(res.discountAmount).toBe(100);
      expect(res.eligibleItemIds).toEqual(['line-1']);
    });

    it('formats labels clearly', () => {
      expect(formatOfferLabel('PERCENTAGE', 10, 150)).toBe('10% OFF up to ₹150');
      expect(formatOfferLabel('FLAT', 200)).toBe('₹200 OFF');
    });
  });
});

describe('OffersService security & single-use rules', () => {
  const mockRedis = { getClient: jest.fn() } as any;
  const baseCoupon: any = {
    id: 'cpn-1',
    code: 'SAVE10',
    title: 'Save 10%',
    type: 'PERCENTAGE',
    value: 10,
    maxDiscountAmount: 200,
    minOrderAmount: 500,
    maxOrderAmount: null,
    totalUsageLimit: 100,
    usedCount: 0,
    perUserLimit: 1,
    firstBookingOnly: false,
    restoreOnCancel: false,
    excludeAlreadyDiscounted: false,
    scope: 'ALL_SERVICES',
    applicableCategoryIds: [],
    applicableSubCategoryIds: [],
    applicableServiceIds: [],
    applicableCities: [],
    visibility: 'PUBLIC',
    status: 'ACTIVE',
    startsAt: new Date(Date.now() - 60_000),
    expiresAt: new Date(Date.now() + 86_400_000),
  };

  const sampleLines = [
    {
      id: 'l1',
      serviceId: 's1',
      categoryId: 'c1',
      subCategoryId: null,
      quantity: 1,
      unitPrice: 1000,
      isAlreadyDiscounted: false,
    },
  ];

  it('rejects already-used coupon checked against userId OR normalized phone snapshot', async () => {
    const mockPrisma: any = {
      couponRedemption: { count: jest.fn().mockResolvedValue(1) },
      booking: { count: jest.fn().mockResolvedValue(0) },
    };
    const svc = new OffersService(mockPrisma, mockRedis);
    const res = await svc.evaluateCouponRules(mockPrisma, baseCoupon, {
      userId: 'user-new-after-delete',
      userPhone: '+91 98765 43210',
      lines: sampleLines,
    });

    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('COUPON_ALREADY_USED');
    expect(mockPrisma.couponRedemption.count).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [{ userId: 'user-new-after-delete' }, { userPhoneSnapshot: '9876543210' }],
        }),
      }),
    );
  });

  it('rejects paused, expired, min-order-not-met, and first-booking-only violations', async () => {
    const mockPrisma: any = {
      couponRedemption: { count: jest.fn().mockResolvedValue(0) },
      booking: { count: jest.fn().mockResolvedValue(2) },
    };
    const svc = new OffersService(mockPrisma, mockRedis);

    const paused = await svc.evaluateCouponRules(
      mockPrisma,
      { ...baseCoupon, status: 'PAUSED' },
      { userId: 'u1', userPhone: '9999999999', lines: sampleLines },
    );
    expect(paused.ok).toBe(false);
    if (!paused.ok) expect(paused.code).toBe('COUPON_PAUSED');

    const expired = await svc.evaluateCouponRules(
      mockPrisma,
      { ...baseCoupon, expiresAt: new Date(Date.now() - 1000) },
      { userId: 'u1', userPhone: '9999999999', lines: sampleLines },
    );
    expect(expired.ok).toBe(false);
    if (!expired.ok) expect(expired.code).toBe('COUPON_EXPIRED');

    const lowOrder = await svc.evaluateCouponRules(
      mockPrisma,
      baseCoupon,
      {
        userId: 'u1',
        userPhone: '9999999999',
        lines: [{ ...sampleLines[0], unitPrice: 200 }],
      },
    );
    expect(lowOrder.ok).toBe(false);
    if (!lowOrder.ok) expect(lowOrder.code).toBe('COUPON_MIN_ORDER_NOT_MET');

    const firstOnly = await svc.evaluateCouponRules(
      mockPrisma,
      { ...baseCoupon, firstBookingOnly: true },
      { userId: 'u1', userPhone: '9999999999', lines: sampleLines },
    );
    expect(firstOnly.ok).toBe(false);
    if (!firstOnly.ok) expect(firstOnly.code).toBe('COUPON_FIRST_BOOKING_ONLY');
  });

  it('locks row FOR UPDATE and maps P2002 race condition to 409 COUPON_ALREADY_USED', async () => {
    const queryRaw = jest.fn().mockResolvedValue([{ id: 'cpn-1' }]);
    const tx: any = {
      $queryRaw: queryRaw,
      coupon: {
        findUnique: jest.fn().mockResolvedValue(baseCoupon),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn(),
      },
      couponRedemption: {
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn().mockRejectedValue({
          code: 'P2002',
          message: 'Unique constraint failed on coupon_redemptions_single_use_phone_key',
        }),
      },
      booking: { count: jest.fn().mockResolvedValue(0) },
    };

    const svc = new OffersService({} as any, mockRedis);
    const prepared = await svc.lockAndPrepareRedemptionInTx(tx, {
      rawCode: ' save10 ',
      userId: 'u1',
      userPhone: '+91 9876543210',
      lines: sampleLines,
    });

    expect(queryRaw).toHaveBeenCalledTimes(1);
    await expect(
      prepared.commitRedemption('bk-1', 'MBX-1'),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('fails cleanly with 409 when global usage limit is hit atomically', async () => {
    const tx: any = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'cpn-1' }]),
      coupon: {
        findUnique: jest.fn().mockResolvedValue(baseCoupon),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      couponRedemption: {
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn(),
      },
      booking: { count: jest.fn().mockResolvedValue(0) },
    };

    const svc = new OffersService({} as any, mockRedis);
    const prepared = await svc.lockAndPrepareRedemptionInTx(tx, {
      rawCode: 'SAVE10',
      userId: 'u1',
      userPhone: '9876543210',
      lines: sampleLines,
    });

    await expect(
      prepared.commitRedemption('bk-2', 'MBX-2'),
    ).rejects.toBeInstanceOf(HttpException);
    expect(tx.couponRedemption.create).not.toHaveBeenCalled();
  });

  describe('releaseOnCancelInTx', () => {
    it('does NOT release when restoreOnCancel is false', async () => {
      const tx: any = {
        couponRedemption: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'red-1',
            couponId: 'cpn-1',
            status: 'REDEEMED',
            coupon: { id: 'cpn-1', restoreOnCancel: false },
          }),
          updateMany: jest.fn(),
        },
        coupon: { updateMany: jest.fn() },
      };
      const svc = new OffersService({} as any, mockRedis);
      const released = await svc.releaseOnCancelInTx(
        tx,
        'bk-1',
        'PENDING_MATCHING',
        'User changed mind',
      );
      expect(released).toBe(false);
      expect(tx.couponRedemption.updateMany).not.toHaveBeenCalled();
    });

    it('does NOT release after service work has started', async () => {
      const tx: any = {
        couponRedemption: { findUnique: jest.fn() },
      };
      const svc = new OffersService({} as any, mockRedis);
      const released = await svc.releaseOnCancelInTx(
        tx,
        'bk-1',
        'SERVICE_STARTED',
        'Too late',
      );
      expect(released).toBe(false);
      expect(tx.couponRedemption.findUnique).not.toHaveBeenCalled();
    });

    it('releases and decrements usedCount when restoreOnCancel is true and before start', async () => {
      const tx: any = {
        couponRedemption: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'red-1',
            couponId: 'cpn-1',
            status: 'REDEEMED',
            coupon: { id: 'cpn-1', restoreOnCancel: true },
          }),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        coupon: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      };
      const svc = new OffersService({} as any, mockRedis);
      const released = await svc.releaseOnCancelInTx(
        tx,
        'bk-1',
        'TECHNICIAN_ASSIGNED',
        'Cancelled before arrival',
      );
      expect(released).toBe(true);
      expect(tx.coupon.updateMany).toHaveBeenCalledWith({
        where: { id: 'cpn-1', usedCount: { gt: 0 } },
        data: { usedCount: { decrement: 1 } },
      });
    });
  });
});
