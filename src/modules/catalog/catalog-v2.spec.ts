import { BadRequestException } from '@nestjs/common';
import {
  buildEffectiveServiceWhere,
  calculateDiscountPercent,
  computeServiceEffectiveAvailability,
  effectiveUnitPrice,
  isServiceDirectlyAvailable,
  resolveChainActive,
  roundCurrency,
  toPaise,
  validatePricePair,
  wouldCreateCycle,
} from './catalog-availability.util';
import {
  buildCatalogMediaUrl,
  inspectAndValidateCatalogImage,
  isValidCatalogMediaKey,
  MAX_CATALOG_IMAGE_BYTES,
} from './catalog-media.util';
import { CatalogCacheService } from './catalog-cache.service';
import { CatalogMediaService } from './catalog-media.service';
import { CatalogService } from './catalog.service';

function makePngBuffer(width: number, height: number): Buffer {
  // Valid minimal PNG signature + IHDR chunk
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8); // IHDR length
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8; // bit depth
  buf[25] = 6; // color type RGBA
  return buf;
}

function makeJpegBuffer(width: number, height: number): Buffer {
  // Minimal JPEG SOI + SOF0 marker with width/height
  const buf = Buffer.alloc(20);
  buf[0] = 0xff;
  buf[1] = 0xd8; // SOI
  buf[2] = 0xff;
  buf[3] = 0xc0; // SOF0
  buf.writeUInt16BE(11, 4); // segment length
  buf[6] = 8; // precision
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  buf[11] = 3; // components
  buf[18] = 0xff;
  buf[19] = 0xd9; // EOI
  return buf;
}

describe('catalog-availability.util', () => {
  it('handles zero discountPrice safely without truthiness fallback', () => {
    expect(effectiveUnitPrice(499, 0)).toBe(0);
    expect(effectiveUnitPrice(499, null)).toBe(499);
    expect(effectiveUnitPrice(499, undefined)).toBe(499);
    expect(effectiveUnitPrice(499, 299)).toBe(299);
    expect(calculateDiscountPercent(500, 0)).toBe(100);
    expect(calculateDiscountPercent(500, null)).toBeNull();
    expect(calculateDiscountPercent(500, 250)).toBe(50);
  });

  it('validates finite, nonnegative, 2-decimal, and discount <= price pairs', () => {
    expect(() => validatePricePair(499, 299)).not.toThrow();
    expect(() => validatePricePair(499, 0)).not.toThrow();
    expect(() => validatePricePair(0, null)).not.toThrow();
    expect(() => validatePricePair(499, null)).not.toThrow();
    expect(() => validatePricePair(100.55, 50.25)).not.toThrow();

    expect(() => validatePricePair(-1, null)).toThrow(BadRequestException);
    expect(() => validatePricePair(Number.NaN, null)).toThrow(BadRequestException);
    expect(() => validatePricePair(Number.POSITIVE_INFINITY, null)).toThrow(BadRequestException);
    expect(() => validatePricePair(100.123, null)).toThrow(BadRequestException);
    expect(() => validatePricePair(100, 150)).toThrow(BadRequestException);
    expect(() => validatePricePair(100, -5)).toThrow(BadRequestException);
  });

  it('rounds currency and converts to paise safely', () => {
    expect(roundCurrency(199.995)).toBe(200);
    expect(toPaise(499.99)).toBe(49999);
  });

  it('detects hierarchy cycles and ancestor paused states', () => {
    const map = new Map([
      ['root', { id: 'root', parentId: null, isActive: false }],
      ['child', { id: 'child', parentId: 'root', isActive: true }],
      ['grandchild', { id: 'grandchild', parentId: 'child', isActive: true }],
    ]);

    expect(wouldCreateCycle('root', 'root', map)).toBe(true);
    expect(wouldCreateCycle('root', 'grandchild', map)).toBe(true);
    expect(wouldCreateCycle('grandchild', 'root', map)).toBe(false);

    expect(resolveChainActive('grandchild', map).active).toBe(false);
    expect(resolveChainActive('root', map).active).toBe(false);

    map.set('root', { id: 'root', parentId: null, isActive: true });
    expect(resolveChainActive('grandchild', map).active).toBe(true);
  });

  it('computes effective service availability and blocks paused ancestors without changing child flag', () => {
    const categories = new Map([
      ['cat-root', { id: 'cat-root', parentId: null, isActive: false, name: 'AC' }],
    ]);
    const subCategories = new Map([
      ['sub-1', { id: 'sub-1', parentId: null, isActive: true, name: 'Split AC' }],
    ]);
    const parents = new Map([
      ['p-1', { id: 'p-1', parentId: null, isActive: true, name: 'Parent' }],
    ]);

    const eff = computeServiceEffectiveAvailability(
      {
        id: 'svc-1',
        isActive: true,
        categoryId: 'cat-root',
        subCategoryId: 'sub-1',
        parentId: 'p-1',
      },
      categories,
      subCategories,
      parents,
    );

    expect(eff.effectivelyAvailable).toBe(false);
    expect(eff.blockedReasons.length).toBeGreaterThan(0);

    // Resume root -> child immediately becomes effectively available again
    categories.set('cat-root', { id: 'cat-root', parentId: null, isActive: true, name: 'AC' });
    const resumed = computeServiceEffectiveAvailability(
      {
        id: 'svc-1',
        isActive: true,
        categoryId: 'cat-root',
        subCategoryId: 'sub-1',
        parentId: 'p-1',
      },
      categories,
      subCategories,
      parents,
    );
    expect(resumed.effectivelyAvailable).toBe(true);
    expect(resumed.blockedReasons).toEqual([]);
  });

  it('enforces direct availability checks and builds effective Prisma where clause', () => {
    expect(
      isServiceDirectlyAvailable({
        isActive: true,
        Category: { isActive: true, parent: null },
        subCategory: { isActive: false, parent: null },
        parent: null,
      }),
    ).toBe(false);

    expect(
      isServiceDirectlyAvailable({
        isActive: true,
        Category: { isActive: true, parent: { isActive: true } },
        subCategory: { isActive: true, parent: { isActive: true } },
        parent: { isActive: true },
      }),
    ).toBe(true);

    const where = buildEffectiveServiceWhere();
    expect(where.isActive).toBe(true);
    expect(Array.isArray(where.AND)).toBe(true);
  });
});

