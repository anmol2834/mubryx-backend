import { Injectable, NotFoundException, OnApplicationBootstrap } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import {
  buildEffectiveServiceWhere,
  computeServiceEffectiveAvailability,
  HierarchyNode,
  resolveChainActive,
} from './catalog-availability.util';
import {
  CATALOG_L1_TTL_MS,
  CATALOG_REDIS_TTL_SECONDS,
  CATALOG_STATS_REDIS_TTL_SECONDS,
  CatalogCacheService,
} from './catalog-cache.service';

@Injectable()
export class CatalogService implements OnApplicationBootstrap {
  private homeCatalogL1: { data: any; rev: number; expiresAt: number } | null = null;
  private catalogL1: { data: any; rev: number; expiresAt: number } | null = null;
  private categoriesL1 = new Map<string, { data: any; rev: number; expiresAt: number }>();
  private servicesL1 = new Map<string, { data: any; rev: number; expiresAt: number }>();
  private serviceByIdL1 = new Map<string, { data: any; rev: number; expiresAt: number }>();
  private serviceStatsL1 = new Map<string, { data: any; expiresAt: number }>();
  private subcategoriesL1 = new Map<string, { data: any; rev: number; expiresAt: number }>();
  private subCategoryByIdOrSlugL1 = new Map<string, { data: any; rev: number; expiresAt: number }>();
  private categorySlugMap = new Map<string, { id: string; rev: number; expiresAt: number }>();
  private subCategorySlugMap = new Map<string, { id: string; rev: number; expiresAt: number }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly catalogCache: CatalogCacheService,
  ) {
    this.catalogCache.onInvalidation(() => {
      this.clearL1Cache();
    });
  }

  async onApplicationBootstrap() {
    // Non-blocking warm-up for home & unified catalog only (lightweight)
    setTimeout(async () => {
      try {
        await this.getHomeCatalog();
        await this.getCatalog();
      } catch {
        // Non-blocking warm-up errors ignored
      }
    }, 1000);
  }

  public clearL1Cache(): void {
    this.homeCatalogL1 = null;
    this.catalogL1 = null;
    this.categoriesL1.clear();
    this.servicesL1.clear();
    this.serviceByIdL1.clear();
    this.serviceStatsL1.clear();
    this.subcategoriesL1.clear();
    this.subCategoryByIdOrSlugL1.clear();
    this.categorySlugMap.clear();
    this.subCategorySlugMap.clear();
  }

  private async resolveCategorySlugOrId(slugOrId: string, rev: number): Promise<string | null> {
    const now = Date.now();
    const cached = this.categorySlugMap.get(slugOrId);
    if (cached && cached.rev === rev && cached.expiresAt > now) return cached.id;

    const redisKey = this.catalogCache.versionedKey(`slug:cat:${slugOrId}`, rev);
    try {
      const fromRedis = await this.redis.get(redisKey);
      if (fromRedis) {
        this.categorySlugMap.set(slugOrId, { id: fromRedis, rev, expiresAt: now + CATALOG_L1_TTL_MS });
        return fromRedis;
      }
    } catch {}

    const cat = await this.prisma.category.findFirst({
      where: { OR: [{ id: slugOrId }, { slug: slugOrId }] },
      select: { id: true, slug: true },
    });

    if (cat) {
      this.categorySlugMap.set(cat.id, { id: cat.id, rev, expiresAt: now + CATALOG_L1_TTL_MS });
      this.categorySlugMap.set(cat.slug, { id: cat.id, rev, expiresAt: now + CATALOG_L1_TTL_MS });
      this.catalogCache.setIfCurrent(`slug:cat:${cat.id}`, rev, cat.id, CATALOG_REDIS_TTL_SECONDS).catch(() => {});
      this.catalogCache.setIfCurrent(`slug:cat:${cat.slug}`, rev, cat.id, CATALOG_REDIS_TTL_SECONDS).catch(() => {});
      return cat.id;
    }
    return null;
  }

  private async resolveSubCategorySlugOrId(slugOrId: string, rev: number): Promise<string | null> {
    const now = Date.now();
    const cached = this.subCategorySlugMap.get(slugOrId);
    if (cached && cached.rev === rev && cached.expiresAt > now) return cached.id;

    const redisKey = this.catalogCache.versionedKey(`slug:subcat:${slugOrId}`, rev);
    try {
      const fromRedis = await this.redis.get(redisKey);
      if (fromRedis) {
        this.subCategorySlugMap.set(slugOrId, { id: fromRedis, rev, expiresAt: now + CATALOG_L1_TTL_MS });
        return fromRedis;
      }
    } catch {}

    const sub = await this.prisma.subCategory.findFirst({
      where: { OR: [{ id: slugOrId }, { slug: slugOrId }] },
      select: { id: true, slug: true },
    });

    if (sub) {
      this.subCategorySlugMap.set(sub.id, { id: sub.id, rev, expiresAt: now + CATALOG_L1_TTL_MS });
      this.subCategorySlugMap.set(sub.slug, { id: sub.id, rev, expiresAt: now + CATALOG_L1_TTL_MS });
      this.catalogCache.setIfCurrent(`slug:subcat:${sub.id}`, rev, sub.id, CATALOG_REDIS_TTL_SECONDS).catch(() => {});
      this.catalogCache.setIfCurrent(`slug:subcat:${sub.slug}`, rev, sub.id, CATALOG_REDIS_TTL_SECONDS).catch(() => {});
      return sub.id;
    }
    return null;
  }

  private async loadHierarchyMaps() {
    const [categories, subCategories] = await Promise.all([
      this.prisma.category.findMany({
        select: { id: true, name: true, isActive: true, parentId: true },
      }),
      this.prisma.subCategory.findMany({
        select: { id: true, name: true, isActive: true, parentId: true, categoryId: true },
      }),
    ]);

    const categoryMap = new Map<string, HierarchyNode>(
      categories.map((c) => [c.id, c]),
    );
    const subCategoryMap = new Map<string, HierarchyNode>(
      subCategories.map((sc) => [sc.id, sc]),
    );

    return { categoryMap, subCategoryMap };
  }

  private async attachServiceStats(input: any): Promise<any> {
    if (!input) return input;
    const isArray = Array.isArray(input);
    const list = isArray ? input : [input];
    if (list.length === 0) return isArray ? [] : null;

    const serviceIds: string[] = list.map((s) => s.id).filter(Boolean);
    const now = Date.now();

    const cachedStatsMap = new Map<
      string,
      { rating: number | null; reviewCount: number; hasReviews: boolean }
    >();
    const missingFromL1: string[] = [];

    for (const id of serviceIds) {
      const l1 = this.serviceStatsL1.get(id);
      if (l1 && l1.expiresAt > now) {
        cachedStatsMap.set(id, l1.data);
      } else {
        missingFromL1.push(id);
      }
    }

    const uncachedIds: string[] = [];
    if (missingFromL1.length > 0) {
      try {
        const keys = missingFromL1.map((id) => `service:stats:${id}`);
        const cachedValues = await this.redis.mget(...keys);
        missingFromL1.forEach((id, idx) => {
          const val = cachedValues[idx];
          if (val) {
            try {
              const parsed = JSON.parse(val);
              cachedStatsMap.set(id, parsed);
              this.serviceStatsL1.set(id, { data: parsed, expiresAt: now + CATALOG_L1_TTL_MS });
              return;
            } catch {}
          }
          uncachedIds.push(id);
        });
      } catch {
        uncachedIds.push(...missingFromL1);
      }
    }

    if (uncachedIds.length > 0) {
      try {
        const grouped = await this.prisma.review.groupBy({
          by: ['serviceId'],
          where: {
            serviceId: { in: uncachedIds.filter((id): id is string => Boolean(id)) },
          },
          _avg: { rating: true },
          _count: { id: true },
        });

        const groupedMap = new Map(
          grouped.map((g) => [
            g.serviceId,
            {
              avgRating: g._avg.rating ? Number(g._avg.rating.toFixed(1)) : null,
              count: g._count.id || 0,
            },
          ]),
        );

        for (const id of uncachedIds) {
          if (!id) continue;
          const stats = groupedMap.get(id);
          const reviewCount = stats ? stats.count : 0;
          const rating = reviewCount > 0 ? stats!.avgRating : null;
          const hasReviews = reviewCount > 0;

          const payload = { rating, reviewCount, hasReviews };
          cachedStatsMap.set(id, payload);
          this.serviceStatsL1.set(id, { data: payload, expiresAt: now + CATALOG_L1_TTL_MS });
          this.redis
            .set(`service:stats:${id}`, JSON.stringify(payload), CATALOG_STATS_REDIS_TTL_SECONDS)
            .catch(() => {});
        }
      } catch {
        for (const id of uncachedIds) {
          const fallback = { rating: null, reviewCount: 0, hasReviews: false };
          cachedStatsMap.set(id, fallback);
          this.serviceStatsL1.set(id, { data: fallback, expiresAt: now + CATALOG_L1_TTL_MS });
        }
      }
    }

    const enriched = list.map((item) => {
      const stats = cachedStatsMap.get(item.id) || {
        rating: null,
        reviewCount: 0,
        hasReviews: false,
      };
      return {
        ...item,
        rating: stats.rating !== null ? stats.rating : 0,
        reviewCount: stats.reviewCount,
        hasReviews: stats.hasReviews,
      };
    });

    return isArray ? enriched : enriched[0];
  }

  async getHomeCatalog() {
    const rev = await this.catalogCache.getRevision();
    const now = Date.now();
    if (this.homeCatalogL1 && this.homeCatalogL1.rev === rev && this.homeCatalogL1.expiresAt > now) {
      return this.homeCatalogL1.data;
    }

    const baseKey = 'catalog:home_v4';
    try {
      const cached = await this.redis.get(this.catalogCache.versionedKey(baseKey, rev));
      if (cached) {
        const parsed = JSON.parse(cached);
        if (rev === this.catalogCache.getLocalRevision()) {
          this.homeCatalogL1 = { data: parsed, rev, expiresAt: now + CATALOG_L1_TTL_MS };
        }
        return parsed;
      }
    } catch {}

    const categories = await this.prisma.category.findMany({
      where: { isActive: true },
      select: {
        id: true,
        name: true,
        slug: true,
        icon: true,
        image: true,
        displayOrder: true,
        isActive: true,
        placement: true,
        parentId: true,
        bgColor: true,
        iconBg: true,
        iconColor: true,
        subCategories: {
          where: { isActive: true },
          select: {
            id: true,
            categoryId: true,
            name: true,
            slug: true,
            description: true,
            image: true,
            icon: true,
            iconBg: true,
            iconColor: true,
            bgColor: true,
            displayOrder: true,
            isActive: true,
            vertical: true,
            parentId: true,
          },
          orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
        },
      },
      orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
    });

    const catMap = new Map<string, HierarchyNode>(categories.map((c) => [c.id, c]));
    const formattedCategories = categories
      .filter((cat) => resolveChainActive(cat.id, catMap).active)
      .map((cat) => {
        const subMap = new Map<string, HierarchyNode>(cat.subCategories.map((s) => [s.id, s]));
        return {
          id: cat.id,
          name: cat.name,
          title: cat.name,
          slug: cat.slug,
          icon: cat.icon,
          image: cat.image,
          displayOrder: cat.displayOrder ?? 0,
          isActive: Boolean(cat.isActive),
          placement: cat.placement,
          parentId: cat.parentId ?? null,
          bgColor: cat.bgColor,
          iconBg: cat.iconBg,
          iconColor: cat.iconColor,
          subCategories: (cat.subCategories || []).filter((s) =>
            resolveChainActive(s.id, subMap).active,
          ),
        };
      });

    const responsePayload = { categories: formattedCategories };

    if (rev === this.catalogCache.getLocalRevision()) {
      this.homeCatalogL1 = { data: responsePayload, rev, expiresAt: Date.now() + CATALOG_L1_TTL_MS };
    }
    this.catalogCache.setIfCurrent(baseKey, rev, responsePayload, CATALOG_REDIS_TTL_SECONDS).catch(() => {});

    return responsePayload;
  }

  async getCatalog() {
    const rev = await this.catalogCache.getRevision();
    const now = Date.now();
    if (this.catalogL1 && this.catalogL1.rev === rev && this.catalogL1.expiresAt > now) {
      return this.catalogL1.data;
    }

    const baseKey = 'catalog:unified_v4';
    try {
      const cached = await this.redis.get(this.catalogCache.versionedKey(baseKey, rev));
      if (cached) {
        const parsed = JSON.parse(cached);
        if (rev === this.catalogCache.getLocalRevision()) {
          this.catalogL1 = { data: parsed, rev, expiresAt: now + CATALOG_L1_TTL_MS };
        }
        return parsed;
      }
    } catch {}

    const [{ categoryMap, subCategoryMap }, categories, rawServices] = await Promise.all([
      this.loadHierarchyMaps(),
      this.prisma.category.findMany({
        where: { isActive: true },
        include: {
          children: {
            where: { isActive: true },
            orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
          },
          parent: {
            select: { id: true, name: true, slug: true, placement: true, isActive: true },
          },
          subCategories: {
            where: { isActive: true },
            orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
          },
        },
        orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.service.findMany({
        where: buildEffectiveServiceWhere(),
        include: {
          subServices: {
            where: { isActive: true },
            orderBy: [{ price: 'asc' }, { id: 'asc' }],
          },
          parent: {
            select: { id: true, title: true, categoryId: true, isActive: true, parentId: true },
          },
          subCategory: {
            select: { id: true, name: true, slug: true, image: true, isActive: true, parentId: true },
          },
          Category: {
            select: { id: true, name: true, slug: true, isActive: true, parentId: true },
          },
        },
        orderBy: [{ title: 'asc' }, { id: 'asc' }],
      }),
    ]);

    const visibleCategories = categories.filter((c) => resolveChainActive(c.id, categoryMap).active);
    const parentMap = new Map<string, HierarchyNode>(
      rawServices.map((s) => [s.id, { id: s.id, title: s.title, isActive: s.isActive, parentId: s.parentId }]),
    );
    const eligibleServices = rawServices.filter(
      (s) => computeServiceEffectiveAvailability(s, categoryMap, subCategoryMap, parentMap).effectivelyAvailable,
    );

    const services = await this.attachServiceStats(eligibleServices);
    const payload = { categories: visibleCategories, services };

    if (rev === this.catalogCache.getLocalRevision()) {
      this.catalogL1 = { data: payload, rev, expiresAt: Date.now() + CATALOG_L1_TTL_MS };
    }
    this.catalogCache.setIfCurrent(baseKey, rev, payload, CATALOG_REDIS_TTL_SECONDS).catch(() => {});

    return payload;
  }

  async getCategories(params?: {
    placement?: string;
    parentId?: string | null;
    rootOnly?: boolean;
  }) {
    const rev = await this.catalogCache.getRevision();
    const now = Date.now();
    const baseKey = `catalog:categories:${params?.placement || 'all'}:${params?.parentId ?? 'all'}:${params?.rootOnly ? 'root' : 'all'}`;

    const l1 = this.categoriesL1.get(baseKey);
    if (l1 && l1.rev === rev && l1.expiresAt > now) {
      return l1.data;
    }

    try {
      const cached = await this.redis.get(this.catalogCache.versionedKey(baseKey, rev));
      if (cached) {
        const parsed = JSON.parse(cached);
        if (rev === this.catalogCache.getLocalRevision()) {
          this.categoriesL1.set(baseKey, { data: parsed, rev, expiresAt: now + CATALOG_L1_TTL_MS });
        }
        return parsed;
      }
    } catch {}

    const where: any = { isActive: true };
    if (params?.placement) where.placement = params.placement;
    if (params?.parentId !== undefined) {
      where.parentId = params.parentId;
    } else if (params?.rootOnly) {
      where.parentId = null;
    }

    const [{ categoryMap }, categories] = await Promise.all([
      this.loadHierarchyMaps(),
      this.prisma.category.findMany({
        where,
        include: {
          children: {
            where: { isActive: true },
            orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
            include: {
              Service: {
                where: buildEffectiveServiceWhere(),
                orderBy: [{ title: 'asc' }, { id: 'asc' }],
              },
            },
          },
          subCategories: {
            where: { isActive: true },
            orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
          },
          parent: {
            select: { id: true, name: true, slug: true, placement: true, isActive: true },
          },
        },
        orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
      }),
    ]);

    const visible = categories.filter((c) => resolveChainActive(c.id, categoryMap).active);

    if (rev === this.catalogCache.getLocalRevision()) {
      this.categoriesL1.set(baseKey, { data: visible, rev, expiresAt: Date.now() + CATALOG_L1_TTL_MS });
    }
    this.catalogCache.setIfCurrent(baseKey, rev, visible, CATALOG_REDIS_TTL_SECONDS).catch(() => {});

    return visible;
  }

  async getCategoryByIdOrSlug(idOrSlug: string) {
    const slugAliases: Record<string, string> = {
      ac: 'ac-repair',
      geyser: 'geyser-repair',
      television: 'tv-repair',
      tv: 'tv-repair',
      dispenser: 'water-dispenser',
      cooler: 'air-cooler',
    };
    const resolved = slugAliases[idOrSlug.toLowerCase()] || idOrSlug;

    const [{ categoryMap, subCategoryMap }, category] = await Promise.all([
      this.loadHierarchyMaps(),
      this.prisma.category.findFirst({
        where: {
          OR: [{ id: idOrSlug }, { slug: idOrSlug }, { slug: resolved }],
        },
        include: {
          subCategories: {
            where: { isActive: true },
            orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
            include: {
              services: {
                where: buildEffectiveServiceWhere(),
                orderBy: [{ price: 'asc' }, { id: 'asc' }],
              },
            },
          },
          Service: {
            where: { ...buildEffectiveServiceWhere(), parentId: null },
            include: {
              subServices: {
                where: { isActive: true },
                orderBy: [{ price: 'asc' }, { id: 'asc' }],
              },
            },
            orderBy: [{ title: 'asc' }, { id: 'asc' }],
          },
        },
      }),
    ]);

    if (!category || !resolveChainActive(category.id, categoryMap).active) {
      throw new NotFoundException(`Category '${idOrSlug}' not found`);
    }

    const filteredSubCategories = (category.subCategories || []).filter((sc) =>
      resolveChainActive(sc.id, subCategoryMap).active,
    );
    const enrichedServices = await this.attachServiceStats(category.Service || []);

    return {
      ...category,
      subCategories: filteredSubCategories,
      Service: enrichedServices,
      services: enrichedServices,
    };
  }

  async getSubCategories(params?: {
    categoryId?: string;
    vertical?: string;
    search?: string;
    isActive?: boolean;
    page?: number;
    limit?: number;
  }) {
    const rev = await this.catalogCache.getRevision();
    const isPaginated = params?.page !== undefined || params?.limit !== undefined;
    const page = Math.max(1, params?.page ? Number(params.page) : 1);
    const limit = Math.min(50, Math.max(1, params?.limit ? Number(params.limit) : 6));
    const skip = (page - 1) * limit;
    const activeFilter = params?.isActive !== undefined ? String(params.isActive) : 'true';

    const baseKey = `catalog:subcategories:${params?.categoryId || 'all'}:${params?.vertical || 'all'}:${activeFilter}:${params?.search || ''}:${isPaginated ? `${page}:${limit}` : 'all'}`;

    const now = Date.now();
    const l1Cached = this.subcategoriesL1.get(baseKey);
    if (l1Cached && l1Cached.rev === rev && l1Cached.expiresAt > now) {
      return l1Cached.data;
    }

    try {
      const cached = await this.redis.get(this.catalogCache.versionedKey(baseKey, rev));
      if (cached) {
        const parsed = JSON.parse(cached);
        if (rev === this.catalogCache.getLocalRevision()) {
          this.subcategoriesL1.set(baseKey, { data: parsed, rev, expiresAt: now + CATALOG_L1_TTL_MS });
        }
        return parsed;
      }
    } catch {}

    const where: any = {};
    if (params?.isActive !== undefined) {
      where.isActive = params.isActive;
    } else {
      where.isActive = true;
      where.category = { isActive: true };
    }

    if (params?.categoryId) {
      const resolvedCatId = await this.resolveCategorySlugOrId(params.categoryId, rev);
      if (resolvedCatId) {
        where.categoryId = resolvedCatId;
      } else {
        where.OR = [
          { categoryId: params.categoryId },
          { category: { slug: params.categoryId } },
        ];
      }
    }

    if (params?.vertical) where.vertical = params.vertical;
    if (params?.search) where.name = { contains: params.search, mode: 'insensitive' };

    if (isPaginated) {
      const [total, rawSubCategories] = await Promise.all([
        this.prisma.subCategory.count({ where }),
        this.prisma.subCategory.findMany({
          where,
          skip,
          take: limit,
          select: {
            id: true,
            categoryId: true,
            name: true,
            slug: true,
            description: true,
            image: true,
            icon: true,
            iconBg: true,
            iconColor: true,
            bgColor: true,
            displayOrder: true,
            isActive: true,
            vertical: true,
            pricingSource: true,
            notes: true,
            metadata: true,
            parentId: true,
            category: {
              select: { id: true, name: true, slug: true, placement: true, isActive: true },
            },
          },
          orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
        }),
      ]);

      const totalPages = Math.ceil(total / limit);
      const responsePayload = {
        data: rawSubCategories,
        meta: { total, page, limit, totalPages, hasNextPage: page < totalPages },
      };

      if (rev === this.catalogCache.getLocalRevision()) {
        this.subcategoriesL1.set(baseKey, { data: responsePayload, rev, expiresAt: Date.now() + CATALOG_L1_TTL_MS });
      }
      this.catalogCache.setIfCurrent(baseKey, rev, responsePayload, CATALOG_REDIS_TTL_SECONDS).catch(() => {});
      return responsePayload;
    }

    const subCategories = await this.prisma.subCategory.findMany({
      where,
      include: {
        category: {
          select: { id: true, name: true, slug: true, placement: true, isActive: true },
        },
      },
      orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
    });

    if (rev === this.catalogCache.getLocalRevision()) {
      this.subcategoriesL1.set(baseKey, { data: subCategories, rev, expiresAt: Date.now() + CATALOG_L1_TTL_MS });
    }
    this.catalogCache.setIfCurrent(baseKey, rev, subCategories, CATALOG_REDIS_TTL_SECONDS).catch(() => {});
    return subCategories;
  }

  async getSubCategoryByIdOrSlug(idOrSlug: string) {
    const rev = await this.catalogCache.getRevision();
    const now = Date.now();
    const l1 = this.subCategoryByIdOrSlugL1.get(idOrSlug);
    if (l1 && l1.rev === rev && l1.expiresAt > now) {
      return l1.data;
    }

    const baseKey = `catalog:subcategory:${idOrSlug}`;
    try {
      const cached = await this.redis.get(this.catalogCache.versionedKey(baseKey, rev));
      if (cached) {
        const parsed = JSON.parse(cached);
        if (rev === this.catalogCache.getLocalRevision()) {
          this.subCategoryByIdOrSlugL1.set(idOrSlug, { data: parsed, rev, expiresAt: now + CATALOG_L1_TTL_MS });
        }
        return parsed;
      }
    } catch {}

    const [{ categoryMap, subCategoryMap }, subCategory] = await Promise.all([
      this.loadHierarchyMaps(),
      this.prisma.subCategory.findFirst({
        where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }] },
        include: {
          category: {
            select: { id: true, name: true, slug: true, placement: true, isActive: true },
          },
          services: {
            where: buildEffectiveServiceWhere(),
            orderBy: [{ price: 'asc' }, { id: 'asc' }],
          },
        },
      }),
    ]);

    if (
      !subCategory ||
      !resolveChainActive(subCategory.id, subCategoryMap).active ||
      !resolveChainActive(subCategory.categoryId, categoryMap).active
    ) {
      throw new NotFoundException(`SubCategory '${idOrSlug}' not found`);
    }

    const enrichedServices = await this.attachServiceStats(subCategory.services || []);
    const payload = { ...subCategory, services: enrichedServices };

    if (rev === this.catalogCache.getLocalRevision()) {
      this.subCategoryByIdOrSlugL1.set(idOrSlug, { data: payload, rev, expiresAt: Date.now() + CATALOG_L1_TTL_MS });
    }
    this.catalogCache.setIfCurrent(baseKey, rev, payload, CATALOG_REDIS_TTL_SECONDS).catch(() => {});
    return payload;
  }

  async getServices(params: {
    categoryId?: string;
    categorySlug?: string;
    subCategoryId?: string;
    subCategorySlug?: string;
    parentId?: string;
    search?: string;
    isPopular?: boolean;
    page?: number;
    limit?: number;
  }) {
    const rev = await this.catalogCache.getRevision();
    const page = Math.max(1, params.page ? Number(params.page) : 1);
    const limit = Math.min(50, Math.max(1, params.limit ? Number(params.limit) : 50));
    const skip = (page - 1) * limit;

    const effectiveCategory = (params.categoryId || params.categorySlug || '').trim();
    const effectiveSubCategory = (params.subCategoryId || params.subCategorySlug || '').trim();

    const baseKey = `catalog:services:${effectiveCategory || 'all'}:${effectiveSubCategory || 'all'}:${params.parentId || 'all'}:${params.search || ''}:${params.isPopular ? 'pop' : 'all'}:${page}:${limit}`;

    const now = Date.now();
    const l1Cached = this.servicesL1.get(baseKey);
    if (l1Cached && l1Cached.rev === rev && l1Cached.expiresAt > now) {
      return l1Cached.data;
    }

    try {
      const cached = await this.redis.get(this.catalogCache.versionedKey(baseKey, rev));
      if (cached) {
        const parsed = JSON.parse(cached);
        if (rev === this.catalogCache.getLocalRevision()) {
          this.servicesL1.set(baseKey, { data: parsed, rev, expiresAt: now + CATALOG_L1_TTL_MS });
        }
        return parsed;
      }
    } catch {}

    const baseWhere = buildEffectiveServiceWhere();
    const andConditions: any[] = [...(baseWhere.AND || [])];
    const where: any = {
      isActive: true,
      Category: baseWhere.Category,
    };

    if (effectiveCategory) {
      const resolvedCatId = await this.resolveCategorySlugOrId(effectiveCategory, rev);
      if (resolvedCatId) {
        where.categoryId = resolvedCatId;
      } else {
        andConditions.push({
          OR: [
            { categoryId: effectiveCategory },
            { Category: { slug: effectiveCategory } },
            { Category: { id: effectiveCategory } },
          ],
        });
      }
    }

    if (effectiveSubCategory) {
      const resolvedSubCatId = await this.resolveSubCategorySlugOrId(effectiveSubCategory, rev);
      if (resolvedSubCatId) {
        where.subCategoryId = resolvedSubCatId;
      } else {
        andConditions.push({
          OR: [
            { subCategoryId: effectiveSubCategory },
            { subCategory: { slug: effectiveSubCategory } },
            { subCategory: { id: effectiveSubCategory } },
          ],
        });
      }
    }

    if (andConditions.length > 0) where.AND = andConditions;
    if (params.parentId) where.parentId = params.parentId;
    if (params.isPopular) where.isPopular = true;
    if (params.search) {
      andConditions.push({
        OR: [
          { title: { contains: params.search, mode: 'insensitive' } },
          { description: { contains: params.search, mode: 'insensitive' } },
        ],
      });
      where.AND = andConditions;
    }

    const [total, rawServices] = await Promise.all([
      this.prisma.service.count({ where }),
      this.prisma.service.findMany({
        where,
        orderBy: [{ title: 'asc' }, { id: 'asc' }],
        skip,
        take: limit,
        include: {
          Category: {
            select: { id: true, name: true, slug: true, isActive: true },
          },
          subCategory: {
            select: { id: true, name: true, slug: true, image: true, isActive: true },
          },
          subServices: {
            where: { isActive: true },
            orderBy: [{ price: 'asc' }, { id: 'asc' }],
          },
          parent: {
            select: { id: true, title: true, categoryId: true, isActive: true },
          },
        },
      }),
    ]);

    const enrichedServices = await this.attachServiceStats(rawServices);
    const totalPages = Math.ceil(total / limit);

    const responsePayload = {
      data: enrichedServices,
      meta: { total, page, limit, totalPages, hasNextPage: page < totalPages },
    };

    if (rev === this.catalogCache.getLocalRevision()) {
      this.servicesL1.set(baseKey, { data: responsePayload, rev, expiresAt: Date.now() + CATALOG_L1_TTL_MS });
    }
    this.catalogCache.setIfCurrent(baseKey, rev, responsePayload, CATALOG_REDIS_TTL_SECONDS).catch(() => {});
    return responsePayload;
  }

  async getServiceById(id: string) {
    const rev = await this.catalogCache.getRevision();
    const now = Date.now();
    const l1 = this.serviceByIdL1.get(id);
    if (l1 && l1.rev === rev && l1.expiresAt > now) {
      return l1.data;
    }

    const baseKey = `catalog:service:${id}`;
    try {
      const cached = await this.redis.get(this.catalogCache.versionedKey(baseKey, rev));
      if (cached) {
        const parsed = JSON.parse(cached);
        if (rev === this.catalogCache.getLocalRevision()) {
          this.serviceByIdL1.set(id, { data: parsed, rev, expiresAt: now + CATALOG_L1_TTL_MS });
        }
        return parsed;
      }
    } catch {}

    const [{ categoryMap, subCategoryMap }, service] = await Promise.all([
      this.loadHierarchyMaps(),
      this.prisma.service.findUnique({
        where: { id },
        include: {
          Category: true,
          subCategory: {
            select: { id: true, name: true, slug: true, image: true, isActive: true, parentId: true },
          },
          parent: {
            select: { id: true, title: true, categoryId: true, isActive: true, parentId: true },
          },
          subServices: {
            where: { isActive: true },
            orderBy: [{ price: 'asc' }, { id: 'asc' }],
          },
          reviews: {
            include: {
              customer: { select: { id: true, name: true } },
            },
            orderBy: { createdAt: 'desc' },
            take: 10,
          },
        },
      }),
    ]);

    if (!service) {
      throw new NotFoundException(`Service '${id}' not found`);
    }

    const parentMap = service.parent
      ? new Map<string, HierarchyNode>([
          [service.parent.id, { id: service.parent.id, title: service.parent.title, isActive: service.parent.isActive, parentId: service.parent.parentId }],
        ])
      : undefined;

    const availability = computeServiceEffectiveAvailability(
      service,
      categoryMap,
      subCategoryMap,
      parentMap,
    );

    if (!availability.effectivelyAvailable) {
      throw new NotFoundException(`Service '${id}' not found`);
    }

    const enriched = await this.attachServiceStats(service);

    if (rev === this.catalogCache.getLocalRevision()) {
      this.serviceByIdL1.set(id, { data: enriched, rev, expiresAt: Date.now() + CATALOG_L1_TTL_MS });
    }
    this.catalogCache.setIfCurrent(baseKey, rev, enriched, CATALOG_REDIS_TTL_SECONDS).catch(() => {});
    return enriched;
  }
}
