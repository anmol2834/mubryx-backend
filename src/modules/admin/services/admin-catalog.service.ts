import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { Prisma } from '../../../generated/prisma/client';
import {
  calculateDiscountPercent,
  computeServiceEffectiveAvailability,
  effectiveUnitPrice,
  HierarchyNode,
  resolveChainActive,
  validatePricePair,
  wouldCreateCycle,
} from '../../catalog/catalog-availability.util';
import { CatalogCacheService } from '../../catalog/catalog-cache.service';
import { CatalogMediaService } from '../../catalog/catalog-media.service';
import {
  CatalogMediaScope,
  isValidCatalogMediaKey,
  MAX_CATALOG_IMAGE_BYTES,
} from '../../catalog/catalog-media.util';
import {
  CreateCategoryDto,
  CreateServiceDto,
  CreateSubCategoryDto,
  UpdateCategoryDto,
  UpdateServiceDto,
  UpdateSubCategoryDto,
} from '../dto/admin-catalog.dto';
import { AdminServicesQueryDto } from '../dto/admin-query.dto';

export interface AdminRequestContext {
  adminUserId: string;
  ipAddress?: string;
  userAgent?: string;
  requestId?: string;
}

const ACTIVE_BOOKING_STATUSES = [
  'PENDING_MATCHING',
  'TECHNICIAN_SEARCHING',
  'TECHNICIAN_ASSIGNED',
  'TECHNICIAN_ON_THE_WAY',
  'TECHNICIAN_ARRIVED',
  'SERVICE_STARTED',
] as const;

const TERMINAL_B2B_WO_STATUSES = ['CLOSED', 'CANCELLED'] as const;

