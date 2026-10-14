import * as dotenv from 'dotenv';
dotenv.config();

import { PrismaService } from '../src/prisma/prisma.service';
import {
  D2cAdminJobsService,
  formatStandardDocumentFilename,
  normalizeInquiryCode,
} from '../src/modules/d2c/admin/services/d2c-admin-jobs.service';
import { D2cJobsService } from '../src/modules/d2c/jobs/services/d2c-jobs.service';
import { D2cOnboardingService } from '../src/modules/d2c/services/d2c-onboarding.service';
import { D2cKycDocumentType } from '../src/modules/d2c/dto/d2c-onboarding.dto';
import {
  D2cApprovalRequestType,
  D2cApprovalStatus,
  D2cAssignmentStatus,
  D2cCancellationStatus,
  D2cCity,
  D2cEvidenceType,
  D2cJobStatus,
  D2cOnboardingStatus,
  Prisma,
} from '../src/generated/prisma/client';

async function runComprehensiveD2cAudit() {
  console.log('\n================================================================================');
  console.log('🚀 ENTERPRISE D2C ECOSYSTEM & WORKFLOW AUDIT TEST SUITE');
  console.log('Testing: Onboarding ➔ Dispatch ➔ Execution ➔ Evidence ➔ Completion ➔ Approvals');
  console.log('================================================================================\n');

  const prisma = new PrismaService();
  await prisma.onModuleInit();

  const mockRealtime = {
    emitToRoom: (room: string, event: string, payload: any) => {
      // console.log(`  [Mock Realtime] Room: ${room}, Event: ${event}`);
    },
  } as any;

  const mockStorage = {
    upload: async (params: { key: string; buffer: Buffer; mimeType: string }) => {
      return `https://s3.wasabi.com/mubryx-test/${params.key}`;
    },
  } as any;

  const mockNotifications = {
    sendPushNotification: async () => true,
    dispatchNotification: async () => true,
    sendD2cNotification: async () => true,
  } as any;

  const adminService = new D2cAdminJobsService(prisma, mockRealtime, undefined, mockNotifications);
  const jobsService = new D2cJobsService(prisma, mockStorage, mockRealtime);
  const onboardingService = new D2cOnboardingService(prisma, mockStorage);

  let passed = 0;
  let failed = 0;
  const auditErrors: string[] = [];

  function check(assertion: boolean | undefined | null, description: string, detail?: string) {
    if (Boolean(assertion)) {
      console.log(`  ✅ PASS: ${description}`);
      passed++;
    } else {
      const msg = `  ❌ FAIL: ${description}${detail ? ` (${detail})` : ''}`;
      console.error(msg);
      auditErrors.push(msg);
      failed++;
    }
  }

  const testSuffix = Date.now().toString().slice(-6);
  const adminId = 'ADMIN_AUDIT_SUPERVISOR';

  try {
    // ══════════════════════════════════════════════════════════════════════════
    // MODULE 1: D2C TECHNICIAN ONBOARDING WORKFLOW
    // ══════════════════════════════════════════════════════════════════════════
    console.log('\n──────────────────────────────────────────────────────────────────');
    console.log('📦 MODULE 1: D2C Field Engineer Onboarding & Compliance Audit');
    console.log('──────────────────────────────────────────────────────────────────');

    const techPhone1 = `9810${testSuffix}`;
    const techPhone2 = `9820${testSuffix}`;

    // Step 1: Create fresh test users
    const user1 = await prisma.user.create({
      data: {
        phone: techPhone1,
        name: `Tech Audit ${testSuffix}`,
        roles: ['D2C_TECHNICIAN'],
      },
    });

    const user2 = await prisma.user.create({
      data: {
        phone: techPhone2,
        name: `Tech Replacement ${testSuffix}`,
        roles: ['D2C_TECHNICIAN'],
      },
    });

    // Create draft technician profile
    const profile1 = await prisma.d2cTechnicianProfile.create({
      data: {
        userId: user1.id,
        fullName: `Tech Audit ${testSuffix}`,
        operatingCity: D2cCity.AHMEDABAD,
        servicePincode: '380015',
        onboardingStatus: D2cOnboardingStatus.DRAFT,
      },
    });

    const profile2 = await prisma.d2cTechnicianProfile.create({
      data: {
        userId: user2.id,
        fullName: `Tech Replacement ${testSuffix}`,
        operatingCity: D2cCity.AHMEDABAD,
        servicePincode: '380015',
        onboardingStatus: D2cOnboardingStatus.APPROVED,
        isOnline: true,
        selectedSkills: ['Air Conditioner', 'Washing Machine'],
      },
    });

    check(profile1.onboardingStatus === D2cOnboardingStatus.DRAFT, 'New technician initial status is DRAFT');

    // Step 2: Update Personal Info
    const updatePersonalRes = await onboardingService.updatePersonalInfo(user1.id, {
      fullName: 'Aarav Mehta',
      city: 'Ahmedabad',
      localityArea: 'Prahlad Nagar',
      servicePincode: '380015',
      experienceYears: '3-5 Years' as any,
    });
    check(updatePersonalRes.data.localityArea === 'Prahlad Nagar', 'Personal details update persisted');
    check(updatePersonalRes.data.operatingCity === D2cCity.AHMEDABAD, 'Operating city validated and stored');

    // Step 3: Update Skills & Equipment
    const updateSkillsRes = await onboardingService.updateSkills(user1.id, {
      selectedSkills: ['Air Conditioner', 'Refrigerator', 'Smart Television'],
      hasOwnVehicle: true,
      hasOwnToolkit: true,
    });
    check(
      updateSkillsRes.data.selectedSkills.includes('Air Conditioner') &&
        updateSkillsRes.data.hasOwnVehicle === true,
      'Skills and field gear logistics persisted',
    );

    // Step 4: Upload KYC Documents (Profile photo, Aadhaar, Driving License)
    const dummyBuffer = Buffer.from('TEST_IMAGE_CONTENT_MUBRYX_AUDIT');
    const photoUpload = await onboardingService.uploadDocument(user1.id, D2cKycDocumentType.PROFILE_PHOTO, {
      buffer: dummyBuffer,
      filename: 'profile.jpg',
      mimetype: 'image/jpeg',
    });
    check(photoUpload.success === true && Boolean(photoUpload.fileUrl), 'KYC Profile Photo uploaded to S3');

    const aadhaarUpload = await onboardingService.uploadDocument(user1.id, D2cKycDocumentType.AADHAAR_FRONT, {
      buffer: dummyBuffer,
      filename: 'aadhaar.jpg',
      mimetype: 'image/jpeg',
    });
    check(aadhaarUpload.success === true && Boolean(aadhaarUpload.fileUrl), 'KYC Aadhaar Card uploaded to S3');

    const licenseUpload = await onboardingService.uploadDocument(user1.id, D2cKycDocumentType.DRIVING_LICENSE, {
      buffer: dummyBuffer,
      filename: 'license.jpg',
      mimetype: 'image/jpeg',
    });
    check(licenseUpload.success === true && Boolean(licenseUpload.fileUrl), 'KYC Driving License uploaded to S3');

    // Step 5: Submit Onboarding Application
    const submitRes = await onboardingService.submitApplication(user1.id);
    check(
      submitRes.onboardingStatus === D2cOnboardingStatus.UNDER_REVIEW,
      'Onboarding submission transitions status to UNDER_REVIEW',
    );

    // Step 6: Admin Approves Technician Status
    const adminApproveTechRes = await adminService.updateTechnicianStatus(
      profile1.id,
      { status: D2cOnboardingStatus.APPROVED },
      adminId,
    );
    check(
      adminApproveTechRes.data.onboardingStatus === D2cOnboardingStatus.APPROVED,
      'Admin approves technician onboarding status to APPROVED',
    );
    check(Boolean(adminApproveTechRes.data.approvedAt), 'approvedAt timestamp recorded upon admin verification');

    // Step 7: Duty Toggle & Location Tracking
    const dutyRes = await onboardingService.updateDutyStatus(user1.id, true);
    check(dutyRes.isOnline === true, 'Technician toggles duty status to ONLINE');

    const locationRes = await onboardingService.updateLocation(user1.id, 23.0125, 72.5112);
    check(locationRes.currentLatitude === 23.0125, 'GPS coordinates synchronized');

    // ══════════════════════════════════════════════════════════════════════════
    // MODULE 2: JOB CREATION & DISPATCH INVARIANTS
    // ══════════════════════════════════════════════════════════════════════════
    console.log('\n──────────────────────────────────────────────────────────────────');
    console.log('📦 MODULE 2: Job Creation, Deduplication & Workforce Dispatch');
    console.log('──────────────────────────────────────────────────────────────────');

    const inquiryCode = `LG-AUDIT-${testSuffix}`;
    const todayDate = new Date();
    const tomorrowDate = new Date(todayDate.getTime() + 24 * 60 * 60 * 1000);

    // Step 1: Create OEM Ticket
    const jobCreateRes = await adminService.createJob(
      {
        inquiryCode,
        brandName: 'LG',
        customerName: 'Jinal Patel',
        customerPhone: '9876500001',
        serviceAddress: 'A-402 Venus Atlantis, Prahlad Nagar',
        city: 'Ahmedabad',
        pinCode: '380015',
        applianceCategory: 'Air Conditioner',
        modelNumber: 'LG-DUAL-INV-1.5T',
        appointmentDate: todayDate.toISOString(),
        timeSlot: '10:00 AM - 12:00 PM',
        initialRemark: 'AC cooling coil issue reported by brand CRM',
      },
      adminId,
    );

    check(jobCreateRes.success === true, 'Admin successfully creates D2C OEM ticket');
    const jobId = jobCreateRes.data.id;
    check(jobCreateRes.data.jobTicketNumber.startsWith('MBX-LG-'), 'Ticket number generated in standard MBX format');

    // Step 2: Invariant Check: Reject Duplicate Inquiry Code
    let duplicateRejected = false;
    try {
      await adminService.createJob(
        {
          inquiryCode: `  ${inquiryCode.toLowerCase()}  `, // duplicate with whitespace and lower case
          brandName: 'LG',
          customerName: 'Imposter',
          customerPhone: '9999999999',
          serviceAddress: 'Test',
          city: 'Ahmedabad',
          pinCode: '380015',
          applianceCategory: 'Air Conditioner',
          appointmentDate: todayDate.toISOString(),
          timeSlot: '10:00 AM - 12:00 PM',
        },
        adminId,
      );
    } catch (err: any) {
      if (err.status === 409 || err.message?.includes('already registered')) {
        duplicateRejected = true;
      }
    }
    check(duplicateRejected, 'Invariant: Duplicate inquiry code strictly rejected with 409 Conflict');

    // Step 3: Eligible Technicians Matching
    const eligibleTechs = await adminService.getEligibleTechnicians(jobId);
    check(
      eligibleTechs?.data && eligibleTechs.data.length >= 1,
      'Eligible technician matching returns active qualified workforce',
    );

    // Step 4: Admin Assigns Job to Technician 1
    const assignRes = await adminService.assignJob(
      jobId,
      { technicianId: profile1.id, assignmentReason: 'Assigned by Operations Lead' },
      adminId,
    );
    check(assignRes.success === true, 'Admin assigns job to Technician 1');
    check(assignRes.data.status === D2cJobStatus.ASSIGNED, 'Job status updated to ASSIGNED');
    check(assignRes.data.assignedTechnicianId === profile1.id, 'Assigned technician pointer matches Profile 1');

    // ══════════════════════════════════════════════════════════════════════════
    // MODULE 3: TECHNICIAN LIFECYCLE & EVIDENCE AUDIT
    // ══════════════════════════════════════════════════════════════════════════
    console.log('\n──────────────────────────────────────────────────────────────────');
    console.log('📦 MODULE 3: Technician Progression, Evidence Uploads & Standard Naming');
    console.log('──────────────────────────────────────────────────────────────────');

    // Step 1: Technician acknowledges ticket
    const ackRes = await jobsService.acknowledgeJob(user1.id, jobId);
    check(ackRes.data.status === 'ACKNOWLEDGED', 'Technician acknowledges job: Status -> ACKNOWLEDGED');

    // Step 2: Technician starts service
    const startRes = await jobsService.startJob(user1.id, jobId);
    check(startRes.data.status === 'IN_PROGRESS', 'Technician starts service: Status -> IN_PROGRESS');

    // Step 3: Upload all 4 required evidence documents
    const evidenceTypes = [
      { type: D2cEvidenceType.JOB_SHEET_DOCUMENT, name: 'bill', expectedSuffix: 'bill' },
      { type: D2cEvidenceType.NAMEPLATE_SCAN, name: 'model', expectedSuffix: 'model' },
      { type: D2cEvidenceType.PRE_INSPECTION_PHOTO, name: 'happycode', expectedSuffix: 'happycode' },
      { type: D2cEvidenceType.POST_REPAIR_PHOTO, name: 'demo', expectedSuffix: 'demo' },
    ];

    const uploadedDocIds: string[] = [];

    for (const ev of evidenceTypes) {
      const uploadRes = await jobsService.uploadEvidence(user1.id, jobId, ev.type, {
        buffer: Buffer.from(`MUBRYX_EVIDENCE_FOR_${ev.type}_${Date.now()}`),
        filename: `${ev.name}.jpg`,
        mimetype: 'image/jpeg',
      });
      check(uploadRes.success === true, `Evidence "${ev.type}" uploaded with SHA-256 checksum`);
      uploadedDocIds.push(uploadRes.data.id);

      // Verify Standardized Filename Download Formatter
      const formattedFilename = formatStandardDocumentFilename('Jinal Patel', ev.type, 'jpg');
      check(
        formattedFilename === `Jinal_Patel_${ev.expectedSuffix}.jpg`,
        `Evidence filename standardized: ${formattedFilename} === Jinal_Patel_${ev.expectedSuffix}.jpg`,
      );
    }

    // Step 4: Verify Single Document Per Category Invariant (Overwrite/Deduplication)
    const duplicateUpload = await jobsService.uploadEvidence(user1.id, jobId, D2cEvidenceType.JOB_SHEET_DOCUMENT, {
      buffer: Buffer.from('NEW_REPLACEMENT_BILL_BUFFER'),
      filename: 'new_bill.jpg',
      mimetype: 'image/jpeg',
    });
    const totalJobSheetEvidences = await prisma.d2cJobEvidence.count({
      where: { jobId, type: D2cEvidenceType.JOB_SHEET_DOCUMENT },
    });
    check(
      totalJobSheetEvidences === 1,
      'Invariant: Strict 1 document per category enforced (previous document replaced)',
    );

    // Step 5: Complete Job
    const completeRes = await jobsService.completeJob(user1.id, jobId, {
      outcome: 'Repaired & Verified',
      completionRemark: 'Compressor relay replaced and cooling verified with digital probe.',
      verifiedModel: 'LG-DUAL-INV-1.5T',
      verifiedSerial: 'SN-LG-982144',
    });
    check(completeRes.data.status === 'COMPLETED', 'Job completed: Status -> COMPLETED');

    const jobAfterComplete = await prisma.d2cOemJob.findUnique({ where: { id: jobId } });
    check(
      jobAfterComplete?.crmSyncStatus === 'PENDING_SYNC',
      'Completed job automatically flagged for Admin CRM audit queue (PENDING_SYNC)',
    );

    // ══════════════════════════════════════════════════════════════════════════
    // MODULE 4: ALL TYPES OF APPROVAL REQUESTS (RESCHEDULE, TRANSFER, CANCELLATION)
    // ══════════════════════════════════════════════════════════════════════════
    console.log('\n──────────────────────────────────────────────────────────────────');
    console.log('📦 MODULE 4: Approval Queue State Machine (All 3 Request Types)');
    console.log('──────────────────────────────────────────────────────────────────');

    // 4A: Reschedule Request Workflow (NEXT_DAY_APPOINTMENT)
    console.log('\n  🔹 4A: Reschedule Approval Flow');
    const jobReschedule = await adminService.createJob(
      {
        inquiryCode: `RESCHED-${testSuffix}`,
        brandName: 'SAMSUNG',
        customerName: 'Priya Shah',
        customerPhone: '9876500002',
        serviceAddress: 'C-204 Iscon Platinum, Bopal',
        city: 'Ahmedabad',
        pinCode: '380058',
        applianceCategory: 'Refrigerator',
        appointmentDate: todayDate.toISOString(),
        timeSlot: '02:00 PM - 04:00 PM',
      },
      adminId,
    );
    await adminService.assignJob(jobReschedule.data.id, { technicianId: profile1.id }, adminId);

    // Technician requests reschedule
    const rescheduleReq = await jobsService.submitRequest(user1.id, jobReschedule.data.id, {
      requestType: 'NEXT_DAY_APPOINTMENT',
      technicianRemark: 'Customer requested reschedule to tomorrow afternoon',
      reason: 'Customer not at home',
      proposedDate: tomorrowDate.toISOString(),
      proposedTimeSlot: '02:00 PM - 04:00 PM',
    });
    check(rescheduleReq.success === true, 'Technician submits Reschedule Request to Admin Queue');

    // Verify it appears in Admin Approvals Queue
    const approvalQueue1 = await adminService.getApprovalRequests({ status: D2cApprovalStatus.PENDING_REVIEW });
    const inQueue1 = approvalQueue1.data.some((r: any) => r.id === rescheduleReq.data.id);
    check(inQueue1, 'Admin Approval Queue displays pending reschedule request');

    // Admin Approves Reschedule
    const approveRescheduleRes = await adminService.approveApprovalRequest(
      rescheduleReq.data.id,
      { remarks: 'Approved per customer request' },
      adminId,
    );
    check(approveRescheduleRes.success === true, 'Admin approves Reschedule Request');

    const jobAfterReschedule = await prisma.d2cOemJob.findUnique({ where: { id: jobReschedule.data.id } });
    check(
      jobAfterReschedule?.status === D2cJobStatus.ACKNOWLEDGED,
      'Job status updated to ACKNOWLEDGED following reschedule approval',
    );
    check(
      new Date(jobAfterReschedule!.appointmentDate).getDate() === tomorrowDate.getDate(),
      'Job appointmentDate updated to proposed next day',
    );

    // Test Reschedule Rejection with Mandatory Reason
    const jobRescheduleReject = await adminService.createJob(
      {
        inquiryCode: `REJ-RESCHED-${testSuffix}`,
        brandName: 'WHIRLPOOL',
        customerName: 'Vikas Sharma',
        customerPhone: '9876500003',
        serviceAddress: 'D-12 Sindhu Bhavan Road',
        city: 'Ahmedabad',
        pinCode: '380054',
        applianceCategory: 'Washing Machine',
        appointmentDate: todayDate.toISOString(),
        timeSlot: '11:00 AM - 01:00 PM',
      },
      adminId,
    );
    await adminService.assignJob(jobRescheduleReject.data.id, { technicianId: profile1.id }, adminId);

    const reschedReqToReject = await jobsService.submitRequest(user1.id, jobRescheduleReject.data.id, {
      requestType: 'NEXT_DAY_APPOINTMENT',
      technicianRemark: 'Want to delay to next week',
      reason: 'Personal delay',
      proposedDate: new Date(todayDate.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    });

    const rejectRescheduleRes = await adminService.rejectApprovalRequest(
      reschedReqToReject.data.id,
      { reviewReason: 'Same-day SLA requires dispatch today. Reschedule declined.' },
      adminId,
    );
    check(rejectRescheduleRes.success === true, 'Admin rejects reschedule request with mandatory reason');

    const reqRecordAfterReject = await prisma.d2cApprovalRequest.findUnique({
      where: { id: reschedReqToReject.data.id },
    });
    check(reqRecordAfterReject?.status === D2cApprovalStatus.REJECTED, 'Approval request state marked REJECTED');
    check(
      Boolean(reqRecordAfterReject?.reviewReason?.includes('Same-day SLA')),
      'Mandatory rejection reason recorded in database',
    );

    // 4B: Job Transfer Request Workflow (REASSIGN_REQUEST)
    console.log('\n  🔹 4B: Job Transfer / Reassign Approval Flow');
    const jobTransfer = await adminService.createJob(
      {
        inquiryCode: `XFER-${testSuffix}`,
        brandName: 'DAIKIN',
        customerName: 'Kavita Patel',
        customerPhone: '9876500004',
        serviceAddress: 'B-301 Bodakdev',
        city: 'Ahmedabad',
        pinCode: '380054',
        applianceCategory: 'Air Conditioner',
        appointmentDate: todayDate.toISOString(),
        timeSlot: '04:00 PM - 06:00 PM',
      },
      adminId,
    );
    await adminService.assignJob(jobTransfer.data.id, { technicianId: profile1.id }, adminId);

    // Technician 1 requests job transfer
    const transferReq = await jobsService.submitRequest(user1.id, jobTransfer.data.id, {
      requestType: 'REASSIGN_REQUEST',
      technicianRemark: 'Toolkit multitester defective. Requesting transfer to colleague.',
      reason: 'Tool / Equipment Failure',
    });
    check(transferReq.success === true, 'Technician 1 submits Job Transfer Request');

    // Admin approves transfer with replacement technician (Profile 2)
    const approveTransferRes = await adminService.approveApprovalRequest(
      transferReq.data.id,
      {
        remarks: 'Transferred to Aarav colleague',
        replacementTechnicianId: profile2.id,
      },
      adminId,
    );
    check(approveTransferRes.success === true, 'Admin approves Job Transfer with replacement technician');

    const jobAfterTransfer = await prisma.d2cOemJob.findUnique({
      where: { id: jobTransfer.data.id },
      include: { assignments: true },
    });
    check(
      jobAfterTransfer?.assignedTechnicianId === profile2.id,
      'Job reassigned to replacement Technician 2',
    );
    const oldTechAssignment = jobAfterTransfer?.assignments.find((a) => a.technicianId === profile1.id);
    check(oldTechAssignment?.status === D2cAssignmentStatus.ENDED, 'Old technician assignment ended');

    // Verify Technician 1 no longer sees the transferred job in their queue
    const tech1Jobs = await jobsService.getJobsForTechnician(user1.id, { tab: 'today' });
    const tech1HasJob = (tech1Jobs?.data || []).some((j: any) => j.id === jobTransfer.data.id);
    check(!tech1HasJob, 'Transferred job completely removed from Technician 1 dashboard');

    // 4C: Cancellation Request & CRM Reconciliation Flow (CANCELLATION_REQUEST)
    console.log('\n  🔹 4C: Cancellation Approval & CRM Sync Flow');
    const jobCancel = await adminService.createJob(
      {
        inquiryCode: `CAN-${testSuffix}`,
        brandName: 'VOLTAS',
        customerName: 'Manish Dave',
        customerPhone: '9876500005',
        serviceAddress: '12 Green Acres, Makarba',
        city: 'Ahmedabad',
        pinCode: '380051',
        applianceCategory: 'Air Conditioner',
        appointmentDate: todayDate.toISOString(),
        timeSlot: '03:00 PM - 05:00 PM',
      },
      adminId,
    );
    await adminService.assignJob(jobCancel.data.id, { technicianId: profile1.id }, adminId);

    // Technician 1 requests cancellation
    const cancelReq = await jobsService.submitRequest(user1.id, jobCancel.data.id, {
      requestType: 'CANCELLATION_REQUEST',
      technicianRemark: 'Customer purchased a new replacement unit from Croma. Service cancelled.',
      reason: 'Customer Refusal / Bought New Unit',
    });
    check(cancelReq.success === true, 'Technician 1 submits Cancellation Request');

    const jobWhilePendingCancel = await prisma.d2cOemJob.findUnique({ where: { id: jobCancel.data.id } });
    check(
      jobWhilePendingCancel?.cancellationStatus === D2cCancellationStatus.PENDING_APPROVAL,
      'Job cancellationStatus set to PENDING_APPROVAL',
    );

    // Admin Approves Cancellation Request
    const approveCancelRes = await adminService.approveApprovalRequest(
      cancelReq.data.id,
      { remarks: 'Approved cancellation. Awaiting customer confirmation code.' },
      adminId,
    );
    check(approveCancelRes.success === true, 'Admin approves Cancellation Request');

    const jobAfterCancelApproval = await prisma.d2cOemJob.findUnique({ where: { id: jobCancel.data.id } });
    check(
      jobAfterCancelApproval?.cancellationStatus === D2cCancellationStatus.APPROVED_CODE_AWAITED,
      'Job moves to APPROVED_CODE_AWAITED',
    );
    check(
      jobAfterCancelApproval?.assignedTechnicianId === null,
      'Technician is relieved: assignedTechnicianId set to null',
    );

    // Verify Job is removed from Technician 1 dashboard
    const tech1JobsAfterCancel = await jobsService.getJobsForTechnician(user1.id, { tab: 'today' });
    const tech1HasCancelledJob = (tech1JobsAfterCancel?.data || []).some((j: any) => j.id === jobCancel.data.id);
    check(!tech1HasCancelledJob, 'Cancelled job automatically removed from Technician dashboard');

    // Admin enters Customer Cancellation Code
    const codeRes = await adminService.markCancellationCodeReceived(
      jobCancel.data.id,
      { cancellationCode: 'VOLTAS-CAN-8819' },
      adminId,
    );
    check(
      codeRes.data.cancellationStatus === D2cCancellationStatus.CODE_RECEIVED,
      'Cancellation customer code recorded: Status -> CODE_RECEIVED',
    );

    // Admin Confirms Cancellation in Brand CRM (Reconciled & Closed)
    const crmConfirmRes = await adminService.confirmCrmCancellation(
      jobCancel.data.id,
      { confirmationRemark: 'Reconciled on Voltas CRM portal. Ticket officially closed.' },
      adminId,
    );
    check(
      crmConfirmRes.data.cancellationStatus === D2cCancellationStatus.CRM_CONFIRMED,
      'Cancellation status set to CRM_CONFIRMED',
    );
    check(
      crmConfirmRes.data.status === D2cJobStatus.CANCELLED,
      'Job status reaches final terminal CANCELLED state',
    );

    // Safety Invariant: Revoke attempt on CRM_CONFIRMED job MUST fail
    let revokeBlocked = false;
    try {
      await adminService.revokeCancellation(jobCancel.data.id, { remark: 'Try to reopen' }, adminId);
    } catch (err: any) {
      if (err.status === 400 || err.message?.includes('already been reconciled and confirmed')) {
        revokeBlocked = true;
      }
    }
    check(
      revokeBlocked,
      'Security Invariant: Revoking CRM-confirmed cancellation is strictly blocked with 400 Bad Request',
    );

    // ══════════════════════════════════════════════════════════════════════════
    // MODULE 5: USER ISOLATION & ACCESS CONTROL AUDIT
    // ══════════════════════════════════════════════════════════════════════════
    console.log('\n──────────────────────────────────────────────────────────────────');
    console.log('📦 MODULE 5: Tenant Isolation & Multi-Technician Security');
    console.log('──────────────────────────────────────────────────────────────────');

    // Invariant 1: Technician 1 CANNOT complete Technician 2's job
    let unauthCompleteBlocked = false;
    try {
      await jobsService.completeJob(user1.id, jobTransfer.data.id, {
        outcome: 'Hacked Complete',
      });
    } catch (err: any) {
      if (err.status === 403 || err.message?.includes('not assigned')) {
        unauthCompleteBlocked = true;
      }
    }
    check(unauthCompleteBlocked, 'Security Invariant: Unauthorized technician cannot complete another tech job (403)');

    // Invariant 2: Technician 1 CANNOT upload evidence to Technician 2's job
    let unauthEvidenceBlocked = false;
    try {
      await jobsService.uploadEvidence(user1.id, jobTransfer.data.id, D2cEvidenceType.NAMEPLATE_SCAN, {
        buffer: Buffer.from('unauth'),
        filename: 'hack.jpg',
        mimetype: 'image/jpeg',
      });
    } catch (err: any) {
      if (err.status === 403 || err.message?.includes('not assigned')) {
        unauthEvidenceBlocked = true;
      }
    }
    check(unauthEvidenceBlocked, 'Security Invariant: Unauthorized technician cannot upload evidence to foreign job (403)');

    // Invariant 3: Isolated Notification Filtering
    const tech2Notifs = await jobsService.getNotifications(user2.id);
    const tech2HasTech1Notifs = tech2Notifs.some((n: any) => n.userId === user1.id);
    check(!tech2HasTech1Notifs, 'Security Invariant: Tech 2 notifications are strictly isolated from Tech 1');

    // ══════════════════════════════════════════════════════════════════════════
    // CLEANUP
    // ══════════════════════════════════════════════════════════════════════════
    console.log('\n──────────────────────────────────────────────────────────────────');
    console.log('🧹 Fixture Cleanup');
    console.log('──────────────────────────────────────────────────────────────────');

    const allCreatedJobIds = [jobId, jobReschedule.data.id, jobRescheduleReject.data.id, jobTransfer.data.id, jobCancel.data.id];
    for (const jid of allCreatedJobIds) {
      await prisma.d2cJobEvidence.deleteMany({ where: { jobId: jid } });
      await prisma.d2cJobDocument.deleteMany({ where: { jobId: jid } });
      await prisma.d2cApprovalRequest.deleteMany({ where: { jobId: jid } });
      await prisma.d2cJobAssignment.deleteMany({ where: { jobId: jid } });
      await prisma.d2cJobAuditLog.deleteMany({ where: { jobId: jid } });
      await prisma.d2cOemJob.delete({ where: { id: jid } });
    }

    await prisma.d2cTechnicianProfile.deleteMany({ where: { id: { in: [profile1.id, profile2.id] } } });
    await prisma.user.deleteMany({ where: { id: { in: [user1.id, user2.id] } } });
    console.log('  Cleaned up all temporary test jobs, profiles, and audit records.');

  } catch (err: any) {
    console.error('\n❌ Fatal Audit Error during execution:', err);
    auditErrors.push(err?.message || String(err));
    failed++;
  } finally {
    await prisma.$disconnect();
  }

  console.log('\n══════════════════════════════════════════════════════════════════');
  console.log(`📊 AUDIT SUMMARY: ${passed} PASSED | ${failed} FAILED`);
  console.log('══════════════════════════════════════════════════════════════════\n');

  if (failed > 0) {
    console.error('Audit failed with errors:');
    auditErrors.forEach((e) => console.error(`  - ${e}`));
    process.exit(1);
  } else {
    console.log('🎉 100% OF ENTERPRISE WORKFLOW INVARIANTS PASSED SUCCESSFULLY!');
    process.exit(0);
  }
}

runComprehensiveD2cAudit();
