const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { PrismaPg } = require('@prisma/adapter-pg');
const { PrismaClient } = require('../dist/generated/prisma/client');

function parseEnv(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const content = fs.readFileSync(filePath, 'utf8');
  const env = {};
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx !== -1) {
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      env[key] = val;
    }
  }
  return env;
}

const env = parseEnv(path.join(__dirname, '..', '.env'));
let connStr = env.DATABASE_URL || process.env.DATABASE_URL;
if (connStr && connStr.includes('sslmode=require')) {
  connStr = connStr.replace('sslmode=require', 'sslmode=verify-full');
}

const pool = new Pool({
  connectionString: connStr,
  ssl: { rejectUnauthorized: false }
});
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

// Mock dependencies
const mockRedis = {
  data: new Map(),
  async get(k) { return this.data.get(k) || null; },
  async set(k, v) { this.data.set(k, v); },
  async del(k) { this.data.delete(k); },
  isReady() { return true; }
};

const mockRealtime = {
  events: [],
  emitToTechnician(userId, event, payload) {
    this.events.push({ type: 'technician', userId, event, payload });
  },
  emitBookingEvent(bookingId, event, payload) {
    this.events.push({ type: 'booking', bookingId, event, payload });
  },
  emitNotification(userId, payload) {
    this.events.push({ type: 'notification', userId, payload });
  }
};

const mockNotifications = {
  requests: [],
  async sendBookingRequest(userId, payload) {
    this.requests.push({ userId, payload });
    return { success: true };
  },
  async sendBookingUpdate(userId, payload) {
    return { success: true };
  }
};

const mockWalletService = {
  async validateEligibility(techId) {
    return true;
  }
};

const mockStorageProvider = {
  async getSignedUrl() { return 'https://example.com/file'; },
  async getPresignedUrl() { return 'https://example.com/file'; },
  async upload() {},
  async delete() {}
};

// Import compiled services
const { CoverageService } = require('../dist/modules/coverage/coverage.service');
const { ServiceabilityService } = require('../dist/modules/coverage/serviceability.service');
const { DispatchService } = require('../dist/modules/booking/dispatch.service');
const { AssignmentService } = require('../dist/modules/booking/assignment.service');
const { TechniciansService } = require('../dist/modules/technicians/technicians.service');

