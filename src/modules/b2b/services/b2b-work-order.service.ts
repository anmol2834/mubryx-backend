import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
  forwardRef,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { PrismaService } from '../../../prisma/prisma.service';
import { Prisma } from '../../../generated/prisma/client';
import { B2bActor } from '../b2b.decorators';
import { toCapabilities } from '../b2b.mappers';
import { B2B_CATALOG_CATEGORY_SLUGS } from './b2b-catalog.service';
import { B2bThrottleService } from './b2b-throttle.service';
import { B2bJobNotifierService } from './b2b-job-notifier.service';
// File-level cycle (the job service reuses helpers below): injected via forwardRef.
import { B2bJobService } from './b2b-job.service';
import {
  B2bWorkOrderMediaService,
  sniffImage,
} from './b2b-work-order-media.service';
import {
  B2bCreateWorkOrderDto,
  B2bReopenWorkOrderDto,
  MAX_WORK_ORDER_PHOTOS,
} from '../dto/b2b-work-order.dto';
import {
  type ActiveReopenRef,
  B2B_WARRANTY_DAYS,
  COMPLETED_WARRANTY_STATUSES,
  NEW_FAULT_RESOLUTION,
  REOPEN_ELIGIBLE_INVOICE_STATUSES,
  TERMINAL_WORK_ORDER_STATUSES,
  computeWarrantyExpiresAt,
  computeWarrantyMeta,
  resolveWarrantyRootId,
} from '../b2b-warranty.util';

// ── Shared vocabulary ─────────────────────────────────────────────────────

export type WorkOrderStatus =
  | 'PENDING_ASSIGNMENT'
  | 'ASSIGNED'
  | 'IN_PROGRESS'
  | 'ON_HOLD'
  | 'WORK_SUBMITTED'
  | 'VERIFIED'
  | 'DISPUTED'
  | 'CLOSED'
  | 'CANCELLED';

/** Statuses that still need work (dashboards, "open" counters). */
export const OPEN_STATUSES: WorkOrderStatus[] = [
  'PENDING_ASSIGNMENT',
  'ASSIGNED',
  'IN_PROGRESS',
  'ON_HOLD',
  'WORK_SUBMITTED',
  'DISPUTED',
];

/** Before dispatch the business may cancel on its own (PDF §12). */
export const BUSINESS_CANCELLABLE: WorkOrderStatus[] = [
  'PENDING_ASSIGNMENT',
  'ON_HOLD',
];

export const TERMINAL_STATUSES: WorkOrderStatus[] = [
  'CANCELLED',
  'CLOSED',
  'VERIFIED',
];

export const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
const STAGED_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_STAGED_PER_MEMBER = 30;
const LIST_DEFAULT = 20;
const LIST_MAX = 50;

export function requestNumberFor(seq: number): string {
  return `MBX-WO-${String(seq).padStart(6, '0')}`;
}

export function clean(v?: string | null): string | null {
  if (typeof v !== 'string') return null;
  const t = v.replace(/\s+/g, ' ').trim();
  return t.length ? t : null;
}

/** Multi-line text: trims each line, keeps line breaks, collapses blank runs. */
export function cleanText(v?: string | null): string | null {
  if (typeof v !== 'string') return null;
  const t = v
    .split(/\r?\n/)
    .map((l) => l.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return t.length ? t : null;
}

export function encodeKeyset(createdAt: Date, id: string): string {
  return Buffer.from(
    JSON.stringify({ c: createdAt.toISOString(), id }),
  ).toString('base64url');
}

export function decodeKeyset(raw?: string): { c: Date; id: string } | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as {
      c?: unknown;
      id?: unknown;
    } | null;
    const c = new Date(typeof v?.c === 'string' ? v.c : NaN);
    if (typeof v?.id === 'string' && !Number.isNaN(c.getTime()))
      return { c, id: v.id };
  } catch {
    /* fall through */
  }
  throw new BadRequestException({
    message: 'Invalid cursor.',
    field: 'cursor',
  });
}

/** Newest first, stable on ties. */
export function keysetWhere(
  after: { c: Date; id: string } | null,
): Prisma.B2bWorkOrderWhereInput {
  if (!after) return {};
  return {
    OR: [
      { createdAt: { lt: after.c } },
      { createdAt: after.c, id: { lt: after.id } },
    ],
  };
}

export const KEYSET_ORDER: Prisma.B2bWorkOrderOrderByWithRelationInput[] = [
  { createdAt: 'desc' },
  { id: 'desc' },
];

export function clampLimit(
  raw: unknown,
  def = LIST_DEFAULT,
  max = LIST_MAX,
): number {
  const n = Number(raw);
  return Math.min(
    max,
    Math.max(1, Number.isFinite(n) && n > 0 ? Math.floor(n) : def),
  );
}

export const WORK_ORDER_CORE_SELECT = {
  id: true,
  requestNumber: true,
  organizationId: true,
  branchId: true,
  requesterMemberId: true,
  requesterName: true,
  status: true,
  urgency: true,
  version: true,
  serviceId: true,
  serviceTitle: true,
  categorySlug: true,
  categoryName: true,
  categoryImage: true,
  serviceImage: true,
  issueSummary: true,
  preferredWindow: true,
  contactAvailability: true,
  building: true,
  floor: true,
  room: true,
  assetRef: true,
  notes: true,
  branchName: true,
  branchCode: true,
  branchAddress: true,
  branchCity: true,
  branchState: true,
  branchPinCode: true,
  holdReason: true,
  cancelReason: true,
  cancelledAt: true,
  completedAt: true,
  verifiedAt: true,
  resolution: true,
  assignedTechnicianId: true,
  assignedTechnicianName: true,
  isWarrantyReopen: true,
  reopenedFromId: true,
  warrantyRootId: true,
  warrantyExpiresAt: true,
  reopenCount: true,
  reopenReason: true,
  previousTechnicianId: true,
  previousTechnicianName: true,
  createdAt: true,
  updatedAt: true,
  _count: { select: { attachments: true } },
} satisfies Prisma.B2bWorkOrderSelect;

type CoreRow = Prisma.B2bWorkOrderGetPayload<{
  select: typeof WORK_ORDER_CORE_SELECT;
}>;

