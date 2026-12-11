import { BadRequestException, NotFoundException } from '@nestjs/common';
import {
  B2bAttendanceService,
  computeAttendanceStreaks,
  effectiveDayWeight,
  formatIstTimeHHmm,
  istDateUtcBounds,
  normalizeShiftFields,
  parseIstDateKey,
  parseIstMonthKey,
  summarizeAttendanceRecords,
} from './services/b2b-attendance.service';

describe('Job-Based Technician Attendance', () => {
  describe('Pure IST date, shift, rate & streak helpers', () => {
    it('parses IST calendar dates and rejects invalid dates like Feb 30', () => {
      const d = parseIstDateKey('2026-12-11');
      expect(d.toISOString()).toBe('2026-12-11T00:00:00.000Z');
      expect(() => parseIstDateKey('2026-02-30')).toThrow(BadRequestException);
      expect(() => parseIstDateKey('11-12-2026')).toThrow(BadRequestException);

      // 2026-12-10T20:00:00Z is 2026-12-11 01:30 IST -> defaults to 2026-12-11
      const earlyIst = parseIstDateKey(undefined, new Date('2026-12-10T20:00:00Z'));
      expect(earlyIst.toISOString()).toBe('2026-12-11T00:00:00.000Z');
      expect(formatIstTimeHHmm(new Date('2026-12-10T20:00:00Z'))).toBe('01:30');
    });

    it('computes exact IST day UTC bounds and month spans', () => {
      const date = parseIstDateKey('2026-12-11');
      const bounds = istDateUtcBounds(date);
      expect(bounds.start.toISOString()).toBe('2026-12-10T18:30:00.000Z');
      expect(bounds.endExclusive.toISOString()).toBe('2026-12-11T18:30:00.000Z');

      const feb2028 = parseIstMonthKey('2028-02');
      expect(feb2028.daysInMonth).toBe(29);
      expect(feb2028.startDate.toISOString()).toBe('2028-02-01T00:00:00.000Z');
      expect(feb2028.endDate.toISOString()).toBe('2028-02-29T00:00:00.000Z');
    });

    it('normalizes shift timings, auto-computes hours, and clears times for non-shift statuses', () => {
      const full = normalizeShiftFields({
        status: 'PRESENT',
        checkInTime: '09:15',
        checkOutTime: '18:45',
      });
      expect(full).toEqual({
        checkInTime: '09:15',
        checkOutTime: '18:45',
        workHours: 9.5,
      });

      expect(() =>
        normalizeShiftFields({
          status: 'PRESENT',
          checkInTime: '18:00',
          checkOutTime: '09:00',
        }),
      ).toThrow(BadRequestException);

      const absent = normalizeShiftFields({
        status: 'ABSENT',
        checkInTime: '09:00',
        checkOutTime: '18:00',
        workHours: 9,
      });
      expect(absent).toEqual({
        checkInTime: null,
        checkOutTime: null,
        workHours: null,
      });
    });

    it('summarizes attendance rates, effective paid days, punctuality, and excludes WEEK_OFF from denominator', () => {
      expect(effectiveDayWeight('PRESENT')).toBe(1);
      expect(effectiveDayWeight('LATE')).toBe(1);
      expect(effectiveDayWeight('HALF_DAY')).toBe(0.5);
      expect(effectiveDayWeight('ABSENT')).toBe(0);
      expect(effectiveDayWeight('ON_LEAVE')).toBe(0);
      expect(effectiveDayWeight('WEEK_OFF')).toBe(0);

      const summary = summarizeAttendanceRecords([
        { status: 'PRESENT', workHours: 9 },
        { status: 'PRESENT', workHours: 8.5 },
        { status: 'LATE', workHours: 8 },
        { status: 'HALF_DAY', workHours: 4.5 },
        { status: 'ABSENT', workHours: null },
        { status: 'WEEK_OFF', workHours: null },
      ]);

      // Working marked = 5 (excludes WEEK_OFF); effective = 1 + 1 + 1 + 0.5 = 3.5 -> 70.0%
      expect(summary.markedDays).toBe(6);
      expect(summary.workingDaysMarked).toBe(5);
      expect(summary.effectiveDays).toBe(3.5);
      expect(summary.attendanceRate).toBe(70);
      // Attended = 4 (2 PRESENT + 1 HALF_DAY on-time, 1 LATE) -> punctuality = 3/4 = 75.0%
      expect(summary.punctualityRate).toBe(75);
      // Avg hours over 4 rows with hours = (9 + 8.5 + 8 + 4.5) / 4 = 7.5
      expect(summary.avgWorkHours).toBe(7.5);
    });

    it('computes current and best attendance streaks bridging across WEEK_OFF', () => {
      const streaks = computeAttendanceStreaks([
        { dateKey: '2026-12-01', status: 'PRESENT' },
        { dateKey: '2026-12-02', status: 'LATE' },
        { dateKey: '2026-12-03', status: 'PRESENT' },
        { dateKey: '2026-12-04', status: 'ABSENT' },
        { dateKey: '2026-12-05', status: 'PRESENT' },
        { dateKey: '2026-12-06', status: 'WEEK_OFF' },
        { dateKey: '2026-12-07', status: 'HALF_DAY' },
      ]);
      expect(streaks.bestStreak).toBe(3);
      expect(streaks.currentStreak).toBe(2);
    });
  });

  describe('B2bAttendanceService guards and mutations', () => {
    function makeService() {
      const audit = { log: jest.fn().mockResolvedValue(undefined) };
      const prisma: any = {
        user: {
          findUnique: jest.fn().mockResolvedValue({ name: 'Anmol Admin', email: 'admin@mubryx.com' }),
        },
        technicianProfile: {
          findUnique: jest.fn(),
          findMany: jest.fn(),
        },
        technicianAttendance: {
          findUnique: jest.fn(),
          findMany: jest.fn(),
          create: jest.fn(),
          update: jest.fn(),
          delete: jest.fn(),
        },
        $transaction: jest.fn(),
      };
      prisma.$transaction.mockImplementation(async (fn: any) => fn(prisma));
      const service = new B2bAttendanceService(prisma, audit as any);
      return { service, prisma, audit };
    }

    it('rejects marking a TASK_BASED technician who has no existing record', async () => {
      const { service, prisma } = makeService();
      prisma.technicianProfile.findUnique.mockResolvedValue({
        id: 'tech-1',
        fullName: 'Ramesh',
        onboardingStatus: 'APPROVED',
        workforceMode: 'TASK_BASED',
        user: { isActive: true },
      });
      prisma.technicianAttendance.findUnique.mockResolvedValue(null);

      await expect(
        service.markAttendance(
          { technicianId: 'tech-1', date: '2026-12-10', status: 'PRESENT' },
          'admin-1',
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects future PRESENT marking but allows future ON_LEAVE pre-scheduling', async () => {
      const { service, prisma } = makeService();
      const futureDate = '2099-01-15';

      await expect(
        service.markAttendance(
          { technicianId: 'tech-1', date: futureDate, status: 'PRESENT' },
          'admin-1',
        ),
      ).rejects.toThrow(BadRequestException);

      prisma.technicianProfile.findUnique.mockResolvedValue({
        id: 'tech-1',
        fullName: 'Ramesh',
        onboardingStatus: 'APPROVED',
        workforceMode: 'JOB_BASED',
        user: { isActive: true },
      });
      prisma.technicianAttendance.findUnique.mockResolvedValue(null);
      const now = new Date();
      prisma.technicianAttendance.create.mockResolvedValue({
        id: 'att-1',
        technicianId: 'tech-1',
        attendanceDate: new Date('2099-01-15T00:00:00.000Z'),
        status: 'ON_LEAVE',
        checkInTime: null,
        checkOutTime: null,
        workHours: null,
        notes: 'Family function',
        markedByAdminName: 'Anmol Admin',
        updatedByAdminName: null,
        createdAt: now,
        updatedAt: now,
      });

      const saved = await service.markAttendance(
        {
          technicianId: 'tech-1',
          date: futureDate,
          status: 'ON_LEAVE',
          notes: 'Family function',
        },
        'admin-1',
      );
      expect(saved.status).toBe('ON_LEAVE');
      expect(saved.notes).toBe('Family function');
    });

    it('throws NotFoundException for unknown technician', async () => {
      const { service, prisma } = makeService();
      prisma.technicianProfile.findUnique.mockResolvedValue(null);

      await expect(
        service.markAttendance(
          { technicianId: 'missing', date: '2026-12-10', status: 'PRESENT' },
          'admin-1',
        ),
      ).rejects.toThrow(NotFoundException);
    });

    it('bulkMarkAttendance with onlyUnmarked skips already marked JOB_BASED technicians', async () => {
      const { service, prisma, audit } = makeService();
      prisma.technicianProfile.findMany.mockResolvedValue([
        { id: 'tech-1' },
        { id: 'tech-2' },
        { id: 'tech-3' },
      ]);
      prisma.technicianAttendance.findMany.mockResolvedValue([
        { id: 'existing-1', technicianId: 'tech-1' },
      ]);
      prisma.technicianAttendance.create.mockResolvedValue({ id: 'new-att' });

      const res = await service.bulkMarkAttendance(
        {
          date: '2026-12-10',
          status: 'PRESENT',
          onlyUnmarked: true,
          checkInTime: '09:30',
        },
        'admin-1',
      );

      expect(res.markedCount).toBe(2);
      expect(res.skippedCount).toBe(1);
      expect(res.technicianIds).toEqual(['tech-2', 'tech-3']);
      expect(prisma.technicianAttendance.create).toHaveBeenCalledTimes(2);
      expect(prisma.technicianAttendance.update).not.toHaveBeenCalled();
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'TECHNICIAN_ATTENDANCE_BULK_MARKED',
        }),
      );
    });
  });
});
