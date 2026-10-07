import { Injectable, NotFoundException, OnApplicationBootstrap } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { RedisKeys, RedisTTL } from '../../infrastructure/redis/redis.keys';

@Injectable()
export class CatalogService implements OnApplicationBootstrap {
  private homeCatalogL1: { data: any; expiresAt: number } | null = null;
  private catalogL1: { data: any; expiresAt: number } | null = null;
  private categoriesL1 = new Map<string, { data: any; expiresAt: number }>();
  private servicesL1 = new Map<string, { data: any; expiresAt: number }>();
  private serviceByIdL1 = new Map<string, { data: any; expiresAt: number }>();
  private serviceStatsL1 = new Map<string, { data: any; expiresAt: number }>();
  private subcategoriesL1 = new Map<string, { data: any; expiresAt: number }>();
  private subCategoryByIdOrSlugL1 = new Map<string, { data: any; expiresAt: number }>();
  private categorySlugMap = new Map<string, string>();
  private subCategorySlugMap = new Map<string, string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  async onApplicationBootstrap() {
    // Non-blocking asynchronous cache warming for all categories and catalog
    setTimeout(async () => {
      try {
        await this.getHomeCatalog();
        await this.getCatalog();
        const topCategories = [
          'ac-repair',
          'water-purifier',
          'geyser-repair',
          'washing-machine',
          'refrigerator',
          'microwave',
          'tv-repair',
          'electrician',
          'plumbing',
          'air-cooler',
          'water-dispenser',
          'cleaning-services',
        ];
        for (const slug of topCategories) {
          await this.getSubCategories({ categoryId: slug });
          await this.getServices({ categorySlug: slug, limit: 50 });
        }

        // Pre-warm all 18 primary cleaning subcategories for instant 0ms responses
        const cleaningSubCategories = [
          'full-home-cleaning',
          'sofa-cleaning',
          'bathroom-cleaning',
          'kitchen-cleaning',
          'bedroom-cleaning',
          'living-room-cleaning',
          'window-glass-cleaning',
          'curtain-cleaning',
          'furniture-cleaning',
          'floor-tile-cleaning',
          'balcony-outdoor-cleaning',
          'water-tank-cleaning',
          'commercial-cleaning',
          'office-cleaning',
          'retail-showroom-cleaning',
          'restaurant-cafe-cleaning',
          'industrial-warehouse-cleaning',
          'event-venue-cleaning',
        ];
        for (const subSlug of cleaningSubCategories) {
          await this.getServices({ categorySlug: 'cleaning-services', subCategorySlug: subSlug, limit: 50 });
        }
      } catch {
        // Non-blocking warm-up errors ignored
      }
    }, 1000);
  }

  /**
   * Fast resolution of category slug or ID to exact primary key ID using L1 + Redis
   */
  private async resolveCategorySlugOrId(slugOrId: string): Promise<string | null> {
    const cached = this.categorySlugMap.get(slugOrId);
    if (cached) return cached;

    const redisKey = `slug:cat:${slugOrId}`;
    try {
      const fromRedis = await this.redis.get(redisKey);
      if (fromRedis) {
        this.categorySlugMap.set(slugOrId, fromRedis);
        return fromRedis;
      }
    } catch {}

    const cat = await this.prisma.category.findFirst({
      where: {
        OR: [{ id: slugOrId }, { slug: slugOrId }],
      },
      select: { id: true, slug: true },
    });

    if (cat) {
      this.categorySlugMap.set(cat.id, cat.id);
      this.categorySlugMap.set(cat.slug, cat.id);
      this.redis.set(`slug:cat:${cat.id}`, cat.id, 86400).catch(() => {});
      this.redis.set(`slug:cat:${cat.slug}`, cat.id, 86400).catch(() => {});
      return cat.id;
    }
    return null;
  }