/** Price-free DTO shared by portal list/detail (mirrors business-web B2bWorkOrder). */
export function toWorkOrderCore(
  w: CoreRow,
  activeReopen?: ActiveReopenRef | null,
  rootInvoiceIssued = false,
) {
  return {
    id: w.id,
    requestNumber: w.requestNumber,
    organizationId: w.organizationId,
    branchId: w.branchId,
    branchName: w.branchName,
    branchCode: w.branchCode,
    branchPinCode: w.branchPinCode,
    branchAddress: [w.branchAddress, w.branchCity, w.branchState]
      .filter(Boolean)
      .join(', '),
    requesterMemberId: w.requesterMemberId,
    requesterName: w.requesterName,
    serviceId: w.serviceId,
    serviceTitle: w.serviceTitle,
    serviceCategory: w.categoryName,
    categorySlug: w.categorySlug,
    serviceImage: w.serviceImage ?? w.categoryImage ?? null,
    categoryImage: w.categoryImage ?? null,
    issueSummary: w.issueSummary,
    urgency: w.urgency,
    preferredWindow: w.preferredWindow ?? '',
    contactAvailability: w.contactAvailability ?? undefined,
    building: w.building ?? undefined,
    floor: w.floor ?? undefined,
    room: w.room ?? undefined,
    assetRef: w.assetRef ?? undefined,
    notes: w.notes ?? undefined,
    status: w.status,
    version: w.version,
    assignedTechnicianName: w.assignedTechnicianName ?? null,
    completedAt: w.completedAt?.toISOString() ?? null,
    verifiedAt: w.verifiedAt?.toISOString() ?? null,
    resolution: w.resolution ?? null,
    isWarrantyReopen: w.isWarrantyReopen,
    warranty: computeWarrantyMeta({ ...w, rootInvoiceIssued }, activeReopen),
    holdReasonSummary:
      w.status === 'ON_HOLD'
        ? (w.holdReason ?? undefined)
        : w.status === 'CANCELLED'
          ? w.cancelReason
            ? `Cancelled: ${w.cancelReason}`
            : undefined
          : undefined,
    cancelReason: w.cancelReason ?? undefined,
    cancelledAt: w.cancelledAt?.toISOString(),
    photoCount: w._count.attachments,
    photoUrls: [] as string[],
    visits: [] as unknown[],
    dailyRemarks: [] as unknown[],
    createdAt: w.createdAt.toISOString(),
    updatedAt: w.updatedAt.toISOString(),
  };
}

/** The slice of a Fastify request (with @fastify/multipart) that uploads use. */
export interface MultipartPart {
  filename?: string;
  mimetype?: string;
  file?: { truncated?: boolean };
  toBuffer(): Promise<Buffer>;
}
export interface MultipartRequest {
  isMultipart?: () => boolean;
  file(opts: {
    limits: { fileSize: number; files: number; fields: number };
  }): Promise<MultipartPart | undefined>;
}

function isUniqueViolation(err: unknown): boolean {
  // With the pg driver adapter the violated constraint is not reliably named
  // in `meta.target`; callers re-check the specific key instead.
  return (err as { code?: string })?.code === 'P2002';
}

// ── Business portal service ───────────────────────────────────────────────

/**
 * Service requests as the business sees them.
 *
 * Visibility (enforced in every query, never by the client):
 *  - owner and business ADMIN: every request of a branch they hold a grant for;
 *  - everyone else: only requests they raised themselves.
 * Unknown or invisible requests are 404 (no existence leak).
 * Cancellation: the requester or the owner, and only before dispatch.
 */
@Injectable()
export class B2bWorkOrderService {
  private readonly logger = new Logger(B2bWorkOrderService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly media: B2bWorkOrderMediaService,
    private readonly throttle: B2bThrottleService,
    private readonly notifier: B2bJobNotifierService,
    @Inject(forwardRef(() => B2bJobService))
    private readonly jobs: B2bJobService,
  ) {}

  static seesBranchWide(actor: B2bActor): boolean {
    return actor.isOwner || actor.roles.includes('ADMIN');
  }

  private assertBranchGrant(actor: B2bActor, branchId: unknown): string {
    const id = typeof branchId === 'string' ? branchId.trim() : '';
    if (!id)
      throw new BadRequestException({
        message: 'Choose a branch.',
        field: 'branchId',
      });
    if (!actor.branchIds.includes(id)) {
      throw new ForbiddenException('You do not have access to this branch.');
    }
    return id;
  }

  private visibleWhere(
    actor: B2bActor,
    branchId: string,
  ): Prisma.B2bWorkOrderWhereInput {
    return {
      organizationId: actor.organizationId,
      branchId,
      ...(B2bWorkOrderService.seesBranchWide(actor)
        ? {}
        : { requesterMemberId: actor.memberId }),
    };
  }

  private canCancel(
    actor: B2bActor,
    w: { status: string; requesterMemberId: string },
  ): boolean {
    return (
      BUSINESS_CANCELLABLE.includes(w.status as WorkOrderStatus) &&
      (actor.isOwner || w.requesterMemberId === actor.memberId)
    );
  }

  // ── Create ──────────────────────────────────────────────────────────────

