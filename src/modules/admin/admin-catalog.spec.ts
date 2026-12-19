import { BadRequestException, ConflictException } from '@nestjs/common';
import { AdminCatalogService } from './services/admin-catalog.service';
import { CartService } from '../cart/cart.service';
import { BookingService } from '../booking/booking.service';

const CTX = {
  adminUserId: 'admin-1',
  ipAddress: '127.0.0.1',
  userAgent: 'jest',
  requestId: 'req-test-1',
};

describe('AdminCatalogService v2', () => {
  function makeDeps() {
    const tx = {
      category: {
        findUnique: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(),
        update: jest.fn(),
      },
      subCategory: {
        findUnique: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(),
        update: jest.fn(),
      },
      service: {
        findUnique: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(),
        update: jest.fn(),
      },
      bookingItem: { count: jest.fn().mockResolvedValue(0) },
      b2bWorkOrder: { count: jest.fn().mockResolvedValue(0) },
      cartItem: { findMany: jest.fn().mockResolvedValue([]) },
      auditLog: { create: jest.fn().mockResolvedValue({ id: 'audit-1' }) },
    };

    const prisma = {
      $transaction: jest.fn(async (fn: any) => fn(tx)),
      category: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn(),
      },
      subCategory: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn(),
      },
      service: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        findUnique: jest.fn(),
      },
      auditLog: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
    };

    const catalogCache = {
      invalidate: jest.fn().mockResolvedValue(2),
      invalidateAffectedCarts: jest.fn().mockResolvedValue(undefined),
    };

    const catalogMedia = {
      uploadImage: jest.fn(),
      cleanupUnreferencedKey: jest.fn().mockResolvedValue(true),
    };

    const svc = new AdminCatalogService(prisma as any, catalogCache as any, catalogMedia as any);
    return { svc, prisma, tx, catalogCache, catalogMedia };
  }

  it('returns normalized paginated list with summary counts beyond 100 services', async () => {
    const { svc, prisma } = makeDeps();
    prisma.category.findMany.mockResolvedValue([
      { id: 'cat-1', name: 'AC', slug: 'ac', parentId: null, isActive: true },
    ]);
    prisma.service.findMany.mockResolvedValue([
      {
        id: 'svc-1',
        title: 'AC Service',
        price: 499,
        discountPrice: 0,
        categoryId: 'cat-1',
        subCategoryId: null,
        isActive: true,
        isPopular: true,
        version: 1,
        updatedAt: new Date(),
        createdAt: new Date(),
        Category: { id: 'cat-1', name: 'AC', slug: 'ac', isActive: true, parentId: null },
        subCategory: null,
        parent: null,
        _count: { children: 0, bookingItems: 0, reviews: 0 },
      },
    ]);
    prisma.service.count.mockResolvedValue(535);

    const res = await svc.getServices({ page: 2, limit: 25 } as any);
    expect(res.total).toBe(535);
    expect(res.page).toBe(2);
    expect(res.limit).toBe(25);
    expect(res.totalPages).toBe(22);
    expect(res.items[0].effectivePrice).toBe(0);
    expect(res.items[0].discountPercent).toBe(100);
    expect(res.summary).toBeDefined();
  });

  it('rejects stale edits with HTTP 409 CATALOG_VERSION_CONFLICT', async () => {
    const { svc, tx } = makeDeps();
    tx.service.findUnique.mockResolvedValue({
      id: 'svc-1',
      title: 'AC Repair',
      price: 500,
      discountPrice: 400,
      categoryId: 'cat-1',
      subCategoryId: null,
      parentId: null,
      version: 5,
      updatedAt: new Date('2026-12-19T10:00:00.000Z'),
    });

    await expect(
      svc.updateService('svc-1', { price: 600, expectedVersion: 4 } as any, CTX),
    ).rejects.toThrow(ConflictException);
    expect(tx.service.update).not.toHaveBeenCalled();
  });

  it('validates cross-field discountPrice against resulting base price and blocks active-job category moves', async () => {
    const { svc, tx } = makeDeps();
    tx.service.findUnique.mockResolvedValue({
      id: 'svc-1',
      title: 'AC Repair',
      price: 500,
      discountPrice: 400,
      categoryId: 'cat-1',
      subCategoryId: null,
      parentId: null,
      version: 1,
      updatedAt: new Date(),
    });

    // Lowering price below existing discountPrice must fail
    await expect(
      svc.updateService('svc-1', { price: 300, expectedVersion: 1 } as any, CTX),
    ).rejects.toThrow(BadRequestException);

    // Moving category while active booking items exist must fail with 409
    tx.category.findUnique.mockResolvedValue({ id: 'cat-2', isActive: true });
    tx.bookingItem.count.mockResolvedValue(2);
    await expect(
      svc.updateService('svc-1', { categoryId: 'cat-2', expectedVersion: 1 } as any, CTX),
    ).rejects.toThrow(ConflictException);
  });

  it('rejects subcategory belonging to another category', async () => {
    const { svc, tx } = makeDeps();
    tx.service.findUnique.mockResolvedValue({
      id: 'svc-1',
      title: 'AC Repair',
      price: 500,
      discountPrice: null,
      categoryId: 'cat-1',
      subCategoryId: null,
      parentId: null,
      version: 1,
      updatedAt: new Date(),
    });
    tx.category.findUnique.mockResolvedValue({ id: 'cat-1', isActive: true });
    tx.subCategory.findUnique.mockResolvedValue({
      id: 'sub-other',
      categoryId: 'cat-999',
      isActive: true,
    });

    await expect(
      svc.updateService('svc-1', { subCategoryId: 'sub-other', expectedVersion: 1 } as any, CTX),
    ).rejects.toThrow(BadRequestException);
  });

  it('invalidates catalogue cache when a new category is created', async () => {
    const { svc, tx, catalogCache } = makeDeps();
    tx.category.create.mockResolvedValue({
      id: 'cat-new',
      name: 'Chimney',
      slug: 'chimney',
      version: 1,
      isActive: true,
    });

    await svc.createCategory({ name: 'Chimney', slug: 'chimney' } as any, CTX);
    expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
    expect(catalogCache.invalidate).toHaveBeenCalledTimes(1);
  });
});

