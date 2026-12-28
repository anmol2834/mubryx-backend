import { randomUUID } from 'crypto';
import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { RealtimeService } from '../../../realtime/services/realtime.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { RedisService } from '../../../infrastructure/redis/redis.service';
import { B2bTechnicianService } from './b2b-technician.service';

const B2B_ALARM_REPEAT_MS = 10_000;
const B2B_MAX_RAPID_ALARM_AGE_MS = 2 * 60 * 60 * 1000;

/** Single socket event for every B2B job change a technician should see. */
export const B2B_JOB_EVENT = 'b2b:job';

export type B2bJobAction =
  /** New job the technician may accept (rings). */
  | 'AVAILABLE'
  /** No longer open to them: taken by someone else, cancelled, held. */
  | 'WITHDRAWN'
  /** Assigned to this technician (accepted or by an admin). */
  | 'ASSIGNED'
  /** Removed from this technician (reassigned, released, cancelled). */
  | 'UNASSIGNED'
  /** Anything else on their job changed (codes regenerated, admin note...). */
  | 'UPDATED';

interface JobSnapshot {
  id: string;
  requestNumber: string;
  status: string;
  version: number;
  serviceId: string;
  categorySlug: string;
  serviceTitle: string;
  branchName: string;
  branchPinCode: string;
  urgency: string;
  isWarrantyReopen: boolean;
  reopenCount: number;
  organizationId: string;
  branchId: string;
  requesterMemberId: string;
  organization: { displayName: string };
}

const SNAPSHOT_SELECT = {
  id: true,
  requestNumber: true,
  status: true,
  version: true,
  serviceId: true,
  categorySlug: true,
  serviceTitle: true,
  branchName: true,
  branchPinCode: true,
  urgency: true,
  isWarrantyReopen: true,
  reopenCount: true,
  organizationId: true,
  branchId: true,
  requesterMemberId: true,
  organization: { select: { displayName: true } },
} as const;

/**
 * Delivers B2B job changes to dedicated technicians: a socket event to both
 * technician rooms (profile id and user id) plus an FCM push, which rings on
 * the alarm channel for new jobs even when the app is closed.
 *
 * Guarantees:
 *  - Only technicians the resolver allows (active dedicated assignment to
 *    that business, job-based, approved, PIN covered) ever hear about a job.
 *  - Deliveries for one job run in order (a "withdrawn" can never overtake
 *    the "available" it cancels).
 *  - Fire-and-forget: a delivery failure never fails the business action;
 *    clients resync from the API on reconnect, so a lost packet heals.
 */
