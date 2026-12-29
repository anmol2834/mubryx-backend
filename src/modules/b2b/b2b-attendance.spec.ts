import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import {
  B2bAttendanceService,
  classifyIstCheckIn,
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

  describe('Automated IST check-in classification', () => {
    // Helper: construct UTC Date matching an exact IST HH:mm on 2026-12-28
    const istAt = (hh: number, mm: number) =>
      new Date(Date.UTC(2026, 11, 28, hh, mm) - 330 * 60_000);

    it('classifies exact IST boundary windows accurately', () => {
      expect(classifyIstCheckIn(istAt(8, 59))).toMatchObject({
        status: 'PRESENT',
        lateMinutes: 0,
        isBeforeShiftStart: true,
        isShiftEnded: false,
      });
      expect(classifyIstCheckIn(istAt(9, 0))).toMatchObject({
        status: 'PRESENT',
        lateMinutes: 0,
        isBeforeShiftStart: false,
        isShiftEnded: false,
      });
      expect(classifyIstCheckIn(istAt(9, 45))).toMatchObject({
        status: 'PRESENT',
        lateMinutes: 0,
        isBeforeShiftStart: false,
        isShiftEnded: false,
      });
      expect(classifyIstCheckIn(istAt(10, 0))).toMatchObject({
        status: 'PRESENT',
        lateMinutes: 0,
        isShiftEnded: false,
      });
      expect(classifyIstCheckIn(istAt(10, 30))).toMatchObject({
        status: 'PRESENT',
        lateMinutes: 0,
        isShiftEnded: false,
      });
      expect(classifyIstCheckIn(istAt(10, 31))).toMatchObject({
        status: 'LATE',
        lateMinutes: 1,
        isShiftEnded: false,
      });
      expect(classifyIstCheckIn(istAt(11, 59))).toMatchObject({
        status: 'LATE',
        lateMinutes: 89,
        isShiftEnded: false,
      });
      expect(classifyIstCheckIn(istAt(12, 0))).toMatchObject({
        status: 'HALF_DAY',
        lateMinutes: 90,
        isShiftEnded: false,
      });
      expect(classifyIstCheckIn(istAt(12, 30))).toMatchObject({
        status: 'HALF_DAY',
        lateMinutes: 120,
        isShiftEnded: false,
      });
      expect(classifyIstCheckIn(istAt(12, 31))).toMatchObject({
        status: 'ABSENT',
        lateMinutes: 121,
        isShiftEnded: false,
      });
      expect(classifyIstCheckIn(istAt(19, 59))).toMatchObject({
        status: 'ABSENT',
        isShiftEnded: false,
      });
      expect(classifyIstCheckIn(istAt(20, 0))).toMatchObject({
        status: 'ABSENT',
        isShiftEnded: true,
      });
    });
  });

  describe('Selfie check-in, auto-absent sweep, 8 PM shift-end & leave approval', () => {
    const istAt = (hh: number, mm: number, day = 28) =>
      new Date(Date.UTC(2026, 11, day, hh, mm) - 330 * 60_000);

    function makeFullService() {
      const audit = { log: jest.fn().mockResolvedValue(undefined) };
      const redis = {
        tryAcquireLock: jest.fn().mockResolvedValue(true),
        del: jest.fn().mockResolvedValue(1),
        delByPattern: jest.fn().mockResolvedValue(1),
      };
      const storage = {
        upload: jest.fn().mockResolvedValue(undefined),
        delete: jest.fn().mockResolvedValue(undefined),
        getSignedUrl: jest.fn().mockResolvedValue('https://signed.example/selfie.jpg'),
        getPublicUrl: jest.fn().mockReturnValue('https://public.example/selfie.jpg'),
      };
      const realtime = { emitToRooms: jest.fn() };
      const notifications = {
        sendBookingUpdate: jest.fn().mockResolvedValue(undefined),
      };
      const prisma: any = {
        user: {
          findUnique: jest.fn().mockResolvedValue({ name: 'Ops Admin', email: 'ops@mubryx.com' }),
        },
        technicianProfile: {
          findUnique: jest.fn(),
          findMany: jest.fn(),
          update: jest.fn().mockResolvedValue({}),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        technicianAttendance: {
          findUnique: jest.fn(),
          findMany: jest.fn(),
          create: jest.fn(),
          createMany: jest.fn().mockResolvedValue({ count: 0 }),
          update: jest.fn(),
          updateMany: jest.fn().mockResolvedValue({ count: 0 }),
          upsert: jest.fn().mockResolvedValue({}),
        },
        technicianLeaveRequest: {
          findUnique: jest.fn(),
          findFirst: jest.fn(),
          create: jest.fn(),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        $transaction: jest.fn(),
      };
      prisma.$transaction.mockImplementation(async (arg: any) =>
        typeof arg === 'function' ? arg(prisma) : Promise.all(arg),
      );
      const service = new B2bAttendanceService(
        prisma,
        audit as any,
        redis as any,
        storage as any,
        realtime as any,
        notifications as any,
      );
      return { service, prisma, audit, redis, storage, realtime, notifications };
    }

    it('runAutoAbsentSweep skips through 12:30 PM IST and marks only missing JOB_BASED techs after 12:30 PM IST', async () => {
      const { service, prisma } = makeFullService();

      const early = await service.runAutoAbsentSweep(istAt(12, 30));
      expect(early.markedAbsent).toBe(0);
      expect(prisma.technicianProfile.findMany).not.toHaveBeenCalled();

      prisma.technicianProfile.findMany.mockResolvedValue([
        { id: 't1' },
        { id: 't2' },
        { id: 't3' },
      ]);
      prisma.technicianAttendance.findMany.mockResolvedValue([
        { technicianId: 't1' }, // already checked in or ON_LEAVE or manual override
      ]);
      prisma.technicianAttendance.createMany.mockResolvedValue({ count: 2 });

      const after = await service.runAutoAbsentSweep(istAt(12, 31));
      expect(after.markedAbsent).toBe(2);
      expect(prisma.technicianAttendance.createMany).toHaveBeenCalledWith(
        expect.objectContaining({
          skipDuplicates: true,
          data: expect.arrayContaining([
            expect.objectContaining({
              technicianId: 't2',
              status: 'ABSENT',
              source: 'AUTO_ABSENT',
              isManualOverride: false,
            }),
            expect.objectContaining({
              technicianId: 't3',
              status: 'ABSENT',
              source: 'AUTO_ABSENT',
              isManualOverride: false,
            }),
          ]),
        }),
      );
    });

    it('runAutoOfflineAtShiftEnd skips before 8 PM IST and forces online JOB_BASED techs offline at 8 PM IST', async () => {
      const { service, prisma, realtime, notifications } = makeFullService();

      expect((await service.runAutoOfflineAtShiftEnd(istAt(19, 59))).forcedOffline).toBe(0);

      prisma.technicianProfile.findMany.mockResolvedValue([
        { id: 'tech-1', userId: 'user-1' },
      ]);

      const res = await service.runAutoOfflineAtShiftEnd(istAt(20, 0));
      expect(res.forcedOffline).toBe(1);
      expect(prisma.technicianProfile.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ['tech-1'] }, isOnline: true },
        data: { isOnline: false },
      });
      expect(realtime.emitToRooms).toHaveBeenCalledWith(
        ['technician:tech-1', 'technician:user-1'],
        'technician:status_updated',
        expect.objectContaining({
          isOnline: false,
          reason: 'SHIFT_ENDED_8PM',
        }),
      );
      expect(notifications.sendBookingUpdate).toHaveBeenCalledTimes(1);
    });

    it('checkInWithSelfie blocks after 8 PM IST and when ON_LEAVE, and uploads selfie + sets online otherwise', async () => {
      const { service, prisma, storage, realtime } = makeFullService();
      prisma.technicianProfile.findUnique.mockResolvedValue({
        id: 'tech-1',
        fullName: 'Vikas',
        workforceMode: 'JOB_BASED',
        onboardingStatus: 'APPROVED',
        user: { isActive: true },
      });

      const file = {
        buffer: Buffer.concat([
          Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
          Buffer.from('jpeg-payload'),
        ]),
        filename: 'selfie.jpg',
        mimetype: 'image/jpeg',
      };

      await expect(
        service.checkInWithSelfie('user-1', file, istAt(8, 30)),
      ).rejects.toThrow(BadRequestException);

      await expect(
        service.checkInWithSelfie('user-1', file, istAt(20, 5)),
      ).rejects.toThrow(BadRequestException);

      prisma.technicianAttendance.findUnique.mockResolvedValue({
        id: 'att-leave',
        status: 'ON_LEAVE',
        checkInPhotoKey: null,
      });
      await expect(
        service.checkInWithSelfie('user-1', file, istAt(10, 5)),
      ).rejects.toThrow(ConflictException);

      // Fresh check-in at 10:25 IST -> PRESENT (within 9:00–10:30 AM window, lateMinutes 0)
      prisma.technicianAttendance.findUnique.mockResolvedValue(null);
      prisma.technicianAttendance.create.mockImplementation(async ({ data }: any) => ({
        id: 'att-new',
        ...data,
      }));
      const resPresent = await service.checkInWithSelfie('user-1', file, istAt(10, 25));
      expect(resPresent.status).toBe('PRESENT');
      expect(resPresent.lateMinutes).toBe(0);

      // Fresh check-in at 10:45 IST -> LATE (+15m after 10:30 AM)
      const res = await service.checkInWithSelfie('user-1', file, istAt(10, 45));
      expect(storage.upload).toHaveBeenCalledTimes(2);
      expect(res.isOnline).toBe(true);
      expect(res.status).toBe('LATE');
      expect(res.lateMinutes).toBe(15);
      expect(prisma.technicianProfile.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'tech-1' },
          data: expect.objectContaining({ isOnline: true }),
        }),
      );
      expect(realtime.emitToRooms).toHaveBeenCalledWith(
        ['technician:tech-1', 'technician:user-1'],
        'technician:status_updated',
        expect.objectContaining({ isOnline: true, attendanceStatus: 'LATE' }),
      );

      // Check-in at exact 12:00 PM IST -> HALF_DAY
      const resHalf = await service.checkInWithSelfie('user-1', file, istAt(12, 0));
      expect(resHalf.status).toBe('HALF_DAY');
      expect(resHalf.lateMinutes).toBe(90);

      // Check-in at 12:31 PM IST racing with AUTO_ABSENT P2002 -> retries cleanly and marks ABSENT
      prisma.technicianAttendance.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          id: 'att-auto',
          status: 'ABSENT',
          source: 'AUTO_ABSENT',
          isManualOverride: false,
          checkInPhotoKey: null,
          checkInAt: null,
          checkInTime: null,
        });
      prisma.technicianAttendance.create.mockRejectedValueOnce(
        Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }),
      );
      prisma.technicianAttendance.update.mockImplementationOnce(async ({ data }: any) => ({
        id: 'att-auto',
        ...data,
      }));
      const resAfter = await service.checkInWithSelfie('user-1', file, istAt(12, 31));
      expect(resAfter.status).toBe('ABSENT');
      expect(resAfter.lateMinutes).toBe(121);
      expect(resAfter.isOnline).toBe(true);
    });

    it('falls back to in-process mutex when Redis is temporarily disconnected so sweeps still run', async () => {
      const { service, prisma, redis } = makeFullService();
      (redis as any).isReady = jest.fn().mockReturnValue(false);
      redis.tryAcquireLock.mockResolvedValue(false);

      prisma.technicianProfile.findMany.mockResolvedValue([{ id: 't1' }]);
      prisma.technicianAttendance.findMany.mockResolvedValue([]);
      prisma.technicianAttendance.createMany.mockResolvedValue({ count: 1 });

      const res = await service.runAutoAbsentSweep(istAt(12, 35));
      expect(redis.tryAcquireLock).not.toHaveBeenCalled();
      expect(res.markedAbsent).toBe(1);
    });

    it('runStaleOnlineGuard forces offline JOB_BASED techs online without today selfie or on leave', async () => {
      const { service, prisma, realtime } = makeFullService();
      prisma.technicianProfile.findMany.mockResolvedValue([
        { id: 't-valid', userId: 'u-valid' },
        { id: 't-stale', userId: 'u-stale' },
        { id: 't-leave', userId: 'u-leave' },
      ]);
      prisma.technicianAttendance.findMany.mockResolvedValue([
        { technicianId: 't-valid', status: 'PRESENT', checkInPhotoKey: 'attendance/t-valid/2026-12-28/1.jpg' },
        { technicianId: 't-leave', status: 'ON_LEAVE', checkInPhotoKey: 'attendance/t-leave/2026-12-28/1.jpg' },
      ]);

      const skipped = await service.runStaleOnlineGuard(istAt(20, 0));
      expect(skipped.forcedOffline).toBe(0);

      const res = await service.runStaleOnlineGuard(istAt(10, 0));
      expect(res.forcedOffline).toBe(2);
      expect(prisma.technicianProfile.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ['t-stale', 't-leave'] }, isOnline: true },
        data: { isOnline: false },
      });
      expect(realtime.emitToRooms).toHaveBeenCalledWith(
        ['technician:t-stale', 'technician:u-stale'],
        'technician:status_updated',
        expect.objectContaining({ isOnline: false, reason: 'CHECKIN_REQUIRED' }),
      );
      expect(realtime.emitToRooms).toHaveBeenCalledWith(
        ['technician:t-leave', 'technician:u-leave'],
        'technician:status_updated',
        expect.objectContaining({ isOnline: false, reason: 'ON_LEAVE' }),
      );
    });

    it('reviewLeaveRequest atomically materializes ON_LEAVE rows and forces offline if today is in range', async () => {
      const { service, prisma, realtime } = makeFullService();
      const start = new Date('2026-12-28T00:00:00.000Z');
      const end = new Date('2026-12-30T00:00:00.000Z');

      prisma.technicianLeaveRequest.findUnique.mockResolvedValue({
        id: 'leave-1',
        technicianId: 'tech-1',
        startDate: start,
        endDate: end,
        daysCount: 3,
        status: 'PENDING',
        technician: { id: 'tech-1', userId: 'user-1', fullName: 'Vikas' },
      });

      const res = await service.reviewLeaveRequest(
        'leave-1',
        { decision: 'APPROVE', adminNote: 'Approved for 3 days' },
        'admin-1',
        istAt(11, 0, 28),
      );

      expect(res.status).toBe('APPROVED');
      expect(res.materializedDays).toBe(3);
      expect(prisma.technicianAttendance.upsert).toHaveBeenCalledTimes(3);
      expect(prisma.technicianAttendance.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            status: 'ON_LEAVE',
            source: 'LEAVE_APPROVAL',
            isManualOverride: true,
            leaveRequestId: 'leave-1',
          }),
        }),
      );
      // Today (Dec 28) is inside Dec 28..30 -> forced offline
      expect(prisma.technicianProfile.update).toHaveBeenCalledWith({
        where: { id: 'tech-1' },
        data: { isOnline: false },
      });
      expect(realtime.emitToRooms).toHaveBeenCalledWith(
        expect.arrayContaining(['technician:tech-1']),
        'technician:leave_updated',
        expect.objectContaining({ status: 'APPROVED', leaveRequestId: 'leave-1' }),
      );
      expect(realtime.emitToRooms).toHaveBeenCalledWith(
        expect.arrayContaining(['technician:tech-1']),
        'technician:status_updated',
        expect.objectContaining({ isOnline: false, reason: 'ON_LEAVE' }),
      );
    });

    it('cleanupExpiredCheckInPhotos only cleans prior dates before 8 PM IST, and cleans today+prior at/after 8 PM IST', async () => {
      const { service, prisma, storage, redis } = makeFullService();

      prisma.technicianAttendance.findMany.mockResolvedValue([]);
      await service.cleanupExpiredCheckInPhotos(istAt(19, 59, 28));
      expect(prisma.technicianAttendance.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            checkInPhotoKey: { not: null },
            attendanceDate: { lt: new Date('2026-12-28T00:00:00.000Z') },
          },
        }),
      );

      prisma.technicianAttendance.findMany.mockResolvedValue([
        {
          id: 'att-1',
          checkInPhotoKey: 'attendance/t1/2026-12-28/1.jpg',
          attendanceDate: new Date('2026-12-28T00:00:00.000Z'),
        },
        {
          id: 'att-2',
          checkInPhotoKey: 'attendance/t2/2026-12-27/2.jpg',
          attendanceDate: new Date('2026-12-27T00:00:00.000Z'),
        },
      ]);
      storage.delete
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('S3 timeout'));

      const res = await service.cleanupExpiredCheckInPhotos(istAt(20, 0, 28));
      expect(prisma.technicianAttendance.findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: {
            checkInPhotoKey: { not: null },
            attendanceDate: { lte: new Date('2026-12-28T00:00:00.000Z') },
          },
        }),
      );
      expect(storage.delete).toHaveBeenCalledWith('attendance/t1/2026-12-28/1.jpg');
      expect(storage.delete).toHaveBeenCalledWith('attendance/t2/2026-12-27/2.jpg');
      expect(res).toEqual({ deletedPhotos: 1, failedPhotos: 1 });
      // Only att-1 succeeded, so att-2 retains its key for retry on next sweep.
      expect(prisma.technicianAttendance.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ['att-1'] } },
        data: { checkInPhotoKey: null },
      });
      expect(redis.del).toHaveBeenCalledWith('b2b:att:photo-cleanup:lock');
    });
  });
});