  async create(actor: B2bActor, body: B2bCreateWorkOrderDto, rawKey: unknown) {
    const key = typeof rawKey === 'string' ? rawKey.trim() : '';
    if (!/^[A-Za-z0-9_.:-]{8,120}$/.test(key)) {
      throw new BadRequestException({
        message: 'A valid X-Idempotency-Key header is required.',
        field: 'idempotencyKey',
      });
    }

    const attachmentIds = [
      ...new Set(
        (body.attachmentIds ?? []).map((s) => s.trim()).filter(Boolean),
      ),
    ];
    if (attachmentIds.length > MAX_WORK_ORDER_PHOTOS) {
      throw new BadRequestException({
        message: `Attach at most ${MAX_WORK_ORDER_PHOTOS} photos.`,
        field: 'attachmentIds',
      });
    }
    const input = {
      branchId: body.branchId.trim(),
      serviceId: body.serviceId.trim(),
      issueSummary: cleanText(body.issueSummary),
      urgency: body.urgency ?? 'NORMAL',
      preferredWindow: clean(body.preferredWindow),
      contactAvailability: clean(body.contactAvailability),
      building: clean(body.building),
      floor: clean(body.floor),
      room: clean(body.room),
      assetRef: clean(body.assetRef),
      notes: cleanText(body.notes),
      attachmentIds: [...attachmentIds].sort(),
    };
    if (!input.issueSummary || input.issueSummary.length < 3) {
      throw new BadRequestException({
        message: 'Describe the issue.',
        field: 'issueSummary',
      });
    }
    const fingerprint = crypto
      .createHash('sha256')
      .update(JSON.stringify({ m: actor.memberId, ...input }))
      .digest('hex');

    // Retry of an already-committed request → same request, no side effects.
    const replay = await this.findReplay(actor, key, fingerprint);
    if (replay) return replay;

    const branchId = this.assertBranchGrant(actor, input.branchId);
    const [branch, member, service] = await Promise.all([
      this.prisma.b2bBranch.findFirst({
        where: { id: branchId, organizationId: actor.organizationId },
        select: {
          id: true,
          name: true,
          code: true,
          addressLine: true,
          city: true,
          state: true,
          pinCode: true,
          isActive: true,
          isPinCovered: true,
          status: true,
          policyVersion: true,
        },
      }),
      this.prisma.b2bMember.findFirst({
        where: {
          id: actor.memberId,
          organizationId: actor.organizationId,
          status: 'ACTIVE',
        },
        select: { fullName: true },
      }),
      this.prisma.service.findFirst({
        where: {
          id: input.serviceId,
          isActive: true,
          parentId: null,
          Category: {
            slug: { in: [...B2B_CATALOG_CATEGORY_SLUGS] },
            isActive: true,
            OR: [{ parentId: null }, { parent: { isActive: true } }],
          },
          OR: [
            { subCategoryId: null },
            {
              subCategory: {
                isActive: true,
                OR: [{ parentId: null }, { parent: { isActive: true } }],
              },
            },
          ],
        },
        select: {
          id: true,
          title: true,
          image: true,
          Category: { select: { slug: true, name: true, image: true } },
        },
      }),
    ]);
    if (!branch)
      throw new ForbiddenException('You do not have access to this branch.');
    if (!member)
      throw new ForbiddenException('Your membership is no longer active.');
    if (branch.status !== 'APPROVED' || !branch.isActive) {
      throw new UnprocessableEntityException({
        message:
          'This branch is not verified yet. Services can be requested once Mubryx verifies it.',
        field: 'branchId',
        errorCode: 'BRANCH_NOT_VERIFIED',
      });
    }
    if (!branch.isPinCovered) {
      throw new UnprocessableEntityException({
        message:
          "Service is not available for this branch's PIN yet. Your coordinator can request coverage from Mubryx.",
        field: 'branchId',
        errorCode: 'PIN_NOT_COVERED',
      });
    }
    if (!service || !service.Category) {
      throw new UnprocessableEntityException({
        message: 'This service is no longer available. Choose another service.',
        field: 'serviceId',
        errorCode: 'SERVICE_UNAVAILABLE',
      });
    }

    try {
      const created = await this.prisma.$transaction(async (tx) => {
        const [{ seq }] = await tx.$queryRaw<Array<{ seq: bigint | number }>>`
          SELECT nextval(pg_get_serial_sequence('"b2b_work_orders"', 'seq')) AS seq`;
        const seqNum = Number(seq);
        const wo = await tx.b2bWorkOrder.create({
          data: {
            seq: seqNum,
            requestNumber: requestNumberFor(seqNum),
            organizationId: actor.organizationId,
            branchId: branch.id,
            requesterMemberId: actor.memberId,
            urgency: input.urgency,
            serviceId: service.id,
            serviceTitle: service.title,
            categorySlug: service.Category.slug,
            categoryName: service.Category.name,
            categoryImage: service.Category.image ?? null,
            serviceImage: service.image ?? null,
            issueSummary: input.issueSummary!,
            preferredWindow: input.preferredWindow,
            contactAvailability: input.contactAvailability,
            building: input.building,
            floor: input.floor,
            room: input.room,
            assetRef: input.assetRef,
            notes: input.notes,
            branchName: branch.name,
            branchCode: branch.code,
            branchAddress: branch.addressLine,
            branchCity: branch.city,
            branchState: branch.state,
            branchPinCode: branch.pinCode,
            policyVersion: branch.policyVersion,
            requesterName: member.fullName,
            idempotencyKey: key,
            requestFingerprint: fingerprint,
          },
          select: { id: true },
        });
        if (input.attachmentIds.length) {
          const bound = await tx.b2bWorkOrderAttachment.updateMany({
            where: {
              id: { in: input.attachmentIds },
              organizationId: actor.organizationId,
              uploadedByMemberId: actor.memberId,
              status: 'STAGED',
              workOrderId: null,
              createdAt: { gt: new Date(Date.now() - STAGED_TTL_MS) },
            },
            data: {
              status: 'ATTACHED',
              workOrderId: wo.id,
              attachedAt: new Date(),
            },
          });
          if (bound.count !== input.attachmentIds.length) {
            throw new UnprocessableEntityException({
              message:
                'Some photos expired or were already used. Remove them and upload again.',
              field: 'attachmentIds',
              errorCode: 'ATTACHMENT_UNAVAILABLE',
            });
          }
        }
        await tx.b2bWorkOrderEvent.create({
          data: {
            workOrderId: wo.id,
            organizationId: actor.organizationId,
            type: 'CREATED',
            toStatus: 'PENDING_ASSIGNMENT',
            actorType: 'MEMBER',
            actorMemberId: actor.memberId,
            actorName: member.fullName,
          },
        });
        return wo;
      });
      // Ring the dedicated technicians after commit (never on a replay).
      void this.notifier.announce(created.id);
      this.notifier.toAdmins(created.id, 'CREATED');
      return this.detailFor(actor, created.id);
    } catch (err) {
      // A concurrent retry with the same key won the insert: return its result.
      if (isUniqueViolation(err)) {
        const winner = await this.findReplay(actor, key, fingerprint);
        if (winner) return winner;
      }
      throw err;
    }
  }

  private async findReplay(actor: B2bActor, key: string, fingerprint: string) {
    const existing = await this.prisma.b2bWorkOrder.findUnique({
      where: {
        organizationId_idempotencyKey: {
          organizationId: actor.organizationId,
          idempotencyKey: key,
        },
      },
      select: { id: true, requesterMemberId: true, requestFingerprint: true },
    });
    if (!existing) return null;
    if (
      existing.requesterMemberId !== actor.memberId ||
      existing.requestFingerprint !== fingerprint
    ) {
      throw new ConflictException({
        message:
          'This request key was already used for a different request. Refresh and try again.',
        errorCode: 'IDEMPOTENCY_KEY_REUSED',
      });
    }
    return this.detailFor(actor, existing.id);
  }

