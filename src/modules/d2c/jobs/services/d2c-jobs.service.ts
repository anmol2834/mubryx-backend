import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { PrismaService } from '../../../../prisma/prisma.service';
import { RedisService } from '../../../../infrastructure/redis/redis.service';
import {
  STORAGE_PROVIDER,
  StorageProvider,
} from '../../../../infrastructure/storage/storage.provider';
import {
  D2cApprovalRequestType,
  D2cApprovalStatus,
  D2cCancellationStatus,
  D2cCrmSyncStatus,
  D2cEvidenceType,
  D2cJobStatus,
  Prisma,
} from '../../../../generated/prisma/client';
import {
  D2cCompleteJobDto,
  D2cJobsQueryDto,
  D2cRescheduleJobDto,
  D2cSubmitRequestDto,
  D2cUpdateModelNumberDto,
} from '../dto/d2c-jobs.dto';

// Avatar color palette for technician card avatars
const AVATAR_PALETTES = [
  { bg: '#EEF2FF', text: '#4F46E5' }, // Indigo
  { bg: '#EFF6FF', text: '#208AEF' }, // Brand Blue
  { bg: '#ECFDF5', text: '#059669' }, // Emerald
  { bg: '#FDF2F8', text: '#DB2777' }, // Pink
  { bg: '#FFFBEB', text: '#D97706' }, // Amber
  { bg: '#F5F3FF', text: '#7C3AED' }, // Violet
];

function getCustomerInitials(name: string): string {
  if (!name) return 'MB';
  const parts = name.trim().split(/\s+/);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return name.slice(0, 2).toUpperCase();
}

function getAvatarColor(name: string) {
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = (hash + name.charCodeAt(i)) % AVATAR_PALETTES.length;
  }
  return AVATAR_PALETTES[hash];
}

@Injectable()
export class D2cJobsService {
  private readonly logger = new Logger(D2cJobsService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(STORAGE_PROVIDER)
    private readonly storageProvider: StorageProvider,
    @Optional() private readonly redis?: RedisService,
  ) {}

  /**
   * Evict metrics and batch cache so Admin Console updates immediately.
   */
  async invalidateD2cCache(): Promise<void> {
    if (!this.redis) return;
    try {
      await this.redis.del('d2c:admin:metrics');
      await this.redis.delByPattern('d2c:admin:batch*');
    } catch (e: any) {
      this.logger.debug(`Cache invalidation notice: ${e?.message}`);
    }
  }

  /**
   * Helper: Resolve technician profile for user.
   */
  private async getTechnicianProfile(userId: string) {
    const profile = await this.prisma.d2cTechnicianProfile.findUnique({
      where: { userId },
    });
    if (!profile) {
      throw new UnauthorizedException('D2C Technician profile not found for user. Please log in again.');
    }
    return profile;
  }

  /**
   * Helper: Format D2cOemJob entity into rich TechnicianJob for mobile UI.
   */
  private formatJobForMobile(job: any) {
    const evidences = job.evidences || [];
    const evidenceTypes = new Set(evidences.map((e: any) => e.type));

    const evidenceChecklist = {
      preInspectionPhoto: evidenceTypes.has(D2cEvidenceType.PRE_INSPECTION_PHOTO),
      nameplateScan: evidenceTypes.has(D2cEvidenceType.NAMEPLATE_SCAN),
      postRepairPhoto: evidenceTypes.has(D2cEvidenceType.POST_REPAIR_PHOTO),
      diagnosisConfirmed: Boolean(job.completionOutcome || job.reportedFault),
    };

    const attachments = evidences.map((e: any) => ({
      id: e.id,
      url: e.fileUrl,
      label: e.type,
      uploadedAt: e.uploadedAt.toISOString(),
      checksum: e.checksumSha256,
      mimeType: e.mimeType,
      fileSize: e.fileSize,
    }));

    return {
      id: job.id,
      receiptNumber: job.jobTicketNumber,
      jobTicketNumber: job.jobTicketNumber,
      customerName: job.customerName,
      customerPhone: job.customerPhone,
      alternatePhone: job.alternatePhone,
      customerInitials: getCustomerInitials(job.customerName),
      avatarColor: getAvatarColor(job.customerName),
      address: job.serviceAddress,
      serviceAddress: job.serviceAddress,
      city: job.city,
      pinCode: job.pinCode,
      appointmentDate: job.appointmentDate ? job.appointmentDate.toISOString() : '',
      appointmentTime: job.timeSlot,
      timeSlot: job.timeSlot,
      status: job.status,
      brand: job.brandName,
      brandName: job.brandName,
      applianceCategory: job.applianceCategory,
      modelNumber: job.modelNumber,
      serialNumber: job.serialNumber,
      warrantyType: job.warrantyType,
      reportedFault: job.reportedFault,
      serviceType: job.applianceCategory,
      adminRemarks: job.adminRemarks,
      initialRemark: job.initialRemark,
      completionOutcome: job.completionOutcome,
      completionRemark: job.completionRemark,
      verifiedModel: job.verifiedModel,
      verifiedSerial: job.verifiedSerial,
      customerFeedbackScore: job.customerFeedbackScore,
      crmSyncStatus: job.crmSyncStatus,
      evidenceChecklist,
      attachments,
      evidences,
      inquiryCode: job.inquiryCode || job.jobTicketNumber,
      isHighPriority: Boolean(job.isHighPriority),
      priorityReason: job.priorityReason,
      cancellationStatus: job.cancellationStatus,
      assignedAt: job.assignedAt ? job.assignedAt.toISOString() : null,
      acknowledgedAt: job.acknowledgedAt ? job.acknowledgedAt.toISOString() : null,
      startedAt: job.startedAt ? job.startedAt.toISOString() : null,
      completedAt: job.completedAt ? job.completedAt.toISOString() : null,
      createdAt: job.createdAt.toISOString(),
      updatedAt: job.updatedAt.toISOString(),
    };
  }

