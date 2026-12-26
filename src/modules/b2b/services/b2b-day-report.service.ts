import {
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { RedisService } from '../../../infrastructure/redis/redis.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { RealtimeService } from '../../../realtime/services/realtime.service';
import { B2bJobNotifierService } from './b2b-job-notifier.service';
import type { JobDayReportDto } from '../dto/b2b-job.dto';

const DAY_MS = 86_400_000;
const IST_OFFSET_MS = 330 * 60_000;
/** A job taken this late in the India day owes its first report the next day. */
const LATE_ASSIGN_HOUR_IST = 20;
/** Today's report can be corrected this many times, then it is locked. */
export const MAX_REPORT_EDITS = 3;
/** How far back the ledger looks (a job open longer is flagged anyway). */
const MAX_LOOKBACK_DAYS = 60;
/** Next visit must be within this many days. */
const MAX_NEXT_VISIT_DAYS = 30;
/** A visited-site report further than this from the start point is flagged. */
export const FAR_FROM_SITE_METERS = 1000;
const SWEEP_EVERY_MS = 5 * 60_000;
const ACTIVE = ['ASSIGNED', 'IN_PROGRESS'] as const;

/** Reminder pushes (India time, minutes after midnight); the last one rings. */
const REMINDER_SLOTS = [
  { at: 18 * 60, ring: false },
  { at: 21 * 60, ring: false },
  { at: 22 * 60 + 30, ring: true },
];

export type DayReportFields = Pick<
  JobDayReportDto,
  | 'visitedSite'
  | 'workDone'
  | 'pendingReason'
  | 'pendingNote'
  | 'nextVisitOn'
  | 'lat'
  | 'lng'
>;

/** India working day as a UTC-midnight DATE. */
export function istDay(at = new Date()): Date {
  const t = new Date(at.getTime() + IST_OFFSET_MS);
  return new Date(
    Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()),
  );
}
export const dayKeyOf = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * DAY_MS);

/** The moment the current India day ends (next 00:00 IST), as an instant. */
export function istDayEnd(at = new Date()): Date {
  return new Date(istDay(at).getTime() + DAY_MS - IST_OFFSET_MS);
}

/** First India day a holder owes a report for: the assignment day, unless taken after 8 pm. */
export function firstOwedDay(assignedAt: Date): Date {
  const local = new Date(assignedAt.getTime() + IST_OFFSET_MS);
  const day = istDay(assignedAt);
  return local.getUTCHours() >= LATE_ASSIGN_HOUR_IST ? addDays(day, 1) : day;
}

export function distanceMeters(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
): number {
  const R = 6_371_000;
  const rad = (x: number) => (x * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.min(1, Math.sqrt(h))));
}

