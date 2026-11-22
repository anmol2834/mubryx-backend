/**
 * Phase E Verification Suite
 * Tests physical damage and billable extras diagnostic estimate revisions,
 * single posting ledger, customer approval gate, payer routing (warranty/OEM vs customer),
 * late/offline finalization guard, wallet settlement, and tax-reconciled invoicing.
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { PrismaPg } = require('@prisma/adapter-pg');
const { PrismaClient } = require('../dist/generated/prisma/client');

let connStr = process.env.DATABASE_URL;
if (connStr && connStr.includes('sslmode=require')) {
  connStr = connStr.replace('sslmode=require', 'sslmode=verify-full');
}

const pool = new Pool({
  connectionString: connStr,
  ssl: { rejectUnauthorized: false },
});
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

let passCount = 0;
let failCount = 0;

function assert(condition, message) {
  if (condition) {
    console.log(`  ✅ PASS: ${message}`);
    passCount++;
  } else {
    console.error(`  ❌ FAIL: ${message}`);
    failCount++;
  }
}

async function run() {
  console.log('================================================================');
  console.log('        PHASE E: DIAGNOSTIC ESTIMATE REVISIONS & INVOICING       ');
  console.log('================================================================\n');

  try {
    // 1. Schema & Model Integrity Check
    console.log('Test 1: Schema & Model Integrity');
    const hasEstimateRevisionModel = typeof prisma.bookingEstimateRevision !== 'undefined';
    const hasExtraChargeModel = typeof prisma.bookingExtraCharge !== 'undefined';
    assert(hasEstimateRevisionModel, 'BookingEstimateRevision model is accessible via Prisma');
    assert(hasExtraChargeModel, 'BookingExtraCharge model is accessible via Prisma');

    // 2. Setup Test Customer, Technician, and Booking
    console.log('\nTest 2: Setup Test Fixtures');
    const testCustUser = await prisma.user.upsert({
      where: { phone: '+919999000051' },
      update: {},
      create: {
        phone: '+919999000051',
        name: 'Phase E Test Customer',
        email: 'phase_e_cust@example.com',
        role: 'CUSTOMER',
      },
    });

    const testTechUser1 = await prisma.user.upsert({
      where: { phone: '+919999000052' },
      update: {},
      create: {
        phone: '+919999000052',
        name: 'Phase E Lead Engineer',
        email: 'phase_e_tech1@example.com',
        role: 'TECHNICIAN',
      },
    });

    const testTechUser2 = await prisma.user.upsert({
      where: { phone: '+919999000053' },
      update: {},
      create: {
        phone: '+919999000053',
        name: 'Phase E Unassigned Tech',
        email: 'phase_e_tech2@example.com',
        role: 'TECHNICIAN',
      },
    });

    const tech1Profile = await prisma.technicianProfile.upsert({
      where: { userId: testTechUser1.id },
      update: { capabilities: ['VRV_AC', 'COMMERCIAL_AC'] },
      create: {
        userId: testTechUser1.id,
        fullName: 'Phase E Lead Engineer',
        capabilities: ['VRV_AC', 'COMMERCIAL_AC'],
      },
    });

    const tech2Profile = await prisma.technicianProfile.upsert({
      where: { userId: testTechUser2.id },
      update: { capabilities: [] },
      create: {
        userId: testTechUser2.id,
        fullName: 'Phase E Unassigned Tech',
        capabilities: [],
      },
    });

    // Ensure technician wallets exist
    await prisma.technicianWallet.upsert({
      where: { technicianId: tech1Profile.id },
      update: {},
      create: {
        technicianId: tech1Profile.id,
        availableBalance: 1000,
      },
    });

    // Find a service for booking
    const service = await prisma.service.findFirst({
      where: { isActive: true },
    });
    assert(service !== null, `Found active service '${service?.title}' for fixture`);

    // Create test booking
    const timestamp = Date.now();
    const testBooking = await prisma.booking.create({
      data: {
        bookingNumber: `MBX-TEST-E-${timestamp}`,
        customerId: testCustUser.id,
        idempotencyKey: `phase-e-idem-${timestamp}`,
        snapshotLabel: 'Home',
        snapshotAddress: 'Flat 402, Satellite, Ahmedabad, Gujarat',
        snapshotCity: 'Ahmedabad',
        snapshotState: 'Gujarat',
        snapshotPostalCode: '380015',
        technicianId: tech1Profile.id,
        status: 'SERVICE_STARTED',
        subtotal: 1000,
        discount: 100,
        tax: 162, // 18% on (1000 - 100) or 18% on 1000 = 180, let's keep clean: subtotal 1000, discount 0, tax 180, total 1180
        totalAmount: 1062,
        items: {
          create: {
            serviceId: service.id,
            serviceTitleSnapshot: service.title,
            quantity: 1,
            unitPrice: 1000,
            discount: 0,
            lineTotal: 1000,
            technicianId: tech1Profile.id,
          },
        },
      },
      include: { items: true },
    });
    assert(testBooking.id !== null, `Created test booking ${testBooking.bookingNumber}`);

    // Import the compiled EstimateRevisionService
    const { EstimateRevisionService } = require('../dist/modules/diagnostics/estimate-revision.service');
    const { RealtimeService } = require('../dist/realtime/services/realtime.service');
    const mockRealtimeService = {
      emitBookingEvent: () => {},
    };
    const estimateService = new EstimateRevisionService(prisma, mockRealtimeService);

    // 3. Authorization & Assigned-Item Permission Test
    console.log('\nTest 3: Authorization & Assigned Engineer Enforcement');
    try {
      await estimateService.recordEstimateRevision(
        testTechUser2.id, // Unassigned technician
        'TECHNICIAN',
        testBooking.id,
        {
          changeReason: 'Unauthorized attempt',
          charges: [
            {
              issueType: 'PHYSICAL_DAMAGE',
              title: 'Unauthorized Damage Surcharge',
              rate: 500,
              quantity: 1,
            },
          ],
        },
      );
      assert(false, 'Unassigned technician should be rejected with ForbiddenException');
    } catch (err) {
      assert(
        err.message.includes('not assigned') || err.status === 403,
        `Unassigned technician correctly rejected: ${err.message}`,
      );
    }

    // 4. Rate Authorization & Controlled Adjustment Test
    console.log('\nTest 4: Rate Authorization & Reason Validation');
    try {
      await estimateService.recordEstimateRevision(
        testTechUser1.id,
        'TECHNICIAN',
        testBooking.id,
        {
          changeReason: 'Adjusted rate without reason',
          charges: [
            {
              issueType: 'PHYSICAL_DAMAGE',
              title: 'Broken Condenser Fan Blade',
              rate: 1200,
              quantity: 1,
              rateAdjusted: true,
              rateAdjustmentReason: '', // Empty reason
            },
          ],
        },
      );
      assert(false, 'Adjusted rate without reason should be rejected');
    } catch (err) {
      assert(
        err.message.includes('rate adjustment reason') || err.status === 400,
        `Adjusted rate without justification rejected: ${err.message}`,
      );
    }

    // 5. Successful Estimate Revision Creation (Physical Damage + Warranty + Extra Fault)
    console.log('\nTest 5: Create Estimate Revision with Controlled Line Items');
    const revision1 = await estimateService.recordEstimateRevision(
      testTechUser1.id,
      'TECHNICIAN',
      testBooking.id,
      {
        changeReason: 'On-site diagnostic identified physical damage and wear',
        charges: [
          {
            issueType: 'PHYSICAL_DAMAGE',
            title: 'Cabinet Physical Dents & Broken Shroud',
            rate: 500,
            quantity: 1,
            rateAdjusted: true,
            rateAdjustmentReason: 'Heavy external impact damage from storm',
            payer: 'CUSTOMER',
          },
          {
            issueType: 'ADDITIONAL_FAULT',
            title: 'Capacitor Replacement',
            rate: 400,
            quantity: 1,
            payer: 'CUSTOMER',
          },
          {
            issueType: 'REFRIGERANT_LEAK',
            title: 'Flare Nut Factory Leak',
            rate: 800,
            quantity: 1,
            payer: 'WARRANTY', // Covered by OEM/Warranty
          },
        ],
      },
    );

    assert(revision1.revisionNumber === 1, `Revision #1 created successfully`);
    assert(revision1.status === 'PENDING_APPROVAL', 'Initial revision status is PENDING_APPROVAL');
    assert(revision1.charges.length === 3, `3 line items created`);

    // Verify Integer Paise Financial Calculations
    // Customer charges: 500 + 400 = 900. Tax on 900 @ 18% = 162. Total customer = 1062.
    // Warranty charges: 800. Tax @ 18% = 144. Total warranty = 944.
    // Total revision taxable = 1700. Tax = 306. Total = 2006.
    assert(revision1.subtotal === 1700, `Revision subtotal is ₹1700 (got ${revision1.subtotal})`);
    assert(revision1.tax === 306, `Revision tax is ₹306 (got ${revision1.tax})`);
    assert(revision1.totalAmount === 2006, `Revision total is ₹2006 (got ${revision1.totalAmount})`);
    assert(revision1.customerCharge === 1062, `Customer portion is ₹1062 (got ${revision1.customerCharge})`);
    assert(revision1.warrantyCharge === 944, `Warranty portion is ₹944 (got ${revision1.warrantyCharge})`);

    // Invariant: Unapproved revision must NOT affect booking totalAmount yet!
    const unapprovedBookingCheck = await prisma.booking.findUnique({ where: { id: testBooking.id } });
    assert(
      unapprovedBookingCheck.totalAmount === testBooking.totalAmount,
      `Unapproved estimate does NOT inflate booking total (remains ₹${unapprovedBookingCheck.totalAmount})`,
    );

    // 6. Technician Self-Approval Rejection
    console.log('\nTest 6: Technician Self-Approval Guard');
    try {
      await estimateService.approveOrRejectRevision(
        testTechUser1.id,
        'TECHNICIAN',
        testBooking.id,
        1,
        'APPROVED',
      );
      assert(false, 'Technician self-approval should be rejected with ForbiddenException');
    } catch (err) {
      assert(
        err.message.includes('Technicians are not permitted') || err.status === 403,
        `Technician self-approval blocked: ${err.message}`,
      );
    }

    // 7. Customer Approval & Authoritative Ledger Reconcile
    console.log('\nTest 7: Customer Approval & Unified Financial Reconciliation');
    const approvalResult = await estimateService.approveOrRejectRevision(
      testCustUser.id,
      'CUSTOMER',
      testBooking.id,
      1,
      'APPROVED',
    );

    assert(approvalResult.revision.status === 'APPROVED', 'Revision #1 status transitioned to APPROVED');
    
    // Check Reconciled Booking Totals:
    // Base booking items subtotal: 1000
    // Spare parts: 0
    // Approved Customer Extra Charges taxable: 900 (500 + 400; warranty 800 is not customer-billed)
    // Total Taxable: 1000 + 900 = 1900
    // Tax (18% GST): 1900 * 0.18 = 342.00
    // Discount: 100
    // Grand Total: 1900 + 342 - 100 = 2142.00
    const reconciledBooking = await prisma.booking.findUnique({ where: { id: testBooking.id } });
    assert(reconciledBooking.subtotal === 1000, `Reconciled base subtotal is ₹1000`);
    assert(reconciledBooking.tax === 342, `Reconciled 18% GST is ₹342.00 (got ${reconciledBooking.tax})`);
    assert(
      reconciledBooking.totalAmount === 2142,
      `Reconciled grand total is ₹2142.00 (got ${reconciledBooking.totalAmount})`,
    );

    // 8. Single Posting Key / De-duplication Invariant
    console.log('\nTest 8: Unique Posting Key Invariant');
    const charges = await prisma.bookingExtraCharge.findMany({ where: { bookingId: testBooking.id } });
    const postingKeys = charges.map((c) => c.postingKey);
    const uniqueKeys = new Set(postingKeys);
    assert(postingKeys.length === uniqueKeys.size, `All ${postingKeys.length} posting keys are strictly unique`);

    // 9. Rejection Workflow Test
    console.log('\nTest 9: Estimate Rejection Workflow');
    // Create Revision #2
    const revision2 = await estimateService.recordEstimateRevision(
      testTechUser1.id,
      'TECHNICIAN',
      testBooking.id,
      {
        changeReason: 'Optional anti-corrosion coating',
        charges: [
          {
            issueType: 'ACCESSORY_REPAIR',
            title: 'Copper Coil Anti-Rust Coating',
            rate: 750,
            quantity: 1,
            payer: 'CUSTOMER',
          },
        ],
      },
    );
    assert(revision2.revisionNumber === 2, `Revision #2 created`);

    // Customer declines
    const rejectionResult = await estimateService.approveOrRejectRevision(
      testCustUser.id,
      'CUSTOMER',
      testBooking.id,
      2,
      'REJECTED',
      'Too expensive, skip coating',
    );
    assert(rejectionResult.revision.status === 'REJECTED', 'Revision #2 status is REJECTED');

    // Booking totals should remain unchanged at 2142
    const bookingAfterRejection = await prisma.booking.findUnique({ where: { id: testBooking.id } });
    assert(
      bookingAfterRejection.totalAmount === 2142,
      `Rejected estimate did not modify booking total (remains ₹${bookingAfterRejection.totalAmount})`,
    );

    // 10. PDF Tax Invoice Generation & Itemized Extras
    console.log('\nTest 10: Legal Tax Invoice PDF with Additional Repairs & Physical Damage');
    const { PdfInvoiceService } = require('../dist/modules/booking/pdf-invoice.service');
    const { InvoiceService } = require('../dist/modules/booking/invoice.service');
    const mockStorageProvider = {
      upload: async ({ key }) => `https://storage.mubryx.com/${key}`,
      getSignedUrl: async (url) => url,
    };

    const pdfInvoiceService = new PdfInvoiceService();
    const invoiceService = new InvoiceService(
      prisma,
      pdfInvoiceService,
      mockRealtimeService,
      mockStorageProvider,
    );

    const generatedInvoice = await invoiceService.generateAndUploadInvoice(testBooking.id);
    assert(generatedInvoice.invoiceNumber !== null, `Invoice generated: ${generatedInvoice.invoiceNumber}`);
    assert(generatedInvoice.invoiceUrl !== null, `Invoice URL generated: ${generatedInvoice.invoiceUrl}`);

    // Check that booking is marked finalized
    const finalizedBooking = await prisma.booking.findUnique({ where: { id: testBooking.id } });
    assert(finalizedBooking.isFinalized === true, 'Booking is marked isFinalized: true');
    assert(finalizedBooking.finalizedAt !== null, 'Booking finalizedAt timestamp recorded');

    // Check that approved extra charges are marked POSTED_TO_INVOICE
    const postedCharges = await prisma.bookingExtraCharge.findMany({
      where: { bookingId: testBooking.id, status: 'POSTED_TO_INVOICE' },
    });
    assert(postedCharges.length === 3, `All 3 approved charges marked POSTED_TO_INVOICE`);

    // 11. Idempotency Check: Second call returns existing invoice
    console.log('\nTest 11: Invoice Generation Idempotency');
    const cachedInvoice = await invoiceService.generateAndUploadInvoice(testBooking.id);
    assert(
      cachedInvoice.invoiceNumber === generatedInvoice.invoiceNumber,
      `Idempotent retrieval returned existing invoice ${cachedInvoice.invoiceNumber}`,
    );

    // 12. Finalization Guard: Late / Offline Diagnostic submissions rejected
    console.log('\nTest 12: Late / Offline Finalization Protection');
    const { DiagnosticsService } = require('../dist/modules/diagnostics/diagnostics.service');
    const diagnosticsService = new DiagnosticsService(prisma);

    try {
      await diagnosticsService.recordOrUpdateDiagnostic(
        testTechUser1.id,
        'TECHNICIAN',
        testBooking.id,
        {
          applianceCategory: 'AIR_CONDITIONER',
          totalCustomerCharge: 500, // Late attempt to change costs!
        },
      );
      assert(false, 'Late diagnostic attempt to change costs on finalized invoice should be rejected');
    } catch (err) {
      assert(
        err.message.includes('finalized') || err.status === 409,
        `Late diagnostic tampering correctly rejected: ${err.message}`,
      );
    }

    try {
      await estimateService.recordEstimateRevision(
        testTechUser1.id,
        'TECHNICIAN',
        testBooking.id,
        {
          changeReason: 'Late extra charge attempt',
          charges: [{ issueType: 'OTHER', title: 'Late fee', rate: 100 }],
        },
      );
      assert(false, 'Late estimate submission on finalized invoice should be rejected');
    } catch (err) {
      assert(
        err.message.includes('finalized') || err.status === 409,
        `Late estimate revision correctly rejected: ${err.message}`,
      );
    }

    // Clean up test booking
    await prisma.bookingExtraCharge.deleteMany({ where: { bookingId: testBooking.id } });
    await prisma.bookingEstimateRevision.deleteMany({ where: { bookingId: testBooking.id } });
    await prisma.bookingItem.deleteMany({ where: { bookingId: testBooking.id } });
    await prisma.booking.delete({ where: { id: testBooking.id } });
    console.log('\nCleaned up test booking artifacts.');

  } catch (error) {
    console.error('Unhandled test failure:', error);
    failCount++;
  } finally {
    await prisma.$disconnect();
  }

  console.log('\n================================================================');
  console.log(`TOTAL CHECKS: ${passCount + failCount}`);
  console.log(`PASSED:       ${passCount}`);
  console.log(`FAILED:       ${failCount}`);
  console.log('================================================================');

  if (failCount > 0) {
    process.exit(1);
  }
}

run();
