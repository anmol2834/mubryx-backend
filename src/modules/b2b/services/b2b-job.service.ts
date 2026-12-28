import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { Prisma } from '../../../generated/prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditLogService } from '../../admin/services/audit-log.service';
import { PartCatalogService } from '../../parts-catalog/part-catalog.service';
import { checkIdempotencyKey, checkQuantity, checkUnit } from '../../parts-catalog/part-usage.util';
import { B2bThrottleService } from './b2b-throttle.service';
import { B2bTechnicianService } from './b2b-technician.service';
import { B2bJobNotifierService } from './b2b-job-notifier.service';
import {
  B2bDayReportService,
  FAR_FROM_SITE_METERS,
  distanceMeters,
  firstOwedDay,
  istDayEnd,
} from './b2b-day-report.service';
import {
  B2bWorkOrderMediaService,
  sniffImage,
} from './b2b-work-order-media.service';
import {
  clampLimit,
  clean,
  cleanText,
  decodeKeyset,
  encodeKeyset,
  keysetWhere,
  MAX_PHOTO_BYTES,
  type MultipartPart,
  type MultipartRequest,
} from './b2b-work-order.service';
import {
  AdminAssignJobDto,
  JobCompleteDto,
  JobDayReportDto,
  JobDiagnosisDto,
  JobMarkNewFaultDto,
  JobNotAvailableDto,
  JobPartDto,
  JobPhotoKind,
  JobStartDto,
} from '../dto/b2b-job.dto';
import { JOB_PHOTO_KINDS } from '../dto/b2b-job.dto';
import {
  B2B_WARRANTY_DAYS,
  NEW_FAULT_RESOLUTION,
  REOPEN_ELIGIBLE_INVOICE_STATUSES,
  computeWarrantyExpiresAt,
  computeWarrantyMeta,
  resolveWarrantyRootId,
} from '../b2b-warranty.util';

/** Wrong code attempts before a code locks (the business regenerates it). */
export const MAX_CODE_ATTEMPTS = 5;
const MAX_ACTIVE_PARTS = 50;
const PHOTO_LIMITS: Record<JobPhotoKind, number> = {
  DIAGNOSIS: 8,
  PART: 20,
  COMPLETION: 8,
};
const ACTIVE_JOB_STATUSES = ['ASSIGNED', 'IN_PROGRESS'] as const;
const HISTORY_STATUSES = ['VERIFIED', 'CLOSED', 'CANCELLED'] as const;

/** Causes that are damage on site: a photo of the damage is always required. */
export const DAMAGE_CAUSES = [
  'RAT_BITE',
  'PHYSICAL_DAMAGE',
  'WATER_DAMAGE',
  'ELECTRICAL_SURGE',
];

type Tab = 'available' | 'active' | 'history';

interface Tech {
  id: string;
  userId: string;
  fullName: string;
  phone: string | null;
  workforceMode: 'TASK_BASED' | 'JOB_BASED';
  skillIds: string[];
  skillSlugs: string[];
}

interface Scope {
  organizationId: string;
  organizationName: string;
  pins: string[];
}

/** India working day for daily remarks, stored as a DATE. */
export function istWorkDate(at = new Date()): Date {
  const t = new Date(at.getTime() + 330 * 60_000);
  return new Date(
    Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()),
  );
}
const dayKey = (d: Date) => d.toISOString().slice(0, 10);

export function newCode(): string {
  return crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
}

