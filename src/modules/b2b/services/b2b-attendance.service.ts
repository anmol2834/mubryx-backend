import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import * as crypto from 'crypto';
import {
  TechnicianAttendanceStatus,
  TechnicianLeaveStatus,
} from '../../../generated/prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditLogService } from '../../admin/services/audit-log.service';
import { RedisService } from '../../../infrastructure/redis/redis.service';
import {
  STORAGE_PROVIDER,
  StorageProvider,
} from '../../../infrastructure/storage/storage.provider';
import { resolveStoredMediaUrl } from '../../../infrastructure/storage/media-key.util';
import { RealtimeService } from '../../../realtime/services/realtime.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { dayKeyOf, istDay } from './b2b-day-report.service';
import {
  ATTENDANCE_STATUSES,
  AttendanceStatusValue,
  BulkMarkTechnicianAttendanceDto,
  CreateLeaveRequestDto,
  MarkTechnicianAttendanceDto,
  ReviewLeaveRequestDto,
} from '../dto/b2b-attendance.dto';

const DAY_MS = 86_400_000;
const IST_OFFSET_MS = 330 * 60_000;
const SWEEP_INTERVAL_MS = 60_000;
const SHIFT_OPEN_MINUTES_IST = 9 * 60; // 9:00 AM IST (earliest check-in / go-online)
const ON_TIME_DEADLINE_MINUTES_IST = 10 * 60 + 30; // 10:30 AM IST (on-time cutoff)
const HALF_DAY_START_MINUTES_IST = 12 * 60; // 12:00 PM IST (half-day starts)
const HALF_DAY_DEADLINE_MINUTES_IST = 12 * 60 + 30; // 12:30 PM IST (half-day cutoff; >12:30 = absent)
const SHIFT_END_MINUTES_IST = 20 * 60; // 8:00 PM IST (shift end, auto-offline, selfie deletion)
const MAX_LEAVE_DAYS = 30;
const ALLOWED_SELFIE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_SELFIE_BYTES = 5 * 1024 * 1024;
const PHOTO_CLEANUP_BATCH_LIMIT = 200;
const PHOTO_CLEANUP_MAX_BATCHES = 5;

export interface CheckInClassification {
  status: 'PRESENT' | 'LATE' | 'HALF_DAY' | 'ABSENT';
  lateMinutes: number;
  istMinutesOfDay: number;
  isBeforeShiftStart: boolean;
  isShiftEnded: boolean;
  label: string;
}

/**
 * Pure IST attendance classification helper.
 *  - < 09:00 IST       -> before shift opens (check-in / going online blocked)
 *  - 09:00 - 10:30 IST -> PRESENT  (on time)
 *  - 10:31 - 11:59 IST -> LATE     (lateMinutes counted after 10:30 AM IST)
 *  - 12:00 - 12:30 IST -> HALF_DAY
 *  - > 12:30 IST       -> ABSENT
 *  - >= 20:00 IST      -> shift ended (check-in / going online blocked until 9:00 AM tomorrow)
 */
export function classifyIstCheckIn(now = new Date()): CheckInClassification {
  const local = new Date(now.getTime() + IST_OFFSET_MS);
  const istMinutesOfDay = local.getUTCHours() * 60 + local.getUTCMinutes();
  const lateMinutes = Math.max(0, istMinutesOfDay - ON_TIME_DEADLINE_MINUTES_IST);
  const isBeforeShiftStart = istMinutesOfDay < SHIFT_OPEN_MINUTES_IST;
  const isShiftEnded = istMinutesOfDay >= SHIFT_END_MINUTES_IST;

  if (istMinutesOfDay <= ON_TIME_DEADLINE_MINUTES_IST) {
    return {
      status: 'PRESENT',
      lateMinutes: 0,
      istMinutesOfDay,
      isBeforeShiftStart,
      isShiftEnded,
      label: isBeforeShiftStart
        ? 'Check-in opens at 9:00 AM IST'
        : 'On Time (9:00–10:30 AM)',
    };
  }
  if (istMinutesOfDay < HALF_DAY_START_MINUTES_IST) {
    return {
      status: 'LATE',
      lateMinutes,
      istMinutesOfDay,
      isBeforeShiftStart,
      isShiftEnded,
      label: `Late (+${lateMinutes}m)`,
    };
  }
  if (istMinutesOfDay <= HALF_DAY_DEADLINE_MINUTES_IST) {
    return {
      status: 'HALF_DAY',
      lateMinutes,
      istMinutesOfDay,
      isBeforeShiftStart,
      isShiftEnded,
      label: 'Half-Day (12:00–12:30 PM)',
    };
  }
  return {
    status: 'ABSENT',
    lateMinutes,
    istMinutesOfDay,
    isBeforeShiftStart,
    isShiftEnded,
    label: 'Absent (after 12:30 PM)',
  };
}
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const MONTHS_SHORT = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

const ADVANCE_ALLOWED_STATUSES = new Set<string>(['ON_LEAVE']);

const NON_SHIFT_STATUSES = new Set<string>(['ABSENT', 'ON_LEAVE', 'WEEK_OFF']);

const ATTENDED_STATUSES = new Set<string>(['PRESENT', 'LATE', 'HALF_DAY']);

// ── Pure Date, Time & Analytics Helpers (exported for unit tests) ────────────

export function parseIstDateKey(raw?: string, now = new Date()): Date {
  if (!raw || !raw.trim()) return istDay(now);
  const s = raw.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) {
    throw new BadRequestException('Invalid date format. Expected YYYY-MM-DD.');
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    throw new BadRequestException('Invalid calendar date.');
  }
  return dt;
}

export function parseIstMonthKey(raw?: string, now = new Date()): {
  month: string;
  year: number;
  monthIndex: number; // 0-11
  startDate: Date;
  endDate: Date;
  daysInMonth: number;
} {
  let year: number;
  let monthIndex: number;
  if (!raw || !raw.trim()) {
    const today = istDay(now);
    year = today.getUTCFullYear();
    monthIndex = today.getUTCMonth();
  } else {
    const m = /^(\d{4})-(\d{2})$/.exec(raw.trim());
    if (!m) {
      throw new BadRequestException('Invalid month format. Expected YYYY-MM.');
    }
    year = Number(m[1]);
    const monthNum = Number(m[2]);
    if (monthNum < 1 || monthNum > 12 || year < 2020 || year > 2100) {
      throw new BadRequestException('Month out of supported range.');
    }
    monthIndex = monthNum - 1;
  }
  const startDate = new Date(Date.UTC(year, monthIndex, 1));
  const daysInMonth = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
  const endDate = new Date(Date.UTC(year, monthIndex, daysInMonth));
  const month = `${year}-${String(monthIndex + 1).padStart(2, '0')}`;
  return { month, year, monthIndex, startDate, endDate, daysInMonth };
}

/** Exact UTC instant bounds covering [00:00:00.000 IST, next 00:00:00.000 IST). */
export function istDateUtcBounds(date: Date): {
  start: Date;
  endExclusive: Date;
} {
  const start = new Date(date.getTime() - IST_OFFSET_MS);
  const endExclusive = new Date(start.getTime() + DAY_MS);
  return { start, endExclusive };
}

