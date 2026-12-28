import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  B2bInvoice,
  B2bInvoiceLine,
  B2bInvoiceLineType,
  B2bInvoiceStatus,
  Prisma,
} from '../../../generated/prisma/client';
import { AuditLogService } from '../../admin/services/audit-log.service';
import {
  STORAGE_PROVIDER,
  StorageProvider,
} from '../../../infrastructure/storage/storage.provider';
import { B2bActor } from '../b2b.decorators';
import { toCapabilities } from '../b2b.mappers';
import {
  B2bInvoiceLineTypeValue,
  IssueB2bInvoiceDto,
  ReissueB2bInvoiceDto,
  RejectB2bInvoiceDto,
  SettleB2bInvoiceDto,
} from '../dto/b2b-billing.dto';
import { B2bJobNotifierService } from './b2b-job-notifier.service';
import {
  KEYSET_ORDER,
  OPEN_STATUSES,
  WorkOrderStatus,
  clampLimit,
  clean,
  cleanText,
  decodeKeyset,
  encodeKeyset,
  keysetWhere,
} from './b2b-work-order.service';
import { B2bWorkOrderAdminService } from './b2b-work-order-admin.service';
import {
  B2bPdfInvoiceService,
  PrintableB2bInvoice,
} from './b2b-pdf-invoice.service';

export type BillingStage =
  | 'IN_PROGRESS'
  | 'BILL_PENDING'
  | 'DISPUTED'
  | 'WARRANTY_COVERED'
  | 'ISSUED'
  | 'CANCELLED';

export type EntityBillingStatus =
  | 'DISPUTED'
  | 'BILL_PENDING'
  | 'IN_PROGRESS'
  | 'ISSUED'
  | 'IDLE';

export interface InvoiceRevisionEntry {
  revisionNumber: number;
  outcome: 'REJECTED';
  issuedAt: string;
  issuedByAdminName: string;
  subtotalPaise: number;
  taxPaise: number;
  totalPaise: number;
  serviceChargePaise: number;
  sparePartsPaise: number;
  otherFeesPaise: number;
  organizationGstin: string | null;
  isInterState: boolean;
  placeOfSupply: string;
  dueDate: string;
  notes: string | null;
  lines: Array<{
    lineType: B2bInvoiceLineTypeValue;
    description: string;
    partCode: string | null;
    hsnSacCode: string | null;
    quantity: number;
    unit: string;
    unitPricePaise: number;
    totalPaise: number;
  }>;
  rejectedAt: string;
  rejectedByMemberName: string;
  rejectionReason: string;
  reissuedAt?: string | null;
  reissuedByAdminName?: string | null;
  reissueNote?: string | null;
}

function parseRevisionHistory(raw: unknown): InvoiceRevisionEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw as InvoiceRevisionEntry[];
}

export type AdminUserRef =
  | {
      id: string;
      name?: string | null;
      email?: string | null;
    }
  | string;

export interface NormalizedBillLine {
  sortOrder: number;
  lineType: B2bInvoiceLineTypeValue;
  description: string;
  partCode: string | null;
  sourcePartId: string | null;
  hsnSacCode: string;
  quantity: number;
  unit: string;
  unitPricePaise: number;
  totalPaise: number;
}

export interface GstComputation {
  serviceChargePaise: number;
  sparePartsPaise: number;
  otherFeesPaise: number;
  subtotalPaise: number;
  gstRatePercent: number;
  isInterState: boolean;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  taxPaise: number;
  totalPaise: number;
}

const DEFAULT_HSN_SAC = '998719';
const GST_RATE_PERCENT = 18;
const DEFAULT_DUE_DAYS = 15;

export function computeLineTotalPaise(
  unitPricePaise: number,
  quantity: number,
): number {
  if (!Number.isFinite(unitPricePaise) || unitPricePaise < 0) {
    throw new BadRequestException('Line unit price cannot be negative.');
  }
  if (!Number.isFinite(quantity) || quantity <= 0) {
    throw new BadRequestException('Line quantity must be greater than zero.');
  }
  const milliQty = Math.round(quantity * 1000);
  return Math.round((Math.round(unitPricePaise) * milliQty) / 1000);
}

/**
 * Authoritative 18% GST breakdown in integer paise.
 * Intra-state (Gujarat): CGST 9% + SGST 9% (exact sum = taxPaise).
 * Inter-state: IGST 18%.
 * Strictly zero platform fees or delivery fees.
 */
export function computeGstBreakdown(
  lines: ReadonlyArray<{ lineType: B2bInvoiceLineTypeValue; totalPaise: number }>,
  isInterState: boolean,
): GstComputation {
  if (!lines.length) {
    throw new BadRequestException('At least one billable line item is required.');
  }
  let serviceChargePaise = 0;
  let sparePartsPaise = 0;
  let otherFeesPaise = 0;

  for (const l of lines) {
    if (l.lineType === 'SERVICE') serviceChargePaise += l.totalPaise;
    else if (l.lineType === 'SPARE_PART') sparePartsPaise += l.totalPaise;
    else otherFeesPaise += l.totalPaise;
  }

  const subtotalPaise = serviceChargePaise + sparePartsPaise + otherFeesPaise;
  const taxPaise = Math.round((subtotalPaise * GST_RATE_PERCENT) / 100);
  const igstPaise = isInterState ? taxPaise : 0;
  const cgstPaise = isInterState ? 0 : Math.floor(taxPaise / 2);
  const sgstPaise = isInterState ? 0 : taxPaise - cgstPaise;
  const totalPaise = subtotalPaise + taxPaise;

  return {
    serviceChargePaise,
    sparePartsPaise,
    otherFeesPaise,
    subtotalPaise,
    gstRatePercent: GST_RATE_PERCENT,
    isInterState,
    cgstPaise,
    sgstPaise,
    igstPaise,
    taxPaise,
    totalPaise,
  };
}

export function formatB2bInvoiceNumber(issuedAt: Date, seq: number): string {
  // Format invoice date in IST (UTC+05:30) so midnight–05:29 IST matches Indian business date.
  const ist = new Date(issuedAt.getTime() + 330 * 60 * 1000);
  const yyyy = ist.getUTCFullYear();
  const mm = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(ist.getUTCDate()).padStart(2, '0');
  const paddedSeq = String(Math.max(1, seq)).padStart(4, '0');
  return `MBX-B2B-${yyyy}${mm}${dd}-${paddedSeq}`;
}

export function workOrderBillingStage(
  status: WorkOrderStatus | string,
  hasActiveInvoice: boolean,
  invoiceStatus?: B2bInvoiceStatus | string | null,
  isWarrantyReopen = false,
): BillingStage {
  if (hasActiveInvoice) {
    if (invoiceStatus === 'DISPUTED') return 'DISPUTED';
    return 'ISSUED';
  }
  if (status === 'CANCELLED') return 'CANCELLED';
  if (isWarrantyReopen && (status === 'VERIFIED' || status === 'CLOSED')) {
    return 'WARRANTY_COVERED';
  }
  if (status === 'VERIFIED') return 'BILL_PENDING';
  if (status === 'CLOSED') return 'ISSUED';
  return 'IN_PROGRESS';
}

export function aggregateBillingStatus(counts: {
  inProgress: number;
  billPending: number;
  disputed?: number;
  issued: number;
}): EntityBillingStatus {
  if ((counts.disputed ?? 0) > 0) return 'DISPUTED';
  if (counts.billPending > 0) return 'BILL_PENDING';
  if (counts.inProgress > 0) return 'IN_PROGRESS';
  if (counts.issued > 0) return 'ISSUED';
  return 'IDLE';
}

function resolveAdminIdentity(admin: AdminUserRef): {
  id: string;
  name: string;
} {
  if (typeof admin === 'string') return { id: admin, name: 'Mubryx Billing Admin' };
  const name = clean(admin.name);
  return {
    id: admin.id,
    name: name || admin.email || 'Mubryx Billing Admin',
  };
}

function cleanMax(raw: string | null | undefined, max: number): string | null {
  const v = clean(raw);
  return v ? v.slice(0, max) : null;
}

function cleanTextMax(
  raw: string | null | undefined,
  max: number,
): string | null {
  const v = cleanText(raw);
  return v ? v.slice(0, max) : null;
}

function defaultIsInterState(branchState: string | null | undefined): boolean {
  const s = (branchState || '').trim().toLowerCase();
  if (!s) return false;
  return !s.includes('gujarat');
}

function defaultPlaceOfSupply(
  branchState: string | null | undefined,
  isInterState: boolean,
): string {
  if (!isInterState) return 'Gujarat (24)';
  const s = (branchState || '').trim();
  return s || 'Inter-State';
}

function defaultUnitForLineType(t: B2bInvoiceLineTypeValue): string {
  if (t === 'SERVICE') return 'service';
  if (t === 'SPARE_PART') return 'pcs';
  return 'unit';
}

