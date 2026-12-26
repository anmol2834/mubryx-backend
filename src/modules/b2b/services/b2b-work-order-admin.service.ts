import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { Prisma } from '../../../generated/prisma/client';
import { AuditLogService } from '../../admin/services/audit-log.service';
import { maskPhone } from '../b2b-crypto.util';
import { B2bWorkOrderMediaService } from './b2b-work-order-media.service';
import { B2bJobService } from './b2b-job.service';
import { B2bJobNotifierService } from './b2b-job-notifier.service';
import { resolveWarrantyRootId } from '../b2b-warranty.util';
import {
  KEYSET_ORDER,
  OPEN_STATUSES,
  TERMINAL_STATUSES,
  WORK_ORDER_CORE_SELECT,
  WorkOrderStatus,
  clampLimit,
  clean,
  cleanText,
  decodeKeyset,
  encodeKeyset,
  keysetWhere,
  toWorkOrderCore,
} from './b2b-work-order.service';

const ALL_STATUSES: WorkOrderStatus[] = [
  'PENDING_ASSIGNMENT',
  'ASSIGNED',
  'IN_PROGRESS',
  'ON_HOLD',
  'WORK_SUBMITTED',
  'VERIFIED',
  'DISPUTED',
  'CLOSED',
  'CANCELLED',
];

type Transition = {
  type: string;
  from: WorkOrderStatus[];
  to?: WorkOrderStatus;
  conflict: string;
};

/**
 * Mubryx operations view of every business's service requests: queue,
 * per-organization and per-branch rollups, full audit trail (including
 * internal notes) and the pre-dispatch commands (hold, resume, cancel,
 * urgency, notes). Assignment arrives with the technician workflow.
 */