describe('catalog-media.util & CatalogMediaService', () => {
  it('validates real PNG and JPEG signatures and extracts dimensions', () => {
    const png = inspectAndValidateCatalogImage(makePngBuffer(800, 600), 'image/png');
    expect(png.mimeType).toBe('image/png');
    expect(png.width).toBe(800);
    expect(png.height).toBe(600);

    const jpg = inspectAndValidateCatalogImage(makeJpegBuffer(1024, 768), 'image/jpeg');
    expect(jpg.mimeType).toBe('image/jpeg');
    expect(jpg.width).toBe(1024);
    expect(jpg.height).toBe(768);
  });

  it('rejects SVG/HTML masquerading as PNG, MIME mismatch, and oversized uploads', () => {
    expect(() =>
      inspectAndValidateCatalogImage(Buffer.from('<svg></svg>'), 'image/png'),
    ).toThrow(BadRequestException);

    expect(() =>
      inspectAndValidateCatalogImage(makePngBuffer(100, 100), 'image/jpeg'),
    ).toThrow(BadRequestException);

    expect(() =>
      inspectAndValidateCatalogImage(Buffer.alloc(MAX_CATALOG_IMAGE_BYTES + 1), 'image/png'),
    ).toThrow(BadRequestException);

    expect(() =>
      inspectAndValidateCatalogImage(makePngBuffer(5000, 100), 'image/png'),
    ).toThrow(BadRequestException);
  });

  it('strictly restricts catalogue media keys to catalog/ namespace', () => {
    expect(
      isValidCatalogMediaKey('catalog/services/svc-1/12345_abcdef12.png'),
    ).toBe(true);
    expect(isValidCatalogMediaKey('b2b/invoices/inv-1.pdf')).toBe(false);
    expect(isValidCatalogMediaKey('technicians/kyc/aadhaar.jpg')).toBe(false);
    expect(isValidCatalogMediaKey('catalog/services/../../secret.png')).toBe(false);
    expect(buildCatalogMediaUrl('catalog/services/svc-1/img.png')).toBe(
      '/api/v1/catalog-media/catalog/services/svc-1/img.png',
    );
  });

  it('verifies uploaded object exists and skips cleanup while still referenced', async () => {
    const storage = {
      upload: jest.fn(async (opts: any) => opts.key),
      exists: jest.fn().mockResolvedValue(true),
      delete: jest.fn().mockResolvedValue(undefined),
    };
    const prisma = {
      service: { count: jest.fn().mockResolvedValue(1) },
      category: { count: jest.fn().mockResolvedValue(0) },
      subCategory: { count: jest.fn().mockResolvedValue(0) },
      b2bWorkOrder: { count: jest.fn().mockResolvedValue(0) },
    };

    const mediaService = new CatalogMediaService(storage as any, prisma as any);
    const uploaded = await mediaService.uploadImage({
      scope: 'services',
      entityId: 'svc-1',
      buffer: makePngBuffer(200, 200),
      declaredMimeType: 'image/png',
    });
    expect(uploaded.imageKey).toMatch(/^catalog\/services\/svc-1\/.*\.png$/);
    expect(storage.exists).toHaveBeenCalledWith(uploaded.imageKey);

    const deletedWhenRef = await mediaService.cleanupUnreferencedKey(uploaded.imageKey);
    expect(deletedWhenRef).toBe(false);
    expect(storage.delete).not.toHaveBeenCalled();

    prisma.service.count.mockResolvedValue(0);
    const deletedWhenUnused = await mediaService.cleanupUnreferencedKey(uploaded.imageKey);
    expect(deletedWhenUnused).toBe(true);
    expect(storage.delete).toHaveBeenCalledWith(uploaded.imageKey);
  });
});