  // ── Read ────────────────────────────────────────────────────────────────

  async list(
    actor: B2bActor,
    q: { branchId?: string; cursor?: string; limit?: unknown },
  ) {
    const branchId = this.assertBranchGrant(actor, q.branchId);
    const limit = clampLimit(q.limit);
    const after = decodeKeyset(q.cursor);
    const where = this.visibleWhere(actor, branchId);
    const [rows, total] = await Promise.all([
      this.prisma.b2bWorkOrder.findMany({
        where: { ...where, ...keysetWhere(after) },
        orderBy: KEYSET_ORDER,
        take: limit + 1,
        select: WORK_ORDER_CORE_SELECT,
      }),
      after ? Promise.resolve(null) : this.prisma.b2bWorkOrder.count({ where }),
    ]);
    const page = rows.slice(0, limit);
    const [activeReopens, issuedRoots] = await Promise.all([
      this.activeReopensByRoot(page),
      this.issuedInvoiceRoots(page),
    ]);
    const last = page[page.length - 1];
    return {
      items: page.map((w) => {
        const rootId = resolveWarrantyRootId(w);
        return {
          ...toWorkOrderCore(w, activeReopens.get(rootId), issuedRoots.has(rootId)),
          canCancel: this.canCancel(actor, w),
        };
      }),
      nextCursor:
        rows.length > limit && last
          ? encodeKeyset(last.createdAt, last.id)
          : null,
      total,
      scope: B2bWorkOrderService.seesBranchWide(actor) ? 'BRANCH' : 'OWN',
    };
  }

  private async activeReopensByRoot(
    rows: ReadonlyArray<{
      id: string;
      status: string;
      warrantyRootId: string | null;
    }>,
  ): Promise<Map<string, ActiveReopenRef>> {
    const rootIds = Array.from(
      new Set(
        rows
          .filter((r) =>
            (COMPLETED_WARRANTY_STATUSES as readonly string[]).includes(
              r.status,
            ),
          )
          .map((r) => resolveWarrantyRootId(r)),
      ),
    );
    const map = new Map<string, ActiveReopenRef>();
    if (!rootIds.length) return map;
    const active = await this.prisma.b2bWorkOrder.findMany({
      where: {
        warrantyRootId: { in: rootIds },
        isWarrantyReopen: true,
        status: {
          notIn: [...TERMINAL_WORK_ORDER_STATUSES] as WorkOrderStatus[],
        },
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        requestNumber: true,
        status: true,
        warrantyRootId: true,
      },
    });
    for (const a of active) {
      if (a.warrantyRootId && !map.has(a.warrantyRootId)) {
        map.set(a.warrantyRootId, {
          id: a.id,
          requestNumber: a.requestNumber,
          status: a.status,
        });
      }
    }
    return map;
  }

  private async issuedInvoiceRoots(
    rows: ReadonlyArray<{
      id: string;
      status: string;
      warrantyRootId: string | null;
    }>,
  ): Promise<Set<string>> {
    const rootIds = Array.from(
      new Set(
        rows
          .filter((r) =>
            (COMPLETED_WARRANTY_STATUSES as readonly string[]).includes(
              r.status,
            ),
          )
          .map((r) => resolveWarrantyRootId(r)),
      ),
    );
    if (!rootIds.length) return new Set();
    const issued = await this.prisma.b2bInvoice.findMany({
      where: {
        workOrderId: { in: rootIds },
        status: { in: [...REOPEN_ELIGIBLE_INVOICE_STATUSES] },
      },
      select: { workOrderId: true },
    });
    return new Set(issued.map((inv) => inv.workOrderId));
  }

  /** Status counters for the dashboard (same visibility as the list). */
  async summary(actor: B2bActor, q: { branchId?: string }) {
    const branchId = this.assertBranchGrant(actor, q.branchId);
    const groups = await this.prisma.b2bWorkOrder.groupBy({
      by: ['status'],
      where: this.visibleWhere(actor, branchId),
      _count: { _all: true },
    });
    const byStatus: Record<string, number> = {};
    let total = 0;
    for (const g of groups) {
      byStatus[g.status] = g._count._all;
      total += g._count._all;
    }
    const open = OPEN_STATUSES.reduce((n, s) => n + (byStatus[s] ?? 0), 0);
    return {
      total,
      open,
      byStatus,
      scope: B2bWorkOrderService.seesBranchWide(actor) ? 'BRANCH' : 'OWN',
    };
  }

  async detail(actor: B2bActor, id: string) {
    return this.detailFor(actor, String(id ?? '').slice(0, 64));
  }

