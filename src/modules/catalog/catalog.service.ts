import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { RedisKeys, RedisTTL } from '../../infrastructure/redis/redis.keys';

@Injectable()
export class CatalogService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  /**
   * Helper to attach dynamic real-time review statistics (averageRating, reviewCount, hasReviews)
   * to one or more services, with 10-minute Redis caching.
   */
  /**
   * Helper to attach dynamic real-time review statistics (averageRating, reviewCount, hasReviews)
   * to one or more services, with 10-minute Redis caching.
   * Uses batch `mget` to eliminate round-trip overhead.
   */
  private async attachServiceStats(input: any): Promise<any> {
    if (!input) return input;
    const isArray = Array.isArray(input);
    const list = isArray ? input : [input];
    if (list.length === 0) return isArray ? [] : null;

    const serviceIds: string[] = list.map((s) => s.id).filter(Boolean);

    const cachedStatsMap = new Map<
      string,
      { rating: number | null; reviewCount: number; hasReviews: boolean }
    >();
    const uncachedIds: string[] = [];

    // 1. Fetch all cached stats in a SINGLE batch command instead of N queries
    const keys = serviceIds.map((id) => `service:stats:${id}`);
    const cachedValues = await this.redis.mget(...keys);

    serviceIds.forEach((id, idx) => {
      const val = cachedValues[idx];
      if (val) {
        try {
          cachedStatsMap.set(id, JSON.parse(val));
          return;
        } catch {
          // malformed cache fallback
        }
      }
      uncachedIds.push(id);
    });

    // 2. Fetch uncached items from PostgreSQL in a single aggregation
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

          // Asynchronously write to Redis cache
          this.redis.set(
            `service:stats:${id}`,
            JSON.stringify(payload),
            600,
          ).catch(() => {});
        }
      } catch {
        // Fallback gracefully: default empty stats if DB group-by encounters any issue
        for (const id of uncachedIds) {
          cachedStatsMap.set(id, { rating: null, reviewCount: 0, hasReviews: false });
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
   * Ultra-fast read-optimized Home Catalog endpoint (< 5ms response via Cache-Aside).
   * Strips all relational overhead and returns lightweight DTO payload.
   */
  async getHomeCatalog() {
    const cacheKey = 'catalog:home_v2';
    try {
      const cached = await this.redis.get(cacheKey);
      if (cached) {
        return JSON.parse(cached);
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
    }));

    const responsePayload = {
      categories: formattedCategories,
    };

    this.redis.set(cacheKey, JSON.stringify(responsePayload), 86400).catch(() => {});

    return responsePayload;
  }

  /**
   * Fetch complete unified catalog (categories + active services with real dynamic stats)
   * High-speed cached endpoint with safe fallback.
   */
  async getCatalog() {
    const cacheKey = 'catalog:unified_v3';
    try {
      const cached = await this.redis.get(cacheKey);
      if (cached) {
        return JSON.parse(cached);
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

    // Cache compiled unified catalog for 5 minutes (300s)
    this.redis.set(cacheKey, JSON.stringify(payload), 300).catch(() => {});

    return payload;
  }

  /**
   * Fetch categories with optional filtering (cached via Redis Cache-Aside with 1-hour TTL)
   */
  async getCategories(params?: {
    placement?: string;
    parentId?: string | null;
    rootOnly?: boolean;
  }) {
    const cacheKey = `catalog:categories:${params?.placement || 'all'}:${params?.parentId ?? 'all'}:${params?.rootOnly ? 'root' : 'all'}`;
    try {
      const cached = await this.redis.get(cacheKey);
      if (cached) {
        return JSON.parse(cached);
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

    try {
      const cached = await this.redis.get(cacheKey);
      if (cached) {
        return JSON.parse(cached);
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
      where.OR = [
        { categoryId: params.categoryId },
        { category: { slug: params.categoryId } },
      ];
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
        await this.redis.set(cacheKey, JSON.stringify(responsePayload), 3600);
      } catch {
        // Ignore Redis write errors
      }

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
      await this.redis.set(cacheKey, JSON.stringify(subCategories), 3600);
    } catch {
      // Ignore Redis write errors
    }

    return subCategories;
  }

  /**
   * Fetch single subcategory by ID or slug with nested active services and dynamic review stats
   */
  async getSubCategoryByIdOrSlug(idOrSlug: string) {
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

    return {
      ...subCategory,
      services: enrichedServices,
    };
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
      Math.max(1, params.limit ? Number(params.limit) : 5),
    );
    const skip = (page - 1) * limit;

    const effectiveCategory = (params.categoryId || params.categorySlug || '').trim();
    const effectiveSubCategory = (params.subCategoryId || params.subCategorySlug || '').trim();

    const cacheKey = `catalog:services:${effectiveCategory || 'all'}:${effectiveSubCategory || 'all'}:${params.parentId || 'all'}:${params.search || ''}:${params.isPopular ? 'pop' : 'all'}:${page}:${limit}`;

    try {
      const cached = await this.redis.get(cacheKey);
      if (cached) {
        return JSON.parse(cached);
      }
    } catch {
      // Redis read fallback to DB
    }

    const where: any = { isActive: true };

    const andConditions: any[] = [];

    if (effectiveCategory) {
      andConditions.push({
        OR: [
          { categoryId: effectiveCategory },
          { Category: { slug: effectiveCategory } },
          { Category: { id: effectiveCategory } },
        ],
      });
    }

    if (effectiveSubCategory) {
      andConditions.push({
        OR: [
          { subCategoryId: effectiveSubCategory },
          { subCategory: { slug: effectiveSubCategory } },
          { subCategory: { id: effectiveSubCategory } },
        ],
      });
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
      await this.redis.set(cacheKey, JSON.stringify(responsePayload), 3600); // 1 Hour TTL
    } catch {
      // Ignore Redis write errors
    }

    return responsePayload;
  }

  /**
   * Fetch single service details by ID with real dynamic stats
   */
  async getServiceById(id: string) {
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

    return this.attachServiceStats(service);
  }
}
