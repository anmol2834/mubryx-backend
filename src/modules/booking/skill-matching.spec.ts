jest.mock('expo-server-sdk', () => ({
  Expo: jest.fn().mockImplementation(() => ({
    sendPushNotificationsAsync: jest.fn(),
  })),
}));

import { ForbiddenException } from '@nestjs/common';
import { technicianHasCategorySkill } from '../../common/utils/skill-match.util';
import { DispatchService } from './dispatch.service';
import { AssignmentService } from './assignment.service';
import { B2bTechnicianService } from '../b2b/services/b2b-technician.service';
import { B2bJobNotifierService } from '../b2b/services/b2b-job-notifier.service';
import { TechniciansService } from '../technicians/technicians.service';

describe('Strict Skill Matching (Task-Based & Job-Based)', () => {
  describe('technicianHasCategorySkill helper', () => {
    const acSkill = [{ id: 'cat-ac', slug: 'ac-repair' }];

    it('matches exact category ID, parent category ID, or normalized slug', () => {
      expect(technicianHasCategorySkill(acSkill, { categoryId: 'cat-ac' })).toBe(true);
      expect(
        technicianHasCategorySkill(acSkill, {
          categoryId: 'cat-split-ac',
          parentCategoryId: 'cat-ac',
        }),
      ).toBe(true);
      expect(
        technicianHasCategorySkill(acSkill, { categorySlug: 'AC-REPAIR' }),
      ).toBe(true);
    });

    it('rejects non-matching categories and empty skill lists', () => {
      expect(
        technicianHasCategorySkill(acSkill, {
          categoryId: 'cat-wm',
          categorySlug: 'washing-machine',
        }),
      ).toBe(false);
      expect(
        technicianHasCategorySkill([], { categoryId: 'cat-ac', categorySlug: 'ac-repair' }),
      ).toBe(false);
      expect(
        technicianHasCategorySkill(null, { categoryId: 'cat-ac' }),
      ).toBe(false);
    });
  });

  describe('Task-Based Retail DispatchService (no cross-category fallback)', () => {
    function makeDispatchSetup() {
      const prisma: any = {
        booking: { findUnique: jest.fn() },
        bookingItem: {
          findUnique: jest.fn().mockResolvedValue({
            status: 'TECHNICIAN_SEARCHING',
            booking: { status: 'TECHNICIAN_SEARCHING' },
          }),
        },
        technicianProfile: { findMany: jest.fn() },
        bookingDispatch: {
          findMany: jest.fn().mockResolvedValue([]),
          upsert: jest.fn().mockImplementation(({ create }) => ({
            id: `disp-${create.technicianId}`,
            ...create,
          })),
        },
        notification: { create: jest.fn().mockResolvedValue({}) },
        $transaction: jest.fn((cb) => cb(prisma)),
      };
      const realtime: any = { emitToRooms: jest.fn() };
      const notifications: any = {
        sendBookingRequest: jest.fn().mockResolvedValue({}),
      };
      const service = new DispatchService(prisma, realtime, notifications);
      return { service, prisma, realtime, notifications };
    }

    it('NEVER dispatches a Washing Machine booking to an AC-only technician even if 0 Washing Machine technicians are online', async () => {
      const { service, prisma, realtime, notifications } = makeDispatchSetup();
      prisma.booking.findUnique.mockResolvedValue({
        id: 'booking-wm-1',
        bookingNumber: 'MBX-WM-001',
        status: 'TECHNICIAN_SEARCHING',
        bookingType: 'ASAP',
        scheduledAt: null,
        serviceLatitude: 23.0225,
        serviceLongitude: 72.5714,
        snapshotAddress: 'Navrangpura, Ahmedabad',
        snapshotCity: 'Ahmedabad',
        customer: { name: 'Customer A', phone: '9876543210' },
        items: [
          {
            id: 'item-wm-1',
            serviceTitleSnapshot: 'Washing Machine Repair',
            categoryNameSnapshot: 'Washing Machine',
            status: 'TECHNICIAN_SEARCHING',
            quantity: 1,
            unitPrice: 499,
            discount: 0,
            lineTotal: 499,
            service: {
              categoryId: 'cat-wm',
              Category: { id: 'cat-wm', slug: 'washing-machine', parentId: null },
            },
          },
        ],
      });

      // Only an AC-only technician is online right next door (0 km away)
      prisma.technicianProfile.findMany.mockResolvedValue([
        {
          id: 'tech-ac-only',
          fullName: 'AC Tech',
          isOnline: true,
          workforceMode: 'TASK_BASED',
          latitude: 23.0225,
          longitude: 72.5714,
          lastLocationUpdatedAt: new Date(),
          skills: [{ id: 'cat-ac', slug: 'ac-repair' }],
          user: { id: 'user-ac-only', isActive: true },
        },
      ]);

      const res = await service.dispatchBooking('booking-wm-1');

      expect(res.dispatchedCount).toBe(0);
      expect(res.excludedBreakdown.skillMismatch).toBe(1);
      expect(prisma.bookingDispatch.upsert).not.toHaveBeenCalled();
      expect(realtime.emitToRooms).not.toHaveBeenCalled();
      expect(notifications.sendBookingRequest).not.toHaveBeenCalled();
    });

    it('immediately dispatches Washing Machine bookings once the technician adds Washing Machine skill', async () => {
      const { service, prisma, realtime, notifications } = makeDispatchSetup();
      prisma.booking.findUnique.mockResolvedValue({
        id: 'booking-wm-2',
        bookingNumber: 'MBX-WM-002',
        status: 'TECHNICIAN_SEARCHING',
        bookingType: 'ASAP',
        scheduledAt: null,
        serviceLatitude: 23.0225,
        serviceLongitude: 72.5714,
        snapshotAddress: 'Navrangpura, Ahmedabad',
        snapshotCity: 'Ahmedabad',
        customer: { name: 'Customer A', phone: '9876543210' },
        items: [
          {
            id: 'item-wm-2',
            serviceTitleSnapshot: 'Washing Machine Repair',
            categoryNameSnapshot: 'Washing Machine',
            status: 'TECHNICIAN_SEARCHING',
            quantity: 1,
            unitPrice: 499,
            discount: 0,
            lineTotal: 499,
            service: {
              categoryId: 'cat-wm',
              Category: { id: 'cat-wm', slug: 'washing-machine', parentId: null },
            },
          },
        ],
      });

      // Technician now has both AC + Washing Machine skills
      prisma.technicianProfile.findMany.mockResolvedValue([
        {
          id: 'tech-ac-wm',
          fullName: 'AC + WM Tech',
          isOnline: true,
          workforceMode: 'TASK_BASED',
          latitude: 23.0225,
          longitude: 72.5714,
          lastLocationUpdatedAt: new Date(),
          skills: [
            { id: 'cat-ac', slug: 'ac-repair' },
            { id: 'cat-wm', slug: 'washing-machine' },
          ],
          user: { id: 'user-ac-wm', isActive: true },
        },
      ]);

      const res = await service.dispatchBooking('booking-wm-2');

      expect(res.dispatchedCount).toBe(1);
      expect(realtime.emitToRooms).toHaveBeenCalledWith(
        expect.arrayContaining(['technician:user-ac-wm']),
        'booking:incoming',
        expect.objectContaining({ bookingItemId: 'item-wm-2' }),
      );
      expect(notifications.sendBookingRequest).toHaveBeenCalledWith(
        'user-ac-wm',
        expect.objectContaining({ bookingItemId: 'item-wm-2' }),
      );
    });
  });

  describe('Task-Based AssignmentService.acceptBooking skill guard', () => {
    it('refuses self-heal accept when technician lacks the booking item skill', async () => {
      const prisma: any = {
        technicianProfile: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'tech-ac',
            userId: 'user-ac',
            onboardingStatus: 'APPROVED',
            isOnline: true,
            workforceMode: 'TASK_BASED',
            latitude: 23.0225,
            longitude: 72.5714,
            lastLocationUpdatedAt: new Date(),
            skills: [{ id: 'cat-ac', slug: 'ac-repair' }],
            user: { id: 'user-ac', isActive: true },
          }),
        },
        bookingDispatch: {
          findUnique: jest.fn().mockResolvedValue(null),
          findFirst: jest.fn().mockResolvedValue(null),
        },
        bookingItem: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'item-wm',
            bookingId: 'booking-wm',
            status: 'TECHNICIAN_SEARCHING',
            booking: { serviceLatitude: 23.0225, serviceLongitude: 72.5714 },
            service: {
              categoryId: 'cat-wm',
              Category: { id: 'cat-wm', slug: 'washing-machine', parentId: null },
            },
          }),
        },
      };
      const service = new AssignmentService(
        prisma,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
      );

      await expect(service.acceptBooking('user-ac', 'item-wm')).rejects.toThrow(
        ForbiddenException,
      );
    });
  });

  describe('Job-Based B2B Routing & Notifications', () => {
    it('excludes dedicated JOB_BASED technicians lacking the work-order category skill and never rings them', async () => {
      const prisma: any = {
        b2bBranch: {
          findFirst: jest.fn().mockResolvedValue({
            isActive: true,
            status: 'APPROVED',
            pinCode: '380015',
            organization: {
              status: 'ACTIVE',
              technicianAssignments: [
                {
                  id: 'assign-ac',
                  version: 1,
                  coveredPinCodes: ['380015'],
                  technician: {
                    id: 'tech-ac',
                    userId: 'user-ac',
                    onboardingStatus: 'APPROVED',
                    workforceMode: 'JOB_BASED',
                    user: { isActive: true },
                    skills: [{ id: 'cat-ac', slug: 'ac-repair' }],
                  },
                },
                {
                  id: 'assign-wm',
                  version: 2,
                  coveredPinCodes: ['380015'],
                  technician: {
                    id: 'tech-wm',
                    userId: 'user-wm',
                    onboardingStatus: 'APPROVED',
                    workforceMode: 'JOB_BASED',
                    user: { isActive: true },
                    skills: [{ id: 'cat-wm', slug: 'washing-machine' }],
                  },
                },
              ],
            },
          }),
        },
        service: {
          findUnique: jest.fn().mockResolvedValue({
            categoryId: 'cat-wm',
            Category: { id: 'cat-wm', slug: 'washing-machine', parentId: null },
          }),
        },
        b2bWorkOrder: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'wo-wm-1',
            requestNumber: 'MBX-WO-000101',
            status: 'PENDING_ASSIGNMENT',
            version: 1,
            serviceId: 'svc-wm-1',
            categorySlug: 'washing-machine',
            serviceTitle: 'Washing Machine Spin Issue',
            branchName: 'Satellite Branch',
            branchPinCode: '380015',
            urgency: 'NORMAL',
            organizationId: 'org-1',
            branchId: 'branch-1',
            organization: { displayName: 'Sunrise Hostel' },
          }),
        },
      };

      const techService = new B2bTechnicianService(prisma, { log: jest.fn() } as any);
      const realtime: any = { emitToRooms: jest.fn() };
      const push: any = { sendB2bJobPush: jest.fn().mockResolvedValue({}) };
      const notifier = new B2bJobNotifierService(prisma, realtime, push, techService);

      await notifier.announce('wo-wm-1');

      // Only tech-wm gets notified; tech-ac (AC-only) NEVER gets notified
      expect(push.sendB2bJobPush).toHaveBeenCalledTimes(1);
      expect(push.sendB2bJobPush).toHaveBeenCalledWith(
        'user-wm',
        'alert',
        expect.any(Object),
      );
      expect(realtime.emitToRooms).toHaveBeenCalledTimes(1);
      expect(realtime.emitToRooms).toHaveBeenCalledWith(
        ['technician:tech-wm', 'technician:user-wm'],
        'b2b:job',
        expect.objectContaining({ action: 'AVAILABLE', workOrderId: 'wo-wm-1' }),
      );
    });

    it('returns TECHNICIAN_SKILL_MISMATCH when no dedicated technician holds the requested category skill', async () => {
      const prisma: any = {
        b2bBranch: {
          findFirst: jest.fn().mockResolvedValue({
            isActive: true,
            status: 'APPROVED',
            pinCode: '380015',
            organization: {
              status: 'ACTIVE',
              technicianAssignments: [
                {
                  id: 'assign-ac',
                  version: 1,
                  coveredPinCodes: ['380015'],
                  technician: {
                    id: 'tech-ac',
                    userId: 'user-ac',
                    onboardingStatus: 'APPROVED',
                    workforceMode: 'JOB_BASED',
                    user: { isActive: true },
                    skills: [{ id: 'cat-ac', slug: 'ac-repair' }],
                  },
                },
              ],
            },
          }),
        },
        service: {
          findUnique: jest.fn().mockResolvedValue({
            categoryId: 'cat-geyser',
            Category: { id: 'cat-geyser', slug: 'geyser-repair', parentId: null },
          }),
        },
      };

      const techService = new B2bTechnicianService(prisma, { log: jest.fn() } as any);
      const res = await techService.resolveRecipient({
        organizationId: 'org-1',
        branchId: 'branch-1',
        categorySlug: 'geyser-repair',
        serviceId: 'svc-geyser',
      });

      expect(res).toEqual({
        eligible: false,
        reason: 'TECHNICIAN_SKILL_MISMATCH',
        action: 'PENDING_ADMIN_ACTION',
      });
    });
  });

  describe('TechniciansService.updateSkills live reconciliation', () => {
    it('cancels pending dispatches for removed skills and notifies newly matched B2B jobs on skill update', async () => {
      const prisma: any = {
        technicianProfile: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'tech-1',
            userId: 'user-1',
            skills: [{ id: 'cat-ac', slug: 'ac-repair' }],
          }),
          update: jest.fn().mockResolvedValue({
            id: 'tech-1',
            userId: 'user-1',
            onboardingStatus: 'APPROVED',
            workforceMode: 'JOB_BASED',
            isOnline: true,
            skills: [{ id: 'cat-wm', slug: 'washing-machine' }],
            documents: [],
            experiences: [],
          }),
        },
        category: {
          findMany: jest
            .fn()
            .mockResolvedValue([{ id: 'cat-wm', slug: 'washing-machine' }]),
        },
        bookingDispatch: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'disp-ac-stale',
              bookingId: 'b-ac',
              bookingItemId: 'item-ac',
              bookingItem: {
                service: {
                  categoryId: 'cat-ac',
                  Category: { id: 'cat-ac', slug: 'ac-repair', parentId: null },
                },
              },
            },
          ]),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        notification: {
          findMany: jest.fn().mockResolvedValue([]),
        },
        b2bTechnicianAssignment: {
          findMany: jest.fn().mockResolvedValue([
            { organizationId: 'org-1', coveredPinCodes: ['380015'] },
          ]),
        },
        b2bWorkOrder: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'wo-wm-new',
              requestNumber: 'MBX-WO-000202',
              status: 'PENDING_ASSIGNMENT',
              version: 1,
              serviceTitle: 'Washing Machine Drum Repair',
              branchName: 'Main Branch',
              branchPinCode: '380015',
              urgency: 'NORMAL',
              organization: { displayName: 'Sunrise' },
            },
          ]),
        },
      };

      const redis: any = {
        del: jest.fn().mockResolvedValue(1),
        delByPattern: jest.fn().mockResolvedValue(1),
        incr: jest.fn().mockResolvedValue(2),
      };
      const realtime: any = { emitToRooms: jest.fn() };
      const notifications: any = {
        sendB2bJobPush: jest.fn().mockResolvedValue({}),
      };

      const service = new TechniciansService(
        prisma,
        {} as any,
        {} as any,
        {} as any,
        redis,
        {} as any,
        realtime,
        notifications,
      );

      await service.updateSkills('user-1', { categoryIds: ['cat-wm'] });
      // Flush fire-and-forget microtasks
      await new Promise((r) => setTimeout(r, 20));

      expect(prisma.bookingDispatch.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: { in: ['disp-ac-stale'] } }),
          data: { status: 'CANCELLED' },
        }),
      );
      expect(notifications.sendB2bJobPush).toHaveBeenCalledWith(
        'user-1',
        'alert',
        expect.objectContaining({
          data: expect.objectContaining({ workOrderId: 'wo-wm-new' }),
        }),
      );
    });
  });
});