  private async detailFor(
    actor: B2bActor,
    id: string,
    opts: { allowAnyBranch?: boolean } = {},
  ) {
    const caps = toCapabilities(actor);
    const branchWide = B2bWorkOrderService.seesBranchWide(actor);
    const w = await this.prisma.b2bWorkOrder.findFirst({
      where: {
        id,
        organizationId: actor.organizationId,
        ...(opts.allowAnyBranch || actor.isOwner
          ? {}
          : { branchId: { in: actor.branchIds } }),
        ...(branchWide
          ? {}
          : { requesterMemberId: actor.memberId }),
      },
      select: {
        ...WORK_ORDER_CORE_SELECT,
        invoice: {
          select: {
            id: true,
            invoiceNumber: true,
            status: true,
            totalPaise: true,
            issuedAt: true,
            dueDate: true,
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
        events: {
          where: { internal: false },
          orderBy: { createdAt: 'asc' },
          take: 200,
          select: {
            id: true,
            type: true,
            fromStatus: true,
            toStatus: true,
            actorType: true,
            actorMemberId: true,
            actorName: true,
            note: true,
            createdAt: true,
          },
        },
      },
    });
    if (!w) throw new NotFoundException('Service request not found.');
    const rootId = resolveWarrantyRootId(w);
    const [attachments, job, activeReopens, issuedRoots, parentRef, previousVisitCount] =
      await Promise.all([
        this.media.urlsFor(w.attachments),
        this.jobs.view(w.id, { audience: 'BUSINESS' }),
        this.activeReopensByRoot([w]),
        this.issuedInvoiceRoots([w]),
        w.reopenedFromId
          ? this.prisma.b2bWorkOrder.findUnique({
              where: { id: w.reopenedFromId },
              select: { requestNumber: true },
            })
          : Promise.resolve(null),
        w.isWarrantyReopen
          ? this.prisma.b2bWorkOrder.count({
              where: {
                OR: [{ id: rootId }, { warrantyRootId: rootId }],
                id: { not: w.id },
                createdAt: { lt: w.createdAt },
              },
            })
          : Promise.resolve(0),
      ]);
    const transferHistory = w.events
      .filter((e) => e.type === 'REOPEN_UNAVAILABLE')
      .map((e) => ({
        id: e.id,
        technicianName: e.actorName,
        reason: e.note ?? '',
        createdAt: e.createdAt.toISOString(),
      }));
    return {
      ...toWorkOrderCore(w, activeReopens.get(rootId), issuedRoots.has(rootId)),
      reopenedFromRequestNumber: parentRef?.requestNumber ?? null,
      previousVisitCount,
      transferHistory,
      photoUrls: attachments.map((a) => a.url),
      attachments,
      job,
      timeline: w.events
        .filter(
          (e) =>
            caps.canReadBilling ||
            (e.type !== 'INVOICE_ISSUED' && e.type !== 'INVOICE_SETTLED'),
        )
        .map((e) => ({
          id: e.id,
          type: e.type,
          fromStatus: e.fromStatus,
          toStatus: e.toStatus,
          // Mubryx staff are never named to the business.
          actorName: e.actorType === 'ADMIN' ? 'Mubryx team' : e.actorName,
          actorType: e.actorType,
          isYou: e.actorMemberId === actor.memberId,
          note: e.note,
          createdAt: e.createdAt.toISOString(),
        })),
      canCancel: this.canCancel(actor, w),
      invoice:
        caps.canReadBilling && w.invoice
          ? {
              id: w.invoice.id,
              invoiceNumber: w.invoice.invoiceNumber,
              status: w.invoice.status,
              totalMinor: w.invoice.totalPaise,
              issuedAt: w.invoice.issuedAt.toISOString(),
              dueDate: w.invoice.dueDate.toISOString(),
            }
          : null,
    };
  }

  // ── Warranty Reopen (30 days, ₹0 free revisit) ──────────────────────────

  async reopen(
    actor: B2bActor,
    id: string,
    body: B2bReopenWorkOrderDto,
    rawKey?: unknown,
  ) {
    const sourceId = String(id ?? '').slice(0, 64);
    const reason = cleanText(body.reason);
    if (!reason || reason.length < 5) {
      throw new BadRequestException({
        message: 'Describe what issue returned (at least 5 characters).',
        field: 'reason',
      });
    }
    const preferredWindow = clean(body.preferredWindow);
    const attachmentIds = [
      ...new Set(
        (body.attachmentIds ?? []).map((s) => s.trim()).filter(Boolean),
      ),
    ];
    if (attachmentIds.length > MAX_WORK_ORDER_PHOTOS) {
      throw new BadRequestException({
        message: `Attach at most ${MAX_WORK_ORDER_PHOTOS} photos.`,
        field: 'attachmentIds',
      });
    }
    const providedKey = typeof rawKey === 'string' ? rawKey.trim() : '';
    const key =
      providedKey && /^[A-Za-z0-9_.:-]{8,120}$/.test(providedKey)
        ? providedKey
        : `reopen-${crypto.randomUUID()}`;
    const fingerprint = crypto
      .createHash('sha256')
      .update(
        JSON.stringify({
          op: 'REOPEN',
          m: actor.memberId,
          sourceId,
          reason,
          preferredWindow,
          attachmentIds: [...attachmentIds].sort(),
        }),
      )
      .digest('hex');

    if (providedKey) {
      const replay = await this.findReplay(actor, key, fingerprint);
      if (replay) return replay;
    }

    const member = await this.prisma.b2bMember.findFirst({
      where: {
        id: actor.memberId,
        organizationId: actor.organizationId,
        status: 'ACTIVE',
      },
      select: { fullName: true },
    });
    if (!member) {
      throw new ForbiddenException('Your membership is no longer active.');
    }

    const branchWide = B2bWorkOrderService.seesBranchWide(actor);
    let assignedTarget: {
      technicianId: string;
      fullName: string;
      isOriginal: boolean;
    } | null = null;
    let createdId = '';

    try {
      const txResult = await this.prisma.$transaction(async (tx) => {
        if (tx.$queryRaw) {
          await tx.$queryRaw`SELECT id FROM "b2b_work_orders" WHERE id = ${sourceId} FOR UPDATE`;
        }
        const source = await tx.b2bWorkOrder.findFirst({
          where: {
            id: sourceId,
            organizationId: actor.organizationId,
            ...(actor.isOwner ? {} : { branchId: { in: actor.branchIds } }),
            ...(branchWide ? {} : { requesterMemberId: actor.memberId }),
          },
          select: {
            id: true,
            requestNumber: true,
            organizationId: true,
            branchId: true,
            status: true,
            resolution: true,
            serviceId: true,
            serviceTitle: true,
            categorySlug: true,
            categoryName: true,
            categoryImage: true,
            serviceImage: true,
            contactAvailability: true,
            building: true,
            floor: true,
            room: true,
            assetRef: true,
            branchName: true,
            branchCode: true,
            branchAddress: true,
            branchCity: true,
            branchState: true,
            branchPinCode: true,
            policyVersion: true,
            completedAt: true,
            verifiedAt: true,
            assignedTechnicianId: true,
            assignedTechnicianName: true,
            warrantyRootId: true,
            warrantyExpiresAt: true,
            reopenCount: true,
          },
        });
        if (!source) throw new NotFoundException('Service request not found.');
        if (
          !(COMPLETED_WARRANTY_STATUSES as readonly string[]).includes(
            source.status,
          )
        ) {
          throw new ConflictException({
            message: 'Only completed service requests can be reopened.',
            errorCode: 'REOPEN_NOT_COMPLETED',
          });
        }
        if (source.resolution === NEW_FAULT_RESOLUTION) {
          throw new ConflictException({
            message:
              'This visit was closed as a new fault outside the original complaint. Book a new service request for the new fault, or reopen the original covered visit if the original issue returned.',
            errorCode: 'REOPEN_NEW_FAULT_CLOSED',
          });
        }

        const rootId = resolveWarrantyRootId(source);
        let root = source;
        if (rootId !== source.id) {
          if (tx.$queryRaw) {
            await tx.$queryRaw`SELECT id FROM "b2b_work_orders" WHERE id = ${rootId} FOR UPDATE`;
          }
          const foundRoot = await tx.b2bWorkOrder.findUnique({
            where: { id: rootId },
            select: {
              completedAt: true,
              verifiedAt: true,
              warrantyExpiresAt: true,
            },
          });
          if (foundRoot) {
            // Strictly anchor expiry to the root original completion timestamp — never reset!
            const rootExpiry =
              foundRoot.warrantyExpiresAt ??
              computeWarrantyExpiresAt({
                completedAt: foundRoot.completedAt,
                verifiedAt: foundRoot.verifiedAt,
              });
            root = { ...source, ...foundRoot, warrantyExpiresAt: rootExpiry };
          }
        }

        const warrantyExpiresAt = computeWarrantyExpiresAt({
          warrantyExpiresAt: root.warrantyExpiresAt,
          completedAt: root.completedAt,
          verifiedAt: root.verifiedAt,
        });
        const now = new Date();
        if (!warrantyExpiresAt || warrantyExpiresAt.getTime() <= now.getTime()) {
          throw new UnprocessableEntityException({
            message: `The ${B2B_WARRANTY_DAYS}-day free warranty window has expired for this request. Please book a new service request.`,
            errorCode: 'WARRANTY_EXPIRED',
          });
        }

        const issuedInvoice = await tx.b2bInvoice.findFirst({
          where: {
            workOrderId: rootId,
            status: { in: [...REOPEN_ELIGIBLE_INVOICE_STATUSES] },
          },
          select: { id: true, status: true },
        });
        if (!issuedInvoice) {
          throw new ConflictException({
            message:
              'Reopen will be available once Mubryx Billing issues the final invoice for this service.',
            errorCode: 'REOPEN_BILL_NOT_ISSUED',
          });
        }

        const existingActive = await tx.b2bWorkOrder.findFirst({
          where: {
            warrantyRootId: rootId,
            isWarrantyReopen: true,
            status: {
              notIn: [...TERMINAL_WORK_ORDER_STATUSES] as WorkOrderStatus[],
            },
          },
          select: { id: true, requestNumber: true },
        });
        if (existingActive) {
          throw new ConflictException({
            message: `A warranty reopen (${existingActive.requestNumber}) is already open for this service.`,
            errorCode: 'REOPEN_ALREADY_ACTIVE',
            activeReopenId: existingActive.id,
            activeReopenRequestNumber: existingActive.requestNumber,
          });
        }

        const branch = await tx.b2bBranch.findFirst({
          where: { id: source.branchId, organizationId: actor.organizationId },
          select: { isActive: true, status: true },
        });
        if (!branch || branch.status !== 'APPROVED' || !branch.isActive) {
          throw new UnprocessableEntityException({
            message: 'This branch is currently inactive. Contact Mubryx support.',
            errorCode: 'BRANCH_NOT_ACTIVE',
          });
        }

        const maxAgg = await tx.b2bWorkOrder.aggregate({
          where: { OR: [{ id: rootId }, { warrantyRootId: rootId }] },
          _max: { reopenCount: true },
        });
        const nextReopenCount = (maxAgg._max.reopenCount ?? 0) + 1;

        // Strictly same-organization eligible technicians; original technician first!
        const pool = await this.jobs.resolveReopenTechPool(
          tx,
          {
            organizationId: source.organizationId,
            branchPinCode: source.branchPinCode,
            categorySlug: source.categorySlug,
          },
          [],
        );
        const original = source.assignedTechnicianId
          ? pool.find((t) => t.technicianId === source.assignedTechnicianId)
          : undefined;
        const picked = original ?? pool[0] ?? null;
        const target = picked
          ? {
              technicianId: picked.technicianId,
              fullName: picked.fullName,
              isOriginal: Boolean(original),
            }
          : null;

        const [{ seq }] = await tx.$queryRaw<Array<{ seq: bigint | number }>>`
          SELECT nextval(pg_get_serial_sequence('"b2b_work_orders"', 'seq')) AS seq`;
        const seqNum = Number(seq);
        const created = await tx.b2bWorkOrder.create({
          data: {
            seq: seqNum,
            requestNumber: requestNumberFor(seqNum),
            organizationId: source.organizationId,
            branchId: source.branchId,
            requesterMemberId: actor.memberId,
            requesterName: member.fullName,
            status: target ? 'ASSIGNED' : 'PENDING_ASSIGNMENT',
            urgency: 'HIGH',
            serviceId: source.serviceId,
            serviceTitle: source.serviceTitle,
            categorySlug: source.categorySlug,
            categoryName: source.categoryName,
            categoryImage: source.categoryImage,
            serviceImage: source.serviceImage,
            issueSummary: reason,
            preferredWindow,
            contactAvailability: source.contactAvailability,
            building: source.building,
            floor: source.floor,
            room: source.room,
            assetRef: source.assetRef,
            notes: null,
            branchName: source.branchName,
            branchCode: source.branchCode,
            branchAddress: source.branchAddress,
            branchCity: source.branchCity,
            branchState: source.branchState,
            branchPinCode: source.branchPinCode,
            policyVersion: source.policyVersion,
            isWarrantyReopen: true,
            reopenedFromId: source.id,
            warrantyRootId: rootId,
            warrantyExpiresAt,
            reopenCount: nextReopenCount,
            reopenReason: reason,
            previousTechnicianId: source.assignedTechnicianId,
            previousTechnicianName: source.assignedTechnicianName,
            unavailableTechnicianIds: [],
            assignedTechnicianId: target?.technicianId ?? null,
            assignedTechnicianName: target?.fullName ?? null,
            assignedAt: target ? now : null,
            assignedByAdminId: null,
            startOtp: target ? this.jobs.generateCode() : null,
            startOtpAttempts: 0,
            happyCode: target ? this.jobs.generateCode() : null,
            happyCodeAttempts: 0,
            idempotencyKey: key,
            requestFingerprint: fingerprint,
          },
          select: { id: true, requestNumber: true },
        });

        if (attachmentIds.length) {
          const bound = await tx.b2bWorkOrderAttachment.updateMany({
            where: {
              id: { in: attachmentIds },
              organizationId: actor.organizationId,
              uploadedByMemberId: actor.memberId,
              status: 'STAGED',
              workOrderId: null,
              createdAt: { gt: new Date(Date.now() - STAGED_TTL_MS) },
            },
            data: {
              status: 'ATTACHED',
              workOrderId: created.id,
              attachedAt: now,
            },
          });
          if (bound.count !== attachmentIds.length) {
            throw new UnprocessableEntityException({
              message:
                'Some photos expired or were already used. Remove them and upload again.',
              field: 'attachmentIds',
              errorCode: 'ATTACHMENT_UNAVAILABLE',
            });
          }
        }

        await tx.b2bWorkOrderEvent.create({
          data: {
            workOrderId: created.id,
            organizationId: source.organizationId,
            type: 'WARRANTY_REOPENED',
            toStatus: target ? 'ASSIGNED' : 'PENDING_ASSIGNMENT',
            actorType: 'MEMBER',
            actorMemberId: actor.memberId,
            actorName: member.fullName,
            note: `Reopened from ${source.requestNumber} (30-day free warranty). ${reason}`,
            internal: false,
          },
        });
        if (target) {
          await tx.b2bWorkOrderEvent.create({
            data: {
              workOrderId: created.id,
              organizationId: source.organizationId,
              type: 'ASSIGNED',
              fromStatus: 'PENDING_ASSIGNMENT',
              toStatus: 'ASSIGNED',
              actorType: 'SYSTEM',
              actorName: 'Mubryx dispatch',
              note: target.isOriginal
                ? `Routed to original technician ${target.fullName}.`
                : `Original technician unavailable; routed to ${target.fullName} (same organization).`,
              internal: false,
            },
          });
        }

        return { created, target, source };
      });
      createdId = txResult.created.id;
      assignedTarget = txResult.target;

      if (assignedTarget) {
        void this.notifier.toTechnician(
          createdId,
          assignedTarget.technicianId,
          'ASSIGNED',
          {
            title: 'Warranty reopen job',
            body: `${txResult.source.serviceTitle} · ${txResult.source.branchName} (${txResult.source.branchPinCode})`,
            ring: true,
          },
        );
      }
      this.notifier.toAdmins(createdId, 'REOPENED');
      return this.detailFor(actor, createdId);
    } catch (err) {
      if (isUniqueViolation(err)) {
        if (providedKey) {
          const winner = await this.findReplay(actor, key, fingerprint);
          if (winner) return winner;
        }
        throw new ConflictException({
          message:
            'A warranty revisit is already open for this service request. Please wait for it to finish before reopening again.',
          errorCode: 'REOPEN_ALREADY_ACTIVE',
        });
      }
      throw err;
    }
  }

  async previousAudit(actor: B2bActor, id: string) {
    const branchWide = B2bWorkOrderService.seesBranchWide(actor);
    const exists = await this.prisma.b2bWorkOrder.findFirst({
      where: {
        id: String(id ?? '').slice(0, 64),
        organizationId: actor.organizationId,
        ...(actor.isOwner ? {} : { branchId: { in: actor.branchIds } }),
        ...(branchWide ? {} : { requesterMemberId: actor.memberId }),
      },
      select: { id: true },
    });
    if (!exists) throw new NotFoundException('Service request not found.');
    return this.jobs.previousAudit(exists.id, { audience: 'BUSINESS' });
  }

  // ── Cancel ──────────────────────────────────────────────────────────────

  async cancel(
    actor: B2bActor,
    id: string,
    body: { reason: string; expectedVersion?: number },
  ) {
    const reason = clean(body.reason);
    if (!reason || reason.length < 3) {
      throw new BadRequestException({
        message: 'Tell us why you are cancelling.',
        field: 'reason',
      });
    }
    const current = await this.prisma.b2bWorkOrder.findFirst({
      where: {
        id: String(id ?? '').slice(0, 64),
        organizationId: actor.organizationId,
        branchId: { in: actor.branchIds },
        ...(B2bWorkOrderService.seesBranchWide(actor)
          ? {}
          : { requesterMemberId: actor.memberId }),
      },
      select: {
        id: true,
        status: true,
        version: true,
        requesterMemberId: true,
      },
    });
    if (!current) throw new NotFoundException('Service request not found.');
    if (!actor.isOwner && current.requesterMemberId !== actor.memberId) {
      throw new ForbiddenException(
        'Only the person who raised this request or the business owner can cancel it.',
      );
    }
    if (current.status === 'CANCELLED') {
      throw new ConflictException({
        message: 'This request is already cancelled.',
        errorCode: 'ALREADY_CANCELLED',
      });
    }
    if (!BUSINESS_CANCELLABLE.includes(current.status)) {
      throw new ConflictException({
        message:
          'A technician is already handling this request. Contact Mubryx support to cancel it.',
        errorCode: 'NOT_CANCELLABLE',
      });
    }
    if (body.expectedVersion && body.expectedVersion !== current.version) {
      throw new ConflictException({
        message: 'This request was updated. Refresh to see the latest status.',
        errorCode: 'VERSION_CONFLICT',
      });
    }
    const member = await this.prisma.b2bMember.findFirst({
      where: { id: actor.memberId, organizationId: actor.organizationId },
      select: { fullName: true },
    });
    await this.prisma.$transaction(async (tx) => {
      // Compare-and-set on status + version: two concurrent cancels (or a
      // cancel racing an admin action) get exactly one winner.
      const res = await tx.b2bWorkOrder.updateMany({
        where: {
          id: current.id,
          organizationId: actor.organizationId,
          version: current.version,
          status: { in: BUSINESS_CANCELLABLE },
        },
        data: {
          status: 'CANCELLED',
          version: { increment: 1 },
          cancelReason: reason,
          cancelledAt: new Date(),
          cancelledByMemberId: actor.memberId,
        },
      });
      if (res.count !== 1) {
        throw new ConflictException({
          message:
            'This request was updated. Refresh to see the latest status.',
          errorCode: 'VERSION_CONFLICT',
        });
      }
      await tx.b2bWorkOrderEvent.create({
        data: {
          workOrderId: current.id,
          organizationId: actor.organizationId,
          type: 'CANCELLED',
          fromStatus: current.status,
          toStatus: 'CANCELLED',
          actorType: 'MEMBER',
          actorMemberId: actor.memberId,
          actorName: member?.fullName ?? 'Member',
          note: reason,
        },
      });
    });
    // Only an open job is ringing; an ON_HOLD one was withdrawn when it was held,
    // and a second "no longer available" push would confuse every technician.
    if (current.status === 'PENDING_ASSIGNMENT')
      void this.notifier.withdraw(current.id);
    this.notifier.toAdmins(current.id, 'CANCELLED');
    return this.detailFor(actor, current.id);
  }

  /** A business member regenerates the start code or the happy code. */
  async regenerateCode(actor: B2bActor, id: string, which: 'START' | 'HAPPY') {
    const w = await this.prisma.b2bWorkOrder.findFirst({
      where: {
        id: String(id ?? '').slice(0, 64),
        organizationId: actor.organizationId,
        branchId: { in: actor.branchIds },
        ...(B2bWorkOrderService.seesBranchWide(actor)
          ? {}
          : { requesterMemberId: actor.memberId }),
      },
      select: { id: true, assignedTechnicianId: true },
    });
    if (!w) throw new NotFoundException('Service request not found.');
    if (!(await this.throttle.hit(`wo-code:${actor.memberId}`, 20, 3600))) {
      throw new HttpException(
        {
          message: 'Too many new codes. Try again in a while.',
          errorCode: 'RATE_LIMITED',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const member = await this.prisma.b2bMember.findFirst({
      where: { id: actor.memberId, organizationId: actor.organizationId },
      select: { fullName: true },
    });
    await this.jobs.regenerateCode(
      {
        organizationId: actor.organizationId,
        memberId: actor.memberId,
        fullName: member?.fullName,
      },
      w.id,
      which,
    );
    if (w.assignedTechnicianId)
      void this.notifier.toTechnician(w.id, w.assignedTechnicianId, 'UPDATED');
    this.notifier.toAdmins(w.id, `${which}_CODE_REGENERATED`);
    return this.detailFor(actor, w.id);
  }

  // ── Photo uploads ───────────────────────────────────────────────────────

  async upload(actor: B2bActor, req: MultipartRequest) {
    if (!(await this.throttle.hit(`wo-upload:${actor.memberId}`, 60, 3600))) {
      throw new HttpException(
        {
          message: 'Too many uploads. Try again in a while.',
          errorCode: 'RATE_LIMITED',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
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
    } catch (err) {
      if (
        (err as { code?: string })?.code === 'FST_REQ_FILE_TOO_LARGE' ||
        part.file?.truncated
      ) {
        throw new HttpException(
          {
            message: 'Each photo must be 8 MB or smaller.',
            field: 'file',
            errorCode: 'FILE_TOO_LARGE',
          },
          HttpStatus.PAYLOAD_TOO_LARGE,
        );
      }
      throw new BadRequestException({
        message: 'The upload could not be read.',
        field: 'file',
      });
    }
    if (part.file?.truncated || buffer.length > MAX_PHOTO_BYTES) {
      throw new HttpException(
        {
          message: 'Each photo must be 8 MB or smaller.',
          field: 'file',
          errorCode: 'FILE_TOO_LARGE',
        },
        HttpStatus.PAYLOAD_TOO_LARGE,
      );
    }
    if (buffer.length === 0)
      throw new BadRequestException({
        message: 'The photo is empty.',
        field: 'file',
      });
    const kind = sniffImage(buffer);
    if (!kind) {
      throw new HttpException(
        {
          message: 'Upload a JPG, PNG or WEBP photo.',
          field: 'file',
          errorCode: 'UNSUPPORTED_TYPE',
        },
        HttpStatus.UNSUPPORTED_MEDIA_TYPE,
      );
    }

    await this.purgeExpiredStaged(actor);
    const staged = await this.prisma.b2bWorkOrderAttachment.count({
      where: { uploadedByMemberId: actor.memberId, status: 'STAGED' },
    });
    if (staged >= MAX_STAGED_PER_MEMBER) {
      throw new HttpException(
        {
          message:
            'You have too many unsent photos. Submit or remove some first.',
          errorCode: 'TOO_MANY_STAGED',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const key = this.media.objectKey(actor.organizationId, kind.ext);
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const originalName =
      clean(String(part.filename ?? ''))?.slice(0, 120) ?? null;
    await this.media.put(key, buffer, kind.mime, {
      organization: actor.organizationId,
      member: actor.memberId,
      sha256,
    });
    try {
      const att = await this.prisma.b2bWorkOrderAttachment.create({
        data: {
          organizationId: actor.organizationId,
          uploadedByMemberId: actor.memberId,
          storageKey: key,
          mimeType: kind.mime,
          sizeBytes: buffer.length,
          sha256,
          originalName,
        },
        select: { id: true, storageKey: true, mimeType: true, sizeBytes: true },
      });
      return {
        id: att.id,
        mimeType: att.mimeType,
        sizeBytes: att.sizeBytes,
        url: await this.media.urlFor(att),
      };
    } catch (err) {
      await this.media.removeMany([key]);
      throw err;
    }
  }

  async removeStaged(actor: B2bActor, attachmentId: string) {
    const att = await this.prisma.b2bWorkOrderAttachment.findFirst({
      where: {
        id: String(attachmentId ?? '').slice(0, 64),
        organizationId: actor.organizationId,
        uploadedByMemberId: actor.memberId,
      },
      select: { id: true, status: true, storageKey: true },
    });
    if (!att) throw new NotFoundException('Photo not found.');
    if (att.status !== 'STAGED') {
      throw new ConflictException({
        message: 'This photo is already part of a submitted request.',
      });
    }
    const res = await this.prisma.b2bWorkOrderAttachment.deleteMany({
      where: { id: att.id, status: 'STAGED' },
    });
    if (res.count) await this.media.removeMany([att.storageKey]);
    return { removed: res.count === 1 };
  }

  /** Lazily drops this member's abandoned uploads (older than 24 h). */
  private async purgeExpiredStaged(actor: B2bActor) {
    try {
      // DELETE … RETURNING: only objects whose row was really removed are
      // deleted from storage (a photo attached meanwhile is untouched).
      const cutoff = new Date(Date.now() - STAGED_TTL_MS);
      const gone = await this.prisma.$queryRaw<Array<{ storageKey: string }>>`
        DELETE FROM "b2b_work_order_attachments"
        WHERE "uploadedByMemberId" = ${actor.memberId}
          AND "status" = 'STAGED'
          AND "createdAt" < ${cutoff}
        RETURNING "storageKey"`;
      if (gone.length)
        await this.media.removeMany(gone.map((g) => g.storageKey));
    } catch (err) {
      this.logger.warn(
        `Staged photo cleanup skipped: ${(err as Error)?.message}`,
      );
    }
  }
}
