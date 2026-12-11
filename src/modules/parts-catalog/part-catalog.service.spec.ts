import { CATALOGUE_NOT_LOADED, PartCatalogService } from './part-catalog.service';

/** Minimal Prisma stand-in for scope resolution. */
function prismaWith(opts: { maps: boolean }) {
  return {
    service: {
      findUnique: jest.fn(async () => ({
        title: 'AC gas refill',
        categoryId: 'cat-ac',
        subCategory: null,
      })),
    },
    category: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.id === 'cat-ac' ? { id: 'cat-ac', name: 'AC Repair', slug: 'ac-repair', parentId: null } : null,
      ),
    },
    partCategoryMap: { findFirst: jest.fn(async () => (opts.maps ? { id: 'm1' } : null)) },
    partMaster: { findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null), count: jest.fn(async () => 0) },
  };
}

describe('PartCatalogService scope', () => {
  it('says the catalogue is not loaded instead of showing an empty list', async () => {
    const prisma = prismaWith({ maps: false });
    const svc = new PartCatalogService(prisma as any);
    const scope = await svc.scopeForService('svc-1');
    expect(scope).toMatchObject({ available: false, reason: CATALOGUE_NOT_LOADED, categoryName: 'AC Repair' });
    expect(await svc.search(scope, { channel: 'RETAIL' })).toEqual({ items: [], nextCursor: null });
    await expect(svc.resolveForUse(scope, 'p1', 'RETAIL')).rejects.toMatchObject({
      response: { errorCode: 'CATALOGUE_UNAVAILABLE' },
    });
  });

  it('is available once the catalogue has entries, and remembers it', async () => {
    const prisma = prismaWith({ maps: true });
    const svc = new PartCatalogService(prisma as any);
    expect(await svc.scopeForService('svc-1')).toMatchObject({ available: true, categoryIds: ['cat-ac'] });
    await svc.scopeForService('svc-1');
    expect(prisma.partCategoryMap.findFirst).toHaveBeenCalledTimes(1);
  });

  it('a service without a category is unavailable with its own reason', async () => {
    const prisma = prismaWith({ maps: true });
    prisma.service.findUnique.mockResolvedValueOnce({ title: 'x', categoryId: null, subCategory: null } as any);
    const svc = new PartCatalogService(prisma as any);
    const scope = await svc.scopeForService('svc-1');
    expect(scope.available).toBe(false);
    expect(scope.reason).toMatch(/no category/);
  });
});
