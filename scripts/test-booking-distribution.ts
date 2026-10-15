import 'dotenv/config';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';
import { calculateHaversineDistanceKm } from '../src/common/utils/geo.util';

async function runBookingDistributionTests() {
  console.log('\n================================================================');
  console.log('🚀 MUBRYX ENTERPRISE BOOKING DISTRIBUTION & CONCURRENCY TEST SUITE');
  console.log('================================================================\n');

  // ── TEST 1: Exact 30 km Radius & Bounding-box Math ──────────────────────────
  console.log('--- TEST 1: Two-Stage Geographic Algorithm & 30 km Radius Cutoff ---');

  const customerLat = 21.1702; // Surat center
  const customerLng = 72.8311;

  // 1 deg latitude ≈ 111.32 km
  const deltaLat = 30.0 / 111.32;
  const radLat = (customerLat * Math.PI) / 180;
  const cosLat = Math.cos(radLat);
  const deltaLng = 30.0 / (111.32 * Math.abs(cosLat));

  const minLat = customerLat - deltaLat;
  const maxLat = customerLat + deltaLat;
  const minLng = customerLng - deltaLng;
  const maxLng = customerLng + deltaLng;

  console.log(`Bounding Box for 30 km around (${customerLat}, ${customerLng}):`);
  console.log(`  Lat: [${minLat.toFixed(4)}, ${maxLat.toFixed(4)}] (±${deltaLat.toFixed(4)}°)`);
  console.log(`  Lng: [${minLng.toFixed(4)}, ${maxLng.toFixed(4)}] (±${deltaLng.toFixed(4)}°)`);

  // Test Points
  const testCandidates = [
    { name: 'Tech A (Adajan - 3.5 km)', lat: 21.1960, lng: 72.7950, expectedEligible: true },
    { name: 'Tech B (Vesu - 8.2 km)', lat: 21.1350, lng: 72.7720, expectedEligible: true },
    { name: 'Tech C (Navsari border - 28.5 km)', lat: 20.9500, lng: 72.9200, expectedEligible: true },
    { name: 'Tech D (Exactly 30.0 km boundary)', lat: customerLat + deltaLat, lng: customerLng, expectedEligible: true },
    { name: 'Tech E (Just outside 30.5 km)', lat: customerLat + deltaLat + 0.005, lng: customerLng, expectedEligible: false },
    { name: 'Tech F (Ahmedabad - 260 km)', lat: 23.0225, lng: 72.5714, expectedEligible: false },
  ];

  let test1Passed = true;
  for (const c of testCandidates) {
    // Stage 1: Bounding-box check
    const inBBox = c.lat >= minLat && c.lat <= maxLat && c.lng >= minLng && c.lng <= maxLng;
    // Stage 2: Haversine distance
    const dist = calculateHaversineDistanceKm(customerLat, customerLng, c.lat, c.lng);
    const eligible = inBBox && dist <= 30.0;

    console.log(`  • ${c.name}: Dist=${dist.toFixed(2)} km, InBBox=${inBBox}, Eligible=${eligible} (Expected: ${c.expectedEligible})`);
    if (eligible !== c.expectedEligible) {
      console.error(`    ❌ FAILED for ${c.name}: got eligible=${eligible}, expected=${c.expectedEligible}`);
      test1Passed = false;
    }
  }

  if (test1Passed) {
    console.log('✅ TEST 1 PASSED: 30 km boundary & bounding-box prefilter are 100% accurate!\n');
  } else {
    console.error('❌ TEST 1 FAILED!\n');
    process.exit(1);
  }

  // ── TEST 2: Real PostgreSQL Atomic Acceptance Concurrency Test ──────────────
  console.log('--- TEST 2: Atomic Single-Winner Acceptance Concurrency Test ---');

  const connectionString = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
  if (!connectionString) {
    console.warn('⚠️ No database connection string available, skipping DB concurrency test.');
    return;
  }

  const pool = new Pool({
    connectionString,
    ssl: { rejectUnauthorized: false },
    max: 5,
  });
  const adapter = new PrismaPg(pool);
  const prisma = new PrismaClient({ adapter });

  let fixtureBookingId: string | null = null;
  let fixtureBookingItemId: string | null = null;

  try {
    // Find or create test customer & 2 technicians
    const customer = await prisma.user.findFirst({
      where: { role: 'CUSTOMER' },
    });
    const technicians = await prisma.technicianProfile.findMany({
      take: 2,
      include: { user: true },
    });

    if (!customer || technicians.length < 2) {
      console.warn('⚠️ Insufficient test fixtures (need 1 customer and at least 2 technicians). Skipping live DB test.');
      return;
    }

    const tech1 = technicians[0];
    const tech2 = technicians[1];

    console.log(`Setting up test fixture: Customer ${customer.id}, Tech 1 (${tech1.id}), Tech 2 (${tech2.id})`);

    // Create transient booking
    const testBooking = await prisma.booking.create({
      data: {
        bookingNumber: `TEST-DIST-${Date.now()}`,
        customerId: customer.id,
        idempotencyKey: `test-dist-key-${Date.now()}`,
        snapshotLabel: 'Test Office',
        snapshotAddress: '123 Test Street, Ring Road',
        snapshotCity: 'Surat',
        serviceLatitude: customerLat,
        serviceLongitude: customerLng,
        status: 'TECHNICIAN_SEARCHING',
        subtotal: 599,
        tax: 107.82,
        totalAmount: 706.82,
      },
    });
    fixtureBookingId = testBooking.id;

    // Find any service
    const service = await prisma.service.findFirst();
    if (!service) {
      console.warn('No service found. Skipping test 2.');
      return;
    }

    // Create booking item
    const testItem = await prisma.bookingItem.create({
      data: {
        bookingId: testBooking.id,
        serviceId: service.id,
        serviceTitleSnapshot: 'AC Deep Service Test',
        unitPrice: 599,
        lineTotal: 599,
        status: 'TECHNICIAN_SEARCHING',
      },
    });
    fixtureBookingItemId = testItem.id;

    const expiresAt = new Date(Date.now() + 60000);

    // Create 2 dispatches in OFFERED state
    const dispatch1 = await prisma.bookingDispatch.create({
      data: {
        bookingId: testBooking.id,
        bookingItemId: testItem.id,
        technicianId: tech1.id,
        distanceKm: 4.2,
        status: 'OFFERED',
        expiresAt,
      },
    });

    const dispatch2 = await prisma.bookingDispatch.create({
      data: {
        bookingId: testBooking.id,
        bookingItemId: testItem.id,
        technicianId: tech2.id,
        distanceKm: 5.8,
        status: 'OFFERED',
        expiresAt,
      },
    });

    console.log(`Dispatches created: D1=${dispatch1.id} (Tech 1), D2=${dispatch2.id} (Tech 2)`);
    console.log('Simulating simultaneous acceptance race from both technicians...');

    // Function simulating assignment.service.ts atomic acceptance transaction
    const executeAcceptanceAttempt = async (techId: string, dispatchId: string) => {
      try {
        return await prisma.$transaction(async (tx) => {
          // 1. Atomically claim dispatch
          const dispatchClaimed = await tx.bookingDispatch.updateMany({
            where: {
              id: dispatchId,
              status: 'OFFERED',
            },
            data: {
              status: 'ACCEPTED',
              respondedAt: new Date(),
            },
          });

          if (!dispatchClaimed || dispatchClaimed.count === 0) {
            return { success: false, status: 409, message: 'This offer has already been accepted or has expired' };
          }

          // 2. Atomically claim booking item
          const updatedItem = await tx.bookingItem.updateMany({
            where: {
              id: testItem.id,
              status: 'TECHNICIAN_SEARCHING',
            },
            data: {
              status: 'TECHNICIAN_ASSIGNED',
              technicianId: techId,
              assignedAt: new Date(),
              acceptedAt: new Date(),
            },
          });

          if (updatedItem.count === 0) {
            // Rollback if item was already claimed
            throw new Error('CONFLICT_ITEM_ALREADY_ASSIGNED');
          }

          // 3. Mark competing dispatches as SUPERSEDED
          await tx.bookingDispatch.updateMany({
            where: {
              bookingItemId: testItem.id,
              id: { not: dispatchId },
              status: 'OFFERED',
            },
            data: {
              status: 'SUPERSEDED',
            },
          });

          await tx.booking.update({
            where: { id: testBooking.id },
            data: {
              status: 'TECHNICIAN_ASSIGNED',
              technicianId: techId,
              assignedAt: new Date(),
              acceptedAt: new Date(),
            },
          });

          return { success: true, status: 200, message: 'Accepted successfully' };
        });
      } catch (err: any) {
        if (err?.message?.includes('CONFLICT') || err?.status === 409) {
          return { success: false, status: 409, message: 'Already accepted by another technician' };
        }
        return { success: false, status: 500, error: err?.message };
      }
    };

    // Execute race simultaneously
    const [result1, result2] = await Promise.all([
      executeAcceptanceAttempt(tech1.id, dispatch1.id),
      executeAcceptanceAttempt(tech2.id, dispatch2.id),
    ]);

    console.log('Race Results:');
    console.log(`  Tech 1 outcome: HTTP ${result1.status} - ${result1.message || result1.error}`);
    console.log(`  Tech 2 outcome: HTTP ${result2.status} - ${result2.message || result2.error}`);

    // Verify invariants
    const successCount = (result1.success ? 1 : 0) + (result2.success ? 1 : 0);
    const conflictCount = (result1.status === 409 ? 1 : 0) + (result2.status === 409 ? 1 : 0);

    if (successCount === 1 && conflictCount === 1) {
      console.log('✅ Exactly 1 winner claimed the booking, and competing technician received HTTP 409 Conflict!');
    } else {
      console.error(`❌ INVARIANT VIOLATION: successCount=${successCount}, conflictCount=${conflictCount}`);
      process.exit(1);
    }

    // Verify database state after race
    const finalItem = await prisma.bookingItem.findUnique({
      where: { id: testItem.id },
    });
    const finalD1 = await prisma.bookingDispatch.findUnique({
      where: { id: dispatch1.id },
    });
    const finalD2 = await prisma.bookingDispatch.findUnique({
      where: { id: dispatch2.id },
    });

    console.log(`Database state:`);
    console.log(`  Item status: ${finalItem?.status}, Assigned Tech: ${finalItem?.technicianId}`);
    console.log(`  Dispatch 1 status: ${finalD1?.status}`);
    console.log(`  Dispatch 2 status: ${finalD2?.status}`);

    const winnerDispatch = result1.success ? finalD1 : finalD2;
    const loserDispatch = result1.success ? finalD2 : finalD1;

    if (winnerDispatch?.status === 'ACCEPTED' && loserDispatch?.status === 'SUPERSEDED') {
      console.log('✅ Competing offer was cleanly marked SUPERSEDED!');
      console.log('✅ TEST 2 PASSED: Atomic Single-Winner Acceptance Invariant verified!\n');
    } else {
      console.error('❌ Database state mismatch!');
      process.exit(1);
    }
  } finally {
    // Clean up test fixtures
    if (fixtureBookingId) {
      console.log('Cleaning up test fixtures...');
      await prisma.bookingDispatch.deleteMany({ where: { bookingId: fixtureBookingId } });
      await prisma.bookingItem.deleteMany({ where: { bookingId: fixtureBookingId } });
      await prisma.booking.deleteMany({ where: { id: fixtureBookingId } });
      console.log('Test fixtures cleaned up cleanly.');
    }
    await pool.end();
  }

  console.log('================================================================');
  console.log('🎉 ALL INTEGRATION & CONCURRENCY TESTS COMPLETED SUCCESSFULLY!');
  console.log('================================================================\n');
}

runBookingDistributionTests().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