  /**
   * Fast resolution of subcategory slug or ID to exact primary key ID using L1 + Redis
   */
  private async resolveSubCategorySlugOrId(slugOrId: string): Promise<string | null> {
    const cached = this.subCategorySlugMap.get(slugOrId);
    if (cached) return cached;

    const redisKey = `slug:subcat:${slugOrId}`;
    try {
      const fromRedis = await this.redis.get(redisKey);
      if (fromRedis) {
        this.subCategorySlugMap.set(slugOrId, fromRedis);
        return fromRedis;
      }
    } catch {}

    const sub = await this.prisma.subCategory.findFirst({
      where: {
        OR: [{ id: slugOrId }, { slug: slugOrId }],
      },
      select: { id: true, slug: true },
    });

    if (sub) {
      this.subCategorySlugMap.set(sub.id, sub.id);
      this.subCategorySlugMap.set(sub.slug, sub.id);
      this.redis.set(`slug:subcat:${sub.id}`, sub.id, 86400).catch(() => {});
      this.redis.set(`slug:subcat:${sub.slug}`, sub.id, 86400).catch(() => {});
      return sub.id;
    }
    return null;
  }

  /**
   * Helper to attach dynamic real-time review statistics (averageRating, reviewCount, hasReviews)
   * to one or more services, with 10-minute Redis caching.
   */
  /**
   * Helper to attach dynamic real-time review statistics (averageRating, reviewCount, hasReviews)
   * to one or more services, with L1 In-Memory + 24-hour Redis caching.
   * Uses batch `mget` to eliminate round-trip overhead.
   */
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

    // 1. Check ultra-fast L1 In-Memory RAM cache (0.001ms)
    for (const id of serviceIds) {
      const l1 = this.serviceStatsL1.get(id);
      if (l1 && l1.expiresAt > now) {
        cachedStatsMap.set(id, l1.data);
      } else {
        missingFromL1.push(id);
      }
    }

    const uncachedIds: string[] = [];

