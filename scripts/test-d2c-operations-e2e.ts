import * as dotenv from 'dotenv';
dotenv.config();

import { PrismaService } from '../src/prisma/prisma.service';
import {
  D2cAdminJobsService,
  normalizeInquiryCode,
  sanitizeFilename,
} from '../src/modules/d2c/admin/services/d2c-admin-jobs.service';
import {
  D2cApprovalRequestType,
  D2cApprovalStatus,
  D2cAssignmentStatus,
  D2cCancellationStatus,
  D2cJobStatus,
  D2cOnboardingStatus,
} from '../src/generated/prisma/client';

async function runE2ETests() {
  console.log('🧪 Starting Master D2C Operations & Audit Invariant Tests...\n');

  const prisma = new PrismaService();
  await prisma.onModuleInit();

  const mockRealtime = {
    emitToRoom: () => {},
  } as any;

  const adminService = new D2cAdminJobsService(prisma, mockRealtime);

  let passedCount = 0;
  let failedCount = 0;

  function assert(condition: boolean, testName: string) {
    if (condition) {
      console.log(`  ✅ PASS: ${testName}`);
      passedCount++;
    } else {
      console.error(`  ❌ FAIL: ${testName}`);
      failedCount++;
    }
  }

  try {
    // ─── Setup: Ensure Approved D2C Technician Exists ────────────────────────
    console.log('📌 Phase 0: Test Fixture Setup');
    const testAdminId = 'ADMIN_TEST_USER_001';

    // Find or create test technician 1
    let techUser1 = await prisma.user.findFirst({
      where: { phone: '9999900001' },
      include: { d2cProfile: true },
    });
    if (!techUser1) {
      techUser1 = await prisma.user.create({
        data: {
          phone: '9999900001',
          name: 'Prakash Patel',
          roles: ['D2C_TECHNICIAN'],
          d2cProfile: {
            create: {
              fullName: 'Prakash Patel',
              servicePincode: '380015',
              operatingCity: 'AHMEDABAD',
              onboardingStatus: D2cOnboardingStatus.APPROVED,
              isOnline: true,
              selectedSkills: ['Air Conditioner', 'Refrigerator'],
            },
          },
        },
        include: { d2cProfile: true },
      });
    } else if (techUser1.d2cProfile?.onboardingStatus !== D2cOnboardingStatus.APPROVED) {
      await prisma.d2cTechnicianProfile.update({
        where: { id: techUser1.d2cProfile!.id },
        data: { onboardingStatus: D2cOnboardingStatus.APPROVED },
      });
    }

    // Find or create test technician 2
    let techUser2 = await prisma.user.findFirst({
      where: { phone: '9999900002' },
      include: { d2cProfile: true },
    });
    if (!techUser2) {
      techUser2 = await prisma.user.create({
        data: {
          phone: '9999900002',
          name: 'Sunil Sharma',
          roles: ['D2C_TECHNICIAN'],
          d2cProfile: {
            create: {
              fullName: 'Sunil Sharma',
              servicePincode: '380015',
              operatingCity: 'AHMEDABAD',
              onboardingStatus: D2cOnboardingStatus.APPROVED,
              isOnline: true,
              selectedSkills: ['Air Conditioner'],
            },
          },
        },
        include: { d2cProfile: true },
      });
    } else if (techUser2.d2cProfile?.onboardingStatus !== D2cOnboardingStatus.APPROVED) {
      await prisma.d2cTechnicianProfile.update({
        where: { id: techUser2.d2cProfile!.id },
        data: { onboardingStatus: D2cOnboardingStatus.APPROVED },
      });
    }

    const tech1Id = techUser1.d2cProfile!.id;
    const tech2Id = techUser2.d2cProfile!.id;
    console.log(`  Tech 1 ID: ${tech1Id}, Tech 2 ID: ${tech2Id}\n`);

    // Clean up any old test jobs for deterministic run
    const testInquiryBase = `TEST-INQ-${Date.now()}`;
    const testInquiry1 = `${testInquiryBase}-A`;
    const testInquiryDuplicate = `  ${testInquiryBase.toLowerCase()}-a  `; // Whitespace & lower case test

    // ─── Test Suite 1: Duplicate Prevention & Normalization ───────────────────
    console.log('📌 Test Suite 1: Duplicate Inquiry Prevention Invariants');

    // 1.1 Normalization function check
    const normalized = normalizeInquiryCode(testInquiryDuplicate);
    assert(normalized === testInquiry1, 'Normalization strips whitespace and uppercases canonical code');

    // 1.2 Register original job
    const createdJobRes = await adminService.createJob(
      {
        inquiryCode: testInquiry1,
        brandName: 'LG',
        customerName: 'Rahul Verma',
        customerPhone: '9876543210',
        serviceAddress: '101 Shivalik Tower, Satellite',
        city: 'Ahmedabad',
        pinCode: '380015',
        applianceCategory: 'Air Conditioner',
        modelNumber: 'MS-Q18ENZA',
        appointmentDate: new Date().toISOString(),
        timeSlot: '10:00 AM - 01:00 PM',
        initialRemark: 'Urgent cooling issue copied from LG CRM',
      },
      testAdminId,
    );

    assert(createdJobRes.success === true, 'First registration of unique inquiry code succeeds');
    const createdJobId = createdJobRes.data.id;

    // 1.3 Attempt duplicate registration with case/whitespace variations
    let duplicateRejected = false;
    try {
      await adminService.createJob(
        {
          inquiryCode: testInquiryDuplicate,
          brandName: 'LG',
          customerName: 'Imposter Attempt',
          customerPhone: '9999999999',
          serviceAddress: 'Fake address',
          city: 'Ahmedabad',
          pinCode: '380015',
          applianceCategory: 'Air Conditioner',
          appointmentDate: new Date().toISOString(),
          timeSlot: '10:00 AM - 01:00 PM',
        },
        testAdminId,
      );
    } catch (err: any) {
      if (err.status === 409 || err.message?.includes('already registered')) {
        duplicateRejected = true;
      }
    }
    assert(duplicateRejected, 'Second registration with duplicate canonical inquiry code returns 409 Conflict');

    // 1.4 Verify existing job was not overwritten
    const checkJob = await prisma.d2cOemJob.findUnique({ where: { id: createdJobId } });
    assert(checkJob?.customerName === 'Rahul Verma', 'Existing job record was preserved without overwrite');

    // 1.5 Duplicate pre-check query
    const preCheck = await adminService.checkInquiryCode(testInquiryDuplicate);
    assert(preCheck.exists === true && preCheck.job?.id === createdJobId, 'Inline pre-check correctly identifies registered inquiry');

    // ─── Test Suite 2: Technician Assignment & Exclusive Ownership ────────────
    console.log('\n📌 Test Suite 2: Exclusive Technician Assignment & Atomic Reassignment');

    // 2.1 Assign tech 1
    const assignRes = await adminService.assignJob(
      createdJobId,
      { technicianId: tech1Id, assignmentReason: 'Initial field assignment' },
      testAdminId,
    );
    assert(assignRes.success === true, 'Assignment to approved technician succeeds');

    const jobAfterAssign = await prisma.d2cOemJob.findUnique({
      where: { id: createdJobId },
      include: { assignments: true },
    });
    assert(jobAfterAssign?.assignedTechnicianId === tech1Id, 'Current job pointer set to Technician 1');
    assert(jobAfterAssign?.status === D2cJobStatus.ASSIGNED, 'Job status transitioned to ASSIGNED');

    const activeAssignments1 = jobAfterAssign?.assignments.filter((a) => a.status === D2cAssignmentStatus.ACTIVE);
    assert(activeAssignments1?.length === 1, 'Invariant: Exactly ONE active assignment exists');

    // 2.2 Reassign atomically to tech 2
    const reassignReason = 'Tech 1 vehicle breakdown on SG Highway';
    const reassignRes = await adminService.reassignJob(
      createdJobId,
      { technicianId: tech2Id, reassignmentReason: reassignReason },
      testAdminId,
    );
    assert(reassignRes.success === true, 'Atomic reassignment to replacement technician succeeds');

    const jobAfterReassign = await prisma.d2cOemJob.findUnique({
      where: { id: createdJobId },
      include: { assignments: true },
    });
    assert(jobAfterReassign?.assignedTechnicianId === tech2Id, 'Job ownership transferred to Tech 2');

    const oldAssignment = jobAfterReassign?.assignments.find((a) => a.technicianId === tech1Id);
    assert(oldAssignment?.status === D2cAssignmentStatus.ENDED, 'Previous technician assignment is ended');
    assert(oldAssignment?.endedReason === reassignReason, 'Reassignment reason recorded on historical assignment');

    const activeAssignments2 = jobAfterReassign?.assignments.filter((a) => a.status === D2cAssignmentStatus.ACTIVE);
    assert(activeAssignments2?.length === 1, 'Invariant: Still exactly ONE active assignment after reassignment');
    assert(activeAssignments2?.[0].technicianId === tech2Id, 'Active assignment belongs to replacement technician');

    // ─── Test Suite 3: High Priority Management ───────────────────────────────
    console.log('\n📌 Test Suite 3: High Priority & Risk Management');

    const prioRes = await adminService.updatePriority(
      createdJobId,
      { isHighPriority: true, reason: 'VIP Customer escalation' },
      testAdminId,
    );
    assert(prioRes.data.isHighPriority === true, 'High priority flag persisted');
    assert(prioRes.data.priorityReason === 'VIP Customer escalation', 'Priority reason persisted');

    // ─── Test Suite 4: Approval Queue State Machine ───────────────────────────
    console.log('\n📌 Test Suite 4: Technician Approval Queue & Transitions');

    // Technician 2 submits cancellation request
    const approvalReq = await prisma.d2cApprovalRequest.create({
      data: {
        jobId: createdJobId,
        technicianId: tech2Id,
        requestType: D2cApprovalRequestType.CANCELLATION_REQUEST,
        technicianRemark: 'Customer requested cancellation over call due to relocation',
        status: D2cApprovalStatus.PENDING_REVIEW,
      },
    });

    const queueList = await adminService.getApprovalRequests({ status: D2cApprovalStatus.PENDING_REVIEW });
    const inQueue = queueList.data.some((r: any) => r.id === approvalReq.id);
    assert(inQueue, 'Technician request visible in Admin Approval Queue');

    // Approve the cancellation request
    const approveRes = await adminService.approveApprovalRequest(
      approvalReq.id,
      { remarks: 'Cancellation verified by Ops supervisor' },
      testAdminId,
    );
    assert(approveRes.data.status === D2cApprovalStatus.APPROVED, 'Approval request state marked APPROVED');

    // ─── Test Suite 5: Cancellation Lifecycle & External CRM Reconciliation ──
    console.log('\n📌 Test Suite 5: External CRM Reconciliation & Terminal Safety');

    const jobInCancellation = await prisma.d2cOemJob.findUnique({ where: { id: createdJobId } });
    assert(
      jobInCancellation?.cancellationStatus === D2cCancellationStatus.APPROVED_CODE_AWAITED,
      'Internal approval sets cancellationStatus to APPROVED_CODE_AWAITED',
    );
    assert(
      jobInCancellation?.status !== D2cJobStatus.CANCELLED,
      'Invariant: Job is NOT closed/cancelled upon internal approval alone',
    );

    // Record customer cancellation code
    const codeRes = await adminService.markCancellationCodeReceived(
      createdJobId,
      { cancellationCode: 'LG-CAN-98211', remark: 'Verified via customer SMS' },
      testAdminId,
    );
    assert(
      codeRes.data.cancellationStatus === D2cCancellationStatus.CODE_RECEIVED,
      'Customer cancellation code recorded without premature job termination',
    );

    // Confirm CRM Cancellation (Final Authority)
    const crmConfirmRes = await adminService.confirmCrmCancellation(
      createdJobId,
      { confirmationRemark: 'Ticket cancelled on LG Service CRM portal under Ref #LG-98211' },
      testAdminId,
    );
    assert(
      crmConfirmRes.data.cancellationStatus === D2cCancellationStatus.CRM_CONFIRMED,
      'Cancellation status set to CRM_CONFIRMED',
    );
    assert(
      crmConfirmRes.data.status === D2cJobStatus.CANCELLED,
      'Job enters final CANCELLED terminal state only AFTER CRM confirmation',
    );

    // ─── Test Suite 6: Standardized Document Download Naming ──────────────────
    console.log('\n📌 Test Suite 6: Document Download Naming Convention');

    // Create a mock completed document
    const testDoc = await prisma.d2cJobEvidence.create({
      data: {
        jobId: createdJobId,
        type: 'JOB_SHEET_DOCUMENT',
        fileUrl: 'https://cdn.mubryx.com/documents/bill-12345.pdf',
        objectKey: 'documents/bill-12345.pdf',
        mimeType: 'application/pdf',
      },
    });

    const downloadMeta = await adminService.getDocumentDownloadMeta(testDoc.id, testAdminId);
    const expectedFilename = `${sanitizeFilename(checkJob!.customerName)}_JOB_SHEET_DOCUMENT.pdf`;
    assert(
      downloadMeta.filename === expectedFilename,
      `Download filename strictly conforms to <Customer_Name>_<Doc_Name>.<ext> (${downloadMeta.filename})`,
    );

    // ─── Test Suite 7: Immutable Audit Trail Integrity ────────────────────────
    console.log('\n📌 Test Suite 7: Immutable Audit Trail Integrity');

    const auditTrail = await prisma.d2cJobAuditLog.findMany({
      where: { jobId: createdJobId },
      orderBy: { timestamp: 'asc' },
    });

    const recordedActions = auditTrail.map((a) => a.action);
    console.log(`  Recorded Audit Events: ${recordedActions.join(' ➔ ')}`);

    assert(recordedActions.includes('JOB_REGISTERED'), 'JOB_REGISTERED recorded in immutable audit log');
    assert(recordedActions.includes('ASSIGNED'), 'ASSIGNED recorded in immutable audit log');
    assert(recordedActions.includes('REASSIGNED'), 'REASSIGNED recorded in immutable audit log');
    assert(recordedActions.includes('HIGH_PRIORITY_ENABLED'), 'HIGH_PRIORITY_ENABLED recorded in audit log');
    assert(recordedActions.includes('APPROVAL_REQUEST_APPROVED'), 'APPROVAL_REQUEST_APPROVED recorded in audit log');
    assert(recordedActions.includes('CRM_CANCELLATION_CONFIRMED'), 'CRM_CANCELLATION_CONFIRMED recorded in audit log');
    assert(recordedActions.includes('DOCUMENT_DOWNLOADED'), 'DOCUMENT_DOWNLOADED recorded in audit log');

    // Clean up test job
    await prisma.d2cOemJob.delete({ where: { id: createdJobId } });
    console.log('\n🧹 Test fixture cleaned up successfully.');

  } catch (err) {
    console.error('\n❌ Unexpected test execution error:', err);
    failedCount++;
  } finally {
    await prisma.$disconnect();
  }

  console.log('\n══════════════════════════════════════════════════════════════');
  console.log(`📊 TEST RESULTS: ${passedCount} PASSED, ${failedCount} FAILED`);
  console.log('══════════════════════════════════════════════════════════════\n');

  if (failedCount > 0) {
    process.exit(1);
  } else {
    process.exit(0);
  }
}

runE2ETests();
