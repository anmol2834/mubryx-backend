import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { B2bBillingService } from './services/b2b-billing.service';

describe('B2B Invoice Owner Review (Accept / Reject) & Admin Reissue', () => {
  const ownerActor = {
    sessionId: 'sess_1',
    organizationId: 'org_1',
    memberId: 'mem_owner',
    isOwner: true,
    roles: ['ADMIN'],
    branchIds: ['br_1'],
  };

  const billingMemberActor = {
    ...ownerActor,
    memberId: 'mem_billing',
    isOwner: false,
    roles: ['BILLING_CONTACT'],
  };

  function buildHarness(initialStatus: 'ISSUED' | 'ACCEPTED' | 'DISPUTED' | 'SETTLED' = 'ISSUED') {
    const state: { invoice: any; events: any[] } = {
      invoice: {
        id: 'inv_1',
        seq: 12,
        invoiceNumber: 'MBX-B2B-20261222-0012',
        organizationId: 'org_1',
        branchId: 'br_1',
        workOrderId: 'wo_1',
        status: initialStatus,
        revisionNumber: 1,
        organizationLegalName: 'Sunrise Hostels LLP',
        organizationName: 'Sunrise Hostels',
        organizationCode: 'SUNR-01',
        organizationGstin: null,
        branchName: 'Main Campus',
        branchCode: 'BR-01',
        branchAddress: '12 Ring Road',
        branchCity: 'Ahmedabad',
        branchState: 'Gujarat',
        branchPinCode: '380015',
        requestNumber: 'MBX-WO-000012',
        serviceId: 'svc_1',
        serviceTitle: 'AC General Service',
        categoryName: 'AC Repair',
        technicianName: 'Anmol Sinha',
        issueCause: 'TECHNICAL_FAULT',
        workSummary: 'Cleaned coils and verified cooling.',
        resolution: 'RESOLVED',
        serviceDate: new Date('2026-12-22T08:00:00Z'),
        completedAt: new Date('2026-12-22T09:00:00Z'),
        serviceChargePaise: 50000,
        sparePartsPaise: 100000,
        otherFeesPaise: 0,
        subtotalPaise: 150000,
        gstRatePercent: 18,
        isInterState: false,
        placeOfSupply: 'Gujarat (24)',
        cgstPaise: 13500,
        sgstPaise: 13500,
        igstPaise: 0,
        taxPaise: 27000,
        totalPaise: 177000,
        notes: 'Initial note',
        dueDate: new Date('2027-01-06T12:00:00Z'),
        issuedAt: new Date('2026-12-22T10:00:00Z'),
        issuedByAdminId: 'adm_1',
        issuedByAdminName: 'Billing Admin',
        acceptedAt: initialStatus === 'ACCEPTED' ? new Date('2026-12-22T11:00:00Z') : null,
        acceptedByMemberId: initialStatus === 'ACCEPTED' ? 'mem_owner' : null,
        acceptedByMemberName: initialStatus === 'ACCEPTED' ? 'Anmol Owner' : null,
        rejectedAt: initialStatus === 'DISPUTED' ? new Date('2026-12-22T11:00:00Z') : null,
        rejectedByMemberId: initialStatus === 'DISPUTED' ? 'mem_owner' : null,
        rejectedByMemberName: initialStatus === 'DISPUTED' ? 'Anmol Owner' : null,
        rejectionReason: initialStatus === 'DISPUTED' ? 'Spare part price is ₹800 not ₹1000' : null,
        reissuedAt: null,
        reissuedByAdminId: null,
        reissuedByAdminName: null,
        reissueNote: null,
        revisionHistory:
          initialStatus === 'DISPUTED'
            ? [
                {
                  revisionNumber: 1,
                  outcome: 'REJECTED',
                  issuedAt: '2026-12-22T10:00:00.000Z',
                  issuedByAdminName: 'Billing Admin',
                  subtotalPaise: 150000,
                  taxPaise: 27000,
                  totalPaise: 177000,
                  serviceChargePaise: 50000,
                  sparePartsPaise: 100000,
                  otherFeesPaise: 0,
                  organizationGstin: null,
                  isInterState: false,
                  placeOfSupply: 'Gujarat (24)',
                  dueDate: '2027-01-06T12:00:00.000Z',
                  notes: 'Initial note',
                  lines: [],
                  rejectedAt: '2026-12-22T11:00:00.000Z',
                  rejectedByMemberName: 'Anmol Owner',
                  rejectionReason: 'Spare part price is ₹800 not ₹1000',
                  reissuedAt: null,
                  reissuedByAdminName: null,
                  reissueNote: null,
                },
              ]
            : [],
        settledAt: initialStatus === 'SETTLED' ? new Date('2026-12-22T12:00:00Z') : null,
        settledReference: initialStatus === 'SETTLED' ? 'UTR123' : null,
        pdfStorageKey: 'b2b/invoices/org_1/old.pdf',
        pdfGeneratedAt: new Date('2026-12-22T10:00:00Z'),
        lines: [
          {
            id: 'line_1',
            invoiceId: 'inv_1',
            sortOrder: 0,
            lineType: 'SERVICE',
            description: 'AC General Service',
            partCode: null,
            sourcePartId: null,
            hsnSacCode: '998719',
            quantity: 1,
            unit: 'service',
            unitPricePaise: 50000,
            totalPaise: 50000,
            createdAt: new Date(),
          },
          {
            id: 'line_2',
            invoiceId: 'inv_1',
            sortOrder: 1,
            lineType: 'SPARE_PART',
            description: 'Capacitor',
            partCode: 'CAP-1',
            sourcePartId: null,
            hsnSacCode: '8415',
            quantity: 1,
            unit: 'pcs',
            unitPricePaise: 100000,
            totalPaise: 100000,
            createdAt: new Date(),
          },
        ],
      },
      events: [],
    };

    const prisma: any = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn().mockImplementation(async (fn) => fn(prisma)),
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'adm_1',
          name: 'Billing Admin',
          email: 'billing@mubryx.com',
        }),
      },
      b2bMember: {
        findFirst: jest.fn().mockResolvedValue({ fullName: 'Anmol Owner' }),
      },
      b2bInvoice: {
        findUnique: jest.fn().mockImplementation(async () => ({ ...state.invoice })),
        findFirst: jest.fn().mockImplementation(async () => ({ ...state.invoice })),
        update: jest.fn().mockImplementation(async ({ data }) => {
          const { lines, ...rest } = data;
          Object.assign(state.invoice, rest);
          if (lines?.create) {
            state.invoice.lines = lines.create.map((l: any, idx: number) => ({
              id: `line_new_${idx + 1}`,
              invoiceId: state.invoice.id,
              ...l,
            }));
          }
          return { ...state.invoice };
        }),
        updateMany: jest.fn().mockImplementation(async ({ where, data }) => {
          const allowed = where.status?.in ?? [where.status];
          if (allowed.includes(state.invoice.status)) {
            Object.assign(state.invoice, data);
            return { count: 1 };
          }
          return { count: 0 };
        }),
      },
      b2bInvoiceLine: {
        deleteMany: jest.fn().mockImplementation(async () => {
          state.invoice.lines = [];
          return { count: 2 };
        }),
      },
      b2bWorkOrderEvent: {
        create: jest.fn().mockImplementation(async ({ data }) => {
          state.events.push(data);
          return data;
        }),
      },
    };

    const audit: any = { log: jest.fn().mockResolvedValue(undefined) };
    const pdfGenerator: any = {
      generateTaxInvoicePdf: jest.fn().mockResolvedValue(Buffer.from('%PDF-1.4 mock')),
    };
    const notifier: any = {
      toAdmins: jest.fn(),
      toPortalInvoice: jest.fn(),
    };
    const storage: any = {
      upload: jest.fn().mockResolvedValue({}),
      getObjectBuffer: jest.fn(),
    };

    const service = new B2bBillingService(
      prisma,
      audit,
      {} as any,
      pdfGenerator,
      notifier,
      storage,
    );

    return { service, state, audit, pdfGenerator, notifier, storage };
  }

  it('rejects non-owner accept and reject calls with 403', async () => {
    const h = buildHarness('ISSUED');
    await expect(h.service.acceptForOwner(billingMemberActor, 'inv_1')).rejects.toThrow(
      ForbiddenException,
    );
    await expect(
      h.service.rejectForOwner(billingMemberActor, 'inv_1', {
        reason: 'Wrong amount quoted',
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('owner accepts ISSUED bill -> permanently locks ACCEPTED and blocks future reject/reissue', async () => {
    const h = buildHarness('ISSUED');
    const accepted = await h.service.acceptForOwner(ownerActor, 'inv_1');

    expect(accepted.status).toBe('ACCEPTED');
    expect(accepted.acceptedByMemberName).toBe('Anmol Owner');
    expect(h.notifier.toAdmins).toHaveBeenCalledWith('wo_1', 'INVOICE_ACCEPTED');
    expect(h.notifier.toPortalInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'ACCEPTED' }),
      'INVOICE_ACCEPTED',
    );
    expect(h.pdfGenerator.generateTaxInvoicePdf).toHaveBeenCalledTimes(1);

    // Owner cannot reject after acceptance
    await expect(
      h.service.rejectForOwner(ownerActor, 'inv_1', {
        reason: 'Changed my mind later',
      }),
    ).rejects.toThrow(ConflictException);

    // Admin cannot edit/reissue after acceptance
    await expect(
      h.service.reissueInvoice(
        'inv_1',
        {
          lines: [
            {
              lineType: 'SERVICE',
              description: 'AC General Service',
              quantity: 1,
              unitPricePaise: 10000,
            },
          ],
        },
        'adm_1',
      ),
    ).rejects.toThrow(ConflictException);
  });

  it('owner rejects ISSUED bill with reason -> DISPUTED + immutable revisionHistory snapshot', async () => {
    const h = buildHarness('ISSUED');

    await expect(
      h.service.rejectForOwner(ownerActor, 'inv_1', { reason: 'no' }),
    ).rejects.toThrow(BadRequestException);

    const rejected = await h.service.rejectForOwner(ownerActor, 'inv_1', {
      reason: 'Capacitor price should be ₹800 instead of ₹1000',
    });

    expect(rejected.status).toBe('DISPUTED');
    expect(rejected.rejectionReason).toBe('Capacitor price should be ₹800 instead of ₹1000');
    expect(rejected.revisionHistory).toHaveLength(1);
    expect(rejected.revisionHistory[0].totalPaise).toBe(177000);
    expect(h.notifier.toAdmins).toHaveBeenCalledWith('wo_1', 'INVOICE_DISPUTED');

    // Admin cannot settle a DISPUTED invoice before revising & reissuing it
    await expect(h.service.settleInvoice('inv_1', {}, 'adm_1')).rejects.toThrow(
      ConflictException,
    );
  });

  it('admin cannot reissue an invoice that is still ISSUED (not rejected)', async () => {
    const h = buildHarness('ISSUED');
    await expect(
      h.service.reissueInvoice(
        'inv_1',
        {
          lines: [
            {
              lineType: 'SERVICE',
              description: 'AC General Service',
              quantity: 1,
              unitPricePaise: 40000,
            },
          ],
        },
        'adm_1',
      ),
    ).rejects.toThrow(ConflictException);
  });

  it('admin edits and reissues DISPUTED bill -> Rev 2, recalculated 18% GST, cleared active rejection, history preserved', async () => {
    const h = buildHarness('DISPUTED');
    const reissued = await h.service.reissueInvoice(
      'inv_1',
      {
        reissueNote: 'Updated capacitor price to ₹800 per owner note',
        notes: 'Revised invoice',
        lines: [
          {
            lineType: 'SERVICE',
            description: 'AC General Service',
            quantity: 1,
            unitPricePaise: 50000,
          },
          {
            lineType: 'SPARE_PART',
            description: 'Capacitor',
            quantity: 1,
            unitPricePaise: 80000,
          },
        ],
      },
      'adm_1',
    );

    expect(reissued.status).toBe('ISSUED');
    expect(reissued.revisionNumber).toBe(2);
    expect(reissued.subtotalPaise).toBe(130000);
    expect(reissued.taxPaise).toBe(23400);
    expect(reissued.cgstPaise).toBe(11700);
    expect(reissued.sgstPaise).toBe(11700);
    expect(reissued.totalPaise).toBe(153400);
    expect(reissued.rejectionReason).toBeNull();
    expect(reissued.reissueNote).toBe('Updated capacitor price to ₹800 per owner note');
    expect(reissued.revisionHistory).toHaveLength(1);
    expect(reissued.revisionHistory[0].reissueNote).toBe(
      'Updated capacitor price to ₹800 per owner note',
    );
    expect(h.notifier.toAdmins).toHaveBeenCalledWith('wo_1', 'INVOICE_REISSUED');
    expect(h.notifier.toPortalInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'ISSUED', revisionNumber: 2 }),
      'INVOICE_REISSUED',
    );
  });

  it('allows settling an ACCEPTED invoice and blocks reissuing a SETTLED invoice', async () => {
    const h = buildHarness('ACCEPTED');
    const settled = await h.service.settleInvoice('inv_1', { reference: 'NEFT-99' }, 'adm_1');
    expect(settled.status).toBe('SETTLED');
    expect(settled.settledReference).toBe('NEFT-99');

    await expect(
      h.service.reissueInvoice(
        'inv_1',
        {
          lines: [
            {
              lineType: 'SERVICE',
              description: 'AC General Service',
              quantity: 1,
              unitPricePaise: 50000,
            },
          ],
        },
        'adm_1',
      ),
    ).rejects.toThrow(ConflictException);
  });
});
