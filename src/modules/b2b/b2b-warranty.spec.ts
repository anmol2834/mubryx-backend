import { BadRequestException, ConflictException, UnprocessableEntityException } from '@nestjs/common';
import {
  B2B_WARRANTY_DAYS,
  B2B_WARRANTY_MS,
  computeWarrantyExpiresAt,
  computeWarrantyMeta,
  resolveWarrantyRootId,
} from './b2b-warranty.util';
import { B2bWorkOrderService } from './services/b2b-work-order.service';
import { B2bJobService } from './services/b2b-job.service';
import { B2bBillingService } from './services/b2b-billing.service';
import type { B2bActor } from './b2b.decorators';

const NOW = new Date('2026-12-21T10:00:00.000Z');
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 24 * 60 * 60 * 1000);
const daysFromNow = (d: number) => new Date(NOW.getTime() + d * 24 * 60 * 60 * 1000);

const ACTOR: B2bActor = {
  organizationId: 'org-1',
  memberId: 'mem-1',
  sessionId: 'sess-1',
  isOwner: true,
  roles: ['ADMIN'],
  branchIds: ['br-1'],
};

describe('B2B 30-day warranty helper', () => {
  it('marks completed order within 30 days as eligible to reopen', () => {
    const meta = computeWarrantyMeta(
      {
        id: 'wo-1',
        status: 'CLOSED',
        isWarrantyReopen: false,
        reopenedFromId: null,
        warrantyRootId: null,
        warrantyExpiresAt: null,
        reopenCount: 0,
        reopenReason: null,
        completedAt: daysAgo(5),
        verifiedAt: daysAgo(5),
        rootInvoiceIssued: true,
      },
      null,
      NOW,
    );
    expect(meta.canReopen).toBe(true);
    expect(meta.invoiceIssued).toBe(true);
    expect(meta.warrantyExpired).toBe(false);
    expect(meta.warrantyDaysLeft).toBe(25);
  });

  it('blocks reopen until the final bill is issued', () => {
    const meta = computeWarrantyMeta(
      {
        id: 'wo-1',
        status: 'VERIFIED',
        isWarrantyReopen: false,
        reopenedFromId: null,
        warrantyRootId: null,
        warrantyExpiresAt: null,
        reopenCount: 0,
        reopenReason: null,
        completedAt: daysAgo(1),
        verifiedAt: daysAgo(1),
        rootInvoiceIssued: false,
      },
      null,
      NOW,
    );
    expect(meta.canReopen).toBe(false);
    expect(meta.invoiceIssued).toBe(false);
    expect(meta.warrantyDaysLeft).toBe(29);
  });

  it('blocks reopen after 30 days', () => {
    const meta = computeWarrantyMeta(
      {
        id: 'wo-1',
        status: 'VERIFIED',
        isWarrantyReopen: false,
        reopenedFromId: null,
        warrantyRootId: null,
        warrantyExpiresAt: null,
        reopenCount: 0,
        reopenReason: null,
        completedAt: daysAgo(B2B_WARRANTY_DAYS + 1),
        verifiedAt: daysAgo(B2B_WARRANTY_DAYS + 1),
      },
      null,
      NOW,
    );
    expect(meta.canReopen).toBe(false);
    expect(meta.warrantyExpired).toBe(true);
    expect(meta.warrantyDaysLeft).toBe(0);
  });

  it('blocks reopen when an active reopen already exists', () => {
    const meta = computeWarrantyMeta(
      {
        id: 'wo-1',
        status: 'CLOSED',
        isWarrantyReopen: false,
        reopenedFromId: null,
        warrantyRootId: null,
        warrantyExpiresAt: null,
        reopenCount: 0,
        reopenReason: null,
        completedAt: daysAgo(2),
        verifiedAt: daysAgo(2),
      },
      { id: 'wo-2', requestNumber: 'MBX-WO-000002', status: 'ASSIGNED' },
      NOW,
    );
    expect(meta.canReopen).toBe(false);
    expect(meta.activeReopenId).toBe('wo-2');
    expect(meta.activeReopenRequestNumber).toBe('MBX-WO-000002');
  });

  it('anchors warrantyExpiresAt to the root completion timestamp', () => {
    const rootExpiry = new Date(daysAgo(25).getTime() + B2B_WARRANTY_MS);
    expect(resolveWarrantyRootId({ id: 'wo-2', warrantyRootId: 'wo-1' })).toBe('wo-1');
    expect(
      computeWarrantyExpiresAt({
        warrantyExpiresAt: rootExpiry,
        completedAt: daysAgo(1),
        verifiedAt: daysAgo(1),
      }),
    ).toEqual(rootExpiry);
  });
});

