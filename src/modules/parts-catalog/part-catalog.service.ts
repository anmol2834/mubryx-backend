/**
 * The one catalogue lookup used by retail bookings and B2B work orders.
 *
 * A job's scope is its service's category (plus that category's parents) and
 * optional subcategory. Eligible entries are active, not retired, and mapped
 * to that category either category-wide or for exactly that subcategory.
 * Restricted entries (e.g. VRV/VRF-only) never appear when the job has no or
 * another subcategory, and nothing is ever matched across categories: there
 * is no fallback to the whole catalogue.
 *
 * Domain services own the writes; this service only answers "what may this
 * job use" and "may this job use that entry".
 */
import { HttpStatus, Injectable, Logger, type OnModuleInit } from '@nestjs/common';

import type { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { usageError } from './part-usage.util';

export type PartChannel = 'RETAIL' | 'B2B';

export interface PartScope {
  available: boolean;
  /** Why parts cannot be listed (category missing). */
  reason?: string;
  categoryIds: string[];
  categoryName: string | null;
  categorySlug: string | null;
  subCategoryId: string | null;
  subCategoryName: string | null;
  serviceTitle: string;
}

export interface CatalogEntry {
  id: string;
  kind: 'SKU' | 'FAMILY' | 'VARIANT';
  name: string;
  partCode: string;
  familyName: string | null;
  unit: string;
  aliases: string[];
  oemNumbers: string[];
  subsystem: string | null;
  itemKind: string | null;
  applicableDesign: string | null;
  selectionChecks: string | null;
  /** Subcategory slug when the entry is limited to one (e.g. vrv-ac). */
  restrictedTo: string | null;
  approvalState: 'DRAFT' | 'APPROVED' | 'RETIRED';
  /** RECORD = a confirmed, billable line; REQUEST_VERIFICATION = recorded for review, never billed until confirmed. */
  action: 'RECORD' | 'REQUEST_VERIFICATION';
  /** Retail only: authorised price per unit in ₹ when the entry can be charged. */
  price: number | null;
}

export interface ResolvedPart {
  entry: CatalogEntry;
  confirm: boolean;
  /** Retail charge per unit in ₹ (null unless confirmable). */
  unitPrice: number | null;
}

const MAX_LIMIT = 50;

const ENTRY_SELECT = {
  id: true,
  kind: true,
  name: true,
  partCode: true,
  unit: true,
  aliases: true,
  oemNumbers: true,
  subsystem: true,
  itemKind: true,
  applicableDesign: true,
  selectionChecks: true,
  approvalState: true,
  isActive: true,
  familyId: true,
  sellingPricePaise: true,
  family: { select: { name: true } },
  categoryMaps: { select: { categoryId: true, scopeKey: true, subCategory: { select: { slug: true } } } },
} satisfies Prisma.PartMasterSelect;

type EntryRow = Prisma.PartMasterGetPayload<{ select: typeof ENTRY_SELECT }>;

/** Shown to technicians when the server has no catalogue at all (import not run). */
export const CATALOGUE_NOT_LOADED =
  'The spare-parts list is not loaded on the server yet. Type the part name below; Mubryx checks it before billing.';

@Injectable()
export class PartCatalogService implements OnModuleInit {
  private readonly logger = new Logger(PartCatalogService.name);
  /** Once the catalogue has entries it stays loaded; until then it is re-checked. */
  private loaded = false;
  private lastWarnAt = 0;

  constructor(private readonly prisma: PrismaService) {}

  async onModuleInit() {
    try {
      if (!(await this.catalogueLoaded())) this.warnNotLoaded();
    } catch {
      /* the database may not be up yet; checked again on first use */
    }
  }

  /** True when any catalogue entry is placed in any category. */
  async catalogueLoaded(): Promise<boolean> {
    if (this.loaded) return true;
    const any = await this.prisma.partCategoryMap.findFirst({ select: { id: true } });
    this.loaded = Boolean(any);
    return this.loaded;
  }

  private warnNotLoaded() {
    if (Date.now() - this.lastWarnAt < 10 * 60_000) return;
    this.lastWarnAt = Date.now();
    this.logger.warn(
      'Parts catalogue is empty: technicians cannot pick parts. Run `npm run parts:import` (dry run), then `npm run parts:import -- --apply`.',
    );
  }

  /** Scope of a job from its service (B2B/retail may pass snapshotted category/subcategory IDs). */
  async scopeForService(
    serviceId: string | null | undefined,
    fallback: {
      categoryId?: string | null;
      subCategoryId?: string | null;
      categorySlug?: string | null;
      title?: string | null;
    } = {},
  ): Promise<PartScope> {
    const service = serviceId
      ? await this.prisma.service.findUnique({
          where: { id: serviceId },
          select: {
            title: true,
            categoryId: true,
            subCategory: { select: { id: true, name: true, categoryId: true } },
          },
        })
      : null;
    let categoryId = fallback.categoryId ?? service?.categoryId ?? null;
    if (!categoryId && fallback.categorySlug) {
      const c = await this.prisma.category.findUnique({ where: { slug: fallback.categorySlug }, select: { id: true } });
      categoryId = c?.id ?? null;
    }
    const title = service?.title ?? fallback.title ?? 'This service';
    if (!categoryId) {
      return {
        available: false,
        reason: 'This service has no category, so its parts cannot be listed. Ask Mubryx support to fix the service.',
        categoryIds: [],
        categoryName: null,
        categorySlug: null,
        subCategoryId: null,
        subCategoryName: null,
        serviceTitle: title,
      };
    }
    // The category and its parents (a part listed for "AC" fits its child categories).
    const chain: { id: string; name: string; slug: string }[] = [];
    let next: string | null = categoryId;
    for (let i = 0; next && i < 6 && !chain.some((c) => c.id === next); i++) {
      const c: { id: string; name: string; slug: string; parentId: string | null } | null =
        await this.prisma.category.findUnique({
          where: { id: next },
          select: { id: true, name: true, slug: true, parentId: true },
        });
      if (!c) break;
      chain.push(c);
      next = c.parentId;
    }
    const sub = fallback.subCategoryId
      ? await this.prisma.subCategory.findUnique({
          where: { id: fallback.subCategoryId },
          select: { id: true, name: true, categoryId: true },
        })
      : service?.subCategory;
    const subOk = sub && chain.some((c) => c.id === sub.categoryId);
    // An empty catalogue would look like "no parts for this service": say what is wrong instead.
    const loaded = chain.length > 0 && (await this.catalogueLoaded());
    if (chain.length && !loaded) this.warnNotLoaded();
    return {
      available: loaded,
      reason: !chain.length ? 'The service category no longer exists.' : loaded ? undefined : CATALOGUE_NOT_LOADED,
      categoryIds: chain.map((c) => c.id),
      categoryName: chain[0]?.name ?? null,
      categorySlug: chain[0]?.slug ?? null,
      subCategoryId: subOk ? sub.id : null,
      subCategoryName: subOk ? sub.name : null,
      serviceTitle: title,
    };
  }

  private isVrvServiceTitle(title: string | null | undefined): boolean {
    return /\b(vrv|vrf)\b/i.test(title || '');
  }

  private eligibleWhere(scope: PartScope): Prisma.PartMasterWhereInput {
    const mapWhere: Prisma.PartCategoryMapWhereInput = {
      categoryId: { in: scope.categoryIds },
      OR: [{ scopeKey: '*' }, ...(scope.subCategoryId ? [{ subCategoryId: scope.subCategoryId }] : [])],
    };
    const isVrvService = this.isVrvServiceTitle(scope.serviceTitle);
    const vrvGuard: Prisma.PartMasterWhereInput[] = isVrvService
      ? []
      : [
          {
            OR: [
              { applicableDesign: null },
              { NOT: { applicableDesign: { contains: 'vrv-ac', mode: 'insensitive' } } },
            ],
          },
        ];
    return {
      isActive: true,
      approvalState: { not: 'RETIRED' },
      AND: [
        {
          OR: [
            { categoryMaps: { some: mapWhere } },
            // An approved variant inherits its family's applicability.
            { kind: 'VARIANT', family: { is: { isActive: true, categoryMaps: { some: mapWhere } } } },
          ],
        },
        ...vrvGuard,
      ],
    };
  }

  private toEntry(p: EntryRow, channel: PartChannel): CatalogEntry {
    const hasFitment = p.oemNumbers.length > 0;
    const placed = p.kind === 'SKU' ? p.categoryMaps.length > 0 : Boolean(p.familyId);
    const approved = p.kind !== 'FAMILY' && p.approvalState === 'APPROVED' && p.isActive && placed && hasFitment;
    const priced = (p.sellingPricePaise ?? 0) > 0;
    const confirm = approved && (channel === 'B2B' || priced);
    const restricted = p.categoryMaps.find((m) => m.scopeKey !== '*');
    const vrvRestricted =
      restricted?.subCategory?.slug ??
      (p.applicableDesign?.toLowerCase().includes('vrv-ac') ? 'vrv-ac' : null);
    return {
      id: p.id,
      kind: p.kind,
      name: p.name,
      partCode: p.partCode,
      familyName: p.family?.name ?? null,
      unit: p.unit,
      aliases: p.aliases,
      oemNumbers: p.oemNumbers,
      subsystem: p.subsystem,
      itemKind: p.itemKind,
      applicableDesign: p.applicableDesign,
      selectionChecks: p.selectionChecks,
      restrictedTo: vrvRestricted,
      approvalState: p.approvalState,
      action: confirm ? 'RECORD' : 'REQUEST_VERIFICATION',
      price: channel === 'RETAIL' && confirm ? (p.sellingPricePaise as number) / 100 : null,
    };
  }

  /** Search inside the job's eligible set: name, alias, part code, verified OEM number. */
  async search(
    scope: PartScope,
    opts: { q?: string; cursor?: string; limit?: number; channel: PartChannel },
  ): Promise<{ items: CatalogEntry[]; nextCursor: string | null }> {
    if (!scope.available) return { items: [], nextCursor: null };
    const limit = Math.min(Math.max(Number(opts.limit) || 30, 1), MAX_LIMIT);
    const tokens = (opts.q ?? '')
      .toLowerCase()
      .split(/\s+/)
      .map((t) => t.trim().slice(0, 40))
      .filter(Boolean)
      .slice(0, 6);
    const where: Prisma.PartMasterWhereInput = {
      AND: [this.eligibleWhere(scope), ...tokens.map((t) => ({ searchText: { contains: t } }))],
    };
    const rows = await this.prisma.partMaster.findMany({
      where,
      select: ENTRY_SELECT,
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      take: limit + 1,
      ...(opts.cursor ? { cursor: { id: opts.cursor }, skip: 1 } : {}),
    });
    const more = rows.length > limit;
    const page = more ? rows.slice(0, limit) : rows;
    return { items: page.map((r) => this.toEntry(r, opts.channel)), nextCursor: more ? page[page.length - 1].id : null };
  }

  /** Server-side check that `partId` may be used on a job with this scope. */
  async resolveForUse(scope: PartScope, partId: string, channel: PartChannel): Promise<ResolvedPart> {
    if (!scope.available) {
      throw usageError(HttpStatus.UNPROCESSABLE_ENTITY, scope.reason ?? 'Parts are not available for this service.', 'CATALOGUE_UNAVAILABLE');
    }
    const row = await this.prisma.partMaster.findFirst({
      where: { AND: [{ id: partId }, this.eligibleWhere(scope)] },
      select: ENTRY_SELECT,
    });
    if (!row) {
      const exists = await this.prisma.partMaster.count({ where: { id: partId } });
      throw exists
        ? usageError(
            HttpStatus.UNPROCESSABLE_ENTITY,
            `This part is not listed for ${scope.subCategoryName ?? scope.categoryName ?? 'this service'}. Pick a part from this job’s list.`,
            'PART_NOT_APPLICABLE',
            'partId',
          )
        : usageError(HttpStatus.NOT_FOUND, 'This part is no longer in the catalogue.', 'PART_NOT_FOUND', 'partId');
    }
    const entry = this.toEntry(row, channel);
    return { entry, confirm: entry.action === 'RECORD', unitPrice: entry.price };
  }
}
