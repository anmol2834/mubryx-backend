import * as dotenv from 'dotenv';
dotenv.config();

import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../src/prisma/prisma.service';
import { D2cAuthService } from '../src/modules/d2c/services/d2c-auth.service';
import { D2cOnboardingService } from '../src/modules/d2c/services/d2c-onboarding.service';
import { D2cAdminJobsService } from '../src/modules/d2c/admin/services/d2c-admin-jobs.service';
import { D2cJobsService } from '../src/modules/d2c/jobs/services/d2c-jobs.service';
import { D2cAdminCrmSyncService } from '../src/modules/d2c/admin/services/d2c-admin-crm-sync.service';
import { RealtimeService } from '../src/realtime/services/realtime.service';
import { OtpService } from '../src/modules/auth/services/otp.service';
import { TokenService } from '../src/modules/auth/services/token.service';
import { STORAGE_PROVIDER } from '../src/infrastructure/storage/storage.provider';
import {
  D2cCity,
  D2cOnboardingStatus,
  D2cJobStatus,
  D2cCrmSyncStatus,
  D2cEvidenceType,
  UserRole,
} from '../src/generated/prisma/client';

async function runStep6E2ETest() {
  console.log('\n================================================================');
  console.log('🚀 MUBRYX D2C STEP 6: E2E OEM TENURE INTEGRATION TEST SUITE');
  console.log('================================================================\n');

  let passed = 0;
  let total = 0;
  let hasException = false;

  function assert(condition: boolean, testId: string, name: string, detail: string) {
    total++;
    if (condition) {
      passed++;
      console.log(`✅ [PASS ${testId}] ${name}`);
      console.log(`   ↳ ${detail}\n`);
    } else {
      console.error(`❌ [FAIL ${testId}] ${name}`);
      console.error(`   ↳ Assertion failed: ${detail}\n`);
      process.exitCode = 1;
    }
  }

  const mockStorageProvider = {
    upload: async (params: any) => `https://storage.mubryx.com/d2c-bucket/${params.key || 'file.jpg'}`,
    delete: async () => {},
    getSignedUrl: async () => 'https://storage.mubryx.com/signed-url',
  };

  const mockRealtimeService = {
    notifyUser: (userId: string, event: string, payload: any) => {
      console.log(`   [Realtime Push] Dispatched ${event} to user ${userId}`);
    },
    emitToAdmin: (event: string, payload: any) => {
      console.log(`   [Realtime Push] Dispatched ${event} to Admin Channel`);
    },
    emitToRoom: (room: string, event: string, payload: any) => {
      console.log(`   [Realtime Push] Dispatched ${event} to room ${room}`);
    },
  };

  const mockOtpService = {
    requestOtp: async (phone: string, role: string, purpose: string) => ({
      requestId: 'mock-req-id-1234',
      expiresIn: 300,
      debugOtp: '123456',
    }),
    verifyOtp: async (phone: string, code: string, role: string, purpose: string) => true,
  };

  const mockTokenService = {
    generateTokens: async (user: any, userAgent?: string) => ({
      accessToken: 'test-d2c-access-token-jwt',
      refreshToken: 'test-d2c-refresh-token-jwt',
    }),
  };

  const prisma = new PrismaService();
  await prisma.$connect();

  const moduleRef: TestingModule = await Test.createTestingModule({
    providers: [
      { provide: PrismaService, useValue: prisma },
      { provide: STORAGE_PROVIDER, useValue: mockStorageProvider },
      { provide: RealtimeService, useValue: mockRealtimeService },
      { provide: OtpService, useValue: mockOtpService },
      { provide: TokenService, useValue: mockTokenService },
      D2cAuthService,
      D2cOnboardingService,
      D2cAdminJobsService,
      D2cJobsService,
      D2cAdminCrmSyncService,
    ],
  }).compile();

  const authService = moduleRef.get<D2cAuthService>(D2cAuthService);
  const onboardingService = moduleRef.get<D2cOnboardingService>(D2cOnboardingService);
  const adminJobsService = moduleRef.get<D2cAdminJobsService>(D2cAdminJobsService);
  const jobsService = moduleRef.get<D2cJobsService>(D2cJobsService);
  const crmSyncService = moduleRef.get<D2cAdminCrmSyncService>(D2cAdminCrmSyncService);

  const testPhone = '+919999888877';
  let testUserId = '';
  let testProfileId = '';
  let testJobId = '';

  try {
    // 0. Pre-clean in case of previous interrupted runs
    const existingUser = await prisma.user.findFirst({ where: { phone: testPhone } });
    if (existingUser) {
      const existingProfile = await prisma.d2cTechnicianProfile.findUnique({ where: { userId: existingUser.id } });
      if (existingProfile) {
        await prisma.d2cJobEvidence.deleteMany({
          where: { job: { assignedTechnicianId: existingProfile.id } },
        });
        await prisma.d2cOemJob.deleteMany({ where: { assignedTechnicianId: existingProfile.id } });
        await prisma.d2cTechnicianProfile.delete({ where: { id: existingProfile.id } });
      }
      await prisma.user.delete({ where: { id: existingUser.id } });
    }

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 1: Request & Verify OTP (Isolated Technician Creation)
    // ──────────────────────────────────────────────────────────────────────────
    const otpReq = await authService.requestOtp({ phone: testPhone });
    assert(
      otpReq.success === true,
      'E2E-1',
      'D2C Technician Request OTP Flow',
      `Requested OTP for ${testPhone}. Message: "${otpReq.message}"`,
    );

    const otpVerify = await authService.verifyOtp({ phone: testPhone, code: '123456' });
    testUserId = otpVerify.user.id;
    testProfileId = otpVerify.d2cProfileId!;

    assert(
      Boolean(otpVerify.accessToken) && otpVerify.user.role === UserRole.TECHNICIAN && otpVerify.onboardingStatus === D2cOnboardingStatus.DRAFT,
      'E2E-2',
      'D2C Technician Verify OTP & Isolation Guard',
      `Technician provisioned with Profile ID ${testProfileId}, Role: ${otpVerify.user.role}, Status: ${otpVerify.onboardingStatus}`,
    );

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 2: City Whitelist Enforcement (Ahmedabad, Gandhinagar, Mumbai, Chennai)
    // ──────────────────────────────────────────────────────────────────────────
    let cityRejected = false;
    try {
      await onboardingService.updatePersonalInfo(testUserId, {
        fullName: 'Ramesh Patel',
        city: 'PUNE' as any,
        servicePincode: '411001',
      });
    } catch (err: any) {
      cityRejected = err.message.includes('strictly restricted') || err.status === 400;
    }

    assert(
      cityRejected,
      'E2E-3',
      'City Restriction Enforcement (PUNE should be rejected)',
      'Attempt to register outside operating cities was rejected with 400 Bad Request.',
    );

    const validRes = await onboardingService.updatePersonalInfo(testUserId, {
      fullName: 'Ramesh Patel',
      city: D2cCity.AHMEDABAD,
      servicePincode: '380015',
      alternatePhone: '9876543210',
      experienceYears: '4 Years',
    });

    const validProfile = validRes.data;
    assert(
      validProfile.operatingCity === D2cCity.AHMEDABAD && validProfile.fullName === 'Ramesh Patel',
      'E2E-4',
      'Valid City Registration (AHMEDABAD)',
      `Updated profile in ${validProfile.operatingCity} with Pincode ${validProfile.servicePincode}`,
    );

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 3: Skills & Submit Application
    // ──────────────────────────────────────────────────────────────────────────
    await onboardingService.updateSkills(testUserId, {
      selectedSkills: ['Air Conditioner', 'Refrigerator'],
      hasOwnVehicle: true,
      hasOwnToolkit: true,
    });

    const submitRes = await onboardingService.submitApplication(testUserId);
    assert(
      submitRes.onboardingStatus === D2cOnboardingStatus.UNDER_REVIEW,
      'E2E-5',
      'Onboarding Submission to Operations Queue',
      `Profile status transitioned to: ${submitRes.onboardingStatus}`,
    );

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 4: Operations Admin Approval
    // ──────────────────────────────────────────────────────────────────────────
    const approvedRes = await adminJobsService.updateTechnicianStatus(
      testProfileId,
      {
        status: D2cOnboardingStatus.APPROVED,
        adminRemarks: 'Verified physical Aadhaar and Driving License.',
      },
      'admin-ops-01',
    );

    const approvedProfile = approvedRes.data;
    assert(
      approvedProfile.onboardingStatus === D2cOnboardingStatus.APPROVED,
      'E2E-6',
      'Operations Admin Technician Approval',
      `Profile approved with status: ${approvedProfile.onboardingStatus}`,
    );

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 5: Admin Ingest Multi-Brand OEM Lead
    // ──────────────────────────────────────────────────────────────────────────
    const createRes = await adminJobsService.createJob(
      {
        brandName: 'LG',
        inquiryCode: 'LG-CRM-IND-882190',
        customerName: 'Kunal Joshi',
        customerPhone: '9988776655',
        alternatePhone: '9876501234',
        serviceAddress: 'B-402, Shivalik High Street, Vastrapur',
        city: D2cCity.AHMEDABAD,
        pinCode: '380015',
        applianceCategory: 'Air Conditioner',
        reportedFault: 'Cooling gas leakage, compressor tripping after 10 mins',
        appointmentDate: new Date().toISOString(),
        timeSlot: '11:00 AM – 01:00 PM',
        assignedTechnicianId: undefined,
        adminRemarks: 'Customer reported inverter unit under warranty. Check OEM serial.',
      },
      'admin-ops-01',
    );

    const createdJob = createRes.data;
    testJobId = createdJob.id;
    assert(
      Boolean(createdJob.jobTicketNumber.startsWith('MBX-LG-')) && createdJob.status === D2cJobStatus.PENDING_ASSIGNMENT,
      'E2E-7',
      'OEM Multi-Brand Ingestion & Receipt Generation',
      `Ticket generated: ${createdJob.jobTicketNumber}, Status: ${createdJob.status}, Brand: ${createdJob.brandName}`,
    );

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 6: Admin Manual Assignment & Real-time Push
    // ──────────────────────────────────────────────────────────────────────────
    const assignRes = await adminJobsService.assignJob(
      testJobId,
      { technicianId: testProfileId },
      'admin-ops-01',
    );

    const assignedJob = assignRes.data;
    assert(
      assignedJob.status === D2cJobStatus.ASSIGNED && assignedJob.assignedTechnicianId === testProfileId,
      'E2E-8',
      'Manual Lead Assignment to Field Engineer',
      `Assigned to technician ${testProfileId}. Status: ${assignedJob.status}`,
    );

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 7: Technician Mobile Execution Lifecycle
    // ──────────────────────────────────────────────────────────────────────────
    // 7a. Get technician jobs
    const jobsRes = await jobsService.getJobsForTechnician(testUserId, { tab: 'active' });
    const hasJob = jobsRes.data.some((j: any) => j.id === testJobId);
    assert(
      hasJob,
      'E2E-9',
      'Mobile Job Feed Fetch',
      `Technician retrieved active jobs list containing ${testJobId}`,
    );

    // 7b. Acknowledge
    const ackRes = await jobsService.acknowledgeJob(testUserId, testJobId);
    assert(
      ackRes.data.status === D2cJobStatus.ACKNOWLEDGED,
      'E2E-10',
      'Field Technician Acknowledge Assignment',
      `Job status transitioned to: ${ackRes.data.status}`,
    );

    // 7c. Start Service
    const startRes = await jobsService.startJob(testUserId, testJobId);
    assert(
      startRes.data.status === D2cJobStatus.IN_PROGRESS,
      'E2E-11',
      'Field Technician Service Start / In-Transit',
      `Job status transitioned to: ${startRes.data.status}`,
    );

    // 7d. Upload Evidences
    const buffer1 = Buffer.from('fake-image-bytes-nameplate');
    await jobsService.uploadEvidence(testUserId, testJobId, D2cEvidenceType.NAMEPLATE_SCAN, {
      buffer: buffer1,
      filename: 'nameplate.jpg',
      mimetype: 'image/jpeg',
    });

    const buffer2 = Buffer.from('fake-image-bytes-post-repair');
    await jobsService.uploadEvidence(testUserId, testJobId, D2cEvidenceType.POST_REPAIR_PHOTO, {
      buffer: buffer2,
      filename: 'post_repair.jpg',
      mimetype: 'image/jpeg',
    });

    const fullJobRes = await jobsService.getJobById(testUserId, testJobId);
    assert(
      fullJobRes.data.attachments.length === 2,
      'E2E-12',
      'Audit Evidences Attached (Wasabi S3 Integration)',
      `Recorded ${fullJobRes.data.attachments.length} audit evidences with SHA-256 checksums`,
    );

    // 7e. Complete Service
    const completeRes = await jobsService.completeJob(testUserId, testJobId, {
      outcome: 'Repaired & Verified',
      completionRemark: 'Replaced faulty capacitor and recharged R32 refrigerant. Running at 52 PSI.',
      verifiedModel: 'MS-GK18VA-V1',
      verifiedSerial: 'LG-IN-9876543210',
    });

    const completedJob = completeRes.data;
    assert(
      completedJob.status === D2cJobStatus.COMPLETED &&
        completedJob.crmSyncStatus === D2cCrmSyncStatus.PENDING_SYNC &&
        completedJob.verifiedSerial === 'LG-IN-9876543210',
      'E2E-13',
      'Field Completion & Verification Lock',
      `Status: ${completedJob.status}, CRM Sync: ${completedJob.crmSyncStatus}, Serial: ${completedJob.verifiedSerial}`,
    );

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 8: Operations Admin Audit Queue & CRM Sync
    // ──────────────────────────────────────────────────────────────────────────
    const queueRes = await crmSyncService.getCrmSyncQueue({ brand: 'LG' });
    const inQueue = queueRes.data.some((j: any) => j.id === testJobId);
    assert(
      inQueue,
      'E2E-14',
      'Admin CRM Sync Queue Ingestion',
      `Completed job queued in OEM portal queue. Queue length: ${queueRes.meta.total}`,
    );

    const auditRes = await crmSyncService.getJobAuditDetails(testJobId);
    assert(
      auditRes.data.crmSyncStatus.status === D2cCrmSyncStatus.PENDING_SYNC &&
        auditRes.data.evidenceSummary.totalFiles === 2 &&
        auditRes.data.fieldExecution.verifiedModel === 'MS-GK18VA-V1',
      'E2E-15',
      'Admin Post-Service Audit Package Verification',
      `Audit package prepared with ${auditRes.data.evidenceSummary.totalFiles} proofs and verified model ${auditRes.data.fieldExecution.verifiedModel}`,
    );

    const syncRes = await crmSyncService.updateCrmSyncStatus(
      testJobId,
      {
        status: D2cCrmSyncStatus.SYNCED_TO_CRM,
        crmTicketCloseReference: 'LG-GSFS-CLOSED-99441',
        syncNotes: 'Successfully submitted job closure in LG GSFS portal under SR-99441.',
      },
      'admin-ops-01',
    );

    const crmSyncedJob = syncRes.data;
    assert(
      crmSyncedJob.crmSyncStatus === D2cCrmSyncStatus.SYNCED_TO_CRM &&
        Boolean(crmSyncedJob.crmSyncedAt) &&
        crmSyncedJob.crmSyncedByAdminId === 'admin-ops-01',
      'E2E-16',
      'OEM Portal Reconciliation & Final Sync Ledger',
      `Status: ${crmSyncedJob.crmSyncStatus}, Synced By: ${crmSyncedJob.crmSyncedByAdminId}, Timestamp: ${crmSyncedJob.crmSyncedAt?.toISOString()}`,
    );
  } catch (error: any) {
    hasException = true;
    console.error('💥 Test Execution Error:', error);
    process.exitCode = 1;
  } finally {
    // ──────────────────────────────────────────────────────────────────────────
    // CLEANUP: Clean test records to maintain pristine database state
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n🧹 Cleaning test records from Neon PostgreSQL...');
    if (testJobId) {
      await prisma.d2cJobEvidence.deleteMany({ where: { jobId: testJobId } });
      await prisma.d2cOemJob.deleteMany({ where: { id: testJobId } });
    }
    if (testProfileId) {
      await prisma.d2cTechnicianProfile.deleteMany({ where: { id: testProfileId } });
    }
    if (testUserId) {
      await prisma.user.deleteMany({ where: { id: testUserId } });
    }
    await prisma.$disconnect();
    console.log('✨ Cleanup complete.');
  }

  console.log('\n================================================================');
  console.log(`🏁 TEST SUMMARY: ${passed}/${total} TESTS PASSED`);
  console.log('================================================================\n');

  if (passed === total && total > 0 && !hasException) {
    console.log('🎉 100% SUCCESS: Step 6 End-to-End OEM Tenure System Verified!\n');
  } else {
    console.error(`⚠️ FAILING: ${total - passed} tests failed or unhandled exception occurred.\n`);
    process.exit(1);
  }
}

runStep6E2ETest().catch((err) => {
  console.error('Fatal Test Runner Error:', err);
  process.exit(1);
});