describe('B2bWorkOrderService.reopen', () => {
  function makeService(opts: {
    sourceStatus?: string;
    completedAt?: Date;
    invoiceIssued?: boolean;
    activeReopen?: { id: string; requestNumber: string } | null;
    pool?: Array<{ technicianId: string; userId: string; fullName: string; phone: string | null; activeJobs: number }>;
  }) {
    let createdData: any = null;
    const events: any[] = [];
    const tx = {
      $queryRaw: jest.fn(async () => [{ seq: 9 }]),
      b2bWorkOrder: {
        findFirst: jest.fn()
          .mockResolvedValueOnce({
            id: 'wo-1',
            requestNumber: 'MBX-WO-000001',
            organizationId: 'org-1',
            branchId: 'br-1',
            status: opts.sourceStatus ?? 'CLOSED',
            serviceId: 'svc-1',
            serviceTitle: 'VRV Diagnostic',
            categorySlug: 'ac-repair',
            categoryName: 'AC Repair',
            categoryImage: null,
            serviceImage: null,
            contactAvailability: null,
            building: 'Wing A',
            floor: '2',
            room: '201',
            assetRef: null,
            branchName: 'Main Branch',
            branchCode: 'BR-01',
            branchAddress: 'Street 1',
            branchCity: 'Mumbai',
            branchState: 'Maharashtra',
            branchPinCode: '400651',
            policyVersion: 'v1',
            completedAt: opts.completedAt ?? daysAgo(3),
            verifiedAt: opts.completedAt ?? daysAgo(3),
            assignedTechnicianId: 'tech-1',
            assignedTechnicianName: 'Tech One',
            warrantyRootId: null,
            warrantyExpiresAt: null,
            reopenCount: 0,
          })
          .mockResolvedValueOnce(opts.activeReopen ?? null),
        aggregate: jest.fn(async () => ({ _max: { reopenCount: 0 } })),
        create: jest.fn(async ({ data }: any) => {
          createdData = data;
          return { id: 'wo-reopen-1', requestNumber: 'MBX-WO-000009' };
        }),
      },
      b2bBranch: {
        findFirst: jest.fn(async () => ({ isActive: true, status: 'APPROVED' })),
      },
      b2bInvoice: {
        findFirst: jest.fn(async () =>
          opts.invoiceIssued === false ? null : { id: 'inv-1', status: 'ISSUED' },
        ),
      },
      b2bWorkOrderEvent: {
        create: jest.fn(async ({ data }: any) => {
          events.push(data);
        }),
      },
    };
    const prisma: any = {
      b2bMember: { findFirst: jest.fn(async () => ({ fullName: 'Owner' })) },
      b2bWorkOrder: { findUnique: jest.fn(async () => null) },
      $transaction: jest.fn(async (fn: any) => fn(tx)),
    };
    const jobs: any = {
      resolveReopenTechPool: jest.fn(async () => opts.pool ?? []),
      generateCode: jest.fn(() => '123456'),
    };
    const notifier: any = {
      toTechnician: jest.fn(async () => undefined),
      toAdmins: jest.fn(),
    };
    const svc = new B2bWorkOrderService(prisma, {} as any, {} as any, notifier, jobs);
    jest.spyOn(svc as any, 'detailFor').mockImplementation(async (_a, id) => ({ id, createdData, events }));
    return { svc, jobs, notifier, getCreated: () => createdData, getEvents: () => events };
  }

  it('routes first to original technician with fresh codes and ₹0 warranty flags', async () => {
    const { svc, notifier, getCreated, getEvents } = makeService({
      pool: [
        { technicianId: 'tech-2', userId: 'u-2', fullName: 'Tech Two', phone: '222', activeJobs: 0 },
        { technicianId: 'tech-1', userId: 'u-1', fullName: 'Tech One', phone: '111', activeJobs: 3 },
      ],
    });
    await svc.reopen(ACTOR, 'wo-1', { reason: 'Same cooling fault returned' }, 'reopen_key_001');
    const created = getCreated();
    expect(created.isWarrantyReopen).toBe(true);
    expect(created.reopenedFromId).toBe('wo-1');
    expect(created.warrantyRootId).toBe('wo-1');
    expect(created.status).toBe('ASSIGNED');
    expect(created.assignedTechnicianId).toBe('tech-1');
    expect(created.startOtp).toBe('123456');
    expect(created.happyCode).toBe('123456');
    expect(created.urgency).toBe('HIGH');
    expect(notifier.toTechnician).toHaveBeenCalledWith(
      'wo-reopen-1',
      'tech-1',
      'ASSIGNED',
      expect.objectContaining({ ring: true }),
    );
    expect(notifier.toAdmins).toHaveBeenCalledWith('wo-reopen-1', 'REOPENED');
    expect(getEvents().some((e) => e.type === 'WARRANTY_REOPENED')).toBe(true);
  });

  it('rejects non-completed work orders', async () => {
    const { svc } = makeService({ sourceStatus: 'IN_PROGRESS' });
    await expect(svc.reopen(ACTOR, 'wo-1', { reason: 'Still broken' })).rejects.toThrow(ConflictException);
  });

  it('rejects expired warranty window (> 30 days)', async () => {
    const { svc } = makeService({ completedAt: daysAgo(31) });
    await expect(svc.reopen(ACTOR, 'wo-1', { reason: 'Cooling dropped' })).rejects.toThrow(
      UnprocessableEntityException,
    );
  });

  it('rejects duplicate reopen when one is already active', async () => {
    const { svc } = makeService({
      activeReopen: { id: 'wo-active', requestNumber: 'MBX-WO-000008' },
    });
    await expect(svc.reopen(ACTOR, 'wo-1', { reason: 'Cooling dropped' })).rejects.toThrow(ConflictException);
  });

  it('rejects reopen with REOPEN_BILL_NOT_ISSUED before the final invoice is issued', async () => {
    const { svc } = makeService({ invoiceIssued: false });
    await expect(
      svc.reopen(ACTOR, 'wo-1', { reason: 'Cooling dropped again' }),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ errorCode: 'REOPEN_BILL_NOT_ISSUED' }),
    });
  });

  it('leaves PENDING_ASSIGNMENT when no eligible org technician exists (never routes outside org)', async () => {
    const { svc, notifier, getCreated } = makeService({ pool: [] });
    await svc.reopen(ACTOR, 'wo-1', { reason: 'Issue returned again' });
    expect(getCreated().status).toBe('PENDING_ASSIGNMENT');
    expect(getCreated().assignedTechnicianId).toBeNull();
    expect(notifier.toTechnician).not.toHaveBeenCalled();
  });
});