function sameCode(given: string, expected: string | null): boolean {
  if (!expected || given.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

function err(
  status: HttpStatus,
  message: string,
  errorCode: string,
  field?: string,
): HttpException {
  return new HttpException(
    { message, errorCode, ...(field ? { field } : {}) },
    status,
  );
}

const JOB_ROW_SELECT = {
  id: true,
  requestNumber: true,
  organizationId: true,
  branchId: true,
  status: true,
  urgency: true,
  version: true,
  serviceTitle: true,
  categoryName: true,
  categorySlug: true,
  serviceImage: true,
  categoryImage: true,
  issueSummary: true,
  preferredWindow: true,
  building: true,
  floor: true,
  room: true,
  branchName: true,
  branchAddress: true,
  branchCity: true,
  branchPinCode: true,
  assignedTechnicianId: true,
  assignedAt: true,
  startedAt: true,
  completedAt: true,
  verifiedAt: true,
  isWarrantyReopen: true,
  reopenedFromId: true,
  warrantyRootId: true,
  warrantyExpiresAt: true,
  reopenCount: true,
  reopenReason: true,
  previousTechnicianId: true,
  previousTechnicianName: true,
  unavailableTechnicianIds: true,
  createdAt: true,
  updatedAt: true,
  organization: { select: { displayName: true } },
  _count: { select: { attachments: true } },
} satisfies Prisma.B2bWorkOrderSelect;

type JobRow = Prisma.B2bWorkOrderGetPayload<{ select: typeof JOB_ROW_SELECT }>;

function toJobRow(w: JobRow) {
  return {
    id: w.id,
    requestNumber: w.requestNumber,
    status: w.status,
    urgency: w.urgency,
    version: w.version,
    serviceTitle: w.serviceTitle,
    serviceCategory: w.categoryName,
    categorySlug: w.categorySlug,
    serviceImage: w.serviceImage ?? w.categoryImage ?? null,
    issueSummary: w.issueSummary,
    preferredWindow: w.preferredWindow,
    location:
      [w.building, w.floor && `Floor ${w.floor}`, w.room && `Room ${w.room}`]
        .filter(Boolean)
        .join(' · ') || null,
    organizationId: w.organizationId,
    organizationName: w.organization.displayName,
    branchName: w.branchName,
    branchAddress: [w.branchAddress, w.branchCity].filter(Boolean).join(', '),
    branchPinCode: w.branchPinCode,
    photoCount: w._count.attachments,
    isWarrantyReopen: w.isWarrantyReopen,
    reopenCount: w.reopenCount,
    reopenReason: w.reopenReason,
    previousTechnicianName: w.previousTechnicianName,
    assignedAt: w.assignedAt?.toISOString() ?? null,
    startedAt: w.startedAt?.toISOString() ?? null,
    completedAt: w.completedAt?.toISOString() ?? null,
    createdAt: w.createdAt.toISOString(),
    updatedAt: w.updatedAt.toISOString(),
  };
}

/** Completion proof must be taken after the repair: after diagnosis and the last part. */
function repairDoneAt(
  diagnosedAt: Date | null,
  lastPartAt: Date | null | undefined,
): Date {
  const t = Math.max(diagnosedAt?.getTime() ?? 0, lastPartAt?.getTime() ?? 0);
  return new Date(t);
}

/** Less than this between start and finish is flagged for review. */
const QUICK_COMPLETION_MS = 15 * 60_000;

/** The next thing to do on a job, for the list (the server's checklist decides). */
function stageOf(w: {
  status: string;
  issueCause: string | null;
  noPartsUsed: boolean;
  diagnosedAt: Date | null;
  parts: { createdAt: Date }[];
  jobPhotos: { kind: string; createdAt: Date }[];
  /** Today's report rows (India date) for this job. */
  remarks: unknown[];
}):
  | 'ACCEPT'
  | 'START'
  | 'DIAGNOSE'
  | 'PARTS'
  | 'PROOF'
  | 'REPORT'
  | 'FINISH'
  | null {
  if (w.status === 'PENDING_ASSIGNMENT') return 'ACCEPT';
  if (w.status === 'ASSIGNED') return 'START';
  if (w.status !== 'IN_PROGRESS') return null;
  if (!w.issueCause || !w.jobPhotos.some((p) => p.kind === 'DIAGNOSIS'))
    return 'DIAGNOSE';
  if (!w.parts.length && !w.noPartsUsed) return 'PARTS';
  const after = repairDoneAt(w.diagnosedAt, w.parts[0]?.createdAt);
  if (!w.jobPhotos.some((p) => p.kind === 'COMPLETION' && p.createdAt >= after))
    return 'PROOF';
  if (!w.remarks.length) return 'REPORT';
  return 'FINISH';
}

/**
 * Mubryx Business field work for dedicated (job-based) technicians.
 *
 * Isolation: a technician only ever sees jobs of businesses they hold an
 * ACTIVE dedicated assignment with, and only open jobs whose branch PIN that
 * assignment covers. Removal from a business releases their open jobs there.
 *
 * Lifecycle: PENDING_ASSIGNMENT → (accept / admin assign) ASSIGNED →
 * (start code from the business) IN_PROGRESS → (checklist + happy code)
 * VERIFIED, which is "ready for billing". The checklist is enforced here,
 * not in the app, in this order: diagnosis (photo + cause), spare parts or
 * an explicit "no parts used", a working-demo photo, today's report, and no
 * missed past reports; then the happy code and the result. The bill's work
 * summary is today's report unless an older app still sends one.
 *
 * Every write is a compare-and-set on (status, assignee[, version]); every
 * change appends an event, and deliveries go out after commit.
 */
@Injectable()
export class B2bJobService {
  private readonly logger = new Logger(B2bJobService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly media: B2bWorkOrderMediaService,
    private readonly throttle: B2bThrottleService,
    private readonly technicians: B2bTechnicianService,
    private readonly notifier: B2bJobNotifierService,
    private readonly audit: AuditLogService,
    private readonly dayReports: B2bDayReportService,
    private readonly catalog: PartCatalogService,
  ) {}

  /** Settle the day-report ledger before a job changes hands. */
  settleJob(
    workOrderId: string,
    tx?: any,
  ): Promise<Set<string>> {
    return this.dayReports.settleJob(workOrderId, tx);
  }

  /** Exposed so B2bWorkOrderService.reopen() shares the exact CSPRNG code generator. */
  generateCode(): string {
    return newCode();
  }

  /**
   * Returns eligible dedicated technicians STRICTLY within `job.organizationId`
   * (active assignment, branch PIN covered, approved, active user, JOB_BASED,
   * and skill matching `job.categorySlug` or its parent category).
   * Never routes outside the organization.
   */
  async resolveReopenTechPool(
    db: PrismaService | Prisma.TransactionClient,
    job: {
      organizationId: string;
      branchPinCode: string;
      categorySlug: string;
    },
    excludeIds: readonly string[],
  ): Promise<
    Array<{
      technicianId: string;
      userId: string;
      fullName: string;
      phone: string | null;
      activeJobs: number;
    }>
  > {
    const excluded = new Set(excludeIds.filter(Boolean));
    const slugLower = String(job.categorySlug ?? '').trim().toLowerCase();
    // Fail closed if category slug is missing so unrelated techs never receive a job.
    if (!slugLower) return [];

    const assignments = await db.b2bTechnicianAssignment.findMany({
      where: {
        organizationId: job.organizationId,
        status: 'ACTIVE',
        coveredPinCodes: { has: job.branchPinCode },
        organization: { status: 'ACTIVE' },
        technician: {
          onboardingStatus: 'APPROVED',
          workforceMode: 'JOB_BASED',
          user: { isActive: true },
        },
      },
      select: {
        technicianId: true,
        technician: {
          select: {
            id: true,
            userId: true,
            fullName: true,
            user: { select: { phone: true } },
            skills: { select: { id: true, slug: true } },
          },
        },
      },
    });

    if (!assignments.length) return [];

    // Resolve category parent (and up to 2 ancestor levels) so parent-skill techs match.
    const cat = await db.category.findFirst({
      where: { slug: { equals: slugLower, mode: 'insensitive' } },
      select: {
        id: true,
        slug: true,
        parentId: true,
        parent: { select: { id: true, parentId: true } },
      },
    });
    const validCatIds = new Set(
      [cat?.id, cat?.parentId, cat?.parent?.parentId].filter(
        (v): v is string => Boolean(v),
      ),
    );

    const eligible = assignments
      .filter((a) => {
        if (excluded.has(a.technicianId)) return false;
        const skills = a.technician.skills ?? [];
        if (!skills.length) return false;
        return skills.some(
          (s) =>
            validCatIds.has(s.id) ||
            String(s.slug ?? '').trim().toLowerCase() === slugLower,
        );
      })
      .map((a) => ({
        technicianId: a.technicianId,
        userId: a.technician.userId,
        fullName: a.technician.fullName ?? 'Technician',
        phone: a.technician.user?.phone ?? null,
      }));

    if (!eligible.length) return [];

    const loads = await db.b2bWorkOrder.groupBy({
      by: ['assignedTechnicianId'],
      where: {
        assignedTechnicianId: { in: eligible.map((e) => e.technicianId) },
        status: { in: ['ASSIGNED', 'IN_PROGRESS'] },
      },
      _count: { _all: true },
    });
    const loadMap = new Map(
      loads.map((l) => [l.assignedTechnicianId, l._count._all]),
    );

    return eligible
      .map((e) => ({ ...e, activeJobs: loadMap.get(e.technicianId) ?? 0 }))
      .sort(
        (a, b) =>
          a.activeJobs - b.activeJobs || a.fullName.localeCompare(b.fullName),
      );
  }

  notifySettledTechnician(workOrderId: string, technicianId: string): void {
    void this.notifier.toTechnician(workOrderId, technicianId, 'UPDATED');
    this.notifier.toAdmins(workOrderId, 'REMARK_MISSED');
  }

  // ── Identity & scope ─────────────────────────────────────────────────────

  private async me(userId: string): Promise<Tech> {
    const t = await this.prisma.technicianProfile.findUnique({
      where: { userId },
      select: {
        id: true,
        userId: true,
        fullName: true,
        workforceMode: true,
        onboardingStatus: true,
        user: { select: { isActive: true, phone: true } },
        skills: { select: { id: true, slug: true } },
      },
    });
    if (!t) throw new ForbiddenException('Technician profile not found.');
    if (t.onboardingStatus !== 'APPROVED' || !t.user?.isActive) {
      throw err(
        HttpStatus.FORBIDDEN,
        'Your technician account is not active.',
        'TECHNICIAN_INACTIVE',
      );
    }
    const skillRows = Array.isArray(t.skills) ? t.skills : [];
    const directSkillIds = skillRows.map((s) => s.id);
    const childCategories = directSkillIds.length
      ? await this.prisma.category.findMany({
          where: { parentId: { in: directSkillIds } },
          select: { id: true, slug: true },
        })
      : [];
    const skillIds = Array.from(
      new Set([...directSkillIds, ...childCategories.map((c) => c.id)]),
    );
    const skillSlugs = Array.from(
      new Set(
        [...skillRows, ...childCategories]
          .map((s) => String(s.slug ?? '').trim().toLowerCase())
          .filter(Boolean),
      ),
    );
    return {
      id: t.id,
      userId: t.userId,
      fullName: t.fullName ?? 'Technician',
      phone: t.user.phone ?? null,
      workforceMode: t.workforceMode,
      skillIds,
      skillSlugs,
    };
  }

  private async scopes(technicianId: string): Promise<Scope[]> {
    const rows = await this.prisma.b2bTechnicianAssignment.findMany({
      where: { technicianId, status: 'ACTIVE' },
      select: {
        organizationId: true,
        coveredPinCodes: true,
        organization: { select: { displayName: true } },
      },
    });
    return rows.map((r) => ({
      organizationId: r.organizationId,
      organizationName: r.organization.displayName,
      pins: r.coveredPinCodes,
    }));
  }

  /** Open jobs this technician may accept (job-based, covered PIN, live branch, matching skill). */
  private availableWhere(
    tech: Tech,
    scopes: Scope[],
  ): Prisma.B2bWorkOrderWhereInput | null {
    if (tech.workforceMode !== 'JOB_BASED') return null;
    if (tech.skillSlugs.length === 0) return null;
    const or = scopes
      .filter((s) => s.pins.length > 0)
      .map((s) => ({
        organizationId: s.organizationId,
        branchPinCode: { in: s.pins },
      }));
    if (!or.length) return null;
    return {
      status: 'PENDING_ASSIGNMENT',
      assignedTechnicianId: null,
      AND: [
        {
          OR: tech.skillSlugs.map((slug) => ({
            categorySlug: { equals: slug, mode: 'insensitive' as const },
          })),
        },
        { OR: or },
      ],
      organization: { status: 'ACTIVE' },
      branch: { isActive: true, status: 'APPROVED' },
    };
  }

  private mineWhere(
    tech: Tech,
    scopes: Scope[],
    statuses: readonly string[],
  ): Prisma.B2bWorkOrderWhereInput {
    return {
      assignedTechnicianId: tech.id,
      organizationId: { in: scopes.map((s) => s.organizationId) },
      status: { in: statuses as Prisma.EnumB2bWorkOrderStatusFilter['in'] },
    };
  }

  /** The job, if this technician may see it (open to them, or theirs). */
  private async visibleJob(tech: Tech, scopes: Scope[], id: string) {
    const available = this.availableWhere(tech, scopes);
    const w = await this.prisma.b2bWorkOrder.findFirst({
      where: {
        id: String(id ?? '').slice(0, 64),
        OR: [
          this.mineWhere(tech, scopes, [
            ...ACTIVE_JOB_STATUSES,
            ...HISTORY_STATUSES,
          ]),
          ...(available ? [available] : []),
        ],
      },
      select: {
        id: true,
        organizationId: true,
        status: true,
        version: true,
        assignedTechnicianId: true,
      },
    });
    if (!w) throw new NotFoundException('Job not found.');
    return w;
  }

  /** The technician's own job in one of `statuses`, with the version to CAS on. */
  /**
   * The day-report lock check and the job load run side by side (each write
   * saves a round of database trips). A missed day report still wins over
   * any problem with the job itself, as before.
   */
  private async lockedJob(tech: Tech, id: string, statuses: readonly string[]) {
    const [lock, job] = await Promise.allSettled([
      this.dayReports.assertNotLocked(tech.id),
      this.ownJob(tech, id, statuses),
    ]);
    if (lock.status === 'rejected') throw lock.reason;
    if (job.status === 'rejected') throw job.reason;
    return job.value;
  }

  private async ownJob(tech: Tech, id: string, statuses: readonly string[]) {
    const scopes = await this.scopes(tech.id);
    const w = await this.prisma.b2bWorkOrder.findFirst({
      where: {
        id: String(id ?? '').slice(0, 64),
        ...this.mineWhere(tech, scopes, [
          ...ACTIVE_JOB_STATUSES,
          ...HISTORY_STATUSES,
        ]),
      },
      select: {
        id: true,
        organizationId: true,
        status: true,
        version: true,
        startOtp: true,
        startOtpAttempts: true,
        happyCode: true,
        happyCodeAttempts: true,
        issueCause: true,
        noPartsUsed: true,
        isWarrantyReopen: true,
        warrantyExpiresAt: true,
        startedAt: true,
        startLat: true,
        startLng: true,
      },
    });
    if (!w) throw new NotFoundException('Job not found.');
    if (!statuses.includes(w.status)) {
      throw err(HttpStatus.CONFLICT, this.statusMessage(w.status), 'JOB_STATE');
    }
    return w;
  }

  private statusMessage(status: string): string {
    switch (status) {
      case 'ASSIGNED':
        return 'Start the job with the business’s start code first.';
      case 'IN_PROGRESS':
        return 'This job has already started.';
      case 'VERIFIED':
      case 'CLOSED':
        return 'This job is already completed.';
      case 'CANCELLED':
        return 'This job was cancelled.';
      default:
        return 'This job cannot be changed now.';
    }
  }

  private async event(
    tx: Prisma.TransactionClient,
    w: { id: string; organizationId: string },
    tech: Tech,
    type: string,
    opts: {
      from?: string;
      to?: string;
      note?: string | null;
      internal?: boolean;
    } = {},
  ) {
    await tx.b2bWorkOrderEvent.create({
      data: {
        workOrderId: w.id,
        organizationId: w.organizationId,
        type,
        fromStatus: (opts.from as never) ?? null,
        toStatus: (opts.to as never) ?? null,
        actorType: 'TECHNICIAN',
        actorTechnicianId: tech.id,
        actorName: tech.fullName,
        note: opts.note ?? null,
        internal: opts.internal ?? false,
      },
    });
  }

  /** Bumps the version of the technician's job if it is still theirs and in `statuses`. */
  private async touch(
    tx: Prisma.TransactionClient,
    tech: Tech,
    id: string,
    statuses: readonly string[],
    data: Prisma.B2bWorkOrderUpdateManyMutationInput = {},
  ) {
    const res = await tx.b2bWorkOrder.updateMany({
      where: {
        id,
        assignedTechnicianId: tech.id,
        status: { in: statuses as never },
      },
      data: { ...data, version: { increment: 1 } },
    });
    if (res.count !== 1) {
      throw err(
        HttpStatus.CONFLICT,
        'This job changed a moment ago. Refresh and try again.',
        'VERSION_CONFLICT',
      );
    }
  }

  // ── Technician: reads ────────────────────────────────────────────────────

  async summary(userId: string) {
    const tech = await this.me(userId);
    const scopes = await this.scopes(tech.id);
    const available = this.availableWhere(tech, scopes);
    // Overdue first: it settles the ledger the other counts read.
    const overdue = await this.dayReports.overdue(tech.id);
    const [availableCount, activeCount, today] = await Promise.all([
      available
        ? this.prisma.b2bWorkOrder.count({ where: available })
        : Promise.resolve(0),
      this.prisma.b2bWorkOrder.count({
        where: this.mineWhere(tech, scopes, ACTIVE_JOB_STATUSES),
      }),
      this.dayReports.today(tech.id),
    ]);
    const due = today.filter((t) => !t.submitted);
    return {
      workforceMode: tech.workforceMode,
      /** Show the Business jobs screen at all. */
      enabled: tech.workforceMode === 'JOB_BASED' && scopes.length > 0,
      organizations: scopes.map((s) => ({
        id: s.organizationId,
        name: s.organizationName,
        pinCodes: s.pins,
      })),
      counts: {
        available: availableCount,
        active: activeCount,
        remarkDue: due.length,
        overdue: overdue.length,
      },
      /**
       * The day-report duty. `locked`: a past day is unfiled, so business
       * work is refused until it is (the app shows only the reports then).
       */
      dayReports: {
        locked: overdue.length > 0,
        overdue,
        dueToday: due,
        submittedToday: today.length - due.length,
        dayEndsAt: istDayEnd().toISOString(),
      },
      serverTime: new Date().toISOString(),
    };
  }

  async list(
    userId: string,
    q: { tab?: string; cursor?: string; limit?: unknown },
  ) {
    const tech = await this.me(userId);
    const scopes = await this.scopes(tech.id);
    const tab: Tab =
      q.tab === 'active' || q.tab === 'history' ? q.tab : 'available';
    const limit = clampLimit(q.limit, 20, 50);
    const where =
      tab === 'available'
        ? this.availableWhere(tech, scopes)
        : this.mineWhere(
            tech,
            scopes,
            tab === 'active' ? ACTIVE_JOB_STATUSES : HISTORY_STATUSES,
          );
    if (!where) return { items: [], nextCursor: null, tab };
    const after = decodeKeyset(q.cursor);
    // Available: oldest first is fairest, but urgent first matters more; keep newest-first
    // keyset ordering for stable paging and let the app badge urgency.
    const rows = await this.prisma.b2bWorkOrder.findMany({
      where: after ? { AND: [where, keysetWhere(after)] } : where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      select: {
        ...JOB_ROW_SELECT,
        issueCause: true,
        noPartsUsed: true,
        isWarrantyReopen: true,
        diagnosedAt: true,
        remarks: { where: { workDate: istWorkDate() }, select: { id: true } },
        parts: {
          where: { removedAt: null },
          select: { createdAt: true },
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
        jobPhotos: {
          where: { kind: { in: ['DIAGNOSIS', 'COMPLETION'] } },
          select: { kind: true, createdAt: true },
        },
      },
    });
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      tab,
      items: page.map((w) => ({
        ...toJobRow(w),
        remarkDueToday:
          (w.status === 'ASSIGNED' || w.status === 'IN_PROGRESS') &&
          Boolean(w.assignedAt) &&
          firstOwedDay(w.assignedAt!) <= istWorkDate() &&
          w.remarks.length === 0,
        stage: stageOf(w),
      })),
      nextCursor:
        rows.length > limit && last
          ? encodeKeyset(last.createdAt, last.id)
          : null,
    };
  }

  async detail(userId: string, id: string) {
    const tech = await this.me(userId);
    const scopes = await this.scopes(tech.id);
    const v = await this.visibleJob(tech, scopes, id);
    return this.view(v.id, { audience: 'TECHNICIAN', technicianId: tech.id });
  }

  // ── Technician: lifecycle ────────────────────────────────────────────────

  async accept(userId: string, id: string, expectedVersion?: number) {
    const tech = await this.me(userId);
    if (tech.workforceMode !== 'JOB_BASED') {
      throw err(
        HttpStatus.FORBIDDEN,
        'Only job-based technicians can take business jobs.',
        'NOT_JOB_BASED',
      );
    }
    await this.dayReports.assertNotLocked(tech.id);
    const wo = await this.prisma.b2bWorkOrder.findUnique({
      where: { id: String(id ?? '').slice(0, 64) },
      select: {
        id: true,
        organizationId: true,
        branchId: true,
        branchPinCode: true,
        serviceId: true,
        categorySlug: true,
        status: true,
        version: true,
        assignedTechnicianId: true,
      },
    });
    if (!wo) throw new NotFoundException('Job not found.');
    if (wo.assignedTechnicianId === tech.id && wo.status === 'ASSIGNED') {
      // Security: verify the technician is still actively assigned to this org/PIN before replaying job PII.
      const stillActive = await this.prisma.b2bTechnicianAssignment.findFirst({
        where: {
          organizationId: wo.organizationId,
          technicianId: tech.id,
          status: 'ACTIVE',
          coveredPinCodes: { has: wo.branchPinCode },
          organization: { status: 'ACTIVE' },
        },
        select: { id: true },
      });
      if (!stillActive) {
        throw new NotFoundException('Job not found.');
      }
      return this.view(wo.id, {
        audience: 'TECHNICIAN',
        technicianId: tech.id,
      }); // idempotent retry
    }
    const res = await this.technicians.resolveRecipient({
      organizationId: wo.organizationId,
      branchId: wo.branchId,
      categorySlug: wo.categorySlug,
      serviceId: wo.serviceId,
    });
    if (
      !res.eligible ||
      !res.recipients.some((r) => r.technicianId === tech.id)
    ) {
      throw new NotFoundException('Job not found.');
    }
    if (
      wo.assignedTechnicianId ||
      ['ASSIGNED', 'IN_PROGRESS'].includes(wo.status)
    ) {
      throw err(
        HttpStatus.CONFLICT,
        'Another technician has already taken this job.',
        'JOB_TAKEN',
      );
    }
    if (wo.status !== 'PENDING_ASSIGNMENT') {
      throw err(
        HttpStatus.CONFLICT,
        'This job is no longer available.',
        'JOB_UNAVAILABLE',
      );
    }
    if (expectedVersion && expectedVersion !== wo.version) {
      throw err(
        HttpStatus.CONFLICT,
        'This job changed a moment ago. Refresh and try again.',
        'VERSION_CONFLICT',
      );
    }
    await this.prisma.$transaction(async (tx) => {
      // Lock technician profile + work order inside the transaction to eliminate TOCTOU races
      // with concurrent unassign, suspension, workforce-mode switch, or skill removal.
      if (tx.$queryRaw) {
        await tx.$queryRaw`SELECT id FROM "technician_profiles" WHERE id = ${tech.id} FOR SHARE`;
        await tx.$queryRaw`SELECT id FROM "b2b_work_orders" WHERE id = ${wo.id} FOR UPDATE`;
      }
      const liveTech = await tx.technicianProfile.findUnique({
        where: { id: tech.id },
        select: {
          onboardingStatus: true,
          workforceMode: true,
          user: { select: { isActive: true } },
          skills: { select: { id: true, slug: true } },
        },
      });
      if (
        !liveTech ||
        !liveTech.user?.isActive ||
        liveTech.onboardingStatus !== 'APPROVED' ||
        liveTech.workforceMode !== 'JOB_BASED'
      ) {
        throw err(
          HttpStatus.FORBIDDEN,
          'You are not eligible to accept this business job.',
          'NOT_JOB_BASED',
        );
      }
      const liveAssignment = await tx.b2bTechnicianAssignment.findFirst({
        where: {
          organizationId: wo.organizationId,
          technicianId: tech.id,
          status: 'ACTIVE',
          coveredPinCodes: { has: wo.branchPinCode },
          organization: { status: 'ACTIVE' },
        },
        select: { id: true },
      });
      if (!liveAssignment) {
        throw new NotFoundException('Job not found.');
      }
      const liveBranch = await tx.b2bBranch.findUnique({
        where: { id: wo.branchId },
        select: { isActive: true, status: true },
      });
      if (!liveBranch?.isActive || liveBranch.status !== 'APPROVED') {
        throw new ConflictException('This branch is no longer active for service requests.');
      }
      if (wo.categorySlug) {
        const liveSkillSlugs = new Set(
          (liveTech.skills ?? []).map((s: any) => String(s.slug ?? '').trim().toLowerCase()),
        );
        const directIds = (liveTech.skills ?? []).map((s: any) => s.id);
        if (directIds.length > 0 && tx.category?.findMany) {
          const children = await tx.category.findMany({
            where: { parentId: { in: directIds } },
            select: { slug: true },
          });
          for (const c of children) {
            if (c.slug) liveSkillSlugs.add(String(c.slug).trim().toLowerCase());
          }
        }
        if (!liveSkillSlugs.has(String(wo.categorySlug).trim().toLowerCase())) {
          throw new ForbiddenException(
            'This service category is not in your active skills.',
          );
        }
      }
      const upd = await tx.b2bWorkOrder.updateMany({
        where: {
          id: wo.id,
          status: 'PENDING_ASSIGNMENT',
          assignedTechnicianId: null,
          version: wo.version,
        },
        data: {
          status: 'ASSIGNED',
          assignedTechnicianId: tech.id,
          assignedTechnicianName: tech.fullName,
          assignedAt: new Date(),
          assignedByAdminId: null,
          startOtp: newCode(),
          startOtpAttempts: 0,
          happyCode: newCode(),
          happyCodeAttempts: 0,
          version: { increment: 1 },
        },
      });
      if (upd.count !== 1) {
        throw err(
          HttpStatus.CONFLICT,
          'Another technician has already taken this job.',
          'JOB_TAKEN',
        );
      }
      await this.event(tx, wo, tech, 'ASSIGNED', {
        from: 'PENDING_ASSIGNMENT',
        to: 'ASSIGNED',
        note: `${tech.fullName} accepted the job.`,
      });
    });
    void this.notifier.withdraw(wo.id, { keep: tech.id });
    void this.notifier.toTechnician(wo.id, tech.id, 'ASSIGNED');
    this.notifier.toAdmins(wo.id, 'ASSIGNED');
    return this.view(wo.id, { audience: 'TECHNICIAN', technicianId: tech.id });
  }

  /** Before starting, a technician can hand a job back (it reopens for others). */
  async release(userId: string, id: string, reason: string) {
    const tech = await this.me(userId);
    // Settle first: handing a job back never erases a missed day.
    const w = await this.lockedJob(tech, id, ['ASSIGNED']);
    const note = cleanText(reason);
    if (!note || note.length < 3)
      throw new BadRequestException({
        message: 'Add a reason.',
        field: 'reason',
      });
    let settledAffected = new Set<string>();
    await this.prisma.$transaction(async (tx) => {
      if (tx.$queryRaw) {
        await tx.$queryRaw`SELECT id FROM "b2b_work_orders" WHERE id = ${w.id} FOR UPDATE`;
      }
      // Settle inside the lock: handing a job back across midnight never erases a missed day.
      settledAffected = await this.dayReports.settleJob(w.id, tx);
      const res = await tx.b2bWorkOrder.updateMany({
        where: {
          id: w.id,
          assignedTechnicianId: tech.id,
          status: 'ASSIGNED',
          version: w.version,
        },
        data: {
          status: 'PENDING_ASSIGNMENT',
          assignedTechnicianId: null,
          assignedTechnicianName: null,
          assignedAt: null,
          assignedByAdminId: null,
          startOtp: null,
          happyCode: null,
          startOtpAttempts: 0,
          happyCodeAttempts: 0,
          version: { increment: 1 },
        },
      });
      if (res.count !== 1) {
        throw err(
          HttpStatus.CONFLICT,
          'This job changed a moment ago. Refresh and try again.',
          'VERSION_CONFLICT',
        );
      }
      await this.event(tx, w, tech, 'RELEASED', {
        from: 'ASSIGNED',
        to: 'PENDING_ASSIGNMENT',
        note,
      });
    });
    for (const tid of settledAffected) {
      this.notifySettledTechnician(w.id, tid);
    }
    void this.notifier.toTechnician(w.id, tech.id, 'UNASSIGNED');
    void this.notifier.announce(w.id, { exclude: tech.id });
    this.notifier.toAdmins(w.id, 'RELEASED');
    return { released: true };
  }

  /**
   * On a warranty reopen job, an assigned technician who cannot attend marks
   * themselves unavailable with a mandatory reason. The job transfers strictly
   * to another eligible technician in the SAME organization.
   */
  async markNotAvailable(
    userId: string,
    id: string,
    body: JobNotAvailableDto,
  ) {
    const tech = await this.me(userId);
    const reason = cleanText(body.reason);
    if (!reason || reason.length < 5) {
      throw new BadRequestException({
        message: 'Tell us why you are not available (at least 5 characters).',
        field: 'reason',
      });
    }
    await this.dayReports.assertNotLocked(tech.id);
    const workOrderId = String(id ?? '').slice(0, 64);
    const outcome = await this.prisma.$transaction(async (tx) => {
      if (tx.$queryRaw) {
        await tx.$queryRaw`SELECT id FROM "b2b_work_orders" WHERE id = ${workOrderId} FOR UPDATE`;
      }
      const w = await tx.b2bWorkOrder.findUnique({
        where: { id: workOrderId },
        select: {
          id: true,
          organizationId: true,
          branchPinCode: true,
          categorySlug: true,
          serviceTitle: true,
          branchName: true,
          status: true,
          version: true,
          assignedTechnicianId: true,
          isWarrantyReopen: true,
          unavailableTechnicianIds: true,
        },
      });
      if (!w || w.assignedTechnicianId !== tech.id) {
        throw new NotFoundException('Job not found.');
      }
      if (!w.isWarrantyReopen) {
        throw err(
          HttpStatus.CONFLICT,
          'Only warranty reopen jobs support unavailable handoff.',
          'NOT_WARRANTY_REOPEN',
        );
      }
      if (w.status !== 'ASSIGNED') {
        throw err(
          HttpStatus.CONFLICT,
          this.statusMessage(w.status),
          'JOB_STATE',
        );
      }
      if (body.expectedVersion && body.expectedVersion !== w.version) {
        throw err(
          HttpStatus.CONFLICT,
          'This job changed a moment ago. Refresh and try again.',
          'VERSION_CONFLICT',
        );
      }
      const nextUnavailable = Array.from(
        new Set([...(w.unavailableTechnicianIds ?? []), tech.id]),
      );
      const pool = await this.resolveReopenTechPool(tx, w, nextUnavailable);
      if (!pool.length) {
        throw err(
          HttpStatus.CONFLICT,
          'No other eligible technician is assigned to this organization.',
          'NO_OTHER_ORG_TECHNICIAN',
        );
      }
      // Settle any overdue day reports before transferring so debt cannot be evaded.
      const settledAffected = await this.dayReports.settleJob(w.id, tx);
      const nextTech = pool[0];
      const upd = await tx.b2bWorkOrder.updateMany({
        where: {
          id: w.id,
          assignedTechnicianId: tech.id,
          status: 'ASSIGNED',
          version: w.version,
        },
        data: {
          assignedTechnicianId: nextTech.technicianId,
          assignedTechnicianName: nextTech.fullName,
          assignedAt: new Date(),
          assignedByAdminId: null,
          unavailableTechnicianIds: nextUnavailable,
          startOtp: newCode(),
          startOtpAttempts: 0,
          happyCode: newCode(),
          happyCodeAttempts: 0,
          version: { increment: 1 },
        },
      });
      if (upd.count !== 1) {
        throw err(
          HttpStatus.CONFLICT,
          'This job changed a moment ago. Refresh and try again.',
          'VERSION_CONFLICT',
        );
      }
      await this.event(tx, w, tech, 'REOPEN_UNAVAILABLE', {
        from: 'ASSIGNED',
        to: 'ASSIGNED',
        note: reason,
        internal: false,
      });
      await tx.b2bWorkOrderEvent.create({
        data: {
          workOrderId: w.id,
          organizationId: w.organizationId,
          type: 'REASSIGNED',
          fromStatus: 'ASSIGNED',
          toStatus: 'ASSIGNED',
          actorType: 'SYSTEM',
          actorName: 'Mubryx dispatch',
          note: `Transferred to ${nextTech.fullName} (same organization).`,
          internal: false,
        },
      });
      return { w, nextTech, settledAffected };
    });

    for (const tid of outcome.settledAffected) {
      this.notifySettledTechnician(outcome.w.id, tid);
    }

    void this.notifier.toTechnician(outcome.w.id, tech.id, 'UNASSIGNED', {
      title: 'Warranty job transferred',
      body: `Transferred to ${outcome.nextTech.fullName}.`,
    });
    void this.notifier.toTechnician(
      outcome.w.id,
      outcome.nextTech.technicianId,
      'ASSIGNED',
      {
        title: 'Warranty reopen job',
        body: `${outcome.w.serviceTitle} · ${outcome.w.branchName} (${outcome.w.branchPinCode})`,
        ring: true,
      },
    );
    this.notifier.toAdmins(outcome.w.id, 'REASSIGNED');
    return {
      transferred: true,
      workOrderId: outcome.w.id,
      toTechnicianName: outcome.nextTech.fullName,
    };
  }

  /** Technician-scoped Previous Audit loader (checks ownership/eligibility first). */
  async previousAuditForTechnician(userId: string, id: string) {
    const tech = await this.me(userId);
    const scopes = await this.scopes(tech.id);
    const v = await this.visibleJob(tech, scopes, id);
    return this.previousAudit(v.id, { audience: 'TECHNICIAN' });
  }

  /**
   * Close a warranty reopen visit on site when the fault found is completely
   * new and unrelated to the original complaint. Requires arriving on site
   * (IN_PROGRESS via Start Code) and an explicit reason. Clears the active
   * reopen lock on the root without resetting the root's 30-day expiry window.
   */
  async markNewFault(
    userId: string,
    id: string,
    body: JobMarkNewFaultDto,
  ) {
    const tech = await this.me(userId);
    const explanation = cleanText(body.explanation);
    if (!explanation || explanation.length < 15) {
      throw new BadRequestException({
        message:
          'Explain why this is a new fault unrelated to the original service (at least 15 characters).',
        field: 'explanation',
      });
    }
    const w = await this.lockedJob(tech, id, ['IN_PROGRESS']);
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      if (tx.$queryRaw) {
        await tx.$queryRaw`SELECT id FROM "b2b_work_orders" WHERE id = ${w.id} FOR UPDATE`;
      }
      const live = await tx.b2bWorkOrder.findUnique({
        where: { id: w.id },
        select: {
          version: true,
          status: true,
          assignedTechnicianId: true,
          isWarrantyReopen: true,
          diagnosedAt: true,
          issueCause: true,
        },
      });
      if (!live || live.assignedTechnicianId !== tech.id) {
        throw new NotFoundException('Job not found.');
      }
      if (!live.isWarrantyReopen) {
        throw err(
          HttpStatus.CONFLICT,
          'Only warranty reopen visits can be closed as a new fault.',
          'NOT_WARRANTY_REOPEN',
        );
      }
      if (live.status !== 'IN_PROGRESS') {
        throw err(
          HttpStatus.CONFLICT,
          this.statusMessage(live.status),
          'JOB_STATE',
        );
      }
      if (body.expectedVersion && body.expectedVersion !== live.version) {
        throw err(
          HttpStatus.CONFLICT,
          'This job changed a moment ago. Refresh and try again.',
          'VERSION_CONFLICT',
        );
      }
      const res = await tx.b2bWorkOrder.updateMany({
        where: {
          id: w.id,
          assignedTechnicianId: tech.id,
          status: 'IN_PROGRESS',
          version: live.version,
        },
        data: {
          status: 'CLOSED',
          resolution: NEW_FAULT_RESOLUTION,
          issueCause: body.cause ?? live.issueCause ?? null,
          diagnosisNotes: explanation,
          diagnosedAt: live.diagnosedAt ?? now,
          workSummary: explanation,
          completedAt: now,
          verifiedAt: now,
          startOtp: null,
          happyCode: null,
          completeLat: body.lat ?? null,
          completeLng: body.lng ?? null,
          version: { increment: 1 },
        },
      });
      if (res.count !== 1) {
        throw err(
          HttpStatus.CONFLICT,
          'This job changed a moment ago. Refresh and try again.',
          'VERSION_CONFLICT',
        );
      }
      await this.event(tx, w, tech, 'NEW_FAULT_CLOSED', {
        from: 'IN_PROGRESS',
        to: 'CLOSED',
        note: `Closed as new fault (not covered under original ${B2B_WARRANTY_DAYS}-day warranty): ${explanation}`,
        internal: false,
      });
    });
    this.afterChange(w.id, tech.id, 'NEW_FAULT_CLOSED');
    return this.view(w.id, { audience: 'TECHNICIAN', technicianId: tech.id });
  }

  /**
   * Chronological audit of prior visit(s) sharing the same warranty root.
   * For ADMIN, also returns `allChainVisits` covering EVERY visit in the chain
   * (original + all reopens + new fault closures) anchored to the root expiry.
   * Privacy-safe: never exposes OTP/happy codes, prices, or admin staff names.
   */
  async previousAudit(
    workOrderId: string,
    opts: { audience: 'TECHNICIAN' | 'BUSINESS' | 'ADMIN' },
  ) {
    const current = await this.prisma.b2bWorkOrder.findUnique({
      where: { id: workOrderId },
      select: {
        id: true,
        organizationId: true,
        requestNumber: true,
        isWarrantyReopen: true,
        reopenedFromId: true,
        warrantyRootId: true,
        reopenCount: true,
        reopenReason: true,
        warrantyExpiresAt: true,
        completedAt: true,
        verifiedAt: true,
        createdAt: true,
      },
    });
    if (!current) throw new NotFoundException('Service request not found.');
    const rootId = resolveWarrantyRootId(current);
    const includeAll = opts.audience === 'ADMIN';
    const chainRows = await this.prisma.b2bWorkOrder.findMany({
      where: includeAll
        ? {
            organizationId: current.organizationId,
            OR: [{ id: rootId }, { warrantyRootId: rootId }],
          }
        : {
            organizationId: current.organizationId,
            OR: [{ id: rootId }, { warrantyRootId: rootId }],
            id: { not: current.id },
          },
      orderBy: [{ reopenCount: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        organizationId: true,
        requestNumber: true,
        status: true,
        serviceTitle: true,
        categoryName: true,
        issueSummary: true,
        branchName: true,
        branchAddress: true,
        branchCity: true,
        branchPinCode: true,
        assignedTechnicianName: true,
        isWarrantyReopen: true,
        reopenReason: true,
        reopenCount: true,
        warrantyExpiresAt: true,
        resolution: true,
        workSummary: true,
        issueCause: true,
        diagnosisNotes: true,
        diagnosedAt: true,
        noPartsUsed: true,
        startedAt: true,
        completedAt: true,
        verifiedAt: true,
        createdAt: true,
        attachments: {
          where: { status: 'ATTACHED' },
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            storageKey: true,
            mimeType: true,
            sizeBytes: true,
          },
        },
        jobPhotos: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            kind: true,
            storageKey: true,
            mimeType: true,
            sizeBytes: true,
            createdAt: true,
          },
        },
        parts: {
          where: {
            removedAt: null,
            ...(opts.audience === 'BUSINESS'
              ? { status: { not: 'REJECTED' } }
              : {}),
          },
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            name: true,
            partCode: true,
            partNumber: true,
            serialNumber: true,
            quantity: true,
            unit: true,
            notes: true,
            photoId: true,
            status: true,
            createdAt: true,
          },
        },
        remarks: {
          where:
            opts.audience === 'BUSINESS'
              ? { status: { not: 'MISSED' } }
              : undefined,
          orderBy: { workDate: 'asc' },
          select: {
            id: true,
            workDate: true,
            status: true,
            progress: true,
            note: true,
            pendingNote: true,
            visitedSite: true,
            nextVisitOn: true,
            technicianName: true,
            submittedAt: true,
          },
        },
        events: {
          where: opts.audience === 'ADMIN' ? undefined : { internal: false },
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            type: true,
            fromStatus: true,
            toStatus: true,
            actorType: true,
            actorName: true,
            note: true,
            createdAt: true,
          },
        },
      },
    });

    const allAttachments = chainRows.flatMap((v) => v.attachments);
    const allJobPhotos = chainRows.flatMap((v) => v.jobPhotos);
    const [signedAttachments, signedJobPhotos] = await Promise.all([
      allAttachments.length
        ? this.media.urlsFor(allAttachments)
        : Promise.resolve([]),
      allJobPhotos.length
        ? this.media.urlsFor(allJobPhotos)
        : Promise.resolve([]),
    ]);
    const attUrl = new Map(signedAttachments.map((a) => [a.id, a.url]));
    const jobPhotoUrl = new Map(signedJobPhotos.map((p) => [p.id, p.url]));

    const mapVisit = (v: (typeof chainRows)[number], idx: number) => {
      const photosByKind = (k: JobPhotoKind) =>
        v.jobPhotos
          .filter((p) => p.kind === k)
          .map((p) => ({
            id: p.id,
            url: jobPhotoUrl.get(p.id) ?? '',
            createdAt: p.createdAt.toISOString(),
          }))
          .filter((p) => Boolean(p.url));

      return {
        visitNumber: idx + 1,
        id: v.id,
        requestNumber: v.requestNumber,
        status: v.status,
        isOriginal: !v.isWarrantyReopen,
        isCurrent: v.id === current.id,
        reopenCount: v.reopenCount,
        reopenReason: v.reopenReason,
        serviceTitle: v.serviceTitle,
        serviceCategory: v.categoryName,
        issueSummary: v.issueSummary,
        branchName: v.branchName,
        branchAddress: [v.branchAddress, v.branchCity]
          .filter(Boolean)
          .join(', '),
        branchPinCode: v.branchPinCode,
        technicianName: v.assignedTechnicianName ?? 'Unassigned',
        startedAt: v.startedAt?.toISOString() ?? null,
        completedAt: v.completedAt?.toISOString() ?? null,
        verifiedAt: v.verifiedAt?.toISOString() ?? null,
        createdAt: v.createdAt.toISOString(),
        resolution: v.resolution,
        isNewFaultClosed: v.resolution === NEW_FAULT_RESOLUTION,
        workSummary: v.workSummary,
        diagnosis: v.issueCause
          ? {
              cause: v.issueCause,
              notes: v.diagnosisNotes,
              at: v.diagnosedAt?.toISOString() ?? null,
            }
          : null,
        noPartsUsed: v.noPartsUsed,
        requestPhotos: v.attachments
          .map((a) => ({ id: a.id, url: attUrl.get(a.id) ?? '' }))
          .filter((p) => Boolean(p.url)),
        photos: {
          diagnosis: photosByKind('DIAGNOSIS'),
          part: photosByKind('PART'),
          completion: photosByKind('COMPLETION'),
        },
        parts: v.parts.map((p) => ({
          id: p.id,
          name: p.name,
          partCode: p.partCode,
          partNumber: p.partNumber,
          serialNumber: p.serialNumber,
          quantity: p.quantity,
          unit: p.unit,
          notes: p.notes,
          photoUrl: p.photoId ? (jobPhotoUrl.get(p.photoId) ?? null) : null,
          createdAt: p.createdAt.toISOString(),
          ...(opts.audience === 'BUSINESS' ? {} : { status: p.status }),
        })),
        dayReports: v.remarks.map((r) => ({
          id: r.id,
          workDate: dayKey(r.workDate),
          status: r.status,
          progress: r.progress,
          note: r.note,
          pendingNote: r.pendingNote,
          visitedSite: r.visitedSite,
          nextVisitOn: r.nextVisitOn ? dayKey(r.nextVisitOn) : null,
          technicianName: r.technicianName,
          submittedAt: r.submittedAt?.toISOString() ?? null,
        })),
        timeline: v.events
          .filter(
            (e) =>
              opts.audience === 'ADMIN' ||
              (e.type !== 'INVOICE_ISSUED' && e.type !== 'INVOICE_SETTLED'),
          )
          .map((e) => ({
            id: e.id,
            type: e.type,
            fromStatus: e.fromStatus,
            toStatus: e.toStatus,
            actorName:
              opts.audience !== 'ADMIN' && e.actorType === 'ADMIN'
                ? 'Mubryx team'
                : e.actorName,
            actorType: e.actorType,
            note: e.note,
            createdAt: e.createdAt.toISOString(),
          })),
      };
    };

    const mappedAll = chainRows.map(mapVisit);
    const currentCreatedMs = current.createdAt.getTime();
    const priorVisits = mappedAll.filter((v) => {
      if (v.id === current.id) return false;
      if (v.reopenCount !== current.reopenCount) {
        return v.reopenCount < current.reopenCount;
      }
      const vMs = new Date(v.createdAt).getTime();
      return vMs < currentCreatedMs || (vMs === currentCreatedMs && v.id < current.id);
    });
    const rootRow = chainRows.find((r) => r.id === rootId) ?? current;
    const rootExpiry = computeWarrantyExpiresAt({
      warrantyExpiresAt: rootRow.warrantyExpiresAt ?? current.warrantyExpiresAt,
      completedAt: rootRow.completedAt,
      verifiedAt: rootRow.verifiedAt,
    });
    const msLeft = rootExpiry ? rootExpiry.getTime() - Date.now() : -1;
    const warrantyDaysLeft =
      rootExpiry && msLeft > 0
        ? Math.max(1, Math.ceil(msLeft / (24 * 60 * 60 * 1000)))
        : 0;
    const newFaultCount = mappedAll.filter((v) => v.isNewFaultClosed).length;
    const totalReopens = mappedAll.filter((v) => !v.isOriginal).length;
    const totalHandoffs = mappedAll.reduce(
      (acc, v) =>
        acc + v.timeline.filter((e) => e.type === 'REOPEN_UNAVAILABLE').length,
      0,
    );

    return {
      currentWorkOrderId: current.id,
      currentRequestNumber: current.requestNumber,
      warrantyRootId: rootId,
      rootRequestNumber: rootRow.requestNumber,
      isWarrantyReopen: current.isWarrantyReopen,
      reopenReason: current.reopenReason,
      warrantyExpiresAt: rootExpiry ? rootExpiry.toISOString() : null,
      warrantyDaysLeft: rootExpiry ? warrantyDaysLeft : null,
      warrantyDaysTotal: B2B_WARRANTY_DAYS,
      warrantyExpired: Boolean(rootExpiry && msLeft <= 0),
      totalPriorVisits: priorVisits.length,
      totalChainVisits: includeAll ? mappedAll.length : priorVisits.length,
      totalReopens: includeAll ? totalReopens : undefined,
      newFaultCount: includeAll ? newFaultCount : undefined,
      totalHandoffs: includeAll ? totalHandoffs : undefined,
      visits: includeAll ? priorVisits : mappedAll,
      ...(includeAll ? { allChainVisits: mappedAll } : {}),
    };
  }

  /**
   * Checks a business code with attempt counting. A wrong code consumes one
   * attempt (committed even though the action fails); at the limit the code
   * locks until the business regenerates it.
   */
  private async checkCode(
    w: { id: string; version: number },
    which: 'START' | 'HAPPY',
    given: string,
    expected: string | null,
    attempts: number,
  ) {
    const field = which === 'START' ? 'startOtpAttempts' : 'happyCodeAttempts';
    const outcome = await this.prisma.$transaction(async (tx) => {
      if (tx.$queryRaw) {
        await tx.$queryRaw`SELECT id FROM "b2b_work_orders" WHERE id = ${w.id} FOR UPDATE`;
      }
      const live = await tx.b2bWorkOrder.findUnique({
        where: { id: w.id },
        select: {
          version: true,
          startOtp: true,
          startOtpAttempts: true,
          happyCode: true,
          happyCodeAttempts: true,
        },
      });
      const liveAttempts = live
        ? which === 'START'
          ? live.startOtpAttempts
          : live.happyCodeAttempts
        : attempts;
      const liveExpected = live
        ? which === 'START'
          ? live.startOtp
          : live.happyCode
        : expected;
      if (live && live.version !== w.version) {
        return { kind: 'CONFLICT' as const };
      }
      if (liveAttempts >= MAX_CODE_ATTEMPTS) {
        return { kind: 'LOCKED' as const };
      }
      if (sameCode(given, liveExpected)) {
        return { kind: 'OK' as const };
      }
      const left = MAX_CODE_ATTEMPTS - liveAttempts - 1;
      await tx.b2bWorkOrder.updateMany({
        where: { id: w.id, version: w.version },
        data: {
          [field]: { increment: 1 },
          // Bump version when code locks so any concurrent in-flight start()/complete() fails CAS.
          ...(left <= 0 ? { version: { increment: 1 } } : {}),
        },
      });
      return {
        kind: 'WRONG' as const,
        left,
      };
    });

    if (outcome.kind === 'OK') return;
    if (outcome.kind === 'CONFLICT') {
      throw err(
        HttpStatus.CONFLICT,
        'This job changed a moment ago. Refresh and try again.',
        'VERSION_CONFLICT',
      );
    }
    if (outcome.kind === 'LOCKED') {
      throw err(
        HttpStatus.LOCKED,
        'Too many wrong attempts. Ask the business to generate a new code from their dashboard.',
        'CODE_LOCKED',
        which === 'START' ? 'otp' : 'happyCode',
      );
    }
    throw err(
      HttpStatus.BAD_REQUEST,
      outcome.left > 0
        ? `That code is not correct. ${outcome.left} ${outcome.left === 1 ? 'attempt' : 'attempts'} left.`
        : 'That code is not correct. The code is now locked; ask the business to generate a new one.',
      outcome.left > 0 ? 'WRONG_CODE' : 'CODE_LOCKED',
      which === 'START' ? 'otp' : 'happyCode',
    );
  }

  async start(userId: string, id: string, body: JobStartDto) {
    const tech = await this.me(userId);
    const w = await this.lockedJob(tech, id, ['ASSIGNED']);
    await this.checkCode(w, 'START', body.otp, w.startOtp, w.startOtpAttempts);
    await this.prisma.$transaction(async (tx) => {
      const res = await tx.b2bWorkOrder.updateMany({
        where: {
          id: w.id,
          assignedTechnicianId: tech.id,
          status: 'ASSIGNED',
          version: w.version,
        },
        data: {
          status: 'IN_PROGRESS',
          startedAt: new Date(),
          startLat: body.lat ?? null,
          startLng: body.lng ?? null,
          version: { increment: 1 },
        },
      });
      if (res.count !== 1) {
        throw err(
          HttpStatus.CONFLICT,
          'This job changed a moment ago. Refresh and try again.',
          'VERSION_CONFLICT',
        );
      }
      await this.event(tx, w, tech, 'STARTED', {
        from: 'ASSIGNED',
        to: 'IN_PROGRESS',
        note: 'Work started on site.',
      });
    });
    this.afterChange(w.id, tech.id, 'STARTED');
    return this.view(w.id, { audience: 'TECHNICIAN', technicianId: tech.id });
  }

  async setDiagnosis(userId: string, id: string, body: JobDiagnosisDto) {
    const tech = await this.me(userId);
    const w = await this.lockedJob(tech, id, ['IN_PROGRESS']);
    // Optional: today's report says what was found and done.
    const notes = cleanText(body.notes) ?? null;
    await this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<{ diagnosedAt: Date | null }[]>`
        SELECT "diagnosedAt" FROM "b2b_work_orders" WHERE id = ${w.id} FOR UPDATE
      `;
      const photos = await tx.b2bJobPhoto.count({
        where: { workOrderId: w.id, kind: 'DIAGNOSIS' },
      });
      if (photos < 1) {
        throw err(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'Add at least one photo of the problem first.',
          'DIAGNOSIS_PHOTO_REQUIRED',
          'photos',
        );
      }
      await this.touch(tx, tech, w.id, ['IN_PROGRESS'], {
        issueCause: body.cause,
        diagnosisNotes: notes,
        // Preserve original diagnosedAt on edits so completion proof stays valid.
        diagnosedAt: locked[0]?.diagnosedAt ?? new Date(),
      });
      await this.event(
        tx,
        w,
        tech,
        w.issueCause ? 'DIAGNOSIS_UPDATED' : 'DIAGNOSED',
        {
          note: notes
            ? `${body.cause.replace(/_/g, ' ').toLowerCase()}: ${notes}`
            : body.cause.replace(/_/g, ' ').toLowerCase(),
        },
      );
    });
    this.afterChange(w.id, tech.id, 'DIAGNOSED');
    return this.view(w.id, { audience: 'TECHNICIAN', technicianId: tech.id });
  }

  /**
   * Parts that fit this job's service (category and subcategory), searchable.
   * Same lookup as retail bookings; never the whole catalogue.
   */
  async partCatalog(
    userId: string,
    id: string,
    query: { q?: string; cursor?: string; limit?: number },
  ) {
    const tech = await this.me(userId);
    const w = await this.ownJob(tech, id, ['IN_PROGRESS']);
    const scope = await this.scopeOf(w.id);
    const page = await this.catalog.search(scope, { ...query, channel: 'B2B' });
    return {
      job: {
        id: w.id,
        serviceTitle: scope.serviceTitle,
        category: scope.categoryName,
        subCategory: scope.subCategoryName,
      },
      available: scope.available,
      reason: scope.reason ?? null,
      ...page,
    };
  }

  private async scopeOf(workOrderId: string) {
    const wo = await this.prisma.b2bWorkOrder.findUnique({
      where: { id: workOrderId },
      select: { serviceId: true, categorySlug: true, serviceTitle: true },
    });
    const svc = wo?.serviceId
      ? await this.prisma.service.findUnique({
          where: { id: wo.serviceId },
          select: { categoryId: true, subCategoryId: true },
        })
      : null;
    return this.catalog.scopeForService(wo?.serviceId, {
      categoryId: svc?.categoryId,
      subCategoryId: svc?.subCategoryId,
      categorySlug: wo?.categorySlug,
      title: wo?.serviceTitle,
    });
  }

  async addPart(userId: string, id: string, body: JobPartDto) {
    const tech = await this.me(userId);
    const w = await this.lockedJob(tech, id, ['IN_PROGRESS']);
    const key = checkIdempotencyKey(body.idempotencyKey);
    if (key) {
      const prior = await this.prisma.b2bJobPart.findUnique({
        where: { workOrderId_idempotencyKey: { workOrderId: w.id, idempotencyKey: key } },
        select: { partId: true, name: true },
      });
      if (prior) return this.replayedPart(prior, body, w.id, tech.id);
    }
    // A catalogue part is re-checked against this job's category here, so a
    // selection made on another job can never be recorded on this one.
    let catalogue: Awaited<ReturnType<PartCatalogService['resolveForUse']>> | null = null;
    if (body.partId) {
      catalogue = await this.catalog.resolveForUse(await this.scopeOf(w.id), body.partId, 'B2B');
    }
    const name = catalogue ? catalogue.entry.name : clean(body.name);
    if (!name || name.length < 2)
      throw new BadRequestException({
        message: 'Enter the part name.',
        field: 'name',
      });
    const unit = catalogue
      ? catalogue.entry.unit === 'each'
        ? 'pcs'
        : catalogue.entry.unit
      : checkUnit(body.unit, 'pcs');
    const quantity = checkQuantity(body.quantity, unit);
    if (!body.photoId) {
      throw err(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'Take a photo of the part first.',
        'PART_PHOTO_REQUIRED',
        'photoId',
      );
    }
    const requestedPhotoId = body.photoId;
    const status = catalogue?.confirm ? 'CONFIRMED' : 'PENDING_VERIFICATION';
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "b2b_work_orders" WHERE id = ${w.id} FOR UPDATE`;
        const active = await tx.b2bJobPart.count({
          where: { workOrderId: w.id, removedAt: null },
        });
        if (active >= MAX_ACTIVE_PARTS) {
          throw err(
            HttpStatus.UNPROCESSABLE_ENTITY,
            `A job can list at most ${MAX_ACTIVE_PARTS} parts.`,
            'TOO_MANY_PARTS',
          );
        }
        const ph = await tx.b2bJobPhoto.findFirst({
          where: { id: requestedPhotoId, workOrderId: w.id, kind: 'PART' },
          select: { id: true },
        });
        if (!ph) {
          throw new BadRequestException({
            message: 'That part photo is not on this job.',
            field: 'photoId',
          });
        }
        await this.touch(tx, tech, w.id, ['IN_PROGRESS'], { noPartsUsed: false });
        await tx.b2bJobPart.create({
          data: {
            workOrderId: w.id,
            organizationId: w.organizationId,
            technicianId: tech.id,
            technicianName: tech.fullName,
            name,
            partId: catalogue?.entry.id ?? null,
            partCode: catalogue?.entry.partCode ?? null,
            status,
            idempotencyKey: key,
            partNumber: clean(body.partNumber),
            serialNumber: clean(body.serialNumber),
            quantity,
            unit,
            notes: cleanText(body.notes),
            photoId: ph.id,
          },
        });
        await this.event(tx, w, tech, 'PART_ADDED', {
          note: `${quantity} ${unit} × ${name}${catalogue ? ` (${catalogue.entry.partCode})` : ''}${
            status === 'PENDING_VERIFICATION' ? ' · to be verified' : ''
          }`,
        });
      });
    } catch (e: any) {
      // Two sends of the same tap at once: the first one wins.
      if (key && e?.code === 'P2002') {
        const prior = await this.prisma.b2bJobPart.findUnique({
          where: { workOrderId_idempotencyKey: { workOrderId: w.id, idempotencyKey: key } },
          select: { partId: true, name: true },
        });
        if (prior) return this.replayedPart(prior, body, w.id, tech.id);
      }
      throw e;
    }
    this.afterChange(w.id, tech.id, 'PART_ADDED');
    return this.view(w.id, { audience: 'TECHNICIAN', technicianId: tech.id });
  }

  private replayedPart(
    prior: { partId: string | null; name: string },
    body: JobPartDto,
    workOrderId: string,
    technicianId: string,
  ) {
    const same = body.partId ? prior.partId === body.partId : !prior.partId && prior.name === clean(body.name);
    if (!same) {
      throw err(HttpStatus.CONFLICT, 'This request key was already used for a different part.', 'IDEMPOTENCY_MISMATCH');
    }
    return this.view(workOrderId, { audience: 'TECHNICIAN', technicianId });
  }

  async removePart(userId: string, id: string, partId: string, reason: string) {
    const tech = await this.me(userId);
    const w = await this.lockedJob(tech, id, ['IN_PROGRESS']);
    const note = cleanText(reason);
    if (!note || note.length < 3)
      throw new BadRequestException({
        message: 'Add a reason.',
        field: 'reason',
      });
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "b2b_work_orders" WHERE id = ${w.id} FOR UPDATE`;
      const res = await tx.b2bJobPart.updateMany({
        where: {
          id: String(partId ?? '').slice(0, 64),
          workOrderId: w.id,
          removedAt: null,
        },
        data: { removedAt: new Date(), removedReason: note },
      });
      if (res.count !== 1) throw new NotFoundException('Part not found.');
      await this.touch(tx, tech, w.id, ['IN_PROGRESS']);
      await this.event(tx, w, tech, 'PART_REMOVED', { note });
    });
    this.afterChange(w.id, tech.id, 'PART_REMOVED');
    return this.view(w.id, { audience: 'TECHNICIAN', technicianId: tech.id });
  }

  async setNoPartsUsed(userId: string, id: string, noPartsUsed: boolean) {
    const tech = await this.me(userId);
    const w = await this.lockedJob(tech, id, ['IN_PROGRESS']);
    if (w.noPartsUsed === noPartsUsed)
      return this.view(w.id, { audience: 'TECHNICIAN', technicianId: tech.id });
    await this.prisma.$transaction(async (tx) => {
      if (tx.$queryRaw) {
        await tx.$queryRaw`SELECT id FROM "b2b_work_orders" WHERE id = ${w.id} FOR UPDATE`;
      }
      if (noPartsUsed) {
        const active = await tx.b2bJobPart.count({
          where: { workOrderId: w.id, removedAt: null },
        });
        if (active > 0) {
          throw err(
            HttpStatus.CONFLICT,
            'Parts are already listed. Remove them first.',
            'PARTS_RECORDED',
          );
        }
      }
      await this.touch(tx, tech, w.id, ['IN_PROGRESS'], { noPartsUsed });
      await this.event(
        tx,
        w,
        tech,
        noPartsUsed ? 'NO_PARTS_CONFIRMED' : 'NO_PARTS_CLEARED',
        {
          note: noPartsUsed ? 'No spare parts were used.' : null,
          internal: !noPartsUsed,
        },
      );
    });
    this.afterChange(w.id, tech.id, 'PARTS');
    return this.view(w.id, { audience: 'TECHNICIAN', technicianId: tech.id });
  }

  /**
   * Today's day report (India date) for a job in hand, started or not.
   * Re-submitting the same day corrects it (a few times, then locked).
   */
  async submitDayReport(userId: string, id: string, body: JobDayReportDto) {
    const tech = await this.me(userId);
    const w = await this.ownJob(tech, id, ACTIVE_JOB_STATUSES);
    await this.dayReports.submitToday(tech, w, body);
    this.afterChange(w.id, tech.id, 'REMARK');
    return this.view(w.id, { audience: 'TECHNICIAN', technicianId: tech.id });
  }

  /** File a missed past day (it stays marked late); unlocks work when none are left. */
  async fileLateDayReport(
    userId: string,
    reportId: string,
    body: JobDayReportDto,
  ) {
    const tech = await this.me(userId);
    const filed = await this.dayReports.fileLate(tech, reportId, body);
    const overdue = await this.dayReports.overdue(tech.id);
    return { filed, overdue, locked: overdue.length > 0 };
  }

  async complete(userId: string, id: string, body: JobCompleteDto) {
    const tech = await this.me(userId);
    const w = await this.lockedJob(tech, id, ['IN_PROGRESS']);
    const checklist = await this.checklist(w.id);
    const missing = checklist.items.filter(
      (i) => !i.done && i.key !== 'happyCode',
    );
    if (missing.length) {
      throw new HttpException(
        {
          message: `Finish these first: ${missing.map((m) => m.label.toLowerCase()).join(', ')}.`,
          errorCode: 'CHECKLIST_INCOMPLETE',
          details: missing.map((m) => ({ field: m.key, message: m.label })),
        },
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }
    await this.checkCode(
      w,
      'HAPPY',
      body.happyCode,
      w.happyCode,
      w.happyCodeAttempts,
    );
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      if (tx.$queryRaw) {
        await tx.$queryRaw`SELECT id FROM "b2b_work_orders" WHERE id = ${w.id} FOR UPDATE`;
      }
      const liveChecklist = await this.checklist(w.id, tx);
      const liveMissing = liveChecklist.items.filter(
        (i) => !i.done && i.key !== 'happyCode',
      );
      if (liveMissing.length) {
        throw new HttpException(
          {
            message: `Finish these first: ${liveMissing.map((m) => m.label.toLowerCase()).join(', ')}.`,
            errorCode: 'CHECKLIST_INCOMPLETE',
            details: liveMissing.map((m) => ({ field: m.key, message: m.label })),
          },
          HttpStatus.UNPROCESSABLE_ENTITY,
        );
      }
      // The bill's summary: what the app sent (older versions), else today's report.
      const todayReport = await tx.b2bJobRemark.findUnique({
        where: {
          workOrderId_workDate: { workOrderId: w.id, workDate: istWorkDate() },
        },
        select: { note: true },
      });
      const summary = (
        cleanText(body.workSummary) ??
        cleanText(todayReport?.note) ??
        ''
      ).slice(0, 2000);
      const nextStatus = w.isWarrantyReopen ? 'CLOSED' : 'VERIFIED';
      const warrantyExpiry = w.isWarrantyReopen
        ? w.warrantyExpiresAt
        : computeWarrantyExpiresAt({ completedAt: now });
      const res = await tx.b2bWorkOrder.updateMany({
        where: {
          id: w.id,
          assignedTechnicianId: tech.id,
          status: 'IN_PROGRESS',
          version: w.version,
        },
        data: {
          status: nextStatus,
          resolution: body.resolution,
          workSummary: summary || null,
          completedAt: now,
          verifiedAt: now,
          warrantyExpiresAt: warrantyExpiry,
          startOtp: null,
          happyCode: null,
          completeLat: body.lat ?? null,
          completeLng: body.lng ?? null,
          version: { increment: 1 },
        },
      });
      if (res.count !== 1) {
        throw err(
          HttpStatus.CONFLICT,
          'This job changed a moment ago. Refresh and try again.',
          'VERSION_CONFLICT',
        );
      }
      await this.dayReports.settleJob(w.id, tx);
      const resLabel = body.resolution.replace(/_/g, ' ').toLowerCase();
      await this.event(tx, w, tech, 'COMPLETED', {
        from: 'IN_PROGRESS',
        to: nextStatus,
        note: w.isWarrantyReopen
          ? `${resLabel}${summary ? `: ${summary}` : ''} — completed under 30-day free warranty (covered under original service bill; no separate invoice required).`
          : summary
            ? `${resLabel}: ${summary}`
            : resLabel,
      });
    });
    this.afterChange(w.id, tech.id, 'COMPLETED');
    return this.view(w.id, { audience: 'TECHNICIAN', technicianId: tech.id });
  }

  private afterChange(
    workOrderId: string,
    technicianId: string,
    action: string,
  ) {
    void this.notifier.toTechnician(workOrderId, technicianId, 'UPDATED');
    this.notifier.toAdmins(workOrderId, action);
  }

  // ── Technician: photos ───────────────────────────────────────────────────

  async uploadPhoto(
    userId: string,
    id: string,
    rawKind: unknown,
    req: MultipartRequest,
  ) {
    const tech = await this.me(userId);
    const kind = (
      typeof rawKind === 'string' ? rawKind : ''
    ).toUpperCase() as JobPhotoKind;
    if (!(JOB_PHOTO_KINDS as readonly string[]).includes(kind)) {
      throw new BadRequestException({
        message: 'Choose what the photo shows.',
        field: 'kind',
      });
    }
    if (!(await this.throttle.hit(`job-photo:${tech.id}`, 120, 3600))) {
      throw err(
        HttpStatus.TOO_MANY_REQUESTS,
        'Too many uploads. Try again in a while.',
        'RATE_LIMITED',
      );
    }
    const w = await this.lockedJob(tech, id, ['IN_PROGRESS']);
    const count = await this.prisma.b2bJobPhoto.count({
      where: { workOrderId: w.id, kind },
    });
    if (count >= PHOTO_LIMITS[kind]) {
      throw err(
        HttpStatus.UNPROCESSABLE_ENTITY,
        `You can add up to ${PHOTO_LIMITS[kind]} photos here.`,
        'TOO_MANY_PHOTOS',
        'file',
      );
    }
    const { buffer, kind: img } = await this.readImage(req);
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    // The same picture twice (here or on another job) is not evidence.
    const reused = await this.prisma.b2bJobPhoto.findFirst({
      where: { technicianId: tech.id, sha256 },
      select: { id: true },
    });
    if (reused) {
      throw err(
        HttpStatus.CONFLICT,
        'This photo was already used. Take a new photo with the camera.',
        'DUPLICATE_PHOTO',
        'file',
      );
    }
    const key = `b2b/${w.organizationId}/jobs/${crypto.randomUUID()}.${img.ext}`;
    await this.media.put(key, buffer, img.mime, {
      organization: w.organizationId,
      technician: tech.id,
      job: w.id,
      kind,
    });
    try {
      const photo = await this.prisma.$transaction(async (tx) => {
        if (tx.$queryRaw) {
          await tx.$queryRaw`SELECT id FROM "b2b_work_orders" WHERE id = ${w.id} FOR UPDATE`;
        }
        const liveWo = await tx.b2bWorkOrder.findUnique({
          where: { id: w.id },
          select: { status: true, assignedTechnicianId: true },
        });
        if (!liveWo || liveWo.status !== 'IN_PROGRESS' || liveWo.assignedTechnicianId !== tech.id) {
          throw err(
            HttpStatus.CONFLICT,
            'This job changed a moment ago. Refresh and try again.',
            'VERSION_CONFLICT',
          );
        }
        const txCount = await tx.b2bJobPhoto.count({
          where: { workOrderId: w.id, kind },
        });
        if (txCount >= PHOTO_LIMITS[kind]) {
          throw err(
            HttpStatus.UNPROCESSABLE_ENTITY,
            `You can add up to ${PHOTO_LIMITS[kind]} photos here.`,
            'TOO_MANY_PHOTOS',
            'file',
          );
        }
        const txReused = await tx.b2bJobPhoto.findFirst({
          where: { technicianId: tech.id, sha256 },
          select: { id: true },
        });
        if (txReused) {
          throw err(
            HttpStatus.CONFLICT,
            'This photo was already used. Take a new photo with the camera.',
            'DUPLICATE_PHOTO',
            'file',
          );
        }
        const createdPhoto = await tx.b2bJobPhoto.create({
          data: {
            workOrderId: w.id,
            organizationId: w.organizationId,
            technicianId: tech.id,
            kind,
            storageKey: key,
            mimeType: img.mime,
            sizeBytes: buffer.length,
            sha256,
          },
          select: {
            id: true,
            kind: true,
            mimeType: true,
            sizeBytes: true,
            storageKey: true,
            createdAt: true,
          },
        });
        await tx.b2bWorkOrder.update({
          where: { id: w.id },
          data: { version: { increment: 1 } },
        });
        return createdPhoto;
      });
      this.afterChange(w.id, tech.id, 'PHOTO_ADDED');
      const [withUrl] = await this.media.urlsFor([photo]);
      return {
        ...withUrl,
        kind: photo.kind,
        createdAt: photo.createdAt.toISOString(),
      };
    } catch (e) {
      await this.media.removeMany([key]);
      throw e;
    }
  }

  async removePhoto(userId: string, id: string, photoId: string) {
    const tech = await this.me(userId);
    const w = await this.lockedJob(tech, id, ['IN_PROGRESS']);
    const removedKey = await this.prisma.$transaction(async (tx) => {
      if (tx.$queryRaw) {
        await tx.$queryRaw`SELECT id FROM "b2b_work_orders" WHERE id = ${w.id} FOR UPDATE`;
      }
      const liveWo = await tx.b2bWorkOrder.findUnique({
        where: { id: w.id },
        select: { status: true, assignedTechnicianId: true },
      });
      if (!liveWo || liveWo.status !== 'IN_PROGRESS' || liveWo.assignedTechnicianId !== tech.id) {
        throw err(
          HttpStatus.CONFLICT,
          'This job changed a moment ago. Refresh and try again.',
          'VERSION_CONFLICT',
        );
      }
      const photo = await tx.b2bJobPhoto.findFirst({
        where: { id: String(photoId ?? '').slice(0, 64), workOrderId: w.id },
        select: {
          id: true,
          storageKey: true,
          parts: { where: { removedAt: null }, select: { id: true } },
        },
      });
      if (!photo) throw new NotFoundException('Photo not found.');
      if (photo.parts.length) {
        throw err(
          HttpStatus.CONFLICT,
          'This photo belongs to a listed part. Remove the part first.',
          'PHOTO_IN_USE',
        );
      }
      await tx.b2bJobPhoto.delete({ where: { id: photo.id } });
      await tx.b2bWorkOrder.update({
        where: { id: w.id },
        data: { version: { increment: 1 } },
      });
      return photo.storageKey;
    });
    await this.media.removeMany([removedKey]);
    this.afterChange(w.id, tech.id, 'PHOTO_REMOVED');
    return { removed: true };
  }

  private async readImage(
    req: MultipartRequest,
  ): Promise<{ buffer: Buffer; kind: { mime: string; ext: string } }> {
    if (typeof req?.isMultipart !== 'function' || !req.isMultipart()) {
      throw new BadRequestException({
        message: 'Upload the photo as multipart form data.',
        field: 'file',
      });
    }
    let part: MultipartPart | undefined;
    try {
      part = await req.file({
        limits: { fileSize: MAX_PHOTO_BYTES, files: 1, fields: 4 },
      });
    } catch {
      throw new BadRequestException({
        message: 'The upload could not be read.',
        field: 'file',
      });
    }
    if (!part)
      throw new BadRequestException({
        message: 'Choose a photo to upload.',
        field: 'file',
      });
    let buffer: Buffer;
    try {
      buffer = await part.toBuffer();
    } catch (e) {
      if (
        (e as { code?: string })?.code === 'FST_REQ_FILE_TOO_LARGE' ||
        part.file?.truncated
      ) {
        throw err(
          HttpStatus.PAYLOAD_TOO_LARGE,
          'Each photo must be 8 MB or smaller.',
          'FILE_TOO_LARGE',
          'file',
        );
      }
      throw new BadRequestException({
        message: 'The upload could not be read.',
        field: 'file',
      });
    }
    if (part.file?.truncated || buffer.length > MAX_PHOTO_BYTES) {
      throw err(
        HttpStatus.PAYLOAD_TOO_LARGE,
        'Each photo must be 8 MB or smaller.',
        'FILE_TOO_LARGE',
        'file',
      );
    }
    if (!buffer.length)
      throw new BadRequestException({
        message: 'The photo is empty.',
        field: 'file',
      });
    const kind = sniffImage(buffer);
    if (!kind) {
      throw err(
        HttpStatus.UNSUPPORTED_MEDIA_TYPE,
        'Upload a JPG, PNG or WEBP photo.',
        'UNSUPPORTED_TYPE',
        'file',
      );
    }
    return { buffer, kind };
  }

  // ── Checklist & views ────────────────────────────────────────────────────

  /** What still blocks completion; the app renders this, the server enforces it. */
  async checklist(
    workOrderId: string,
    db: PrismaService | Prisma.TransactionClient = this.prisma,
    preloaded?: {
      status: string;
      startedAt: Date | null;
      issueCause: string | null;
      diagnosedAt: Date | null;
      noPartsUsed: boolean;
      resolution: string | null;
      happyCodeAttempts: number;
      assignedTechnicianId: string | null;
      remarks: Array<{ workDate: Date; status: string; technicianId?: string | null }>;
      parts: Array<{ createdAt: Date; removedAt?: Date | null }>;
      jobPhotos: Array<{ kind: string; createdAt: Date }>;
    },
  ) {
    const w = preloaded
      ? {
          ...preloaded,
          parts: preloaded.parts
            .filter((p) => !p.removedAt)
            .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),
        }
      : await db.b2bWorkOrder.findUnique({
          where: { id: workOrderId },
          select: {
            status: true,
            startedAt: true,
            issueCause: true,
            diagnosedAt: true,
            noPartsUsed: true,
            resolution: true,
            happyCodeAttempts: true,
            assignedTechnicianId: true,
            remarks: {
              where: { status: { in: ['MISSED', 'LATE'] } },
              orderBy: { workDate: 'asc' },
              select: { workDate: true, status: true, technicianId: true },
            },
            parts: {
              where: { removedAt: null },
              orderBy: { createdAt: 'desc' },
              select: { createdAt: true },
            },
            jobPhotos: { select: { kind: true, createdAt: true } },
          },
        });
    if (!w) throw new NotFoundException('Job not found.');
    const todayKey = dayKey(istWorkDate());
    const reportedToday = preloaded
      ? w.remarks.some(
          (r) => dayKey(r.workDate) === todayKey && r.status !== 'MISSED',
        )
      : (await db.b2bJobRemark.count({
          where: {
            workOrderId,
            workDate: istWorkDate(),
            status: { not: 'MISSED' },
          },
        })) > 0;
    const photos = (k: JobPhotoKind) => w.jobPhotos.filter((p) => p.kind === k);
    const done = w.status === 'VERIFIED' || w.status === 'CLOSED';
    const repairedAt = repairDoneAt(w.diagnosedAt, w.parts[0]?.createdAt);
    const unfiled = w.remarks.filter(
      (r) => r.status === 'MISSED' && r.technicianId === w.assignedTechnicianId,
    );
    const items = [
      {
        key: 'started',
        label: 'Start the job with the start code',
        done: Boolean(w.startedAt),
      },
      {
        key: 'diagnosisPhoto',
        label: 'Photo of the problem',
        done: photos('DIAGNOSIS').length > 0,
      },
      {
        key: 'diagnosis',
        label: 'Diagnosis and cause',
        done: Boolean(w.issueCause),
      },
      {
        key: 'parts',
        label: 'Spare parts used (or none)',
        done: w.parts.length > 0 || w.noPartsUsed,
      },
      {
        key: 'completionPhoto',
        label: 'Photo of it working, after the repair',
        done:
          done || photos('COMPLETION').some((p) => p.createdAt >= repairedAt),
      },
      {
        key: 'todayReport',
        label: 'Today’s report',
        done: done || reportedToday,
      },
      {
        key: 'dayReports',
        label: 'Day reports for past days',
        done: done || unfiled.length === 0,
      },
      { key: 'happyCode', label: 'Happy code from the business', done },
    ];
    return {
      items,
      canComplete:
        w.status === 'IN_PROGRESS' &&
        items.every((i) => i.done || i.key === 'happyCode'),
      /** Past days with no report yet (whoever held the job then). */
      missedRemarkDays: w.remarks
        .filter((r) => r.status === 'MISSED')
        .map((r) => r.workDate.toISOString().slice(0, 10)),
      /** Past days whose report was filed after the day ended. */
      lateRemarkDays: w.remarks
        .filter((r) => r.status === 'LATE')
        .map((r) => r.workDate.toISOString().slice(0, 10)),
      happyCodeAttemptsLeft: Math.max(
        0,
        MAX_CODE_ATTEMPTS - w.happyCodeAttempts,
      ),
    };
  }

  /**
   * One job, shaped for its audience. Technicians never receive the codes;
   * the business receives the code that is currently useful; admins see
   * attempt counts and positions but not the codes either.
   */
  async view(
    workOrderId: string,
    opts: {
      audience: 'TECHNICIAN' | 'BUSINESS' | 'ADMIN';
      technicianId?: string;
    },
  ) {
    const w = await this.prisma.b2bWorkOrder.findUnique({
      where: { id: workOrderId },
      select: {
        ...JOB_ROW_SELECT,
        contactAvailability: true,
        assetRef: true,
        notes: true,
        requesterName: true,
        requester: { select: { phone: true, designation: true } },
        assignedTechnicianName: true,
        assignedByAdminId: true,
        startOtp: true,
        startOtpAttempts: true,
        happyCode: true,
        happyCodeAttempts: true,
        startLat: true,
        startLng: true,
        issueCause: true,
        diagnosisNotes: true,
        diagnosedAt: true,
        noPartsUsed: true,
        resolution: true,
        workSummary: true,
        completeLat: true,
        completeLng: true,
        verifiedAt: true,
        cancelReason: true,
        assignedTechnician: {
          select: {
            id: true,
            fullName: true,
            profilePhoto: true,
            rating: true,
            user: { select: { phone: true } },
          },
        },
        attachments: {
          where: { status: 'ATTACHED' },
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            storageKey: true,
            mimeType: true,
            sizeBytes: true,
          },
        },
        jobPhotos: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            kind: true,
            storageKey: true,
            mimeType: true,
            sizeBytes: true,
            createdAt: true,
          },
        },
        parts: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            name: true,
            partNumber: true,
            serialNumber: true,
            quantity: true,
            unit: true,
            notes: true,
            photoId: true,
            technicianName: true,
            removedAt: true,
            removedReason: true,
            createdAt: true,
            partId: true,
            partCode: true,
            status: true,
            verifiedAt: true,
          },
        },
        remarks: {
          orderBy: { workDate: 'desc' },
          select: {
            id: true,
            workDate: true,
            progress: true,
            note: true,
            technicianId: true,
            technicianName: true,
            lat: true,
            lng: true,
            createdAt: true,
            updatedAt: true,
            status: true,
            pendingNote: true,
            visitedSite: true,
            nextVisitOn: true,
            distanceMeters: true,
            editCount: true,
            submittedAt: true,
          },
        },
      },
    });
    if (!w) throw new NotFoundException('Job not found.');
    const audience = opts.audience;
    const mine = Boolean(
      opts.technicianId && w.assignedTechnicianId === opts.technicianId,
    );
    const [requestPhotos, jobPhotos, checklist, otherEligiblePool, parentRef, previousVisitCount, transferEvents, activeReopen, rootIssuedInvoice] =
      await Promise.all([
        // The business and admins already get these on the request itself.
        audience === 'TECHNICIAN'
          ? this.media.urlsFor(w.attachments)
          : Promise.resolve([]),
        this.media.urlsFor(w.jobPhotos),
        w.assignedTechnicianId
          ? this.checklist(w.id, this.prisma, w)
          : Promise.resolve(null),
        audience === 'TECHNICIAN' &&
        mine &&
        w.isWarrantyReopen &&
        w.status === 'ASSIGNED'
          ? this.resolveReopenTechPool(this.prisma, w, [
              ...(w.unavailableTechnicianIds ?? []),
              w.assignedTechnicianId ?? '',
            ])
          : Promise.resolve([]),
        w.reopenedFromId
          ? this.prisma.b2bWorkOrder.findUnique({
              where: { id: w.reopenedFromId },
              select: { requestNumber: true },
            })
          : Promise.resolve(null),
        w.isWarrantyReopen
          ? this.prisma.b2bWorkOrder.count({
              where: {
                organizationId: w.organizationId,
                OR: [
                  { id: resolveWarrantyRootId(w) },
                  { warrantyRootId: resolveWarrantyRootId(w) },
                ],
                id: { not: w.id },
                reopenCount: { lt: w.reopenCount },
              },
            })
          : Promise.resolve(0),
        w.isWarrantyReopen
          ? this.prisma.b2bWorkOrderEvent.findMany({
              where: { workOrderId: w.id, type: 'REOPEN_UNAVAILABLE' },
              orderBy: { createdAt: 'asc' },
              select: { id: true, actorName: true, note: true, createdAt: true },
            })
          : Promise.resolve([]),
        !w.isWarrantyReopen && ['VERIFIED', 'CLOSED'].includes(w.status)
          ? this.prisma.b2bWorkOrder.findFirst({
              where: {
                organizationId: w.organizationId,
                warrantyRootId: resolveWarrantyRootId(w),
                isWarrantyReopen: true,
                status: { notIn: ['VERIFIED', 'CLOSED', 'CANCELLED'] },
              },
              select: { id: true, requestNumber: true, status: true },
            })
          : Promise.resolve(null),
        ['VERIFIED', 'CLOSED'].includes(w.status)
          ? this.prisma.b2bInvoice.findFirst({
              where: {
                workOrderId: resolveWarrantyRootId(w),
                status: { in: [...REOPEN_ELIGIBLE_INVOICE_STATUSES] },
              },
              select: { status: true },
            })
          : Promise.resolve(null),
      ]);
    const warrantyMeta = computeWarrantyMeta(
      { ...w, rootInvoiceIssued: Boolean(rootIssuedInvoice) },
      activeReopen,
    );
    const otherEligibleOrgTechCount = otherEligiblePool.length;
    const canMarkUnavailable =
      audience === 'TECHNICIAN' &&
      mine &&
      w.isWarrantyReopen &&
      w.status === 'ASSIGNED' &&
      otherEligibleOrgTechCount > 0;
    const notAvailableDisabledReason =
      audience === 'TECHNICIAN' &&
      mine &&
      w.isWarrantyReopen &&
      w.status === 'ASSIGNED' &&
      otherEligibleOrgTechCount === 0
        ? 'No other technician is assigned to this organization for this service.'
        : null;
    const transferHistory = transferEvents.map((e) => ({
      id: e.id,
      technicianName: e.actorName,
      reason: e.note ?? '',
      createdAt: e.createdAt.toISOString(),
    }));
    const kindOf = new Map(w.jobPhotos.map((p) => [p.id, p]));
    const photosOf = (k: JobPhotoKind) =>
      jobPhotos
        .filter((p) => kindOf.get(p.id)?.kind === k)
        .map((p) => ({
          ...p,
          createdAt: kindOf.get(p.id)!.createdAt.toISOString(),
        }));
    const urlById = new Map(jobPhotos.map((p) => [p.id, p.url]));
    const showPositions = audience === 'ADMIN';
    const assigned = Boolean(w.assignedTechnicianId);

    return {
      ...toJobRow(w),
      contactAvailability: w.contactAvailability,
      assetRef: w.assetRef,
      notes: w.notes,
      cancelReason: w.cancelReason,
      /** On-site contact: the business sees it already; technicians only once the job is theirs. */
      requester:
        audience !== 'TECHNICIAN' || mine
          ? {
              name: w.requesterName,
              designation: w.requester?.designation ?? null,
              phone:
                audience === 'TECHNICIAN' || audience === 'ADMIN'
                  ? (w.requester?.phone ?? null)
                  : null,
            }
          : null,
      requestPhotos: audience === 'TECHNICIAN' ? requestPhotos : undefined,
      isMine: mine,
      technician: assigned
        ? {
            id: audience === 'ADMIN' ? w.assignedTechnicianId : undefined,
            name:
              w.assignedTechnician?.fullName ??
              w.assignedTechnicianName ??
              'Technician',
            phone:
              audience === 'TECHNICIAN'
                ? null
                : (w.assignedTechnician?.user?.phone ?? null),
            photo: w.assignedTechnician?.profilePhoto ?? null,
            rating: w.assignedTechnician?.rating ?? null,
            assignedBy: w.assignedByAdminId ? 'ADMIN' : 'TECHNICIAN',
          }
        : null,
      /** Business only: the code to read out now. */
      codes:
        audience === 'BUSINESS'
          ? {
              startOtp: w.status === 'ASSIGNED' ? w.startOtp : null,
              startOtpLocked: w.startOtpAttempts >= MAX_CODE_ATTEMPTS,
              happyCode: w.status === 'IN_PROGRESS' ? w.happyCode : null,
              happyCodeLocked: w.happyCodeAttempts >= MAX_CODE_ATTEMPTS,
            }
          : undefined,
      codeAttempts:
        audience === 'ADMIN'
          ? {
              start: w.startOtpAttempts,
              happy: w.happyCodeAttempts,
              max: MAX_CODE_ATTEMPTS,
            }
          : undefined,
      diagnosis: w.issueCause
        ? {
            cause: w.issueCause,
            notes: w.diagnosisNotes,
            at: w.diagnosedAt?.toISOString() ?? null,
          }
        : null,
      noPartsUsed: w.noPartsUsed,
      parts: w.parts
        .filter((p) => audience !== 'BUSINESS' || (!p.removedAt && p.status !== 'REJECTED'))
        .map(({ partId, status, verifiedAt, ...p }) => ({
          ...p,
          photoUrl: p.photoId ? (urlById.get(p.photoId) ?? null) : null,
          removedAt: p.removedAt?.toISOString() ?? null,
          createdAt: p.createdAt.toISOString(),
          // Verification is between Mubryx and the technician; the business
          // view stays as it was.
          ...(audience === 'BUSINESS'
            ? {}
            : { partId, status, verifiedAt: verifiedAt?.toISOString() ?? null }),
        })),
      /** What may be billed: confirmed, not removed. Pending lines need Mubryx first. */
      partsBilling:
        audience === 'ADMIN'
          ? {
              billable: w.parts.filter((p) => !p.removedAt && p.status === 'CONFIRMED').length,
              pendingVerification: w.parts.filter((p) => !p.removedAt && p.status === 'PENDING_VERIFICATION').length,
              removedOrRejected: w.parts.filter((p) => p.removedAt || p.status === 'REJECTED').length,
            }
          : undefined,
      /** Day reports, newest first. MISSED days are internal (technician + admin). */
      remarks: w.remarks
        .filter((r) => audience !== 'BUSINESS' || r.status !== 'MISSED')
        .map((r) => ({
          id: r.id,
          workDate: dayKey(r.workDate),
          status: r.status,
          progress: r.progress,
          note: r.note,
          pendingNote: r.pendingNote,
          visitedSite: r.visitedSite,
          nextVisitOn: r.nextVisitOn ? dayKey(r.nextVisitOn) : null,
          technicianName: r.technicianName,
          submittedAt: r.submittedAt?.toISOString() ?? null,
          createdAt: r.createdAt.toISOString(),
          updatedAt: r.updatedAt.toISOString(),
          ...(audience === 'BUSINESS' ? {} : { editCount: r.editCount }),
          ...(showPositions
            ? { lat: r.lat, lng: r.lng, distanceMeters: r.distanceMeters }
            : {}),
        })),
      /** Today's day-report duty on this job (its technician only). */
      dayReport:
        audience === 'TECHNICIAN' && mine
          ? this.dayReports.stateFor({
              status: w.status,
              assignedAt: w.assignedAt,
              remarks: w.remarks,
            })
          : undefined,
      /** Things a billing reviewer should look at twice (admins only). */
      integrity: audience === 'ADMIN' ? this.integrity(w) : undefined,
      photos: {
        diagnosis: photosOf('DIAGNOSIS'),
        part: photosOf('PART'),
        completion: photosOf('COMPLETION'),
      },
      resolution: w.resolution,
      workSummary: w.workSummary,
      verifiedAt: w.verifiedAt?.toISOString() ?? null,
      warranty: {
        ...warrantyMeta,
        reopenedFromRequestNumber: parentRef?.requestNumber ?? null,
        previousVisitCount,
        otherEligibleOrgTechCount,
        canMarkUnavailable,
        notAvailableDisabledReason,
        transferHistory,
      },
      checklist,
      ...(showPositions
        ? {
            positions: {
              start:
                w.startLat !== null
                  ? { lat: w.startLat, lng: w.startLng }
                  : null,
              complete:
                w.completeLat !== null
                  ? { lat: w.completeLat, lng: w.completeLng }
                  : null,
            },
          }
        : {}),
    };
  }

  /**
   * Review flags for billing. None of these block the technician (GPS can be
   * off, some fixes are quick); they make the unusual visible.
   */
  private integrity(w: {
    status: string;
    startedAt: Date | null;
    completedAt: Date | null;
    startLat: number | null;
    startLng: number | null;
    completeLat: number | null;
    completeLng: number | null;
    startOtpAttempts: number;
    happyCodeAttempts: number;
    parts: { removedAt: Date | null }[];
    remarks: {
      status: string;
      visitedSite: boolean | null;
      distanceMeters: number | null;
      lat: number | null;
      editCount: number;
    }[];
  }) {
    const flags: {
      code: string;
      severity: 'high' | 'medium' | 'low';
      message: string;
    }[] = [];
    const missed = w.remarks.filter((r) => r.status === 'MISSED').length;
    const late = w.remarks.filter((r) => r.status === 'LATE').length;
    if (missed)
      flags.push({
        code: 'MISSED_REPORTS',
        severity: 'high',
        message: `${missed} day ${missed === 1 ? 'report is' : 'reports are'} still not filed.`,
      });
    if (late)
      flags.push({
        code: 'LATE_REPORTS',
        severity: 'medium',
        message: `${late} day ${late === 1 ? 'report was' : 'reports were'} filed after the day ended.`,
      });
    const far = w.remarks.filter(
      (r) =>
        r.visitedSite &&
        r.distanceMeters !== null &&
        r.distanceMeters > FAR_FROM_SITE_METERS,
    ).length;
    if (far)
      flags.push({
        code: 'REPORT_FAR_FROM_SITE',
        severity: 'medium',
        message: `${far} “visited site” ${far === 1 ? 'report was' : 'reports were'} sent more than 1 km from where the job started.`,
      });
    if (w.startedAt && w.completedAt) {
      const mins = (w.completedAt.getTime() - w.startedAt.getTime()) / 60_000;
      if (mins * 60_000 < QUICK_COMPLETION_MS)
        flags.push({
          code: 'QUICK_COMPLETION',
          severity: 'medium',
          message: `Finished ${Math.max(0, Math.round(mins))} min after starting.`,
        });
    }
    if (
      w.startLat !== null &&
      w.startLng !== null &&
      w.completeLat !== null &&
      w.completeLng !== null
    ) {
      const d = distanceMeters(
        { lat: w.startLat, lng: w.startLng },
        { lat: w.completeLat, lng: w.completeLng },
      );
      if (d > FAR_FROM_SITE_METERS)
        flags.push({
          code: 'COMPLETED_AWAY',
          severity: 'medium',
          message: `Completed ${(d / 1000).toFixed(1)} km from where the job started.`,
        });
    }
    if (
      (w.startedAt && w.startLat === null) ||
      (w.completedAt && w.completeLat === null)
    )
      flags.push({
        code: 'NO_LOCATION',
        severity: 'low',
        message: 'Location was off when the job was started or finished.',
      });
    const wrong = w.startOtpAttempts + w.happyCodeAttempts;
    if (wrong)
      flags.push({
        code: 'WRONG_CODES',
        severity: wrong >= 3 ? 'medium' : 'low',
        message: `${wrong} wrong code ${wrong === 1 ? 'entry' : 'entries'}.`,
      });
    const removed = w.parts.filter((p) => p.removedAt).length;
    if (removed)
      flags.push({
        code: 'PARTS_REMOVED',
        severity: 'low',
        message: `${removed} spare ${removed === 1 ? 'part was' : 'parts were'} listed and then removed.`,
      });
    const edits = w.remarks.reduce((n, r) => n + r.editCount, 0);
    if (edits > 2)
      flags.push({
        code: 'REPORT_EDITS',
        severity: 'low',
        message: `Day reports were corrected ${edits} times.`,
      });
    return { flags };
  }

  // ── Business: codes ──────────────────────────────────────────────────────

  /** A business member regenerates a locked or leaked code (resets attempts). */
  async regenerateCode(
    actor: { organizationId: string; memberId: string; fullName?: string },
    workOrderId: string,
    which: 'START' | 'HAPPY',
  ) {
    const statuses =
      which === 'START' ? ['ASSIGNED'] : ['ASSIGNED', 'IN_PROGRESS'];
    const data =
      which === 'START'
        ? {
            startOtp: newCode(),
            startOtpAttempts: 0,
            version: { increment: 1 },
          }
        : {
            happyCode: newCode(),
            happyCodeAttempts: 0,
            version: { increment: 1 },
          };
    const res = await this.prisma.$transaction(async (tx) => {
      const r = await tx.b2bWorkOrder.updateMany({
        where: {
          id: workOrderId,
          organizationId: actor.organizationId,
          status: { in: statuses as never },
        },
        data,
      });
      if (r.count === 1) {
        await tx.b2bWorkOrderEvent.create({
          data: {
            workOrderId,
            organizationId: actor.organizationId,
            type:
              which === 'START'
                ? 'START_CODE_REGENERATED'
                : 'HAPPY_CODE_REGENERATED',
            actorType: 'MEMBER',
            actorMemberId: actor.memberId,
            actorName: actor.fullName ?? 'Member',
            internal: true,
          },
        });
      }
      return r.count;
    });
    if (res !== 1) {
      throw err(
        HttpStatus.CONFLICT,
        which === 'START'
          ? 'The start code is only needed before the technician starts.'
          : 'The happy code is only needed while the job is in progress.',
        'JOB_STATE',
      );
    }
  }

  // ── Admin ────────────────────────────────────────────────────────────────

  /** Eligible technicians for a job, or why there are none. */
  async candidates(workOrderId: string) {
    const wo = await this.prisma.b2bWorkOrder.findUnique({
      where: { id: String(workOrderId ?? '').slice(0, 64) },
      select: {
        id: true,
        organizationId: true,
        branchId: true,
        branchPinCode: true,
        serviceId: true,
        categorySlug: true,
        assignedTechnicianId: true,
      },
    });
    if (!wo) throw new NotFoundException('Service request not found.');
    const res = await this.technicians.resolveRecipient({
      organizationId: wo.organizationId,
      branchId: wo.branchId,
      categorySlug: wo.categorySlug,
      serviceId: wo.serviceId,
    });
    if (!res.eligible)
      return { eligible: false, reason: res.reason, items: [] };
    const ids = res.recipients.map((r) => r.technicianId);
    const [profiles, loads] = await Promise.all([
      this.prisma.technicianProfile.findMany({
        where: { id: { in: ids } },
        select: {
          id: true,
          fullName: true,
          profilePhoto: true,
          rating: true,
          currentCity: true,
          user: { select: { phone: true } },
        },
      }),
      this.prisma.b2bWorkOrder.groupBy({
        by: ['assignedTechnicianId'],
        where: {
          assignedTechnicianId: { in: ids },
          status: { in: ['ASSIGNED', 'IN_PROGRESS'] },
        },
        _count: { _all: true },
      }),
    ]);
    const load = new Map(
      loads.map((l) => [l.assignedTechnicianId, l._count._all]),
    );
    return {
      eligible: true,
      reason: null,
      items: profiles
        .map((p) => ({
          id: p.id,
          fullName: p.fullName ?? 'Technician',
          phone: p.user?.phone ?? null,
          photo: p.profilePhoto,
          rating: p.rating,
          city: p.currentCity,
          activeJobs: load.get(p.id) ?? 0,
          current: p.id === wo.assignedTechnicianId,
        }))
        .sort(
          (a, b) =>
            a.activeJobs - b.activeJobs || a.fullName.localeCompare(b.fullName),
        ),
    };
  }

  /** Assign or reassign (before or during work) to an eligible technician. */
  async assignByAdmin(
    adminId: string,
    adminName: string,
    workOrderId: string,
    body: AdminAssignJobDto,
  ) {
    const wo = await this.prisma.b2bWorkOrder.findUnique({
      where: { id: String(workOrderId ?? '').slice(0, 64) },
      select: {
        id: true,
        organizationId: true,
        branchId: true,
        branchPinCode: true,
        serviceId: true,
        categorySlug: true,
        status: true,
        version: true,
        assignedTechnicianId: true,
        happyCode: true,
      },
    });
    if (!wo) throw new NotFoundException('Service request not found.');
    if (
      !['PENDING_ASSIGNMENT', 'ASSIGNED', 'IN_PROGRESS'].includes(wo.status)
    ) {
      throw err(
        HttpStatus.CONFLICT,
        'Only open requests can be assigned.',
        'INVALID_TRANSITION',
      );
    }
    if (body.expectedVersion && body.expectedVersion !== wo.version) {
      throw err(
        HttpStatus.CONFLICT,
        'This request was updated. Refresh and try again.',
        'VERSION_CONFLICT',
      );
    }
    if (wo.assignedTechnicianId === body.technicianId) {
      throw err(
        HttpStatus.CONFLICT,
        'This technician already has the job.',
        'ALREADY_ASSIGNED',
      );
    }
    const res = await this.technicians.resolveRecipient({
      organizationId: wo.organizationId,
      branchId: wo.branchId,
      categorySlug: wo.categorySlug,
      serviceId: wo.serviceId,
    });
    const targetRecipient = res.eligible
      ? res.recipients.find((r) => r.technicianId === body.technicianId)
      : undefined;
    if (!targetRecipient) {
      throw err(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'That technician is not eligible for this request (must be dedicated, job-based, covering the branch PIN, and skilled in this service category).',
        'TECHNICIAN_NOT_ELIGIBLE',
        'technicianId',
      );
    }
    let name = targetRecipient.fullName?.trim() || '';
    if (!name) {
      const tech = await this.prisma.technicianProfile.findUnique({
        where: { id: body.technicianId },
        select: { fullName: true },
      });
      name = tech?.fullName?.trim() || 'Technician';
    }
    const reason = cleanText(body.reason) ?? '';
    const previous = wo.assignedTechnicianId;
    const toStatus = wo.status === 'IN_PROGRESS' ? 'IN_PROGRESS' : 'ASSIGNED';
    let settledAffected = new Set<string>();
    await this.prisma.$transaction(async (tx) => {
      if (tx.$queryRaw) {
        // Canonical lock order: technician_profiles -> b2b_work_orders
        await tx.$queryRaw`SELECT id FROM "technician_profiles" WHERE id = ${body.technicianId} FOR SHARE`;
        await tx.$queryRaw`SELECT id FROM "b2b_work_orders" WHERE id = ${wo.id} FOR UPDATE`;
      }
      // Re-verify live technician eligibility inside tx to prevent TOCTOU with unassign/mode-switch/suspend.
      const liveTech = await tx.technicianProfile.findUnique({
        where: { id: body.technicianId },
        select: {
          onboardingStatus: true,
          workforceMode: true,
          user: { select: { isActive: true } },
        },
      });
      if (
        !liveTech ||
        !liveTech.user?.isActive ||
        liveTech.onboardingStatus !== 'APPROVED' ||
        liveTech.workforceMode !== 'JOB_BASED'
      ) {
        throw err(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'That technician is no longer an active, approved job-based engineer.',
          'TECHNICIAN_NOT_ELIGIBLE',
          'technicianId',
        );
      }
      const liveAssign = await tx.b2bTechnicianAssignment.findFirst({
        where: {
          organizationId: wo.organizationId,
          technicianId: body.technicianId,
          status: 'ACTIVE',
          coveredPinCodes: { has: wo.branchPinCode },
          organization: { status: 'ACTIVE' },
        },
        select: { id: true },
      });
      if (!liveAssign) {
        throw err(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'That technician is no longer assigned to this business or branch PIN code.',
          'TECHNICIAN_NOT_ELIGIBLE',
          'technicianId',
        );
      }
      if (previous) {
        settledAffected = await this.dayReports.settleJob(wo.id, tx);
      }
      const upd = await tx.b2bWorkOrder.updateMany({
        where: { id: wo.id, version: wo.version, status: wo.status },
        data: {
          status: toStatus,
          assignedTechnicianId: body.technicianId,
          assignedTechnicianName: name,
          assignedAt: new Date(),
          assignedByAdminId: adminId,
          // A new person needs a fresh start code; the happy code survives a mid-job handover.
          ...(toStatus === 'ASSIGNED'
            ? { startOtp: newCode(), startOtpAttempts: 0 }
            : {}),
          ...(wo.happyCode
            ? {}
            : { happyCode: newCode(), happyCodeAttempts: 0 }),
          version: { increment: 1 },
        },
      });
      if (upd.count !== 1) {
        throw err(
          HttpStatus.CONFLICT,
          'This request was updated. Refresh and try again.',
          'VERSION_CONFLICT',
        );
      }
      await tx.b2bWorkOrderEvent.create({
        data: {
          workOrderId: wo.id,
          organizationId: wo.organizationId,
          type: previous ? 'REASSIGNED' : 'ASSIGNED',
          fromStatus: wo.status,
          toStatus,
          actorType: 'ADMIN',
          actorAdminId: adminId,
          actorName: adminName,
          note: `${name} assigned. ${reason}`.trim(),
        },
      });
    });
    // Defer non-critical notifications and audit logging to the next tick so the
    // HTTP response returns immediately without competing for DB pool connections.
    const previousStatus = wo.status;
    setImmediate(() => {
      for (const tid of settledAffected) {
        this.notifySettledTechnician(wo.id, tid);
      }
      void this.audit.log({
        userId: adminId,
        action: previous
          ? 'B2B_WORK_ORDER_REASSIGNED'
          : 'B2B_WORK_ORDER_ASSIGNED',
        resourceType: 'B2B_WORK_ORDER',
        resourceId: wo.id,
        details: {
          organizationId: wo.organizationId,
          technicianId: body.technicianId,
          previous,
          reason,
        },
      });
      // Ring the newly assigned technician first before withdrawing other offers.
      void this.notifier.toTechnician(wo.id, body.technicianId, 'ASSIGNED', {
        title: '🚨 Business job assigned to you',
        body: 'Open Mubryx to see the details.',
        ring: true,
      });
      if (previous) {
        void this.notifier.toTechnician(wo.id, previous, 'UNASSIGNED', {
          title: 'Job reassigned',
          body: 'Mubryx moved one of your business jobs to another technician.',
        });
      }
      if (previousStatus === 'PENDING_ASSIGNMENT') {
        void this.notifier.withdraw(wo.id, { keep: body.technicianId });
      }
      this.notifier.toAdmins(wo.id, 'ASSIGNED');
    });
  }

  /**
   * After a technician is removed from a business: their open jobs there go
   * back to the queue (work done so far stays on the job) and others are alerted.
   */
  async releaseForRemovedTechnician(
    organizationId: string,
    technicianId: string,
    adminId: string,
  ) {
    const jobs = await this.prisma.b2bWorkOrder.findMany({
      where: {
        organizationId,
        assignedTechnicianId: technicianId,
        status: { in: ['ASSIGNED', 'IN_PROGRESS'] },
      },
      select: { id: true, status: true, version: true },
    });
    const released: string[] = [];
    for (const j of jobs) {
      let settledAffected = new Set<string>();
      const ok = await this.prisma.$transaction(async (tx) => {
        if (tx.$queryRaw) {
          await tx.$queryRaw`SELECT id FROM "b2b_work_orders" WHERE id = ${j.id} FOR UPDATE`;
        }
        settledAffected = await this.dayReports.settleJob(j.id, tx);
        const r = await tx.b2bWorkOrder.updateMany({
          where: {
            id: j.id,
            version: j.version,
            assignedTechnicianId: technicianId,
          },
          data: {
            status: 'PENDING_ASSIGNMENT',
            assignedTechnicianId: null,
            assignedTechnicianName: null,
            assignedAt: null,
            assignedByAdminId: null,
            startOtp: null,
            startOtpAttempts: 0,
            happyCode: null,
            happyCodeAttempts: 0,
            startedAt: null,
            version: { increment: 1 },
          },
        });
        if (r.count !== 1) return false;
        await tx.b2bWorkOrderEvent.create({
          data: {
            workOrderId: j.id,
            organizationId,
            type: 'UNASSIGNED',
            fromStatus: j.status,
            toStatus: 'PENDING_ASSIGNMENT',
            actorType: 'ADMIN',
            actorAdminId: adminId,
            actorName: 'Mubryx admin',
            note: 'Technician removed from this business; the job is open again.',
          },
        });
        return true;
      });
      if (ok) {
        released.push(j.id);
        for (const tid of settledAffected) {
          this.notifySettledTechnician(j.id, tid);
        }
      }
    }
    for (const id of released) {
      void this.notifier.toTechnician(id, technicianId, 'UNASSIGNED', {
        title: 'Job removed',
        body: 'You are no longer assigned to this business.',
      });
      void this.notifier.announce(id, { exclude: technicianId });
      this.notifier.toAdmins(id, 'UNASSIGNED');
    }
    return released;
  }
}
