import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { B2bActor } from './b2b.decorators';
import { toCapabilities } from './b2b.mappers';
import {
  aggregateBillingStatus,
  B2bBillingService,
  computeGstBreakdown,
  computeLineTotalPaise,
  formatB2bInvoiceNumber,
  workOrderBillingStage,
} from './services/b2b-billing.service';
import {
  B2bPdfInvoiceService,
  paiseToINRWords,
  PrintableB2bInvoice,
  sanitizePdfText,
} from './services/b2b-pdf-invoice.service';

describe('B2B Billing & Invoicing', () => {
  describe('Pure pricing, GST & billing stage helpers', () => {
    it('computes exact line totals in integer paise without floating drift', () => {
      expect(computeLineTotalPaise(49900, 1)).toBe(49900);
      expect(computeLineTotalPaise(15050, 2.5)).toBe(37625);
      expect(computeLineTotalPaise(0, 3)).toBe(0);
      expect(() => computeLineTotalPaise(-100, 1)).toThrow(BadRequestException);
      expect(() => computeLineTotalPaise(100, 0)).toThrow(BadRequestException);
    });

    it('computes exact 18% intra-state CGST + SGST with no platform or delivery fees', () => {
      const gst = computeGstBreakdown(
        [
          { lineType: 'SERVICE', totalPaise: 59900 },
          { lineType: 'SPARE_PART', totalPaise: 125000 },
          { lineType: 'OTHER_FEE', totalPaise: 15000 },
        ],
        false,
      );

      expect(gst.serviceChargePaise).toBe(59900);
      expect(gst.sparePartsPaise).toBe(125000);
      expect(gst.otherFeesPaise).toBe(15000);
      expect(gst.subtotalPaise).toBe(199900);
      // 18% of 199900 = 35982 -> CGST 17991 + SGST 17991
      expect(gst.gstRatePercent).toBe(18);
      expect(gst.taxPaise).toBe(35982);
      expect(gst.cgstPaise + gst.sgstPaise).toBe(gst.taxPaise);
      expect(gst.igstPaise).toBe(0);
      expect(gst.totalPaise).toBe(235882);
      expect((gst as unknown as Record<string, unknown>).platformFeePaise).toBeUndefined();
      expect((gst as unknown as Record<string, unknown>).deliveryFeePaise).toBeUndefined();
    });

    it('handles odd-paise CGST + SGST rounding invariant cleanly and inter-state IGST 18%', () => {
      const oddIntra = computeGstBreakdown(
        [{ lineType: 'SERVICE', totalPaise: 505 }],
        false,
      );
      // 18% of 505 = 90.9 -> 91 paise; floor(91/2) = 45, sgst = 46 -> sum = 91
      expect(oddIntra.taxPaise).toBe(91);
      expect(oddIntra.cgstPaise).toBe(45);
      expect(oddIntra.sgstPaise).toBe(46);
      expect(oddIntra.cgstPaise + oddIntra.sgstPaise).toBe(oddIntra.taxPaise);

      const inter = computeGstBreakdown(
        [{ lineType: 'SERVICE', totalPaise: 100000 }],
        true,
      );
      expect(inter.isInterState).toBe(true);
      expect(inter.cgstPaise).toBe(0);
      expect(inter.sgstPaise).toBe(0);
      expect(inter.igstPaise).toBe(18000);
      expect(inter.totalPaise).toBe(118000);
    });

    it('prioritizes branch/org billing status correctly (BILL_PENDING > IN_PROGRESS > ISSUED > IDLE)', () => {
      expect(workOrderBillingStage('IN_PROGRESS', false)).toBe('IN_PROGRESS');
      expect(workOrderBillingStage('WORK_SUBMITTED', false)).toBe('IN_PROGRESS');
      expect(workOrderBillingStage('VERIFIED', false)).toBe('BILL_PENDING');
      expect(workOrderBillingStage('CLOSED', false)).toBe('ISSUED');
      expect(workOrderBillingStage('VERIFIED', true)).toBe('ISSUED');

      expect(
        aggregateBillingStatus({ inProgress: 3, billPending: 1, issued: 5 }),
      ).toBe('BILL_PENDING');
      expect(
        aggregateBillingStatus({ inProgress: 2, billPending: 0, issued: 4 }),
      ).toBe('IN_PROGRESS');
      expect(
        aggregateBillingStatus({ inProgress: 0, billPending: 0, issued: 2 }),
      ).toBe('ISSUED');
      expect(
        aggregateBillingStatus({ inProgress: 0, billPending: 0, issued: 0 }),
      ).toBe('IDLE');
    });

    it('formats sequential invoice numbers in IST and INR words accurately including >= 20 Crore', () => {
      // 2026-12-10T20:00:00Z is 2026-12-11 01:30:00 IST -> invoice date must be 20261211
      const dt = new Date('2026-12-10T20:00:00Z');
      expect(formatB2bInvoiceNumber(dt, 7)).toBe('MBX-B2B-20261211-0007');
      expect(paiseToINRWords(235882)).toBe(
        'Indian Rupees Two Thousand Three Hundred Fifty Eight and Eighty Two Paise Only',
      );
      expect(paiseToINRWords(250_000_000_000)).not.toContain('undefined');
      expect(sanitizePdfText('Paid ₹1,500 → confirmed')).toBe('Paid Rs. 1,500 -> confirmed');
    });

    it('grants canReadBilling only to owners, ADMIN, and BILLING_CONTACT', () => {
      expect(toCapabilities({ isOwner: true, roles: ['MEMBER'] }).canReadBilling).toBe(
        true,
      );
      expect(toCapabilities({ isOwner: false, roles: ['ADMIN'] }).canReadBilling).toBe(
        true,
      );
      expect(
        toCapabilities({ isOwner: false, roles: ['BILLING_CONTACT'] }).canReadBilling,
      ).toBe(true);
      expect(
        toCapabilities({ isOwner: false, roles: ['COORDINATOR'] }).canReadBilling,
      ).toBe(false);
      expect(toCapabilities({ isOwner: false, roles: ['MEMBER'] }).canReadBilling).toBe(
        false,
      );
    });
  });

  describe('B2bPdfInvoiceService executive PDF generation', () => {
    it('generates a multi-line Mubryx letterhead tax invoice PDF buffer', async () => {
      const pdfService = new B2bPdfInvoiceService();
      const sample: PrintableB2bInvoice = {
        id: 'inv_sample_1',
        seq: 12,
        invoiceNumber: 'MBX-B2B-20261211-0012',
        organizationId: 'org_1',
        branchId: 'br_1',
        workOrderId: 'wo_1',
        status: 'ISSUED',
        organizationLegalName: 'Apex Hostel & Residency LLP',
        organizationName: 'Apex Hostel',
        organizationCode: 'APEX01',
        organizationGstin: '24AAHCA1234F1Z5',
        branchName: 'Navrangpura North Block',
        branchCode: 'NVG-01',
        branchAddress: 'Plot 14, Commerce Six Road',
        branchCity: 'Ahmedabad',
        branchState: 'Gujarat',
        branchPinCode: '380009',
        requestNumber: 'B2B-20261211-0042',
        serviceId: 'svc_ac_1',
        serviceTitle: 'Split AC Gas Refill & Deep Service',
        categoryName: 'AC Repair & HVAC',
        technicianName: 'Rakesh Sharma',
        issueCause: 'TECHNICAL_FAULT',
        workSummary: 'Pressure tested copper lines, replaced flare nut, charged R32 refrigerant.',
        resolution: 'RESOLVED',
        serviceDate: new Date('2026-12-10T09:00:00Z'),
        completedAt: new Date('2026-12-10T12:30:00Z'),
        serviceChargePaise: 149900,
        sparePartsPaise: 95000,
        otherFeesPaise: 25000,
        subtotalPaise: 269900,
        gstRatePercent: 18,
        isInterState: false,
        placeOfSupply: 'Gujarat (24)',
        cgstPaise: 24291,
        sgstPaise: 24291,
        igstPaise: 0,
        taxPaise: 48582,
        totalPaise: 318482,
        notes: 'Verified with branch warden; zero platform or delivery fees charged.',
        dueDate: new Date('2026-12-26T00:00:00Z'),
        issuedAt: new Date('2026-12-11T10:00:00Z'),
        issuedByAdminId: 'adm_1',
        issuedByAdminName: 'Anmol Admin',
        revisionNumber: 1,
        acceptedAt: null,
        acceptedByMemberId: null,
        acceptedByMemberName: null,
        rejectedAt: null,
        rejectedByMemberId: null,
        rejectedByMemberName: null,
        rejectionReason: null,
        reissuedAt: null,
        reissuedByAdminId: null,
        reissuedByAdminName: null,
        reissueNote: null,
        revisionHistory: [],
        settledAt: null,
        settledReference: null,
        settledByAdminId: null,
        pdfStorageKey: null,
        pdfGeneratedAt: null,
        createdAt: new Date('2026-12-11T10:00:00Z'),
        updatedAt: new Date('2026-12-11T10:00:00Z'),
        lines: [
          {
            id: 'line_1',
            invoiceId: 'inv_sample_1',
            sortOrder: 0,
            lineType: 'SERVICE',
            description: 'Split AC Gas Refill & Deep Service (Verified Override)',
            partCode: null,
            sourcePartId: null,
            hsnSacCode: '998719',
            quantity: 1,
            unit: 'service',
            unitPricePaise: 149900,
            totalPaise: 149900,
            createdAt: new Date(),
          },
          {
            id: 'line_2',
            invoiceId: 'inv_sample_1',
            sortOrder: 1,
            lineType: 'SPARE_PART',
            description: 'Dual Run Capacitor 50+5 uF Heavy Duty',
            partCode: 'CAP-50-HD',
            sourcePartId: 'part_1',
            hsnSacCode: '8532',
            quantity: 1,
            unit: 'pcs',
            unitPricePaise: 65000,
            totalPaise: 65000,
            createdAt: new Date(),
          },
          {
            id: 'line_3',
            invoiceId: 'inv_sample_1',
            sortOrder: 2,
            lineType: 'SPARE_PART',
            description: 'Brass Flare Union 1/2 inch',
            partCode: 'FLR-12-BR',
            sourcePartId: 'part_2',
            hsnSacCode: '7412',
            quantity: 2,
            unit: 'pcs',
            unitPricePaise: 15000,
            totalPaise: 30000,
            createdAt: new Date(),
          },
          {
            id: 'line_4',
            invoiceId: 'inv_sample_1',
            sortOrder: 3,
            lineType: 'OTHER_FEE',
            description: 'High-reach Outdoor Unit Ladder Support Charge',
            partCode: null,
            sourcePartId: null,
            hsnSacCode: '998719',
            quantity: 1,
            unit: 'visit',
            unitPricePaise: 25000,
            totalPaise: 25000,
            createdAt: new Date(),
          },
        ],
      };

      const pdf = await pdfService.generateTaxInvoicePdf(sample);
      expect(Buffer.isBuffer(pdf)).toBe(true);
      expect(pdf.length).toBeGreaterThan(2500);
      expect(pdf.subarray(0, 5).toString('utf8')).toBe('%PDF-');
    });
  });

  describe('B2bBillingService lifecycle & tenant isolation', () => {
    const makeHarness = () => {
      const tx = {
        $queryRaw: jest.fn().mockResolvedValue([]),
        b2bWorkOrder: {
          findUnique: jest.fn(),
          update: jest.fn().mockResolvedValue({}),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        b2bJobPart: {
          update: jest.fn().mockResolvedValue({}),
        },
        b2bInvoice: {
          create: jest.fn(),
          update: jest.fn(),
        },
        b2bWorkOrderEvent: {
          create: jest.fn().mockResolvedValue({}),
        },
      };

      const prisma = {
        $transaction: jest.fn(async (cb: (t: typeof tx) => unknown) => cb(tx)),
        b2bWorkOrder: {
          findUnique: jest.fn(),
          groupBy: jest.fn(),
          findMany: jest.fn(),
          count: jest.fn(),
        },
        b2bOrganization: { findMany: jest.fn() },
        b2bInvoice: {
          groupBy: jest.fn(),
          count: jest.fn(),
          findMany: jest.fn(),
          findUnique: jest.fn(),
          findFirst: jest.fn(),
          update: jest.fn(),
        },
        service: { findUnique: jest.fn(), findMany: jest.fn() },
        user: { findUnique: jest.fn().mockResolvedValue({ id: 'adm_1', name: 'Anmol Admin', email: 'admin@mubryx.com' }) },
      };

      const audit = { log: jest.fn().mockResolvedValue(undefined) };
      const workOrders = { detail: jest.fn().mockResolvedValue({ id: 'wo_1', job: { parts: [] } }) };
      const pdfGenerator = new B2bPdfInvoiceService();
      const notifier = {
        toAdmins: jest.fn(),
        toTechnician: jest.fn().mockResolvedValue(undefined),
      };
      const storage = {
        upload: jest.fn().mockResolvedValue('b2b/invoices/org_1/MBX-B2B-20261211-0001.pdf'),
        getObjectBuffer: jest.fn().mockResolvedValue(null),
      };

      const service = new B2bBillingService(
        prisma as never,
        audit as never,
        workOrders as never,
        pdfGenerator,
        notifier as never,
        storage as never,
      );

      return { service, prisma, tx, audit, notifier, storage };
    };

    it('rejects billing work orders before VERIFIED completion and prevents duplicate invoices', async () => {
      const { service, tx } = makeHarness();

      tx.b2bWorkOrder.findUnique.mockResolvedValueOnce({
        id: 'wo_1',
        requestNumber: 'B2B-001',
        status: 'IN_PROGRESS',
        organizationId: 'org_1',
        branchId: 'br_1',
        organization: { id: 'org_1', internalCode: 'APEX', legalName: 'Apex LLP', displayName: 'Apex' },
        assignedTechnician: null,
        parts: [],
        invoice: null,
      });

      await expect(
        service.issue(
          'wo_1',
          {
            lines: [
              { lineType: 'SERVICE', description: 'AC Service', quantity: 1, unitPricePaise: 50000 },
            ],
          },
          'adm_1',
        ),
      ).rejects.toThrow(BadRequestException);

      tx.b2bWorkOrder.findUnique.mockResolvedValueOnce({
        id: 'wo_1',
        requestNumber: 'B2B-001',
        status: 'CLOSED',
        organizationId: 'org_1',
        branchId: 'br_1',
        organization: { id: 'org_1', internalCode: 'APEX', legalName: 'Apex LLP', displayName: 'Apex' },
        assignedTechnician: null,
        parts: [],
        invoice: { id: 'inv_1', invoiceNumber: 'MBX-B2B-20261211-0001' },
      });

      await expect(
        service.issue(
          'wo_1',
          {
            lines: [
              { lineType: 'SERVICE', description: 'AC Service', quantity: 1, unitPricePaise: 50000 },
            ],
          },
          'adm_1',
        ),
      ).rejects.toThrow(ConflictException);
    });

    it('issues verified invoice with edited charges + 18% GST, closes work order, and uploads PDF', async () => {
      const { service, prisma, tx, notifier, storage } = makeHarness();

      tx.b2bWorkOrder.findUnique.mockResolvedValueOnce({
        id: 'wo_1',
        requestNumber: 'B2B-20261211-0009',
        status: 'VERIFIED',
        organizationId: 'org_1',
        branchId: 'br_1',
        branchName: 'Main Campus',
        branchCode: 'MC01',
        branchAddress: 'SG Highway',
        branchCity: 'Ahmedabad',
        branchState: 'Gujarat',
        branchPinCode: '380054',
        serviceId: 'svc_1',
        serviceTitle: 'Water Cooler Maintenance',
        categoryName: 'Cooling & Refrigeration',
        issueCause: 'WEAR_AND_TEAR',
        workSummary: 'Cleaned condenser coil and replaced relay.',
        resolution: 'RESOLVED',
        startedAt: new Date('2026-12-10T10:00:00Z'),
        completedAt: new Date('2026-12-10T11:30:00Z'),
        verifiedAt: new Date('2026-12-10T11:35:00Z'),
        createdAt: new Date('2026-12-10T09:00:00Z'),
        organization: { id: 'org_1', internalCode: 'APEX', legalName: 'Apex LLP', displayName: 'Apex' },
        assignedTechnician: { id: 'tech_1', user: { name: 'Rakesh Patel' } },
        parts: [{ id: 'jp_1', name: 'Overload Relay', status: 'PENDING_VERIFICATION' }],
        invoice: null,
      });

      const baseCreatedInvoice = {
        id: 'inv_new_1',
        seq: 5,
        invoiceNumber: 'PENDING_TMP',
        organizationId: 'org_1',
        branchId: 'br_1',
        workOrderId: 'wo_1',
        status: 'ISSUED',
        organizationLegalName: 'Apex LLP',
        organizationName: 'Apex',
        organizationCode: 'APEX',
        organizationGstin: '24AAAAA0000A1Z5',
        branchName: 'Main Campus',
        branchCode: 'MC01',
        branchAddress: 'SG Highway',
        branchCity: 'Ahmedabad',
        branchState: 'Gujarat',
        branchPinCode: '380054',
        requestNumber: 'B2B-20261211-0009',
        serviceId: 'svc_1',
        serviceTitle: 'Water Cooler Maintenance',
        categoryName: 'Cooling & Refrigeration',
        technicianName: 'Rakesh Patel',
        issueCause: 'WEAR_AND_TEAR',
        workSummary: 'Cleaned condenser coil and replaced relay.',
        resolution: 'RESOLVED',
        serviceDate: new Date('2026-12-10T10:00:00Z'),
        completedAt: new Date('2026-12-10T11:30:00Z'),
        serviceChargePaise: 80000,
        sparePartsPaise: 45000,
        otherFeesPaise: 10000,
        subtotalPaise: 135000,
        gstRatePercent: 18,
        isInterState: false,
        placeOfSupply: 'Gujarat (24)',
        cgstPaise: 12150,
        sgstPaise: 12150,
        igstPaise: 0,
        taxPaise: 24300,
        totalPaise: 159300,
        notes: 'Verified by billing desk',
        dueDate: new Date('2026-12-26T00:00:00Z'),
        issuedAt: new Date('2026-12-11T10:00:00Z'),
        issuedByAdminId: 'adm_1',
        issuedByAdminName: 'Anmol Admin',
        revisionNumber: 1,
        acceptedAt: null,
        acceptedByMemberId: null,
        acceptedByMemberName: null,
        rejectedAt: null,
        rejectedByMemberId: null,
        rejectedByMemberName: null,
        rejectionReason: null,
        reissuedAt: null,
        reissuedByAdminId: null,
        reissuedByAdminName: null,
        reissueNote: null,
        revisionHistory: [],
        settledAt: null,
        settledReference: null,
        settledByAdminId: null,
        pdfStorageKey: null,
        pdfGeneratedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        lines: [
          {
            id: 'l1',
            invoiceId: 'inv_new_1',
            sortOrder: 0,
            lineType: 'SERVICE',
            description: 'Water Cooler Maintenance (Admin Adjusted)',
            partCode: null,
            sourcePartId: null,
            hsnSacCode: '998719',
            quantity: 1,
            unit: 'service',
            unitPricePaise: 80000,
            totalPaise: 80000,
            createdAt: new Date(),
          },
          {
            id: 'l2',
            invoiceId: 'inv_new_1',
            sortOrder: 1,
            lineType: 'SPARE_PART',
            description: 'Overload Relay',
            partCode: 'RLY-100',
            sourcePartId: 'jp_1',
            hsnSacCode: '8536',
            quantity: 1,
            unit: 'pcs',
            unitPricePaise: 45000,
            totalPaise: 45000,
            createdAt: new Date(),
          },
          {
            id: 'l3',
            invoiceId: 'inv_new_1',
            sortOrder: 2,
            lineType: 'OTHER_FEE',
            description: 'Emergency After-hours Callout Fee',
            partCode: null,
            sourcePartId: null,
            hsnSacCode: '998719',
            quantity: 1,
            unit: 'visit',
            unitPricePaise: 10000,
            totalPaise: 10000,
            createdAt: new Date(),
          },
        ],
      };

      tx.b2bInvoice.create.mockResolvedValueOnce(baseCreatedInvoice);
      const finalizedInvoice = {
        ...baseCreatedInvoice,
        invoiceNumber: 'MBX-B2B-20261211-0005',
      };
      tx.b2bInvoice.update.mockResolvedValueOnce(finalizedInvoice);
      prisma.b2bInvoice.update.mockResolvedValueOnce({
        ...finalizedInvoice,
        pdfStorageKey: 'b2b/invoices/org_1/MBX-B2B-20261211-0005.pdf',
      });

      const res = await service.issue(
        'wo_1',
        {
          organizationGstin: '24AAAAA0000A1Z5',
          confirmPendingParts: true,
          notes: 'Verified by billing desk',
          lines: [
            { lineType: 'SERVICE', description: 'Water Cooler Maintenance (Admin Adjusted)', quantity: 1, unitPricePaise: 80000 },
            { lineType: 'SPARE_PART', description: 'Overload Relay', partCode: 'RLY-100', sourcePartId: 'jp_1', quantity: 1, unitPricePaise: 45000 },
            { lineType: 'OTHER_FEE', description: 'Emergency After-hours Callout Fee', quantity: 1, unitPricePaise: 10000 },
          ],
        },
        'adm_1',
      );

      expect(tx.b2bJobPart.update).toHaveBeenCalledTimes(1);
      expect(tx.b2bWorkOrder.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: 'wo_1', status: 'VERIFIED' }),
          data: expect.objectContaining({ status: 'CLOSED' }),
        }),
      );
      expect(storage.upload).toHaveBeenCalledTimes(1);
      expect(notifier.toAdmins).toHaveBeenCalledWith('wo_1', 'INVOICE_ISSUED');
      expect(notifier.toTechnician).toHaveBeenCalledWith('wo_1', 'tech_1', 'UPDATED');
      expect(res.totalPaise).toBe(159300);
      expect(res.cgstPaise).toBe(12150);
      expect(res.sgstPaise).toBe(12150);
    });

    it('returns { data, meta } envelope from billing.queue for TransformInterceptor compatibility', async () => {
      const { service, prisma } = makeHarness();
      prisma.b2bWorkOrder.findMany.mockResolvedValueOnce([]);
      const res = await service.queue({ stage: 'BILL_PENDING' });
      expect(Array.isArray(res.data)).toBe(true);
      expect(res.meta).toEqual({ nextCursor: null, limit: 25 });
    });

    it('blocks non-billing members and scopes BILLING_CONTACT to granted branches', async () => {
      const { service, prisma } = makeHarness();

      const memberActor: B2bActor = {
        sessionId: 's1',
        organizationId: 'org_1',
        memberId: 'm_1',
        isOwner: false,
        roles: ['MEMBER'],
        branchIds: ['br_1'],
      };
      await expect(service.listForPortal(memberActor, {})).rejects.toThrow(
        ForbiddenException,
      );

      const billingContact: B2bActor = {
        sessionId: 's2',
        organizationId: 'org_1',
        memberId: 'm_2',
        isOwner: false,
        roles: ['BILLING_CONTACT'],
        branchIds: ['br_1'],
      };
      await expect(
        service.listForPortal(billingContact, { branchId: 'br_other' }),
      ).rejects.toThrow(ForbiddenException);

      prisma.b2bInvoice.findMany.mockResolvedValueOnce([]);
      prisma.b2bInvoice.count.mockResolvedValueOnce(0);
      prisma.b2bInvoice.groupBy.mockResolvedValueOnce([]);
      prisma.b2bWorkOrder.findMany.mockResolvedValueOnce([]);
      prisma.b2bWorkOrder.count.mockResolvedValueOnce(0);
      await service.listForPortal(billingContact, {});
      expect(prisma.b2bInvoice.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            organizationId: 'org_1',
            branchId: { in: ['br_1'] },
          }),
        }),
      );
      expect(prisma.b2bWorkOrder.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            organizationId: 'org_1',
            status: 'VERIFIED',
            isWarrantyReopen: false,
            invoice: { is: null },
            branchId: { in: ['br_1'] },
          }),
        }),
      );
    });

    it('never treats completed warranty revisits as bill pending and refuses separate invoices', async () => {
      const { service, tx } = makeHarness();

      expect(workOrderBillingStage('VERIFIED', false, null, true)).toBe(
        'WARRANTY_COVERED',
      );
      expect(workOrderBillingStage('CLOSED', false, null, true)).toBe(
        'WARRANTY_COVERED',
      );
      expect(workOrderBillingStage('ASSIGNED', false, null, true)).toBe(
        'IN_PROGRESS',
      );
      expect(workOrderBillingStage('VERIFIED', false, null, false)).toBe(
        'BILL_PENDING',
      );

      tx.b2bWorkOrder.findUnique.mockResolvedValueOnce({
        id: 'wo_war_1',
        requestNumber: 'MBX-WO-000009',
        status: 'VERIFIED',
        isWarrantyReopen: true,
        organizationId: 'org_1',
        assignedTechnicianId: 'tech_1',
        assignedTechnician: null,
        parts: [],
        invoice: null,
        organization: {
          id: 'org_1',
          internalCode: 'SUNR',
          legalName: 'Sunrise',
          displayName: 'Sunrise',
        },
      });

      await expect(
        service.issue(
          'wo_war_1',
          {
            lines: [
              {
                lineType: 'SERVICE',
                description: 'Warranty Revisit',
                quantity: 1,
                unitPricePaise: 0,
              },
            ],
          },
          { id: 'adm_1', name: 'Anmol Admin' },
        ),
      ).rejects.toThrow(ConflictException);
    });
  });
});