describe('B2bJobService.markNotAvailable (org-only transfer chain)', () => {
  function makeJobService(opts: {
    techId: string;
    unavailableIds: string[];
    isWarrantyReopen?: boolean;
    orgPool: Array<{ technicianId: string; userId: string; fullName: string; skills: Array<{ id: string; slug: string }> }>;
  }) {
    const events: any[] = [];
    let updatedData: any = null;
    const wo = {
      id: 'wo-r1',
      organizationId: 'org-1',
      branchPinCode: '400651',
      categorySlug: 'ac-repair',
      serviceTitle: 'AC Repair',
      branchName: 'Main',
      status: 'ASSIGNED',
      version: 2,
      assignedTechnicianId: opts.techId,
      isWarrantyReopen: opts.isWarrantyReopen ?? true,
      unavailableTechnicianIds: opts.unavailableIds,
    };
    const tx = {
      $queryRaw: jest.fn(async () => [{ id: wo.id }]),
      b2bWorkOrder: {
        findUnique: jest.fn(async () => wo),
        updateMany: jest.fn(async ({ data }: any) => {
          updatedData = data;
          return { count: 1 };
        }),
        groupBy: jest.fn(async () => []),
      },
      b2bTechnicianAssignment: {
        findMany: jest.fn(async () =>
          opts.orgPool.map((t) => ({
            technicianId: t.technicianId,
            technician: {
              id: t.technicianId,
              userId: t.userId,
              fullName: t.fullName,
              user: { phone: '9999999999' },
              skills: t.skills,
            },
          })),
        ),
      },
      category: {
        findFirst: jest.fn(async () => ({ id: 'cat-ac', slug: 'ac-repair', parentId: null })),
      },
      b2bWorkOrderEvent: {
        create: jest.fn(async ({ data }: any) => {
          events.push(data);
        }),
      },
    };
    const prisma: any = {
      technicianProfile: {
        findUnique: jest.fn(async () => ({
          id: opts.techId,
          userId: `u-${opts.techId}`,
          fullName: opts.techId === 'tech-1' ? 'Tech One' : 'Tech Two',
          workforceMode: 'JOB_BASED',
          onboardingStatus: 'APPROVED',
          user: { isActive: true, phone: '9999999999' },
          skills: [{ id: 'cat-ac', slug: 'ac-repair' }],
        })),
      },
      category: { findMany: jest.fn(async () => []) },
      $transaction: jest.fn(async (fn: any) => fn(tx)),
    };
    const notifier: any = {
      toTechnician: jest.fn(async () => undefined),
      toAdmins: jest.fn(),
    };
    const dayReports: any = {
      assertNotLocked: jest.fn(async () => undefined),
      settleJob: jest.fn(async () => new Set<string>()),
    };
    const svc = new B2bJobService(
      prisma,
      { urlsFor: jest.fn(async (a: any[]) => a) } as any,
      {} as any,
      {} as any,
      notifier,
      {} as any,
      dayReports,
      {} as any,
    );
    return { svc, notifier, dayReports, events, getUpdated: () => updatedData };
  }

  it('rejects short reason (< 5 chars)', async () => {
    const { svc } = makeJobService({
      techId: 'tech-1',
      unavailableIds: [],
      orgPool: [],
    });
    await expect(svc.markNotAvailable('u-tech-1', 'wo-r1', { reason: 'busy' })).rejects.toThrow(
      BadRequestException,
    );
  });

  it('blocks markNotAvailable on a 1-technician org with NO_OTHER_ORG_TECHNICIAN', async () => {
    const { svc } = makeJobService({
      techId: 'tech-1',
      unavailableIds: [],
      orgPool: [
        { technicianId: 'tech-1', userId: 'u-tech-1', fullName: 'Tech One', skills: [{ id: 'cat-ac', slug: 'ac-repair' }] },
      ],
    });
    await expect(
      svc.markNotAvailable('u-tech-1', 'wo-r1', { reason: 'Out of city today' }),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ errorCode: 'NO_OTHER_ORG_TECHNICIAN' }),
    });
  });

  it('transfers Tech 1 → Tech 2 in a 2-tech org, then blocks Tech 2', async () => {
    const twoTechPool = [
      { technicianId: 'tech-1', userId: 'u-tech-1', fullName: 'Tech One', skills: [{ id: 'cat-ac', slug: 'ac-repair' }] },
      { technicianId: 'tech-2', userId: 'u-tech-2', fullName: 'Tech Two', skills: [{ id: 'cat-ac', slug: 'ac-repair' }] },
    ];
    const step1 = makeJobService({ techId: 'tech-1', unavailableIds: [], orgPool: twoTechPool });
    const res = await step1.svc.markNotAvailable('u-tech-1', 'wo-r1', {
      reason: 'Already handling another site emergency',
    });
    expect(res).toEqual({
      transferred: true,
      workOrderId: 'wo-r1',
      toTechnicianName: 'Tech Two',
    });
    expect(step1.getUpdated().assignedTechnicianId).toBe('tech-2');
    expect(step1.getUpdated().unavailableTechnicianIds).toEqual(['tech-1']);
    expect(step1.events.map((e) => e.type)).toEqual(['REOPEN_UNAVAILABLE', 'REASSIGNED']);
    expect(step1.dayReports.assertNotLocked).toHaveBeenCalledWith('tech-1');
    expect(step1.dayReports.settleJob).toHaveBeenCalledWith('wo-r1', expect.anything());
    expect(step1.notifier.toTechnician).toHaveBeenCalledWith(
      'wo-r1',
      'tech-2',
      'ASSIGNED',
      expect.objectContaining({ ring: true }),
    );

    const step2 = makeJobService({ techId: 'tech-2', unavailableIds: ['tech-1'], orgPool: twoTechPool });
    await expect(
      step2.svc.markNotAvailable('u-tech-2', 'wo-r1', { reason: 'Also out of station' }),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ errorCode: 'NO_OTHER_ORG_TECHNICIAN' }),
    });
  });

  it('rejects markNotAvailable on non-warranty jobs', async () => {
    const { svc } = makeJobService({
      techId: 'tech-1',
      unavailableIds: [],
      isWarrantyReopen: false,
      orgPool: [],
    });
    await expect(
      svc.markNotAvailable('u-tech-1', 'wo-r1', { reason: 'Cannot attend now' }),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ errorCode: 'NOT_WARRANTY_REOPEN' }),
    });
  });
});