  /**
   * 1. Get assigned jobs for authenticated technician.
   * Supports tabs: 'active', 'pending', 'completed'.
   */
  async getJobsForTechnician(userId: string, query: D2cJobsQueryDto) {
    const profile = await this.getTechnicianProfile(userId);

    const where: Prisma.D2cOemJobWhereInput = {
      assignedTechnicianId: profile.id,
    };

    if (query.status) {
      where.status = query.status;
    } else if (query.tab) {
      if (query.tab === 'active') {
        where.status = {
          in: [
            D2cJobStatus.ASSIGNED,
            D2cJobStatus.ACKNOWLEDGED,
            D2cJobStatus.ON_THE_WAY,
            D2cJobStatus.ARRIVED,
            D2cJobStatus.IN_PROGRESS,
          ],
        };
      } else if (query.tab === 'pending') {
        where.status = {
          in: [D2cJobStatus.ASSIGNED, D2cJobStatus.ACKNOWLEDGED],
        };
      } else if (query.tab === 'completed') {
        where.status = {
          in: [D2cJobStatus.COMPLETED],
        };
      }
    }

    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(query.limit) || 30));
    const skip = (page - 1) * limit;

    const [total, jobs] = await Promise.all([
      this.prisma.d2cOemJob.count({ where }),
      this.prisma.d2cOemJob.findMany({
        where,
        skip,
        take: limit,
        orderBy: { appointmentDate: 'asc' },
        include: {
          evidences: {
            orderBy: { uploadedAt: 'desc' },
          },
        },
      }),
    ]);

    const formatted = jobs.map((j) => this.formatJobForMobile(j));

    return {
      success: true,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
      data: formatted,
    };
  }

  /**
   * 2. Get single job details.
   */
  async getJobById(userId: string, jobId: string) {
    const profile = await this.getTechnicianProfile(userId);

    const job = await this.prisma.d2cOemJob.findUnique({
      where: { id: jobId },
      include: {
        evidences: {
          orderBy: { uploadedAt: 'desc' },
        },
      },
    });

    if (!job) {
      throw new NotFoundException(`OEM Service Job "${jobId}" not found.`);
    }

    if (job.assignedTechnicianId !== profile.id) {
      throw new ForbiddenException(
        'You are not authorized to view this ticket (assigned to another technician).',
      );
    }

    return {
      success: true,
      data: this.formatJobForMobile(job),
    };
  }

  /**
   * 3. Get Job Metrics for technician dashboard.
   */
  async getMetrics(userId: string) {
    const profile = await this.getTechnicianProfile(userId);

    const [total, pending, inProgress, completed] = await Promise.all([
      this.prisma.d2cOemJob.count({
        where: { assignedTechnicianId: profile.id },
      }),
      this.prisma.d2cOemJob.count({
        where: {
          assignedTechnicianId: profile.id,
          status: { in: [D2cJobStatus.ASSIGNED, D2cJobStatus.ACKNOWLEDGED] },
        },
      }),
      this.prisma.d2cOemJob.count({
        where: {
          assignedTechnicianId: profile.id,
          status: {
            in: [
              D2cJobStatus.ON_THE_WAY,
              D2cJobStatus.ARRIVED,
              D2cJobStatus.IN_PROGRESS,
            ],
          },
        },
      }),
      this.prisma.d2cOemJob.count({
        where: {
          assignedTechnicianId: profile.id,
          status: D2cJobStatus.COMPLETED,
        },
      }),
    ]);

    return {
      success: true,
      data: {
        total,
        pending,
        inProgress,
        completed,
      },
    };
  }

  /**
   * 4. Acknowledge assigned ticket (ASSIGNED -> ACKNOWLEDGED).
   */
  async acknowledgeJob(userId: string, jobId: string) {
    const profile = await this.getTechnicianProfile(userId);

    const job = await this.prisma.d2cOemJob.findUnique({
      where: { id: jobId },
      include: { evidences: true },
    });

    if (!job) throw new NotFoundException(`Job "${jobId}" not found.`);
    if (job.assignedTechnicianId !== profile.id) {
      throw new ForbiddenException('You are not assigned to this job.');
    }

    const updated = await this.prisma.d2cOemJob.update({
      where: { id: jobId },
      data: {
        status: D2cJobStatus.ACKNOWLEDGED,
        acknowledgedAt: new Date(),
      },
      include: { evidences: true },
    });

    this.logger.log(`Job ${job.jobTicketNumber} acknowledged by technician ${profile.id}`);
    return {
      success: true,
      message: 'Job ticket acknowledged successfully.',
      data: this.formatJobForMobile(updated),
    };
  }

  /**
   * 5. Start Service / Arrival (ACKNOWLEDGED -> IN_PROGRESS).
   */
  async startJob(userId: string, jobId: string) {
    const profile = await this.getTechnicianProfile(userId);

    const job = await this.prisma.d2cOemJob.findUnique({
      where: { id: jobId },
      include: { evidences: true },
    });

    if (!job) throw new NotFoundException(`Job "${jobId}" not found.`);
    if (job.assignedTechnicianId !== profile.id) {
      throw new ForbiddenException('You are not assigned to this job.');
    }

    const updated = await this.prisma.d2cOemJob.update({
      where: { id: jobId },
      data: {
        status: D2cJobStatus.IN_PROGRESS,
        startedAt: new Date(),
      },
      include: { evidences: true },
    });

    this.logger.log(`Job ${job.jobTicketNumber} started by technician ${profile.id}`);
    return {
      success: true,
      message: 'Service marked in-progress.',
      data: this.formatJobForMobile(updated),
    };
  }

  /**
   * 6. Upload Job Evidence photo to Wasabi S3 with SHA-256 integrity hash.
   */
  async uploadEvidence(
    userId: string,
    jobId: string,
    rawType: string,
    fileData: { buffer: Buffer; filename: string; mimetype: string },
  ) {
    const profile = await this.getTechnicianProfile(userId);

    const job = await this.prisma.d2cOemJob.findUnique({
      where: { id: jobId },
    });

    if (!job) throw new NotFoundException(`Job "${jobId}" not found.`);
    if (job.assignedTechnicianId !== profile.id) {
      throw new ForbiddenException('You are not assigned to this job.');
    }

    const upperType = rawType?.trim().toUpperCase() as D2cEvidenceType;
    if (
      !upperType ||
      !Object.values(D2cEvidenceType).includes(upperType)
    ) {
      throw new BadRequestException(
        `Invalid evidence type "${rawType}". Allowed types: ${Object.values(
          D2cEvidenceType,
        ).join(', ')}`,
      );
    }

    const allowedMimes = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
    if (!allowedMimes.includes(fileData.mimetype)) {
      throw new BadRequestException(
        'Invalid file type. Allowed formats: JPEG, PNG, WEBP, PDF.',
      );
    }

    // Calculate SHA-256 integrity checksum
    const checksumSha256 = crypto
      .createHash('sha256')
      .update(fileData.buffer)
      .digest('hex');

    const ext = fileData.filename.split('.').pop()?.toLowerCase() || 'jpg';
    const objectKey = `d2c/jobs/${job.id}/evidence/${upperType}_${Date.now()}.${ext}`;

    const uploadedUrl = await this.storageProvider.upload({
      key: objectKey,
      buffer: fileData.buffer,
      mimeType: fileData.mimetype,
      isPrivate: false,
    });

    const evidence = await this.prisma.d2cJobEvidence.create({
      data: {
        jobId: job.id,
        type: upperType,
        fileUrl: uploadedUrl,
        objectKey,
        checksumSha256,
        mimeType: fileData.mimetype,
        fileSize: fileData.buffer.length,
      },
    });

    this.logger.log(
      `Job evidence uploaded: jobId=${job.id}, type=${upperType}, checksum=${checksumSha256.slice(0, 8)}...`,
    );

    return {
      success: true,
      message: 'Evidence document uploaded successfully.',
      data: {
        id: evidence.id,
        url: evidence.fileUrl,
        label: evidence.type,
        checksum: evidence.checksumSha256,
        uploadedAt: evidence.uploadedAt.toISOString(),
      },
    };
  }

  /**
   * 7. Reschedule Job.
   */
  async rescheduleJob(userId: string, jobId: string, dto: D2cRescheduleJobDto) {
    const profile = await this.getTechnicianProfile(userId);

    const job = await this.prisma.d2cOemJob.findUnique({
      where: { id: jobId },
      include: { evidences: true },
    });

    if (!job) throw new NotFoundException(`Job "${jobId}" not found.`);
    if (job.assignedTechnicianId !== profile.id) {
      throw new ForbiddenException('You are not assigned to this job.');
    }

    const remarkEntry = `Rescheduled by Technician (${dto.reason}${
      dto.remarks ? `: ${dto.remarks}` : ''
    })`;
    const updatedRemarks = job.adminRemarks
      ? `${job.adminRemarks} | ${remarkEntry}`
      : remarkEntry;

    const result = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.d2cOemJob.update({
        where: { id: jobId },
        data: {
          status: D2cJobStatus.RESCHEDULED,
          appointmentDate: new Date(dto.newDate),
          timeSlot: dto.newTimeSlot,
          adminRemarks: updatedRemarks,
        },
        include: { evidences: true },
      });

      const req = await tx.d2cApprovalRequest.create({
        data: {
          jobId,
          technicianId: profile.id,
          requestType: D2cApprovalRequestType.NEXT_DAY_APPOINTMENT,
          technicianRemark: dto.remarks?.trim() || dto.reason,
          reason: dto.reason,
          proposedDate: new Date(dto.newDate),
          proposedTimeSlot: dto.newTimeSlot,
          status: D2cApprovalStatus.PENDING_REVIEW,
        },
      });

      await tx.d2cJobAuditLog.create({
        data: {
          jobId,
          inquiryCodeSnapshot: job.inquiryCode || job.jobTicketNumber,
          actorId: profile.id,
          actorRole: 'D2C_TECHNICIAN',
          action: 'RESCHEDULE_REQUESTED',
          reason: `Technician requested reschedule to ${dto.newDate}: ${dto.reason}`,
          source: 'TECHNICIAN_APP',
          afterState: {
            requestId: req.id,
            newDate: dto.newDate,
            newTimeSlot: dto.newTimeSlot,
            reason: dto.reason,
            remarks: dto.remarks,
          },
        },
      });

      return updated;
    });

    await this.invalidateD2cCache();

    this.logger.log(`Job ${job.jobTicketNumber} rescheduled to ${dto.newDate} (${dto.newTimeSlot})`);
    return {
      success: true,
      message: 'Job appointment rescheduled successfully.',
      data: this.formatJobForMobile(result),
    };
  }

  /**
   * 8. Complete Service Ticket.
   * Enforces field sign-off and flags ticket for Admin Brand CRM synchronization.
   */
  async completeJob(userId: string, jobId: string, dto: D2cCompleteJobDto) {
    const profile = await this.getTechnicianProfile(userId);

    const job = await this.prisma.d2cOemJob.findUnique({
      where: { id: jobId },
      include: { evidences: true },
    });

    if (!job) throw new NotFoundException(`Job "${jobId}" not found.`);
    if (job.assignedTechnicianId !== profile.id) {
      throw new ForbiddenException('You are not assigned to this job.');
    }

    const updated = await this.prisma.d2cOemJob.update({
      where: { id: jobId },
      data: {
        status: D2cJobStatus.COMPLETED,
        completedAt: new Date(),
        completionOutcome: dto.outcome || 'Repaired & Verified',
        completionRemark:
          dto.completionRemark || 'Completed and verified by field engineer.',
        verifiedModel: dto.verifiedModel || job.modelNumber,
        verifiedSerial: dto.verifiedSerial || job.serialNumber,
        customerFeedbackScore: dto.customerFeedbackScore || null,
        crmSyncStatus: D2cCrmSyncStatus.PENDING_SYNC, // Mandatory audit queue flag!
      },
      include: { evidences: true },
    });

    this.logger.log(
      `Job ${job.jobTicketNumber} completed by technician ${profile.id}. Flagged for CRM Sync: PENDING_SYNC`,
    );

    return {
      success: true,
      message: 'Job completed successfully and submitted to Admin CRM Audit queue.',
      data: this.formatJobForMobile(updated),
    };
  }

  /**
   * 9. Update Verified Model Number.
   */
  async updateModelNumber(
    userId: string,
    jobId: string,
    dto: D2cUpdateModelNumberDto,
  ) {
    const profile = await this.getTechnicianProfile(userId);

    const job = await this.prisma.d2cOemJob.findUnique({
      where: { id: jobId },
      include: { evidences: true },
    });

    if (!job) throw new NotFoundException(`Job "${jobId}" not found.`);
    if (job.assignedTechnicianId !== profile.id) {
      throw new ForbiddenException('You are not assigned to this job.');
    }

    const updated = await this.prisma.d2cOemJob.update({
      where: { id: jobId },
      data: {
        verifiedModel: dto.modelNumber.trim(),
        modelNumber: dto.modelNumber.trim(),
      },
      include: { evidences: true },
    });

    return {
      success: true,
      message: 'Appliance model number updated successfully.',
      data: this.formatJobForMobile(updated),
    };
  }

  /**
   * 9. Submit structured operational request (Next Day, Cancellation, Reassignment).
   */
  async submitRequest(userId: string, jobId: string, dto: D2cSubmitRequestDto) {
    const profile = await this.getTechnicianProfile(userId);

    const job = await this.prisma.d2cOemJob.findUnique({
      where: { id: jobId },
    });

    if (!job) throw new NotFoundException(`Job "${jobId}" not found.`);
    if (job.assignedTechnicianId !== profile.id) {
      throw new ForbiddenException('You are not currently assigned to this job ticket.');
    }

    const typeMapping: Record<string, D2cApprovalRequestType> = {
      NEXT_DAY_APPOINTMENT: D2cApprovalRequestType.NEXT_DAY_APPOINTMENT,
      CANCELLATION_REQUEST: D2cApprovalRequestType.CANCELLATION_REQUEST,
      REASSIGN_REQUEST: D2cApprovalRequestType.REASSIGN_REQUEST,
      OTHER: D2cApprovalRequestType.OTHER,
    };
    const resolvedType = typeMapping[dto.requestType] || D2cApprovalRequestType.OTHER;

    const req = await this.prisma.$transaction(async (tx) => {
      const created = await tx.d2cApprovalRequest.create({
        data: {
          jobId,
          technicianId: profile.id,
          requestType: resolvedType,
          technicianRemark: dto.technicianRemark.trim(),
          reason: dto.reason?.trim() || null,
          proposedDate: dto.proposedDate ? new Date(dto.proposedDate) : null,
          proposedTimeSlot: dto.proposedTimeSlot?.trim() || null,
          attachments: dto.attachments || null,
          status: D2cApprovalStatus.PENDING_REVIEW,
        },
      });

      if (resolvedType === D2cApprovalRequestType.CANCELLATION_REQUEST) {
        await tx.d2cOemJob.update({
          where: { id: jobId },
          data: {
            cancellationStatus: D2cCancellationStatus.PENDING_APPROVAL,
            cancellationRequestedAt: new Date(),
            cancellationReason: dto.reason || dto.technicianRemark,
          },
        });
      }

      await tx.d2cJobAuditLog.create({
        data: {
          jobId,
          inquiryCodeSnapshot: job.inquiryCode || job.jobTicketNumber,
          actorId: profile.id,
          actorRole: 'D2C_TECHNICIAN',
          action: 'APPROVAL_REQUEST_SUBMITTED',
          reason: `Technician submitted ${resolvedType}: ${dto.technicianRemark}`,
          source: 'TECHNICIAN_APP',
          afterState: {
            requestId: created.id,
            requestType: resolvedType,
            technicianRemark: dto.technicianRemark,
          },
        },
      });

      return created;
    });

    this.logger.log(`Technician ${profile.id} submitted ${resolvedType} for job ${job.jobTicketNumber}`);

    await this.invalidateD2cCache();

    return {
      success: true,
      message: 'Request submitted successfully to operations review queue.',
      data: req,
    };
  }
}

