import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../infrastructure/redis/redis.service';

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

    const cachedStatsMap = new Map<string, { rating: number | null; reviewCount: number; hasReviews: boolean }>();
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
      })
    );

    if (uncachedIds.length > 0) {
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
        ])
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
          await this.redis.set(`service:stats:${id}`, JSON.stringify(payload), 600);
        } catch {
          // Ignore Redis write errors
        }
      }
    }

    const enriched = list.map((item) => {
      const stats = cachedStatsMap.get(item.id) || { rating: null, reviewCount: 0, hasReviews: false };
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
   * Fetch all categories
   */
  async getCategories() {
    return this.prisma.category.findMany({
      orderBy: { displayOrder: 'asc' },
    });
  }

  /**
   * Fetch single category by ID or slug with dynamic service stats
   */
  async getCategoryByIdOrSlug(idOrSlug: string) {
    const category = await this.prisma.category.findFirst({
      where: {
        OR: [{ id: idOrSlug }, { slug: idOrSlug }],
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

    const enrichedServices = await this.attachServiceStats(category.Service || []);

    return {
      ...category,
      Service: enrichedServices,
      services: enrichedServices,
    };
  }

  /**
   * Fetch active services with optional filters and real dynamic stats
   */
  async getServices(params: { categoryId?: string; search?: string; isPopular?: boolean }) {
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

    const rawServices = await this.prisma.service.findMany({
      where,
      orderBy: { title: 'asc' },
      include: {
        Category: {
          select: { id: true, name: true, slug: true },
        },
      },
    });

    return this.attachServiceStats(rawServices);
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
