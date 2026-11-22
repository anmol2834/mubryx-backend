import { Injectable, NotFoundException, ConflictException } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditLogService } from './audit-log.service';
import { RedisService } from '../../../infrastructure/redis/redis.service';
import {
  CreateCategoryDto,
  UpdateCategoryDto,
  CreateSubCategoryDto,
  CreateServiceDto,
  UpdateServiceDto,
  UpdateSubCategoryDto,
} from '../dto/admin-catalog.dto';
import { AdminServicesQueryDto } from '../dto/admin-query.dto';
import { Prisma } from '../../../generated/prisma/client';

@Injectable()
export class AdminCatalogService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLogService: AuditLogService,
    private readonly redis: RedisService,
  ) {}

  private async invalidateCatalogCache(serviceId?: string): Promise<void> {
    try {
      await this.redis.del('catalog:home_v2', 'catalog:unified_v3');
      await this.redis.delByPattern('catalog:*');
      if (serviceId) {
        await this.redis.del(`service:stats:${serviceId}`);
      }
    } catch {
      // Non-blocking
    }
  }

  async getCategories() {
    return this.prisma.category.findMany({
      orderBy: { displayOrder: 'asc' },
      include: {
        _count: { select: { Service: true, subCategories: true } },
      },
    });
  }

  async createCategory(
    dto: CreateCategoryDto,
    adminUserId: string,
    ipAddress?: string,
    userAgent?: string,
  ) {
    const category = await this.prisma.category.create({
      data: {
        name: dto.name,
        slug: dto.slug,
        description: dto.description || null,
        icon: dto.icon || null,
        image: dto.image || null,
        placement: dto.placement || 'NONE',
        displayOrder: dto.displayOrder ?? 0,
        updatedAt: new Date(),
      },
    });

    await this.auditLogService.log({
      userId: adminUserId,
      action: 'ADMIN_CATEGORY_CREATE',
      resourceType: 'CATEGORY',
      resourceId: category.id,
      details: { name: category.name, slug: category.slug },
      ipAddress,
      userAgent,
      status: 'SUCCESS',
    });

    return category;
  }

  async updateCategory(
    id: string,
    dto: UpdateCategoryDto,
    adminUserId: string,
    ipAddress?: string,
    userAgent?: string,
  ) {
    const existing = await this.prisma.category.findUnique({ where: { id } });
    if (!existing) {
      throw new NotFoundException(`Category with ID "${id}" not found`);
    }

    const updated = await this.prisma.category.update({
      where: { id },
      data: {
        ...(dto.name !== undefined && { name: dto.name }),
        ...(dto.description !== undefined && { description: dto.description }),
        ...(dto.icon !== undefined && { icon: dto.icon }),
        ...(dto.image !== undefined && { image: dto.image }),
        ...(dto.placement !== undefined && { placement: dto.placement }),
        ...(dto.displayOrder !== undefined && { displayOrder: dto.displayOrder }),
        ...(dto.isActive !== undefined && { isActive: dto.isActive }),
        updatedAt: new Date(),
      },
    });

    await this.invalidateCatalogCache();

    await this.auditLogService.log({
      userId: adminUserId,
      action: 'ADMIN_CATEGORY_UPDATE',
      resourceType: 'CATEGORY',
      resourceId: id,
      details: dto,
      ipAddress,
      userAgent,
      status: 'SUCCESS',
    });

    return updated;
  }

  async createSubCategory(
    dto: CreateSubCategoryDto,
    adminUserId: string,
    ipAddress?: string,
    userAgent?: string,
  ) {
    const category = await this.prisma.category.findUnique({
      where: { id: dto.categoryId },
    });
    if (!category) {
      throw new NotFoundException(`Category with ID "${dto.categoryId}" not found`);
    }

    const existingSlug = await this.prisma.subCategory.findUnique({
      where: { slug: dto.slug },
    });
    if (existingSlug) {
      throw new ConflictException(`SubCategory with slug "${dto.slug}" already exists`);
    }

    const subCategory = await this.prisma.subCategory.create({
      data: {
        categoryId: dto.categoryId,
        name: dto.name,
        slug: dto.slug,
        description: dto.description || null,
        image: dto.image || null,
        displayOrder: dto.displayOrder ?? 0,
        isActive: dto.isActive ?? true,
      },
      include: {
        category: { select: { id: true, name: true, slug: true } },
      },
    });

    await this.invalidateCatalogCache();

    await this.auditLogService.log({
      userId: adminUserId,
      action: 'ADMIN_SUBCATEGORY_CREATE',
      resourceType: 'SUBCATEGORY',
      resourceId: subCategory.id,
      details: dto,
      ipAddress,
      userAgent,
      status: 'SUCCESS',
    });

    return subCategory;
  }

  async getSubCategories(categoryId?: string) {
    const where: Prisma.SubCategoryWhereInput = {};
    if (categoryId) {
      where.categoryId = categoryId;
    }

    return this.prisma.subCategory.findMany({
      where,
      orderBy: { displayOrder: 'asc' },
      include: {
        category: { select: { id: true, name: true, slug: true, isActive: true } },
        _count: { select: { services: true } },
      },
    });
  }

  async updateSubCategory(
    id: string,
    dto: UpdateSubCategoryDto,
    adminUserId: string,
    ipAddress?: string,
    userAgent?: string,
  ) {
    const existing = await this.prisma.subCategory.findUnique({ where: { id } });
    if (!existing) {
      throw new NotFoundException(`SubCategory with ID "${id}" not found`);
    }

    const updated = await this.prisma.subCategory.update({
      where: { id },
      data: {
        ...(dto.name !== undefined && { name: dto.name }),
        ...(dto.description !== undefined && { description: dto.description }),
        ...(dto.displayOrder !== undefined && { displayOrder: dto.displayOrder }),
        ...(dto.isActive !== undefined && { isActive: dto.isActive }),
        updatedAt: new Date(),
      },
    });

    await this.invalidateCatalogCache();

    await this.auditLogService.log({
      userId: adminUserId,
      action: 'ADMIN_SUBCATEGORY_UPDATE',
      resourceType: 'SUBCATEGORY',
      resourceId: id,
      details: dto,
      ipAddress,
      userAgent,
      status: 'SUCCESS',
    });

    return updated;
  }

  async getServices(query: AdminServicesQueryDto) {
    const page = Math.max(1, query.page || 1);
    const limit = Math.min(100, Math.max(1, query.limit || 20));
    const skip = (page - 1) * limit;

    const where: Prisma.ServiceWhereInput = {};

    if (query.categoryId) {
      where.categoryId = query.categoryId;
    }

    if (query.subCategoryId) {
      where.subCategoryId = query.subCategoryId;
    }

    if (query.isActive !== undefined) {
      where.isActive = query.isActive === 'true';
    }

    if (query.search && query.search.trim().length > 0) {
      const s = query.search.trim();
      where.OR = [
        { title: { contains: s, mode: 'insensitive' } },
        { description: { contains: s, mode: 'insensitive' } },
      ];
    }

    const [total, items] = await Promise.all([
      this.prisma.service.count({ where }),
      this.prisma.service.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          Category: { select: { id: true, name: true, slug: true, isActive: true } },
          subCategory: { select: { id: true, name: true, slug: true, isActive: true } },
          _count: { select: { bookingItems: true, reviews: true } },
        },
      }),
    ]);

    return {
      items,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  async createService(
    dto: CreateServiceDto,
    adminUserId: string,
    ipAddress?: string,
    userAgent?: string,
  ) {
    const service = await this.prisma.service.create({
      data: {
        categoryId: dto.categoryId,
        subCategoryId: dto.subCategoryId || null,
        title: dto.title,
        description: dto.description,
        price: dto.price,
        discountPrice: dto.discountPrice ?? null,
        duration: dto.duration || '45 mins',
        features: dto.features || [],
        isActive: dto.isActive ?? true,
        isPopular: dto.isPopular ?? false,
        image: dto.image || null,
        updatedAt: new Date(),
      },
      include: { Category: true, subCategory: true },
    });

    await this.invalidateCatalogCache();

    await this.auditLogService.log({
      userId: adminUserId,
      action: 'ADMIN_SERVICE_CREATE',
      resourceType: 'SERVICE',
      resourceId: service.id,
      details: { title: service.title, price: service.price },
      ipAddress,
      userAgent,
      status: 'SUCCESS',
    });

    return service;
  }

  async updateService(
    id: string,
    dto: UpdateServiceDto,
    adminUserId: string,
    ipAddress?: string,
    userAgent?: string,
  ) {
    const existing = await this.prisma.service.findUnique({ where: { id } });
    if (!existing) {
      throw new NotFoundException(`Service with ID "${id}" not found`);
    }

    const updated = await this.prisma.service.update({
      where: { id },
      data: {
        ...(dto.categoryId !== undefined && { categoryId: dto.categoryId }),
        ...(dto.subCategoryId !== undefined && { subCategoryId: dto.subCategoryId || null }),
        ...(dto.title !== undefined && { title: dto.title }),
        ...(dto.description !== undefined && { description: dto.description }),
        ...(dto.price !== undefined && { price: dto.price }),
        ...(dto.discountPrice !== undefined && { discountPrice: dto.discountPrice }),
        ...(dto.duration !== undefined && { duration: dto.duration }),
        ...(dto.features !== undefined && { features: dto.features }),
        ...(dto.isActive !== undefined && { isActive: dto.isActive }),
        ...(dto.isPopular !== undefined && { isPopular: dto.isPopular }),
        ...(dto.image !== undefined && { image: dto.image }),
        updatedAt: new Date(),
      },
      include: { Category: true },
    });

    if (dto.isActive !== undefined) {
      // Also propagate active status to any child sub-services
      await this.prisma.service.updateMany({
        where: { parentId: id },
        data: { isActive: dto.isActive, updatedAt: new Date() },
      }).catch(() => {});
    }

    await this.invalidateCatalogCache(id);

    await this.auditLogService.log({
      userId: adminUserId,
      action: 'ADMIN_SERVICE_UPDATE',
      resourceType: 'SERVICE',
      resourceId: id,
      details: dto,
      ipAddress,
      userAgent,
      status: 'SUCCESS',
    });

    return updated;
  }

  async deleteService(
    id: string,
    adminUserId: string,
    ipAddress?: string,
    userAgent?: string,
  ) {
    const existing = await this.prisma.service.findUnique({ where: { id } });
    if (!existing) {
      throw new NotFoundException(`Service with ID "${id}" not found`);
    }

    // Safe soft-delete: deactivate service rather than hard delete if it has bookings
    const updated = await this.prisma.service.update({
      where: { id },
      data: { isActive: false, updatedAt: new Date() },
    });

    await this.prisma.service.updateMany({
      where: { parentId: id },
      data: { isActive: false, updatedAt: new Date() },
    }).catch(() => {});

    await this.invalidateCatalogCache(id);

    await this.auditLogService.log({
      userId: adminUserId,
      action: 'ADMIN_SERVICE_DEACTIVATE',
      resourceType: 'SERVICE',
      resourceId: id,
      details: { title: existing.title },
      ipAddress,
      userAgent,
      status: 'SUCCESS',
    });

    return { success: true, message: 'Service successfully deactivated' };
  }
}