describe('CartService & BookingService catalogue integrity', () => {
  it('recomputes lineTotal correctly on addCartItem upsert and preserves zero discount', async () => {
    const tx = {
      service: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'svc-1',
          categoryId: 'cat-1',
          title: 'Free Inspection',
          price: 299,
          discountPrice: 0,
          isActive: true,
          Category: { id: 'cat-1', isActive: true, parent: null },
          subCategory: null,
          parent: null,
        }),
      },
      cart: {
        findFirst: jest.fn().mockResolvedValue({ id: 'cart-1', customerId: 'cust-1', items: [] }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'cart-1',
          customerId: 'cust-1',
          subtotal: 0,
          discount: 0,
          tax: 0,
          totalAmount: 0,
          items: [
            {
              id: 'ci-1',
              serviceId: 'svc-1',
              quantity: 3,
              unitPrice: 0,
              lineTotal: 0,
              service: {
                id: 'svc-1',
                title: 'Free Inspection',
                price: 299,
                discountPrice: 0,
                isActive: true,
                Category: { id: 'cat-1', isActive: true, parent: null },
                subCategory: null,
                parent: null,
              },
            },
          ],
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      cartItem: {
        findUnique: jest.fn().mockResolvedValue({ id: 'ci-1', quantity: 2, unitPrice: 299, lineTotal: 598 }),
        update: jest.fn().mockResolvedValue({}),
        create: jest.fn().mockResolvedValue({}),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        findMany: jest.fn().mockResolvedValue([{ id: 'ci-1', quantity: 3, unitPrice: 0, lineTotal: 0 }]),
      },
    };
    const prisma = {
      ...tx,
      $transaction: jest.fn(async (fn: any) => fn(tx)),
    };
    const redis = {
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue(undefined),
      del: jest.fn().mockResolvedValue(undefined),
    };

    const cartService = new CartService(prisma as any, redis as any);
    await cartService.addCartItem('cust-1', { serviceId: 'svc-1', quantity: 1 });

    expect(tx.cartItem.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'ci-1' },
        data: expect.objectContaining({
          quantity: 3,
          unitPrice: 0,
          lineTotal: 0,
        }),
      }),
    );
  });

  it('rejects checkout with 409 BOOKING_PRICE_CHANGED when live total drifts from client expectation', async () => {
    const tx = {
      customerProfile: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'cust-1',
          addresses: [{ id: 'addr-1', fullAddress: 'Test', city: 'Ahmedabad', state: 'Gujarat', pinCode: '380001' }],
        }),
      },
      customerAddress: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'addr-1',
          customerId: 'user-1',
          completeAddress: 'Test 380001',
          city: 'Ahmedabad',
          state: 'Gujarat',
          pinCode: '380001',
          latitude: 23.02,
          longitude: 72.57,
        }),
        findFirst: jest.fn().mockResolvedValue({
          id: 'addr-1',
          customerId: 'user-1',
          completeAddress: 'Test 380001',
          city: 'Ahmedabad',
          state: 'Gujarat',
          pinCode: '380001',
          latitude: 23.02,
          longitude: 72.57,
        }),
      },
      cart: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'cart-1',
          customerId: 'user-1',
          items: [
            {
              id: 'ci-1',
              serviceId: 'svc-1',
              quantity: 1,
              unitPrice: 499,
              lineTotal: 499,
              service: {
                id: 'svc-1',
                title: 'AC Repair',
                price: 699,
                discountPrice: null,
                categoryId: 'cat-1',
                subCategoryId: 'sub-1',
                isActive: true,
                Category: { id: 'cat-1', isActive: true, parent: null },
                subCategory: { id: 'sub-1', isActive: true, parent: null },
                parent: null,
              },
            },
          ],
        }),
      },
      cartItem: { update: jest.fn().mockResolvedValue({}) },
      booking: { create: jest.fn() },
    };

    const prisma = {
      booking: { findUnique: jest.fn().mockResolvedValue(null) },
      postalDirectory: { findFirst: jest.fn().mockResolvedValue(null) },
      customerProfile: tx.customerProfile,
      customerAddress: tx.customerAddress,
      $transaction: jest.fn(async (fn: any) => fn(tx)),
    };
    const coverage = {
      evaluatePinCoverage: jest.fn().mockResolvedValue({
        serviceable: true,
        decision: 'ALLOW',
        city: 'Ahmedabad',
        pinCode: '380001',
      }),
      validatePincodeServiceability: jest.fn().mockResolvedValue({ serviceable: true, city: 'Ahmedabad' }),
      checkCoverage: jest.fn().mockResolvedValue({ isServiceable: true }),
    };
    const redis = {
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue(undefined),
      del: jest.fn().mockResolvedValue(undefined),
    };

    const bookingService = new BookingService(
      prisma as any,
      { emitToUser: jest.fn(), emitToAdmins: jest.fn() } as any,
      { dispatchBooking: jest.fn() } as any,
      redis as any,
      {} as any,
      {} as any,
      coverage as any,
      { sendPushToUser: jest.fn() } as any,
    );

    await expect(
      bookingService.createBooking('user-1', {
        addressId: 'addr-1',
        scheduledDate: '2026-12-25',
        scheduledSlot: '10:00 AM',
        paymentMethod: 'COD',
        expectedSubtotal: 499,
        expectedTotalAmount: 588.82,
      } as any),
    ).rejects.toThrow(ConflictException);
    expect(tx.booking.create).not.toHaveBeenCalled();
  });
});