/** Same rules as the work-order text cleaner (kept local: no import cycle). */
function cleanText(v?: string | null): string | null {
  if (typeof v !== 'string') return null;
  const t = v
    .split(/\r?\n/)
    .map((l) => l.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return t.length ? t : null;
}

const normalise = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

function err(
  status: HttpStatus,
  message: string,
  errorCode: string,
  field?: string,
  details?: unknown,
): HttpException {
  return new HttpException(
    {
      message,
      errorCode,
      ...(field ? { field } : {}),
      ...(details ? { details } : {}),
    },
    status,
  );
}

interface Holder {
  id: string;
  fullName: string;
}

/**
 * Day reports: while a job is in a technician's hands and not finished, every
 * India day ends with a report (what was done, why it is still open, when
 * they come back).
 *
 * - The ledger is written by the server, not trusted to the app: a past day
 *   without a report becomes a MISSED row owned by whoever held the job at
 *   the end of that day. It is "settled" before every hand-over (release,
 *   reassign, removal, cancellation, completion), on every technician action
 *   and every 5 minutes, so handing a job back never erases a debt.
 * - A technician with any MISSED day is locked out of business work (accept,
 *   start, record, finish, release) until they file it. Filing it later marks
 *   it LATE for good; it never turns back into an on-time report.
 * - Reports are checked for substance (real words, not a copy of an earlier
 *   day) and carry the device position, compared with the start point.
 * - Reminder pushes go out at 6 pm, 9 pm and 10:30 pm IST (the last one
 *   rings) to everyone who still owes today's report.
 */
@Injectable()
export class B2bDayReportService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(B2bDayReportService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  /** Reminder keys already sent, when Redis is down. */
  private readonly sentLocal = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly push: NotificationsService,
    private readonly realtime: RealtimeService,
    private readonly notifier: B2bJobNotifierService,
  ) {}

  onApplicationBootstrap(): void {
    if (
      process.env.NODE_ENV === 'test' ||
      process.env.B2B_DAY_REPORT_SWEEP === 'off'
    ) {
      return;
    }
    this.timer = setInterval(() => void this.sweep(), SWEEP_EVERY_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // ── Ledger ───────────────────────────────────────────────────────────────

  /**
   * Writes MISSED rows for every past India day an active job's current
   * holder owed a report and did not file one. Idempotent; returns the
   * technicians who gained a missed day (so their apps can lock at once).
   */
  async settle(
    where: Prisma.B2bWorkOrderWhereInput = {},
    now = new Date(),
    tx?: Prisma.TransactionClient,
  ): Promise<Set<string>> {
    const today = istDay(now);
    const floor = addDays(today, -MAX_LOOKBACK_DAYS);
    const db = tx ?? this.prisma;
    const affected = new Set<string>();
    const missedJobs = new Set<string>();
    const BATCH = 500;
    let cursorId: string | undefined;

    while (true) {
      const jobs = await db.b2bWorkOrder.findMany({
        where: {
          ...where,
          status: { in: [...ACTIVE] },
          assignedTechnicianId: { not: null },
          assignedAt: { not: null },
        },
        select: {
          id: true,
          organizationId: true,
          assignedTechnicianId: true,
          assignedTechnicianName: true,
          assignedAt: true,
          remarks: {
            where: { workDate: { gte: floor } },
            select: { workDate: true },
          },
        },
        orderBy: { id: 'asc' },
        ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
        take: BATCH,
      });

      if (!jobs.length) break;
      cursorId = jobs[jobs.length - 1].id;

      for (const j of jobs) {
        let from = firstOwedDay(j.assignedAt!);
        if (from < floor) from = floor;
        const have = new Set(j.remarks.map((r) => dayKeyOf(r.workDate)));
        for (let d = from; d < today; d = addDays(d, 1)) {
          if (have.has(dayKeyOf(d))) continue;
          const writeMissed = async (client: Prisma.TransactionClient | typeof this.prisma) => {
            const ins = await client.b2bJobRemark.createMany({
              data: [
                {
                  workOrderId: j.id,
                  organizationId: j.organizationId,
                  technicianId: j.assignedTechnicianId!,
                  technicianName: j.assignedTechnicianName ?? 'Technician',
                  workDate: d,
                  status: 'MISSED',
                  progress: null,
                  note: '',
                },
              ],
              skipDuplicates: true,
            });
            if (ins.count === 0) return false;
            await client.b2bWorkOrderEvent.create({
              data: {
                workOrderId: j.id,
                organizationId: j.organizationId,
                type: 'REMARK_MISSED',
                actorType: 'SYSTEM',
                actorName: 'Mubryx',
                note: `No day report for ${dayKeyOf(d)}.`,
                internal: true,
              },
            });
            return true;
          };
          const created = tx
            ? await writeMissed(tx)
            : await this.prisma.$transaction((inner) => writeMissed(inner));
          if (created) {
            affected.add(j.assignedTechnicianId!);
            missedJobs.add(j.id);
          }
        }
      }

      if (jobs.length < BATCH || where.id) break;
    }
    // Outside an enclosing SQL transaction, operations screens show the missed day at once.
    if (!tx) {
      for (const id of missedJobs) this.notifier.toAdmins(id, 'REMARK_MISSED');
    }
    return affected;
  }

  /** Settle one job before it changes hands (its holder keeps any debt). */
  async settleJob(
    workOrderId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<Set<string>> {
    try {
      const affected = await this.settle({ id: workOrderId }, new Date(), tx);
      if (!tx) {
        for (const t of affected)
          void this.notifier.toTechnician(workOrderId, t, 'UPDATED');
      }
      return affected;
    } catch (e) {
      this.logger.warn(
        `Day report settle failed for ${workOrderId}: ${(e as Error).message}`,
      );
      // Never swallow SQL errors inside an enclosing transaction (causes 25P02 downstream).
      if (tx) throw e;
      return new Set();
    }
  }

  /** Unfiled past days for this technician (only orgs where technician is still assigned). */
  async overdue(technicianId: string) {
    await this.settle({ assignedTechnicianId: technicianId });
    const rows = await this.prisma.b2bJobRemark.findMany({
      where: {
        technicianId,
        status: 'MISSED',
        workOrder: {
          organization: {
            technicianAssignments: {
              some: { technicianId },
            },
          },
        },
      },
      orderBy: { workDate: 'asc' },
      take: 50,
      select: {
        id: true,
        workDate: true,
        workOrder: {
          select: {
            id: true,
            requestNumber: true,
            serviceTitle: true,
            branchName: true,
            organization: { select: { displayName: true } },
          },
        },
      },
    });
    return rows.map((r) => ({
      reportId: r.id,
      workDate: dayKeyOf(r.workDate),
      workOrderId: r.workOrder.id,
      requestNumber: r.workOrder.requestNumber,
      serviceTitle: r.workOrder.serviceTitle,
      branchName: r.workOrder.branchName,
      organizationName: r.workOrder.organization.displayName,
    }));
  }

  /** Refuses business work while a past day report is unfiled. */
  async assertNotLocked(technicianId: string): Promise<void> {
    // Settle first, then count — running sequentially prevents a midnight race
    // where a concurrent sweep creates a MISSED row after count() already read 0.
    const settled = await this.settle({ assignedTechnicianId: technicianId });
    const missed = await this.prisma.b2bJobRemark.count({
      where: { technicianId, status: 'MISSED' },
    });
    if (!settled.size && !missed) return;
    const missing = await this.overdue(technicianId);
    if (!missing.length) return;
    throw err(
      HttpStatus.LOCKED,
      missing.length === 1
        ? `File your missed day report for ${missing[0].requestNumber} (${missing[0].workDate}) to continue.`
        : `File your ${missing.length} missed day reports to continue.`,
      'DAY_REPORT_OVERDUE',
      undefined,
      missing.map((m) => ({
        field: m.reportId,
        message: `${m.requestNumber} · ${m.workDate}`,
      })),
    );
  }

  /** Today's position for each of the technician's active jobs. */
  async today(technicianId: string, now = new Date()) {
    const today = istDay(now);
    const jobs = await this.prisma.b2bWorkOrder.findMany({
      where: {
        assignedTechnicianId: technicianId,
        status: { in: [...ACTIVE] },
        assignedAt: { not: null },
      },
      select: {
        id: true,
        requestNumber: true,
        serviceTitle: true,
        branchName: true,
        assignedAt: true,
        organization: { select: { displayName: true } },
        remarks: {
          where: { workDate: today },
          select: { status: true },
        },
      },
      take: 200,
    });
    return jobs
      .filter((j) => firstOwedDay(j.assignedAt!) <= today)
      .map((j) => ({
        workOrderId: j.id,
        requestNumber: j.requestNumber,
        serviceTitle: j.serviceTitle,
        branchName: j.branchName,
        organizationName: j.organization.displayName,
        submitted: j.remarks.length > 0,
      }));
  }

  /** Whether today's report is owed / done for one job, for the job screen. */
  stateFor(
    w: {
      status: string;
      assignedAt: Date | null;
      remarks: { workDate: Date; status: string; editCount: number }[];
    },
    now = new Date(),
  ) {
    const today = istDay(now);
    const active = (ACTIVE as readonly string[]).includes(w.status);
    const row = w.remarks.find((r) => dayKeyOf(r.workDate) === dayKeyOf(today));
    const owed = Boolean(
      active && w.assignedAt && firstOwedDay(w.assignedAt) <= today,
    );
    return {
      today: dayKeyOf(today),
      dayEndsAt: istDayEnd(now).toISOString(),
      /** NOT_REQUIRED (finished, not yet owed), DUE or SUBMITTED. */
      todayStatus: row ? 'SUBMITTED' : owed ? 'DUE' : 'NOT_REQUIRED',
      editsLeft: row ? Math.max(0, MAX_REPORT_EDITS - row.editCount) : null,
      canSubmit: active,
    };
  }

  // ── Writing reports ──────────────────────────────────────────────────────

  private async validate(
    body: DayReportFields,
    ctx: { workOrderId: string; workDate: Date; excludeId?: string },
    late: boolean,
  ) {
    const workDone = cleanText(body.workDone) ?? '';
    const words = new Set(
      normalise(workDone)
        .split(' ')
        .filter((w) => w.length >= 2),
    );
    if (workDone.length < 15 || words.size < 3) {
      throw new HttpException(
        {
          message:
            'Describe what you did in a few words, e.g. “Checked wiring, replaced the fuse”.',
          field: 'workDone',
        },
        HttpStatus.BAD_REQUEST,
      );
    }
    const done = body.pendingReason === 'WORK_DONE';
    // Optional: "What did you do?" plus the reason already say what is left.
    // Older app versions still send it, and it is kept when present.
    const pendingNote = done ? null : cleanText(body.pendingNote);
    let nextVisitOn: Date | null = null;
    if (body.nextVisitOn) {
      const d = new Date(`${body.nextVisitOn}T00:00:00.000Z`);
      const isStrictCalendarDate =
        !Number.isNaN(d.getTime()) &&
        d.toISOString().slice(0, 10) === body.nextVisitOn;
      const min = late ? ctx.workDate : istDay();
      if (
        !isStrictCalendarDate ||
        d < min ||
        d > addDays(istDay(), MAX_NEXT_VISIT_DAYS)
      ) {
        throw new HttpException(
          {
            message: `Pick a next visit date within ${MAX_NEXT_VISIT_DAYS} days.`,
            field: 'nextVisitOn',
          },
          HttpStatus.BAD_REQUEST,
        );
      }
      nextVisitOn = d;
    } else if (!done && !late) {
      throw new HttpException(
        { message: 'Pick when you will come back.', field: 'nextVisitOn' },
        HttpStatus.BAD_REQUEST,
      );
    }
    // A report must say something new: not a copy of an earlier day.
    const earlier = await this.prisma.b2bJobRemark.findMany({
      where: {
        workOrderId: ctx.workOrderId,
        status: { not: 'MISSED' },
        ...(ctx.excludeId ? { id: { not: ctx.excludeId } } : {}),
      },
      orderBy: { workDate: 'desc' },
      take: 5,
      select: { note: true },
    });
    const mine = normalise(workDone);
    if (earlier.some((e) => normalise(e.note) === mine)) {
      throw err(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'This is the same as an earlier day’s report. Write what happened on this day.',
        'DUPLICATE_REPORT',
        'workDone',
      );
    }
    return { workDone, pendingNote: pendingNote ?? null, nextVisitOn };
  }

  /**
   * Today's report for a job the technician holds (ASSIGNED or IN_PROGRESS).
   * Re-submitting the same day corrects it, up to MAX_REPORT_EDITS times.
   */
  async submitToday(
    tech: Holder,
    job: {
      id: string;
      organizationId: string;
      startLat: number | null;
      startLng: number | null;
    },
    body: DayReportFields,
  ) {
    const workDate = istDay();
    const existing = await this.prisma.b2bJobRemark.findUnique({
      where: { workOrderId_workDate: { workOrderId: job.id, workDate } },
      select: { id: true, status: true, editCount: true },
    });
    if (existing && existing.editCount >= MAX_REPORT_EDITS) {
      throw err(
        HttpStatus.CONFLICT,
        'Today’s report has been corrected too many times and is now locked.',
        'REPORT_LOCKED',
      );
    }
    const v = await this.validate(
      body,
      { workOrderId: job.id, workDate, excludeId: existing?.id },
      false,
    );
    const distance =
      body.visitedSite &&
      body.lat != null &&
      body.lng != null &&
      job.startLat != null &&
      job.startLng != null
        ? distanceMeters(
            { lat: body.lat, lng: body.lng },
            { lat: job.startLat, lng: job.startLng },
          )
        : null;
    const data = {
      technicianId: tech.id,
      technicianName: tech.fullName,
      status: 'SUBMITTED' as const,
      progress: body.pendingReason,
      note: v.workDone,
      pendingNote: v.pendingNote,
      visitedSite: body.visitedSite,
      nextVisitOn: v.nextVisitOn,
      lat: body.lat ?? null,
      lng: body.lng ?? null,
      distanceMeters: distance,
      submittedAt: new Date(),
    };
    await this.prisma.$transaction(async (tx) => {
      if (existing) {
        const r = await tx.b2bJobRemark.updateMany({
          where: { id: existing.id, editCount: existing.editCount },
          data: { ...data, editCount: { increment: 1 } },
        });
        if (r.count !== 1) {
          throw err(
            HttpStatus.CONFLICT,
            'Your report changed a moment ago. Refresh and try again.',
            'VERSION_CONFLICT',
          );
        }
      } else {
        try {
          await tx.b2bJobRemark.create({
            data: {
              ...data,
              workOrderId: job.id,
              organizationId: job.organizationId,
              workDate,
            },
          });
        } catch (e: unknown) {
          if (
            e instanceof Prisma.PrismaClientKnownRequestError &&
            e.code === 'P2002'
          ) {
            throw err(
              HttpStatus.CONFLICT,
              'Your report changed a moment ago. Refresh and try again.',
              'VERSION_CONFLICT',
            );
          }
          throw e;
        }
      }
      const bump = await tx.b2bWorkOrder.updateMany({
        where: {
          id: job.id,
          assignedTechnicianId: tech.id,
          status: { in: [...ACTIVE] },
        },
        data: { version: { increment: 1 } },
      });
      if (bump.count !== 1) {
        throw err(
          HttpStatus.CONFLICT,
          'This job changed a moment ago. Refresh and try again.',
          'VERSION_CONFLICT',
        );
      }
      await tx.b2bWorkOrderEvent.create({
        data: {
          workOrderId: job.id,
          organizationId: job.organizationId,
          type: existing ? 'REMARK_EDITED' : 'REMARK',
          actorType: 'TECHNICIAN',
          actorTechnicianId: tech.id,
          actorName: tech.fullName,
          note: this.eventNote(body.pendingReason, v.workDone, v.pendingNote),
          internal: Boolean(existing),
        },
      });
    });
  }

  /** A missed past day, filed afterwards: kept as LATE, never editable again. */
  async fileLate(tech: Holder, reportId: string, body: DayReportFields) {
    const row = await this.prisma.b2bJobRemark.findFirst({
      where: {
        id: String(reportId ?? '').slice(0, 64),
        technicianId: tech.id,
      },
      select: {
        id: true,
        status: true,
        workDate: true,
        workOrderId: true,
        organizationId: true,
      },
    });
    if (!row) throw new NotFoundException('Day report not found.');
    if (row.status !== 'MISSED') {
      throw err(
        HttpStatus.CONFLICT,
        'This day report is already filed.',
        'REPORT_LOCKED',
      );
    }
    const v = await this.validate(
      body,
      {
        workOrderId: row.workOrderId,
        workDate: row.workDate,
        excludeId: row.id,
      },
      true,
    );
    await this.prisma.$transaction(async (tx) => {
      const r = await tx.b2bJobRemark.updateMany({
        where: { id: row.id, status: 'MISSED', technicianId: tech.id },
        data: {
          status: 'LATE',
          technicianName: tech.fullName,
          progress: body.pendingReason,
          note: v.workDone,
          pendingNote: v.pendingNote,
          visitedSite: body.visitedSite,
          nextVisitOn: v.nextVisitOn,
          lat: body.lat ?? null,
          lng: body.lng ?? null,
          submittedAt: new Date(),
        },
      });
      if (r.count !== 1) {
        throw err(
          HttpStatus.CONFLICT,
          'This day report is already filed.',
          'REPORT_LOCKED',
        );
      }
      await tx.b2bWorkOrderEvent.create({
        data: {
          workOrderId: row.workOrderId,
          organizationId: row.organizationId,
          type: 'REMARK_LATE',
          actorType: 'TECHNICIAN',
          actorTechnicianId: tech.id,
          actorName: tech.fullName,
          note: `Late report for ${dayKeyOf(row.workDate)}. ${this.eventNote(body.pendingReason, v.workDone, v.pendingNote)}`,
        },
      });
    });
    void this.notifier.toTechnician(row.workOrderId, tech.id, 'UPDATED');
    this.notifier.toAdmins(row.workOrderId, 'REMARK_LATE');
    return { workOrderId: row.workOrderId, workDate: dayKeyOf(row.workDate) };
  }

  private eventNote(reason: string, workDone: string, pending: string | null) {
    const r = reason.replace(/_/g, ' ').toLowerCase();
    return `${workDone}${pending ? ` — pending (${r}): ${pending}` : ` — ${r}`}`;
  }

  // ── Sweep & reminders ────────────────────────────────────────────────────

  /** Settle every active job, then send any reminder slot that is due. */
  async sweep(
    now = new Date(),
  ): Promise<{ settled: number; reminded: number }> {
    if (this.running) return { settled: 0, reminded: 0 };
    this.running = true;
    try {
      const gotLock = await this.redis.tryAcquireLock(
        'b2b:dayreport:sweep-lock',
        String(process.pid),
        Math.floor(SWEEP_EVERY_MS / 1000) - 10,
      );
      if (!gotLock) return { settled: 0, reminded: 0 };
      const affected = await this.settle({}, now);
      for (const t of affected) this.nudge(t);
      const reminded = await this.remind(now);
      return { settled: affected.size, reminded };
    } catch (e) {
      this.logger.warn(`Day report sweep failed: ${(e as Error).message}`);
      return { settled: 0, reminded: 0 };
    } finally {
      this.running = false;
    }
  }

  /** Tells a technician's app to refetch (a missed day just locked them). */
  private nudge(technicianId: string) {
    void this.prisma.technicianProfile
      .findUnique({ where: { id: technicianId }, select: { userId: true } })
      .then((t) => {
        if (!t) return;
        this.realtime.emitToRooms(
          [`technician:${technicianId}`, `technician:${t.userId}`],
          'b2b:job',
          { action: 'DAY_REPORT', at: new Date().toISOString() },
        );
      })
      .catch(() => undefined);
  }

  async remind(now = new Date()): Promise<number> {
    const minutes = Math.floor(
      ((now.getTime() + IST_OFFSET_MS) % DAY_MS) / 60_000,
    );
    const slot = [...REMINDER_SLOTS].reverse().find((s) => s.at <= minutes);
    if (!slot) return 0;
    const today = istDay(now);
    const jobs = await this.prisma.b2bWorkOrder.findMany({
      where: {
        status: { in: [...ACTIVE] },
        assignedTechnicianId: { not: null },
        assignedAt: { not: null },
        remarks: { none: { workDate: today } },
      },
      select: {
        id: true,
        requestNumber: true,
        assignedAt: true,
        assignedTechnicianId: true,
        assignedTechnician: { select: { userId: true } },
      },
      take: 2000,
    });
    const byTech = new Map<string, { userId: string; jobs: typeof jobs }>();
    for (const j of jobs) {
      if (firstOwedDay(j.assignedAt!) > today || !j.assignedTechnician)
        continue;
      const t = byTech.get(j.assignedTechnicianId!) ?? {
        userId: j.assignedTechnician.userId,
        jobs: [],
      };
      t.jobs.push(j);
      byTech.set(j.assignedTechnicianId!, t);
    }
    let sent = 0;
    for (const [techId, t] of byTech) {
      const key = `b2b:dayreport:remind:${techId}:${dayKeyOf(today)}:${slot.at}`;
      if (this.sentLocal.has(key)) continue;
      const fresh = this.redis.isReady()
        ? await this.redis.setNx(key, '1', 26 * 3600)
        : true;
      this.sentLocal.add(key);
      if (this.sentLocal.size > 20_000) this.sentLocal.clear();
      if (!fresh) continue;
      const n = t.jobs.length;
      const first = t.jobs[0];
      this.realtime.emitToRooms(
        [`technician:${techId}`, `technician:${t.userId}`],
        'b2b:job',
        {
          action: 'DAY_REPORT_DUE',
          workOrderId: first.id,
          count: n,
          at: now.toISOString(),
        },
      );
      await this.push.sendB2bJobPush(t.userId, slot.ring ? 'alert' : 'update', {
        title: slot.ring
          ? '⏰ Day report due before midnight'
          : 'Day report due today',
        body:
          n === 1
            ? `Write today’s report for ${first.requestNumber}: what was done and why it is pending.`
            : `Write today’s report for ${n} business jobs: what was done and why they are pending.`,
        data: {
          type: 'B2B_JOB_DAY_REPORT_DUE',
          action: 'DAY_REPORT_DUE',
          workOrderId: first.id,
          requestNumber: first.requestNumber,
          count: String(n),
        },
      });
      sent += 1;
    }
    return sent;
  }
}