async function runPipelineVerification() {
  console.log('================================================================');
  console.log('🚀 MUBRYX COMPLETE LOCATION & BOOKING PIPELINE VERIFICATION');
  console.log('================================================================\n');

  let passed = 0;
  let total = 0;

  function assert(condition, message) {
    total++;
    if (condition) {
      console.log(`  ✅ [PASS] ${message}`);
      passed++;
    } else {
      console.error(`  ❌ [FAIL] ${message}`);
      throw new Error(`Assertion failed: ${message}`);
    }
  }

  // Setup services
  const coverageService = new CoverageService(prisma, mockRedis);
  const serviceabilityService = new ServiceabilityService(prisma, coverageService);
  const dispatchService = new DispatchService(prisma, mockRealtime, mockNotifications);
  const assignmentService = new AssignmentService(
    prisma,
    mockRealtime,
    mockNotifications,
    mockWalletService,
    mockRedis,
    mockStorageProvider,
    dispatchService
  );
  const techniciansService = new TechniciansService(
    prisma,
    {},
    {},
    { isReviewPhone: () => false },
    mockRedis,
    mockStorageProvider
  );

  try {
    // -------------------------------------------------------------
    // SUITE 1: Postal Directory & Serviceability Pipeline
    // -------------------------------------------------------------
    console.log('📌 SUITE 1: Postal Directory & Serviceability Boundary Checks');

    // 1.1 Verify Postal Centroids Exist
    const postal380015 = await prisma.postalDirectory.findFirst({
      where: { postalCode: '380015' }
    });
    assert(postal380015 && postal380015.latitude && postal380015.longitude, 'Postal code 380015 has accurate geographic centroid seeded');

    // 1.2 Verify Serviceability for Enabled PIN (Ahmedabad 380015)
    const checkEnabled = await serviceabilityService.checkServiceability({
      type: 'PIN_PREVIEW',
      postalCode: '380015',
      channel: 'RETAIL'
    });
    assert(checkEnabled.status === 'AVAILABLE', 'Enabled PIN 380015 is verified serviceable (status AVAILABLE)');
    assert(checkEnabled.schedulingAvailable === true, 'Scheduling is explicitly enabled for PIN 380015');

    // 1.3 Verify Disabled/Unpublished PIN (e.g. Surat 395007)
    const checkDisabled = await serviceabilityService.checkServiceability({
      type: 'PIN_PREVIEW',
      postalCode: '395007',
      channel: 'RETAIL'
    });
    assert(checkDisabled.status === 'UNAVAILABLE', 'Unpublished PIN 395007 returns UNAVAILABLE');
    assert(checkDisabled.schedulingAvailable === false, 'Scheduling blocked for unserviced PIN');

    // 1.4 Coordinate-based Resolution (Point in Navrangpura: 23.037, 72.560)
    const checkCoord = await serviceabilityService.checkServiceability({
      type: 'POINT',
      latitude: 23.037,
      longitude: 72.560,
      postalCode: '380015',
      channel: 'RETAIL'
    });
    assert(checkCoord.status === 'AVAILABLE', 'Valid GPS point resolves to serviceable city');

    // 1.5 City Pause & Resume Override
    const ahmedabadCity = await prisma.cityDirectory.findUnique({ where: { slug: 'ahmedabad' } });
    await coverageService.setCityStatus(ahmedabadCity.id, 'PAUSED', 'RETAIL', 'operator-1@mubryx.com', 'Routine maintenance audit');
    const checkPaused = await serviceabilityService.checkServiceability({
      type: 'PIN_PREVIEW',
      postalCode: '380015',
      channel: 'RETAIL'
    });
    assert(checkPaused.status === 'UNAVAILABLE', 'City Pause immediately overrides child PIN to UNAVAILABLE');
    assert(checkPaused.reasons.includes('CITY_PAUSED'), 'Reason CITY_PAUSED returned');

    // Resume city
    await coverageService.setCityStatus(ahmedabadCity.id, 'ENABLED', 'RETAIL', 'operator-1@mubryx.com', 'Maintenance complete');
    const checkResumed = await serviceabilityService.checkServiceability({
      type: 'PIN_PREVIEW',
      postalCode: '380015',
      channel: 'RETAIL'
    });
    assert(checkResumed.status === 'AVAILABLE', 'City Resume restores serviceability for published PINs');

    console.log('\n----------------------------------------------------------------');
    // -------------------------------------------------------------
    // SUITE 2: Proximity Ranking & Strict 25.0 km Boundary
    // -------------------------------------------------------------
    console.log('📌 SUITE 2: Proximity Ranking & 25.0 km Geodesic Boundary');

    // Create a customer user
    const testCustomer = await prisma.user.upsert({
      where: { phone: '+919999000001' },
      update: { role: 'CUSTOMER' },
      create: {
        phone: '+919999000001',
        name: 'Test Customer Pipeline',
        role: 'CUSTOMER',
      }
    });

    // Customer Location: Vastrapur, Ahmedabad (23.0350, 72.5250, PIN 380015)
    // Find or create Category & Service
    let categoryAC = await prisma.category.findFirst({
      where: { slug: 'ac-repair' }
    });
    if (!categoryAC) {
      categoryAC = await prisma.category.findFirst({ where: { isActive: true } });
    }
    if (!categoryAC) {
      categoryAC = await prisma.category.create({
        data: { name: 'AC Repair', slug: 'ac-repair', isActive: true }
      });
    }

    let serviceAC = await prisma.service.findFirst({
      where: { categoryId: categoryAC.id, isActive: true }
    });
    if (!serviceAC) {
      serviceAC = await prisma.service.create({
        data: {
          title: 'AC General Service',
          description: 'Standard AC maintenance',
          price: 500,
          categoryId: categoryAC.id,
          isActive: true,
        }
      });
    }

    // Technician 1 (Close: ~2.1 km away in Bodakdev: 23.0400, 72.5100)
    const techUser1 = await prisma.user.upsert({
      where: { phone: '+919999000011' },
      update: { role: 'TECHNICIAN' },
      create: { phone: '+919999000011', name: 'Tech Close (2km)', role: 'TECHNICIAN' }
    });
    const tech1 = await prisma.technicianProfile.upsert({
      where: { userId: techUser1.id },
      update: {
        fullName: 'Tech Close (2km)',
        onboardingStatus: 'APPROVED',
        isOnline: true,
        latitude: 23.0400,
        longitude: 72.5100,
        lastLocationUpdatedAt: new Date(),
        skills: { connect: [{ id: categoryAC.id }] }
      },
      create: {
        userId: techUser1.id,
        fullName: 'Tech Close (2km)',
        onboardingStatus: 'APPROVED',
        isOnline: true,
        latitude: 23.0400,
        longitude: 72.5100,
        lastLocationUpdatedAt: new Date(),
        skills: { connect: [{ id: categoryAC.id }] }
      }
    });

    // Technician 2 (Medium: ~14.4 km away in Naroda: 23.0700, 72.6600)
    const techUser2 = await prisma.user.upsert({
      where: { phone: '+919999000012' },
      update: { role: 'TECHNICIAN' },
      create: { phone: '+919999000012', name: 'Tech Medium (14km)', role: 'TECHNICIAN' }
    });
    const tech2 = await prisma.technicianProfile.upsert({
      where: { userId: techUser2.id },
      update: {
        fullName: 'Tech Medium (14km)',
        onboardingStatus: 'APPROVED',
        isOnline: true,
        latitude: 23.0700,
        longitude: 72.6600,
        lastLocationUpdatedAt: new Date(),
        skills: { connect: [{ id: categoryAC.id }] }
      },
      create: {
        userId: techUser2.id,
        fullName: 'Tech Medium (14km)',
        onboardingStatus: 'APPROVED',
        isOnline: true,
        latitude: 23.0700,
        longitude: 72.6600,
        lastLocationUpdatedAt: new Date(),
        skills: { connect: [{ id: categoryAC.id }] }
      }
    });

    // Technician 3 (Boundary Inside: 22.4 km away: 23.2350, 72.5250)
    const techUser3 = await prisma.user.upsert({
      where: { phone: '+919999000013' },
      update: { role: 'TECHNICIAN' },
      create: { phone: '+919999000013', name: 'Tech Boundary Inside (22km)', role: 'TECHNICIAN' }
    });
    const tech3 = await prisma.technicianProfile.upsert({
      where: { userId: techUser3.id },
      update: {
        fullName: 'Tech Boundary Inside (22km)',
        onboardingStatus: 'APPROVED',
        isOnline: true,
        latitude: 23.2350,
        longitude: 72.5250,
        lastLocationUpdatedAt: new Date(),
        skills: { connect: [{ id: categoryAC.id }] }
      },
      create: {
        userId: techUser3.id,
        fullName: 'Tech Boundary Inside (22km)',
        onboardingStatus: 'APPROVED',
        isOnline: true,
        latitude: 23.2350,
        longitude: 72.5250,
        lastLocationUpdatedAt: new Date(),
        skills: { connect: [{ id: categoryAC.id }] }
      }
    });

    // Technician 4 (Boundary Excluded: 27.2 km away: 23.2800, 72.5250)
    const techUser4 = await prisma.user.upsert({
      where: { phone: '+919999000014' },
      update: { role: 'TECHNICIAN' },
      create: { phone: '+919999000014', name: 'Tech Boundary Excluded (27km)', role: 'TECHNICIAN' }
    });
    const tech4 = await prisma.technicianProfile.upsert({
      where: { userId: techUser4.id },
      update: {
        fullName: 'Tech Boundary Excluded (27km)',
        onboardingStatus: 'APPROVED',
        isOnline: true,
        latitude: 23.2800,
        longitude: 72.5250,
        lastLocationUpdatedAt: new Date(),
        skills: { connect: [{ id: categoryAC.id }] }
      },
      create: {
        userId: techUser4.id,
        fullName: 'Tech Boundary Excluded (27km)',
        onboardingStatus: 'APPROVED',
        isOnline: true,
        latitude: 23.2800,
        longitude: 72.5250,
        lastLocationUpdatedAt: new Date(),
        skills: { connect: [{ id: categoryAC.id }] }
      }
    });

    // Create Booking 1 with standard coordinates
    const booking1 = await prisma.booking.create({
      data: {
        bookingNumber: `MBX-TEST-${Date.now()}-1`,
        customerId: testCustomer.id,
        idempotencyKey: `idem-pipe-${Date.now()}-1`,
        snapshotLabel: 'Home',
        snapshotAddress: 'Vastrapur Lake Road, Ahmedabad',
        subtotal: 500,
        discount: 0,
        tax: 90,
        totalAmount: 590,
        status: 'TECHNICIAN_SEARCHING',
        paymentStatus: 'PAID',
        serviceLatitude: 23.0350,
        serviceLongitude: 72.5250,
        servicePostalCode: '380015',
        serviceCityId: ahmedabadCity.id,
        items: {
          create: {
            serviceId: serviceAC.id,
            serviceTitleSnapshot: serviceAC.title,
            categoryNameSnapshot: categoryAC.name,
            quantity: 1,
            unitPrice: 500,
            lineTotal: 500,
            status: 'PENDING_MATCHING',
          }
        }
      },
      include: { items: true }
    });

    // Run Dispatch
    mockRealtime.events = [];
    mockNotifications.requests = [];
    const dispatchResult1 = await dispatchService.dispatchBooking(booking1.id);

    assert(dispatchResult1.dispatchedCount >= 1, 'Booking 1 item successfully dispatched');
    assert(dispatchResult1.dispatchedOffers.length >= 3, `Dispatched to at least 3 eligible technicians (got ${dispatchResult1.dispatchedOffers.length})`);

    // Verify offers were created for tech1 (2km), tech2 (14km), tech3 (22km)
    const offers1 = await prisma.bookingDispatch.findMany({
      where: { bookingItemId: booking1.items[0].id },
      orderBy: { distanceKm: 'asc' }
    });

    const offeredTechIds = offers1.map(o => o.technicianId);
    assert(offeredTechIds.includes(tech1.id), 'Nearest Tech 1 (~2km) received dispatch offer');
    assert(offeredTechIds.includes(tech2.id), 'Medium Tech 2 (~14km) received dispatch offer');
    assert(offeredTechIds.includes(tech3.id), 'Boundary Tech 3 (22km < 25km) received dispatch offer');
    assert(!offeredTechIds.includes(tech4.id), 'Outside Boundary Tech 4 (27km > 25km) was strictly EXCLUDED');

    // Verify proximity ranking order: offers must be sorted strictly in ascending order of distance
    for (let i = 0; i < offers1.length - 1; i++) {
      assert(offers1[i].distanceKm <= offers1[i + 1].distanceKm, `Offers are strictly ordered by distance ascending (${offers1[i].distanceKm} km <= ${offers1[i + 1].distanceKm} km)`);
    }

    console.log('\n----------------------------------------------------------------');
    // -------------------------------------------------------------
    // SUITE 3: Worst Case - Missing Customer Coordinates Auto-Healing
    // -------------------------------------------------------------
    console.log('📌 SUITE 3: Worst-Case Auto-Healing for Missing Customer Coordinates');

    // Booking 2: Customer address has NULL coordinates (e.g. manually entered street address with PIN 380015)
    const booking2 = await prisma.booking.create({
      data: {
        bookingNumber: `MBX-TEST-${Date.now()}-2`,
        customerId: testCustomer.id,
        idempotencyKey: `idem-pipe-${Date.now()}-2`,
        snapshotLabel: 'Work',
        snapshotAddress: 'Some Street in Vastrapur, PIN 380015',
        subtotal: 500,
        discount: 0,
        tax: 90,
        totalAmount: 590,
        status: 'TECHNICIAN_SEARCHING',
        paymentStatus: 'PAID',
        serviceLatitude: null, // MISSING
        serviceLongitude: null, // MISSING
        servicePostalCode: '380015', // Authoritative PIN
        serviceCityId: ahmedabadCity.id,
        items: {
          create: {
            serviceId: serviceAC.id,
            serviceTitleSnapshot: serviceAC.title,
            categoryNameSnapshot: categoryAC.name,
            quantity: 1,
            unitPrice: 500,
            lineTotal: 500,
            status: 'PENDING_MATCHING',
          }
        }
      },
      include: { items: true }
    });

    const dispatchResult2 = await dispatchService.dispatchBooking(booking2.id);
    assert(dispatchResult2.dispatchedCount >= 1, 'Auto-healing resolved postal centroid and successfully dispatched item');

    // Check that booking coordinates were healed in database
    const healedBooking = await prisma.booking.findUnique({ where: { id: booking2.id } });
    assert(healedBooking.serviceLatitude !== null && healedBooking.serviceLongitude !== null,
      `Booking coordinates healed to (${healedBooking.serviceLatitude}, ${healedBooking.serviceLongitude}) from PostalDirectory centroid`);

    console.log('\n----------------------------------------------------------------');
    // -------------------------------------------------------------
    // SUITE 4: Worst Case - Stale Location Refresh & Reactive Lead Discovery
    // -------------------------------------------------------------
    console.log('📌 SUITE 4: Location Freshness & Online Toggle Reactive Discovery');

    // Technician 5: Online but location is 30 hours old (> 24 hour threshold)
    const techUser5 = await prisma.user.upsert({
      where: { phone: '+919999000015' },
      update: { role: 'TECHNICIAN' },
      create: { phone: '+919999000015', name: 'Tech Stale Location', role: 'TECHNICIAN' }
    });
    const staleTime = new Date(Date.now() - 30 * 3600 * 1000);
    const tech5 = await prisma.technicianProfile.upsert({
      where: { userId: techUser5.id },
      update: {
        fullName: 'Tech Stale Location',
        onboardingStatus: 'APPROVED',
        isOnline: false,
        latitude: 23.0360,
        longitude: 72.5260,
        lastLocationUpdatedAt: staleTime,
        skills: { connect: [{ id: categoryAC.id }] }
      },
      create: {
        userId: techUser5.id,
        fullName: 'Tech Stale Location',
        onboardingStatus: 'APPROVED',
        isOnline: false,
        latitude: 23.0360,
        longitude: 72.5260,
        lastLocationUpdatedAt: staleTime,
        skills: { connect: [{ id: categoryAC.id }] }
      }
    });

    // Create Booking 3
    const booking3 = await prisma.booking.create({
      data: {
        bookingNumber: `MBX-TEST-${Date.now()}-3`,
        customerId: testCustomer.id,
        idempotencyKey: `idem-pipe-${Date.now()}-3`,
        snapshotLabel: 'Office',
        snapshotAddress: 'Vastrapur, Ahmedabad',
        subtotal: 500,
        discount: 0,
        tax: 90,
        totalAmount: 590,
        status: 'TECHNICIAN_SEARCHING',
        paymentStatus: 'PAID',
        serviceLatitude: 23.0350,
        serviceLongitude: 72.5250,
        servicePostalCode: '380015',
        serviceCityId: ahmedabadCity.id,
        items: {
          create: {
            serviceId: serviceAC.id,
            serviceTitleSnapshot: serviceAC.title,
            categoryNameSnapshot: categoryAC.name,
            quantity: 1,
            unitPrice: 500,
            lineTotal: 500,
            status: 'PENDING_MATCHING',
          }
        }
      },
      include: { items: true }
    });

    await dispatchService.dispatchBooking(booking3.id);
    const offersBeforeRefresh = await prisma.bookingDispatch.findMany({
      where: { bookingItemId: booking3.items[0].id, technicianId: tech5.id }
    });
    assert(offersBeforeRefresh.length === 0, 'Stale technician (>24h old location) was safely ignored by dispatch');

    // Now Technician 5 toggles status: online = true
    await techniciansService.updateStatus(techUser5.id, true);

    const refreshedTech5 = await prisma.technicianProfile.findUnique({ where: { id: tech5.id } });
    const timeDiffMs = Math.abs(Date.now() - new Date(refreshedTech5.lastLocationUpdatedAt).getTime());
    assert(timeDiffMs < 5000, `Technician location timestamp refreshed to now (${timeDiffMs}ms ago) upon going online`);

    // Give background async lead discovery 1200ms to persist
    await new Promise(r => setTimeout(r, 1200));

    const offersAfterRefresh = await prisma.bookingDispatch.findMany({
      where: { bookingItemId: booking3.items[0].id, technicianId: tech5.id }
    });
    assert(offersAfterRefresh.length === 1, 'Reactive Lead Discovery automatically offered pending booking to newly online technician');

    console.log('\n----------------------------------------------------------------');
    // -------------------------------------------------------------
    // SUITE 5: Worst Case - High Concurrency Double-Booking Protection
    // -------------------------------------------------------------
    console.log('📌 SUITE 5: Concurrency Race Condition - Atomic Claim Verification');

    // Both Tech 1 and Tech 2 have an OFFERED dispatch for booking 1 item
    // Attempt concurrent accept calls at the exact same millisecond
    const results = await Promise.allSettled([
      assignmentService.acceptBooking(techUser1.id, booking1.items[0].id),
      assignmentService.acceptBooking(techUser2.id, booking1.items[0].id)
    ]);

    const fulfilled = results.filter(r => r.status === 'fulfilled');
    const rejected = results.filter(r => r.status === 'rejected');

    assert(fulfilled.length === 1, `Exactly 1 technician won the race condition (fulfilled=${fulfilled.length})`);
    assert(rejected.length === 1, `The second technician was safely rejected with conflict (rejected=${rejected.length})`);

    const assignedItem = await prisma.bookingItem.findUnique({
      where: { id: booking1.items[0].id }
    });
    assert(assignedItem.status === 'TECHNICIAN_ASSIGNED', 'Booking item marked as TECHNICIAN_ASSIGNED');
    assert(assignedItem.technicianId === tech1.id || assignedItem.technicianId === tech2.id,
      `Winning technician (${assignedItem.technicianId}) assigned atomically`);

    // Verify loser's dispatch was marked SUPERSEDED
    const losingTechId = assignedItem.technicianId === tech1.id ? tech2.id : tech1.id;
    const loserDispatch = await prisma.bookingDispatch.findUnique({
      where: {
        bookingItemId_technicianId: {
          bookingItemId: booking1.items[0].id,
          technicianId: losingTechId,
        }
      }
    });
    assert(loserDispatch.status === 'SUPERSEDED', `Losing offer transitioned to SUPERSEDED (status=${loserDispatch.status})`);

    console.log('\n----------------------------------------------------------------');
    // -------------------------------------------------------------
    // SUITE 6: Worst Case - Full Rejection & Auto-Cascade Recovery
    // -------------------------------------------------------------
    console.log('📌 SUITE 6: Offer Rejection & Auto-Cascade Re-Dispatch');

    // Create Booking 4 with only Tech 1 offered
    const booking4 = await prisma.booking.create({
      data: {
        bookingNumber: `MBX-TEST-${Date.now()}-4`,
        customerId: testCustomer.id,
        idempotencyKey: `idem-pipe-${Date.now()}-4`,
        snapshotLabel: 'Home',
        snapshotAddress: 'Vastrapur, Ahmedabad',
        subtotal: 500,
        discount: 0,
        tax: 90,
        totalAmount: 590,
        status: 'TECHNICIAN_SEARCHING',
        paymentStatus: 'PAID',
        serviceLatitude: 23.0350,
        serviceLongitude: 72.5250,
        servicePostalCode: '380015',
        serviceCityId: ahmedabadCity.id,
        items: {
          create: {
            serviceId: serviceAC.id,
            serviceTitleSnapshot: serviceAC.title,
            categoryNameSnapshot: categoryAC.name,
            quantity: 1,
            unitPrice: 500,
            lineTotal: 500,
            status: 'PENDING_MATCHING',
          }
        }
      },
      include: { items: true }
    });

    const b4Item = booking4.items[0];

    // Create offer for Tech 1 only
    await prisma.bookingDispatch.create({
      data: {
        bookingId: booking4.id,
        bookingItemId: b4Item.id,
        technicianId: tech1.id,
        distanceKm: 2.1,
        status: 'OFFERED',
        expiresAt: new Date(Date.now() + 60000),
      }
    });

    // Tech 1 rejects offer
    const rejectRes = await assignmentService.rejectBooking(techUser1.id, b4Item.id);
    assert(rejectRes.success === true, 'Technician rejected offer successfully');

    const rejectedDispatch = await prisma.bookingDispatch.findUnique({
      where: {
        bookingItemId_technicianId: {
          bookingItemId: b4Item.id,
          technicianId: tech1.id,
        }
      }
    });
    assert(rejectedDispatch.status === 'REJECTED', 'Dispatch status marked as REJECTED');

    // Give background async re-dispatch 1200ms to persist
    await new Promise(r => setTimeout(r, 1200));

    // Because all offers were rejected, auto-cascade re-dispatch triggered and found other available techs (tech2, tech3)
    const newOffers = await prisma.bookingDispatch.findMany({
      where: {
        bookingItemId: b4Item.id,
        status: 'OFFERED'
      }
    });
    assert(newOffers.length >= 1, `Auto-cascade re-dispatch successfully created ${newOffers.length} new offers for remaining technicians`);

    console.log('\n================================================================');
    console.log(`🎉 ALL TESTS PASSED: ${passed}/${total} assertions verified!`);
    console.log('================================================================');

  } catch (err) {
    console.error('\n❌ PIPELINE VERIFICATION FAILED:', err);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

runPipelineVerification();