function formatInrFromPaise(paise: number): string {
  return `Rs. ${(paise / 100).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

@Injectable()
export class B2bBillingService {
  private readonly logger = new Logger(B2bBillingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditLogService,
    private readonly workOrders: B2bWorkOrderAdminService,
    private readonly pdfGenerator: B2bPdfInvoiceService,
    private readonly notifier: B2bJobNotifierService,
    @Inject(STORAGE_PROVIDER) private readonly storage: StorageProvider,
  ) {}

  // ── Admin Overview & Queue ────────────────────────────────────────────────

  async overview(organizationId?: string) {
    const orgFilter = organizationId ? { id: organizationId } : undefined;
    const woFilter: Prisma.B2bWorkOrderWhereInput = organizationId
      ? { organizationId }
      : {};
    const invFilter: Prisma.B2bInvoiceWhereInput = organizationId
      ? { organizationId, status: { not: 'CANCELLED' } }
      : { status: { not: 'CANCELLED' } };

    const [orgs, woGroups, pendingVerifiedRows, invoiceGroups, recentInvoices] =
      await Promise.all([
        this.prisma.b2bOrganization.findMany({
          where: orgFilter,
          orderBy: { displayName: 'asc' },
          select: {
            id: true,
            internalCode: true,
            legalName: true,
            displayName: true,
            businessType: true,
            status: true,
            branches: {
              orderBy: { name: 'asc' },
              select: {
                id: true,
                organizationId: true,
                name: true,
                code: true,
                city: true,
                state: true,
                pinCode: true,
                isActive: true,
                status: true,
              },
            },
          },
        }),
        this.prisma.b2bWorkOrder.groupBy({
          by: ['organizationId', 'branchId', 'status'],
          where: woFilter,
          _count: { _all: true },
        }),
        // Verify exact billable VERIFIED jobs that do NOT yet have an invoice (warranty revisits share the original bill)
        this.prisma.b2bWorkOrder.groupBy({
          by: ['organizationId', 'branchId'],
          where: {
            ...woFilter,
            status: 'VERIFIED',
            isWarrantyReopen: false,
            invoice: { is: null },
          },
          _count: { _all: true },
        }),
        this.prisma.b2bInvoice.groupBy({
          by: ['organizationId', 'branchId', 'status'],
          where: invFilter,
          _count: { _all: true },
          _sum: { totalPaise: true },
        }),
        organizationId
          ? this.prisma.b2bInvoice.findMany({
              where: invFilter,
              distinct: ['branchId'],
              orderBy: [{ issuedAt: 'desc' }, { id: 'desc' }],
              select: {
                id: true,
                invoiceNumber: true,
                organizationId: true,
                branchId: true,
                totalPaise: true,
                status: true,
                issuedAt: true,
              },
            })
          : Promise.resolve([]),
      ]);

    const openSet = new Set<string>(OPEN_STATUSES);

    // Aggregate per branch key (`orgId::branchId`) and per organization
    const orgStats = new Map<
      string,
      {
        inProgress: number;
        billPending: number;
        disputed: number;
        accepted: number;
        issued: number;
        totalBilledPaise: number;
        settledPaise: number;
      }
    >();
    const branchStats = new Map<
      string,
      {
        inProgress: number;
        billPending: number;
        disputed: number;
        accepted: number;
        issued: number;
        totalBilledPaise: number;
        settledPaise: number;
        latestInvoice: {
          id: string;
          invoiceNumber: string;
          totalPaise: number;
          status: B2bInvoiceStatus;
          issuedAt: string;
        } | null;
      }
    >();

    const getOrg = (orgId: string) => {
      let row = orgStats.get(orgId);
      if (!row) {
        row = {
          inProgress: 0,
          billPending: 0,
          disputed: 0,
          accepted: 0,
          issued: 0,
          totalBilledPaise: 0,
          settledPaise: 0,
        };
        orgStats.set(orgId, row);
      }
      return row;
    };
    const getBranch = (orgId: string, branchId: string) => {
      const k = `${orgId}::${branchId}`;
      let row = branchStats.get(k);
      if (!row) {
        row = {
          inProgress: 0,
          billPending: 0,
          disputed: 0,
          accepted: 0,
          issued: 0,
          totalBilledPaise: 0,
          settledPaise: 0,
          latestInvoice: null,
        };
        branchStats.set(k, row);
      }
      return row;
    };

    for (const g of woGroups) {
      if (openSet.has(g.status)) {
        getOrg(g.organizationId).inProgress += g._count._all;
        getBranch(g.organizationId, g.branchId).inProgress += g._count._all;
      }
    }

    for (const p of pendingVerifiedRows) {
      getOrg(p.organizationId).billPending += p._count._all;
      getBranch(p.organizationId, p.branchId).billPending += p._count._all;
    }

    for (const inv of invoiceGroups) {
      const amt = inv._sum.totalPaise ?? 0;
      const o = getOrg(inv.organizationId);
      const b = getBranch(inv.organizationId, inv.branchId);
      o.issued += inv._count._all;
      o.totalBilledPaise += amt;
      b.issued += inv._count._all;
      b.totalBilledPaise += amt;
      if (inv.status === 'SETTLED') {
        o.settledPaise += amt;
        b.settledPaise += amt;
      } else if (inv.status === 'DISPUTED') {
        o.disputed += inv._count._all;
        b.disputed += inv._count._all;
      } else if (inv.status === 'ACCEPTED') {
        o.accepted += inv._count._all;
        b.accepted += inv._count._all;
      }
    }

    for (const inv of recentInvoices) {
      const b = getBranch(inv.organizationId, inv.branchId);
      if (!b.latestInvoice) {
        b.latestInvoice = {
          id: inv.id,
          invoiceNumber: inv.invoiceNumber,
          totalPaise: inv.totalPaise,
          status: inv.status,
          issuedAt: inv.issuedAt.toISOString(),
        };
      }
    }

    // If org-scoped overview was requested, build branches array cleanly;
    // also if not scoped, compute full organizations summary list.
    const allOrgsForList = organizationId
      ? await this.prisma.b2bOrganization.findMany({
          orderBy: { displayName: 'asc' },
          select: {
            id: true,
            internalCode: true,
            legalName: true,
            displayName: true,
            businessType: true,
            status: true,
            _count: { select: { branches: true } },
          },
        })
      : null;

    // Platform-wide summary counts for left org rail when filtered by one org
    const orgSummariesSource = allOrgsForList ?? orgs;
    const organizations = orgSummariesSource
      .map((o) => {
        const s = orgStats.get(o.id) ?? {
          inProgress: 0,
          billPending: 0,
          disputed: 0,
          accepted: 0,
          issued: 0,
          totalBilledPaise: 0,
          settledPaise: 0,
        };
        const branchCount =
          '_count' in o ? o._count.branches : o.branches.length;
        return {
          id: o.id,
          internalCode: o.internalCode,
          legalName: o.legalName,
          displayName: o.displayName,
          businessType: o.businessType,
          status: o.status,
          branchCount,
          inProgressCount: s.inProgress,
          billPendingCount: s.billPending,
          disputedCount: s.disputed,
          acceptedCount: s.accepted,
          issuedCount: s.issued,
          totalBilledPaise: s.totalBilledPaise,
          settledPaise: s.settledPaise,
          outstandingPaise: s.totalBilledPaise - s.settledPaise,
          billingStatus: aggregateBillingStatus(s),
        };
      })
      .sort((a, b) => {
        if (b.disputedCount !== a.disputedCount) {
          return b.disputedCount - a.disputedCount;
        }
        if (b.billPendingCount !== a.billPendingCount) {
          return b.billPendingCount - a.billPendingCount;
        }
        if (b.inProgressCount !== a.inProgressCount) {
          return b.inProgressCount - a.inProgressCount;
        }
        return a.displayName.localeCompare(b.displayName);
      });

    // Notice when organizationId is passed, orgSummariesSource above only had counts from filtered wo/inv if we used orgStats;
    // so compute accurate summary directly across the current scope (`orgs` when organizationId passed).
    let summaryInProgress = 0;
    let summaryBillPending = 0;
    let summaryDisputed = 0;
    let summaryAccepted = 0;
    let summaryIssued = 0;
    let summaryTotalBilled = 0;
    let summarySettled = 0;

    for (const o of orgs) {
      const s = orgStats.get(o.id);
      if (!s) continue;
      summaryInProgress += s.inProgress;
      summaryBillPending += s.billPending;
      summaryDisputed += s.disputed;
      summaryAccepted += s.accepted;
      summaryIssued += s.issued;
      summaryTotalBilled += s.totalBilledPaise;
      summarySettled += s.settledPaise;
    }

    // If org-scoped, query global counts so the left org rail stays accurate even if organizationId is unknown.
    let railOrganizations = organizations;
    if (organizationId) {
      const [allWoGroups, allPending, allInvGroups] = await Promise.all([
        this.prisma.b2bWorkOrder.groupBy({
          by: ['organizationId', 'status'],
          _count: { _all: true },
        }),
        this.prisma.b2bWorkOrder.groupBy({
          by: ['organizationId'],
          where: {
            status: 'VERIFIED',
            isWarrantyReopen: false,
            invoice: { is: null },
          },
          _count: { _all: true },
        }),
        this.prisma.b2bInvoice.groupBy({
          by: ['organizationId', 'status'],
          where: { status: { not: 'CANCELLED' } },
          _count: { _all: true },
          _sum: { totalPaise: true },
        }),
      ]);

      const globalMap = new Map<
        string,
        {
          inProgress: number;
          billPending: number;
          disputed: number;
          accepted: number;
          issued: number;
          totalBilledPaise: number;
          settledPaise: number;
        }
      >();
      const gRow = (id: string) => {
        let r = globalMap.get(id);
        if (!r) {
          r = {
            inProgress: 0,
            billPending: 0,
            disputed: 0,
            accepted: 0,
            issued: 0,
            totalBilledPaise: 0,
            settledPaise: 0,
          };
          globalMap.set(id, r);
        }
        return r;
      };
      for (const r of allWoGroups) {
        if (openSet.has(r.status)) gRow(r.organizationId).inProgress += r._count._all;
      }
      for (const p of allPending) {
        gRow(p.organizationId).billPending += p._count._all;
      }
      for (const inv of allInvGroups) {
        const amt = inv._sum.totalPaise ?? 0;
        const g = gRow(inv.organizationId);
        g.issued += inv._count._all;
        g.totalBilledPaise += amt;
        if (inv.status === 'SETTLED') g.settledPaise += amt;
        else if (inv.status === 'DISPUTED') g.disputed += inv._count._all;
        else if (inv.status === 'ACCEPTED') g.accepted += inv._count._all;
      }

      railOrganizations = railOrganizations
        .map((o) => {
          const s = globalMap.get(o.id) ?? {
            inProgress: 0,
            billPending: 0,
            disputed: 0,
            accepted: 0,
            issued: 0,
            totalBilledPaise: 0,
            settledPaise: 0,
          };
          return {
            ...o,
            inProgressCount: s.inProgress,
            billPendingCount: s.billPending,
            disputedCount: s.disputed,
            acceptedCount: s.accepted,
            issuedCount: s.issued,
            totalBilledPaise: s.totalBilledPaise,
            settledPaise: s.settledPaise,
            outstandingPaise: s.totalBilledPaise - s.settledPaise,
            billingStatus: aggregateBillingStatus(s),
          };
        })
        .sort((a, b) => {
          if (b.disputedCount !== a.disputedCount) {
            return b.disputedCount - a.disputedCount;
          }
          if (b.billPendingCount !== a.billPendingCount) {
            return b.billPendingCount - a.billPendingCount;
          }
          if (b.inProgressCount !== a.inProgressCount) {
            return b.inProgressCount - a.inProgressCount;
          }
          return a.displayName.localeCompare(b.displayName);
        });
    }

    const selectedOrg = organizationId ? orgs[0] : null;
    const branches = selectedOrg
      ? selectedOrg.branches
          .map((b) => {
            const bs = branchStats.get(`${selectedOrg.id}::${b.id}`) ?? {
              inProgress: 0,
              billPending: 0,
              disputed: 0,
              accepted: 0,
              issued: 0,
              totalBilledPaise: 0,
              settledPaise: 0,
              latestInvoice: null,
            };
            return {
              id: b.id,
              organizationId: b.organizationId,
              name: b.name,
              code: b.code,
              city: b.city,
              state: b.state,
              pinCode: b.pinCode,
              isActive: b.isActive,
              approvalStatus: b.status,
              inProgressCount: bs.inProgress,
              billPendingCount: bs.billPending,
              disputedCount: bs.disputed,
              acceptedCount: bs.accepted,
              issuedCount: bs.issued,
              totalBilledPaise: bs.totalBilledPaise,
              settledPaise: bs.settledPaise,
              outstandingPaise: bs.totalBilledPaise - bs.settledPaise,
              latestInvoice: bs.latestInvoice,
              billingStatus: aggregateBillingStatus(bs),
            };
          })
          .sort((a, b) => {
            if (b.disputedCount !== a.disputedCount) {
              return b.disputedCount - a.disputedCount;
            }
            if (b.billPendingCount !== a.billPendingCount) {
              return b.billPendingCount - a.billPendingCount;
            }
            if (b.inProgressCount !== a.inProgressCount) {
              return b.inProgressCount - a.inProgressCount;
            }
            return a.name.localeCompare(b.name);
          })
      : [];

    return {
      summary: {
        inProgress: summaryInProgress,
        billPending: summaryBillPending,
        disputed: summaryDisputed,
        accepted: summaryAccepted,
        issued: summaryIssued,
        totalBilledPaise: summaryTotalBilled,
        settledPaise: summarySettled,
        outstandingPaise: summaryTotalBilled - summarySettled,
      },
      organizations: railOrganizations,
      branches,
    };
  }

  async queue(query: {
    organizationId?: string;
    branchId?: string;
    stage?: string;
    search?: string;
    cursor?: string;
    limit?: number;
  }) {
    const take = clampLimit(query.limit, 25);
    const where: Prisma.B2bWorkOrderWhereInput = {};

    if (query.organizationId) where.organizationId = query.organizationId;
    if (query.branchId) where.branchId = query.branchId;

    const stage = (query.stage || 'ALL').toUpperCase();
    if (stage === 'BILL_PENDING') {
      where.status = 'VERIFIED';
      where.isWarrantyReopen = false;
      where.invoice = { is: null };
    } else if (stage === 'WARRANTY_COVERED') {
      where.isWarrantyReopen = true;
      where.status = { in: ['VERIFIED', 'CLOSED'] };
      where.invoice = { is: null };
    } else if (stage === 'DISPUTED') {
      where.invoice = { is: { status: 'DISPUTED' } };
    } else if (stage === 'ACCEPTED') {
      where.invoice = { is: { status: 'ACCEPTED' } };
    } else if (stage === 'IN_PROGRESS') {
      where.status = { in: OPEN_STATUSES };
    } else if (stage === 'ISSUED') {
      where.invoice = { is: { status: { not: 'CANCELLED' } } };
    } else {
      where.status = { not: 'CANCELLED' };
    }

    const term = cleanMax(query.search, 80);
    if (term) {
      where.AND = [
        {
          OR: [
            { requestNumber: { contains: term, mode: 'insensitive' } },
            { serviceTitle: { contains: term, mode: 'insensitive' } },
            { issueSummary: { contains: term, mode: 'insensitive' } },
            { branchName: { contains: term, mode: 'insensitive' } },
            {
              organization: {
                displayName: { contains: term, mode: 'insensitive' },
              },
            },
            {
              invoice: {
                invoiceNumber: { contains: term, mode: 'insensitive' },
              },
            },
          ],
        },
      ];
    }

    const pos = decodeKeyset(query.cursor);
    const fullWhere = pos ? { AND: [where, keysetWhere(pos)] } : where;

    const rows = await this.prisma.b2bWorkOrder.findMany({
      where: fullWhere,
      take: take + 1,
      orderBy: KEYSET_ORDER,
      select: {
        id: true,
        requestNumber: true,
        organizationId: true,
        branchId: true,
        branchName: true,
        branchCode: true,
        branchCity: true,
        branchState: true,
        branchPinCode: true,
        status: true,
        resolution: true,
        urgency: true,
        isWarrantyReopen: true,
        reopenedFromId: true,
        reopenedFrom: { select: { requestNumber: true } },
        warrantyRootId: true,
        warrantyExpiresAt: true,
        reopenCount: true,
        reopenReason: true,
        serviceId: true,
        serviceTitle: true,
        categoryName: true,
        issueSummary: true,
        verifiedAt: true,
        completedAt: true,
        createdAt: true,
        updatedAt: true,
        organization: {
          select: {
            id: true,
            displayName: true,
            legalName: true,
            internalCode: true,
          },
        },
        assignedTechnician: {
          select: {
            id: true,
            fullName: true,
            user: { select: { name: true } },
          },
        },
        parts: {
          where: { removedAt: null },
          select: { id: true, status: true, name: true, quantity: true, unit: true },
        },
        invoice: {
          select: {
            id: true,
            invoiceNumber: true,
            status: true,
            revisionNumber: true,
            rejectionReason: true,
            rejectedAt: true,
            acceptedAt: true,
            serviceChargePaise: true,
            sparePartsPaise: true,
            otherFeesPaise: true,
            subtotalPaise: true,
            taxPaise: true,
            totalPaise: true,
            issuedAt: true,
            dueDate: true,
            settledAt: true,
          },
        },
      },
    });

    const hasMore = rows.length > take;
    const slice = rows.slice(0, take);

    // Batch lookup catalog service prices & root invoices for warranty revisits
    const serviceIds = Array.from(new Set(slice.map((r) => r.serviceId)));
    const warrantyRootIds = Array.from(
      new Set(
        slice
          .filter((r) => r.isWarrantyReopen)
          .map((r) => r.warrantyRootId || r.reopenedFromId)
          .filter((id): id is string => Boolean(id)),
      ),
    );
    const [services, rootInvoices] = await Promise.all([
      serviceIds.length
        ? this.prisma.service.findMany({
            where: { id: { in: serviceIds } },
            select: { id: true, price: true, discountPrice: true },
          })
        : Promise.resolve([]),
      warrantyRootIds.length
        ? this.prisma.b2bInvoice.findMany({
            where: {
              workOrderId: { in: warrantyRootIds },
              status: { not: 'CANCELLED' },
            },
            select: {
              id: true,
              workOrderId: true,
              invoiceNumber: true,
              status: true,
              totalPaise: true,
            },
          })
        : Promise.resolve([]),
    ]);
    const rootInvoiceByWoId = new Map(rootInvoices.map((i) => [i.workOrderId, i]));
    const priceByService = new Map(
      services.map((s) => [
        s.id,
        Math.round(
          (s.discountPrice !== null && s.discountPrice !== undefined
            ? s.discountPrice
            : s.price) * 100,
        ),
      ]),
    );

    const items = slice.map((r) => {
      const confirmedParts = r.parts.filter((p) => p.status === 'CONFIRMED').length;
      const pendingParts = r.parts.filter(
        (p) => p.status === 'PENDING_VERIFICATION',
      ).length;
      const rejectedParts = r.parts.filter((p) => p.status === 'REJECTED').length;
      const techName =
        clean(r.assignedTechnician?.fullName) ??
        clean(r.assignedTechnician?.user.name);

      return {
        id: r.id,
        requestNumber: r.requestNumber,
        organization: r.organization,
        branch: {
          id: r.branchId,
          name: r.branchName,
          code: r.branchCode,
          city: r.branchCity,
          state: r.branchState,
          pinCode: r.branchPinCode,
        },
        workOrderStatus: r.status,
        billingStage: workOrderBillingStage(
          r.status,
          Boolean(r.invoice && r.invoice.status !== 'CANCELLED'),
          r.invoice?.status ?? null,
          r.isWarrantyReopen,
        ),
        rootInvoice: r.isWarrantyReopen
          ? (() => {
              const rootId = r.warrantyRootId || r.reopenedFromId;
              const ri = rootId ? rootInvoiceByWoId.get(rootId) : null;
              return ri
                ? {
                    id: ri.id,
                    invoiceNumber: ri.invoiceNumber,
                    status: ri.status,
                    totalPaise: ri.totalPaise,
                  }
                : null;
            })()
          : null,
        urgency: r.urgency,
        resolution: r.resolution ?? null,
        isWarrantyReopen: r.isWarrantyReopen,
        reopenedFromId: r.reopenedFromId,
        warrantyRootId: r.warrantyRootId,
        warrantyExpiresAt: r.warrantyExpiresAt?.toISOString() ?? null,
        reopenCount: r.reopenCount,
        reopenReason: r.reopenReason,
        serviceId: r.serviceId,
        serviceTitle: r.serviceTitle,
        categoryName: r.categoryName,
        issueSummary: r.issueSummary,
        reopenedFromRequestNumber: r.reopenedFrom?.requestNumber ?? null,
        referenceServicePricePaise: priceByService.get(r.serviceId) ?? 0,
        catalogServicePricePaise: r.isWarrantyReopen
          ? 0
          : (priceByService.get(r.serviceId) ?? 0),
        technicianName: techName,
        partsSummary: {
          totalActive: r.parts.length,
          confirmed: confirmedParts,
          pendingVerification: pendingParts,
          rejected: rejectedParts,
        },
        verifiedAt: r.verifiedAt?.toISOString() ?? null,
        completedAt: r.completedAt?.toISOString() ?? null,
        createdAt: r.createdAt.toISOString(),
        invoice: r.invoice
          ? {
              id: r.invoice.id,
              invoiceNumber: r.invoice.invoiceNumber,
              status: r.invoice.status,
              revisionNumber: r.invoice.revisionNumber ?? 1,
              rejectionReason: r.invoice.rejectionReason ?? null,
              rejectedAt: r.invoice.rejectedAt?.toISOString() ?? null,
              acceptedAt: r.invoice.acceptedAt?.toISOString() ?? null,
              serviceChargePaise: r.invoice.serviceChargePaise,
              sparePartsPaise: r.invoice.sparePartsPaise,
              otherFeesPaise: r.invoice.otherFeesPaise,
              subtotalPaise: r.invoice.subtotalPaise,
              taxPaise: r.invoice.taxPaise,
              totalPaise: r.invoice.totalPaise,
              issuedAt: r.invoice.issuedAt.toISOString(),
              dueDate: r.invoice.dueDate.toISOString(),
              settledAt: r.invoice.settledAt?.toISOString() ?? null,
            }
          : null,
      };
    });

    const last = slice[slice.length - 1];
    return {
      data: items,
      meta: {
        nextCursor:
          hasMore && last ? encodeKeyset(last.createdAt, last.id) : null,
        limit: take,
      },
    };
  }

  // ── Admin Prepare & Issue ─────────────────────────────────────────────────

  async prepare(workOrderId: string) {
    const [detail, wo] = await Promise.all([
      this.workOrders.detail(workOrderId),
      this.prisma.b2bWorkOrder.findUnique({
        where: { id: workOrderId },
        include: {
          organization: {
            select: {
              id: true,
              internalCode: true,
              legalName: true,
              displayName: true,
              businessType: true,
            },
          },
          reopenedFrom: {
            select: { requestNumber: true },
          },
          parts: {
            where: { removedAt: null },
            orderBy: { createdAt: 'asc' },
            include: {
              part: {
                select: {
                  id: true,
                  partCode: true,
                  name: true,
                  sellingPricePaise: true,
                  mrpPaise: true,
                  unit: true,
                },
              },
            },
          },
          invoice: {
            include: {
              lines: { orderBy: { sortOrder: 'asc' } },
            },
          },
        },
      }),
    ]);

    if (!wo) throw new NotFoundException('Work order not found.');

    const rootIdForWarranty = wo.isWarrantyReopen
      ? (wo.warrantyRootId || wo.reopenedFromId)
      : null;
    const [serviceCatalog, rootInvoice] = await Promise.all([
      this.prisma.service.findUnique({
        where: { id: wo.serviceId },
        select: {
          id: true,
          title: true,
          price: true,
          discountPrice: true,
          duration: true,
        },
      }),
      rootIdForWarranty
        ? this.prisma.b2bInvoice.findFirst({
            where: {
              workOrderId: rootIdForWarranty,
              status: { not: 'CANCELLED' },
            },
            select: {
              id: true,
              invoiceNumber: true,
              status: true,
              totalPaise: true,
            },
          })
        : Promise.resolve(null),
    ]);

    const catalogPricePaise = serviceCatalog
      ? Math.round(
          (serviceCatalog.discountPrice !== null && serviceCatalog.discountPrice !== undefined
            ? serviceCatalog.discountPrice
            : serviceCatalog.price) * 100,
        )
      : 0;

    const isInterState = defaultIsInterState(wo.branchState);
    const placeOfSupply = defaultPlaceOfSupply(wo.branchState, isInterState);

    const slugLower = (wo.categorySlug || '').toLowerCase();
    const defaultPartHsn = slugLower.includes('ac')
      ? '8415'
      : slugLower.includes('refrigerator') || slugLower.includes('fridge')
        ? '8418'
        : slugLower.includes('geyser')
          ? '8516'
          : slugLower.includes('washing')
            ? '8450'
            : DEFAULT_HSN_SAC;

    const suggestedLines = [
      {
        lineType: 'SERVICE' as const,
        description: wo.isWarrantyReopen
          ? `${wo.serviceTitle} (Free Warranty Revisit)`
          : wo.serviceTitle,
        partCode: null as string | null,
        sourcePartId: null as string | null,
        hsnSacCode: DEFAULT_HSN_SAC,
        quantity: 1,
        unit: 'service',
        unitPricePaise: wo.isWarrantyReopen ? 0 : catalogPricePaise,
        partStatus: null as string | null,
      },
      ...wo.parts
        .filter((p) => p.status !== 'REJECTED')
        .map((p) => ({
          lineType: 'SPARE_PART' as const,
          description: p.name,
          partCode: p.part?.partCode ?? p.partNumber ?? null,
          sourcePartId: p.id,
          hsnSacCode: defaultPartHsn,
          quantity: p.quantity,
          unit: p.unit || 'pcs',
          // Admin enters spare part prices manually; pre-seed catalog selling price only if configured
          unitPricePaise: p.part?.sellingPricePaise ?? 0,
          partStatus: p.status,
        })),
    ];

    return {
      workOrder: {
        id: wo.id,
        requestNumber: wo.requestNumber,
        status: wo.status,
        billingStage: workOrderBillingStage(
          wo.status,
          Boolean(wo.invoice && wo.invoice.status !== 'CANCELLED'),
          wo.invoice?.status ?? null,
          wo.isWarrantyReopen,
        ),
        isWarrantyReopen: wo.isWarrantyReopen,
        reopenedFromId: wo.reopenedFromId,
        reopenedFromRequestNumber: wo.reopenedFrom?.requestNumber ?? null,
        warrantyRootId: wo.warrantyRootId,
        warrantyExpiresAt: wo.warrantyExpiresAt?.toISOString() ?? null,
        resolution: wo.resolution ?? null,
        reopenCount: wo.reopenCount,
        reopenReason: wo.reopenReason,
        serviceId: wo.serviceId,
        serviceTitle: wo.serviceTitle,
        categoryName: wo.categoryName,
        issueSummary: wo.issueSummary,
        organization: wo.organization,
        branch: {
          id: wo.branchId,
          name: wo.branchName,
          code: wo.branchCode,
          address: wo.branchAddress,
          city: wo.branchCity,
          state: wo.branchState,
          pinCode: wo.branchPinCode,
        },
        completedAt: wo.completedAt?.toISOString() ?? null,
        verifiedAt: wo.verifiedAt?.toISOString() ?? null,
      },
      detail,
      serviceCatalog: serviceCatalog
        ? {
            id: serviceCatalog.id,
            title: serviceCatalog.title,
            priceRupees: serviceCatalog.price,
            discountPriceRupees: serviceCatalog.discountPrice,
            effectivePricePaise: catalogPricePaise,
          }
        : null,
      suggestedLines,
      taxDefaults: {
        gstRatePercent: GST_RATE_PERCENT,
        isInterState,
        placeOfSupply,
      },
      rootInvoice: rootInvoice
        ? {
            id: rootInvoice.id,
            invoiceNumber: rootInvoice.invoiceNumber,
            status: rootInvoice.status,
            totalPaise: rootInvoice.totalPaise,
          }
        : null,
      existingInvoice: wo.invoice ? this.toAdminInvoiceDto(wo.invoice) : null,
    };
  }

  async issue(
    workOrderId: string,
    dto: IssueB2bInvoiceDto,
    adminUser: AdminUserRef,
  ) {
    const admin = await this.loadAdminIdentity(adminUser);

    // 1. Validate and normalize lines before transaction
    const seenSourceParts = new Set<string>();
    const normalizedLines: NormalizedBillLine[] = dto.lines.map((l, idx) => {
      const desc = cleanMax(l.description, 240);
      if (!desc) {
        throw new BadRequestException(`Line #${idx + 1} requires a description.`);
      }
      const rawQty = Number(l.quantity);
      if (!Number.isFinite(rawQty) || rawQty < 0.001 || rawQty > 10000) {
        throw new BadRequestException(
          `Line #${idx + 1} quantity must be between 0.001 and 10000.`,
        );
      }
      const quantity = Math.round(rawQty * 1000) / 1000;
      const unitPricePaise = Math.round(Number(l.unitPricePaise));
      const totalPaise = computeLineTotalPaise(unitPricePaise, quantity);
      const unit =
        cleanMax(l.unit, 24) || defaultUnitForLineType(l.lineType);
      const hsnSacCode =
        cleanMax(l.hsnSacCode, 24) ||
        (l.lineType === 'SERVICE' ? DEFAULT_HSN_SAC : '8415');
      const sourcePartId = cleanMax(l.sourcePartId, 64);
      if (sourcePartId) {
        if (seenSourceParts.has(sourcePartId)) {
          throw new BadRequestException(
            `Duplicate reference to spare part "${desc}" across invoice lines.`,
          );
        }
        seenSourceParts.add(sourcePartId);
      }
      return {
        sortOrder: idx,
        lineType: l.lineType,
        description: desc,
        partCode: cleanMax(l.partCode, 80),
        sourcePartId,
        hsnSacCode,
        quantity,
        unit,
        unitPricePaise,
        totalPaise,
      };
    });

    const parsedDue = dto.dueDate ? new Date(dto.dueDate) : null;
    if (parsedDue && Number.isNaN(parsedDue.getTime())) {
      throw new BadRequestException('Invalid dueDate format.');
    }

    const orgGstin = cleanMax(dto.organizationGstin, 24)?.toUpperCase() ?? null;
    const notes = cleanTextMax(dto.notes, 1000);

    // 2. ACID transaction: lock row, verify state, confirm parts, create invoice & close work order
    let created: PrintableB2bInvoice;
    let assignedTechnicianId: string | null = null;
    try {
      created = await this.prisma.$transaction(async (tx) => {
        if (tx.$queryRaw) {
          await tx.$queryRaw`SELECT id FROM "b2b_work_orders" WHERE id = ${workOrderId} FOR UPDATE`;
        }
        const wo = await tx.b2bWorkOrder.findUnique({
          where: { id: workOrderId },
          include: {
            organization: {
              select: {
                id: true,
                internalCode: true,
                legalName: true,
                displayName: true,
              },
            },
            assignedTechnician: {
              select: {
                id: true,
                fullName: true,
                user: { select: { name: true } },
              },
            },
            parts: {
              where: { removedAt: null },
              select: { id: true, name: true, status: true },
            },
            invoice: { select: { id: true, invoiceNumber: true } },
          },
        });

        if (!wo) throw new NotFoundException('Work order not found.');
        assignedTechnicianId = wo.assignedTechnicianId ?? wo.assignedTechnician?.id ?? null;
        if (wo.invoice) {
          throw new ConflictException(
            `Invoice ${wo.invoice.invoiceNumber} has already been issued for this work order.`,
          );
        }
        if (wo.isWarrantyReopen) {
          throw new ConflictException(
            `Work order ${wo.requestNumber} is a 30-day free warranty revisit covered under the original service bill. No separate invoice should be issued.`,
          );
        }
        if (wo.status !== 'VERIFIED') {
          throw new BadRequestException(
            `Work order ${wo.requestNumber} is currently ${wo.status}. Only completed & verified jobs (VERIFIED) can be billed.`,
          );
        }

        // Track part status map as decisions are applied
        const partStatusById = new Map(wo.parts.map((p) => [p.id, p.status]));
        const decidedAt = new Date();

        if (dto.pendingPartDecisions?.length) {
          for (const d of dto.pendingPartDecisions) {
            const cur = partStatusById.get(d.partId);
            if (!cur) {
              throw new BadRequestException(
                `Spare part ${d.partId} is not an active part on this work order.`,
              );
            }
            if (d.decision === 'CONFIRM' && cur !== 'CONFIRMED') {
              await tx.b2bJobPart.update({
                where: { id: d.partId },
                data: {
                  status: 'CONFIRMED',
                  verifiedByAdminId: admin.id,
                  verifiedAt: decidedAt,
                  removedReason: null,
                },
              });
              partStatusById.set(d.partId, 'CONFIRMED');
            } else if (d.decision === 'REJECT' && cur !== 'REJECTED') {
              await tx.b2bJobPart.update({
                where: { id: d.partId },
                data: {
                  status: 'REJECTED',
                  verifiedByAdminId: admin.id,
                  verifiedAt: decidedAt,
                  removedAt: decidedAt,
                  removedReason:
                    cleanMax(d.reason, 300) || 'Rejected during billing review',
                },
              });
              partStatusById.set(d.partId, 'REJECTED');
            }
          }
        }

        if (dto.confirmPendingParts) {
          for (const line of normalizedLines) {
            if (
              line.lineType === 'SPARE_PART' &&
              line.sourcePartId &&
              partStatusById.get(line.sourcePartId) === 'PENDING_VERIFICATION'
            ) {
              await tx.b2bJobPart.update({
                where: { id: line.sourcePartId },
                data: {
                  status: 'CONFIRMED',
                  verifiedByAdminId: admin.id,
                  verifiedAt: decidedAt,
                },
              });
              partStatusById.set(line.sourcePartId, 'CONFIRMED');
            }
          }
        }

        for (const line of normalizedLines) {
          if (line.sourcePartId) {
            const st = partStatusById.get(line.sourcePartId);
            if (!st) {
              throw new BadRequestException(
                `Referenced spare part "${line.description}" was removed or does not belong to this job.`,
              );
            }
            if (st === 'REJECTED') {
              throw new BadRequestException(
                `Rejected spare part "${line.description}" cannot be billed. Remove it from the bill lines.`,
              );
            }
            if (st === 'PENDING_VERIFICATION') {
              throw new BadRequestException(
                `Spare part "${line.description}" is still pending verification. Confirm it for billing or remove it first.`,
              );
            }
          }
        }

        const isInterState =
          typeof dto.isInterState === 'boolean'
            ? dto.isInterState
            : defaultIsInterState(wo.branchState);
        const placeOfSupply =
          cleanMax(dto.placeOfSupply, 80) ||
          defaultPlaceOfSupply(wo.branchState, isInterState);

        const totals = computeGstBreakdown(normalizedLines, isInterState);
        const issuedAt = new Date();
        const dueDate =
          parsedDue ??
          new Date(issuedAt.getTime() + DEFAULT_DUE_DAYS * 24 * 60 * 60 * 1000);

        const technicianName =
          clean(wo.assignedTechnician?.fullName) ??
          clean(wo.assignedTechnician?.user.name);

        // Atomic CAS close on VERIFIED work order before creating invoice
        const closed = await tx.b2bWorkOrder.updateMany({
          where: {
            id: wo.id,
            status: 'VERIFIED',
            ...(typeof wo.version === 'number' ? { version: wo.version } : {}),
          },
          data: { status: 'CLOSED', version: { increment: 1 } },
        });
        if (closed.count !== 1) {
          throw new ConflictException(
            'This work order changed state while issuing the invoice. Refresh and try again.',
          );
        }

        // Insert invoice with temporary unique invoiceNumber, then derive sequential MBX-B2B-YYYYMMDD-NNNN from DB `seq`
        const draftInv = await tx.b2bInvoice.create({
          data: {
            invoiceNumber: `PENDING_${randomUUID()}`,
            organizationId: wo.organizationId,
            branchId: wo.branchId,
            workOrderId: wo.id,
            status: 'ISSUED',
            organizationLegalName: wo.organization.legalName,
            organizationName: wo.organization.displayName,
            organizationCode: wo.organization.internalCode,
            organizationGstin: orgGstin,
            branchName: wo.branchName,
            branchCode: wo.branchCode,
            branchAddress: wo.branchAddress,
            branchCity: wo.branchCity,
            branchState: wo.branchState,
            branchPinCode: wo.branchPinCode,
            requestNumber: wo.requestNumber,
            serviceId: wo.serviceId,
            serviceTitle: wo.serviceTitle,
            categoryName: wo.categoryName,
            technicianName,
            issueCause: wo.issueCause,
            workSummary: wo.workSummary,
            resolution: wo.resolution,
            serviceDate: wo.startedAt ?? wo.createdAt,
            completedAt: wo.completedAt ?? wo.verifiedAt,
            serviceChargePaise: totals.serviceChargePaise,
            sparePartsPaise: totals.sparePartsPaise,
            otherFeesPaise: totals.otherFeesPaise,
            subtotalPaise: totals.subtotalPaise,
            gstRatePercent: totals.gstRatePercent,
            isInterState: totals.isInterState,
            placeOfSupply,
            cgstPaise: totals.cgstPaise,
            sgstPaise: totals.sgstPaise,
            igstPaise: totals.igstPaise,
            taxPaise: totals.taxPaise,
            totalPaise: totals.totalPaise,
            notes,
            dueDate,
            issuedAt,
            issuedByAdminId: admin.id,
            issuedByAdminName: admin.name,
            lines: {
              create: normalizedLines.map((l) => ({
                sortOrder: l.sortOrder,
                lineType: l.lineType as B2bInvoiceLineType,
                description: l.description,
                partCode: l.partCode,
                sourcePartId: l.sourcePartId,
                hsnSacCode: l.hsnSacCode,
                quantity: l.quantity,
                unit: l.unit,
                unitPricePaise: l.unitPricePaise,
                totalPaise: l.totalPaise,
              })),
            },
          },
          include: {
            lines: { orderBy: { sortOrder: 'asc' } },
          },
        });

        const finalNumber = formatB2bInvoiceNumber(issuedAt, draftInv.seq);
        const finalized = await tx.b2bInvoice.update({
          where: { id: draftInv.id },
          data: { invoiceNumber: finalNumber },
          include: { lines: { orderBy: { sortOrder: 'asc' } } },
        });

        await tx.b2bWorkOrderEvent.create({
          data: {
            workOrderId: wo.id,
            organizationId: wo.organizationId,
            type: 'INVOICE_ISSUED',
            fromStatus: 'VERIFIED',
            toStatus: 'CLOSED',
            actorType: 'ADMIN',
            actorAdminId: admin.id,
            actorName: admin.name,
            note: `Issued official Mubryx tax invoice ${finalNumber} for ${formatInrFromPaise(totals.totalPaise)} (incl. 18% GST).`,
          },
        });

        return finalized;
      });
    } catch (e: unknown) {
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      ) {
        throw new ConflictException(
          'An invoice has already been issued for this work order.',
        );
      }
      throw e;
    }

    // 3. Generate & store PDF cleanly outside DB transaction
    const withPdf = await this.persistPdfSnapshot(created);

    void this.audit.log({
      userId: admin.id,
      action: 'B2B_INVOICE_ISSUED',
      resourceType: 'B2B_INVOICE',
      resourceId: withPdf.id,
      details: {
        invoiceNumber: withPdf.invoiceNumber,
        workOrderId: withPdf.workOrderId,
        organizationId: withPdf.organizationId,
        branchId: withPdf.branchId,
        subtotalPaise: withPdf.subtotalPaise,
        taxPaise: withPdf.taxPaise,
        totalPaise: withPdf.totalPaise,
      },
    });
    this.notifier.toAdmins(withPdf.workOrderId, 'INVOICE_ISSUED');
    (this.notifier as any).toPortalInvoice?.(withPdf, 'INVOICE_ISSUED');
    if (assignedTechnicianId) {
      void this.notifier.toTechnician(
        withPdf.workOrderId,
        assignedTechnicianId,
        'UPDATED',
      );
    }

    return this.toAdminInvoiceDto(withPdf);
  }

  async getAdminInvoice(invoiceId: string) {
    const inv = await this.prisma.b2bInvoice.findUnique({
      where: { id: invoiceId },
      include: { lines: { orderBy: { sortOrder: 'asc' } } },
    });
    if (!inv) throw new NotFoundException('Invoice not found.');
    return this.toAdminInvoiceDto(inv);
  }

  async settleInvoice(
    invoiceId: string,
    dto: SettleB2bInvoiceDto,
    adminUser: AdminUserRef,
  ) {
    const admin = await this.loadAdminIdentity(adminUser);
    const inv = await this.prisma.b2bInvoice.findUnique({
      where: { id: invoiceId },
      include: { lines: { orderBy: { sortOrder: 'asc' } } },
    });
    if (!inv) throw new NotFoundException('Invoice not found.');
    if (inv.status === 'CANCELLED') {
      throw new BadRequestException('Cancelled invoices cannot be marked settled.');
    }
    if (inv.status === 'DISPUTED') {
      throw new ConflictException(
        'This invoice was rejected by the business owner. Edit and reissue it before marking settled.',
      );
    }
    if (inv.status === 'SETTLED') {
      return this.toAdminInvoiceDto(inv);
    }

    const settledAt = dto.settledAt ? new Date(dto.settledAt) : new Date();
    if (Number.isNaN(settledAt.getTime())) {
      throw new BadRequestException('Invalid settledAt timestamp.');
    }

    const settledReference = cleanMax(dto.reference, 120);

    // Atomic CAS: allow settling ISSUED or ACCEPTED invoices; clear cached PDF before re-uploading.
    const settleResult = await this.prisma.$transaction(async (tx) => {
      const cas = await tx.b2bInvoice.updateMany({
        where: { id: invoiceId, status: { in: ['ISSUED', 'ACCEPTED'] } },
        data: {
          status: 'SETTLED',
          settledAt,
          settledReference,
          settledByAdminId: admin.id,
          pdfStorageKey: null,
          pdfGeneratedAt: null,
        },
      });
      const row = await tx.b2bInvoice.findUnique({
        where: { id: invoiceId },
        include: { lines: { orderBy: { sortOrder: 'asc' } } },
      });
      if (!row) throw new NotFoundException('Invoice not found.');
      if (cas.count === 1) {
        await tx.b2bWorkOrderEvent.create({
          data: {
            workOrderId: row.workOrderId,
            organizationId: row.organizationId,
            type: 'INVOICE_SETTLED',
            actorType: 'ADMIN',
            actorAdminId: admin.id,
            actorName: admin.name,
            internal: true,
            note: `Marked tax invoice ${row.invoiceNumber} settled${settledReference ? ` (Ref: ${settledReference})` : ''}.`,
          },
        });
      }
      return { didSettle: cas.count === 1, row };
    });

    const updated = settleResult.row;
    if (!settleResult.didSettle) {
      if (updated.status === 'DISPUTED') {
        throw new ConflictException(
          'This invoice was just rejected by the business owner. Edit and reissue it before marking settled.',
        );
      }
      if (updated.status === 'CANCELLED') {
        throw new BadRequestException(
          'Cancelled invoices cannot be marked settled.',
        );
      }
      return this.toAdminInvoiceDto(updated);
    }

    // Refresh PDF so the PAID / SETTLED status stamp appears in downloaded copies
    const refreshed = await this.persistPdfSnapshot(updated);

    void this.audit.log({
      userId: admin.id,
      action: 'B2B_INVOICE_SETTLED',
      resourceType: 'B2B_INVOICE',
      resourceId: refreshed.id,
      details: {
        invoiceNumber: refreshed.invoiceNumber,
        organizationId: refreshed.organizationId,
        reference: refreshed.settledReference,
      },
    });
    this.notifier.toAdmins(refreshed.workOrderId, 'INVOICE_SETTLED');
    (this.notifier as any).toPortalInvoice?.(refreshed, 'INVOICE_SETTLED');

    return this.toAdminInvoiceDto(refreshed);
  }

  // ── Admin Edit & Reissue (only after owner rejection / DISPUTED) ──────────

  async reissueInvoice(
    invoiceId: string,
    dto: ReissueB2bInvoiceDto,
    adminUser: AdminUserRef,
  ) {
    const admin = await this.loadAdminIdentity(adminUser);

    const seenSourceParts = new Set<string>();
    const normalizedLines: NormalizedBillLine[] = dto.lines.map((l, idx) => {
      const desc = cleanMax(l.description, 240);
      if (!desc) {
        throw new BadRequestException(`Line #${idx + 1} requires a description.`);
      }
      const rawQty = Number(l.quantity);
      if (!Number.isFinite(rawQty) || rawQty < 0.001 || rawQty > 10000) {
        throw new BadRequestException(
          `Line #${idx + 1} quantity must be between 0.001 and 10000.`,
        );
      }
      const quantity = Math.round(rawQty * 1000) / 1000;
      const unitPricePaise = Math.round(Number(l.unitPricePaise));
      const totalPaise = computeLineTotalPaise(unitPricePaise, quantity);
      const unit = cleanMax(l.unit, 24) || defaultUnitForLineType(l.lineType);
      const hsnSacCode =
        cleanMax(l.hsnSacCode, 24) ||
        (l.lineType === 'SERVICE' ? DEFAULT_HSN_SAC : '8415');
      const sourcePartId = cleanMax(l.sourcePartId, 64);
      if (sourcePartId) {
        if (seenSourceParts.has(sourcePartId)) {
          throw new BadRequestException(
            `Duplicate reference to spare part "${desc}" across invoice lines.`,
          );
        }
        seenSourceParts.add(sourcePartId);
      }
      return {
        sortOrder: idx,
        lineType: l.lineType,
        description: desc,
        partCode: cleanMax(l.partCode, 80),
        sourcePartId,
        hsnSacCode,
        quantity,
        unit,
        unitPricePaise,
        totalPaise,
      };
    });

    const parsedDue = dto.dueDate ? new Date(dto.dueDate) : null;
    if (parsedDue && Number.isNaN(parsedDue.getTime())) {
      throw new BadRequestException('Invalid dueDate format.');
    }
    const orgGstin = cleanMax(dto.organizationGstin, 24)?.toUpperCase() ?? null;
    const notes = cleanTextMax(dto.notes, 1000);
    const reissueNote = cleanTextMax(dto.reissueNote, 500);
    const reissuedAt = new Date();

    const updated = await this.prisma.$transaction(async (tx) => {
      if (tx.$queryRaw) {
        await tx.$queryRaw`SELECT id FROM "b2b_invoices" WHERE id = ${invoiceId} FOR UPDATE`;
      }
      const current = await tx.b2bInvoice.findUnique({
        where: { id: invoiceId },
        include: { lines: { orderBy: { sortOrder: 'asc' } } },
      });
      if (!current) throw new NotFoundException('Invoice not found.');
      if (current.status === 'ACCEPTED') {
        throw new ConflictException(
          'This invoice has been accepted by the business owner and is permanently locked.',
        );
      }
      if (current.status === 'SETTLED') {
        throw new ConflictException(
          'Settled invoices cannot be edited or reissued.',
        );
      }
      if (current.status === 'CANCELLED') {
        throw new ConflictException(
          'Cancelled invoices cannot be edited or reissued.',
        );
      }
      if (current.status !== 'DISPUTED') {
        throw new ConflictException(
          'This invoice is awaiting owner review and can only be edited after the owner rejects it with a reason.',
        );
      }

      const isInterState =
        typeof dto.isInterState === 'boolean'
          ? dto.isInterState
          : current.isInterState;
      const placeOfSupply =
        cleanMax(dto.placeOfSupply, 80) ||
        defaultPlaceOfSupply(current.branchState, isInterState);
      const totals = computeGstBreakdown(normalizedLines, isInterState);
      const nextRevision = (current.revisionNumber ?? 1) + 1;
      const dueDate = parsedDue ?? current.dueDate;

      // Enrich the latest rejected snapshot with reissue metadata for full audit traceability.
      const history = [...parseRevisionHistory(current.revisionHistory)];
      if (
        history.length > 0 &&
        history[history.length - 1].revisionNumber === (current.revisionNumber ?? 1)
      ) {
        history[history.length - 1] = {
          ...history[history.length - 1],
          reissuedAt: reissuedAt.toISOString(),
          reissuedByAdminName: admin.name,
          reissueNote,
        };
      }

      // Validate every caller-supplied sourcePartId belongs to this work order and is billable.
      const referencedPartIds = normalizedLines
        .map((l) => l.sourcePartId)
        .filter((pid): pid is string => Boolean(pid));
      if (referencedPartIds.length > 0) {
        const parts = await tx.b2bJobPart.findMany({
          where: {
            id: { in: Array.from(new Set(referencedPartIds)) },
            workOrderId: current.workOrderId,
            removedAt: null,
          },
          select: { id: true, status: true },
        });
        const statusById = new Map(parts.map((p) => [p.id, p.status]));
        for (const line of normalizedLines) {
          if (!line.sourcePartId) continue;
          const st = statusById.get(line.sourcePartId);
          if (!st) {
            throw new BadRequestException(
              `Referenced spare part "${line.description}" was removed or does not belong to this job.`,
            );
          }
          if (st === 'REJECTED') {
            throw new BadRequestException(
              `Rejected spare part "${line.description}" cannot be billed. Remove it from the bill lines.`,
            );
          }
          if (st === 'PENDING_VERIFICATION') {
            throw new BadRequestException(
              `Spare part "${line.description}" is still pending verification. Approve or remove it before reissuing this bill.`,
            );
          }
        }
      }

      await tx.b2bInvoiceLine.deleteMany({ where: { invoiceId: current.id } });
      const saved = await tx.b2bInvoice.update({
        where: { id: current.id },
        data: {
          status: 'ISSUED',
          revisionNumber: nextRevision,
          organizationGstin: orgGstin,
          serviceChargePaise: totals.serviceChargePaise,
          sparePartsPaise: totals.sparePartsPaise,
          otherFeesPaise: totals.otherFeesPaise,
          subtotalPaise: totals.subtotalPaise,
          gstRatePercent: totals.gstRatePercent,
          isInterState: totals.isInterState,
          placeOfSupply,
          cgstPaise: totals.cgstPaise,
          sgstPaise: totals.sgstPaise,
          igstPaise: totals.igstPaise,
          taxPaise: totals.taxPaise,
          totalPaise: totals.totalPaise,
          notes,
          dueDate,
          issuedAt: reissuedAt,
          reissuedAt,
          reissuedByAdminId: admin.id,
          reissuedByAdminName: admin.name,
          reissueNote,
          // Clear active rejection fields now that the revised bill is awaiting review again;
          // historical rejection remains permanently inside revisionHistory and work-order events.
          rejectedAt: null,
          rejectedByMemberId: null,
          rejectedByMemberName: null,
          rejectionReason: null,
          revisionHistory: history as unknown as Prisma.InputJsonValue,
          pdfStorageKey: null,
          pdfGeneratedAt: null,
          lines: {
            create: normalizedLines.map((l) => ({
              sortOrder: l.sortOrder,
              lineType: l.lineType as B2bInvoiceLineType,
              description: l.description,
              partCode: l.partCode,
              sourcePartId: l.sourcePartId,
              hsnSacCode: l.hsnSacCode,
              quantity: l.quantity,
              unit: l.unit,
              unitPricePaise: l.unitPricePaise,
              totalPaise: l.totalPaise,
            })),
          },
        },
        include: { lines: { orderBy: { sortOrder: 'asc' } } },
      });

      await tx.b2bWorkOrderEvent.create({
        data: {
          workOrderId: saved.workOrderId,
          organizationId: saved.organizationId,
          type: 'INVOICE_REISSUED',
          actorType: 'ADMIN',
          actorAdminId: admin.id,
          actorName: admin.name,
          note: `Reissued invoice ${saved.invoiceNumber} (Rev ${nextRevision}) for ${formatInrFromPaise(totals.totalPaise)} (incl. 18% GST)${reissueNote ? ` — ${reissueNote}` : ''}.`,
        },
      });

      return saved;
    });

    const withPdf = await this.persistPdfSnapshot(updated);

    void this.audit.log({
      userId: admin.id,
      action: 'B2B_INVOICE_REISSUED',
      resourceType: 'B2B_INVOICE',
      resourceId: withPdf.id,
      details: {
        invoiceNumber: withPdf.invoiceNumber,
        workOrderId: withPdf.workOrderId,
        organizationId: withPdf.organizationId,
        revisionNumber: withPdf.revisionNumber,
        subtotalPaise: withPdf.subtotalPaise,
        taxPaise: withPdf.taxPaise,
        totalPaise: withPdf.totalPaise,
        reissueNote,
      },
    });
    this.notifier.toAdmins(withPdf.workOrderId, 'INVOICE_REISSUED');
    (this.notifier as any).toPortalInvoice?.(withPdf, 'INVOICE_REISSUED');

    return this.toAdminInvoiceDto(withPdf);
  }

  // ── Business Owner: Accept (Permanent Lock) / Reject (Request Revision) ───

  private assertOwnerInvoiceAction(actor: B2bActor): void {
    if (!actor.isOwner) {
      throw new ForbiddenException(
        'Only the organization owner can accept or reject a tax invoice.',
      );
    }
  }

  async acceptForOwner(actor: B2bActor, invoiceId: string) {
    this.assertOwnerInvoiceAction(actor);
    const member = await this.prisma.b2bMember.findFirst({
      where: { id: actor.memberId, organizationId: actor.organizationId },
      select: { fullName: true },
    });
    const ownerName = clean(member?.fullName) || 'Organization Owner';
    const acceptedAt = new Date();

    const updated = await this.prisma.$transaction(async (tx) => {
      if (tx.$queryRaw) {
        await tx.$queryRaw`SELECT id FROM "b2b_invoices" WHERE id = ${invoiceId} FOR UPDATE`;
      }
      const inv = await tx.b2bInvoice.findFirst({
        where: { id: invoiceId, organizationId: actor.organizationId },
        include: { lines: { orderBy: { sortOrder: 'asc' } } },
      });
      if (!inv) throw new NotFoundException('Invoice not found.');
      if (inv.status === 'ACCEPTED') {
        return inv;
      }
      if (inv.status === 'SETTLED') {
        throw new ConflictException('This invoice is already settled and locked.');
      }
      if (inv.status === 'CANCELLED') {
        throw new ConflictException('Cancelled invoices cannot be accepted.');
      }
      if (inv.status === 'DISPUTED') {
        throw new ConflictException(
          'This invoice is currently awaiting revision from Mubryx Billing. Wait for the reissued bill before accepting.',
        );
      }

      const saved = await tx.b2bInvoice.update({
        where: { id: inv.id },
        data: {
          status: 'ACCEPTED',
          acceptedAt,
          acceptedByMemberId: actor.memberId,
          acceptedByMemberName: ownerName,
          pdfStorageKey: null,
          pdfGeneratedAt: null,
        },
        include: { lines: { orderBy: { sortOrder: 'asc' } } },
      });

      await tx.b2bWorkOrderEvent.create({
        data: {
          workOrderId: saved.workOrderId,
          organizationId: saved.organizationId,
          type: 'INVOICE_ACCEPTED',
          actorType: 'MEMBER',
          actorMemberId: actor.memberId,
          actorName: ownerName,
          note: `Business owner accepted and permanently locked invoice ${saved.invoiceNumber} (Rev ${saved.revisionNumber ?? 1}).`,
        },
      });

      return saved;
    });

    const withPdf = await this.persistPdfSnapshot(updated);

    void this.audit.log({
      action: 'B2B_INVOICE_ACCEPTED',
      resourceType: 'B2B_INVOICE',
      resourceId: withPdf.id,
      details: {
        invoiceNumber: withPdf.invoiceNumber,
        organizationId: withPdf.organizationId,
        memberId: actor.memberId,
        revisionNumber: withPdf.revisionNumber,
      },
    });
    this.notifier.toAdmins(withPdf.workOrderId, 'INVOICE_ACCEPTED');
    (this.notifier as any).toPortalInvoice?.(withPdf, 'INVOICE_ACCEPTED');

    return this.toPortalInvoiceDto(withPdf);
  }

  async rejectForOwner(
    actor: B2bActor,
    invoiceId: string,
    dto: RejectB2bInvoiceDto,
  ) {
    this.assertOwnerInvoiceAction(actor);
    const reason = cleanTextMax(dto.reason, 500);
    if (!reason || reason.length < 5) {
      throw new BadRequestException({
        field: 'reason',
        message: 'Please provide a clear reason (at least 5 characters) explaining what needs to be changed.',
      });
    }

    const member = await this.prisma.b2bMember.findFirst({
      where: { id: actor.memberId, organizationId: actor.organizationId },
      select: { fullName: true },
    });
    const ownerName = clean(member?.fullName) || 'Organization Owner';
    const rejectedAt = new Date();

    const updated = await this.prisma.$transaction(async (tx) => {
      if (tx.$queryRaw) {
        await tx.$queryRaw`SELECT id FROM "b2b_invoices" WHERE id = ${invoiceId} FOR UPDATE`;
      }
      const inv = await tx.b2bInvoice.findFirst({
        where: { id: invoiceId, organizationId: actor.organizationId },
        include: { lines: { orderBy: { sortOrder: 'asc' } } },
      });
      if (!inv) throw new NotFoundException('Invoice not found.');
      if (inv.status === 'ACCEPTED') {
        throw new ConflictException(
          'This invoice has already been accepted and permanently locked. It cannot be rejected.',
        );
      }
      if (inv.status === 'SETTLED') {
        throw new ConflictException(
          'Settled invoices cannot be rejected.',
        );
      }
      if (inv.status === 'CANCELLED') {
        throw new ConflictException('Cancelled invoices cannot be rejected.');
      }
      if (inv.status === 'DISPUTED') {
        throw new ConflictException(
          'This invoice has already been sent back for revision.',
        );
      }

      const history = [...parseRevisionHistory(inv.revisionHistory)];
      const snapshot: InvoiceRevisionEntry = {
        revisionNumber: inv.revisionNumber ?? 1,
        outcome: 'REJECTED',
        issuedAt: inv.issuedAt.toISOString(),
        issuedByAdminName: inv.reissuedByAdminName || inv.issuedByAdminName,
        subtotalPaise: inv.subtotalPaise,
        taxPaise: inv.taxPaise,
        totalPaise: inv.totalPaise,
        serviceChargePaise: inv.serviceChargePaise,
        sparePartsPaise: inv.sparePartsPaise,
        otherFeesPaise: inv.otherFeesPaise,
        organizationGstin: inv.organizationGstin,
        isInterState: inv.isInterState,
        placeOfSupply: inv.placeOfSupply,
        dueDate: inv.dueDate.toISOString(),
        notes: inv.notes,
        lines: inv.lines.map((l) => ({
          lineType: l.lineType,
          description: l.description,
          partCode: l.partCode,
          hsnSacCode: l.hsnSacCode,
          quantity: l.quantity,
          unit: l.unit,
          unitPricePaise: l.unitPricePaise,
          totalPaise: l.totalPaise,
        })),
        rejectedAt: rejectedAt.toISOString(),
        rejectedByMemberName: ownerName,
        rejectionReason: reason,
        reissuedAt: null,
        reissuedByAdminName: null,
        reissueNote: null,
      };
      history.push(snapshot);

      const saved = await tx.b2bInvoice.update({
        where: { id: inv.id },
        data: {
          status: 'DISPUTED',
          rejectedAt,
          rejectedByMemberId: actor.memberId,
          rejectedByMemberName: ownerName,
          rejectionReason: reason,
          revisionHistory: history as unknown as Prisma.InputJsonValue,
          pdfStorageKey: null,
          pdfGeneratedAt: null,
        },
        include: { lines: { orderBy: { sortOrder: 'asc' } } },
      });

      await tx.b2bWorkOrderEvent.create({
        data: {
          workOrderId: saved.workOrderId,
          organizationId: saved.organizationId,
          type: 'INVOICE_REJECTED',
          actorType: 'MEMBER',
          actorMemberId: actor.memberId,
          actorName: ownerName,
          note: `Business owner rejected invoice ${saved.invoiceNumber} (Rev ${saved.revisionNumber ?? 1}) for revision: ${reason}`,
        },
      });

      return saved;
    });

    const withPdf = await this.persistPdfSnapshot(updated);

    void this.audit.log({
      action: 'B2B_INVOICE_REJECTED',
      resourceType: 'B2B_INVOICE',
      resourceId: withPdf.id,
      details: {
        invoiceNumber: withPdf.invoiceNumber,
        organizationId: withPdf.organizationId,
        memberId: actor.memberId,
        revisionNumber: withPdf.revisionNumber,
        reason,
      },
    });
    this.notifier.toAdmins(withPdf.workOrderId, 'INVOICE_DISPUTED');
    (this.notifier as any).toPortalInvoice?.(withPdf, 'INVOICE_DISPUTED');

    return this.toPortalInvoiceDto(withPdf);
  }

  async getAdminInvoicePdf(
    invoiceId: string,
  ): Promise<{ buffer: Buffer; fileName: string }> {
    const inv = await this.prisma.b2bInvoice.findUnique({
      where: { id: invoiceId },
      include: { lines: { orderBy: { sortOrder: 'asc' } } },
    });
    if (!inv) throw new NotFoundException('Invoice not found.');
    return this.resolveOrGeneratePdf(inv);
  }

  // ── Business Owner / Billing Portal Methods ───────────────────────────────

  async listForPortal(
    actor: B2bActor,
    query: { branchId?: string; status?: string; search?: string },
  ) {
    this.assertPortalBillingAccess(actor);

    const canSeeAllBranches = actor.isOwner;
    if (!canSeeAllBranches && actor.branchIds.length === 0) {
      return {
        items: [],
        pendingWorkOrders: [],
        summary: {
          totalCount: 0,
          issuedCount: 0,
          settledCount: 0,
          pendingBillCount: 0,
          totalBilledMinor: 0,
          outstandingMinor: 0,
        },
      };
    }

    const where: Prisma.B2bInvoiceWhereInput = {
      organizationId: actor.organizationId,
      status: { not: 'CANCELLED' },
    };

    const pendingWoWhere: Prisma.B2bWorkOrderWhereInput = {
      organizationId: actor.organizationId,
      status: 'VERIFIED',
      isWarrantyReopen: false,
      invoice: { is: null },
    };

    if (query.branchId) {
      if (!canSeeAllBranches && !actor.branchIds.includes(query.branchId)) {
        throw new ForbiddenException('You do not have access to this branch.');
      }
      where.branchId = query.branchId;
      pendingWoWhere.branchId = query.branchId;
    } else if (!canSeeAllBranches) {
      where.branchId = { in: actor.branchIds };
      pendingWoWhere.branchId = { in: actor.branchIds };
    }

    const statusParam = cleanMax(query.status, 24)?.toUpperCase();
    if (
      statusParam === 'ISSUED' ||
      statusParam === 'ACCEPTED' ||
      statusParam === 'DISPUTED' ||
      statusParam === 'SETTLED'
    ) {
      where.status = statusParam;
    }

    const term = cleanMax(query.search, 80);
    if (term) {
      where.OR = [
        { invoiceNumber: { contains: term, mode: 'insensitive' } },
        { requestNumber: { contains: term, mode: 'insensitive' } },
        { branchName: { contains: term, mode: 'insensitive' } },
        { serviceTitle: { contains: term, mode: 'insensitive' } },
      ];
      pendingWoWhere.OR = [
        { requestNumber: { contains: term, mode: 'insensitive' } },
        { branchName: { contains: term, mode: 'insensitive' } },
        { serviceTitle: { contains: term, mode: 'insensitive' } },
      ];
    }

    const [rows, totalCount, grouped, pendingRows, pendingBillCount] =
      await Promise.all([
        this.prisma.b2bInvoice.findMany({
          where,
          orderBy: [{ issuedAt: 'desc' }, { id: 'desc' }],
          take: 200,
        }),
        this.prisma.b2bInvoice.count({ where }),
        this.prisma.b2bInvoice.groupBy({
          by: ['status'],
          where,
          _count: { _all: true },
          _sum: { totalPaise: true },
        }),
        this.prisma.b2bWorkOrder.findMany({
          where: pendingWoWhere,
          orderBy: [{ verifiedAt: 'desc' }, { createdAt: 'desc' }],
          take: 50,
          select: {
            id: true,
            requestNumber: true,
            branchId: true,
            branchName: true,
            branchCode: true,
            serviceTitle: true,
            categoryName: true,
            isWarrantyReopen: true,
            reopenCount: true,
            verifiedAt: true,
            completedAt: true,
            assignedTechnician: {
              select: {
                fullName: true,
                user: { select: { name: true } },
              },
            },
          },
        }),
        this.prisma.b2bWorkOrder.count({ where: pendingWoWhere }),
      ]);

    const items = rows.map((r) =>
      this.toPortalInvoiceDto({ ...r, lines: [] }),
    );
    const pendingWorkOrders = pendingRows.map((w) => ({
      id: w.id,
      requestNumber: w.requestNumber,
      branchId: w.branchId,
      branchName: w.branchName,
      branchCode: w.branchCode,
      serviceTitle: w.serviceTitle,
      categoryName: w.categoryName,
      isWarrantyReopen: w.isWarrantyReopen,
      reopenCount: w.reopenCount,
      verifiedAt: w.verifiedAt?.toISOString() ?? null,
      completedAt: w.completedAt?.toISOString() ?? null,
      technicianName:
        clean(w.assignedTechnician?.fullName) ??
        clean(w.assignedTechnician?.user.name) ??
        null,
    }));
    let totalBilledMinor = 0;
    let settledMinor = 0;
    let issuedCount = 0;
    let settledCount = 0;

    for (const g of grouped) {
      const amt = g._sum.totalPaise ?? 0;
      const cnt = g._count._all ?? 0;
      totalBilledMinor += amt;
      if (g.status === 'SETTLED') {
        settledMinor += amt;
        settledCount += cnt;
      } else {
        issuedCount += cnt;
      }
    }

    return {
      items,
      pendingWorkOrders,
      truncated: totalCount > rows.length,
      summary: {
        totalCount,
        issuedCount,
        settledCount,
        pendingBillCount,
        totalBilledMinor,
        outstandingMinor: totalBilledMinor - settledMinor,
      },
    };
  }

  async getForPortal(actor: B2bActor, invoiceId: string) {
    this.assertPortalBillingAccess(actor);
    const inv = await this.findPortalInvoiceOrThrow(actor, invoiceId);
    return this.toPortalInvoiceDto(inv);
  }

  async getPortalPdf(
    actor: B2bActor,
    invoiceId: string,
  ): Promise<{ buffer: Buffer; fileName: string }> {
    this.assertPortalBillingAccess(actor);
    const inv = await this.findPortalInvoiceOrThrow(actor, invoiceId);
    return this.resolveOrGeneratePdf(inv);
  }

  // ── Internal Helpers ──────────────────────────────────────────────────────

  private async loadAdminIdentity(
    adminUser: AdminUserRef,
  ): Promise<{ id: string; name: string }> {
    const initial = resolveAdminIdentity(adminUser);
    if (typeof adminUser !== 'string') return initial;
    const row = await this.prisma.user
      .findUnique({
        where: { id: adminUser },
        select: { id: true, name: true, email: true },
      })
      .catch(() => null);
    if (!row) return initial;
    return resolveAdminIdentity(row);
  }

  private assertPortalBillingAccess(actor: B2bActor): void {
    const caps = toCapabilities(actor);
    if (!caps.canReadBilling) {
      throw new ForbiddenException(
        'Only organization owners, admins, or billing contacts can view invoices.',
      );
    }
  }

  private async findPortalInvoiceOrThrow(
    actor: B2bActor,
    invoiceId: string,
  ): Promise<PrintableB2bInvoice> {
    const canSeeAllBranches = actor.isOwner;
    const inv = await this.prisma.b2bInvoice.findFirst({
      where: {
        id: invoiceId,
        organizationId: actor.organizationId,
        status: { not: 'CANCELLED' },
        ...(canSeeAllBranches ? {} : { branchId: { in: actor.branchIds } }),
      },
      include: { lines: { orderBy: { sortOrder: 'asc' } } },
    });
    if (!inv) throw new NotFoundException('Invoice not found.');
    return inv;
  }

  private async persistPdfSnapshot(
    invoice: PrintableB2bInvoice,
  ): Promise<PrintableB2bInvoice> {
    try {
      const buffer = await this.pdfGenerator.generateTaxInvoicePdf(invoice);
      const rev = invoice.revisionNumber ?? 1;
      const key = `b2b/invoices/${invoice.organizationId}/${invoice.invoiceNumber}-r${rev}-${invoice.status}-${Date.now()}.pdf`;
      await this.storage.upload({
        key,
        buffer,
        mimeType: 'application/pdf',
        isPrivate: true,
        metadata: {
          invoiceId: invoice.id,
          invoiceNumber: invoice.invoiceNumber,
          organizationId: invoice.organizationId,
          revisionNumber: String(rev),
          status: invoice.status,
        },
      });
      // CAS guard ensures a slower stale render never overwrites a newer revision/status PDF.
      const upd = await this.prisma.b2bInvoice.updateMany({
        where: {
          id: invoice.id,
          status: invoice.status,
          revisionNumber: rev,
        },
        data: { pdfStorageKey: key, pdfGeneratedAt: new Date() },
      });
      if (upd.count === 1) {
        return { ...invoice, pdfStorageKey: key, pdfGeneratedAt: new Date() };
      }
      const latest = await this.prisma.b2bInvoice.findUnique({
        where: { id: invoice.id },
        include: { lines: { orderBy: { sortOrder: 'asc' } } },
      });
      return latest ?? invoice;
    } catch (err: unknown) {
      this.logger.warn(
        `PDF upload deferred for ${invoice.invoiceNumber}: ${(err as Error)?.message}`,
      );
      return invoice;
    }
  }

  private async resolveOrGeneratePdf(
    invoice: PrintableB2bInvoice,
  ): Promise<{ buffer: Buffer; fileName: string }> {
    const fileName = `${invoice.invoiceNumber}.pdf`;
    if (invoice.pdfStorageKey && this.storage.getObjectBuffer) {
      try {
        const cached = await this.storage.getObjectBuffer(
          invoice.pdfStorageKey,
        );
        if (cached && cached.length > 0) {
          return { buffer: cached, fileName };
        }
      } catch (err: unknown) {
        this.logger.warn(
          `Cached PDF read failed for ${invoice.invoiceNumber}; regenerating: ${(err as Error)?.message}`,
        );
      }
    }
    const buffer = await this.pdfGenerator.generateTaxInvoicePdf(invoice);
    return { buffer, fileName };
  }

  private toAdminInvoiceDto(
    inv: PrintableB2bInvoice,
  ) {
    return {
      id: inv.id,
      invoiceNumber: inv.invoiceNumber,
      workOrderId: inv.workOrderId,
      organizationId: inv.organizationId,
      organizationName: inv.organizationName,
      organizationLegalName: inv.organizationLegalName,
      organizationCode: inv.organizationCode,
      organizationGstin: inv.organizationGstin,
      branchId: inv.branchId,
      branchName: inv.branchName,
      branchCode: inv.branchCode,
      branchAddress: `${inv.branchAddress}, ${inv.branchCity}, ${inv.branchState} - ${inv.branchPinCode}`,
      branchState: inv.branchState,
      requestNumber: inv.requestNumber,
      serviceId: inv.serviceId,
      serviceTitle: inv.serviceTitle,
      categoryName: inv.categoryName,
      technicianName: inv.technicianName,
      issueCause: inv.issueCause,
      workSummary: inv.workSummary,
      resolution: inv.resolution,
      serviceDate: inv.serviceDate?.toISOString() ?? null,
      completedAt: inv.completedAt?.toISOString() ?? null,
      status: inv.status,
      currency: 'INR' as const,
      serviceChargePaise: inv.serviceChargePaise,
      sparePartsPaise: inv.sparePartsPaise,
      otherFeesPaise: inv.otherFeesPaise,
      subtotalPaise: inv.subtotalPaise,
      gstRatePercent: inv.gstRatePercent,
      isInterState: inv.isInterState,
      placeOfSupply: inv.placeOfSupply,
      cgstPaise: inv.cgstPaise,
      sgstPaise: inv.sgstPaise,
      igstPaise: inv.igstPaise,
      taxPaise: inv.taxPaise,
      totalPaise: inv.totalPaise,
      notes: inv.notes,
      dueDate: inv.dueDate.toISOString(),
      issuedAt: inv.issuedAt.toISOString(),
      issuedByAdminName: inv.issuedByAdminName,
      revisionNumber: inv.revisionNumber ?? 1,
      acceptedAt: inv.acceptedAt?.toISOString() ?? null,
      acceptedByMemberName: inv.acceptedByMemberName ?? null,
      rejectedAt: inv.rejectedAt?.toISOString() ?? null,
      rejectedByMemberName: inv.rejectedByMemberName ?? null,
      rejectionReason: inv.rejectionReason ?? null,
      reissuedAt: inv.reissuedAt?.toISOString() ?? null,
      reissuedByAdminName: inv.reissuedByAdminName ?? null,
      reissueNote: inv.reissueNote ?? null,
      revisionHistory: parseRevisionHistory(inv.revisionHistory),
      settledAt: inv.settledAt?.toISOString() ?? null,
      settledReference: inv.settledReference,
      pdfReady: true,
      lines: inv.lines.map((l) => ({
        id: l.id,
        lineType: l.lineType,
        description: l.description,
        partCode: l.partCode,
        sourcePartId: l.sourcePartId,
        hsnSacCode: l.hsnSacCode,
        quantity: l.quantity,
        unit: l.unit,
        unitPricePaise: l.unitPricePaise,
        totalPaise: l.totalPaise,
      })),
    };
  }

  private toPortalInvoiceDto(inv: PrintableB2bInvoice) {
    return {
      id: inv.id,
      invoiceNumber: inv.invoiceNumber,
      workOrderId: inv.workOrderId,
      requestNumber: inv.requestNumber,
      branchId: inv.branchId,
      branchName: inv.branchName,
      branchCode: inv.branchCode,
      branchAddress: `${inv.branchAddress}, ${inv.branchCity}, ${inv.branchState} - ${inv.branchPinCode}`,
      organizationName: inv.organizationName,
      organizationLegalName: inv.organizationLegalName,
      organizationGstin: inv.organizationGstin,
      serviceTitle: inv.serviceTitle,
      categoryName: inv.categoryName,
      technicianName: inv.technicianName,
      workSummary: inv.workSummary,
      status: inv.status,
      currency: 'INR' as const,
      serviceChargeMinor: inv.serviceChargePaise,
      sparePartsMinor: inv.sparePartsPaise,
      otherFeesMinor: inv.otherFeesPaise,
      subtotalMinor: inv.subtotalPaise,
      gstRatePercent: inv.gstRatePercent,
      isInterState: inv.isInterState,
      placeOfSupply: inv.placeOfSupply,
      cgstMinor: inv.cgstPaise,
      sgstMinor: inv.sgstPaise,
      igstMinor: inv.igstPaise,
      taxMinor: inv.taxPaise,
      totalMinor: inv.totalPaise,
      notes: inv.notes,
      issuedByAdminName: inv.issuedByAdminName,
      issuedAt: inv.issuedAt.toISOString(),
      dueDate: inv.dueDate.toISOString(),
      revisionNumber: inv.revisionNumber ?? 1,
      acceptedAt: inv.acceptedAt?.toISOString() ?? null,
      acceptedByMemberName: inv.acceptedByMemberName ?? null,
      rejectedAt: inv.rejectedAt?.toISOString() ?? null,
      rejectedByMemberName: inv.rejectedByMemberName ?? null,
      rejectionReason: inv.rejectionReason ?? null,
      reissuedAt: inv.reissuedAt?.toISOString() ?? null,
      reissuedByAdminName: inv.reissuedByAdminName ?? null,
      reissueNote: inv.reissueNote ?? null,
      revisionHistory: parseRevisionHistory(inv.revisionHistory),
      settledAt: inv.settledAt?.toISOString() ?? null,
      settledReference: inv.settledReference ?? null,
      pdfReady: true,
      lines: inv.lines.map((l) => ({
        id: l.id,
        description: l.description,
        lineType: l.lineType,
        partCode: l.partCode,
        hsnSacCode: l.hsnSacCode,
        unit: l.unit,
        approvedQty: l.quantity,
        unitRateMinor: l.unitPricePaise,
        totalMinor: l.totalPaise,
      })),
    };
  }
}