    // 2. Fetch missing items from Redis in a single batch MGET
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
              this.serviceStatsL1.set(id, { data: parsed, expiresAt: now + 86_400_000 });
              return;
            } catch {
              // malformed cache fallback
            }
          }
          uncachedIds.push(id);
        });
      } catch {
        uncachedIds.push(...missingFromL1);
      }
    }

    // 3. Fetch uncached items from PostgreSQL in a single aggregation
    if (uncachedIds.length > 0) {
      try {
        const grouped = await this.prisma.review.groupBy({
          by: ['serviceId'],
          where: {
            serviceId: {
              in: uncachedIds.filter((id): id is string => Boolean(id)),
            },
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
          this.serviceStatsL1.set(id, { data: payload, expiresAt: now + 86_400_000 });

          // Asynchronously write to Redis cache with 24 hours TTL
          this.redis.set(
            `service:stats:${id}`,
            JSON.stringify(payload),
            86400,
          ).catch(() => {});
        }
      } catch {
        // Fallback gracefully: default empty stats if DB group-by encounters any issue
        for (const id of uncachedIds) {
          const fallback = { rating: null, reviewCount: 0, hasReviews: false };
          cachedStatsMap.set(id, fallback);
          this.serviceStatsL1.set(id, { data: fallback, expiresAt: now + 86_400_000 });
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

  /**
   * Ultra-fast read-optimized Home Catalog endpoint (< 1ms via L1 In-Memory + L2 Redis).
   * Strips all relational overhead and returns lightweight DTO payload.
   */
  async getHomeCatalog() {
    const now = Date.now();
    if (this.homeCatalogL1 && this.homeCatalogL1.expiresAt > now) {
      return this.homeCatalogL1.data;
    }

    const cacheKey = 'catalog:home_v3';
    try {
      const cached = await this.redis.get(cacheKey);
      if (cached) {
        const parsed = JSON.parse(cached);
        this.homeCatalogL1 = { data: parsed, expiresAt: now + 86_400_000 };
        return parsed;
      }
    } catch {
      // Redis read error fallback to DB
    }

    const categories = await this.prisma.category.findMany({
      select: {
        id: true,
        name: true,
        slug: true,
        icon: true,
        image: true,
        displayOrder: true,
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
          },
          orderBy: { displayOrder: 'asc' },
        },
      },
      orderBy: { displayOrder: 'asc' },
    });

    const formattedCategories = categories.map((cat) => ({
      id: cat.id,
      name: cat.name,
      title: cat.name,
      slug: cat.slug,
      icon: cat.icon,
      image: cat.image,
      displayOrder: cat.displayOrder ?? 0,
      isActive: true,
      placement: cat.placement,
      parentId: cat.parentId ?? null,
      bgColor: cat.bgColor,
      iconBg: cat.iconBg,
      iconColor: cat.iconColor,
      subCategories: cat.subCategories || [],
    }));

    const responsePayload = {
      categories: formattedCategories,
    };

    this.homeCatalogL1 = { data: responsePayload, expiresAt: now + 86_400_000 };
    this.redis.set(cacheKey, JSON.stringify(responsePayload), 86400).catch(() => {});

    return responsePayload;
  }

  /**
   * Fetch complete unified catalog (categories + active services with real dynamic stats)
   * High-speed cached endpoint with safe fallback (< 1ms via L1 In-Memory + L2 Redis).
   */
  async getCatalog() {
    const now = Date.now();
    if (this.catalogL1 && this.catalogL1.expiresAt > now) {
      return this.catalogL1.data;
    }

    const cacheKey = 'catalog:unified_v3';
    try {
      const cached = await this.redis.get(cacheKey);
      if (cached) {
        const parsed = JSON.parse(cached);
        this.catalogL1 = { data: parsed, expiresAt: now + 86_400_000 };
        return parsed;
      }
    } catch {
      // Redis fallback to live DB
    }

    const [categories, rawServices] = await Promise.all([
      this.prisma.category.findMany({
        include: {
          children: {
            orderBy: { displayOrder: 'asc' },
          },
          parent: {
            select: { id: true, name: true, slug: true, placement: true },
          },
          subCategories: {
            where: { isActive: true },
            orderBy: { displayOrder: 'asc' },
          },
        },
        orderBy: { displayOrder: 'asc' },
      }),
      this.prisma.service.findMany({
        where: { isActive: true },
        include: {
          subServices: {
            where: { isActive: true },
            orderBy: { price: 'asc' },
          },
          parent: {
            select: { id: true, title: true, categoryId: true },
          },
          subCategory: {
            select: { id: true, name: true, slug: true, image: true },
          },
          Category: {
            select: { id: true, name: true, slug: true },
          },
        },
        orderBy: { title: 'asc' },
      }),
    ]);

    const services = await this.attachServiceStats(rawServices);

    const payload = {
      categories,
      services,
    };

    // Cache compiled unified catalog for 24h in Redis and L1 memory
    this.catalogL1 = { data: payload, expiresAt: now + 86_400_000 };
    this.redis.set(cacheKey, JSON.stringify(payload), 86400).catch(() => {});

    return payload;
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

  /**
   * Fetch categories with optional filtering (cached via L1 In-Memory + Redis Cache-Aside)
   */
  async getCategories(params?: {
    placement?: string;
    parentId?: string | null;
    rootOnly?: boolean;
  }) {
    const now = Date.now();
    const cacheKey = `catalog:categories:${params?.placement || 'all'}:${params?.parentId ?? 'all'}:${params?.rootOnly ? 'root' : 'all'}`;

    const l1 = this.categoriesL1.get(cacheKey);
    if (l1 && l1.expiresAt > now) {
      return l1.data;
    }

    try {
      const cached = await this.redis.get(cacheKey);
      if (cached) {
        const parsed = JSON.parse(cached);
        this.categoriesL1.set(cacheKey, { data: parsed, expiresAt: now + 86_400_000 });
        return parsed;
      }
    } catch {
      // Redis fallback to DB
    }

    const where: any = {};
    if (params?.placement) {
      where.placement = params.placement;
    }
    if (params?.parentId !== undefined) {
      where.parentId = params.parentId;
    } else if (params?.rootOnly) {
      where.parentId = null;
    }

    const categories = await this.prisma.category.findMany({
      where,
      include: {
        children: {
          orderBy: { displayOrder: 'asc' },
          include: {
            Service: {
              where: { isActive: true },
              orderBy: { title: 'asc' },
            },
          },
        },
        subCategories: {
          where: { isActive: true },
          orderBy: { displayOrder: 'asc' },
        },
        parent: {
          select: { id: true, name: true, slug: true, placement: true },
        },
      },
      orderBy: { displayOrder: 'asc' },
    });

    try {
      await this.redis.set(
        cacheKey,
        JSON.stringify(categories),
        RedisTTL.CATEGORY_CACHE_SECONDS,
      );
    } catch {
      // Ignore Redis write errors
    }

    this.categoriesL1.set(cacheKey, { data: categories, expiresAt: now + 86_400_000 });
    return categories;
  }

  /**
   * Fetch single category by ID or slug with dynamic service stats, subcategories, and hierarchy
   */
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

    const category = await this.prisma.category.findFirst({
      where: {
        OR: [{ id: idOrSlug }, { slug: idOrSlug }, { slug: resolved }],
      },
      include: {
        subCategories: {
          where: { isActive: true },
          orderBy: { displayOrder: 'asc' },
          include: {
            services: {
              where: { isActive: true },
              orderBy: { price: 'asc' },
            },
          },
        },
        Service: {
          where: { isActive: true, parentId: null },
          include: {
            subServices: {
              where: { isActive: true },
              orderBy: { price: 'asc' },
            },
          },
          orderBy: { title: 'asc' },
        },
      },
    });

    if (!category) {
      throw new NotFoundException(`Category '${idOrSlug}' not found`);
    }

    const enrichedServices = await this.attachServiceStats(
      category.Service || [],
    );

    return {
      ...category,
      Service: enrichedServices,
      services: enrichedServices,
    };
  }

  /**
   * Fetch subcategories with optional filters (categoryId, vertical, search, isActive)
   */
  async getSubCategories(params?: {
    categoryId?: string;
    vertical?: string;
    search?: string;
    isActive?: boolean;
    page?: number;
    limit?: number;
  }) {
    const isPaginated = params?.page !== undefined || params?.limit !== undefined;
    const page = Math.max(1, params?.page ? Number(params.page) : 1);
    const limit = Math.min(
      50,
      Math.max(1, params?.limit ? Number(params.limit) : 6),
    );
    const skip = (page - 1) * limit;

    const cacheKey = `catalog:subcategories:${params?.categoryId || 'all'}:${params?.vertical || 'all'}:${params?.search || ''}:${isPaginated ? `${page}:${limit}` : 'all'}`;

    const now = Date.now();
    const l1Cached = this.subcategoriesL1.get(cacheKey);
    if (l1Cached && l1Cached.expiresAt > now) {
      return l1Cached.data;
    }

    try {
      const cached = await this.redis.get(cacheKey);
      if (cached) {
        const parsed = JSON.parse(cached);
        this.subcategoriesL1.set(cacheKey, { data: parsed, expiresAt: now + 86_400_000 });
        return parsed;
      }
    } catch {
      // Redis read fallback to DB
    }

    const where: any = {};
    if (params?.isActive !== undefined) {
      where.isActive = params.isActive;
    } else {
      where.isActive = true;
    }

    if (params?.categoryId) {
      const resolvedCatId = await this.resolveCategorySlugOrId(params.categoryId);
      if (resolvedCatId) {
        where.categoryId = resolvedCatId;
      } else {
        where.OR = [
          { categoryId: params.categoryId },
          { category: { slug: params.categoryId } },
        ];
      }
    }

    if (params?.vertical) {
      where.vertical = params.vertical;
    }

    if (params?.search) {
      where.name = { contains: params.search, mode: 'insensitive' };
    }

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
              select: { id: true, name: true, slug: true, placement: true },
            },
          },
          orderBy: { displayOrder: 'asc' },
        }),
      ]);

      const totalPages = Math.ceil(total / limit);
      const hasNextPage = page < totalPages;

      const responsePayload = {
        data: rawSubCategories,
        meta: {
          total,
          page,
          limit,
          totalPages,
          hasNextPage,
        },
      };

      try {
        await this.redis.set(cacheKey, JSON.stringify(responsePayload), 86400);
      } catch {
        // Ignore Redis write errors
      }

      this.subcategoriesL1.set(cacheKey, { data: responsePayload, expiresAt: now + 86_400_000 });
      return responsePayload;
    }

    const subCategories = await this.prisma.subCategory.findMany({
      where,
      include: {
        category: {
          select: { id: true, name: true, slug: true, placement: true },
        },
      },
      orderBy: { displayOrder: 'asc' },
    });

    try {
      await this.redis.set(cacheKey, JSON.stringify(subCategories), 86400);
    } catch {
      // Ignore Redis write errors
    }

    this.subcategoriesL1.set(cacheKey, { data: subCategories, expiresAt: now + 86_400_000 });
    return subCategories;
  }

  /**
   * Fetch single subcategory by ID or slug with nested active services, dynamic review stats, and L1 + Redis caching (< 1ms)
   */
  async getSubCategoryByIdOrSlug(idOrSlug: string) {
    const now = Date.now();
    const l1 = this.subCategoryByIdOrSlugL1.get(idOrSlug);
    if (l1 && l1.expiresAt > now) {
      return l1.data;
    }

    const cacheKey = `catalog:subcategory:${idOrSlug}`;
    try {
      const cached = await this.redis.get(cacheKey);
      if (cached) {
        const parsed = JSON.parse(cached);
        this.subCategoryByIdOrSlugL1.set(idOrSlug, { data: parsed, expiresAt: now + 86_400_000 });
        return parsed;
      }
    } catch {}

    const subCategory = await this.prisma.subCategory.findFirst({
      where: {
        OR: [{ id: idOrSlug }, { slug: idOrSlug }],
      },
      include: {
        category: {
          select: { id: true, name: true, slug: true, placement: true },
        },
        services: {
          where: { isActive: true },
          orderBy: { price: 'asc' },
        },
      },
    });

    if (!subCategory) {
      throw new NotFoundException(`SubCategory '${idOrSlug}' not found`);
    }

    const enrichedServices = await this.attachServiceStats(
      subCategory.services || [],
    );

    const payload = {
      ...subCategory,
      services: enrichedServices,
    };

    try {
      await this.redis.set(cacheKey, JSON.stringify(payload), 86400);
    } catch {}

    this.subCategoryByIdOrSlugL1.set(idOrSlug, { data: payload, expiresAt: now + 86_400_000 });
    return payload;
  }

  /**
   * Fetch active services with optional filters, pagination, Redis caching, and real dynamic stats
   */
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
    const page = Math.max(1, params.page ? Number(params.page) : 1);
    const limit = Math.min(
      50,
      Math.max(1, params.limit ? Number(params.limit) : 50),
    );
    const skip = (page - 1) * limit;

    const effectiveCategory = (params.categoryId || params.categorySlug || '').trim();
    const effectiveSubCategory = (params.subCategoryId || params.subCategorySlug || '').trim();

    const cacheKey = `catalog:services:${effectiveCategory || 'all'}:${effectiveSubCategory || 'all'}:${params.parentId || 'all'}:${params.search || ''}:${params.isPopular ? 'pop' : 'all'}:${page}:${limit}`;

    const now = Date.now();
    const l1Cached = this.servicesL1.get(cacheKey);
    if (l1Cached && l1Cached.expiresAt > now) {
      return l1Cached.data;
    }

    try {
      const cached = await this.redis.get(cacheKey);
      if (cached) {
        const parsed = JSON.parse(cached);
        this.servicesL1.set(cacheKey, { data: parsed, expiresAt: now + 86_400_000 });
        return parsed;
      }
    } catch {
      // Redis read fallback to DB
    }

    const where: any = { isActive: true };

    const andConditions: any[] = [];

    if (effectiveCategory) {
      const resolvedCatId = await this.resolveCategorySlugOrId(effectiveCategory);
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
      const resolvedSubCatId = await this.resolveSubCategorySlugOrId(effectiveSubCategory);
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

    if (andConditions.length > 0) {
      where.AND = andConditions;
    }

    if (params.parentId) {
      where.parentId = params.parentId;
    }

    if (params.isPopular) {
      where.isPopular = true;
    }

    if (params.search) {
      where.title = { contains: params.search, mode: 'insensitive' };
    }

    const [total, rawServices] = await Promise.all([
      this.prisma.service.count({ where }),
      this.prisma.service.findMany({
        where,
        orderBy: { title: 'asc' },
        skip,
        take: limit,
        include: {
          Category: {
            select: { id: true, name: true, slug: true },
          },
          subCategory: {
            select: { id: true, name: true, slug: true, image: true },
          },
          subServices: {
            where: { isActive: true },
            orderBy: { price: 'asc' },
          },
          parent: {
            select: { id: true, title: true, categoryId: true },
          },
        },
      }),
    ]);

    const enrichedServices = await this.attachServiceStats(rawServices);
    const totalPages = Math.ceil(total / limit);
    const hasNextPage = page < totalPages;

    const responsePayload = {
      data: enrichedServices,
      meta: {
        total,
        page,
        limit,
        totalPages,
        hasNextPage,
      },
    };

    try {
      await this.redis.set(cacheKey, JSON.stringify(responsePayload), 86400); // 24 Hours TTL
    } catch {
      // Ignore Redis write errors
    }

    this.servicesL1.set(cacheKey, { data: responsePayload, expiresAt: now + 86_400_000 });
    return responsePayload;
  }

  /**
   * Fetch single service details by ID with real dynamic stats and L1 + Redis caching (< 1ms)
   */
  async getServiceById(id: string) {
    const now = Date.now();
    const l1 = this.serviceByIdL1.get(id);
    if (l1 && l1.expiresAt > now) {
      return l1.data;
    }

    const cacheKey = `catalog:service:${id}`;
    try {
      const cached = await this.redis.get(cacheKey);
      if (cached) {
        const parsed = JSON.parse(cached);
        this.serviceByIdL1.set(id, { data: parsed, expiresAt: now + 86_400_000 });
        return parsed;
      }
    } catch {}

    const service = await this.prisma.service.findUnique({
      where: { id },
      include: {
        Category: true,
        subCategory: {
          select: { id: true, name: true, slug: true, image: true },
        },
        parent: {
          select: { id: true, title: true, categoryId: true },
        },
        subServices: {
          where: { isActive: true },
          orderBy: { price: 'asc' },
        },
        reviews: {
          include: {
            customer: {
              select: {
                id: true,
                name: true,
              },
            },
          },
          orderBy: {
            createdAt: 'desc',
          },
          take: 10,
        },
      },
    });

    if (!service) {
      throw new NotFoundException(`Service '${id}' not found`);
    }

    const enriched = await this.attachServiceStats(service);
    try {
      await this.redis.set(cacheKey, JSON.stringify(enriched), 86400);
    } catch {}

    this.serviceByIdL1.set(id, { data: enriched, expiresAt: now + 86_400_000 });
    return enriched;
  }
}