describe('CatalogCacheService & CatalogService', () => {
  it('guards against stale in-flight writes and clears L1 on invalidation', async () => {
    const store = new Map<string, string>();
    const redisClient = {
      incr: jest.fn(async (k: string) => {
        const next = (Number(store.get(k) || '1') || 1) + 1;
        store.set(k, String(next));
        return next;
      }),
      publish: jest.fn().mockResolvedValue(1),
    };
    const redis = {
      isReady: jest.fn(() => true),
      get: jest.fn(async (k: string) => store.get(k) ?? null),
      set: jest.fn(async (k: string, v: string) => {
        store.set(k, v);
      }),
      del: jest.fn(async (k: string) => {
        store.delete(k);
      }),
      incr: jest.fn(async (k: string) => {
        const next = (Number(store.get(k) || '1') || 1) + 1;
        store.set(k, String(next));
        return next;
      }),
      getClient: jest.fn(() => redisClient),
    };

    const cache = new CatalogCacheService(redis as any);
    const cb = jest.fn();
    cache.onInvalidation(cb);

    const revBefore = await cache.getRevision();
    const newRev = await cache.invalidate({ entity: 'SERVICE', entityId: 'svc-1' });
    expect(newRev).toBeGreaterThan(revBefore);
    expect(cb).toHaveBeenCalledTimes(1);

    // Stale read from revBefore must NOT populate cache after invalidation
    const wrote = await cache.setIfCurrent('catalog:v:test', revBefore, { stale: true }, 60);
    expect(wrote).toBe(false);
    expect(redis.set).not.toHaveBeenCalledWith(
      expect.stringContaining(`catalog:v:test:r${revBefore}`),
      expect.anything(),
      expect.anything(),
    );

    const wroteFresh = await cache.setIfCurrent('catalog:v:test', newRev, { fresh: true }, 60);
    expect(wroteFresh).toBe(true);
  });

  it('includes isActive in subcategories cache key and preserves real isActive in homeCatalog', async () => {
    const redisStore = new Map<string, string>();
    const redis = {
      isReady: jest.fn(() => true),
      get: jest.fn(async (k: string) => redisStore.get(k) ?? null),
      set: jest.fn(async (k: string, v: string) => {
        redisStore.set(k, v);
      }),
      del: jest.fn(async (k: string) => {
        redisStore.delete(k);
      }),
      incr: jest.fn().mockResolvedValue(2),
      getClient: jest.fn(() => ({ incr: jest.fn().mockResolvedValue(2), publish: jest.fn() })),
    };
    const cache = new CatalogCacheService(redis as any);
    const prisma = {
      subCategory: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      category: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'cat-1',
            name: 'AC',
            slug: 'ac-repair',
            isActive: false,
            parentId: null,
            placement: 'HERO',
            displayOrder: 1,
            icon: null,
            image: null,
            description: null,
            bgColor: null,
            iconBg: null,
            iconColor: null,
            subCategories: [],
          },
        ]),
      },
      service: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
    };

    const service = new CatalogService(prisma as any, redis as any, cache);
    await service.getSubCategories({ isActive: true });
    await service.getSubCategories({ isActive: false });
    expect(prisma.subCategory.findMany).toHaveBeenCalledTimes(2);

    const home = await service.getHomeCatalog();
    expect(Array.isArray(home.categories)).toBe(true);
    // Inactive category must not leak as isActive: true
    expect(home.categories.find((c: any) => c.id === 'cat-1')).toBeUndefined();
  });
});