@Injectable()
export class B2bWorkOrderAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly media: B2bWorkOrderMediaService,
    private readonly audit: AuditLogService,
    private readonly jobs: B2bJobService,
    private readonly notifier: B2bJobNotifierService,
  ) {}

  private parseStatuses(raw?: string): WorkOrderStatus[] | null {
    if (!raw) return null;
    const key = raw.trim().toUpperCase();
    if (key === 'ALL' || !key) return null;
    if (key === 'OPEN') return OPEN_STATUSES;
    const list = key
      .split(',')
      .map((s) => s.trim())
      .filter((s): s is WorkOrderStatus =>
        (ALL_STATUSES as string[]).includes(s),
      );
    if (!list.length)
      throw new BadRequestException({
        message: 'Unknown status.',
        field: 'status',
      });
    return list;
  }

  private filterWhere(q: {
    organizationId?: string;
    branchId?: string;
    status?: string;
    warranty?: string;
    search?: string;
  }): Prisma.B2bWorkOrderWhereInput {
    const where: Prisma.B2bWorkOrderWhereInput = {};
    const org = clean(q.organizationId)?.slice(0, 64);
    const branch = clean(q.branchId)?.slice(0, 64);
    if (org) where.organizationId = org;
    if (branch) where.branchId = branch;
    if (q.warranty === 'true' || q.warranty === '1') {
      where.isWarrantyReopen = true;
    }
    const statuses = this.parseStatuses(q.status);
    if (statuses) where.status = { in: statuses };
    const term = clean(q.search)?.slice(0, 80);
    if (term) {
      const contains = { contains: term, mode: 'insensitive' as const };
      where.AND = [
        {
          OR: [
            { requestNumber: contains },
            { serviceTitle: contains },
            { categoryName: contains },
            { issueSummary: contains },
            { requesterName: contains },
            { branchName: contains },
            { branchPinCode: { startsWith: term } },
            { room: contains },
            { building: contains },
            { organization: { displayName: contains } },
          ],
        },
      ];
    }
    return where;
  }

  // ── Read models ─────────────────────────────────────────────────────────

  /**
   * Rollups for the operations screen. Without an organization: platform
   * totals plus one row per business that has requests. With one: that
   * business's totals plus a row per branch (including branches with none).
   */
  async overview(q: { organizationId?: string }) {
    const orgId = clean(q.organizationId)?.slice(0, 64) ?? null;
    const scope: Prisma.B2bWorkOrderWhereInput = orgId
      ? { organizationId: orgId }
      : {};

    const [statusGroups, oldestPending] = await Promise.all([
      this.prisma.b2bWorkOrder.groupBy({
        by: ['status'],
        where: scope,
        _count: { _all: true },
      }),
      this.prisma.b2bWorkOrder.findFirst({
        where: { ...scope, status: 'PENDING_ASSIGNMENT' },
        orderBy: { createdAt: 'asc' },
        select: { createdAt: true },
      }),
    ]);
    const byStatus: Record<string, number> = {};
    let total = 0;
    for (const g of statusGroups) {
      byStatus[g.status] = g._count._all;
      total += g._count._all;
    }
    const totals = {
      total,
      open: OPEN_STATUSES.reduce((n, s) => n + (byStatus[s] ?? 0), 0),
      byStatus,
      oldestPendingAt: oldestPending?.createdAt.toISOString() ?? null,
    };

    if (!orgId) {
      const [groups, latest] = await Promise.all([
        this.prisma.b2bWorkOrder.groupBy({
          by: ['organizationId', 'status'],
          _count: { _all: true },
        }),
        this.prisma.b2bWorkOrder.groupBy({
          by: ['organizationId'],
          _max: { createdAt: true },
        }),
      ]);
      const ids = [...new Set(groups.map((g) => g.organizationId))];
      const orgs = ids.length
        ? await this.prisma.b2bOrganization.findMany({
            where: { id: { in: ids } },
            select: {
              id: true,
              displayName: true,
              internalCode: true,
              status: true,
              businessType: true,
            },
          })
        : [];
      const lastAt = new Map(
        latest.map((l) => [l.organizationId, l._max.createdAt]),
      );
      const rows = orgs.map((o) => {
        const mine = groups.filter((g) => g.organizationId === o.id);
        const count = (s: WorkOrderStatus[]) =>
          mine
            .filter((g) => s.includes(g.status))
            .reduce((n, g) => n + g._count._all, 0);
        return {
          id: o.id,
          displayName: o.displayName,
          internalCode: o.internalCode,
          status: o.status,
          businessType: o.businessType,
          total: mine.reduce((n, g) => n + g._count._all, 0),
          open: count(OPEN_STATUSES),
          pending: count(['PENDING_ASSIGNMENT']),
          lastRequestAt: lastAt.get(o.id)?.toISOString() ?? null,
        };
      });
      rows.sort(
        (a, b) =>
          b.open - a.open ||
          (b.lastRequestAt ?? '').localeCompare(a.lastRequestAt ?? ''),
      );
      return { totals, organizations: rows };
    }

    const org = await this.prisma.b2bOrganization.findUnique({
      where: { id: orgId },
      select: {
        id: true,
        displayName: true,
        internalCode: true,
        status: true,
        businessType: true,
        branches: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            name: true,
            code: true,
            city: true,
            pinCode: true,
            status: true,
            isActive: true,
          },
        },
      },
    });
    if (!org) throw new NotFoundException('Organization not found.');
    const branchGroups = await this.prisma.b2bWorkOrder.groupBy({
      by: ['branchId', 'status'],
      where: { organizationId: orgId },
      _count: { _all: true },
    });
    const branches = org.branches.map((b) => {
      const mine = branchGroups.filter((g) => g.branchId === b.id);
      const count = (s: WorkOrderStatus[]) =>
        mine
          .filter((g) => s.includes(g.status))
          .reduce((n, g) => n + g._count._all, 0);
      return {
        ...b,
        total: mine.reduce((n, g) => n + g._count._all, 0),
        open: count(OPEN_STATUSES),
        pending: count(['PENDING_ASSIGNMENT']),
      };
    });
    const orgInfo = {
      id: org.id,
      displayName: org.displayName,
      internalCode: org.internalCode,
      status: org.status,
      businessType: org.businessType,
    };
    return { totals, organization: orgInfo, branches };
  }

  async list(q: {
    organizationId?: string;
    branchId?: string;
    status?: string;
    warranty?: string;
    search?: string;
    cursor?: string;
    limit?: unknown;
  }) {
    const limit = clampLimit(q.limit, 25, 50);
    const after = decodeKeyset(q.cursor);
    const where = this.filterWhere(q);
    const [rows, total] = await Promise.all([
      this.prisma.b2bWorkOrder.findMany({
        where: { ...where, ...keysetWhere(after) },
        orderBy: KEYSET_ORDER,
        take: limit + 1,
        select: {
          ...WORK_ORDER_CORE_SELECT,
          organization: {
            select: { id: true, displayName: true, internalCode: true },
          },
        },
      }),
      after ? Promise.resolve(null) : this.prisma.b2bWorkOrder.count({ where }),
    ]);
    const page = rows.slice(0, limit);
    const rootIds = Array.from(new Set(page.map((w) => resolveWarrantyRootId(w))));
    const chainRows = rootIds.length
      ? await this.prisma.b2bWorkOrder.findMany({
          where: {
            OR: [
              { id: { in: rootIds } },
              { warrantyRootId: { in: rootIds } },
            ],
          },
          select: { id: true, warrantyRootId: true },
        })
      : [];
    const chainCount = new Map<string, number>();
    for (const r of chainRows) {
      const k = r.warrantyRootId || r.id;
      chainCount.set(k, (chainCount.get(k) ?? 0) + 1);
    }
    const last = page[page.length - 1];
    return {
      items: page.map((w) => ({
        ...toWorkOrderCore(w),
        chainVisitCount: chainCount.get(resolveWarrantyRootId(w)) ?? 1,
        organization: w.organization,
      })),
      nextCursor:
        rows.length > limit && last
          ? encodeKeyset(last.createdAt, last.id)
          : null,
      total,
    };
  }

  async detail(id: string) {
    const w = await this.prisma.b2bWorkOrder.findUnique({
      where: { id: String(id ?? '').slice(0, 64) },
      select: {
        ...WORK_ORDER_CORE_SELECT,
        policyVersion: true,
        cancelledByAdminId: true,
        cancelledByMemberId: true,
        organization: {
          select: {
            id: true,
            displayName: true,
            internalCode: true,
            status: true,
            coordinatorName: true,
          },
        },
        branch: {
          select: {
            id: true,
            name: true,
            code: true,
            status: true,
            isActive: true,
            isPinCovered: true,
          },
        },
        requester: {
          select: {
            id: true,
            fullName: true,
            email: true,
            phone: true,
            designation: true,
            status: true,
            roles: true,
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
        invoice: {
          select: {
            id: true,
            invoiceNumber: true,
            status: true,
            totalPaise: true,
            issuedAt: true,
            dueDate: true,
            settledAt: true,
          },
        },
        events: {
          orderBy: { createdAt: 'asc' },
          take: 500,
          select: {
            id: true,
            type: true,
            fromStatus: true,
            toStatus: true,
            actorType: true,
            actorName: true,
            actorAdminId: true,
            actorMemberId: true,
            note: true,
            internal: true,
            createdAt: true,
          },
        },
      },
    });
    if (!w) throw new NotFoundException('Service request not found.');
    const rootId = resolveWarrantyRootId(w);
    const [attachments, job, chainVisitCount, parentRef] = await Promise.all([
      this.media.urlsFor(w.attachments),
      this.jobs.view(w.id, { audience: 'ADMIN' }),
      this.prisma.b2bWorkOrder.count({
        where: { OR: [{ id: rootId }, { warrantyRootId: rootId }] },
      }),
      w.reopenedFromId
        ? this.prisma.b2bWorkOrder.findUnique({
            where: { id: w.reopenedFromId },
            select: { requestNumber: true },
          })
        : Promise.resolve(null),
    ]);
    const transferHistory = w.events
      .filter((e) => e.type === 'REOPEN_UNAVAILABLE')
      .map((e) => ({
        id: e.id,
        technicianName: e.actorName ?? 'Technician',
        reason: e.note ?? '',
        createdAt: e.createdAt.toISOString(),
      }));
    const status = w.status;
    return {
      ...toWorkOrderCore(w),
      chainVisitCount,
      reopenedFromRequestNumber: parentRef?.requestNumber ?? null,
      transferHistory,
      policyVersion: w.policyVersion,
      organization: w.organization,
      branch: w.branch,
      requester: {
        id: w.requester.id,
        fullName: w.requester.fullName,
        email: w.requester.email,
        phoneMasked: maskPhone(w.requester.phone),
        designation: w.requester.designation,
        status: w.requester.status,
        roles: w.requester.roles,
      },
      photoUrls: attachments.map((a) => a.url),
      attachments,
      timeline: w.events.map((e) => ({
        ...e,
        createdAt: e.createdAt.toISOString(),
      })),
      allowedActions: {
        hold: status === 'PENDING_ASSIGNMENT',
        resume: status === 'ON_HOLD',
        cancel: !TERMINAL_STATUSES.includes(status),
        urgency: !TERMINAL_STATUSES.includes(status),
        note: true,
        assign:
          status === 'PENDING_ASSIGNMENT' ||
          status === 'ASSIGNED' ||
          status === 'IN_PROGRESS',
      },
      job,
      invoice: w.invoice
        ? {
            id: w.invoice.id,
            invoiceNumber: w.invoice.invoiceNumber,
            status: w.invoice.status,
            totalPaise: w.invoice.totalPaise,
            issuedAt: w.invoice.issuedAt.toISOString(),
            dueDate: w.invoice.dueDate.toISOString(),
            settledAt: w.invoice.settledAt?.toISOString() ?? null,
          }
        : null,
    };
  }

  // ── Commands ────────────────────────────────────────────────────────────

  private async adminName(adminId: string): Promise<string> {
    const u = await this.prisma.user.findUnique({
      where: { id: adminId },
      select: { name: true },
    });
    return clean(u?.name) ?? 'Mubryx admin';
  }

  /** Compare-and-set transition + event + audit, one winner under concurrency. */
  private async transition(
    adminId: string,
    id: string,
    t: Transition,
    opts: {
      expectedVersion?: number;
      note?: string | null;
      data?: Prisma.B2bWorkOrderUpdateManyMutationInput;
      internal?: boolean;
    },
  ) {
    const woId = String(id ?? '').slice(0, 64);
    const current = await this.prisma.b2bWorkOrder.findUnique({
      where: { id: woId },
      select: {
        id: true,
        organizationId: true,
        status: true,
        version: true,
        assignedTechnicianId: true,
      },
    });
    if (!current) throw new NotFoundException('Service request not found.');
    if (!t.from.includes(current.status)) {
      throw new ConflictException({
        message: t.conflict,
        errorCode: 'INVALID_TRANSITION',
        status: current.status,
      });
    }
    if (opts.expectedVersion && opts.expectedVersion !== current.version) {
      throw new ConflictException({
        message:
          'This request changed since you opened it. Refresh and try again.',
        errorCode: 'VERSION_CONFLICT',
      });
    }
    const name = await this.adminName(adminId);
    let settledAffected = new Set<string>();
    await this.prisma.$transaction(async (tx) => {
      if (tx.$queryRaw) {
        await tx.$queryRaw`SELECT id FROM "b2b_work_orders" WHERE id = ${current.id} FOR UPDATE`;
      }
      if (t.type === 'CANCELLED' && current.assignedTechnicianId) {
        settledAffected = await this.jobs.settleJob(current.id, tx);
      }
      const res = await tx.b2bWorkOrder.updateMany({
        where: {
          id: current.id,
          version: current.version,
          status: { in: t.from },
        },
        data: {
          ...(opts.data ?? {}),
          ...(t.to ? { status: t.to } : {}),
          version: { increment: 1 },
        },
      });
      if (res.count !== 1) {
        throw new ConflictException({
          message:
            'This request changed since you opened it. Refresh and try again.',
          errorCode: 'VERSION_CONFLICT',
        });
      }
      await tx.b2bWorkOrderEvent.create({
        data: {
          workOrderId: current.id,
          organizationId: current.organizationId,
          type: t.type,
          fromStatus: t.to ? current.status : null,
          toStatus: t.to ?? null,
          actorType: 'ADMIN',
          actorAdminId: adminId,
          actorName: name,
          note: opts.note ?? null,
          internal: opts.internal ?? false,
        },
      });
    });
    for (const tid of settledAffected) {
      void this.jobs.notifySettledTechnician(current.id, tid);
    }
    void this.audit.log({
      userId: adminId,
      action: `B2B_WORK_ORDER_${t.type}`,
      resourceType: 'B2B_WORK_ORDER',
      resourceId: current.id,
      details: {
        organizationId: current.organizationId,
        from: current.status,
        to: t.to ?? current.status,
      },
    });
    this.deliver(t.type, current);
    return this.detail(current.id);
  }

  /** Tell the technicians concerned (after commit; never fails the action). */
  private deliver(
    type: string,
    prev: { id: string; status: string; assignedTechnicianId: string | null },
  ) {
    const techId = prev.assignedTechnicianId;
    const assigned =
      techId && (prev.status === 'ASSIGNED' || prev.status === 'IN_PROGRESS');
    switch (type) {
      case 'ON_HOLD':
        void this.notifier.withdraw(prev.id);
        break;
      case 'RESUMED':
        void this.notifier.announce(prev.id);
        break;
      case 'CANCELLED':
        if (prev.status === 'PENDING_ASSIGNMENT') {
          void this.notifier.withdraw(prev.id);
        } else {
          if (assigned) {
            void this.notifier.toTechnician(prev.id, techId, 'UNASSIGNED', {
              title: 'Job cancelled',
              body: 'Mubryx cancelled one of your business jobs. Stop work on it.',
            });
          }
          void this.notifier.withdraw(prev.id, {
            keep: assigned ? techId : undefined,
          });
        }
        break;
      default:
        if (assigned)
          void this.notifier.toTechnician(prev.id, techId, 'UPDATED');
    }
    this.notifier.toAdmins(prev.id, type);
  }

  hold(
    adminId: string,
    id: string,
    body: { reason: string; expectedVersion?: number },
  ) {
    const reason = this.requireReason(body.reason);
    return this.transition(
      adminId,
      id,
      {
        type: 'ON_HOLD',
        from: ['PENDING_ASSIGNMENT'],
        to: 'ON_HOLD',
        conflict: 'Only requests waiting for assignment can be put on hold.',
      },
      {
        expectedVersion: body.expectedVersion,
        note: reason,
        data: { holdReason: reason },
      },
    );
  }

  resume(
    adminId: string,
    id: string,
    body: { reason: string; expectedVersion?: number },
  ) {
    const reason = this.requireReason(body.reason);
    return this.transition(
      adminId,
      id,
      {
        type: 'RESUMED',
        from: ['ON_HOLD'],
        to: 'PENDING_ASSIGNMENT',
        conflict: 'This request is not on hold.',
      },
      {
        expectedVersion: body.expectedVersion,
        note: reason,
        data: { holdReason: null },
      },
    );
  }

  cancel(
    adminId: string,
    id: string,
    body: { reason: string; expectedVersion?: number },
  ) {
    const reason = this.requireReason(body.reason);
    return this.transition(
      adminId,
      id,
      {
        type: 'CANCELLED',
        from: ALL_STATUSES.filter((s) => !TERMINAL_STATUSES.includes(s)),
        to: 'CANCELLED',
        conflict: 'This request is already closed or cancelled.',
      },
      {
        expectedVersion: body.expectedVersion,
        note: reason,
        data: {
          cancelReason: reason,
          cancelledAt: new Date(),
          cancelledByAdminId: adminId,
          holdReason: null,
          startOtp: null,
          happyCode: null,
        },
      },
    );
  }

  setUrgency(
    adminId: string,
    id: string,
    body: { urgency: 'NORMAL' | 'HIGH' | 'URGENT'; expectedVersion?: number },
  ) {
    return this.transition(
      adminId,
      id,
      {
        type: 'URGENCY_CHANGED',
        from: ALL_STATUSES.filter((s) => !TERMINAL_STATUSES.includes(s)),
        conflict: 'Urgency cannot change on a closed or cancelled request.',
      },
      {
        expectedVersion: body.expectedVersion,
        note: `Urgency set to ${body.urgency.toLowerCase()}.`,
        data: { urgency: body.urgency },
        internal: true,
      },
    );
  }

  async addNote(
    adminId: string,
    id: string,
    body: { note: string; internal?: boolean },
  ) {
    const note = cleanText(body.note);
    if (!note)
      throw new BadRequestException({
        message: 'Write a note.',
        field: 'note',
      });
    const wo = await this.prisma.b2bWorkOrder.findUnique({
      where: { id: String(id ?? '').slice(0, 64) },
      select: { id: true, organizationId: true },
    });
    if (!wo) throw new NotFoundException('Service request not found.');
    const internal = body.internal !== false;
    await this.prisma.b2bWorkOrderEvent.create({
      data: {
        workOrderId: wo.id,
        organizationId: wo.organizationId,
        type: internal ? 'INTERNAL_NOTE' : 'MESSAGE',
        actorType: 'ADMIN',
        actorAdminId: adminId,
        actorName: await this.adminName(adminId),
        note,
        internal,
      },
    });
    this.notifier.toAdmins(wo.id, internal ? 'INTERNAL_NOTE' : 'MESSAGE');
    return this.detail(wo.id);
  }

  /**
   * Confirms or rejects a spare-part line before billing. Only confirmed,
   * not removed lines are billable; a rejected line stays on record with the
   * reason. Closed (invoiced) and cancelled orders are not changed.
   */
  async decidePart(
    adminId: string,
    id: string,
    partId: string,
    body: { decision: 'CONFIRM' | 'REJECT'; reason?: string },
  ) {
    const wo = await this.prisma.b2bWorkOrder.findUnique({
      where: { id: String(id ?? '').slice(0, 64) },
      select: { id: true, organizationId: true, status: true, assignedTechnicianId: true },
    });
    if (!wo) throw new NotFoundException('Service request not found.');
    if (['CLOSED', 'CANCELLED'].includes(wo.status)) {
      throw new ConflictException({
        message: 'This request is closed; its parts can no longer change.',
        errorCode: 'JOB_STATE',
      });
    }
    const reason = body.decision === 'REJECT' ? this.requireReason(body.reason ?? '') : null;
    const name = await this.adminName(adminId);
    const line = await this.prisma.$transaction(async (tx) => {
      if (tx.$queryRaw) {
        await tx.$queryRaw`SELECT id FROM "b2b_work_orders" WHERE id = ${wo.id} FOR UPDATE`;
      }
      const lockedWo = await tx.b2bWorkOrder.findUnique({
        where: { id: wo.id },
        select: { status: true },
      });
      if (!lockedWo || ['CLOSED', 'CANCELLED'].includes(lockedWo.status)) {
        throw new ConflictException({
          message: 'This request is closed; its parts can no longer change.',
          errorCode: 'JOB_STATE',
        });
      }
      const part = await tx.b2bJobPart.findFirst({
        where: { id: String(partId ?? '').slice(0, 64), workOrderId: wo.id },
        select: { id: true, name: true, quantity: true, unit: true, status: true, removedAt: true },
      });
      if (!part) throw new NotFoundException('Part not found.');
      if (part.removedAt) {
        throw new ConflictException({ message: 'This part was removed from the job.', errorCode: 'PART_REMOVED' });
      }
      const res = await tx.b2bJobPart.updateMany({
        where: { id: part.id, removedAt: null, status: { not: 'REJECTED' } },
        data:
          body.decision === 'CONFIRM'
            ? { status: 'CONFIRMED', verifiedAt: new Date(), verifiedByAdminId: adminId }
            : {
                status: 'REJECTED',
                verifiedAt: new Date(),
                verifiedByAdminId: adminId,
                removedAt: new Date(),
                removedReason: `Rejected by Mubryx: ${reason}`,
              },
      });
      if (res.count !== 1) {
        throw new ConflictException({ message: 'This part was already rejected.', errorCode: 'PART_REJECTED' });
      }
      await tx.b2bWorkOrder.update({
        where: { id: wo.id },
        data: { version: { increment: 1 } },
      });
      await tx.b2bWorkOrderEvent.create({
        data: {
          workOrderId: wo.id,
          organizationId: wo.organizationId,
          type: 'INTERNAL_NOTE',
          actorType: 'ADMIN',
          actorAdminId: adminId,
          actorName: name,
          note: `${body.decision === 'CONFIRM' ? 'Part confirmed for billing' : `Part rejected (${reason})`}: ${
            part.quantity
          } ${part.unit} × ${part.name}.`,
          internal: true,
        },
      });
      return part;
    });
    void this.audit.log({
      userId: adminId,
      action: body.decision === 'CONFIRM' ? 'B2B_PART_CONFIRMED' : 'B2B_PART_REJECTED',
      resourceType: 'B2B_WORK_ORDER',
      resourceId: wo.id,
      details: { partId: line.id, organizationId: wo.organizationId, from: line.status, reason },
    });
    this.notifier.toAdmins(wo.id, 'PARTS');
    if (wo.assignedTechnicianId) void this.notifier.toTechnician(wo.id, wo.assignedTechnicianId, 'UPDATED');
    return this.detail(wo.id);
  }

  private requireReason(raw: string): string {
    const r = clean(raw);
    if (!r || r.length < 3)
      throw new BadRequestException({
        message: 'Add a reason.',
        field: 'reason',
      });
    return r;
  }
}