describe('B2bJobService.previousAudit privacy', () => {
  it('redacts OTPs, prices, admin names, and invoice events for BUSINESS audience', async () => {
    const prisma: any = {
      b2bWorkOrder: {
        findUnique: jest.fn(async () => ({
          id: 'wo-2',
          requestNumber: 'MBX-WO-000002',
          isWarrantyReopen: true,
          reopenedFromId: 'wo-1',
          warrantyRootId: 'wo-1',
          reopenCount: 1,
          reopenReason: 'Issue returned',
          warrantyExpiresAt: daysFromNow(20),
          createdAt: daysAgo(1),
        })),
        findMany: jest.fn(async () => [
          {
            id: 'wo-1',
            requestNumber: 'MBX-WO-000001',
            status: 'CLOSED',
            serviceTitle: 'AC Repair',
            categoryName: 'AC Repair',
            issueSummary: 'Not cooling',
            branchName: 'Main',
            branchAddress: 'Road 1',
            branchCity: 'Mumbai',
            branchPinCode: '400651',
            assignedTechnicianName: 'Tech One',
            isWarrantyReopen: false,
            reopenReason: null,
            reopenCount: 0,
            resolution: 'RESOLVED',
            workSummary: 'Replaced capacitor',
            issueCause: 'WEAR_AND_TEAR',
            diagnosisNotes: 'Weak capacitor',
            diagnosedAt: daysAgo(5),
            noPartsUsed: false,
            startedAt: daysAgo(5),
            completedAt: daysAgo(5),
            verifiedAt: daysAgo(5),
            createdAt: daysAgo(6),
            attachments: [],
            jobPhotos: [],
            parts: [
              {
                id: 'p-1',
                name: 'Capacitor',
                partCode: 'CAP-1',
                partNumber: null,
                serialNumber: null,
                quantity: 1,
                unit: 'pcs',
                notes: null,
                photoId: null,
                status: 'CONFIRMED',
                createdAt: daysAgo(5),
              },
            ],
            remarks: [],
            events: [
              {
                id: 'e-1',
                type: 'ASSIGNED',
                fromStatus: 'PENDING_ASSIGNMENT',
                toStatus: 'ASSIGNED',
                actorType: 'ADMIN',
                actorName: 'Real Staff Name',
                note: 'Dispatched',
                createdAt: daysAgo(5),
              },
              {
                id: 'e-2',
                type: 'INVOICE_ISSUED',
                fromStatus: 'VERIFIED',
                toStatus: 'CLOSED',
                actorType: 'ADMIN',
                actorName: 'Real Staff Name',
                note: 'Rs 1000',
                createdAt: daysAgo(4),
              },
            ],
          },
        ]),
      },
    };
    const svc = new B2bJobService(
      prisma,
      { urlsFor: jest.fn(async (a: any[]) => a.map((x) => ({ ...x, url: `https://cdn/${x.id}` }))) } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    const audit = await svc.previousAudit('wo-2', { audience: 'BUSINESS' });
    expect(audit.totalPriorVisits).toBe(1);
    const visit = audit.visits[0];
    expect(visit.timeline).toHaveLength(1);
    expect(visit.timeline[0].actorName).toBe('Mubryx team');
    expect((visit.parts[0] as any).status).toBeUndefined();
    expect(JSON.stringify(audit)).not.toContain('Real Staff Name');
    expect(JSON.stringify(audit)).not.toContain('startOtp');
    expect(JSON.stringify(audit)).not.toContain('happyCode');
  });
});

describe('B2bBillingService.prepare warranty pricing', () => {
  it('defaults SERVICE line to ₹0 with Free Warranty Revisit label on warranty reopens', async () => {
    const prisma: any = {
      b2bWorkOrder: {
        findUnique: jest.fn(async () => ({
          id: 'wo-r1',
          requestNumber: 'MBX-WO-000002',
          organizationId: 'org-1',
          branchId: 'br-1',
          branchName: 'Main',
          branchCode: 'BR-01',
          branchAddress: 'Street',
          branchCity: 'Surat',
          branchState: 'Gujarat',
          branchPinCode: '395001',
          status: 'VERIFIED',
          isWarrantyReopen: true,
          reopenedFromId: 'wo-1',
          reopenCount: 1,
          reopenReason: 'Same fault',
          serviceId: 'svc-1',
          serviceTitle: 'VRV Diagnostic',
          categorySlug: 'ac-repair',
          categoryName: 'AC Repair',
          issueSummary: 'Same fault',
          completedAt: daysAgo(1),
          verifiedAt: daysAgo(1),
          organization: {
            id: 'org-1',
            internalCode: 'ORG-1',
            legalName: 'Org',
            displayName: 'Org',
            businessType: 'HOSPITAL',
          },
          parts: [],
          invoice: null,
        })),
      },
      service: {
        findUnique: jest.fn(async () => ({
          id: 'svc-1',
          title: 'VRV Diagnostic',
          price: 1499,
          discountPrice: 1199,
          duration: '90 mins',
        })),
      },
      b2bInvoice: {
        findFirst: jest.fn(async () => null),
      },
    };
    const svc = new B2bBillingService(
      prisma,
      {} as any,
      { detail: jest.fn(async () => ({})) } as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const result = await svc.prepare('wo-r1');
    expect(result.workOrder.isWarrantyReopen).toBe(true);
    expect(result.workOrder.billingStage).toBe('WARRANTY_COVERED');
    expect(result.rootInvoice).toBeNull();
    expect(result.suggestedLines[0].lineType).toBe('SERVICE');
    expect(result.suggestedLines[0].unitPricePaise).toBe(0);
    expect(result.suggestedLines[0].description).toContain('Free Warranty Revisit');
  });
});

describe('New Fault closure & never-reset 30-day warranty rule', () => {
  it('disables canReopen on a visit closed as NEW_FAULT_NOT_COVERED', () => {
    const meta = computeWarrantyMeta(
      {
        id: 'wo-nf',
        status: 'CLOSED',
        resolution: 'NEW_FAULT_NOT_COVERED',
        isWarrantyReopen: true,
        reopenedFromId: 'wo-1',
        warrantyRootId: 'wo-1',
        warrantyExpiresAt: daysFromNow(15),
        reopenCount: 1,
        reopenReason: 'Same AC stopped',
        completedAt: daysAgo(1),
        verifiedAt: daysAgo(1),
      },
      null,
      NOW,
    );
    expect(meta.canReopen).toBe(false);
    expect(meta.warrantyDaysLeft).toBe(15);
  });

  it('rejects reopening a visit closed as NEW_FAULT_NOT_COVERED with REOPEN_NEW_FAULT_CLOSED', async () => {
    const tx = {
      $queryRaw: jest.fn(async () => [{ id: 'wo-nf' }]),
      b2bWorkOrder: {
        findFirst: jest.fn(async () => ({
          id: 'wo-nf',
          requestNumber: 'MBX-WO-000010',
          organizationId: 'org-1',
          branchId: 'br-1',
          status: 'CLOSED',
          resolution: 'NEW_FAULT_NOT_COVERED',
          warrantyRootId: 'wo-1',
          warrantyExpiresAt: daysFromNow(15),
          completedAt: daysAgo(1),
          verifiedAt: daysAgo(1),
        })),
      },
    };
    const prisma: any = {
      b2bMember: { findFirst: jest.fn(async () => ({ fullName: 'Owner' })) },
      b2bWorkOrder: { findUnique: jest.fn(async () => null) },
      $transaction: jest.fn(async (fn: any) => fn(tx)),
    };
    const svc = new B2bWorkOrderService(prisma, {} as any, {} as any, {} as any, {} as any);
    await expect(
      svc.reopen(ACTOR, 'wo-nf', { reason: 'Trying to reopen rejected fault' }),
    ).rejects.toThrow(ConflictException);
  });

  it('markNewFault closes as CLOSED/NEW_FAULT_NOT_COVERED with reason only (no photo or cause required)', async () => {
    let updatedData: any = null;
    const events: any[] = [];
    const tx = {
      $queryRaw: jest.fn(async () => [{ id: 'wo-r1' }]),
      b2bWorkOrder: {
        findUnique: jest.fn(async () => ({
          id: 'wo-r1',
          version: 3,
          status: 'IN_PROGRESS',
          assignedTechnicianId: 'tech-1',
          isWarrantyReopen: true,
          diagnosedAt: null,
          issueCause: null,
        })),
        updateMany: jest.fn(async ({ data }: any) => {
          updatedData = data;
          return { count: 1 };
        }),
      },
      b2bWorkOrderEvent: {
        create: jest.fn(async ({ data }: any) => {
          events.push(data);
        }),
      },
    };
    const prisma: any = {
      technicianProfile: {
        findUnique: jest.fn(async () => ({
          id: 'tech-1',
          userId: 'u-tech-1',
          fullName: 'Tech One',
          workforceMode: 'JOB_BASED',
          onboardingStatus: 'APPROVED',
          user: { isActive: true, phone: '9999999999' },
          skills: [{ id: 'cat-ac', slug: 'ac-repair' }],
        })),
      },
      category: { findMany: jest.fn(async () => []) },
      b2bTechnicianAssignment: {
        findMany: jest.fn(async () => [
          { organizationId: 'org-1', coveredPinCodes: ['400651'], organization: { displayName: 'Org 1' } },
        ]),
      },
      b2bWorkOrder: {
        findFirst: jest.fn(async () => ({
          id: 'wo-r1',
          organizationId: 'org-1',
          status: 'IN_PROGRESS',
          version: 3,
        })),
      },
      $transaction: jest.fn(async (fn: any) => fn(tx)),
    };
    const notifier: any = {
      toTechnician: jest.fn(async () => undefined),
      toAdmins: jest.fn(),
    };
    const dayReports: any = { assertNotLocked: jest.fn(async () => undefined) };
    const svc = new B2bJobService(prisma, {} as any, {} as any, {} as any, notifier, {} as any, dayReports, {} as any);
    jest.spyOn(svc, 'view').mockResolvedValue({ id: 'wo-r1' } as any);

    await svc.markNewFault('u-tech-1', 'wo-r1', {
      explanation: 'Original visit fixed gas leak; PCB burnt due to voltage surge today.',
    });
    expect(updatedData.status).toBe('CLOSED');
    expect(updatedData.resolution).toBe('NEW_FAULT_NOT_COVERED');
    expect(updatedData.issueCause).toBeNull();
    expect(events[0].type).toBe('NEW_FAULT_CLOSED');
    expect(notifier.toAdmins).toHaveBeenCalledWith('wo-r1', 'NEW_FAULT_CLOSED');
  });

  it('previousAudit ADMIN view returns complete allChainVisits with counts', async () => {
    const rootDone = daysAgo(12);
    const rootExpiry = new Date(rootDone.getTime() + B2B_WARRANTY_MS);
    const makeRow = (id: string, num: string, reopen: boolean, count: number, created: Date, resolution: string) => ({
      id,
      requestNumber: num,
      status: 'CLOSED',
      serviceTitle: 'AC Repair',
      categoryName: 'AC Repair',
      issueSummary: 'Issue',
      branchName: 'Main',
      branchAddress: 'Rd',
      branchCity: 'Surat',
      branchPinCode: '395001',
      assignedTechnicianName: 'Tech One',
      isWarrantyReopen: reopen,
      reopenReason: reopen ? 'Returned' : null,
      reopenCount: count,
      warrantyExpiresAt: reopen ? rootExpiry : null,
      resolution,
      workSummary: 'Done',
      issueCause: 'TECHNICAL_FAULT',
      diagnosisNotes: null,
      diagnosedAt: created,
      noPartsUsed: true,
      startedAt: created,
      completedAt: reopen ? daysAgo(2) : rootDone,
      verifiedAt: reopen ? daysAgo(2) : rootDone,
      createdAt: created,
      attachments: [],
      jobPhotos: [],
      parts: [],
      remarks: [],
      events: [],
    });
    const prisma: any = {
      b2bWorkOrder: {
        findUnique: jest.fn(async () => ({
          id: 'wo-3',
          requestNumber: 'MBX-WO-000003',
          isWarrantyReopen: true,
          reopenedFromId: 'wo-2',
          warrantyRootId: 'wo-1',
          reopenCount: 2,
          reopenReason: 'New issue',
          warrantyExpiresAt: rootExpiry,
          completedAt: daysAgo(1),
          verifiedAt: daysAgo(1),
          createdAt: daysAgo(1),
        })),
        findMany: jest.fn(async () => [
          makeRow('wo-1', 'MBX-WO-000001', false, 0, daysAgo(13), 'RESOLVED'),
          makeRow('wo-2', 'MBX-WO-000002', true, 1, daysAgo(6), 'RESOLVED'),
          makeRow('wo-3', 'MBX-WO-000003', true, 2, daysAgo(1), 'NEW_FAULT_NOT_COVERED'),
        ]),
      },
    };
    const svc = new B2bJobService(prisma, { urlsFor: jest.fn(async () => []) } as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    const audit: any = await svc.previousAudit('wo-3', { audience: 'ADMIN' });
    expect(audit.rootRequestNumber).toBe('MBX-WO-000001');
    expect(audit.totalChainVisits).toBe(3);
    expect(audit.totalReopens).toBe(2);
    expect(audit.newFaultCount).toBe(1);
    expect(audit.allChainVisits).toHaveLength(3);
    expect(audit.warrantyExpiresAt).toBe(rootExpiry.toISOString());
    expect(audit.visits).toHaveLength(2);
  });
});