function sanitizeOptionalText(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function sanitizeFeatures(features: string[] | undefined): string[] | undefined {
  if (features === undefined) return undefined;
  return features
    .map((f) => String(f ?? '').trim())
    .filter((f) => f.length > 0);
}

function computeDiff(
  before: Record<string, any>,
  after: Record<string, any>,
  fields: string[],
): { changedFields: string[]; beforeDiff: Record<string, any>; afterDiff: Record<string, any> } {
  const changedFields: string[] = [];
  const beforeDiff: Record<string, any> = {};
  const afterDiff: Record<string, any> = {};

  for (const field of fields) {
    const prev = before[field] ?? null;
    const next = after[field] ?? null;
    if (JSON.stringify(prev) !== JSON.stringify(next)) {
      changedFields.push(field);
      beforeDiff[field] = prev;
      afterDiff[field] = next;
    }
  }

  return { changedFields, beforeDiff, afterDiff };
}

function mapPrismaCatalogError(err: any, entityLabel: string): never {
  if (err?.code === 'P2002') {
    const target = Array.isArray(err?.meta?.target) ? err.meta.target.join(', ') : 'unique field';
    throw new ConflictException(`${entityLabel} already exists with the same ${target}.`);
  }
  if (err?.code === 'P2003') {
    throw new BadRequestException(`Invalid relationship reference for ${entityLabel.toLowerCase()}.`);
  }
  if (err?.code === 'P2025') {
    throw new NotFoundException(`${entityLabel} not found.`);
  }
  throw err;
}

@Injectable()
export class AdminCatalogService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly catalogCache: CatalogCacheService,
    private readonly catalogMedia: CatalogMediaService,
  ) {}

  private async loadHierarchyMaps(tx: Prisma.TransactionClient | PrismaService = this.prisma) {
    const [categories, subCategories, serviceParents] = await Promise.all([
      tx.category.findMany({
        select: { id: true, name: true, isActive: true, parentId: true },
      }),
      tx.subCategory.findMany({
        select: { id: true, name: true, isActive: true, parentId: true, categoryId: true },
      }),
      tx.service.findMany({
        where: {
          OR: [
            { parentId: { not: null } },
            { subServices: { some: {} } },
          ],
        },
        select: { id: true, title: true, isActive: true, parentId: true },
      }),
    ]);

    const categoryMap = new Map<string, HierarchyNode>(categories.map((c) => [c.id, c]));
    const subCategoryMap = new Map<string, HierarchyNode>(subCategories.map((sc) => [sc.id, sc]));
    const serviceParentMap = new Map<string, HierarchyNode>(
      serviceParents.map((s) => [s.id, { id: s.id, title: s.title, isActive: s.isActive, parentId: s.parentId }]),
    );

    return { categoryMap, subCategoryMap, serviceParentMap };
  }

  private assertConcurrency(
    existing: { id: string; version: number; updatedAt: Date },
    expectedVersion?: number,
    expectedUpdatedAt?: string,
    entityLabel = 'Record',
  ) {
    if (expectedVersion !== undefined && existing.version !== expectedVersion) {
      throw new ConflictException({
        errorCode: 'CATALOG_VERSION_CONFLICT',
        message: `${entityLabel} was modified by another administrator (expected v${expectedVersion}, current v${existing.version}). Review the latest values before saving.`,
        currentVersion: existing.version,
        currentUpdatedAt: existing.updatedAt.toISOString(),
        current: existing,
      });
    }
    if (expectedUpdatedAt) {
      const expectedMs = Date.parse(expectedUpdatedAt);
      if (Number.isFinite(expectedMs) && Math.abs(existing.updatedAt.getTime() - expectedMs) > 5) {
        throw new ConflictException({
          errorCode: 'CATALOG_VERSION_CONFLICT',
          message: `${entityLabel} was updated by another administrator. Please reload the latest version before saving.`,
          currentVersion: existing.version,
          currentUpdatedAt: existing.updatedAt.toISOString(),
          current: existing,
        });
      }
    }
  }

  private async getAffectedCartCustomerIds(serviceIds: string[]): Promise<string[]> {
    if (!serviceIds || serviceIds.length === 0) return [];
    const items = await this.prisma.cartItem.findMany({
      where: {
        serviceId: { in: serviceIds },
        cart: { status: 'ACTIVE' },
      },
      select: { cart: { select: { customerId: true } } },
    });
    return Array.from(new Set(items.map((i) => i.cart.customerId)));
  }

  private enrichServiceForAdmin(
    service: any,
    categoryMap: Map<string, HierarchyNode>,
    subCategoryMap: Map<string, HierarchyNode>,
    serviceParentMap: Map<string, HierarchyNode>,
  ) {
    const availability = computeServiceEffectiveAvailability(
      service,
      categoryMap,
      subCategoryMap,
      serviceParentMap,
    );
    const effPrice = effectiveUnitPrice(service.price, service.discountPrice);
    const discountPct = calculateDiscountPercent(service.price, service.discountPrice);
    return {
      ...service,
      effectivePrice: effPrice,
      discountPercent: discountPct,
      effectiveIsActive: availability.effectivelyAvailable,
      blockedReasons: availability.blockedReasons,
      bookingCount: service._count?.bookingItems ?? service.bookingCount ?? 0,
      reviewCount: service._count?.reviews ?? service.reviewCount ?? 0,
      childCount: service._count?.subServices ?? service.childCount ?? 0,
    };
  }

  private async writeAuditInTx(
    tx: Prisma.TransactionClient,
    params: {
      ctx: AdminRequestContext;
      action: string;
      resourceType: 'CATEGORY' | 'SUBCATEGORY' | 'SERVICE';
      resourceId: string;
      details: Record<string, any>;
    },
  ) {
    await tx.auditLog.create({
      data: {
        userId: params.ctx.adminUserId || null,
        action: params.action,
        resourceType: params.resourceType,
        resourceId: params.resourceId,
        details: {
          ...params.details,
          ...(params.ctx.requestId ? { requestId: params.ctx.requestId } : {}),
        },
        ipAddress: params.ctx.ipAddress || null,
        userAgent: params.ctx.userAgent || null,
        status: 'SUCCESS',
      },
    });
  }

  // ── Media Upload ────────────────────────────────────────────────────────────

  async uploadCatalogImage(params: {
    scope: CatalogMediaScope;
    entityId?: string;
    buffer: Buffer;
    declaredMimeType?: string;
    ctx: AdminRequestContext;
  }) {
    if (params.buffer.length > MAX_CATALOG_IMAGE_BYTES) {
      throw new BadRequestException('Image exceeds the 5 MB upload limit.');
    }
    return this.catalogMedia.uploadImage({
      scope: params.scope,
      entityId: params.entityId,
      buffer: params.buffer,
      declaredMimeType: params.declaredMimeType,
      uploadedBy: params.ctx.adminUserId,
    });
  }

  // ── Categories ──────────────────────────────────────────────────────────────

  async getCategories() {
    const [categories, activeCounts] = await Promise.all([
      this.prisma.category.findMany({
        orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }, { id: 'asc' }],
        include: {
          parent: { select: { id: true, name: true, slug: true, isActive: true } },
          _count: { select: { Service: true, subCategories: true, children: true } },
        },
      }),
      this.prisma.service.groupBy({
        by: ['categoryId'],
        where: { isActive: true },
        _count: { id: true },
      }),
    ]);

    const activeCountMap = new Map(activeCounts.map((row) => [row.categoryId, row._count.id]));
    const catMap = new Map<string, HierarchyNode>(categories.map((c) => [c.id, c]));

    return categories.map((cat) => {
      const chain = resolveChainActive(cat.id, catMap);
      return {
        ...cat,
        activeServiceCount: activeCountMap.get(cat.id) ?? 0,
        effectiveIsActive: chain.active,
        blockedReason: !chain.active && chain.inactiveNode && chain.inactiveNode.id !== cat.id
          ? `Parent category "${chain.inactiveNode.name}" is paused.`
          : null,
      };
    });
  }

  async createCategory(dto: CreateCategoryDto, ctx: AdminRequestContext) {
    if (dto.parentId) {
      const parent = await this.prisma.category.findUnique({ where: { id: dto.parentId } });
      if (!parent) throw new BadRequestException(`Parent category "${dto.parentId}" not found.`);
    }
    if (dto.imageKey && !isValidCatalogMediaKey(dto.imageKey)) {
      throw new BadRequestException('Invalid catalogue image key.');
    }

    let created: any;
    try {
      created = await this.prisma.$transaction(async (tx) => {
        const category = await tx.category.create({
          data: {
            name: dto.name.trim(),
            slug: dto.slug.trim().toLowerCase(),
            description: sanitizeOptionalText(dto.description) ?? null,
            icon: sanitizeOptionalText(dto.icon) ?? null,
            image: sanitizeOptionalText(dto.image) ?? null,
            imageKey: sanitizeOptionalText(dto.imageKey) ?? null,
            parentId: sanitizeOptionalText(dto.parentId) ?? null,
            bgColor: sanitizeOptionalText(dto.bgColor) ?? null,
            iconBg: sanitizeOptionalText(dto.iconBg) ?? null,
            iconColor: sanitizeOptionalText(dto.iconColor) ?? null,
            placement: dto.placement || 'NONE',
            displayOrder: dto.displayOrder ?? 0,
            isActive: dto.isActive ?? true,
            version: 1,
          },
          include: {
            _count: { select: { Service: true, subCategories: true, children: true } },
          },
        });

        await this.writeAuditInTx(tx, {
          ctx,
          action: 'ADMIN_CATEGORY_CREATE',
          resourceType: 'CATEGORY',
          resourceId: category.id,
          details: {
            name: category.name,
            slug: category.slug,
            isActive: category.isActive,
            placement: category.placement,
            reason: dto.reason || null,
          },
        });
        return category;
      });
    } catch (err) {
      mapPrismaCatalogError(err, 'Category');
    }

    await this.catalogCache.invalidate({ entity: 'CATEGORY', entityId: created.id });
    return { ...created, activeServiceCount: 0, effectiveIsActive: created.isActive };
  }

  async updateCategory(id: string, dto: UpdateCategoryDto, ctx: AdminRequestContext) {
    if (dto.imageKey && !isValidCatalogMediaKey(dto.imageKey)) {
      throw new BadRequestException('Invalid catalogue image key.');
    }

    let oldImageKeyToCleanup: string | null = null;
    let updated: any;
    let affectedServiceIds: string[] = [];

    try {
      const txResult = await this.prisma.$transaction(async (tx) => {
        const existing = await tx.category.findUnique({ where: { id } });
        if (!existing) {
          throw new NotFoundException(`Category with ID "${id}" not found`);
        }

        this.assertConcurrency(existing, dto.expectedVersion, dto.expectedUpdatedAt, 'Category');

        if (dto.parentId !== undefined && dto.parentId !== null) {
          const allCats = await tx.category.findMany({ select: { id: true, parentId: true } });
          const catMap = new Map(allCats.map((c) => [c.id, c]));
          if (!catMap.has(dto.parentId)) {
            throw new BadRequestException(`Parent category "${dto.parentId}" not found.`);
          }
          if (wouldCreateCycle(id, dto.parentId, catMap)) {
            throw new BadRequestException('Cannot assign a category as a child of itself or its descendant.');
          }
        }

        const data: Prisma.CategoryUncheckedUpdateInput = {
          ...(dto.name !== undefined && { name: dto.name.trim() }),
          ...(dto.slug !== undefined && { slug: dto.slug.trim().toLowerCase() }),
          ...(dto.description !== undefined && { description: sanitizeOptionalText(dto.description) }),
          ...(dto.icon !== undefined && { icon: sanitizeOptionalText(dto.icon) }),
          ...(dto.image !== undefined && { image: sanitizeOptionalText(dto.image) }),
          ...(dto.imageKey !== undefined && { imageKey: sanitizeOptionalText(dto.imageKey) }),
          ...(dto.parentId !== undefined && { parentId: sanitizeOptionalText(dto.parentId) }),
          ...(dto.bgColor !== undefined && { bgColor: sanitizeOptionalText(dto.bgColor) }),
          ...(dto.iconBg !== undefined && { iconBg: sanitizeOptionalText(dto.iconBg) }),
          ...(dto.iconColor !== undefined && { iconColor: sanitizeOptionalText(dto.iconColor) }),
          ...(dto.placement !== undefined && { placement: dto.placement }),
          ...(dto.displayOrder !== undefined && { displayOrder: dto.displayOrder }),
          ...(dto.isActive !== undefined && { isActive: dto.isActive }),
          version: { increment: 1 },
          updatedAt: new Date(),
        };

        const row = await tx.category.update({
          where: { id },
          data,
          include: {
            _count: { select: { Service: true, subCategories: true, children: true } },
          },
        });

        const diff = computeDiff(existing, row, [
          'name',
          'slug',
          'description',
          'icon',
          'image',
          'imageKey',
          'parentId',
          'placement',
          'displayOrder',
          'isActive',
          'bgColor',
          'iconBg',
          'iconColor',
        ]);

        await this.writeAuditInTx(tx, {
          ctx,
          action: 'ADMIN_CATEGORY_UPDATE',
          resourceType: 'CATEGORY',
          resourceId: id,
          details: {
            changedFields: diff.changedFields,
            before: diff.beforeDiff,
            after: diff.afterDiff,
            reason: dto.reason || null,
            version: row.version,
          },
        });

        const shouldCleanupOldKey =
          dto.imageKey !== undefined &&
          existing.imageKey &&
          existing.imageKey !== row.imageKey;

        const svcs =
          dto.isActive !== undefined && dto.isActive !== existing.isActive
            ? await tx.service.findMany({ where: { categoryId: id }, select: { id: true } })
            : [];

        return {
          row,
          oldKey: shouldCleanupOldKey ? existing.imageKey : null,
          serviceIds: svcs.map((s) => s.id),
        };
      });

      updated = txResult.row;
      oldImageKeyToCleanup = txResult.oldKey;
      affectedServiceIds = txResult.serviceIds;
    } catch (err) {
      mapPrismaCatalogError(err, 'Category');
    }

    await this.catalogCache.invalidate({
      entity: 'CATEGORY',
      entityId: id,
      serviceIds: affectedServiceIds,
    });

    if (affectedServiceIds.length > 0) {
      const customerIds = await this.getAffectedCartCustomerIds(affectedServiceIds);
      await this.catalogCache.invalidateAffectedCarts(customerIds);
    }

    if (oldImageKeyToCleanup) {
      void this.catalogMedia.cleanupUnreferencedKey(oldImageKeyToCleanup);
    }

    return updated;
  }

  // ── SubCategories ───────────────────────────────────────────────────────────

  async getSubCategories(categoryId?: string) {
    const where: Prisma.SubCategoryWhereInput = {};
    if (categoryId) where.categoryId = categoryId;

    const [subCategories, catRows] = await Promise.all([
      this.prisma.subCategory.findMany({
        where,
        orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }, { id: 'asc' }],
        include: {
          category: { select: { id: true, name: true, slug: true, isActive: true, parentId: true } },
          _count: { select: { services: true } },
        },
      }),
      this.prisma.category.findMany({
        select: { id: true, name: true, isActive: true, parentId: true },
      }),
    ]);

    const catMap = new Map<string, HierarchyNode>(catRows.map((c) => [c.id, c]));
    const subMap = new Map<string, HierarchyNode>(subCategories.map((sc) => [sc.id, sc]));

    return subCategories.map((sc) => {
      const catActive = resolveChainActive(sc.categoryId, catMap);
      const subActive = resolveChainActive(sc.id, subMap);
      const blockedReason = !catActive.active
        ? `Category "${catActive.inactiveNode?.name || 'Parent'}" is paused.`
        : !subActive.active && subActive.inactiveNode && subActive.inactiveNode.id !== sc.id
          ? `Parent subcategory "${subActive.inactiveNode.name}" is paused.`
          : null;
      return {
        ...sc,
        effectiveIsActive: catActive.active && subActive.active,
        blockedReason,
      };
    });
  }

  async createSubCategory(dto: CreateSubCategoryDto, ctx: AdminRequestContext) {
    if (dto.imageKey && !isValidCatalogMediaKey(dto.imageKey)) {
      throw new BadRequestException('Invalid catalogue image key.');
    }

    let created: any;
    try {
      created = await this.prisma.$transaction(async (tx) => {
        const category = await tx.category.findUnique({ where: { id: dto.categoryId } });
        if (!category) {
          throw new NotFoundException(`Category with ID "${dto.categoryId}" not found`);
        }

        if (dto.parentId) {
          const parentSub = await tx.subCategory.findUnique({ where: { id: dto.parentId } });
          if (!parentSub) throw new BadRequestException(`Parent subcategory "${dto.parentId}" not found.`);
          if (parentSub.categoryId !== dto.categoryId) {
            throw new BadRequestException('Parent subcategory must belong to the same category.');
          }
        }

        const subCategory = await tx.subCategory.create({
          data: {
            categoryId: dto.categoryId,
            name: dto.name.trim(),
            slug: dto.slug.trim().toLowerCase(),
            description: sanitizeOptionalText(dto.description) ?? null,
            image: sanitizeOptionalText(dto.image) ?? null,
            imageKey: sanitizeOptionalText(dto.imageKey) ?? null,
            icon: sanitizeOptionalText(dto.icon) ?? null,
            iconBg: sanitizeOptionalText(dto.iconBg) ?? null,
            iconColor: sanitizeOptionalText(dto.iconColor) ?? null,
            bgColor: sanitizeOptionalText(dto.bgColor) ?? null,
            vertical: sanitizeOptionalText(dto.vertical) ?? null,
            parentId: sanitizeOptionalText(dto.parentId) ?? null,
            displayOrder: dto.displayOrder ?? 0,
            isActive: dto.isActive ?? true,
            version: 1,
          },
          include: {
            category: { select: { id: true, name: true, slug: true, isActive: true } },
            _count: { select: { services: true } },
          },
        });

        await this.writeAuditInTx(tx, {
          ctx,
          action: 'ADMIN_SUBCATEGORY_CREATE',
          resourceType: 'SUBCATEGORY',
          resourceId: subCategory.id,
          details: {
            name: subCategory.name,
            slug: subCategory.slug,
            categoryId: subCategory.categoryId,
            isActive: subCategory.isActive,
            reason: dto.reason || null,
          },
        });
        return subCategory;
      });
    } catch (err) {
      mapPrismaCatalogError(err, 'SubCategory');
    }

    await this.catalogCache.invalidate({ entity: 'SUBCATEGORY', entityId: created.id });
    return created;
  }

  async updateSubCategory(id: string, dto: UpdateSubCategoryDto, ctx: AdminRequestContext) {
    if (dto.imageKey && !isValidCatalogMediaKey(dto.imageKey)) {
      throw new BadRequestException('Invalid catalogue image key.');
    }

    let oldImageKeyToCleanup: string | null = null;
    let updated: any;
    let affectedServiceIds: string[] = [];

    try {
      const txResult = await this.prisma.$transaction(async (tx) => {
        const existing = await tx.subCategory.findUnique({ where: { id } });
        if (!existing) {
          throw new NotFoundException(`SubCategory with ID "${id}" not found`);
        }

        this.assertConcurrency(existing, dto.expectedVersion, dto.expectedUpdatedAt, 'Subcategory');

        const targetCategoryId = dto.categoryId ?? existing.categoryId;
        if (dto.categoryId !== undefined) {
          const cat = await tx.category.findUnique({ where: { id: targetCategoryId } });
          if (!cat) throw new BadRequestException(`Category "${targetCategoryId}" not found.`);
        }

        if (dto.parentId !== undefined && dto.parentId !== null) {
          const allSubs = await tx.subCategory.findMany({
            select: { id: true, parentId: true, categoryId: true },
          });
          const subMap = new Map(allSubs.map((s) => [s.id, s]));
          const parentNode = subMap.get(dto.parentId);
          if (!parentNode) {
            throw new BadRequestException(`Parent subcategory "${dto.parentId}" not found.`);
          }
          if (parentNode.categoryId !== targetCategoryId) {
            throw new BadRequestException('Parent subcategory must belong to the same category.');
          }
          if (wouldCreateCycle(id, dto.parentId, subMap)) {
            throw new BadRequestException('Cannot assign a subcategory as a child of itself or its descendant.');
          }
        }

        const row = await tx.subCategory.update({
          where: { id },
          data: {
            ...(dto.categoryId !== undefined && { categoryId: dto.categoryId }),
            ...(dto.name !== undefined && { name: dto.name.trim() }),
            ...(dto.slug !== undefined && { slug: dto.slug.trim().toLowerCase() }),
            ...(dto.description !== undefined && { description: sanitizeOptionalText(dto.description) }),
            ...(dto.image !== undefined && { image: sanitizeOptionalText(dto.image) }),
            ...(dto.imageKey !== undefined && { imageKey: sanitizeOptionalText(dto.imageKey) }),
            ...(dto.icon !== undefined && { icon: sanitizeOptionalText(dto.icon) }),
            ...(dto.iconBg !== undefined && { iconBg: sanitizeOptionalText(dto.iconBg) }),
            ...(dto.iconColor !== undefined && { iconColor: sanitizeOptionalText(dto.iconColor) }),
            ...(dto.bgColor !== undefined && { bgColor: sanitizeOptionalText(dto.bgColor) }),
            ...(dto.vertical !== undefined && { vertical: sanitizeOptionalText(dto.vertical) }),
            ...(dto.parentId !== undefined && { parentId: sanitizeOptionalText(dto.parentId) }),
            ...(dto.displayOrder !== undefined && { displayOrder: dto.displayOrder }),
            ...(dto.isActive !== undefined && { isActive: dto.isActive }),
            version: { increment: 1 },
            updatedAt: new Date(),
          },
          include: {
            category: { select: { id: true, name: true, slug: true, isActive: true } },
            _count: { select: { services: true } },
          },
        });

        const diff = computeDiff(existing, row, [
          'categoryId',
          'name',
          'slug',
          'description',
          'image',
          'imageKey',
          'icon',
          'iconBg',
          'iconColor',
          'bgColor',
          'vertical',
          'parentId',
          'displayOrder',
          'isActive',
        ]);

        await this.writeAuditInTx(tx, {
          ctx,
          action: 'ADMIN_SUBCATEGORY_UPDATE',
          resourceType: 'SUBCATEGORY',
          resourceId: id,
          details: {
            changedFields: diff.changedFields,
            before: diff.beforeDiff,
            after: diff.afterDiff,
            reason: dto.reason || null,
            version: row.version,
          },
        });

        const shouldCleanupOldKey =
          dto.imageKey !== undefined &&
          existing.imageKey &&
          existing.imageKey !== row.imageKey;

        const svcs =
          dto.isActive !== undefined && dto.isActive !== existing.isActive
            ? await tx.service.findMany({ where: { subCategoryId: id }, select: { id: true } })
            : [];

        return {
          row,
          oldKey: shouldCleanupOldKey ? existing.imageKey : null,
          serviceIds: svcs.map((s) => s.id),
        };
      });

      updated = txResult.row;
      oldImageKeyToCleanup = txResult.oldKey;
      affectedServiceIds = txResult.serviceIds;
    } catch (err) {
      mapPrismaCatalogError(err, 'SubCategory');
    }

    await this.catalogCache.invalidate({
      entity: 'SUBCATEGORY',
      entityId: id,
      serviceIds: affectedServiceIds,
    });

    if (affectedServiceIds.length > 0) {
      const customerIds = await this.getAffectedCartCustomerIds(affectedServiceIds);
      await this.catalogCache.invalidateAffectedCarts(customerIds);
    }

    if (oldImageKeyToCleanup) {
      void this.catalogMedia.cleanupUnreferencedKey(oldImageKeyToCleanup);
    }

    return updated;
  }

  // ── Services ────────────────────────────────────────────────────────────────

  async getServices(query: AdminServicesQueryDto) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
    const skip = (page - 1) * limit;

    const where: Prisma.ServiceWhereInput = {};
    const andConditions: Prisma.ServiceWhereInput[] = [];

    if (query.categoryId && query.categoryId !== 'ALL') {
      where.categoryId = query.categoryId;
    }
    if (query.subCategoryId && query.subCategoryId !== 'ALL') {
      where.subCategoryId = query.subCategoryId;
    }
    if (query.parentId) {
      where.parentId = query.parentId === 'null' ? null : query.parentId;
    }
    if (query.isPopular === 'true') {
      where.isPopular = true;
    } else if (query.isPopular === 'false') {
      where.isPopular = false;
    }

    if (query.isActive === 'true') {
      where.isActive = true;
    } else if (query.isActive === 'false') {
      where.isActive = false;
    }

    if (query.availability === 'live') {
      where.isActive = true;
      andConditions.push({
        Category: { isActive: true },
        OR: [{ subCategoryId: null }, { subCategory: { isActive: true } }],
      });
      andConditions.push({
        OR: [{ parentId: null }, { parent: { isActive: true } }],
      });
    } else if (query.availability === 'paused') {
      where.isActive = false;
    } else if (query.availability === 'blocked') {
      where.isActive = true;
      andConditions.push({
        OR: [
          { Category: { isActive: false } },
          { Category: { parent: { isActive: false } } },
          { subCategory: { isActive: false } },
          { subCategory: { parent: { isActive: false } } },
          { parent: { isActive: false } },
        ],
      });
    }

    if (query.search && query.search.trim().length > 0) {
      const s = query.search.trim();
      andConditions.push({
        OR: [
          { title: { contains: s, mode: 'insensitive' } },
          { description: { contains: s, mode: 'insensitive' } },
          { tag: { contains: s, mode: 'insensitive' } },
        ],
      });
    }

    if (andConditions.length > 0) {
      where.AND = andConditions;
    }

    const sortDir: Prisma.SortOrder = query.sortOrder === 'asc' ? 'asc' : 'desc';
    let orderBy: Prisma.ServiceOrderByWithRelationInput[];
    switch (query.sortBy) {
      case 'price':
        orderBy = [{ price: query.sortOrder === 'desc' ? 'desc' : 'asc' }, { id: 'asc' }];
        break;
      case 'title':
        orderBy = [{ title: query.sortOrder === 'desc' ? 'desc' : 'asc' }, { id: 'asc' }];
        break;
      case 'createdAt':
        orderBy = [{ createdAt: sortDir }, { id: 'asc' }];
        break;
      case 'updatedAt':
      default:
        orderBy = [{ updatedAt: sortDir }, { id: 'asc' }];
        break;
    }

    const baseScopeWhere: Prisma.ServiceWhereInput = {
      ...(query.categoryId && query.categoryId !== 'ALL' ? { categoryId: query.categoryId } : {}),
      ...(query.subCategoryId && query.subCategoryId !== 'ALL'
        ? { subCategoryId: query.subCategoryId }
        : {}),
    };

    const [
      { categoryMap, subCategoryMap, serviceParentMap },
      total,
      rawItems,
      scopeTotal,
      scopeActive,
      scopePopular,
      scopeBlocked,
    ] = await Promise.all([
      this.loadHierarchyMaps(),
      this.prisma.service.count({ where }),
      this.prisma.service.findMany({
        where,
        skip,
        take: limit,
        orderBy,
        select: {
          id: true,
          categoryId: true,
          subCategoryId: true,
          parentId: true,
          title: true,
          description: true,
          price: true,
          discountPrice: true,
          duration: true,
          image: true,
          imageKey: true,
          rating: true,
          reviewCount: true,
          isActive: true,
          isPopular: true,
          tag: true,
          tagBg: true,
          tagColor: true,
          version: true,
          createdAt: true,
          updatedAt: true,
          Category: { select: { id: true, name: true, slug: true, isActive: true, parentId: true } },
          subCategory: { select: { id: true, name: true, slug: true, isActive: true, parentId: true } },
          parent: { select: { id: true, title: true, isActive: true } },
          _count: { select: { bookingItems: true, reviews: true, subServices: true } },
        },
      }),
      this.prisma.service.count({ where: baseScopeWhere }),
      this.prisma.service.count({ where: { ...baseScopeWhere, isActive: true } }),
      this.prisma.service.count({ where: { ...baseScopeWhere, isPopular: true } }),
      this.prisma.service.count({
        where: {
          ...baseScopeWhere,
          isActive: true,
          OR: [
            { Category: { isActive: false } },
            { Category: { parent: { isActive: false } } },
            { subCategory: { isActive: false } },
            { subCategory: { parent: { isActive: false } } },
            { parent: { isActive: false } },
          ],
        },
      }),
    ]);

    const items = rawItems.map((item) =>
      this.enrichServiceForAdmin(item, categoryMap, subCategoryMap, serviceParentMap),
    );

    return {
      items,
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      summary: {
        total: scopeTotal,
        active: scopeActive,
        inactive: Math.max(0, scopeTotal - scopeActive),
        effectivelyUnavailable: scopeBlocked,
        popular: scopePopular,
      },
    };
  }

  async getServiceById(id: string) {
    const [{ categoryMap, subCategoryMap, serviceParentMap }, service, activeBookings, activeWorkOrders] =
      await Promise.all([
        this.loadHierarchyMaps(),
        this.prisma.service.findUnique({
          where: { id },
          include: {
            Category: { select: { id: true, name: true, slug: true, isActive: true, parentId: true } },
            subCategory: { select: { id: true, name: true, slug: true, isActive: true, categoryId: true, parentId: true } },
            parent: { select: { id: true, title: true, categoryId: true, isActive: true } },
            subServices: {
              select: { id: true, title: true, price: true, discountPrice: true, duration: true, isActive: true },
              orderBy: [{ price: 'asc' }, { id: 'asc' }],
            },
            _count: { select: { bookingItems: true, reviews: true, subServices: true } },
          },
        }),
        this.prisma.bookingItem.count({
          where: {
            serviceId: id,
            status: { in: [...ACTIVE_BOOKING_STATUSES] },
          },
        }),
        this.prisma.b2bWorkOrder.count({
          where: {
            serviceId: id,
            status: { notIn: [...TERMINAL_B2B_WO_STATUSES] },
          },
        }),
      ]);

    if (!service) {
      throw new NotFoundException(`Service with ID "${id}" not found`);
    }

    return {
      ...this.enrichServiceForAdmin(service, categoryMap, subCategoryMap, serviceParentMap),
      activeBookingCount: activeBookings,
      activeB2bWorkOrderCount: activeWorkOrders,
    };
  }

  async getServiceHistory(id: string, page = 1, limit = 25) {
    const exists = await this.prisma.service.findUnique({ where: { id }, select: { id: true } });
    if (!exists) {
      throw new NotFoundException(`Service with ID "${id}" not found`);
    }

    const safePage = Math.max(1, Number(page) || 1);
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 25));
    const skip = (safePage - 1) * safeLimit;

    const where: Prisma.AuditLogWhereInput = {
      resourceType: 'SERVICE',
      resourceId: id,
    };

    const [total, items] = await Promise.all([
      this.prisma.auditLog.count({ where }),
      this.prisma.auditLog.findMany({
        where,
        skip,
        take: safeLimit,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        include: {
          user: { select: { id: true, name: true, phone: true, email: true, role: true } },
        },
      }),
    ]);

    return {
      items,
      total,
      page: safePage,
      limit: safeLimit,
      totalPages: Math.max(1, Math.ceil(total / safeLimit)),
    };
  }

  async createService(dto: CreateServiceDto, ctx: AdminRequestContext) {
    const validatedPricing = validatePricePair(dto.price, dto.discountPrice ?? null);
    if (dto.imageKey && !isValidCatalogMediaKey(dto.imageKey)) {
      throw new BadRequestException('Invalid catalogue image key.');
    }

    let created: any;
    try {
      created = await this.prisma.$transaction(async (tx) => {
        const category = await tx.category.findUnique({ where: { id: dto.categoryId } });
        if (!category) {
          throw new BadRequestException(`Category "${dto.categoryId}" not found.`);
        }

        const subCategoryId = sanitizeOptionalText(dto.subCategoryId) ?? null;
        if (subCategoryId) {
          const sub = await tx.subCategory.findUnique({ where: { id: subCategoryId } });
          if (!sub) {
            throw new BadRequestException(`Subcategory "${subCategoryId}" not found.`);
          }
          if (sub.categoryId !== dto.categoryId) {
            throw new BadRequestException('Selected subcategory does not belong to the selected category.');
          }
        }

        const parentId = sanitizeOptionalText(dto.parentId) ?? null;
        if (parentId) {
          const parent = await tx.service.findUnique({ where: { id: parentId } });
          if (!parent) {
            throw new BadRequestException(`Parent service "${parentId}" not found.`);
          }
          if (parent.categoryId !== dto.categoryId) {
            throw new BadRequestException('Parent service must belong to the same category.');
          }
        }

        const service = await tx.service.create({
          data: {
            categoryId: dto.categoryId,
            subCategoryId,
            parentId,
            title: dto.title.trim(),
            description: dto.description.trim(),
            price: validatedPricing.price,
            discountPrice: validatedPricing.discountPrice,
            duration: (dto.duration || '45 mins').trim(),
            features: sanitizeFeatures(dto.features) ?? [],
            isActive: dto.isActive ?? true,
            isPopular: dto.isPopular ?? false,
            image: sanitizeOptionalText(dto.image) ?? null,
            imageKey: sanitizeOptionalText(dto.imageKey) ?? null,
            tag: sanitizeOptionalText(dto.tag) ?? null,
            tagBg: sanitizeOptionalText(dto.tagBg) ?? null,
            tagColor: sanitizeOptionalText(dto.tagColor) ?? null,
            iconBg: sanitizeOptionalText(dto.iconBg) ?? null,
            iconColor: sanitizeOptionalText(dto.iconColor) ?? null,
            svgType: sanitizeOptionalText(dto.svgType) ?? null,
            version: 1,
          },
          include: {
            Category: { select: { id: true, name: true, slug: true, isActive: true, parentId: true } },
            subCategory: { select: { id: true, name: true, slug: true, isActive: true, parentId: true } },
            parent: { select: { id: true, title: true, isActive: true } },
            _count: { select: { bookingItems: true, reviews: true, subServices: true } },
          },
        });

        await this.writeAuditInTx(tx, {
          ctx,
          action: 'ADMIN_SERVICE_CREATE',
          resourceType: 'SERVICE',
          resourceId: service.id,
          details: {
            title: service.title,
            categoryId: service.categoryId,
            subCategoryId: service.subCategoryId,
            price: service.price,
            discountPrice: service.discountPrice,
            isActive: service.isActive,
            reason: dto.reason || null,
          },
        });

        return service;
      });
    } catch (err) {
      mapPrismaCatalogError(err, 'Service');
    }

    await this.catalogCache.invalidate({ entity: 'SERVICE', entityId: created.id });
    const { categoryMap, subCategoryMap, serviceParentMap } = await this.loadHierarchyMaps();
    return this.enrichServiceForAdmin(created, categoryMap, subCategoryMap, serviceParentMap);
  }

  async updateService(id: string, dto: UpdateServiceDto, ctx: AdminRequestContext) {
    if (dto.imageKey && !isValidCatalogMediaKey(dto.imageKey)) {
      throw new BadRequestException('Invalid catalogue image key.');
    }

    let oldImageKeyToCleanup: string | null = null;
    let updated: any;
    let childIds: string[] = [];
    let shouldInvalidateCarts = false;

    try {
      const txResult = await this.prisma.$transaction(async (tx) => {
        const existing = await tx.service.findUnique({ where: { id } });
        if (!existing) {
          throw new NotFoundException(`Service with ID "${id}" not found`);
        }

        this.assertConcurrency(existing, dto.expectedVersion, dto.expectedUpdatedAt, 'Service');

        const mergedPrice = dto.price !== undefined ? dto.price : existing.price;
        const mergedDiscountPrice =
          dto.discountPrice !== undefined ? dto.discountPrice : existing.discountPrice;
        const validatedPricing = validatePricePair(mergedPrice, mergedDiscountPrice);

        const targetCategoryId = dto.categoryId ?? existing.categoryId;
        const targetSubCategoryId =
          dto.subCategoryId !== undefined
            ? sanitizeOptionalText(dto.subCategoryId) ?? null
            : existing.subCategoryId;
        const targetParentId =
          dto.parentId !== undefined
            ? sanitizeOptionalText(dto.parentId) ?? null
            : existing.parentId;

        if (dto.categoryId !== undefined && dto.categoryId !== existing.categoryId) {
          const cat = await tx.category.findUnique({ where: { id: targetCategoryId } });
          if (!cat) {
            throw new BadRequestException(`Category "${targetCategoryId}" not found.`);
          }

          // Protect active retail bookings and B2B work orders from mid-flight skill/parts scope shift
          const [activeBookings, activeWorkOrders] = await Promise.all([
            tx.bookingItem.count({
              where: {
                serviceId: id,
                status: { in: [...ACTIVE_BOOKING_STATUSES] },
              },
            }),
            tx.b2bWorkOrder.count({
              where: {
                serviceId: id,
                status: { notIn: [...TERMINAL_B2B_WO_STATUSES] },
              },
            }),
          ]);

          if (activeBookings > 0 || activeWorkOrders > 0) {
            throw new ConflictException({
              errorCode: 'ACTIVE_JOBS_CATEGORY_MOVE_BLOCKED',
              message: `Cannot move service to a different category while ${activeBookings} active booking(s) and ${activeWorkOrders} active B2B work order(s) are in progress.`,
              activeBookings,
              activeWorkOrders,
            });
          }
        }

        if (targetSubCategoryId) {
          const sub = await tx.subCategory.findUnique({ where: { id: targetSubCategoryId } });
          if (!sub) {
            throw new BadRequestException(`Subcategory "${targetSubCategoryId}" not found.`);
          }
          if (sub.categoryId !== targetCategoryId) {
            throw new BadRequestException(
              'Selected subcategory does not belong to the selected category.',
            );
          }
        }

        if (targetParentId) {
          const allSvcs = await tx.service.findMany({
            where: {
              OR: [{ id: targetParentId }, { parentId: { not: null } }],
            },
            select: { id: true, parentId: true, categoryId: true },
          });
          const parentMap = new Map(allSvcs.map((s) => [s.id, s]));
          const parentNode = parentMap.get(targetParentId);
          if (!parentNode) {
            throw new BadRequestException(`Parent service "${targetParentId}" not found.`);
          }
          if (parentNode.categoryId !== targetCategoryId) {
            throw new BadRequestException('Parent service must belong to the same category.');
          }
          if (wouldCreateCycle(id, targetParentId, parentMap)) {
            throw new BadRequestException(
              'Cannot assign a service as a variant of itself or its descendant.',
            );
          }
        }

        const updateData: Prisma.ServiceUncheckedUpdateInput = {
          ...(dto.categoryId !== undefined && { categoryId: targetCategoryId }),
          ...(dto.subCategoryId !== undefined && { subCategoryId: targetSubCategoryId }),
          ...(dto.parentId !== undefined && { parentId: targetParentId }),
          ...(dto.title !== undefined && { title: dto.title.trim() }),
          ...(dto.description !== undefined && { description: dto.description.trim() }),
          ...(dto.price !== undefined && { price: validatedPricing.price }),
          ...(dto.discountPrice !== undefined && { discountPrice: validatedPricing.discountPrice }),
          ...(dto.duration !== undefined && { duration: dto.duration.trim() }),
          ...(dto.features !== undefined && { features: sanitizeFeatures(dto.features) }),
          ...(dto.isActive !== undefined && { isActive: dto.isActive }),
          ...(dto.isPopular !== undefined && { isPopular: dto.isPopular }),
          ...(dto.image !== undefined && { image: sanitizeOptionalText(dto.image) }),
          ...(dto.imageKey !== undefined && { imageKey: sanitizeOptionalText(dto.imageKey) }),
          ...(dto.tag !== undefined && { tag: sanitizeOptionalText(dto.tag) }),
          ...(dto.tagBg !== undefined && { tagBg: sanitizeOptionalText(dto.tagBg) }),
          ...(dto.tagColor !== undefined && { tagColor: sanitizeOptionalText(dto.tagColor) }),
          ...(dto.iconBg !== undefined && { iconBg: sanitizeOptionalText(dto.iconBg) }),
          ...(dto.iconColor !== undefined && { iconColor: sanitizeOptionalText(dto.iconColor) }),
          ...(dto.svgType !== undefined && { svgType: sanitizeOptionalText(dto.svgType) }),
          version: { increment: 1 },
          updatedAt: new Date(),
        };

        const row = await tx.service.update({
          where: { id },
          data: updateData,
          include: {
            Category: { select: { id: true, name: true, slug: true, isActive: true, parentId: true } },
            subCategory: { select: { id: true, name: true, slug: true, isActive: true, parentId: true } },
            parent: { select: { id: true, title: true, isActive: true } },
            subServices: {
              select: { id: true, title: true, price: true, discountPrice: true, duration: true, isActive: true },
              orderBy: [{ price: 'asc' }, { id: 'asc' }],
            },
            _count: { select: { bookingItems: true, reviews: true, subServices: true } },
          },
        });

        // Do NOT destructively overwrite child `isActive` values!
        // Effective availability blocks descendants while parent is paused,
        // and preserves manually paused children when parent is resumed.
        const children = await tx.service.findMany({
          where: { parentId: id },
          select: { id: true },
        });

        const diff = computeDiff(existing, row, [
          'categoryId',
          'subCategoryId',
          'parentId',
          'title',
          'description',
          'price',
          'discountPrice',
          'duration',
          'features',
          'isActive',
          'isPopular',
          'image',
          'imageKey',
          'tag',
          'tagBg',
          'tagColor',
          'iconBg',
          'iconColor',
          'svgType',
        ]);

        await this.writeAuditInTx(tx, {
          ctx,
          action: 'ADMIN_SERVICE_UPDATE',
          resourceType: 'SERVICE',
          resourceId: id,
          details: {
            changedFields: diff.changedFields,
            before: diff.beforeDiff,
            after: diff.afterDiff,
            reason: dto.reason || null,
            version: row.version,
            descendantCount: children.length,
          },
        });

        const shouldCleanupOldKey =
          dto.imageKey !== undefined &&
          existing.imageKey &&
          existing.imageKey !== row.imageKey;

        const priceOrStatusChanged = diff.changedFields.some((f) =>
          ['price', 'discountPrice', 'isActive', 'categoryId', 'subCategoryId', 'parentId'].includes(f),
        );

        return {
          row,
          oldKey: shouldCleanupOldKey ? existing.imageKey : null,
          childIds: children.map((c) => c.id),
          priceOrStatusChanged,
        };
      });

      updated = txResult.row;
      oldImageKeyToCleanup = txResult.oldKey;
      childIds = txResult.childIds;
      shouldInvalidateCarts = txResult.priceOrStatusChanged;
    } catch (err) {
      mapPrismaCatalogError(err, 'Service');
    }

    const affectedIds = [id, ...childIds];
    await this.catalogCache.invalidate({
      entity: 'SERVICE',
      entityId: id,
      serviceIds: affectedIds,
    });

    if (shouldInvalidateCarts) {
      const customerIds = await this.getAffectedCartCustomerIds(affectedIds);
      await this.catalogCache.invalidateAffectedCarts(customerIds);
    }

    if (oldImageKeyToCleanup) {
      void this.catalogMedia.cleanupUnreferencedKey(oldImageKeyToCleanup);
    }

    const { categoryMap, subCategoryMap, serviceParentMap } = await this.loadHierarchyMaps();
    return this.enrichServiceForAdmin(updated, categoryMap, subCategoryMap, serviceParentMap);
  }

  async deleteService(id: string, ctx: AdminRequestContext, reason?: string) {
    let childIds: string[] = [];
    await this.prisma.$transaction(async (tx) => {
      const existing = await tx.service.findUnique({ where: { id } });
      if (!existing) {
        throw new NotFoundException(`Service with ID "${id}" not found`);
      }

      const row = await tx.service.update({
        where: { id },
        data: { isActive: false, version: { increment: 1 }, updatedAt: new Date() },
      });

      const children = await tx.service.findMany({
        where: { parentId: id },
        select: { id: true },
      });
      childIds = children.map((c) => c.id);

      await this.writeAuditInTx(tx, {
        ctx,
        action: 'ADMIN_SERVICE_DEACTIVATE',
        resourceType: 'SERVICE',
        resourceId: id,
        details: {
          title: existing.title,
          changedFields: existing.isActive ? ['isActive'] : [],
          before: { isActive: existing.isActive },
          after: { isActive: false },
          version: row.version,
          descendantCount: childIds.length,
          reason: reason || null,
        },
      });
    });

    const affectedIds = [id, ...childIds];
    await this.catalogCache.invalidate({
      entity: 'SERVICE',
      entityId: id,
      serviceIds: affectedIds,
    });

    const customerIds = await this.getAffectedCartCustomerIds(affectedIds);
    await this.catalogCache.invalidateAffectedCarts(customerIds);

    return {
      success: true,
      message: 'Service successfully paused. Existing bookings remain intact.',
    };
  }
}
