import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { B2bActor } from '../b2b.decorators';

/**
 * Service catalog as a business sees it.
 *
 * Businesses order appliance work only: the categories are an allowlist over
 * the shared retail catalog (same rows, images and services). Every response
 * is price-free: business pricing comes from the contract, never from retail
 * prices.
 */
export const B2B_CATALOG_CATEGORY_SLUGS = [
  'ac-repair',
  'refrigerator',
  'geyser-repair',
  'washing-machine',
] as const;

/** Short labels for the portal; the catalog's own names say "Repair". */
const LABELS: Record<string, string> = {
  'ac-repair': 'AC',
  refrigerator: 'Refrigerator',
  'geyser-repair': 'Geyser',
  'washing-machine': 'Washing machine',
};

export interface B2bCatalogCategory {
  id: string;
  slug: string;
  name: string;
  image: string | null;
  description: string | null;
  serviceCount: number;
}

export interface B2bCatalogService {
  id: string;
  categoryId: string;
  title: string;
  description: string;
  image: string | null;
  duration: string;
  features: string[];
  subCategory: string | null;
  /** Variants under this service (e.g. by capacity or type). */
  optionCount: number;
}

const MAX_LIMIT = 30;
const DEFAULT_LIMIT = 12;

import { buildEffectiveServiceWhere } from '../../catalog/catalog-availability.util';

/** Only top-level, effectively available services are orderable. */
const LIVE_SERVICE = { ...buildEffectiveServiceWhere(), parentId: null } as const;

function encodeCursor(v: { t: string; id: string }): string {
  return Buffer.from(JSON.stringify(v)).toString('base64url');
}

function decodeCursor(raw?: string): { t: string; id: string } | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (typeof v?.t === 'string' && typeof v?.id === 'string') return v;
  } catch {
    /* fall through */
  }
  throw new BadRequestException({
    message: 'Invalid cursor.',
    field: 'cursor',
  });
}

@Injectable()
export class B2bCatalogQueryService {
  constructor(private readonly prisma: PrismaService) {}

  /** The four appliance categories, in a fixed order, with live service counts. */
  async listCategories(
    actor: B2bActor,
    branchId: string,
  ): Promise<B2bCatalogCategory[]> {
    await this.assertBranchUsable(actor, branchId);
    const rows = await this.prisma.category.findMany({
      where: { slug: { in: [...B2B_CATALOG_CATEGORY_SLUGS] }, isActive: true },
      select: {
        id: true,
        slug: true,
        name: true,
        image: true,
        description: true,
        _count: { select: { Service: { where: LIVE_SERVICE } } },
      },
    });
    const order = new Map<string, number>(
      B2B_CATALOG_CATEGORY_SLUGS.map((s, i) => [s, i]),
    );
    return rows
      .sort((a, b) => (order.get(a.slug) ?? 99) - (order.get(b.slug) ?? 99))
      .map((c) => ({
        id: c.id,
        slug: c.slug,
        name: LABELS[c.slug] ?? c.name,
        image: c.image ?? null,
        description: c.description ?? null,
        serviceCount: c._count.Service,
      }));
  }

  /**
   * Services of one allowed category, A→Z, keyset-paged so each scroll batch
   * is a cheap index range and never repeats or skips rows.
   */
  async listServices(
    actor: B2bActor,
    params: {
      branchId: string;
      category: string;
      cursor?: string;
      limit?: number;
    },
  ): Promise<{
    items: B2bCatalogService[];
    nextCursor: string | null;
    total: number;
  }> {
    await this.assertBranchUsable(actor, params.branchId);
    const slug = String(params.category ?? '')
      .trim()
      .toLowerCase();
    if (!(B2B_CATALOG_CATEGORY_SLUGS as readonly string[]).includes(slug)) {
      throw new NotFoundException(
        'This service category is not available for businesses.',
      );
    }
    const category = await this.prisma.category.findFirst({
      where: { slug, isActive: true },
      select: { id: true },
    });
    if (!category) throw new NotFoundException('Service category not found.');

    const limit = Math.min(
      MAX_LIMIT,
      Math.max(1, Number(params.limit) || DEFAULT_LIMIT),
    );
    const after = decodeCursor(params.cursor);
    const base = { categoryId: category.id, ...LIVE_SERVICE };

    const [total, rows] = await Promise.all([
      this.prisma.service.count({ where: base }),
      this.prisma.service.findMany({
        where: after
          ? {
              ...base,
              OR: [
                { title: { gt: after.t } },
                { title: after.t, id: { gt: after.id } },
              ],
            }
          : base,
        orderBy: [{ title: 'asc' }, { id: 'asc' }],
        take: limit + 1,
        select: {
          id: true,
          categoryId: true,
          title: true,
          description: true,
          image: true,
          duration: true,
          features: true,
          subCategory: { select: { name: true } },
          _count: { select: { subServices: { where: { isActive: true } } } },
        },
      }),
    ]);

    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map((s) => ({
        id: s.id,
        categoryId: s.categoryId,
        title: s.title,
        description: s.description,
        image: s.image ?? null,
        duration: s.duration,
        features: s.features ?? [],
        subCategory: s.subCategory?.name ?? null,
        optionCount: s._count.subServices,
      })),
      nextCursor:
        rows.length > limit && last
          ? encodeCursor({ t: last.title, id: last.id })
          : null,
      total,
    };
  }

  /**
   * The member must hold a live grant to the branch, and the branch must be
   * verified by Mubryx and active (requests in review cannot order work).
   */
  private async assertBranchUsable(actor: B2bActor, branchId: string) {
    const id = String(branchId ?? '').trim();
    if (!id) {
      throw new BadRequestException({
        message: 'Choose a branch.',
        field: 'branchId',
      });
    }
    if (!actor.branchIds.includes(id)) {
      throw new ForbiddenException('You do not have access to this branch.');
    }
    const branch = await this.prisma.b2bBranch.findFirst({
      where: { id, organizationId: actor.organizationId },
      select: { status: true, isActive: true },
    });
    if (!branch)
      throw new ForbiddenException('You do not have access to this branch.');
    if (branch.status !== 'APPROVED' || !branch.isActive) {
      throw new ForbiddenException(
        'This branch is not verified yet. Services can be requested once Mubryx verifies it.',
      );
    }
  }
}
