import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  TechnicianAttendanceStatus,
} from '../../../generated/prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditLogService } from '../../admin/services/audit-log.service';
import { dayKeyOf, istDay } from './b2b-day-report.service';
import {
  ATTENDANCE_STATUSES,
  AttendanceStatusValue,
  BulkMarkTechnicianAttendanceDto,
  MarkTechnicianAttendanceDto,
} from '../dto/b2b-attendance.dto';

const DAY_MS = 86_400_000;
const IST_OFFSET_MS = 330 * 60_000;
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
export class B2bAttendanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditLogService,
  ) {}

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
    // even if a technician later switched to TASK_BASED).
    const dayRows = await this.prisma.technicianAttendance.findMany({
      where: { attendanceDate: targetDate },
    });
    const recordByTechId = new Map(dayRows.map((r) => [r.technicianId, r]));
    const historicalTechIds = Array.from(recordByTechId.keys());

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
      select: { id: true, status: true },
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
      checkInTime: dto.checkInTime,
      checkOutTime: dto.checkOutTime,
      workHours: dto.workHours,
    });
    const notes = cleanNotes(dto.notes);
    const adminName = await this.resolveAdminName(adminId);

    let saved;
    if (existing) {
      saved = await this.prisma.technicianAttendance.update({
        where: { id: existing.id },
        data: {
          status: dto.status as TechnicianAttendanceStatus,
          checkInTime: shift.checkInTime,
          checkOutTime: shift.checkOutTime,
          workHours: shift.workHours,
          notes,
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
              updatedByAdminId: adminId,
              updatedByAdminName: adminName,
            },
          });
        } else {
          throw err;
        }
      }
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
      select: { id: true, status: true, technicianId: true },
    });

    if (!existing) {
      return { cleared: false, technicianId, date: dateKey };
    }

    await this.prisma.technicianAttendance.delete({
      where: { id: existing.id },
    });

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