export function formatIstTimeHHmm(dt: Date): string {
  const local = new Date(dt.getTime() + IST_OFFSET_MS);
  const hh = String(local.getUTCHours()).padStart(2, '0');
  const mm = String(local.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function parseTimeToMinutes(hhmm: string): number {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm.trim());
  if (!m) {
    throw new BadRequestException(
      'Time must be in 24-hour HH:mm format (e.g. 09:30).',
    );
  }
  return Number(m[1]) * 60 + Number(m[2]);
}

export function normalizeShiftFields(input: {
  status: AttendanceStatusValue;
  checkInTime?: string | null;
  checkOutTime?: string | null;
  workHours?: number | null;
}): {
  checkInTime: string | null;
  checkOutTime: string | null;
  workHours: number | null;
} {
  if (NON_SHIFT_STATUSES.has(input.status)) {
    return { checkInTime: null, checkOutTime: null, workHours: null };
  }
  const checkInTime = input.checkInTime?.trim() || null;
  const checkOutTime = input.checkOutTime?.trim() || null;
  let inMin: number | null = null;
  let outMin: number | null = null;
  if (checkInTime) inMin = parseTimeToMinutes(checkInTime);
  if (checkOutTime) outMin = parseTimeToMinutes(checkOutTime);

  if (inMin !== null && outMin !== null && outMin < inMin) {
    throw new BadRequestException(
      'Check-out time cannot be earlier than check-in time.',
    );
  }

  let workHours: number | null =
    input.workHours != null && Number.isFinite(Number(input.workHours))
      ? Math.round(Number(input.workHours) * 100) / 100
      : null;

  if (workHours !== null && (workHours < 0 || workHours > 24)) {
    throw new BadRequestException('Work hours must be between 0 and 24.');
  }

  if (workHours === null && inMin !== null && outMin !== null) {
    workHours = Math.round(((outMin - inMin) / 60) * 100) / 100;
  }

  return { checkInTime, checkOutTime, workHours };
}

export function effectiveDayWeight(status: string): number {
  switch (status) {
    case 'PRESENT':
    case 'LATE':
      return 1;
    case 'HALF_DAY':
      return 0.5;
    case 'ABSENT':
    case 'ON_LEAVE':
    case 'WEEK_OFF':
    default:
      return 0;
  }
}

export interface AttendanceCounts {
  presentDays: number;
  lateDays: number;
  halfDays: number;
  absentDays: number;
  onLeaveDays: number;
  weekOffDays: number;
  markedDays: number;
  workingDaysMarked: number;
  effectiveDays: number;
  attendanceRate: number | null;
  punctualityRate: number | null;
  avgWorkHours: number | null;
}

export function summarizeAttendanceRecords(
  records: ReadonlyArray<{
    status: string;
    workHours?: number | null;
  }>,
): AttendanceCounts {
  let presentDays = 0;
  let lateDays = 0;
  let halfDays = 0;
  let absentDays = 0;
  let onLeaveDays = 0;
  let weekOffDays = 0;
  let hoursSum = 0;
  let hoursCount = 0;

  for (const r of records) {
    switch (r.status) {
      case 'PRESENT':
        presentDays += 1;
        break;
      case 'LATE':
        lateDays += 1;
        break;
      case 'HALF_DAY':
        halfDays += 1;
        break;
      case 'ABSENT':
        absentDays += 1;
        break;
      case 'ON_LEAVE':
        onLeaveDays += 1;
        break;
      case 'WEEK_OFF':
        weekOffDays += 1;
        break;
    }
    if (r.workHours != null && Number.isFinite(r.workHours) && r.workHours > 0) {
      hoursSum += r.workHours;
      hoursCount += 1;
    }
  }

  const markedDays =
    presentDays + lateDays + halfDays + absentDays + onLeaveDays + weekOffDays;
  const workingDaysMarked =
    presentDays + lateDays + halfDays + absentDays + onLeaveDays;
  const effectiveDays =
    Math.round((presentDays + lateDays + halfDays * 0.5) * 10) / 10;
  const attendedDays = presentDays + lateDays + halfDays;

  const attendanceRate =
    workingDaysMarked > 0
      ? Math.round((effectiveDays / workingDaysMarked) * 1000) / 10
      : null;

  const punctualityRate =
    attendedDays > 0
      ? Math.round(((presentDays + halfDays) / attendedDays) * 1000) / 10
      : null;

  const avgWorkHours =
    hoursCount > 0 ? Math.round((hoursSum / hoursCount) * 10) / 10 : null;

  return {
    presentDays,
    lateDays,
    halfDays,
    absentDays,
    onLeaveDays,
    weekOffDays,
    markedDays,
    workingDaysMarked,
    effectiveDays,
    attendanceRate,
    punctualityRate,
    avgWorkHours,
  };
}

/**
 * Computes consecutive attendance streaks from chronologically ordered records.
 * `WEEK_OFF` bridges a streak without incrementing or breaking it.
 */
export function computeAttendanceStreaks(
  records: ReadonlyArray<{ dateKey: string; status: string }>,
): { currentStreak: number; bestStreak: number } {
  if (records.length === 0) return { currentStreak: 0, bestStreak: 0 };
  const sorted = [...records].sort((a, b) =>
    a.dateKey.localeCompare(b.dateKey),
  );

  let bestStreak = 0;
  let running = 0;
  for (const r of sorted) {
    if (ATTENDED_STATUSES.has(r.status)) {
      running += 1;
      if (running > bestStreak) bestStreak = running;
    } else if (r.status === 'WEEK_OFF') {
      // Scheduled off does not break an active streak.
      continue;
    } else {
      running = 0;
    }
  }

  // Current streak counts backwards from the latest marked record.
  let currentStreak = 0;
  for (let i = sorted.length - 1; i >= 0; i--) {
    const st = sorted[i].status;
    if (ATTENDED_STATUSES.has(st)) {
      currentStreak += 1;
    } else if (st === 'WEEK_OFF') {
      continue;
    } else {
      break;
    }
  }

  return { currentStreak, bestStreak };
}

function cleanNotes(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  return trimmed.length ? trimmed.slice(0, 500) : null;
}

function addDaysUtc(d: Date, n: number): Date {
  return new Date(d.getTime() + n * DAY_MS);
}

// ── Service ──────────────────────────────────────────────────────────────────

@Injectable()
export class B2bAttendanceService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(B2bAttendanceService.name);
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditLogService,
    @Optional() private readonly redis?: RedisService,
    @Optional() @Inject(STORAGE_PROVIDER) private readonly storageProvider?: StorageProvider,
    @Optional() private readonly realtimeService?: RealtimeService,
    @Optional() private readonly notificationsService?: NotificationsService,
  ) {}

  private bootTimer: NodeJS.Timeout | null = null;
  private readonly inFlightSweeps = new Set<string>();

  onApplicationBootstrap() {
    this.sweepTimer = setInterval(() => {
      void this.runScheduledSweeps();
    }, SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
    // Run one non-blocking safety check shortly after boot (catches restarts after 12:30 / 20:00 IST).
    this.bootTimer = setTimeout(() => {
      this.bootTimer = null;
      void this.runScheduledSweeps();
    }, 5_000);
    this.bootTimer.unref?.();
  }

  /**
   * Acquires a distributed Redis lock when Redis is ready, or falls back to an
   * in-process mutex during transient Redis outages so critical attendance sweeps
   * (auto-absent, 8 PM auto-offline, S3 selfie deletion) never silently stop.
   */
  private async acquireSweepLock(
    lockKey: string,
    lockToken: string,
    ttlSeconds: number,
  ): Promise<{ acquired: boolean; viaRedis: boolean }> {
    if (this.inFlightSweeps.has(lockKey)) {
      return { acquired: false, viaRedis: false };
    }
    const redisReady =
      this.redis &&
      (typeof (this.redis as any).isReady === 'function'
        ? (this.redis as any).isReady()
        : true);
    if (redisReady && this.redis) {
      const ok = await this.redis.tryAcquireLock(lockKey, lockToken, ttlSeconds);
      if (!ok) return { acquired: false, viaRedis: false };
      this.inFlightSweeps.add(lockKey);
      return { acquired: true, viaRedis: true };
    }
    this.inFlightSweeps.add(lockKey);
    return { acquired: true, viaRedis: false };
  }

  private async releaseSweepLock(
    lockKey: string,
    lockToken: string,
    viaRedis: boolean,
    keepRedisCooldown = false,
  ): Promise<void> {
    this.inFlightSweeps.delete(lockKey);
    if (!viaRedis || !this.redis || keepRedisCooldown) return;
    await (typeof (this.redis as any).releaseLock === 'function'
      ? (this.redis as any).releaseLock(lockKey, lockToken)
      : this.redis.del(lockKey)
    ).catch(() => null);
  }

  onModuleDestroy() {
    if (this.bootTimer) {
      clearTimeout(this.bootTimer);
      this.bootTimer = null;
    }
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  private async signCheckInPhoto(key?: string | null): Promise<string | null> {
    if (!key || !this.storageProvider) return null;
    try {
      return await resolveStoredMediaUrl(this.storageProvider, key, 3600);
    } catch {
      return null;
    }
  }

  private async invalidateTechCaches(
    userId?: string | null,
    techId?: string | null,
    includeAdminList = true,
  ) {
    if (!this.redis) return;
    const ops: Promise<unknown>[] = includeAdminList
      ? [this.redis.delByPattern('cache:admin:technicians:*')]
      : [];
    if (userId) {
      ops.push(
        this.redis.del(`technician:profile:${userId}`),
        this.redis.del(`technician:p0:${userId}`),
        this.redis.del(`tech:profile:${userId}`),
      );
    }
    if (techId) {
      ops.push(this.redis.del(`cache:admin:technician:${techId}`));
    }
    await Promise.allSettled(ops);
  }

  private async runScheduledSweeps(now = new Date()) {
    try {
      await Promise.allSettled([
        this.runAutoAbsentSweep(now),
        this.runAutoOfflineAtShiftEnd(now),
        this.runStaleOnlineGuard(now),
        this.cleanupExpiredCheckInPhotos(now),
      ]);
    } catch (err: any) {
      this.logger.warn(`Attendance sweep warning: ${err?.message}`);
    }
  }

  /**
   * Safety guard during shift hours (09:00–19:59 IST): forces offline any
   * JOB_BASED technician left stuck online from a prior day (e.g. downtime
   * across 8 PM–9 AM) or currently marked ON_LEAVE without a live selfie today.
   */
  async runStaleOnlineGuard(now = new Date()): Promise<{ forcedOffline: number }> {
    const cls = classifyIstCheckIn(now);
    if (cls.isShiftEnded || cls.isBeforeShiftStart) {
      return { forcedOffline: 0 };
    }
    const today = istDay(now);
    const lockKey = 'b2b:att:stale-online-guard';
    const lockToken = crypto.randomUUID();
    const lock = await this.acquireSweepLock(lockKey, lockToken, 55);
    if (!lock.acquired) return { forcedOffline: 0 };

    try {
      const onlineTechs = await this.prisma.technicianProfile.findMany({
        where: {
          workforceMode: 'JOB_BASED',
          isOnline: true,
        },
        select: { id: true, userId: true },
      });
      if (onlineTechs.length === 0) return { forcedOffline: 0 };

      const todayRows = await this.prisma.technicianAttendance.findMany({
        where: {
          attendanceDate: today,
          technicianId: { in: onlineTechs.map((t) => t.id) },
        },
        select: { technicianId: true, status: true, checkInPhotoKey: true },
      });
      const rowMap = new Map(todayRows.map((r) => [r.technicianId, r]));
      const invalidTechs = onlineTechs.filter((t) => {
        const row = rowMap.get(t.id);
        return !row || row.status === 'ON_LEAVE' || !row.checkInPhotoKey;
      });
      if (invalidTechs.length === 0) return { forcedOffline: 0 };

      await this.prisma.technicianProfile.updateMany({
        where: { id: { in: invalidTechs.map((t) => t.id) }, isOnline: true },
        data: { isOnline: false },
      });
      await this.redis?.delByPattern('cache:admin:technicians:*').catch(() => null);
      await Promise.allSettled(
        invalidTechs.map(async (t) => {
          await this.invalidateTechCaches(t.userId, t.id, false);
          const row = rowMap.get(t.id);
          const isLeave = row?.status === 'ON_LEAVE';
          this.realtimeService?.emitToRooms(
            [`technician:${t.id}`, `technician:${t.userId}`],
            'technician:status_updated',
            {
              technicianId: t.id,
              userId: t.userId,
              isOnline: false,
              reason: isLeave ? 'ON_LEAVE' : 'CHECKIN_REQUIRED',
              message: isLeave
                ? 'Your approved leave is active today. You have been marked offline.'
                : 'Please take your daily Mubryx T-shirt selfie to check in for today’s shift.',
              updatedAt: now.toISOString(),
            },
          );
        }),
      );
      this.logger.log(
        `[StaleOnlineGuard] Marked ${invalidTechs.length} job-based technician(s) offline without a valid shift selfie.`,
      );
      return { forcedOffline: invalidTechs.length };
    } finally {
      await this.releaseSweepLock(lockKey, lockToken, lock.viaRedis, false);
    }
  }

  /**
   * Automatically deletes temporary check-in selfie photos from cloud storage (S3)
   * and clears `checkInPhotoKey` once the shift has ended (>= 20:00 IST for today,
   * or any prior IST date left over from downtime). Keeps check-in timestamps and
   * attendance status intact in the database.
   */
  async cleanupExpiredCheckInPhotos(
    now = new Date(),
  ): Promise<{ deletedPhotos: number; failedPhotos: number }> {
    if (!this.storageProvider) {
      return { deletedPhotos: 0, failedPhotos: 0 };
    }

    const cls = classifyIstCheckIn(now);
    const today = istDay(now);
    const lockKey = 'b2b:att:photo-cleanup:lock';
    const lockToken = crypto.randomUUID();
    const lock = await this.acquireSweepLock(lockKey, lockToken, 55);
    if (!lock.acquired) return { deletedPhotos: 0, failedPhotos: 0 };

    try {
      let totalDeleted = 0;
      let totalFailed = 0;
      const BATCH_SIZE = 10;

      for (let batch = 0; batch < PHOTO_CLEANUP_MAX_BATCHES; batch++) {
        const rows = await this.prisma.technicianAttendance.findMany({
          where: {
            checkInPhotoKey: { not: null },
            attendanceDate: cls.isShiftEnded ? { lte: today } : { lt: today },
          },
          select: {
            id: true,
            checkInPhotoKey: true,
            attendanceDate: true,
          },
          orderBy: { attendanceDate: 'asc' },
          take: PHOTO_CLEANUP_BATCH_LIMIT,
        });

        if (rows.length === 0) break;

        const deletedIds: string[] = [];
        let batchFailed = 0;

        for (let i = 0; i < rows.length; i += BATCH_SIZE) {
          const chunk = rows.slice(i, i + BATCH_SIZE);
          const results = await Promise.allSettled(
            chunk.map(async (row) => {
              await this.storageProvider!.delete(row.checkInPhotoKey!);
              return row.id;
            }),
          );
          for (const r of results) {
            if (r.status === 'fulfilled') {
              deletedIds.push(r.value);
            } else {
              batchFailed += 1;
              this.logger.warn(
                `[PhotoCleanup] Failed deleting expired attendance selfie (will retry): ${r.reason?.message || r.reason}`,
              );
            }
          }
        }

        totalDeleted += deletedIds.length;
        totalFailed += batchFailed;

        if (deletedIds.length > 0) {
          await this.prisma.technicianAttendance.updateMany({
            where: { id: { in: deletedIds } },
            data: { checkInPhotoKey: null },
          });
        }

        // Stop draining if we hit the tail or if an entire batch failed (avoid tight S3 outage loop).
        if (rows.length < PHOTO_CLEANUP_BATCH_LIMIT || deletedIds.length === 0) {
          break;
        }
      }

      if (totalDeleted > 0) {
        this.logger.log(
          `[PhotoCleanup] Deleted ${totalDeleted} expired check-in selfie(s) from cloud storage${totalFailed ? ` (${totalFailed} failed, will retry)` : ''}.`,
        );
      }

      return { deletedPhotos: totalDeleted, failedPhotos: totalFailed };
    } finally {
      await this.releaseSweepLock(lockKey, lockToken, lock.viaRedis, false);
    }
  }

  /**
   * Automatically marks active JOB_BASED technicians ABSENT after 12:30 PM IST
   * if they have not checked in and are not on approved leave / manually overridden.
   */
  async runAutoAbsentSweep(now = new Date()): Promise<{ markedAbsent: number }> {
    const cls = classifyIstCheckIn(now);
    if (cls.istMinutesOfDay <= HALF_DAY_DEADLINE_MINUTES_IST) {
      return { markedAbsent: 0 };
    }
    const today = istDay(now);
    const dateKey = dayKeyOf(today);
    const lockKey = `b2b:att:auto-absent:${dateKey}`;
    const lockToken = crypto.randomUUID();
    const lock = await this.acquireSweepLock(lockKey, lockToken, 180);
    if (!lock.acquired) return { markedAbsent: 0 };

    let succeeded = false;
    try {
      const activeTechs = await this.prisma.technicianProfile.findMany({
        where: {
          workforceMode: 'JOB_BASED',
          onboardingStatus: 'APPROVED',
          user: { isActive: true },
        },
        select: { id: true },
      });
      if (activeTechs.length === 0) {
        succeeded = true;
        return { markedAbsent: 0 };
      }

      const existing = await this.prisma.technicianAttendance.findMany({
        where: {
          attendanceDate: today,
          technicianId: { in: activeTechs.map((t) => t.id) },
        },
        select: { technicianId: true },
      });
      const existingSet = new Set(existing.map((e) => e.technicianId));
      const missingIds = activeTechs
        .map((t) => t.id)
        .filter((id) => !existingSet.has(id));

      if (missingIds.length === 0) {
        succeeded = true;
        return { markedAbsent: 0 };
      }

      const created = await this.prisma.technicianAttendance.createMany({
        data: missingIds.map((technicianId) => ({
          technicianId,
          attendanceDate: today,
          status: 'ABSENT' as TechnicianAttendanceStatus,
          source: 'AUTO_ABSENT',
          isManualOverride: false,
          markedByAdminId: 'system',
          markedByAdminName: 'Auto Attendance',
        })),
        skipDuplicates: true,
      });

      if (created.count > 0) {
        this.logger.log(
          `[AutoAbsent] Marked ${created.count} job-based technician(s) ABSENT for ${dateKey}.`,
        );
      }
      succeeded = true;
      return { markedAbsent: created.count };
    } finally {
      await this.releaseSweepLock(lockKey, lockToken, lock.viaRedis, succeeded);
    }
  }

  /**
   * Forces ALL online JOB_BASED technicians offline at 8:00 PM IST (shift end)
   * and notifies both their live socket and push notification channel.
   */
  async runAutoOfflineAtShiftEnd(now = new Date()): Promise<{ forcedOffline: number }> {
    const cls = classifyIstCheckIn(now);
    // Run both after 8:00 PM IST and during 00:00–08:59 IST so techs left online
    // across a midnight restart cannot remain stuck online without a shift check-in.
    if (!cls.isShiftEnded && !cls.isBeforeShiftStart) {
      return { forcedOffline: 0 };
    }
    const today = istDay(now);
    const dateKey = dayKeyOf(today);
    const lockKey = `b2b:att:auto-offline:${dateKey}`;
    const lockToken = crypto.randomUUID();
    const lock = await this.acquireSweepLock(lockKey, lockToken, 120);
    if (!lock.acquired) return { forcedOffline: 0 };

    let succeeded = false;
    try {
      const onlineTechs = await this.prisma.technicianProfile.findMany({
        where: {
          workforceMode: 'JOB_BASED',
          isOnline: true,
        },
        select: { id: true, userId: true },
      });
      if (onlineTechs.length === 0) {
        succeeded = true;
        return { forcedOffline: 0 };
      }

      const techIds = onlineTechs.map((t) => t.id);
      await this.prisma.$transaction([
        this.prisma.technicianProfile.updateMany({
          where: { id: { in: techIds }, isOnline: true },
          data: { isOnline: false },
        }),
        this.prisma.technicianAttendance.updateMany({
          where: {
            technicianId: { in: techIds },
            attendanceDate: today,
            autoOfflineAt: null,
          },
          data: { autoOfflineAt: now },
        }),
      ]);

      // Invalidate the shared admin technicians list cache ONCE (not N times inside map).
      await this.redis?.delByPattern('cache:admin:technicians:*').catch(() => null);

      await Promise.allSettled(
        onlineTechs.map(async (t) => {
          await this.invalidateTechCaches(t.userId, t.id, false);
          const rooms = [`technician:${t.id}`, `technician:${t.userId}`];
          this.realtimeService?.emitToRooms(
            rooms,
            'technician:status_updated',
            {
              technicianId: t.id,
              userId: t.userId,
              isOnline: false,
              reason: 'SHIFT_ENDED_8PM',
              message: 'Your shift ended at 8:00 PM IST. You are now offline.',
              updatedAt: now.toISOString(),
            },
          );
          await this.notificationsService
            ?.sendBookingUpdate(
              t.userId,
              'Shift Ended (8:00 PM IST)',
              'Your job-based shift has ended automatically. You have been marked offline until tomorrow.',
              { type: 'SHIFT_ENDED_8PM' },
              'TECHNICIAN',
            )
            .catch(() => null);
        }),
      );

      this.logger.log(
        `[AutoOffline] Marked ${onlineTechs.length} job-based technician(s) offline at shift end (${dateKey}).`,
      );
      succeeded = true;
      return { forcedOffline: onlineTechs.length };
    } finally {
      await this.releaseSweepLock(lockKey, lockToken, lock.viaRedis, succeeded);
    }
  }

  // ── 0. Technician Self Check-In & Today Status ──────────────────────────

  async getTodayAttendanceForTechnician(userId: string, now = new Date()) {
    const profile = await this.prisma.technicianProfile.findUnique({
      where: { userId },
      select: { id: true, workforceMode: true, isOnline: true },
    });
    if (!profile) {
      throw new NotFoundException('Technician profile not found.');
    }

    const today = istDay(now);
    const dateKey = dayKeyOf(today);
    const cls = classifyIstCheckIn(now);

    const record = await this.prisma.technicianAttendance.findUnique({
      where: {
        technicianId_attendanceDate: {
          technicianId: profile.id,
          attendanceDate: today,
        },
      },
    });

    const photoUrl = await this.signCheckInPhoto(record?.checkInPhotoKey);

    return {
      date: dateKey,
      workforceMode: profile.workforceMode,
      isOnline: profile.isOnline,
      checkedInToday: Boolean(record?.checkInPhotoKey),
      onLeaveToday: record?.status === 'ON_LEAVE',
      isBeforeShiftStart: cls.isBeforeShiftStart,
      isShiftEnded: cls.isShiftEnded,
      shiftWindow: '9:00 AM – 8:00 PM IST',
      expectedStatusIfCheckedInNow: cls.status,
      expectedLabel: cls.label,
      attendance: record
        ? {
            id: record.id,
            status: record.status,
            checkInAt: record.checkInAt?.toISOString() ?? null,
            autoOfflineAt: record.autoOfflineAt?.toISOString() ?? null,
            lateMinutes: record.lateMinutes ?? null,
            source: record.source,
            isManualOverride: record.isManualOverride,
            checkInPhotoUrl: photoUrl,
          }
        : null,
    };
  }

  async checkInWithSelfie(
    userId: string,
    fileData: { buffer: Buffer; filename: string; mimetype: string },
    now = new Date(),
  ) {
    const profile = await this.prisma.technicianProfile.findUnique({
      where: { userId },
      select: {
        id: true,
        fullName: true,
        workforceMode: true,
        onboardingStatus: true,
        user: { select: { isActive: true } },
      },
    });
    if (!profile) throw new NotFoundException('Technician profile not found.');
    if (profile.workforceMode !== 'JOB_BASED') {
      throw new BadRequestException(
        'Selfie attendance check-in is only required for job-based engineers.',
      );
    }
    if (profile.onboardingStatus !== 'APPROVED' || !profile.user?.isActive) {
      throw new BadRequestException('Your technician account is not active.');
    }

    const cls = classifyIstCheckIn(now);
    if (cls.isBeforeShiftStart) {
      throw new BadRequestException(
        'Check-in opens at 9:00 AM IST. You can come online starting at 9:00 AM.',
      );
    }
    if (cls.isShiftEnded) {
      throw new BadRequestException(
        'Your shift ended at 8:00 PM IST. Check-in opens again tomorrow at 9:00 AM IST.',
      );
    }

    const today = istDay(now);
    const dateKey = dayKeyOf(today);

    const existing = await this.prisma.technicianAttendance.findUnique({
      where: {
        technicianId_attendanceDate: {
          technicianId: profile.id,
          attendanceDate: today,
        },
      },
    });

    if (existing?.status === 'ON_LEAVE') {
      throw new ConflictException(
        'You are on approved leave today. Contact Admin if you need to resume work.',
      );
    }

    // Already checked in today with photo: simply flip online without overwriting original record
    // or falsifying GPS freshness timestamp.
    if (existing?.checkInPhotoKey) {
      await this.prisma.technicianProfile.update({
        where: { id: profile.id },
        data: { isOnline: true },
      });
      await this.invalidateTechCaches(userId, profile.id);
      this.realtimeService?.emitToRooms(
        [`technician:${profile.id}`, `technician:${userId}`],
        'technician:status_updated',
        {
          technicianId: profile.id,
          userId,
          isOnline: true,
          attendanceStatus: existing.status,
          checkInAt: existing.checkInAt?.toISOString() ?? now.toISOString(),
          updatedAt: now.toISOString(),
        },
      );
      return {
        isOnline: true,
        alreadyCheckedIn: true,
        status: existing.status,
        lateMinutes: existing.lateMinutes ?? 0,
        checkInAt: existing.checkInAt?.toISOString() ?? now.toISOString(),
        checkInPhotoUrl: await this.signCheckInPhoto(existing.checkInPhotoKey),
        message: 'Already checked in today — you are back online.',
      };
    }

    const normalizedMime = String(fileData?.mimetype || '')
      .trim()
      .toLowerCase()
      .replace(/^image\/jpg$/, 'image/jpeg');
    if (!fileData?.buffer || fileData.buffer.length === 0) {
      throw new BadRequestException('Please capture a live selfie wearing your Mubryx T-shirt.');
    }
    if (!ALLOWED_SELFIE_MIMES.has(normalizedMime)) {
      throw new BadRequestException('Invalid photo format. Allowed: JPEG, PNG, WEBP.');
    }
    const buf = fileData.buffer;
    const isJpeg = buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    const isPng =
      buf.length >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47;
    const isWebp =
      buf.length >= 12 &&
      buf.toString('ascii', 0, 4) === 'RIFF' &&
      buf.toString('ascii', 8, 12) === 'WEBP';
    if (!isJpeg && !isPng && !isWebp) {
      throw new BadRequestException('Uploaded file is not a valid JPEG, PNG, or WEBP image.');
    }
    if (fileData.buffer.length > MAX_SELFIE_BYTES) {
      throw new BadRequestException('Photo size exceeds the 5MB limit.');
    }
    if (!this.storageProvider) {
      throw new BadRequestException('Photo storage is currently unavailable.');
    }

    const ext = isPng ? 'png' : isWebp ? 'webp' : 'jpg';
    const effectiveMime = isPng ? 'image/png' : isWebp ? 'image/webp' : 'image/jpeg';
    const objectKey = `attendance/${profile.id}/${dateKey}/${Date.now()}_${crypto.randomUUID().slice(0, 6)}.${ext}`;

    await this.storageProvider.upload({
      key: objectKey,
      buffer: fileData.buffer,
      mimeType: effectiveMime,
      isPrivate: true,
    });

    const hhmm = formatIstTimeHHmm(now);
    const runCheckInTx = () =>
      this.prisma.$transaction(async (tx) => {
        // Lock technician row to serialize concurrent check-ins and approved leave reviews.
        if (tx.$queryRaw) {
          await tx.$queryRaw`SELECT id FROM "technician_profiles" WHERE id = ${profile.id} FOR UPDATE`;
        }
        const liveExisting = await tx.technicianAttendance.findUnique({
          where: {
            technicianId_attendanceDate: {
              technicianId: profile.id,
              attendanceDate: today,
            },
          },
        });
        if (liveExisting?.status === 'ON_LEAVE') {
          throw new ConflictException(
            'You are on approved leave today. Contact Admin if you need to resume work.',
          );
        }
        if (liveExisting?.checkInPhotoKey) {
          racedExisting = liveExisting;
          await tx.technicianProfile.update({
            where: { id: profile.id },
            data: { isOnline: true },
          });
          return null;
        }
        const row = liveExisting
          ? await tx.technicianAttendance.update({
              where: { id: liveExisting.id },
              data: {
                // Respect manual admin override status if admin already explicitly set one
                ...(liveExisting.isManualOverride
                  ? {}
                  : {
                      status: cls.status as TechnicianAttendanceStatus,
                      source: 'SELF_CHECKIN',
                      lateMinutes: cls.lateMinutes,
                    }),
                checkInPhotoKey: objectKey,
                checkInAt: liveExisting.checkInAt ?? now,
                checkInTime: liveExisting.checkInTime ?? hhmm,
              },
            })
          : await tx.technicianAttendance.create({
              data: {
                technicianId: profile.id,
                attendanceDate: today,
                status: cls.status as TechnicianAttendanceStatus,
                checkInPhotoKey: objectKey,
                checkInAt: now,
                checkInTime: hhmm,
                lateMinutes: cls.lateMinutes,
                source: 'SELF_CHECKIN',
                isManualOverride: false,
                markedByAdminId: 'system',
                markedByAdminName: 'Self Check-In',
              },
            });

        await tx.technicianProfile.update({
          where: { id: profile.id },
          data: { isOnline: true },
        });
        return row;
      });

    let saved: any;
    let racedExisting: any = null;
    try {
      try {
        saved = await runCheckInTx();
      } catch (txErr: any) {
        // Concurrent AUTO_ABSENT createMany can race past the profile row lock on P2002; retry once.
        if (txErr?.code === 'P2002') {
          racedExisting = null;
          saved = await runCheckInTx();
        } else {
          throw txErr;
        }
      }
    } catch (err) {
      await this.storageProvider.delete(objectKey).catch(() => null);
      throw err;
    }

    // Concurrent double-tap check-in won: delete the duplicate S3 upload cleanly!
    if (racedExisting) {
      await this.storageProvider.delete(objectKey).catch(() => null);
      await this.invalidateTechCaches(userId, profile.id);
      return {
        isOnline: true,
        alreadyCheckedIn: true,
        status: racedExisting.status,
        lateMinutes: racedExisting.lateMinutes ?? 0,
        checkInAt: racedExisting.checkInAt?.toISOString() ?? now.toISOString(),
        checkInPhotoUrl: await this.signCheckInPhoto(racedExisting.checkInPhotoKey),
        message: 'Already checked in today — you are back online.',
      };
    }

    await this.invalidateTechCaches(userId, profile.id);

    const photoUrl = await this.signCheckInPhoto(objectKey);
    const rooms = [`technician:${profile.id}`, `technician:${userId}`];
    this.realtimeService?.emitToRooms(rooms, 'technician:status_updated', {
      technicianId: profile.id,
      userId,
      isOnline: true,
      attendanceStatus: saved.status,
      checkInAt: saved.checkInAt?.toISOString() ?? now.toISOString(),
      updatedAt: now.toISOString(),
    });

    const msgMap: Record<string, string> = {
      PRESENT: 'Checked in on time (9:00–10:30 AM) — Present marked.',
      LATE: `Checked in ${saved.lateMinutes ?? cls.lateMinutes} min late — Late attendance marked.`,
      HALF_DAY: 'Checked in during 12:00–12:30 PM window — Half-Day marked.',
      ABSENT: 'Checked in after 12:30 PM IST — Absent marked per shift policy.',
    };

    return {
      isOnline: true,
      alreadyCheckedIn: false,
      status: saved.status,
      lateMinutes: saved.lateMinutes ?? cls.lateMinutes,
      checkInAt: saved.checkInAt?.toISOString() ?? now.toISOString(),
      checkInPhotoUrl: photoUrl,
      message: msgMap[saved.status] || 'Checked in and online.',
    };
  }

  // ── 0b. Leave Requests (Technician + Admin Approval) ────────────────────

  private enumerateIstDates(startDate: Date, endDate: Date): Date[] {
    const out: Date[] = [];
    let cur = startDate.getTime();
    const end = endDate.getTime();
    while (cur <= end) {
      out.push(new Date(cur));
      cur += DAY_MS;
    }
    return out;
  }

  async createLeaveRequest(userId: string, dto: CreateLeaveRequestDto, now = new Date()) {
    const profile = await this.prisma.technicianProfile.findUnique({
      where: { userId },
      select: { id: true, fullName: true, workforceMode: true },
    });
    if (!profile) throw new NotFoundException('Technician profile not found.');
    if (profile.workforceMode !== 'JOB_BASED') {
      throw new BadRequestException(
        'Leave requests are available for job-based technicians only.',
      );
    }

    const today = istDay(now);
    const startDate = parseIstDateKey(dto.startDate, now);
    const endDate = parseIstDateKey(dto.endDate, now);
    if (startDate < today) {
      throw new BadRequestException('Leave start date cannot be in the past.');
    }
    if (endDate < startDate) {
      throw new BadRequestException('End date cannot be earlier than start date.');
    }
    const daysCount = Math.round((endDate.getTime() - startDate.getTime()) / DAY_MS) + 1;
    if (daysCount > MAX_LEAVE_DAYS) {
      throw new BadRequestException(
        `A single leave request cannot exceed ${MAX_LEAVE_DAYS} days.`,
      );
    }

    const cleanReason = dto.reason.trim().replace(/\s+/g, ' ').slice(0, 500);
    if (cleanReason.length < 3) {
      throw new BadRequestException('Please provide a clear reason for your leave.');
    }

    // Serialize overlap check + insert per technician row so concurrent requests cannot overlap.
    const created = await this.prisma.$transaction(async (tx) => {
      if (tx.$queryRaw) {
        await tx.$queryRaw`SELECT id FROM "technician_profiles" WHERE id = ${profile.id} FOR UPDATE`;
      }
      const overlap = await tx.technicianLeaveRequest.findFirst({
        where: {
          technicianId: profile.id,
          status: { in: ['PENDING', 'APPROVED'] },
          startDate: { lte: endDate },
          endDate: { gte: startDate },
        },
        select: { id: true, startDate: true, endDate: true, status: true },
      });
      if (overlap) {
        throw new ConflictException(
          `You already have a ${overlap.status.toLowerCase()} leave request covering ${dayKeyOf(overlap.startDate)} to ${dayKeyOf(overlap.endDate)}.`,
        );
      }

      return tx.technicianLeaveRequest.create({
        data: {
          technicianId: profile.id,
          startDate,
          endDate,
          daysCount,
          reason: cleanReason,
          status: 'PENDING',
        },
      });
    });

    void this.audit.log({
      userId,
      action: 'TECHNICIAN_LEAVE_REQUESTED',
      resourceType: 'TECHNICIAN_LEAVE_REQUEST',
      resourceId: created.id,
      details: {
        technicianId: profile.id,
        technicianName: profile.fullName,
        startDate: dayKeyOf(startDate),
        endDate: dayKeyOf(endDate),
        daysCount,
        reason: cleanReason,
      },
    });

    return {
      id: created.id,
      startDate: dayKeyOf(created.startDate),
      endDate: dayKeyOf(created.endDate),
      daysCount: created.daysCount,
      reason: created.reason,
      status: created.status,
      adminNote: created.adminNote,
      reviewedAt: created.reviewedAt?.toISOString() ?? null,
      createdAt: created.createdAt.toISOString(),
    };
  }

  async listMyLeaveRequests(userId: string) {
    const profile = await this.prisma.technicianProfile.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!profile) throw new NotFoundException('Technician profile not found.');

    const rows = await this.prisma.technicianLeaveRequest.findMany({
      where: { technicianId: profile.id },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });

    return rows.map((r) => ({
      id: r.id,
      startDate: dayKeyOf(r.startDate),
      endDate: dayKeyOf(r.endDate),
      daysCount: r.daysCount,
      reason: r.reason,
      status: r.status,
      adminNote: r.adminNote,
      reviewedByName: r.reviewedByName,
      reviewedAt: r.reviewedAt?.toISOString() ?? null,
      createdAt: r.createdAt.toISOString(),
    }));
  }

  async cancelMyLeaveRequest(userId: string, leaveId: string) {
    const profile = await this.prisma.technicianProfile.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!profile) throw new NotFoundException('Technician profile not found.');

    const existing = await this.prisma.technicianLeaveRequest.findFirst({
      where: { id: leaveId, technicianId: profile.id },
    });
    if (!existing) throw new NotFoundException('Leave request not found.');
    if (existing.status !== 'PENDING') {
      throw new ConflictException(
        'Only pending leave requests can be cancelled.',
      );
    }

    const updated = await this.prisma.technicianLeaveRequest.updateMany({
      where: {
        id: existing.id,
        technicianId: profile.id,
        status: 'PENDING',
      },
      data: { status: 'CANCELLED' },
    });
    if (updated.count !== 1) {
      throw new ConflictException(
        'Only pending leave requests can be cancelled.',
      );
    }

    return { id: existing.id, status: 'CANCELLED' };
  }

  async listAdminLeaveRequests(status?: string) {
    const cleanStatus = status?.trim().toUpperCase();
    const where: any = {};
    if (
      cleanStatus &&
      cleanStatus !== 'ALL' &&
      ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'].includes(cleanStatus)
    ) {
      where.status = cleanStatus as TechnicianLeaveStatus;
    }

    const [rows, pendingCount] = await Promise.all([
      this.prisma.technicianLeaveRequest.findMany({
        where,
        orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
        take: 100,
        include: {
          technician: {
            select: {
              id: true,
              fullName: true,
              profilePhoto: true,
              currentCity: true,
              user: { select: { phone: true } },
              b2bAssignments: {
                where: { status: 'ACTIVE' },
                select: {
                  organization: { select: { id: true, displayName: true } },
                },
              },
            },
          },
        },
      }),
      this.prisma.technicianLeaveRequest.count({ where: { status: 'PENDING' } }),
    ]);

    return {
      pendingCount,
      items: rows.map((r) => ({
        id: r.id,
        technicianId: r.technicianId,
        technicianName: r.technician.fullName?.trim() || 'Unnamed Technician',
        technicianPhone: r.technician.user?.phone ?? null,
        technicianCity: r.technician.currentCity ?? null,
        profilePhoto: r.technician.profilePhoto ?? null,
        organizations: r.technician.b2bAssignments.map((a) => ({
          id: a.organization.id,
          displayName: a.organization.displayName,
        })),
        startDate: dayKeyOf(r.startDate),
        endDate: dayKeyOf(r.endDate),
        daysCount: r.daysCount,
        reason: r.reason,
        status: r.status,
        adminNote: r.adminNote,
        reviewedByName: r.reviewedByName,
        reviewedAt: r.reviewedAt?.toISOString() ?? null,
        createdAt: r.createdAt.toISOString(),
      })),
    };
  }

  async reviewLeaveRequest(
    leaveId: string,
    dto: ReviewLeaveRequestDto,
    adminId: string,
    now = new Date(),
  ) {
    const adminName = await this.resolveAdminName(adminId);
    const adminNote = cleanNotes(dto.adminNote);
    const today = istDay(now);

    const outcome = await this.prisma.$transaction(async (tx) => {
      const req = await tx.technicianLeaveRequest.findUnique({
        where: { id: leaveId },
        include: {
          technician: { select: { id: true, userId: true, fullName: true } },
        },
      });
      if (!req) throw new NotFoundException('Leave request not found.');
      if (req.status !== 'PENDING') {
        throw new ConflictException(
          `This leave request has already been ${req.status.toLowerCase()}.`,
        );
      }

      // Match checkInWithSelfie lock order (profile -> attendance) to prevent AB-BA deadlocks.
      if (tx.$queryRaw) {
        await tx.$queryRaw`SELECT id FROM "technician_profiles" WHERE id = ${req.technicianId} FOR UPDATE`;
      }

      const nextStatus: TechnicianLeaveStatus =
        dto.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';

      const claimed = await tx.technicianLeaveRequest.updateMany({
        where: { id: leaveId, status: 'PENDING' },
        data: {
          status: nextStatus,
          adminNote,
          reviewedById: adminId,
          reviewedByName: adminName,
          reviewedAt: now,
        },
      });
      if (claimed.count === 0) {
        throw new ConflictException('This leave request was already reviewed.');
      }

      let materializedDays = 0;
      if (nextStatus === 'APPROVED') {
        const allDates = this.enumerateIstDates(req.startDate, req.endDate);
        materializedDays = allDates.length;
        for (const dt of allDates) {
          await tx.technicianAttendance.upsert({
            where: {
              technicianId_attendanceDate: {
                technicianId: req.technicianId,
                attendanceDate: dt,
              },
            },
            create: {
              technicianId: req.technicianId,
              attendanceDate: dt,
              status: 'ON_LEAVE',
              source: 'LEAVE_APPROVAL',
              isManualOverride: true,
              leaveRequestId: req.id,
              markedByAdminId: adminId,
              markedByAdminName: adminName,
            },
            update: {
              status: 'ON_LEAVE',
              source: 'LEAVE_APPROVAL',
              isManualOverride: true,
              leaveRequestId: req.id,
              updatedByAdminId: adminId,
              updatedByAdminName: adminName,
            },
          });
        }

        // If today falls within the approved leave range, take technician offline immediately.
        if (today >= req.startDate && today <= req.endDate) {
          await tx.technicianProfile.update({
            where: { id: req.technicianId },
            data: { isOnline: false },
          });
        }
      }

      return { req, nextStatus, materializedDays };
    });

    const { req, nextStatus, materializedDays } = outcome;
    await this.invalidateTechCaches(req.technician.userId, req.technicianId);

    const startKey = dayKeyOf(req.startDate);
    const endKey = dayKeyOf(req.endDate);
    const rooms = [
      `technician:${req.technicianId}`,
      `technician:${req.technician.userId}`,
    ];
    this.realtimeService?.emitToRooms(rooms, 'technician:leave_updated', {
      leaveRequestId: req.id,
      status: nextStatus,
      startDate: startKey,
      endDate: endKey,
      adminNote,
      updatedAt: now.toISOString(),
    });
    if (nextStatus === 'APPROVED' && today >= req.startDate && today <= req.endDate) {
      this.realtimeService?.emitToRooms(rooms, 'technician:status_updated', {
        technicianId: req.technicianId,
        userId: req.technician.userId,
        isOnline: false,
        reason: 'ON_LEAVE',
        updatedAt: now.toISOString(),
      });
    }

    await this.notificationsService
      ?.sendBookingUpdate(
        req.technician.userId,
        nextStatus === 'APPROVED' ? 'Leave Approved ✅' : 'Leave Request Declined',
        nextStatus === 'APPROVED'
          ? `Your leave from ${startKey} to ${endKey} (${req.daysCount} day${req.daysCount === 1 ? '' : 's'}) has been approved.`
          : adminNote || `Your leave request (${startKey} to ${endKey}) was rejected.`,
        { type: 'LEAVE_REVIEWED', status: nextStatus, leaveRequestId: req.id },
        'TECHNICIAN',
      )
      .catch(() => null);

    void this.audit.log({
      userId: adminId,
      action:
        nextStatus === 'APPROVED'
          ? 'TECHNICIAN_LEAVE_APPROVED'
          : 'TECHNICIAN_LEAVE_REJECTED',
      resourceType: 'TECHNICIAN_LEAVE_REQUEST',
      resourceId: req.id,
      details: {
        technicianId: req.technicianId,
        technicianName: req.technician.fullName,
        startDate: startKey,
        endDate: endKey,
        daysCount: req.daysCount,
        materializedDays,
        adminNote,
      },
    });

    return {
      id: req.id,
      status: nextStatus,
      startDate: startKey,
      endDate: endKey,
      materializedDays,
      adminNote,
      reviewedByName: adminName,
      reviewedAt: now.toISOString(),
    };
  }

  private async resolveAdminName(adminId: string): Promise<string> {
    const user = await this.prisma.user.findUnique({
      where: { id: adminId },
      select: { name: true, email: true },
    });
    return (
      user?.name?.trim() ||
      user?.email?.trim() ||
      'Mubryx Admin'
    );
  }

  private assertDateAllowedForStatus(
    targetDate: Date,
    status: AttendanceStatusValue,
    now = new Date(),
  ) {
    const today = istDay(now);
    if (targetDate > today && !ADVANCE_ALLOWED_STATUSES.has(status)) {
      throw new BadRequestException(
        'Future dates can only be pre-marked as On Leave.',
      );
    }
  }

  // ── 1. Daily Attendance Register ─────────────────────────────────────────

  async getDailyRegister(params: {
    date?: string;
    search?: string;
    status?: string;
    organizationId?: string;
    city?: string;
  }) {
    const now = new Date();
    const today = istDay(now);
    const targetDate = parseIstDateKey(params.date, now);
    const dateKey = dayKeyOf(targetDate);
    const todayKey = dayKeyOf(today);
    const monthInfo = parseIstMonthKey(dateKey.slice(0, 7), now);

    // Fetch existing attendance rows for this date (includes historical rows
    // even if a technician later switched to TASK_BASED) + pending leave count.
    const [dayRows, pendingLeaveCount] = await Promise.all([
      this.prisma.technicianAttendance.findMany({
        where: { attendanceDate: targetDate },
      }),
      this.prisma.technicianLeaveRequest.count({
        where: { status: 'PENDING' },
      }),
    ]);
    const recordByTechId = new Map(dayRows.map((r) => [r.technicianId, r]));
    const historicalTechIds = Array.from(recordByTechId.keys());

    // Pre-sign all check-in selfie photos in parallel
    const signedPhotoMap = new Map<string, string | null>();
    await Promise.all(
      dayRows
        .filter((r) => r.checkInPhotoKey)
        .map(async (r) => {
          signedPhotoMap.set(
            r.technicianId,
            await this.signCheckInPhoto(r.checkInPhotoKey),
          );
        }),
    );

    // Eligible active JOB_BASED technicians + anyone who already has a row on targetDate.
    const technicians = await this.prisma.technicianProfile.findMany({
      where: {
        OR: [
          {
            workforceMode: 'JOB_BASED',
            onboardingStatus: 'APPROVED',
            user: { isActive: true },
          },
          ...(historicalTechIds.length > 0
            ? [{ id: { in: historicalTechIds } }]
            : []),
        ],
      },
      select: {
        id: true,
        fullName: true,
        profilePhoto: true,
        currentCity: true,
        pinCode: true,
        rating: true,
        experienceYears: true,
        workforceMode: true,
        isOnline: true,
        lastLocationUpdatedAt: true,
        user: { select: { phone: true, isActive: true } },
        b2bAssignments: {
          where: { status: 'ACTIVE' },
          orderBy: { effectiveFrom: 'asc' },
          select: {
            id: true,
            coveredPinCodes: true,
            organization: {
              select: { id: true, displayName: true, internalCode: true },
            },
          },
        },
      },
      orderBy: [{ fullName: 'asc' }, { id: 'asc' }],
    });

    const techIds = technicians.map((t) => t.id);

    // Parallel enrichment:
    //  a) Field activity on targetDate (B2B work orders started/completed, open jobs, day reports)
    //  b) Monthly attendance records for quick reliability + streak badge
    //  c) 7-day strip summary ending at min(today, max(today, targetDate))
    const { start: dayStartUtc, endExclusive: dayEndUtc } =
      istDateUtcBounds(targetDate);

    const stripEnd = targetDate > today ? targetDate : today;
    const stripStart = addDaysUtc(stripEnd, -6);

    const [
      jobsTouchedDay,
      openJobsGrouped,
      dayRemarks,
      missedRemarksGrouped,
      monthRecords,
      stripRecords,
    ] = techIds.length
      ? await Promise.all([
          this.prisma.b2bWorkOrder.findMany({
            where: {
              assignedTechnicianId: { in: techIds },
              OR: [
                { startedAt: { gte: dayStartUtc, lt: dayEndUtc } },
                { completedAt: { gte: dayStartUtc, lt: dayEndUtc } },
              ],
            },
            select: {
              assignedTechnicianId: true,
              startedAt: true,
              completedAt: true,
            },
          }),
          this.prisma.b2bWorkOrder.groupBy({
            by: ['assignedTechnicianId'],
            where: {
              assignedTechnicianId: { in: techIds },
              status: { in: ['ASSIGNED', 'IN_PROGRESS'] },
            },
            _count: { id: true },
          }),
          this.prisma.b2bJobRemark.findMany({
            where: {
              technicianId: { in: techIds },
              workDate: targetDate,
              status: { not: 'MISSED' },
            },
            select: {
              technicianId: true,
              visitedSite: true,
              submittedAt: true,
            },
          }),
          this.prisma.b2bJobRemark.groupBy({
            by: ['technicianId'],
            where: {
              technicianId: { in: techIds },
              status: 'MISSED',
            },
            _count: { id: true },
          }),
          this.prisma.technicianAttendance.findMany({
            where: {
              technicianId: { in: techIds },
              attendanceDate: {
                gte: monthInfo.startDate,
                lte: monthInfo.endDate,
              },
            },
            select: {
              technicianId: true,
              attendanceDate: true,
              status: true,
              workHours: true,
            },
            orderBy: { attendanceDate: 'asc' },
          }),
          this.prisma.technicianAttendance.findMany({
            where: {
              technicianId: { in: techIds },
              attendanceDate: { gte: stripStart, lte: stripEnd },
            },
            select: {
              attendanceDate: true,
              status: true,
            },
          }),
        ])
      : [[], [], [], [], [], []];

    // Index field signals per technician
    const startedCount = new Map<string, number>();
    const completedCount = new Map<string, number>();
    const earliestStart = new Map<string, Date>();
    for (const j of jobsTouchedDay) {
      const tid = j.assignedTechnicianId;
      if (!tid) continue;
      if (j.startedAt && j.startedAt >= dayStartUtc && j.startedAt < dayEndUtc) {
        startedCount.set(tid, (startedCount.get(tid) ?? 0) + 1);
        const prev = earliestStart.get(tid);
        if (!prev || j.startedAt < prev) earliestStart.set(tid, j.startedAt);
      }
      if (
        j.completedAt &&
        j.completedAt >= dayStartUtc &&
        j.completedAt < dayEndUtc
      ) {
        completedCount.set(tid, (completedCount.get(tid) ?? 0) + 1);
      }
    }

    const openJobsMap = new Map<string, number>();
    for (const g of openJobsGrouped) {
      if (g.assignedTechnicianId) {
        openJobsMap.set(g.assignedTechnicianId, g._count.id);
      }
    }

    const remarksCount = new Map<string, number>();
    const visitedSiteSet = new Set<string>();
    const earliestRemark = new Map<string, Date>();
    for (const r of dayRemarks) {
      if (!r.technicianId) continue;
      remarksCount.set(r.technicianId, (remarksCount.get(r.technicianId) ?? 0) + 1);
      if (r.visitedSite) visitedSiteSet.add(r.technicianId);
      if (r.submittedAt) {
        const prev = earliestRemark.get(r.technicianId);
        if (!prev || r.submittedAt < prev) earliestRemark.set(r.technicianId, r.submittedAt);
      }
    }

    const missedMap = new Map<string, number>();
    for (const m of missedRemarksGrouped) {
      if (m.technicianId) missedMap.set(m.technicianId, m._count.id);
    }

    const monthByTech = new Map<
      string,
      Array<{ dateKey: string; status: TechnicianAttendanceStatus; workHours: number | null }>
    >();
    for (const r of monthRecords) {
      const arr = monthByTech.get(r.technicianId) ?? [];
      arr.push({
        dateKey: dayKeyOf(r.attendanceDate),
        status: r.status,
        workHours: r.workHours,
      });
      monthByTech.set(r.technicianId, arr);
    }

    // Build filter facets across the full job-based pool
    const orgMap = new Map<
      string,
      { id: string; displayName: string; internalCode: string }
    >();
    const citySet = new Set<string>();

    const allEnriched = technicians.map((t) => {
      const organizations = t.b2bAssignments.map((a) => {
        orgMap.set(a.organization.id, a.organization);
        return {
          id: a.organization.id,
          displayName: a.organization.displayName,
          internalCode: a.organization.internalCode,
          coveredPinCodes: a.coveredPinCodes,
        };
      });
      if (t.currentCity?.trim()) citySet.add(t.currentCity.trim());

      const rec = recordByTechId.get(t.id) ?? null;
      const jobsStartedToday = startedCount.get(t.id) ?? 0;
      const jobsCompletedToday = completedCount.get(t.id) ?? 0;
      const dayReportsFiledToday = remarksCount.get(t.id) ?? 0;
      const visitedSiteToday = visitedSiteSet.has(t.id);
      const activeOpenJobs = openJobsMap.get(t.id) ?? 0;
      const missedDayReports = missedMap.get(t.id) ?? 0;

      const firstStartDt = earliestStart.get(t.id) ?? null;
      const firstActivityTime = firstStartDt
        ? formatIstTimeHHmm(firstStartDt)
        : earliestRemark.get(t.id)
          ? formatIstTimeHHmm(earliestRemark.get(t.id)!)
          : null;

      const hasFieldActivity =
        jobsStartedToday > 0 ||
        jobsCompletedToday > 0 ||
        dayReportsFiledToday > 0;

      let suggestedStatus: AttendanceStatusValue | null = null;
      let suggestedReason: string | null = null;
      if (!rec && targetDate <= today && hasFieldActivity) {
        suggestedStatus = 'PRESENT';
        if (jobsStartedToday > 0 && firstStartDt) {
          suggestedReason = `Started ${jobsStartedToday} job${jobsStartedToday > 1 ? 's' : ''} (${formatIstTimeHHmm(firstStartDt)} IST)`;
        } else if (jobsCompletedToday > 0) {
          suggestedReason = `Completed ${jobsCompletedToday} B2B job${jobsCompletedToday > 1 ? 's' : ''}`;
        } else if (visitedSiteToday) {
          suggestedReason = 'Filed site-visit day report';
        } else {
          suggestedReason = `Filed ${dayReportsFiledToday} day report${dayReportsFiledToday > 1 ? 's' : ''}`;
        }
      }

      const techMonthRecs = monthByTech.get(t.id) ?? [];
      const monthSummary = summarizeAttendanceRecords(techMonthRecs);
      const streaks = computeAttendanceStreaks(techMonthRecs);

      return {
        technicianId: t.id,
        fullName: t.fullName?.trim() || 'Unnamed Technician',
        phone: t.user?.phone ?? null,
        profilePhoto: t.profilePhoto ?? null,
        currentCity: t.currentCity ?? null,
        pinCode: t.pinCode ?? null,
        rating: t.rating != null ? Number(t.rating) : null,
        experienceYears: t.experienceYears ?? null,
        workforceMode: t.workforceMode as 'JOB_BASED' | 'TASK_BASED',
        isOnline: t.isOnline,
        lastLocationUpdatedAt: t.lastLocationUpdatedAt?.toISOString() ?? null,
        organizations,
        attendance: rec
          ? {
              id: rec.id,
              status: rec.status,
              checkInTime: rec.checkInTime,
              checkOutTime: rec.checkOutTime,
              workHours: rec.workHours,
              notes: rec.notes,
              checkInPhotoUrl: signedPhotoMap.get(t.id) ?? null,
              checkInAt: rec.checkInAt?.toISOString() ?? null,
              autoOfflineAt: rec.autoOfflineAt?.toISOString() ?? null,
              lateMinutes: rec.lateMinutes ?? null,
              source: rec.source ?? 'ADMIN',
              isManualOverride: Boolean(rec.isManualOverride),
              markedByAdminName: rec.markedByAdminName,
              updatedByAdminName: rec.updatedByAdminName,
              createdAt: rec.createdAt.toISOString(),
              updatedAt: rec.updatedAt.toISOString(),
            }
          : null,
        fieldActivity: {
          hasActivity: hasFieldActivity,
          jobsStartedToday,
          jobsCompletedToday,
          dayReportsFiledToday,
          visitedSiteToday,
          activeOpenJobs,
          missedDayReports,
          firstActivityTime,
        },
        suggestion: suggestedStatus
          ? {
              status: suggestedStatus,
              reason: suggestedReason!,
              suggestedCheckInTime: firstActivityTime,
            }
          : null,
        monthSnapshot: {
          month: monthInfo.month,
          presentDays: monthSummary.presentDays,
          lateDays: monthSummary.lateDays,
          halfDays: monthSummary.halfDays,
          absentDays: monthSummary.absentDays,
          onLeaveDays: monthSummary.onLeaveDays,
          effectiveDays: monthSummary.effectiveDays,
          attendanceRate: monthSummary.attendanceRate,
          currentStreak: streaks.currentStreak,
        },
      };
    });

    // Summary KPIs over the full day roster (before search/status filtering,
    // or filtered by org/city if those structural filters are selected).
    const orgFilter = params.organizationId?.trim() || '';
    const cityFilter = params.city?.trim().toLowerCase() || '';
    const statusFilter = params.status?.trim().toUpperCase() || '';
    const searchFilter = params.search?.trim().toLowerCase() || '';

    const scopedPool = allEnriched.filter((item) => {
      if (orgFilter && !item.organizations.some((o) => o.id === orgFilter)) {
        return false;
      }
      if (cityFilter && (item.currentCity || '').toLowerCase() !== cityFilter) {
        return false;
      }
      return true;
    });

    let markedCount = 0;
    let unmarkedCount = 0;
    let presentCount = 0;
    let lateCount = 0;
    let halfDayCount = 0;
    let absentCount = 0;
    let onLeaveCount = 0;
    let weekOffCount = 0;
    let activeInFieldCount = 0;
    let suggestedPresentCount = 0;

    for (const item of scopedPool) {
      if (item.fieldActivity.hasActivity) activeInFieldCount += 1;
      if (item.suggestion?.status === 'PRESENT') suggestedPresentCount += 1;
      const st = item.attendance?.status;
      if (!st) {
        unmarkedCount += 1;
        continue;
      }
      markedCount += 1;
      switch (st) {
        case 'PRESENT':
          presentCount += 1;
          break;
        case 'LATE':
          lateCount += 1;
          break;
        case 'HALF_DAY':
          halfDayCount += 1;
          break;
        case 'ABSENT':
          absentCount += 1;
          break;
        case 'ON_LEAVE':
          onLeaveCount += 1;
          break;
        case 'WEEK_OFF':
          weekOffCount += 1;
          break;
      }
    }

    const workingMarked =
      presentCount + lateCount + halfDayCount + absentCount + onLeaveCount;
    const effectiveToday = presentCount + lateCount + halfDayCount * 0.5;
    const attendanceRate =
      workingMarked > 0
        ? Math.round((effectiveToday / workingMarked) * 1000) / 10
        : null;
    const completionRate =
      scopedPool.length > 0
        ? Math.round((markedCount / scopedPool.length) * 1000) / 10
        : 0;

    // Apply status + search filter for displayed rows
    const filteredTechnicians = scopedPool.filter((item) => {
      if (statusFilter && statusFilter !== 'ALL') {
        if (statusFilter === 'UNMARKED') {
          if (item.attendance !== null) return false;
        } else if (item.attendance?.status !== statusFilter) {
          return false;
        }
      }
      if (searchFilter) {
        const hay = [
          item.fullName,
          item.phone ?? '',
          item.currentCity ?? '',
          item.pinCode ?? '',
          ...item.organizations.map((o) => `${o.displayName} ${o.internalCode}`),
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(searchFilter)) return false;
      }
      return true;
    });

    // Build 7-day strip summary
    const stripByDate = new Map<
      string,
      { marked: number; attended: number }
    >();
    for (const r of stripRecords) {
      const k = dayKeyOf(r.attendanceDate);
      const bucket = stripByDate.get(k) ?? { marked: 0, attended: 0 };
      bucket.marked += 1;
      if (ATTENDED_STATUSES.has(r.status as AttendanceStatusValue)) {
        bucket.attended += 1;
      }
      stripByDate.set(k, bucket);
    }

    const totalPoolSize = technicians.length;
    const recentDays = Array.from({ length: 7 }, (_, i) => {
      const d = addDaysUtc(stripStart, i);
      const k = dayKeyOf(d);
      const b = stripByDate.get(k) ?? { marked: 0, attended: 0 };
      return {
        date: k,
        dayOfMonth: d.getUTCDate(),
        weekday: WEEKDAYS[d.getUTCDay()],
        monthShort: MONTHS_SHORT[d.getUTCMonth()],
        isToday: k === todayKey,
        isSelected: k === dateKey,
        isFuture: d > today,
        markedCount: b.marked,
        attendedCount: b.attended,
        totalTechnicians: totalPoolSize,
      };
    });

    return {
      date: dateKey,
      today: todayKey,
      isToday: dateKey === todayKey,
      isFuture: targetDate > today,
      weekday: WEEKDAYS[targetDate.getUTCDay()],
      summary: {
        totalTechnicians: scopedPool.length,
        markedCount,
        unmarkedCount,
        presentCount,
        lateCount,
        halfDayCount,
        absentCount,
        onLeaveCount,
        weekOffCount,
        attendanceRate,
        completionRate,
        activeInFieldCount,
        suggestedPresentCount,
        pendingLeaveCount,
      },
      recentDays,
      filters: {
        organizations: Array.from(orgMap.values()).sort((a, b) =>
          a.displayName.localeCompare(b.displayName),
        ),
        cities: Array.from(citySet).sort((a, b) => a.localeCompare(b)),
      },
      technicians: filteredTechnicians,
    };
  }

  // ── 2. Mark / Update Single Attendance ───────────────────────────────────

  async markAttendance(dto: MarkTechnicianAttendanceDto, adminId: string) {
    const targetDate = parseIstDateKey(dto.date);
    const dateKey = dayKeyOf(targetDate);
    this.assertDateAllowedForStatus(targetDate, dto.status);

    const tech = await this.prisma.technicianProfile.findUnique({
      where: { id: dto.technicianId },
      select: {
        id: true,
        userId: true,
        fullName: true,
        onboardingStatus: true,
        workforceMode: true,
        user: { select: { isActive: true } },
      },
    });
    if (!tech) throw new NotFoundException('Technician not found.');

    const existing = await this.prisma.technicianAttendance.findUnique({
      where: {
        technicianId_attendanceDate: {
          technicianId: tech.id,
          attendanceDate: targetDate,
        },
      },
      select: {
        id: true,
        status: true,
        checkInTime: true,
        checkOutTime: true,
        workHours: true,
        notes: true,
      },
    });

    // Only JOB_BASED active approved technicians can get new attendance rows;
    // existing historical rows remain editable by admins.
    if (!existing) {
      if (tech.workforceMode !== 'JOB_BASED') {
        throw new BadRequestException(
          `${tech.fullName || 'This technician'} is not in JOB_BASED mode. Switch them to Job-based first.`,
        );
      }
      if (tech.onboardingStatus !== 'APPROVED') {
        throw new BadRequestException(
          `${tech.fullName || 'This technician'} is not approved.`,
        );
      }
      if (!tech.user?.isActive) {
        throw new BadRequestException(
          `${tech.fullName || 'This technician'}'s account is inactive.`,
        );
      }
    }

    const shift = normalizeShiftFields({
      status: dto.status,
      checkInTime:
        dto.checkInTime !== undefined ? dto.checkInTime : existing?.checkInTime ?? undefined,
      checkOutTime:
        dto.checkOutTime !== undefined ? dto.checkOutTime : existing?.checkOutTime ?? undefined,
      workHours:
        dto.workHours !== undefined ? dto.workHours : existing?.workHours ?? undefined,
    });
    const notes = dto.notes !== undefined ? cleanNotes(dto.notes) : existing?.notes ?? null;
    const adminName = await this.resolveAdminName(adminId);

    let saved;
    const manualLateUpdate =
      dto.status === 'PRESENT'
        ? { lateMinutes: 0 }
        : dto.status === 'ON_LEAVE'
          ? { lateMinutes: null }
          : {};
    if (existing) {
      saved = await this.prisma.technicianAttendance.update({
        where: { id: existing.id },
        data: {
          status: dto.status as TechnicianAttendanceStatus,
          checkInTime: shift.checkInTime,
          checkOutTime: shift.checkOutTime,
          workHours: shift.workHours,
          notes,
          ...manualLateUpdate,
          source: 'ADMIN',
          isManualOverride: true,
          updatedByAdminId: adminId,
          updatedByAdminName: adminName,
        },
      });
    } else {
      try {
        saved = await this.prisma.technicianAttendance.create({
          data: {
            technicianId: tech.id,
            attendanceDate: targetDate,
            status: dto.status as TechnicianAttendanceStatus,
            checkInTime: shift.checkInTime,
            checkOutTime: shift.checkOutTime,
            workHours: shift.workHours,
            notes,
            ...manualLateUpdate,
            source: 'ADMIN',
            isManualOverride: true,
            markedByAdminId: adminId,
            markedByAdminName: adminName,
          },
        });
      } catch (err: any) {
        if (err?.code === 'P2002') {
          const raceRow = await this.prisma.technicianAttendance.findUnique({
            where: {
              technicianId_attendanceDate: {
                technicianId: tech.id,
                attendanceDate: targetDate,
              },
            },
            select: { id: true },
          });
          if (!raceRow) throw err;
          saved = await this.prisma.technicianAttendance.update({
            where: { id: raceRow.id },
            data: {
              status: dto.status as TechnicianAttendanceStatus,
              checkInTime: shift.checkInTime,
              checkOutTime: shift.checkOutTime,
              workHours: shift.workHours,
              notes,
              ...manualLateUpdate,
              source: 'ADMIN',
              isManualOverride: true,
              updatedByAdminId: adminId,
              updatedByAdminName: adminName,
            },
          });
        } else {
          throw err;
        }
      }
    }

    // If admin manually marks ON_LEAVE for today, take technician offline & notify live clients.
    const todayIst = istDay(new Date());
    if (dto.status === 'ON_LEAVE' && targetDate.getTime() === todayIst.getTime()) {
      await this.prisma.technicianProfile.update({
        where: { id: tech.id },
        data: { isOnline: false },
      });
      await this.invalidateTechCaches(tech.userId, tech.id);
      this.realtimeService?.emitToRooms(
        [`technician:${tech.id}`, `technician:${tech.userId}`],
        'technician:status_updated',
        {
          technicianId: tech.id,
          userId: tech.userId,
          isOnline: false,
          attendanceStatus: 'ON_LEAVE',
          reason: 'ON_LEAVE',
          updatedAt: new Date().toISOString(),
        },
      );
    }

    void this.audit.log({
      userId: adminId,
      action: 'TECHNICIAN_ATTENDANCE_MARKED',
      resourceType: 'TECHNICIAN_ATTENDANCE',
      resourceId: saved.id,
      details: {
        technicianId: tech.id,
        technicianName: tech.fullName,
        date: dateKey,
        previousStatus: existing?.status ?? null,
        status: dto.status,
        checkInTime: shift.checkInTime,
        checkOutTime: shift.checkOutTime,
        workHours: shift.workHours,
        notes,
      },
    });

    return {
      id: saved.id,
      technicianId: saved.technicianId,
      date: dateKey,
      status: saved.status as AttendanceStatusValue,
      checkInTime: saved.checkInTime,
      checkOutTime: saved.checkOutTime,
      workHours: saved.workHours,
      notes: saved.notes,
      markedByAdminName: saved.markedByAdminName,
      updatedByAdminName: saved.updatedByAdminName,
      createdAt: saved.createdAt.toISOString(),
      updatedAt: saved.updatedAt.toISOString(),
    };
  }

  // ── 3. Clear / Unmark Attendance ─────────────────────────────────────────

  async clearAttendance(technicianId: string, date: string, adminId: string) {
    const targetDate = parseIstDateKey(date);
    const dateKey = dayKeyOf(targetDate);

    const existing = await this.prisma.technicianAttendance.findUnique({
      where: {
        technicianId_attendanceDate: {
          technicianId,
          attendanceDate: targetDate,
        },
      },
      select: {
        id: true,
        status: true,
        technicianId: true,
        checkInPhotoKey: true,
        technician: { select: { userId: true } },
      },
    });

    if (!existing) {
      return { cleared: false, technicianId, date: dateKey };
    }

    await this.prisma.technicianAttendance.delete({
      where: { id: existing.id },
    });

    if (existing.checkInPhotoKey && this.storageProvider) {
      await this.storageProvider.delete(existing.checkInPhotoKey).catch(() => null);
    }
    if (existing.technician?.userId) {
      await this.invalidateTechCaches(existing.technician.userId, technicianId);
    }

    void this.audit.log({
      userId: adminId,
      action: 'TECHNICIAN_ATTENDANCE_CLEARED',
      resourceType: 'TECHNICIAN_ATTENDANCE',
      resourceId: existing.id,
      details: {
        technicianId,
        date: dateKey,
        previousStatus: existing.status,
      },
    });

    return { cleared: true, technicianId, date: dateKey };
  }

  // ── 4. Bulk Mark Attendance ──────────────────────────────────────────────

  async bulkMarkAttendance(
    dto: BulkMarkTechnicianAttendanceDto,
    adminId: string,
  ) {
    const targetDate = parseIstDateKey(dto.date);
    const dateKey = dayKeyOf(targetDate);
    this.assertDateAllowedForStatus(targetDate, dto.status);

    const shift = normalizeShiftFields({
      status: dto.status,
      checkInTime: dto.checkInTime,
      checkOutTime: dto.checkOutTime,
    });
    const notes = cleanNotes(dto.notes);
    const adminName = await this.resolveAdminName(adminId);

    const explicitIds = dto.technicianIds?.length
      ? Array.from(new Set(dto.technicianIds.map((id) => id.trim()).filter(Boolean)))
      : null;

    const eligibleTechs = await this.prisma.technicianProfile.findMany({
      where: {
        workforceMode: 'JOB_BASED',
        onboardingStatus: 'APPROVED',
        user: { isActive: true },
        ...(explicitIds ? { id: { in: explicitIds } } : {}),
      },
      select: { id: true },
    });

    const eligibleIds = eligibleTechs.map((t) => t.id);
    if (eligibleIds.length === 0) {
      return {
        date: dateKey,
        status: dto.status,
        markedCount: 0,
        skippedCount: explicitIds ? explicitIds.length : 0,
        technicianIds: [],
      };
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const existingRows = await tx.technicianAttendance.findMany({
        where: {
          technicianId: { in: eligibleIds },
          attendanceDate: targetDate,
        },
        select: { id: true, technicianId: true },
      });
      const existingMap = new Map(existingRows.map((r) => [r.technicianId, r.id]));

      const updatedIds: string[] = [];
      let skippedCount = 0;

      for (const tid of eligibleIds) {
        const existingId = existingMap.get(tid);
        if (existingId && dto.onlyUnmarked) {
          skippedCount += 1;
          continue;
        }
        if (existingId) {
          await tx.technicianAttendance.update({
            where: { id: existingId },
            data: {
              status: dto.status as TechnicianAttendanceStatus,
              checkInTime: shift.checkInTime,
              checkOutTime: shift.checkOutTime,
              workHours: shift.workHours,
              ...(notes !== null ? { notes } : {}),
              source: 'ADMIN',
              isManualOverride: true,
              updatedByAdminId: adminId,
              updatedByAdminName: adminName,
            },
          });
        } else {
          await tx.technicianAttendance.create({
            data: {
              technicianId: tid,
              attendanceDate: targetDate,
              status: dto.status as TechnicianAttendanceStatus,
              checkInTime: shift.checkInTime,
              checkOutTime: shift.checkOutTime,
              workHours: shift.workHours,
              notes,
              source: 'ADMIN',
              isManualOverride: true,
              markedByAdminId: adminId,
              markedByAdminName: adminName,
            },
          });
        }
        updatedIds.push(tid);
      }

      return { updatedIds, skippedCount };
    });

    if (result.updatedIds.length > 0) {
      const todayIst = istDay(new Date());
      if (dto.status === 'ON_LEAVE' && targetDate.getTime() === todayIst.getTime()) {
        await this.prisma.technicianProfile.updateMany({
          where: { id: { in: result.updatedIds }, isOnline: true },
          data: { isOnline: false },
        });
        const affected = await this.prisma.technicianProfile.findMany({
          where: { id: { in: result.updatedIds } },
          select: { id: true, userId: true },
        });
        await Promise.allSettled(
          affected.map(async (t) => {
            await this.invalidateTechCaches(t.userId, t.id);
            this.realtimeService?.emitToRooms(
              [`technician:${t.id}`, `technician:${t.userId}`],
              'technician:status_updated',
              {
                technicianId: t.id,
                userId: t.userId,
                isOnline: false,
                attendanceStatus: 'ON_LEAVE',
                reason: 'ON_LEAVE',
                updatedAt: new Date().toISOString(),
              },
            );
          }),
        );
      }

      void this.audit.log({
        userId: adminId,
        action: 'TECHNICIAN_ATTENDANCE_BULK_MARKED',
        resourceType: 'TECHNICIAN_ATTENDANCE',
        resourceId: dateKey,
        details: {
          date: dateKey,
          status: dto.status,
          onlyUnmarked: Boolean(dto.onlyUnmarked),
          markedCount: result.updatedIds.length,
          skippedCount: result.skippedCount,
          technicianIds: result.updatedIds,
        },
      });
    }

    return {
      date: dateKey,
      status: dto.status,
      markedCount: result.updatedIds.length,
      skippedCount: result.skippedCount,
      technicianIds: result.updatedIds,
    };
  }

  // ── 5. Monthly Overview & Leaderboard ────────────────────────────────────

  async getMonthlyOverview(params: {
    month?: string;
    organizationId?: string;
    city?: string;
  }) {
    const now = new Date();
    const today = istDay(now);
    const monthInfo = parseIstMonthKey(params.month, now);
    const { start: monthStartUtc } = istDateUtcBounds(monthInfo.startDate);
    const { endExclusive: monthEndUtc } = istDateUtcBounds(monthInfo.endDate);

    // Fetch all attendance rows in the requested month
    const monthRecords = await this.prisma.technicianAttendance.findMany({
      where: {
        attendanceDate: { gte: monthInfo.startDate, lte: monthInfo.endDate },
      },
      orderBy: { attendanceDate: 'asc' },
    });

    const historicalTechIds = Array.from(
      new Set(monthRecords.map((r) => r.technicianId)),
    );

    const technicians = await this.prisma.technicianProfile.findMany({
      where: {
        OR: [
          {
            workforceMode: 'JOB_BASED',
            onboardingStatus: 'APPROVED',
            user: { isActive: true },
          },
          ...(historicalTechIds.length > 0
            ? [{ id: { in: historicalTechIds } }]
            : []),
        ],
      },
      select: {
        id: true,
        fullName: true,
        profilePhoto: true,
        currentCity: true,
        pinCode: true,
        rating: true,
        workforceMode: true,
        isOnline: true,
        user: { select: { phone: true } },
        b2bAssignments: {
          where: { status: 'ACTIVE' },
          select: {
            organization: {
              select: { id: true, displayName: true, internalCode: true },
            },
          },
        },
      },
      orderBy: [{ fullName: 'asc' }, { id: 'asc' }],
    });

    const orgFilter = params.organizationId?.trim() || '';
    const cityFilter = params.city?.trim().toLowerCase() || '';

    const orgFacet = new Map<
      string,
      { id: string; displayName: string; internalCode: string }
    >();
    const cityFacet = new Set<string>();

    const scopedTechs = technicians.filter((t) => {
      for (const a of t.b2bAssignments) {
        orgFacet.set(a.organization.id, a.organization);
      }
      if (t.currentCity?.trim()) cityFacet.add(t.currentCity.trim());

      if (
        orgFilter &&
        !t.b2bAssignments.some((a) => a.organization.id === orgFilter)
      ) {
        return false;
      }
      if (cityFilter && (t.currentCity || '').toLowerCase() !== cityFilter) {
        return false;
      }
      return true;
    });

    const scopedIds = scopedTechs.map((t) => t.id);
    const scopedIdSet = new Set(scopedIds);

    // Count B2B jobs completed in this month & overdue day reports per technician
    const [completedJobsGrouped, missedRemarksGrouped] = scopedIds.length
      ? await Promise.all([
          this.prisma.b2bWorkOrder.groupBy({
            by: ['assignedTechnicianId'],
            where: {
              assignedTechnicianId: { in: scopedIds },
              completedAt: { gte: monthStartUtc, lt: monthEndUtc },
            },
            _count: { id: true },
          }),
          this.prisma.b2bJobRemark.groupBy({
            by: ['technicianId'],
            where: {
              technicianId: { in: scopedIds },
              status: 'MISSED',
            },
            _count: { id: true },
          }),
        ])
      : [[], []];

    const completedMap = new Map<string, number>();
    for (const g of completedJobsGrouped) {
      if (g.assignedTechnicianId) completedMap.set(g.assignedTechnicianId, g._count.id);
    }
    const missedMap = new Map<string, number>();
    for (const g of missedRemarksGrouped) {
      if (g.technicianId) missedMap.set(g.technicianId, g._count.id);
    }

    // Group records by technician and by date
    const recordsByTech = new Map<
      string,
      Array<{ dateKey: string; status: TechnicianAttendanceStatus; workHours: number | null }>
    >();
    const recordsByDate = new Map<string, TechnicianAttendanceStatus[]>();

    for (const r of monthRecords) {
      if (!scopedIdSet.has(r.technicianId)) continue;
      const dKey = dayKeyOf(r.attendanceDate);
      const st = r.status;

      const tArr = recordsByTech.get(r.technicianId) ?? [];
      tArr.push({ dateKey: dKey, status: st, workHours: r.workHours });
      recordsByTech.set(r.technicianId, tArr);

      const dArr = recordsByDate.get(dKey) ?? [];
      dArr.push(st);
      recordsByDate.set(dKey, dArr);
    }

    const elapsedDays =
      monthInfo.startDate > today
        ? 0
        : monthInfo.endDate < today
          ? monthInfo.daysInMonth
          : today.getUTCDate();

    const dailyTrend = Array.from({ length: monthInfo.daysInMonth }, (_, i) => {
      const d = new Date(Date.UTC(monthInfo.year, monthInfo.monthIndex, i + 1));
      const dKey = dayKeyOf(d);
      const statuses = recordsByDate.get(dKey) ?? [];
      let present = 0;
      let late = 0;
      let halfDay = 0;
      let absent = 0;
      let onLeave = 0;
      let weekOff = 0;
      for (const s of statuses) {
        if (s === 'PRESENT') present += 1;
        else if (s === 'LATE') late += 1;
        else if (s === 'HALF_DAY') halfDay += 1;
        else if (s === 'ABSENT') absent += 1;
        else if (s === 'ON_LEAVE') onLeave += 1;
        else if (s === 'WEEK_OFF') weekOff += 1;
      }
      const marked = present + late + halfDay + absent + onLeave + weekOff;
      const workingMarked = present + late + halfDay + absent + onLeave;
      const effective = present + late + halfDay * 0.5;
      return {
        date: dKey,
        dayOfMonth: i + 1,
        weekday: WEEKDAYS[d.getUTCDay()],
        isFuture: d > today,
        isToday: dKey === dayKeyOf(today),
        present,
        late,
        halfDay,
        absent,
        onLeave,
        weekOff,
        unmarked: Math.max(0, scopedTechs.length - marked),
        attendanceRate:
          workingMarked > 0
            ? Math.round((effective / workingMarked) * 1000) / 10
            : null,
      };
    });

    let totalPresentDays = 0;
    let totalLateDays = 0;
    let totalHalfDays = 0;
    let totalAbsentDays = 0;
    let totalLeaveDays = 0;
    let totalWeekOffDays = 0;
    let totalEffectiveDays = 0;
    let totalWorkingMarked = 0;
    let totalMarkedEntries = 0;
    let perfectAttendanceCount = 0;

    const leaderboard = scopedTechs
      .map((t) => {
        const recs = recordsByTech.get(t.id) ?? [];
        const s = summarizeAttendanceRecords(recs);
        const streaks = computeAttendanceStreaks(recs);
        totalPresentDays += s.presentDays;
        totalLateDays += s.lateDays;
        totalHalfDays += s.halfDays;
        totalAbsentDays += s.absentDays;
        totalLeaveDays += s.onLeaveDays;
        totalWeekOffDays += s.weekOffDays;
        totalEffectiveDays += s.effectiveDays;
        totalWorkingMarked += s.workingDaysMarked;
        totalMarkedEntries += s.markedDays;
        if (
          s.workingDaysMarked > 0 &&
          s.absentDays === 0 &&
          s.onLeaveDays === 0 &&
          s.halfDays === 0
        ) {
          perfectAttendanceCount += 1;
        }

        return {
          technicianId: t.id,
          fullName: t.fullName?.trim() || 'Unnamed Technician',
          phone: t.user?.phone ?? null,
          profilePhoto: t.profilePhoto ?? null,
          currentCity: t.currentCity ?? null,
          pinCode: t.pinCode ?? null,
          workforceMode: t.workforceMode as 'JOB_BASED' | 'TASK_BASED',
          isOnline: t.isOnline,
          organizations: t.b2bAssignments.map((a) => ({
            id: a.organization.id,
            displayName: a.organization.displayName,
            internalCode: a.organization.internalCode,
          })),
          ...s,
          unmarkedDays: Math.max(0, elapsedDays - s.markedDays),
          currentStreak: streaks.currentStreak,
          bestStreak: streaks.bestStreak,
          b2bJobsCompletedInMonth: completedMap.get(t.id) ?? 0,
          missedDayReports: missedMap.get(t.id) ?? 0,
        };
      })
      .sort((a, b) => {
        const ra = a.attendanceRate ?? -1;
        const rb = b.attendanceRate ?? -1;
        if (rb !== ra) return rb - ra;
        if (b.effectiveDays !== a.effectiveDays) {
          return b.effectiveDays - a.effectiveDays;
        }
        return a.fullName.localeCompare(b.fullName);
      });

    const avgAttendanceRate =
      totalWorkingMarked > 0
        ? Math.round((totalEffectiveDays / totalWorkingMarked) * 1000) / 10
        : null;

    return {
      month: monthInfo.month,
      monthLabel: `${MONTHS_SHORT[monthInfo.monthIndex]} ${monthInfo.year}`,
      daysInMonth: monthInfo.daysInMonth,
      elapsedDays,
      totals: {
        totalTechnicians: scopedTechs.length,
        avgAttendanceRate,
        totalPresentDays,
        totalLateDays,
        totalHalfDays,
        totalAbsentDays,
        totalLeaveDays,
        totalWeekOffDays,
        totalEffectiveDays: Math.round(totalEffectiveDays * 10) / 10,
        totalMarkedEntries,
        perfectAttendanceCount,
      },
      dailyTrend,
      leaderboard,
      filters: {
        organizations: Array.from(orgFacet.values()).sort((a, b) =>
          a.displayName.localeCompare(b.displayName),
        ),
        cities: Array.from(cityFacet).sort((a, b) => a.localeCompare(b)),
      },
    };
  }

  // ── 6. Individual Technician Stats & Calendar Drawer ─────────────────────

  async getTechnicianStats(technicianId: string, month?: string) {
    const now = new Date();
    const today = istDay(now);
    const todayKey = dayKeyOf(today);
    const monthInfo = parseIstMonthKey(month, now);
    const { start: monthStartUtc } = istDateUtcBounds(monthInfo.startDate);
    const { endExclusive: monthEndUtc } = istDateUtcBounds(monthInfo.endDate);

    const tech = await this.prisma.technicianProfile.findUnique({
      where: { id: technicianId },
      select: {
        id: true,
        fullName: true,
        profilePhoto: true,
        currentCity: true,
        pinCode: true,
        rating: true,
        experienceYears: true,
        workforceMode: true,
        workforceModeChangedAt: true,
        onboardingStatus: true,
        isOnline: true,
        lastLocationUpdatedAt: true,
        user: { select: { phone: true, isActive: true } },
        b2bAssignments: {
          where: { status: 'ACTIVE' },
          orderBy: { effectiveFrom: 'asc' },
          select: {
            id: true,
            coveredPinCodes: true,
            effectiveFrom: true,
            organization: {
              select: { id: true, displayName: true, internalCode: true },
            },
          },
        },
      },
    });
    if (!tech) throw new NotFoundException('Technician not found.');

    // Six-month window ending with `monthInfo`
    const sixMonthStart = new Date(
      Date.UTC(monthInfo.year, monthInfo.monthIndex - 5, 1),
    );

    const [
      allTimeRecords,
      recentRecords,
      monthJobs,
      monthRemarks,
      missedDayReports,
    ] = await Promise.all([
      this.prisma.technicianAttendance.findMany({
        where: { technicianId },
        select: {
          attendanceDate: true,
          status: true,
          workHours: true,
        },
        orderBy: { attendanceDate: 'asc' },
      }),
      this.prisma.technicianAttendance.findMany({
        where: { technicianId },
        orderBy: { attendanceDate: 'desc' },
        take: 25,
      }),
      this.prisma.b2bWorkOrder.findMany({
        where: {
          assignedTechnicianId: technicianId,
          OR: [
            { startedAt: { gte: monthStartUtc, lt: monthEndUtc } },
            { completedAt: { gte: monthStartUtc, lt: monthEndUtc } },
          ],
        },
        select: {
          id: true,
          startedAt: true,
          completedAt: true,
        },
      }),
      this.prisma.b2bJobRemark.findMany({
        where: {
          technicianId,
          workDate: { gte: monthInfo.startDate, lte: monthInfo.endDate },
          status: { not: 'MISSED' },
        },
        select: {
          workDate: true,
          visitedSite: true,
        },
      }),
      this.prisma.b2bJobRemark.count({
        where: { technicianId, status: 'MISSED' },
      }),
    ]);

    const monthRowsDetailed = await this.prisma.technicianAttendance.findMany({
      where: {
        technicianId,
        attendanceDate: { gte: monthInfo.startDate, lte: monthInfo.endDate },
      },
      orderBy: { attendanceDate: 'asc' },
    });

    const monthRowByDate = new Map(
      monthRowsDetailed.map((r) => [dayKeyOf(r.attendanceDate), r]),
    );
    const monthPhotoMap = new Map<string, string | null>();
    await Promise.all(
      monthRowsDetailed
        .filter((r) => r.checkInPhotoKey)
        .map(async (r) => {
          monthPhotoMap.set(r.id, await this.signCheckInPhoto(r.checkInPhotoKey));
        }),
    );

    // Index B2B field activity by IST date within the requested month
    const activityByDate = new Map<
      string,
      { jobsStarted: number; jobsCompleted: number; dayReports: number; visitedSite: boolean }
    >();
    const ensureAct = (k: string) => {
      let a = activityByDate.get(k);
      if (!a) {
        a = { jobsStarted: 0, jobsCompleted: 0, dayReports: 0, visitedSite: false };
        activityByDate.set(k, a);
      }
      return a;
    };

    let b2bJobsCompleted = 0;
    for (const j of monthJobs) {
      if (j.startedAt && j.startedAt >= monthStartUtc && j.startedAt < monthEndUtc) {
        ensureAct(dayKeyOf(istDay(j.startedAt))).jobsStarted += 1;
      }
      if (
        j.completedAt &&
        j.completedAt >= monthStartUtc &&
        j.completedAt < monthEndUtc
      ) {
        ensureAct(dayKeyOf(istDay(j.completedAt))).jobsCompleted += 1;
        b2bJobsCompleted += 1;
      }
    }
    for (const r of monthRemarks) {
      const a = ensureAct(dayKeyOf(r.workDate));
      a.dayReports += 1;
      if (r.visitedSite) a.visitedSite = true;
    }

    const calendar = Array.from({ length: monthInfo.daysInMonth }, (_, i) => {
      const d = new Date(Date.UTC(monthInfo.year, monthInfo.monthIndex, i + 1));
      const dKey = dayKeyOf(d);
      const rec = monthRowByDate.get(dKey) ?? null;
      const act = activityByDate.get(dKey) ?? {
        jobsStarted: 0,
        jobsCompleted: 0,
        dayReports: 0,
        visitedSite: false,
      };
      return {
        date: dKey,
        dayOfMonth: i + 1,
        weekdayIndex: d.getUTCDay(), // 0 = Sun .. 6 = Sat
        weekday: WEEKDAYS[d.getUTCDay()],
        isToday: dKey === todayKey,
        isFuture: d > today,
        record: rec
          ? {
              id: rec.id,
              status: rec.status as AttendanceStatusValue,
              checkInTime: rec.checkInTime,
              checkOutTime: rec.checkOutTime,
              workHours: rec.workHours,
              notes: rec.notes,
              checkInAt: rec.checkInAt?.toISOString() ?? null,
              lateMinutes: rec.lateMinutes ?? null,
              source: rec.source ?? 'ADMIN',
              isManualOverride: Boolean(rec.isManualOverride),
              checkInPhotoUrl: monthPhotoMap.get(rec.id) ?? null,
              markedByAdminName: rec.markedByAdminName,
              updatedByAdminName: rec.updatedByAdminName,
              updatedAt: rec.updatedAt.toISOString(),
            }
          : null,
        fieldActivity: act,
      };
    });

    const monthNormalized = monthRowsDetailed.map((r) => ({
      dateKey: dayKeyOf(r.attendanceDate),
      status: r.status as AttendanceStatusValue,
      workHours: r.workHours,
    }));
    const monthSummary = summarizeAttendanceRecords(monthNormalized);

    const allTimeNormalized = allTimeRecords.map((r) => ({
      dateKey: dayKeyOf(r.attendanceDate),
      status: r.status as AttendanceStatusValue,
      workHours: r.workHours,
    }));
    const allTimeSummary = summarizeAttendanceRecords(allTimeNormalized);
    const streaks = computeAttendanceStreaks(allTimeNormalized);

    // 6-month history
    const monthlyHistory = Array.from({ length: 6 }, (_, idx) => {
      const mDate = new Date(
        Date.UTC(sixMonthStart.getUTCFullYear(), sixMonthStart.getUTCMonth() + idx, 1),
      );
      const y = mDate.getUTCFullYear();
      const mIdx = mDate.getUTCMonth();
      const key = `${y}-${String(mIdx + 1).padStart(2, '0')}`;
      const bucket = allTimeNormalized.filter((r) => r.dateKey.startsWith(key));
      const s = summarizeAttendanceRecords(bucket);
      return {
        month: key,
        label: `${MONTHS_SHORT[mIdx]} ${String(y).slice(-2)}`,
        attendanceRate: s.attendanceRate,
        effectiveDays: s.effectiveDays,
        presentDays: s.presentDays + s.lateDays,
        halfDays: s.halfDays,
        absentDays: s.absentDays,
        onLeaveDays: s.onLeaveDays,
        markedDays: s.markedDays,
      };
    });

    const elapsedDays =
      monthInfo.startDate > today
        ? 0
        : monthInfo.endDate < today
          ? monthInfo.daysInMonth
          : today.getUTCDate();

    return {
      month: monthInfo.month,
      monthLabel: `${MONTHS_SHORT[monthInfo.monthIndex]} ${monthInfo.year}`,
      firstWeekdayIndex: monthInfo.startDate.getUTCDay(),
      daysInMonth: monthInfo.daysInMonth,
      technician: {
        id: tech.id,
        fullName: tech.fullName?.trim() || 'Unnamed Technician',
        phone: tech.user?.phone ?? null,
        isActive: tech.user?.isActive ?? false,
        profilePhoto: tech.profilePhoto ?? null,
        currentCity: tech.currentCity ?? null,
        pinCode: tech.pinCode ?? null,
        rating: tech.rating != null ? Number(tech.rating) : null,
        experienceYears: tech.experienceYears ?? null,
        workforceMode: tech.workforceMode as 'JOB_BASED' | 'TASK_BASED',
        workforceModeChangedAt:
          tech.workforceModeChangedAt?.toISOString() ?? null,
        isOnline: tech.isOnline,
        lastLocationUpdatedAt:
          tech.lastLocationUpdatedAt?.toISOString() ?? null,
        organizations: tech.b2bAssignments.map((a) => ({
          id: a.organization.id,
          displayName: a.organization.displayName,
          internalCode: a.organization.internalCode,
          coveredPinCodes: a.coveredPinCodes,
          effectiveFrom: a.effectiveFrom.toISOString(),
        })),
      },
      monthStats: {
        ...monthSummary,
        unmarkedDays: Math.max(0, elapsedDays - monthSummary.markedDays),
        b2bJobsCompleted,
        dayReportsSubmitted: monthRemarks.length,
        missedDayReports,
      },
      allTimeStats: {
        ...allTimeSummary,
        currentStreak: streaks.currentStreak,
        bestStreak: streaks.bestStreak,
        firstMarkedDate: allTimeNormalized[0]?.dateKey ?? null,
      },
      calendar,
      monthlyHistory,
      recentLogs: recentRecords.map((r) => ({
        id: r.id,
        date: dayKeyOf(r.attendanceDate),
        weekday: WEEKDAYS[r.attendanceDate.getUTCDay()],
        status: r.status as AttendanceStatusValue,
        checkInTime: r.checkInTime,
        checkOutTime: r.checkOutTime,
        workHours: r.workHours,
        notes: r.notes,
        markedByAdminName: r.markedByAdminName,
        updatedByAdminName: r.updatedByAdminName,
        updatedAt: r.updatedAt.toISOString(),
      })),
    };
  }
}

export { ATTENDANCE_STATUSES };
