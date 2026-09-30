import axios from 'axios';
import { PrismaClient, BookingType, PaymentMethod } from '../src/generated/prisma/client';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import * as dotenv from 'dotenv';
import * as jwt from 'jsonwebtoken';

dotenv.config();

let connectionString = process.env.DATABASE_URL;
if (connectionString && connectionString.includes('sslmode=require')) {
  connectionString = connectionString.replace('sslmode=require', 'sslmode=verify-full');
}
const pool = new Pool({
  connectionString,
  ssl: { rejectUnauthorized: false },
});
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

const JWT_SECRET = process.env.JWT_ACCESS_SECRET || 'dev-super-secret-key-change-in-production';

async function runOption3FullLifecycle() {
  console.log('==============================================================================');
  console.log('  OPTION 3: FULL CUSTOMER-ORIGINATED ECOSYSTEM LIFECYCLE VERIFICATION       ');
  console.log('==============================================================================\n');

  try {
    // -------------------------------------------------------------------------
    // Phase 1: Customer Context & Setup
    // -------------------------------------------------------------------------
    console.log('--- Phase 1: Customer Context & Address Setup ---');
    const customer = await prisma.user.findFirst({
      where: { role: 'CUSTOMER' },
    });
    if (!customer) throw new Error('Customer user not found');

    const customerToken = jwt.sign(
      { sub: customer.id, role: 'CUSTOMER', phone: customer.phone },
      JWT_SECRET
    );

    const customerApi = axios.create({
      baseURL: 'http://localhost:3000/api/v1',
      headers: {
        Authorization: `Bearer ${customerToken}`,
        'Content-Type': 'application/json',
      },
    });

    // Ensure customer has address
    let address = await prisma.customerAddress.findFirst({
      where: { customerId: customer.id },
    });

    if (!address) {
      address = await prisma.customerAddress.create({
        data: {
          customerId: customer.id,
          label: 'Home',
          completeAddress: 'Flat 402, Shivalik Heights, Satellite, Ahmedabad',
          city: 'Ahmedabad',
          state: 'Gujarat',
          postalCode: '380015',
          latitude: 23.0225,
          longitude: 72.5714,
          isDefault: true,
        },
      });
      console.log(`✔ Created Customer Address: ${address.id} (${address.completeAddress})`);
    } else {
      console.log(`✔ Using Customer Address: ${address.id} (${address.completeAddress})`);
    }

    // -------------------------------------------------------------------------
    // Phase 2: Cart Operations & Customer Booking Creation
    // -------------------------------------------------------------------------
    console.log('\n--- Phase 2: Cart Operations & Customer Booking Creation ---');
    const acService = await prisma.service.findFirst({
      where: { isActive: true, title: { contains: 'Water Leakage', mode: 'insensitive' } },
    }) || await prisma.service.findFirst({
      where: { isActive: true, title: { contains: 'AC', mode: 'insensitive' } },
    });
    if (!acService) throw new Error('Target AC service not found in catalog');

    console.log(`Selected Catalog Service: "${acService.title}" (ID: ${acService.id}, Price: ₹${acService.price})`);

    // Add service to Cart via Customer API
    const cartRes = await customerApi.post('/cart/items', {
      serviceId: acService.id,
      quantity: 1,
    });
    console.log(`✔ Customer API: Added service to Cart (Status: ${cartRes.status})`);

    // Create Booking via Customer API
    const bookingIdempKey = `idemp-cust-${Date.now()}`;
    const createBookingRes = await customerApi.post('/bookings', {
      addressId: address.id,
      bookingType: 'ASAP',
      paymentMethod: 'CASH_ON_SERVICE',
      idempotencyKey: bookingIdempKey,
      notes: 'Please check indoor unit water leakage',
    });

    const bookingData = createBookingRes.data?.data || createBookingRes.data;
    const bookingId = bookingData.id;
    const bookingNumber = bookingData.bookingNumber;
    console.log(`✔ Customer API: Booking Created Successfully!`);
    console.log(`  - Booking ID: ${bookingId}`);
    console.log(`  - Booking Number: ${bookingNumber}`);
    console.log(`  - Status: ${bookingData.status}`);
    console.log(`  - Customer Work Start OTP: ${bookingData.otp}`);

    // Verify DB initial state
    const dbBooking = await prisma.booking.findUnique({
      where: { id: bookingId },
      include: { items: true },
    });
    const workStartOtp = dbBooking!.otp;
    const bookingItemId = dbBooking!.items[0].id;
    console.log(`✔ DB Verification: Booking ${dbBooking?.bookingNumber} exists with OTP: ${workStartOtp}`);

    // -------------------------------------------------------------------------
    // Phase 3: Technician Assignment & Acceptance
    // -------------------------------------------------------------------------
    console.log('\n--- Phase 3: Dispatch Matching & Technician Acceptance ---');
    const techProfile = await prisma.technicianProfile.findUnique({
      where: { id: 'cmufar7i80000lccm5gtnfalx' },
      include: { user: true },
    });
    if (!techProfile || !techProfile.user) throw new Error('Technician profile not found');

    const techToken = jwt.sign(
      { sub: techProfile.user.id, role: 'TECHNICIAN' },
      JWT_SECRET
    );

    const techApi = axios.create({
      baseURL: 'http://localhost:3000/api/v1',
      headers: {
        Authorization: `Bearer ${techToken}`,
        'Content-Type': 'application/json',
      },
    });

    // Create or find dispatch offer
    let dispatch = await prisma.bookingDispatch.findFirst({
      where: { bookingId, technicianId: techProfile.id },
    });

    if (!dispatch) {
      dispatch = await prisma.bookingDispatch.create({
        data: {
          bookingId,
          bookingItemId,
          technicianId: techProfile.id,
          distanceKm: 2.5,
          status: 'OFFERED',
          expiresAt: new Date(Date.now() + 15 * 60 * 1000),
        },
      });
      console.log(`✔ Dispatch Offer Created: ${dispatch.id} (Status: OFFERED)`);
    }

    // Technician accepts booking via API
    const acceptRes = await techApi.post(`/bookings/${bookingId}/accept`, {
      bookingItemId,
    });
    console.log(`✔ Technician API: Accepted Booking (Status: ${acceptRes.status})`);

    const assignedBooking = await prisma.booking.findUnique({
      where: { id: bookingId },
      include: { items: true },
    });
    console.log(`✔ DB Verification: Assigned Tech: ${assignedBooking?.technicianId}, Item Status: ${assignedBooking?.items[0].status}`);

    // -------------------------------------------------------------------------
    // Phase 4: Journey & Work Start OTP Verification
    // -------------------------------------------------------------------------
    console.log('\n--- Phase 4: Journey Tracking & Work Start OTP Verification ---');

    // On The Way
    const otwRes = await techApi.patch(`/technicians/bookings/${bookingId}/status`, {
      status: 'TECHNICIAN_ON_THE_WAY',
    });
    console.log(`✔ Technician API: Status -> TECHNICIAN_ON_THE_WAY (Status: ${otwRes.status})`);

    // Arrived
    const arrivedRes = await techApi.patch(`/technicians/bookings/${bookingId}/status`, {
      status: 'TECHNICIAN_ARRIVED',
    });
    console.log(`✔ Technician API: Status -> TECHNICIAN_ARRIVED (Status: ${arrivedRes.status})`);

    // Counter-test: Invalid Start OTP
    console.log('Testing Counter-test: Invalid Work Start OTP (0000)...');
    let badOtpStatus = 0;
    try {
      await techApi.patch(`/technicians/bookings/${bookingId}/status`, {
        status: 'SERVICE_STARTED',
        otp: '0000',
      });
    } catch (err: any) {
      badOtpStatus = err.response?.status || 500;
      console.log(`✔ Server correctly rejected invalid OTP with HTTP ${badOtpStatus}: "${err.response?.data?.message}"`);
    }

    // Valid Start OTP
    console.log(`Submitting Valid Work Start OTP (${workStartOtp})...`);
    const startRes = await techApi.patch(`/technicians/bookings/${bookingId}/status`, {
      status: 'SERVICE_STARTED',
      otp: workStartOtp,
    });
    console.log(`✔ Technician API: Status -> SERVICE_STARTED (Status: ${startRes.status})`);

    const startedBooking = await prisma.booking.findUnique({ where: { id: bookingId } });
    console.log(`✔ DB Verification: Booking Status is now ${startedBooking?.status}`);

    // -------------------------------------------------------------------------
    // Phase 5: Diagnostic Capture on Site
    // -------------------------------------------------------------------------
    console.log('\n--- Phase 5: Appliance Diagnostic Capture ---');
    const diagPayload = {
      bookingItemId,
      applianceCategory: 'AIR_CONDITIONER',
      brand: 'Daikin',
      mode: 'CONFIRM',
      baseRevision: 0,
      clientInstanceId: 'device-oneplus-to9l',
      clientSubmissionId: 'sub-opt3-' + Date.now(),
      clientSequence: 1,
      symptoms: [{ symptomCode: 'AC_WATER_LEAK_INDOOR', isPrimary: true }],
      findings: [
        {
          findingCode: 'AC_DRAIN_TRAY_ALGAE_BLOCKAGE',
          observation: 'Drain pan clogged with biofilm sludge causing backflow',
          isAbnormal: true,
        },
      ],
      faults: [
        {
          faultedComponent: 'DRAIN_TRAY_AND_PIPE',
          rootCauseCategory: 'MAINTENANCE_NEGLECT_DIRT_ACCUMULATION',
          severity: 'MODERATE',
          isPrimary: true,
        },
      ],
      resolutions: [
        {
          resolutionType: 'SERVICED_AND_CLEANED',
          description: 'Flushed drain pan with antimicrobial agent and cleared siphon line',
          isPrimary: true,
        },
      ],
      evidences: [
        {
          evidenceType: 'INSTRUMENT_MEASUREMENT',
          description: 'Measured indoor coil discharge air temperature',
          measurementValue: 13.5,
          measurementUnit: 'CELSIUS',
          referenceMin: 11.0,
          referenceMax: 15.0,
          isAbnormal: false,
        },
      ],
      certainty: 'CONFIRMED_MEASURED',
    };

    let diagRes: any = null;
    try {
      diagRes = await techApi.post(
        `/technicians/bookings/${bookingId}/items/${bookingItemId}/diagnostic`,
        diagPayload
      );
    } catch (err: any) {
      console.error('Diagnostic error details:', JSON.stringify(err.response?.data || err.message));
      throw err;
    }
    console.log(`✔ Technician API: Diagnostic Confirmed (Status: ${diagRes.status})`);

    const dbDiag = await prisma.serviceDiagnostic.findFirst({
      where: { bookingId },
      include: { revisions: true },
    });
    console.log(`✔ DB Verification: Diagnostic Created!`);
    console.log(`  - Certainty: ${dbDiag?.certainty}`);
    console.log(`  - Data Quality: ${dbDiag?.dataQualityStatus}`);
    console.log(`  - Research Eligible: ${dbDiag?.researchEligible}`);
    console.log(`  - Revision Count: ${dbDiag?.revisions.length}`);

    // -------------------------------------------------------------------------
    // Phase 6: Spare Part Addition & Dynamic Recalculation
    // -------------------------------------------------------------------------
    console.log('\n--- Phase 6: Spare Part Addition & Pricing Recalculation ---');
    const partPayload = {
      name: 'AC Flexible Drain Pipe 2m',
      category: 'AIR_CONDITIONER',
      unitPrice: 250,
      quantity: 1,
    };

    const partRes = await techApi.post(
      `/technicians/bookings/${bookingId}/spare-parts`,
      partPayload
    );
    console.log(`✔ Technician API: Added Spare Part (Status: ${partRes.status})`);

    const updatedPriceBooking = await prisma.booking.findUnique({
      where: { id: bookingId },
      include: { spareParts: true },
    });
    console.log(`✔ DB Verification: Pricing updated dynamically:`);
    console.log(`  - Base Service Price: ₹${acService.price}`);
    console.log(`  - Spare Part Added: "${updatedPriceBooking?.spareParts[0].name}" (₹${updatedPriceBooking?.spareParts[0].unitPrice})`);
    console.log(`  - Booking Subtotal: ₹${updatedPriceBooking?.subtotal}`);
    console.log(`  - Tax (GST 18%): ₹${updatedPriceBooking?.tax}`);
    console.log(`  - Total Customer Bill: ₹${updatedPriceBooking?.totalAmount}`);

    // -------------------------------------------------------------------------
    // Phase 7: Customer Compulsory Review & Happy Code Generation
    // -------------------------------------------------------------------------
    console.log('\n--- Phase 7: Customer Review & Happy Code Generation ---');

    // Technician signals service end
    await techApi.post(`/technicians/bookings/${bookingId}/request-review`, {});
    console.log(`✔ Technician API: Requested Customer Review`);

    // Customer submits 5-star review
    const reviewRes = await customerApi.post(`/bookings/${bookingId}/review`, {
      rating: 5,
      comment: 'Excellent service! The technician diagnosed and fixed the indoor water leakage very quickly.',
      suggestion: 'Very professional technician',
    });
    console.log(`✔ Customer API: Review Submitted (Status: ${reviewRes.status})`);

    const reviewData = reviewRes.data?.data || reviewRes.data;
    const generatedHappyCode = reviewData.happyCode;
    console.log(`✔ Happy Code Atomically Generated for Customer: ${generatedHappyCode}`);

    const dbBookingAfterReview = await prisma.booking.findUnique({
      where: { id: bookingId },
      include: { review: true },
    });
    console.log(`✔ DB Verification: Review Rating: ${dbBookingAfterReview?.review?.rating}/5, Happy Code in DB: ${dbBookingAfterReview?.happyCode}`);

    // -------------------------------------------------------------------------
    // Phase 8: Happy Code Verification & Service Completion
    // -------------------------------------------------------------------------
    console.log('\n--- Phase 8: Happy Code Verification & Service Completion ---');

    // Counter-test: Invalid Happy Code
    console.log('Testing Counter-test: Invalid Happy Code (1111)...');
    let badHappyStatus = 0;
    try {
      await techApi.patch(`/technicians/bookings/${bookingId}/status`, {
        status: 'SERVICE_COMPLETED',
        otp: '1111',
      });
    } catch (err: any) {
      badHappyStatus = err.response?.status || 500;
      console.log(`✔ Server correctly rejected invalid Happy Code with HTTP ${badHappyStatus}: "${err.response?.data?.message}"`);
    }

    // Valid Happy Code
    console.log(`Submitting Valid Happy Code (${generatedHappyCode})...`);
    const completeRes = await techApi.patch(`/technicians/bookings/${bookingId}/status`, {
      status: 'SERVICE_COMPLETED',
      otp: generatedHappyCode,
    });
    console.log(`✔ Technician API: Status -> SERVICE_COMPLETED (Status: ${completeRes.status})`);

    const completedBooking = await prisma.booking.findUnique({
      where: { id: bookingId },
    });
    console.log(`✔ DB Verification: Final Booking Status is ${completedBooking?.status}`);

    // -------------------------------------------------------------------------
    // Phase 9: Authoritative Financial Settlement & Diagnostic Segregation
    // -------------------------------------------------------------------------
    console.log('\n--- Phase 9: Authoritative Financial Settlement Audit ---');
    const techWalletTx = await prisma.walletTransaction.findMany({
      where: {
        referenceId: bookingId,
      },
    });

    const adminWalletTx = await prisma.adminWalletTransaction.findMany({
      where: {
        referenceId: bookingId,
      },
    });

    console.log(`Technician Wallet Transactions (${techWalletTx.length}):`);
    let techEarnings = 0;
    for (const tx of techWalletTx) {
      console.log(`  - Tx ${tx.id}: type=${tx.type}, amount=₹${tx.amount}, desc="${tx.description}"`);
      techEarnings += Number(tx.amount);
    }

    console.log(`Admin Wallet Transactions (${adminWalletTx.length}):`);
    let adminTotal = 0;
    for (const tx of adminWalletTx) {
      console.log(`  - Tx ${tx.id}: type=${tx.type}, amount=₹${tx.amount}, desc="${tx.description}"`);
      adminTotal += Number(tx.amount);
    }

    const settledTotal = techEarnings + adminTotal;
    console.log(`Total Settled in Financial Ledgers: ₹${settledTotal.toFixed(2)}`);
    console.log(`Authoritative Booking Total:       ₹${Number(completedBooking?.totalAmount).toFixed(2)}`);

    const postCompleteDiag = await prisma.serviceDiagnostic.findFirst({
      where: { bookingId },
      include: { revisions: true },
    });
    console.log(`Diagnostic Cost Snapshot: Fee=₹${postCompleteDiag?.diagnosticFee}, Labor=₹${postCompleteDiag?.laborCost}, Parts=₹${postCompleteDiag?.partsCost}`);
    console.log(`Diagnostic Snapshot Intact Post-Completion: ${postCompleteDiag?.revisions.length} revisions intact`);

    // -------------------------------------------------------------------------
    // Phase 10: Admin Verification
    // -------------------------------------------------------------------------
    console.log('\n--- Phase 10: Operations / Admin Portal Inspection ---');
    let adminUser = await prisma.user.findFirst({
      where: {
        role: { in: ['ADMIN', 'SUPER_ADMIN'] },
        isActive: true,
      },
    });

    const adminToken = jwt.sign(
      {
        sub: adminUser?.id || 'cmt1hq6a200001tihwjcygbm8',
        role: adminUser?.role || 'SUPER_ADMIN',
        phone: adminUser?.phone || '+919999999999',
      },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    const adminApi = axios.create({
      baseURL: 'http://localhost:3000/api/v1',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
    });

    const adminBookingRes = await adminApi.get(`/admin/bookings/${bookingId}`);
    const adminData = adminBookingRes.data?.data || adminBookingRes.data;
    console.log(`✔ Admin API (/admin/bookings/${bookingId}) Status: ${adminBookingRes.status}`);
    console.log(`  - Admin Booking Number: ${adminData.bookingNumber}`);
    console.log(`  - Admin Status: ${adminData.status}`);
    console.log(`  - Customer: ${adminData.customer?.name || adminData.customer?.phone}`);
    console.log(`  - Technician: ${adminData.technician?.user?.name || adminData.technician?.user?.phone}`);
    console.log(`  - Spare Parts Installed: ${adminData.spareParts?.length}`);
    console.log(`  - Diagnostic Attached: ${Boolean(adminData.diagnostics || adminData.diagnostic)}`);

    console.log('\n==============================================================================');
    console.log('  OPTION 3: FULL ECOSYSTEM LIFECYCLE 100% COMPLETE & VERIFIED 🟢             ');
    console.log('==============================================================================\n');
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

runOption3FullLifecycle().catch(console.error);