@Injectable()
export class B2bJobNotifierService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(B2bJobNotifierService.name);
  private readonly chains = new Map<string, Promise<void>>();
  private repeatTimer: ReturnType<typeof setInterval> | null = null;
  private repeatRunning = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeService,
    private readonly push: NotificationsService,
    private readonly technicians: B2bTechnicianService,
    @Optional() private readonly redis?: RedisService,
  ) {}

  onApplicationBootstrap(): void {
    if (
      process.env.NODE_ENV === 'test' ||
      process.env.DISPATCH_REMINDERS === 'off'
    ) {
      return;
    }
    this.repeatTimer = setInterval(() => {
      void this.repeatPendingJobAlarms();
    }, B2B_ALARM_REPEAT_MS);
    this.repeatTimer.unref?.();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.repeatTimer) clearInterval(this.repeatTimer);
    this.repeatTimer = null;
    await this.drain().catch(() => undefined);
  }

  /**
   * 10-second loud alarm repeater for unaccepted B2B work orders.
   * Stops immediately the moment someone accepts, cancels, holds, or assigns the job.
   */
  async repeatPendingJobAlarms(now = Date.now()): Promise<{ alerted: number }> {
    if (this.repeatRunning) return { alerted: 0 };
    this.repeatRunning = true;
    const lockKey = 'b2b:job:alarm-repeat:lock';
    const lockToken = randomUUID();
    let acquired = false;
    let alerted = 0;

    try {
      if (this.redis) {
        acquired = await this.redis.tryAcquireLock(lockKey, lockToken, 25);
        if (!acquired) return { alerted: 0 };
      }

      const openJobs = await this.prisma.b2bWorkOrder.findMany({
        where: {
          status: 'PENDING_ASSIGNMENT',
          assignedTechnicianId: null,
          createdAt: { gte: new Date(now - B2B_MAX_RAPID_ALARM_AGE_MS) },
          organization: { status: 'ACTIVE' },
          branch: { isActive: true, status: 'APPROVED' },
        },
        select: SNAPSHOT_SELECT,
        orderBy: [{ urgency: 'desc' }, { createdAt: 'asc' }],
        take: 50,
      });
      if (!openJobs.length) return { alerted: 0 };

      const repeatBucket = String(Math.floor(now / B2B_ALARM_REPEAT_MS));

      for (const job of openJobs) {
        const res = await this.technicians.resolveRecipient({
          organizationId: job.organizationId,
          branchId: job.branchId,
          categorySlug: job.categorySlug,
          serviceId: job.serviceId,
        });
        if (!res.eligible || !res.recipients.length) continue;

        const data = {
          ...this.payload(job, 'AVAILABLE'),
          isRepeatAlarm: true,
        };
        const pushMeta = {
          ...this.pushData(data, 'B2B_JOB_AVAILABLE'),
          isRepeatAlarm: 'true',
          repeatBucket,
        };
        const urgent = job.urgency === 'URGENT' ? 'URGENT · ' : '';

        await Promise.allSettled(
          res.recipients.map(async (r) => {
            this.emit(r, data);
            await this.push.sendB2bJobPush(r.technicianUserId, 'alert', {
              title: `🚨 ${urgent}New business job`,
              body: `${job.serviceTitle} · ${job.organization.displayName}, ${job.branchName} (${job.branchPinCode})`,
              data: pushMeta,
            });
            alerted += 1;
          }),
        );
      }
    } catch (err) {
      this.logger.warn(
        `B2B 10s alarm repeat failed: ${(err as Error)?.message}`,
      );
    } finally {
      if (this.redis && acquired) {
        await (typeof (this.redis as any).releaseLock === 'function'
          ? (this.redis as any).releaseLock(lockKey, lockToken)
          : this.redis.del(lockKey)
        ).catch(() => undefined);
      }
      this.repeatRunning = false;
    }
    return { alerted };
  }

  /** Queue work for one job behind any earlier delivery for the same job. */
  private enqueue(
    workOrderId: string,
    task: () => Promise<void>,
  ): Promise<void> {
    const prev = this.chains.get(workOrderId) ?? Promise.resolve();
    const next = prev
      .then(task)
      .catch((err: unknown) =>
        this.logger.warn(
          `B2B job delivery failed for ${workOrderId}: ${(err as Error)?.message}`,
        ),
      );
    this.chains.set(workOrderId, next);
    void next.finally(() => {
      if (this.chains.get(workOrderId) === next)
        this.chains.delete(workOrderId);
    });
    return next;
  }

  private payload(job: JobSnapshot, action: B2bJobAction) {
    return {
      action,
      workOrderId: job.id,
      requestNumber: job.requestNumber,
      status: job.status,
      version: job.version,
      serviceTitle: job.serviceTitle,
      organizationName: job.organization.displayName,
      branchName: job.branchName,
      branchPinCode: job.branchPinCode,
      urgency: job.urgency,
      isWarrantyReopen: job.isWarrantyReopen,
      reopenCount: job.reopenCount,
      at: new Date().toISOString(),
    };
  }

  private emit(
    tech: { technicianId: string; technicianUserId: string },
    data: object,
  ) {
    this.realtime.emitToRooms(
      [
        `technician:${tech.technicianId}`,
        `technician:${tech.technicianUserId}`,
      ],
      B2B_JOB_EVENT,
      data,
    );
  }

  private pushData(
    data: ReturnType<B2bJobNotifierService['payload']>,
    type: string,
  ): Record<string, string> {
    return {
      type,
      action: data.action,
      workOrderId: data.workOrderId,
      requestNumber: data.requestNumber,
      status: data.status,
      version: String(data.version),
      urgency: data.urgency,
      branchPinCode: data.branchPinCode,
      serviceTitle: data.serviceTitle,
      organizationName: data.organizationName,
      branchName: data.branchName,
      isWarrantyReopen: data.isWarrantyReopen ? 'true' : 'false',
      reopenCount: String(data.reopenCount ?? 0),
      at: data.at,
    };
  }

  private load(workOrderId: string) {
    return this.prisma.b2bWorkOrder.findUnique({
      where: { id: workOrderId },
      select: SNAPSHOT_SELECT,
    });
  }

  /**
   * A job is open (new, resumed or released): ring every eligible dedicated
   * technician, optionally skipping one (the technician who released it) or
   * limited to `only` (technicians just added to the business).
   */
  announce(
    workOrderId: string,
    opts: { exclude?: string; only?: string[] } = {},
  ): Promise<void> {
    return this.enqueue(workOrderId, async () => {
      const job = await this.load(workOrderId);
      if (!job || job.status !== 'PENDING_ASSIGNMENT') return;
      const res = await this.technicians.resolveRecipient({
        organizationId: job.organizationId,
        branchId: job.branchId,
        categorySlug: job.categorySlug,
        serviceId: job.serviceId,
      });
      if (!res.eligible) {
        this.logger.log(
          `No technician alerted for ${job.requestNumber}: ${res.reason}`,
        );
        return;
      }
      const data = this.payload(job, 'AVAILABLE');
      const urgent = job.urgency === 'URGENT' ? 'URGENT · ' : '';
      const filtered = res.recipients.filter(
        (r) =>
          r.technicianId !== opts.exclude &&
          (!opts.only || opts.only.includes(r.technicianId)),
      );
      if (!filtered.length) return;
      // Single batched re-check eliminates N+1 resolveRecipient() queries and fails CLOSED on DB error.
      let validById = new Set<string>();
      try {
        const freshAssignments = await this.prisma.b2bTechnicianAssignment.findMany({
          where: {
            organizationId: job.organizationId,
            organization: { status: 'ACTIVE' },
            status: 'ACTIVE',
            technicianId: { in: filtered.map((r) => r.technicianId) },
            coveredPinCodes: { has: job.branchPinCode },
            technician: {
              onboardingStatus: 'APPROVED',
              workforceMode: 'JOB_BASED',
              user: { isActive: true },
            },
          },
          select: { technicianId: true, version: true },
        });
        const expectedVersion = new Map(
          filtered.map((r) => [r.technicianId, r.assignmentVersion]),
        );
        validById = new Set(
          freshAssignments
            .filter((a) => expectedVersion.get(a.technicianId) === a.version)
            .map((a) => a.technicianId),
        );
      } catch (err) {
        this.logger.warn(
          `B2B announce eligibility re-check failed closed for ${job.requestNumber}: ${(err as Error)?.message}`,
        );
        return;
      }
      await Promise.all(
        filtered
          .filter((r) => validById.has(r.technicianId))
          .map(async (r) => {
            this.emit(r, data);
            await this.push.sendB2bJobPush(r.technicianUserId, 'alert', {
              title: `🚨 ${urgent}New business job`,
              body: `${job.serviceTitle} · ${job.organization.displayName}, ${job.branchName} (${job.branchPinCode})`,
              data: this.pushData(data, 'B2B_JOB_AVAILABLE'),
            });
          }),
      );
    });
  }

  /**
   * The job stopped being open (taken, cancelled, put on hold): silence the
   * alarm for everyone who may still be ringing, except `keep` (the new owner).
   */
  withdraw(workOrderId: string, opts: { keep?: string } = {}): Promise<void> {
    return this.enqueue(workOrderId, async () => {
      const job = await this.load(workOrderId);
      if (!job) return;
      // Only notify currently ACTIVE approved job-based technicians of this org
      // covering this branch PIN code (prevents leaking Org/branch metadata across unrelated cities).
      const assignments = await this.prisma.b2bTechnicianAssignment.findMany({
        where: {
          organizationId: job.organizationId,
          status: 'ACTIVE',
          ...(job.branchPinCode
            ? { coveredPinCodes: { has: job.branchPinCode } }
            : {}),
          technician: {
            onboardingStatus: 'APPROVED',
            workforceMode: 'JOB_BASED',
            user: { isActive: true },
          },
        },
        select: {
          technicianId: true,
          technician: { select: { userId: true } },
        },
      });
      const targetMap = new Map<string, { technicianId: string; technicianUserId: string }>();
      for (const a of assignments) {
        if (a.technician?.userId && !targetMap.has(a.technicianId)) {
          targetMap.set(a.technicianId, {
            technicianId: a.technicianId,
            technicianUserId: a.technician.userId,
          });
        }
      }
      const targets = Array.from(targetMap.values()).filter(
        (r) => r.technicianId !== opts.keep,
      );
      if (!targets.length) return;
      const data = this.payload(job, 'WITHDRAWN');
      await Promise.all(
        targets.map(async (r) => {
          this.emit(r, data);
          await this.push.sendB2bJobPush(r.technicianUserId, 'withdraw', {
            title: 'Job no longer available',
            body: `${job.serviceTitle} · ${job.organization.displayName}`,
            data: this.pushData(data, 'B2B_JOB_WITHDRAWN'),
          });
        }),
      );
    });
  }

  /** A change on one technician's own job. `push` adds a notification. */
  toTechnician(
    workOrderId: string,
    technicianId: string,
    action: B2bJobAction,
    push?: { title: string; body: string; ring?: boolean },
  ): Promise<void> {
    return this.enqueue(workOrderId, async () => {
      const [job, tech] = await Promise.all([
        this.load(workOrderId),
        this.prisma.technicianProfile.findUnique({
          where: { id: technicianId },
          select: { id: true, userId: true },
        }),
      ]);
      if (!job || !tech) return;
      const data = this.payload(job, action);
      const target = { technicianId: tech.id, technicianUserId: tech.userId };
      this.emit(target, data);
      if (push) {
        await this.push.sendB2bJobPush(
          tech.userId,
          push.ring ? 'alert' : 'update',
          {
            title: push.title,
            body: push.body,
            data: this.pushData(
              data,
              push.ring ? 'B2B_JOB_ASSIGNED' : 'B2B_JOB_UPDATE',
            ),
          },
        );
      }
    });
  }

  /** Lets operations screens refresh (admins) and forwards safe updates to the business portal. */
  toAdmins(workOrderId: string, action: string): void {
    this.realtime.emitToRooms(
      ['role:ADMIN', 'role:SUPER_ADMIN'],
      'b2b:work-order',
      {
        workOrderId,
        action,
        at: new Date().toISOString(),
      },
    );
    const PORTAL_HIDDEN_WORK_ORDER_ACTIONS = new Set([
      'REMARK_MISSED',
      'REMARK_EDITED',
      'INTERNAL_NOTE',
      'NOTE',
      'PARTS',
      'START_CODE_REGENERATED',
      'HAPPY_CODE_REGENERATED',
      'URGENCY_CHANGED',
      'INVOICE_ISSUED',
      'INVOICE_ACCEPTED',
      'INVOICE_DISPUTED',
      'INVOICE_REISSUED',
      'INVOICE_SETTLED',
      'INVOICE_CANCELLED',
    ]);
    if (!PORTAL_HIDDEN_WORK_ORDER_ACTIONS.has(action)) {
      void this.enqueue(workOrderId, () => this.toPortalWorkOrder(workOrderId, action));
    }
  }

  /** Broadcasts a tenant- and branch-scoped work-order update to mubryx-business-web. */
  async toPortalWorkOrder(workOrderId: string, action: string): Promise<void> {
    if (!this.realtime.emitB2bWorkOrderToPortal) return;
    try {
      const job = await this.load(workOrderId);
      if (!job) return;
      this.realtime.emitB2bWorkOrderToPortal({
        organizationId: job.organizationId,
        branchId: job.branchId,
        requesterMemberId: job.requesterMemberId,
        data: {
          action,
          workOrderId: job.id,
          requestNumber: job.requestNumber,
          organizationId: job.organizationId,
          branchId: job.branchId,
          branchName: job.branchName,
          serviceTitle: job.serviceTitle,
          status: job.status,
          version: job.version,
          isWarrantyReopen: job.isWarrantyReopen,
          reopenCount: job.reopenCount,
          at: new Date().toISOString(),
        },
      });
    } catch (err) {
      this.logger.warn(
        `B2B portal work-order emit failed for ${workOrderId}: ${(err as Error)?.message}`,
      );
    }
  }

  /** Broadcasts an issued/settled invoice event to authorized billing rooms in mubryx-business-web. */
  toPortalInvoice(
    invoice: {
      id: string;
      invoiceNumber: string;
      workOrderId: string;
      requestNumber: string;
      organizationId: string;
      branchId: string;
      branchName: string;
      serviceTitle: string;
      status: string;
      totalPaise: number;
      issuedAt: Date | string;
      dueDate: Date | string;
      settledAt?: Date | string | null;
      revisionNumber?: number | null;
      rejectionReason?: string | null;
    },
    action:
      | 'INVOICE_ISSUED'
      | 'INVOICE_ACCEPTED'
      | 'INVOICE_DISPUTED'
      | 'INVOICE_REISSUED'
      | 'INVOICE_SETTLED'
      | 'INVOICE_CANCELLED',
  ): void {
    if (!this.realtime.emitB2bInvoiceToPortal) return;
    const toIso = (d: Date | string | null | undefined) =>
      d instanceof Date ? d.toISOString() : (d ?? null);
    this.realtime.emitB2bInvoiceToPortal({
      organizationId: invoice.organizationId,
      branchId: invoice.branchId,
      data: {
        action,
        invoiceId: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        workOrderId: invoice.workOrderId,
        requestNumber: invoice.requestNumber,
        organizationId: invoice.organizationId,
        branchId: invoice.branchId,
        branchName: invoice.branchName,
        serviceTitle: invoice.serviceTitle,
        status: invoice.status,
        totalPaise: invoice.totalPaise,
        revisionNumber: invoice.revisionNumber ?? 1,
        rejectionReason: invoice.rejectionReason ?? null,
        issuedAt: toIso(invoice.issuedAt),
        dueDate: toIso(invoice.dueDate),
        settledAt: toIso(invoice.settledAt),
        at: new Date().toISOString(),
      },
    });
  }

  /** Wait for queued deliveries (tests and graceful shutdown). */
  async drain(): Promise<void> {
    await Promise.all([...this.chains.values()]);
  }
}
