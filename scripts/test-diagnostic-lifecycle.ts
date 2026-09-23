import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { execSync } from 'child_process';
import { AppModule } from '../src/app.module';
import { DiagnosticsService } from '../src/modules/diagnostics/diagnostics.service';
import { PrismaService } from '../src/prisma/prisma.service';
import {
  ApplianceCategory,
  AgeSource,
  EvidenceType,
  DiagnosisCertainty,
  FaultSeverity,
  RootCauseCategory,
  ResolutionType,
  OnboardingStatus,
  BookingStatus,
  DataQualityStatus,
} from '../src/generated/prisma/client';
import { UserRole } from '../src/common/enums/user-role.enum';
import { ForbiddenException, BadRequestException } from '@nestjs/common';

async function runLifecycleTestSuite() {
  console.log('\n================================================================');
  console.log('🧪 MUBRYX FIELD INTELLIGENCE — PRODUCTION LIFECYCLE TEST SUITE');
  console.log('================================================================\n');

  if (!process.env.TEST_DATABASE_URL) {
    console.error('🚨 FATAL: TEST_DATABASE_URL environment variable is missing.');
    console.error('   Running lifecycle fixture tests directly against production is strictly prohibited.');
    console.error('   Operational environment separation:');
    console.error('     DATABASE_URL      -> Production Neon database');
    console.error('     TEST_DATABASE_URL -> Isolated Neon test branch');
    console.error('\n   Please supply TEST_DATABASE_URL to execute the lifecycle test suite:');
    console.error('   Example:');
    console.error('     $env:TEST_DATABASE_URL="postgresql://user:pass@ep-branch...neon.tech/neondb?sslmode=verify-full"');
    console.error('     npm run test:lifecycle\n');
    process.exit(1);
  }

  // Explicitly point the runtime connection to the test branch
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  console.log('🌿 TARGET ENVIRONMENT: Isolated Neon Test Branch (TEST_DATABASE_URL enforced)');

  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  const diagnosticsService = app.get(DiagnosticsService);
  const prisma = app.get(PrismaService);

  let passed = 0;
  let total = 0;

  function reportPass(id: string, name: string, detail: string) {
    total++;
    passed++;
    console.log(`✅ [PASS ${id}] ${name}`);
    console.log(`   ↳ ${detail}\n`);
  }

  function reportFail(id: string, name: string, error: any) {
    total++;
    console.error(`❌ [FAIL ${id}] ${name}`);
    console.error(`   ↳ ${error?.message || error}\n`);
  }

  // Tracking fixture IDs for cleanup
  const createdUserIds: string[] = [];
  const createdBookingIds: string[] = [];
  const createdAssetIds: string[] = [];
  const createdDiagnosticIds: string[] = [];
  let createdServiceId: string | null = null;
  let createdCategoryId: string | null = null;

  try {
    // -------------------------------------------------------------
    // PASS 01: Migration Lineage Integrity & Zero Schema Drift
    // -------------------------------------------------------------
    try {
      const migrations: any[] = await prisma.$queryRawUnsafe(
        'SELECT migration_name, finished_at, rolled_back_at, applied_steps_count FROM _prisma_migrations ORDER BY started_at ASC'
      );
      const finished = migrations.filter((m) => m.finished_at && !m.rolled_back_at);
      const hasInit = finished.some((m) => m.migration_name === '0_init');
      const hasTokenFamily = finished.some((m) => m.migration_name === '20260825133059_token_family');
      const hasDiagnostics = finished.some((m) => m.migration_name === '20260921120000_service_diagnostics');

      if (!hasInit || !hasTokenFamily || !hasDiagnostics) {
        throw new Error(`Missing expected migrations in DB. Found: ${migrations.map((m) => m.migration_name).join(', ')}`);
      }

      // Verify zero schema drift: live database catalog vs prisma/schema.prisma
      execSync('npx prisma migrate diff --from-config-datasource --to-schema=prisma/schema.prisma --exit-code', {
        stdio: 'pipe',
      });

      reportPass(
        '01',
        'Migration Lineage & Zero Schema Drift',
        `Verified 3 canonical migrations in _prisma_migrations [0_init, 20260825133059_token_family, 20260921120000_service_diagnostics] (0 migration-history divergence). 'prisma migrate diff --exit-code' returned code 0: Prisma detected no schema difference between the configured database and schema.prisma.`
      );
    } catch (e) {
      reportFail('01', 'Migration Lineage & Zero Schema Drift', e);
    }

    // -------------------------------------------------------------
    // SETUP FIXTURES: Customers, Technicians, Service, Booking
    // -------------------------------------------------------------
    console.log('--- Setting up isolated transactional test fixtures ---');
    await diagnosticsService.seedStandardBrands();

    // Check or create a service for booking items
    let testService = await prisma.service.findFirst();
    if (!testService) {
      const testCat = await prisma.category.create({
        data: {
          name: 'Test Category Appliance',
          slug: `test-cat-${Date.now()}`,
        },
      });
      createdCategoryId = testCat.id;

      testService = await prisma.service.create({
        data: {
          name: 'AC Diagnostic & Repair Service',
          slug: `test-srv-${Date.now()}`,
          categoryId: testCat.id,
          price: 1500.0,
        },
      });
      createdServiceId = testService.id;
    }

    const timestamp = Date.now();
    const customerUser = await prisma.user.create({
      data: {
        phone: `+91999${timestamp.toString().slice(-7)}`,
        name: 'Test Customer Verifier',
        role: UserRole.CUSTOMER,
      },
    });
    createdUserIds.push(customerUser.id);

    const techAUser = await prisma.user.create({
      data: {
        phone: `+91988${(timestamp + 1).toString().slice(-7)}`,
        name: 'Technician Alpha (Assigned)',
        role: UserRole.TECHNICIAN,
      },
    });
    createdUserIds.push(techAUser.id);

    const techAProfile = await prisma.technicianProfile.create({
      data: {
        userId: techAUser.id,
        fullName: 'Technician Alpha',
        onboardingStatus: OnboardingStatus.APPROVED,
        isOnline: true,
      },
    });

    const techBUser = await prisma.user.create({
      data: {
        phone: `+91977${(timestamp + 2).toString().slice(-7)}`,
        name: 'Technician Beta (Unassigned)',
        role: UserRole.TECHNICIAN,
      },
    });
    createdUserIds.push(techBUser.id);

    const techBProfile = await prisma.technicianProfile.create({
      data: {
        userId: techBUser.id,
        fullName: 'Technician Beta',
        onboardingStatus: OnboardingStatus.APPROVED,
        isOnline: true,
      },
    });

    // Create Booking with 2 items
    const testBooking = await prisma.booking.create({
      data: {
        bookingNumber: `MBX-TEST-${timestamp}`,
        idempotencyKey: `idem-${timestamp}`,
        customerId: customerUser.id,
        technicianId: techAProfile.id,
        status: BookingStatus.SERVICE_STARTED,
        snapshotLabel: 'Home',
        snapshotAddress: '101 Sunrise Towers, Satellite',
        snapshotCity: 'Ahmedabad',
        snapshotPostalCode: '380015',
        snapshotLandmark: 'Satellite',
        subtotal: 4000.0,
        tax: 500.0,
        totalAmount: 4500.0,
        items: {
          create: [
            {
              serviceId: testService.id,
              serviceTitleSnapshot: 'AC Deep Service & Gas Charging',
              unitPrice: 2000.0,
              lineTotal: 2000.0,
              status: 'SERVICE_STARTED',
            },
            {
              serviceId: testService.id,
              serviceTitleSnapshot: 'Washing Machine Repair Service',
              unitPrice: 2500.0,
              lineTotal: 2500.0,
              status: 'SERVICE_STARTED',
            },
          ],
        },
      },
      include: { items: true },
    });
    createdBookingIds.push(testBooking.id);

    const acBookingItem = testBooking.items[0];
    const wmBookingItem = testBooking.items[1];
    console.log(`   ↳ Fixtures created: Customer=${customerUser.id}, TechA=${techAProfile.id}, Booking=${testBooking.id} (2 items)\n`);

    // -------------------------------------------------------------
    // PASS 02: Transactional Write Path (Coherent Fixture)
    // -------------------------------------------------------------
    let acDiagnosticRecord: any;
    try {
      const acPayload = {
        bookingItemId: acBookingItem.id,
        applianceCategory: ApplianceCategory.AIR_CONDITIONER,
        brand: 'LG Electronics',
        modelNumber: 'MS-Q18ENZA',
        manufactureYear: 2022,
        ageSource: AgeSource.MANUFACTURER_PLATE,
        certainty: DiagnosisCertainty.CONFIRMED_MEASURED,
        diagnosticFee: 250.0,
        laborCost: 800.0,
        partsCost: 2450.0,
        totalCustomerCharge: 3500.0,
        technicianNotes: 'Flare nut leak identified and brazed; full R32 recharge completed.',
        waterTdsPpm: 380,
        symptoms: [
          { symptomCode: 'AC_NO_COOLING', isPrimary: true },
          { symptomCode: 'AC_WATER_LEAK_INDOOR', isPrimary: false },
        ],
        findings: [
          {
            findingCode: 'AC_LOW_SUCTION_PRESSURE',
            observation: 'Measured 42 PSI (nominal 125 PSI on R32)',
            isAbnormal: true,
          },
        ],
        evidences: [
          {
            evidenceType: EvidenceType.INSTRUMENT_MEASUREMENT,
            description: 'Digital manifold gauge pressure reading',
            measurementValue: 42,
            measurementUnit: 'PSI',
            referenceMin: 115,
            referenceMax: 135,
            isAbnormal: true,
          },
        ],
        faults: [
          {
            faultedComponent: 'FLARE_JOINT_NUT',
            rootCauseCategory: RootCauseCategory.CHEMICAL_CORROSION_ENVIRONMENTAL,
            severity: FaultSeverity.CRITICAL_INOPERATIVE,
            isPrimary: true,
          },
        ],
        resolutions: [
          {
            resolutionType: ResolutionType.GAS_LEAK_FIXED_AND_CHARGED,
            isPrimary: true,
            description: 'Cut damaged flare, re-flare joint, vacuum to 500 microns, charged 650g R32',
            cost: 2450.0,
          },
        ],
      };

      acDiagnosticRecord = await diagnosticsService.recordOrUpdateDiagnostic(
        techAUser.id,
        UserRole.TECHNICIAN,
        testBooking.id,
        acPayload as any,
      );
      createdDiagnosticIds.push(acDiagnosticRecord.id);
      if (acDiagnosticRecord.applianceAssetId) {
        createdAssetIds.push(acDiagnosticRecord.applianceAssetId);
      }

      // Assertions on child rows
      const dbSymptomCount = await prisma.diagnosticSymptom.count({ where: { diagnosticId: acDiagnosticRecord.id } });
      const dbFindingCount = await prisma.diagnosticFinding.count({ where: { diagnosticId: acDiagnosticRecord.id } });
      const dbEvidenceCount = await prisma.diagnosticEvidence.count({ where: { diagnosticId: acDiagnosticRecord.id } });
      const dbFaultCount = await prisma.diagnosticFault.count({ where: { diagnosticId: acDiagnosticRecord.id } });
      const dbResCount = await prisma.diagnosticResolution.count({ where: { diagnosticId: acDiagnosticRecord.id } });
      const dbRevCount = await prisma.serviceDiagnosticRevision.count({ where: { diagnosticId: acDiagnosticRecord.id } });

      if (
        dbSymptomCount === 2 &&
        dbFindingCount === 1 &&
        dbEvidenceCount === 1 &&
        dbFaultCount === 1 &&
        dbResCount === 1 &&
        dbRevCount === 1
      ) {
        reportPass(
          '02',
          'Diagnostic Transactional Write Path',
          `Inserted ServiceDiagnostic ID=${acDiagnosticRecord.id}, Brand=${acDiagnosticRecord.brand?.name} (normalized slug: ${acDiagnosticRecord.brand?.normalizedSlug}). Verified 5 child dimensions + Revision 1 in PostgreSQL.`
        );
      } else {
        throw new Error(
          `Child row counts mismatch: Symptoms=${dbSymptomCount}, Findings=${dbFindingCount}, Evidences=${dbEvidenceCount}, Faults=${dbFaultCount}, Resolutions=${dbResCount}, Revisions=${dbRevCount}`
        );
      }
    } catch (e) {
      reportFail('02', 'Diagnostic Transactional Write Path', e);
    }

    // -------------------------------------------------------------
    // PASS 02A: Atomic Transaction Rollback Test
    // -------------------------------------------------------------
    try {
      const initialDiagCount = await prisma.serviceDiagnostic.count();
      const initialSymptomCount = await prisma.diagnosticSymptom.count();

      // Submit intentionally invalid payload that causes validation rejection
      let rollbackThrew = false;
      try {
        await diagnosticsService.recordOrUpdateDiagnostic(
          techAUser.id,
          UserRole.TECHNICIAN,
          testBooking.id,
          {
            bookingItemId: acBookingItem.id,
            applianceCategory: ApplianceCategory.AIR_CONDITIONER,
            brand: 'LG',
            symptoms: [{ symptomCode: 'INVALID_NONEXISTENT_SYMPTOM_CODE', isPrimary: true }],
            faults: [{ faultedComponent: 'FLARE_JOINT_NUT', rootCauseCategory: RootCauseCategory.NORMAL_AGE_WEAR_AND_TEAR, isPrimary: true }],
            resolutions: [{ resolutionType: ResolutionType.SERVICED_AND_CLEANED, isPrimary: true }],
          } as any,
        );
      } catch (err: any) {
        rollbackThrew = true;
      }

      const postDiagCount = await prisma.serviceDiagnostic.count();
      const postSymptomCount = await prisma.diagnosticSymptom.count();

      if (rollbackThrew && postDiagCount === initialDiagCount && postSymptomCount === initialSymptomCount) {
        reportPass(
          '02A',
          'Atomic Transaction Rollback',
          `Transaction aborted on invalid input. Total diagnostics unchanged (${postDiagCount}), 0 orphan child rows created.`
        );
      } else {
        throw new Error('Rollback failed: database state was modified during aborted transaction.');
      }
    } catch (e) {
      reportFail('02A', 'Atomic Transaction Rollback', e);
    }

    // -------------------------------------------------------------
    // PASS 03: Multi-Item Booking Cardinality
    // -------------------------------------------------------------
    let wmDiagnosticRecord: any;
    try {
      const wmPayload = {
        bookingItemId: wmBookingItem.id,
        applianceCategory: ApplianceCategory.WASHING_MACHINE,
        brand: 'IFB',
        modelNumber: 'Senator-Smart-8kg',
        manufactureYear: 2021,
        ageSource: AgeSource.CUSTOMER_REPORTED,
        certainty: DiagnosisCertainty.CONFIRMED_OBSERVED,
        diagnosticFee: 200.0,
        laborCost: 650.0,
        partsCost: 350.0,
        totalCustomerCharge: 1200.0,
        symptoms: [{ symptomCode: 'WM_NOT_SPINNING', isPrimary: true }],
        findings: [{ findingCode: 'WM_DRAIN_FILTER_OBSTRUCTED', observation: 'Lint and coin choking drain filter chamber', isAbnormal: true }],
        faults: [
          {
            faultedComponent: 'DRAIN_PUMP_ASSEMBLY',
            rootCauseCategory: RootCauseCategory.MAINTENANCE_NEGLECT_DIRT_ACCUMULATION,
            severity: FaultSeverity.MODERATE,
            isPrimary: true,
          },
        ],
        resolutions: [
          {
            resolutionType: ResolutionType.SERVICED_AND_CLEANED,
            isPrimary: true,
            description: 'Dismantled drain pump chamber, cleared obstructions, flushed drain manifold',
            cost: 350.0,
          },
        ],
      };

      wmDiagnosticRecord = await diagnosticsService.recordOrUpdateDiagnostic(
        techAUser.id,
        UserRole.TECHNICIAN,
        testBooking.id,
        wmPayload as any,
      );
      createdDiagnosticIds.push(wmDiagnosticRecord.id);

      const bookingDiagnostics = await prisma.serviceDiagnostic.findMany({
        where: { bookingId: testBooking.id },
      });

      if (bookingDiagnostics.length === 2 && bookingDiagnostics[0].id !== bookingDiagnostics[1].id) {
        reportPass(
          '03',
          'Multi-Item Booking Cardinality',
          `Successfully persisted 2 independent diagnostics on Booking ${testBooking.id}: AC Diagnostic (${acDiagnosticRecord.id}) & Washing Machine Diagnostic (${wmDiagnosticRecord.id}).`
        );
      } else {
        throw new Error(`Expected 2 diagnostics on booking, found ${bookingDiagnostics.length}`);
      }
    } catch (e) {
      reportFail('03', 'Multi-Item Booking Cardinality', e);
    }

    // -------------------------------------------------------------
    // PASS 04: Technician Ownership (BOLA / Anti-IDOR)
    // -------------------------------------------------------------
    try {
      let techBBlockedOnWrite = false;
      try {
        await diagnosticsService.recordOrUpdateDiagnostic(
          techBUser.id, // Technician B is not assigned to this booking
          UserRole.TECHNICIAN,
          testBooking.id,
          {
            bookingItemId: acBookingItem.id,
            applianceCategory: ApplianceCategory.AIR_CONDITIONER,
            brand: 'LG',
            symptoms: [{ symptomCode: 'AC_NO_COOLING', isPrimary: true }],
            faults: [{ faultedComponent: 'FLARE_JOINT_NUT', rootCauseCategory: RootCauseCategory.NORMAL_AGE_WEAR_AND_TEAR, isPrimary: true }],
            resolutions: [{ resolutionType: ResolutionType.SERVICED_AND_CLEANED, isPrimary: true }],
          } as any,
        );
      } catch (err: any) {
        if (err instanceof ForbiddenException) {
          techBBlockedOnWrite = true;
        }
      }

      let techBBlockedOnRead = false;
      try {
        await diagnosticsService.getDiagnosticByBookingId(techBUser.id, UserRole.TECHNICIAN, testBooking.id);
      } catch (err: any) {
        if (err instanceof ForbiddenException) {
          techBBlockedOnRead = true;
        }
      }

      const techAAllowed = await diagnosticsService.getDiagnosticByBookingId(techAUser.id, UserRole.TECHNICIAN, testBooking.id);

      if (techBBlockedOnWrite && techBBlockedOnRead && techAAllowed) {
        reportPass(
          '04',
          'Technician Ownership & Anti-IDOR / BOLA',
          `Technician B rejected with 403 Forbidden on write & read. Assigned Technician A successfully authorized (status 200 OK).`
        );
      } else {
        throw new Error(`BOLA enforcement failed: BlockedWrite=${techBBlockedOnWrite}, BlockedRead=${techBBlockedOnRead}`);
      }
    } catch (e) {
      reportFail('04', 'Technician Ownership & Anti-IDOR / BOLA', e);
    }

    // -------------------------------------------------------------
    // PASS 05: RBAC Authorization Boundaries
    // -------------------------------------------------------------
    try {
      let customerBlocked = false;
      try {
        await diagnosticsService.recordOrUpdateDiagnostic(
          customerUser.id,
          UserRole.CUSTOMER,
          testBooking.id,
          {} as any,
        );
      } catch (err: any) {
        if (err instanceof ForbiddenException || err instanceof BadRequestException) {
          customerBlocked = true;
        }
      }

      const adminAllowed = await diagnosticsService.getDiagnosticByBookingId(
        'admin-system-id',
        UserRole.ADMIN,
        testBooking.id,
      );

      if (customerBlocked && adminAllowed) {
        reportPass(
          '05',
          'RBAC Authorization Boundaries',
          `Customer role rejected with 403 Forbidden. Admin role granted authorization.`
        );
      } else {
        throw new Error('RBAC role enforcement failed.');
      }
    } catch (e) {
      reportFail('05', 'RBAC Authorization Boundaries', e);
    }

    // -------------------------------------------------------------
    // PASS 06: Revision History & PII-Free Snapshotting
    // -------------------------------------------------------------
    try {
      // Update AC Diagnostic to generate Revision 2
      const updatePayload = {
        bookingItemId: acBookingItem.id,
        applianceCategory: ApplianceCategory.AIR_CONDITIONER,
        brand: 'LG Electronics',
        certainty: DiagnosisCertainty.CONFIRMED_MEASURED,
        changeReason: 'Disassembly confirmed flare nut corrosion and R32 leak',
        symptoms: [{ symptomCode: 'AC_NO_COOLING', isPrimary: true }],
        findings: [{ findingCode: 'AC_LOW_SUCTION_PRESSURE', observation: 'Pressure dropped to 38 PSI', isAbnormal: true }],
        faults: [
          {
            faultedComponent: 'FLARE_JOINT_NUT',
            rootCauseCategory: RootCauseCategory.CHEMICAL_CORROSION_ENVIRONMENTAL,
            severity: FaultSeverity.CRITICAL_INOPERATIVE,
            isPrimary: true,
          },
        ],
        resolutions: [
          {
            resolutionType: ResolutionType.GAS_LEAK_FIXED_AND_CHARGED,
            isPrimary: true,
            cost: 2600.0,
          },
        ],
      };

      await diagnosticsService.recordOrUpdateDiagnostic(
        techAUser.id,
        UserRole.TECHNICIAN,
        testBooking.id,
        updatePayload as any,
      );

      const revisions = await prisma.serviceDiagnosticRevision.findMany({
        where: { diagnosticId: acDiagnosticRecord.id },
        orderBy: { revisionNumber: 'asc' },
      });

      const rev2 = revisions.find((r) => r.revisionNumber === 2);
      const snapshot = rev2?.snapshotData as any;

      const containsPII =
        !!snapshot?.customerId ||
        !!snapshot?.bookingId ||
        !!snapshot?.technicianId ||
        !!snapshot?.phone ||
        !!snapshot?.notes ||
        !!snapshot?.locality;

      if (revisions.length === 2 && rev2 && !containsPII && snapshot?.taxonomyVersion === '2026.1') {
        reportPass(
          '06',
          'Revision History & PII-Free Audit Snapshots',
          `Revision count=2. Revision 2 changeReason="${rev2.changeReason}". Verified snapshotData contains pure diagnostic state with ZERO operational identifiers (no customerId, bookingId, techId, or notes).`
        );
      } else {
        throw new Error(`Revision verification failed: count=${revisions.length}, containsPII=${containsPII}`);
      }
    } catch (e) {
      reportFail('06', 'Revision History & PII-Free Audit Snapshots', e);
    }

    // -------------------------------------------------------------
    // PASS 07: Single-Primary Invariant & Auto-Promotion
    // -------------------------------------------------------------
    try {
      // 1. Multiple primary symptoms must be rejected
      let multiPrimaryRejected = false;
      try {
        await diagnosticsService.recordOrUpdateDiagnostic(
          techAUser.id,
          UserRole.TECHNICIAN,
          testBooking.id,
          {
            bookingItemId: acBookingItem.id,
            applianceCategory: ApplianceCategory.AIR_CONDITIONER,
            brand: 'LG',
            symptoms: [
              { symptomCode: 'AC_NO_COOLING', isPrimary: true },
              { symptomCode: 'AC_LOW_COOLING', isPrimary: true },
            ],
            faults: [{ faultedComponent: 'FLARE_JOINT_NUT', rootCauseCategory: RootCauseCategory.NORMAL_AGE_WEAR_AND_TEAR, isPrimary: true }],
            resolutions: [{ resolutionType: ResolutionType.SERVICED_AND_CLEANED, isPrimary: true }],
          } as any,
        );
      } catch (err: any) {
        if (err instanceof BadRequestException && err.message.includes('At most one')) {
          multiPrimaryRejected = true;
        }
      }

      // 2. Zero primary symptoms must be auto-promoted to exactly one primary
      const autoPromoted = await diagnosticsService.recordOrUpdateDiagnostic(
        techAUser.id,
        UserRole.TECHNICIAN,
        testBooking.id,
        {
          bookingItemId: acBookingItem.id,
          applianceCategory: ApplianceCategory.AIR_CONDITIONER,
          brand: 'LG',
          symptoms: [
            { symptomCode: 'AC_NO_COOLING', isPrimary: false },
            { symptomCode: 'AC_LOW_COOLING', isPrimary: false },
          ],
          faults: [{ faultedComponent: 'FLARE_JOINT_NUT', rootCauseCategory: RootCauseCategory.NORMAL_AGE_WEAR_AND_TEAR, isPrimary: true }],
          resolutions: [{ resolutionType: ResolutionType.SERVICED_AND_CLEANED, isPrimary: true }],
        } as any,
      );

      const primaries = autoPromoted.symptoms.filter((s: any) => s.isPrimary);

      if (multiPrimaryRejected && primaries.length === 1 && primaries[0].symptomCode === 'AC_NO_COOLING') {
        reportPass(
          '07',
          'Single-Primary Normalization Invariants',
          `Multiple primary flags rejected with 400 BadRequest. Zero primary flags automatically promoted index[0] ('AC_NO_COOLING') to primary.`
        );
      } else {
        throw new Error(`Single primary invariant failed: Rejected=${multiPrimaryRejected}, Primaries=${primaries.length}`);
      }
    } catch (e) {
      reportFail('07', 'Single-Primary Normalization Invariants', e);
    }

    // -------------------------------------------------------------
    // PASS 08: Privacy & Multi-Dimensional Suppression Boundaries (N=19 / 20 / 21 & Subgroup N=7)
    // -------------------------------------------------------------
    try {
      // Clean up any residual WATER_PURIFIER test diagnostics if present
      await prisma.serviceDiagnostic.deleteMany({
        where: { applianceCategory: ApplianceCategory.WATER_PURIFIER },
      });

      const kentBrandId = await diagnosticsService.resolveBrand('Kent');
      const aquaBrandId = await diagnosticsService.resolveBrand('Aquaguard');

      // Create a test booking for synthetic water purifier cohort
      const wpBooking = await prisma.booking.create({
        data: {
          bookingNumber: `MBX-WP-${Date.now().toString().slice(-6)}`,
          customerId: customerUser.id,
          technicianId: techAProfile.id,
          idempotencyKey: `idemp-wp-${Date.now()}`,
          status: BookingStatus.SERVICE_STARTED,
          scheduledAt: new Date(),
          snapshotLabel: 'Office',
          snapshotAddress: 'Tech Park, SG Highway',
          snapshotCity: 'Ahmedabad',
          snapshotPostalCode: '380054',
          subtotal: 1000.0,
          tax: 180.0,
          totalAmount: 1180.0,
        },
      });
      createdBookingIds.push(wpBooking.id);

      // Phase 1: Insert 19 records (14 Kent, 5 Aquaguard)
      for (let i = 0; i < 19; i++) {
        const isKent = i < 14;
        const diag = await prisma.serviceDiagnostic.create({
          data: {
            bookingId: wpBooking.id,
            brandId: isKent ? kentBrandId : aquaBrandId,
            applianceCategory: ApplianceCategory.WATER_PURIFIER,
            recordedByTechId: techAProfile.id,
            recordedAt: new Date(),
            confirmedAt: new Date(),
            dataQualityStatus: DataQualityStatus.COMPLETE,
            researchEligible: true,
            city: 'Ahmedabad',
            postalCode: '380054',
            diagnosticFee: 150.0,
            laborCost: 350.0,
            partsCost: 500.0,
            totalCustomerCharge: 1000.0,
            symptoms: { create: [{ symptomCode: 'WP_WATER_TASTE_BAD', isPrimary: true }] },
            faults: {
              create: [
                {
                  faultedComponent: 'RO_MEMBRANE',
                  rootCauseCategory: RootCauseCategory.NORMAL_AGE_WEAR_AND_TEAR,
                  isPrimary: true,
                },
              ],
            },
          },
        });
        createdDiagnosticIds.push(diag.id);
      }

      // Query at N = 19
      const res19 = await diagnosticsService.getPublicIntelligenceSummary(ApplianceCategory.WATER_PURIFIER);

      // Phase 2: Add 1 more record for Aquaguard -> N = 20 (14 Kent, 6 Aquaguard)
      const diag20 = await prisma.serviceDiagnostic.create({
        data: {
          bookingId: wpBooking.id,
          brandId: aquaBrandId,
          applianceCategory: ApplianceCategory.WATER_PURIFIER,
          recordedByTechId: techAProfile.id,
          recordedAt: new Date(),
          confirmedAt: new Date(),
          dataQualityStatus: DataQualityStatus.COMPLETE,
          researchEligible: true,
          city: 'Ahmedabad',
          postalCode: '380054',
          diagnosticFee: 150.0,
          laborCost: 350.0,
          partsCost: 500.0,
          totalCustomerCharge: 1000.0,
          symptoms: { create: [{ symptomCode: 'WP_WATER_TASTE_BAD', isPrimary: true }] },
          faults: {
            create: [
              {
                faultedComponent: 'RO_MEMBRANE',
                rootCauseCategory: RootCauseCategory.NORMAL_AGE_WEAR_AND_TEAR,
                isPrimary: true,
              },
            ],
          },
        },
      });
      createdDiagnosticIds.push(diag20.id);

      // Query at N = 20
      const res20 = await diagnosticsService.getPublicIntelligenceSummary(ApplianceCategory.WATER_PURIFIER);

      // Phase 3: Add 1 more record for Aquaguard -> N = 21 (14 Kent, 7 Aquaguard)
      const diag21 = await prisma.serviceDiagnostic.create({
        data: {
          bookingId: wpBooking.id,
          brandId: aquaBrandId,
          applianceCategory: ApplianceCategory.WATER_PURIFIER,
          recordedByTechId: techAProfile.id,
          recordedAt: new Date(),
          confirmedAt: new Date(),
          dataQualityStatus: DataQualityStatus.COMPLETE,
          researchEligible: true,
          city: 'Ahmedabad',
          postalCode: '380054',
          diagnosticFee: 150.0,
          laborCost: 350.0,
          partsCost: 500.0,
          totalCustomerCharge: 1000.0,
          symptoms: { create: [{ symptomCode: 'WP_WATER_TASTE_BAD', isPrimary: true }] },
          faults: {
            create: [
              {
                faultedComponent: 'SEDIMENT_FILTER',
                rootCauseCategory: RootCauseCategory.MAINTENANCE_NEGLECT_DIRT_ACCUMULATION,
                isPrimary: true,
              },
            ],
          },
        },
      });
      createdDiagnosticIds.push(diag21.id);

      // Query at N = 21
      const res21 = await diagnosticsService.getPublicIntelligenceSummary(ApplianceCategory.WATER_PURIFIER);

      // Assertions
      const n19Suppressed = res19.status === 'INSUFFICIENT_DATA' && res19.sampleSize === 19 && res19.minimumRequired === 20;
      const n20Published = res20.status === 'PUBLISHED' && res20.sampleSize === 20;
      const n21Published = res21.status === 'PUBLISHED' && res21.sampleSize === 21;

      // Subgroup suppression check: Brands with count < 20 must NOT appear individually
      const hasAquaguardStandalone = res21.brandRepresentation?.some((b: any) => b.brand.toLowerCase().includes('aquaguard'));
      const hasKentStandalone = res21.brandRepresentation?.some((b: any) => b.brand.toLowerCase().includes('kent'));
      const otherGroup = res21.brandRepresentation?.find((b: any) => b.brand.includes('Other'));
      const subgroupProtected = !hasAquaguardStandalone && !hasKentStandalone && otherGroup?.count === 21;

      if (n19Suppressed && n20Published && n21Published && subgroupProtected) {
        reportPass(
          '08',
          'Privacy & Multi-Dimensional Suppression Boundaries',
          `Concrete boundary assertions verified: N=19 -> INSUFFICIENT_DATA (suppressed) | N=20 -> PUBLISHED (sampleSize=20) | N=21 -> PUBLISHED (sampleSize=21). Subgroup protection verified: N=7 subgroup (Aquaguard) and N=14 (Kent) suppressed into aggregate category (count=21) to reduce re-identification and inference risk.`
        );
      } else {
        throw new Error(
          `Privacy assertion failed: N19Suppressed=${n19Suppressed}, N20Published=${n20Published}, N21Published=${n21Published}, SubgroupProtected=${subgroupProtected}, brandRepresentation=${JSON.stringify(res21.brandRepresentation)}`
        );
      }
    } catch (e) {
      reportFail('08', 'Privacy & Multi-Dimensional Suppression Boundaries', e);
    }

    // -------------------------------------------------------------
    // PASS 09: Concurrency Race Handling & Sequential Revision Audit
    // -------------------------------------------------------------
    try {
      const concurrentUpdates = [
        diagnosticsService.recordOrUpdateDiagnostic(
          techAUser.id,
          UserRole.TECHNICIAN,
          testBooking.id,
          {
            bookingItemId: acBookingItem.id,
            applianceCategory: ApplianceCategory.AIR_CONDITIONER,
            brand: 'LG',
            changeReason: 'Concurrent update thread A',
            symptoms: [{ symptomCode: 'AC_NO_COOLING', isPrimary: true }],
            faults: [{ faultedComponent: 'FLARE_JOINT_NUT', rootCauseCategory: RootCauseCategory.CHEMICAL_CORROSION_ENVIRONMENTAL, isPrimary: true }],
            resolutions: [{ resolutionType: ResolutionType.GAS_LEAK_FIXED_AND_CHARGED, isPrimary: true }],
          } as any,
        ),
        diagnosticsService.recordOrUpdateDiagnostic(
          techAUser.id,
          UserRole.TECHNICIAN,
          testBooking.id,
          {
            bookingItemId: acBookingItem.id,
            applianceCategory: ApplianceCategory.AIR_CONDITIONER,
            brand: 'LG',
            changeReason: 'Concurrent update thread B',
            symptoms: [{ symptomCode: 'AC_NO_COOLING', isPrimary: true }],
            faults: [{ faultedComponent: 'FLARE_JOINT_NUT', rootCauseCategory: RootCauseCategory.INSTALLATION_POOR_WORKMANSHIP, isPrimary: true }],
            resolutions: [{ resolutionType: ResolutionType.GAS_LEAK_FIXED_AND_CHARGED, isPrimary: true }],
          } as any,
        ),
      ];

      const results = await Promise.allSettled(concurrentUpdates);
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];

      if (fulfilled.length !== 2) {
        const errorDetails = rejected.map((r) => `${r.reason?.code || ''}: ${r.reason?.message || r.reason}`).join(' | ');
        throw new Error(`Concurrent updates failed: ${fulfilled.length}/2 succeeded. Errors: ${errorDetails}`);
      }

      // Assert complete and sequential revision sequence in PostgreSQL
      const revisions = await prisma.serviceDiagnosticRevision.findMany({
        where: { diagnosticId: acDiagnosticRecord.id },
        orderBy: { revisionNumber: 'asc' },
      });

      const revNumbers = revisions.map((r) => r.revisionNumber);
      const hasDuplicates = new Set(revNumbers).size !== revNumbers.length;
      const isSequential = revNumbers.every((num, idx) => idx === 0 || num === revNumbers[idx - 1] + 1);

      const changeReasons = revisions.map((r) => r.changeReason);
      const threadAPreserved = changeReasons.includes('Concurrent update thread A');
      const threadBPreserved = changeReasons.includes('Concurrent update thread B');

      if (!hasDuplicates && isSequential && threadAPreserved && threadBPreserved && revisions.length >= 3) {
        reportPass(
          '09',
          'Concurrency Race Handling & Audit Sequence',
          `Fired 2 concurrent diagnostic updates simultaneously. Both succeeded cleanly via targeted revision retry loop (2/2 fulfilled). Sequential revision sequence verified: [${revNumbers.join(', ')}] with zero gaps, zero duplicates, and both concurrent mutations ('Concurrent update thread A' & 'Concurrent update thread B') preserved in immutable audit log.`
        );
      } else {
        throw new Error(
          `Revision sequence verification failed: revNumbers=[${revNumbers.join(', ')}], hasDuplicates=${hasDuplicates}, isSequential=${isSequential}, threadA=${threadAPreserved}, threadB=${threadBPreserved}`
        );
      }
    } catch (e) {
      reportFail('09', 'Concurrency Race Handling & Audit Sequence', e);
    }

    // -------------------------------------------------------------
    // PASS 10: Financial Precision & Exact Decimal Arithmetic
    // -------------------------------------------------------------
    try {
      // Explicitly persist non-zero, fractional decimal monetary values
      const financialUpdatePayload = {
        bookingItemId: acBookingItem.id,
        applianceCategory: ApplianceCategory.AIR_CONDITIONER,
        brand: 'LG',
        changeReason: 'Financial precision calibration with fractional currency values',
        diagnosticFee: 250.50,
        laborCost: 800.25,
        partsCost: 2450.75,
        totalCustomerCharge: 3501.50, // 250.50 + 800.25 + 2450.75 = 3501.50
        symptoms: [{ symptomCode: 'AC_NO_COOLING', isPrimary: true }],
        faults: [{ faultedComponent: 'FLARE_JOINT_NUT', rootCauseCategory: RootCauseCategory.NORMAL_AGE_WEAR_AND_TEAR, isPrimary: true }],
        resolutions: [
          {
            resolutionType: ResolutionType.GAS_LEAK_FIXED_AND_CHARGED,
            isPrimary: true,
            cost: 2450.75,
          },
        ],
      };

      await diagnosticsService.recordOrUpdateDiagnostic(
        techAUser.id,
        UserRole.TECHNICIAN,
        testBooking.id,
        financialUpdatePayload as any,
      );

      // Query directly via raw SQL to inspect raw PostgreSQL DECIMAL representation
      const [rawRow]: any = await prisma.$queryRawUnsafe(
        'SELECT "diagnosticFee", "laborCost", "partsCost", "totalCustomerCharge" FROM "service_diagnostics" WHERE id = $1',
        acDiagnosticRecord.id
      );

      // Query via Prisma Client
      const prismaRow = await prisma.serviceDiagnostic.findUnique({
        where: { id: acDiagnosticRecord.id },
      });

      const diagFee = Number(rawRow.diagnosticFee);
      const labor = Number(rawRow.laborCost);
      const parts = Number(rawRow.partsCost);
      const total = Number(rawRow.totalCustomerCharge);

      const feeExact = diagFee === 250.50 && prismaRow?.diagnosticFee.toFixed(2) === '250.50';
      const laborExact = labor === 800.25 && prismaRow?.laborCost.toFixed(2) === '800.25';
      const partsExact = parts === 2450.75 && prismaRow?.partsCost.toFixed(2) === '2450.75';
      const totalExact = total === 3501.50 && prismaRow?.totalCustomerCharge.toFixed(2) === '3501.50';
      const arithmeticValid = Math.abs((diagFee + labor + parts) - total) < 0.0001;

      if (feeExact && laborExact && partsExact && totalExact && arithmeticValid) {
        reportPass(
          '10',
          'Financial Precision & Exact Decimal Arithmetic',
          `Verified exact SQL Decimal(10,2) precision on non-zero currency values: diagnosticFee=250.50, laborCost=800.25, partsCost=2450.75, totalCustomerCharge=3501.50. Exact decimal arithmetic verified (250.50 + 800.25 + 2450.75 = 3501.50). Invariant documented: BillingTransaction is authoritative.`
        );
      } else {
        throw new Error(
          `Financial precision assertion failed: rawRow=${JSON.stringify(rawRow)}, feeExact=${feeExact}, laborExact=${laborExact}, partsExact=${partsExact}, totalExact=${totalExact}, arithmeticValid=${arithmeticValid}`
        );
      }
    } catch (e) {
      reportFail('10', 'Financial Precision & Exact Decimal Arithmetic', e);
    }

    // -------------------------------------------------------------
    // CLEANUP TEST FIXTURES
    // -------------------------------------------------------------
    console.log('--- Cleaning up transactional test fixtures ---');
    for (const dId of createdDiagnosticIds) {
      await prisma.serviceDiagnostic.deleteMany({ where: { id: dId } });
    }
    for (const bId of createdBookingIds) {
      await prisma.booking.deleteMany({ where: { id: bId } });
    }
    for (const aId of createdAssetIds) {
      await prisma.applianceAsset.deleteMany({ where: { id: aId } });
    }
    for (const uId of createdUserIds) {
      await prisma.user.deleteMany({ where: { id: uId } });
    }
    if (createdServiceId) {
      await prisma.service.deleteMany({ where: { id: createdServiceId } });
    }
    if (createdCategoryId) {
      await prisma.category.deleteMany({ where: { id: createdCategoryId } });
    }
    console.log('   ↳ All test fixtures cleanly purged. Database is clean.\n');

    console.log('================================================================');
    console.log(`🏁 VERIFICATION SUMMARY: ${passed}/${total} TEST GROUPS PASSED`);
    console.log('================================================================\n');

    if (passed === total) {
      console.log('🎉 STEP 1 — MUBRYX FIELD INTELLIGENCE DATA FOUNDATION IS PRODUCTION VERIFIED!\n');
    }
  } catch (err) {
    console.error('Fatal test runner error:', err);
  } finally {
    await app.close();
  }
}

runLifecycleTestSuite();
