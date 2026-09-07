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
  private async attachServiceStats(input: any): Promise<any> {
    if (!input) return input;
    const isArray = Array.isArray(input);
    const list = isArray ? input : [input];
    if (list.length === 0) return isArray ? [] : null;

    const serviceIds = list.map((s) => s.id);

    const cachedStatsMap = new Map<
      string,
      { rating: number | null; reviewCount: number; hasReviews: boolean }
    >();
    const uncachedIds: string[] = [];

    await Promise.all(
      serviceIds.map(async (id) => {
        try {
          const cached = await this.redis.get(`service:stats:${id}`);
          if (cached) {
            cachedStatsMap.set(id, JSON.parse(cached));
          } else {
            uncachedIds.push(id);
          }
        } catch {
          uncachedIds.push(id);
        }
      }),
    );

    if (uncachedIds.length > 0) {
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

        try {
          await this.redis.set(
            `service:stats:${id}`,
            JSON.stringify(payload),
            600,
          );
        } catch {
          // Ignore Redis write errors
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
    const cacheKey = 'catalog:home_v1';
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
      bgColor: cat.bgColor,
      iconBg: cat.iconBg,
      iconColor: cat.iconColor,
    }));

    const responsePayload = {
      categories: formattedCategories,
    };

    try {
      await this.redis.set(cacheKey, JSON.stringify(responsePayload), 86400);
    } catch {
      // Ignore Redis write error
    }

    return responsePayload;
  }

  /**
   * Fetch complete unified catalog (categories + active services with real dynamic stats)
   */
  async getCatalog() {
    const [categories, rawServices] = await Promise.all([
      this.prisma.category.findMany({
        orderBy: { displayOrder: 'asc' },
      }),
      this.prisma.service.findMany({
        where: { isActive: true },
        orderBy: { title: 'asc' },
      }),
    ]);

    const services = await this.attachServiceStats(rawServices);

    return {
      categories,
      services,
    };
  }

  /**
   * Fetch all categories (cached via Redis Cache-Aside with 1-hour TTL)
   */
  async getCategories() {
    const cacheKey = RedisKeys.categoriesAll();
    try {
      const cached = await this.redis.get(cacheKey);
      if (cached) {
        return JSON.parse(cached);
      }
    } catch {
      // Redis fallback to DB
    }

    const categories = await this.prisma.category.findMany({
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
   * Fetch single category by ID or slug with dynamic service stats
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
        Service: {
          where: { isActive: true },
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
   * Fetch active services with optional filters, pagination, Redis caching, and real dynamic stats
   */
  async getServices(params: {
    categoryId?: string;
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

    const cacheKey = `catalog:services:${params.categoryId || 'all'}:${params.search || ''}:${params.isPopular ? 'pop' : 'all'}:${page}:${limit}`;

    try {
      const cached = await this.redis.get(cacheKey);
      if (cached) {
        return JSON.parse(cached);
      }
    } catch {
      // Redis read fallback to DB
    }

    const where: any = { isActive: true };

    if (params.categoryId) {
      where.OR = [
        { categoryId: params.categoryId },
        { Category: { slug: params.categoryId } },
      ];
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
