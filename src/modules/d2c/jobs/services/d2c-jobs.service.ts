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
  extractCanonicalKey,
  resolveStoredMediaUrl,
} from '../../../../infrastructure/storage/media-key.util';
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
import { RealtimeService } from '../../../../realtime/services/realtime.service';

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
    @Optional() private readonly realtimeService?: RealtimeService,
  ) {}

  /**
   * Evict metrics and batch cache so Admin Console updates immediately.
   */
  async invalidateD2cCache(): Promise<void> {
    if (!this.redis) return;
    try {
      await this.redis.del('d2c:admin:metrics');
      await this.redis.delByPattern('d2c:admin:batch*');
      await this.redis.delByPattern('d2c:tech:jobs:*');
      await this.redis.delByPattern('d2c:tech:job:*');
      await this.redis.delByPattern('d2c:tech:profile:*');
    } catch (e: any) {
      this.logger.debug(`Cache invalidation notice: ${e?.message}`);
    }
  }

  /**
   * Helper: Resolve technician profile for user.
   */
  private async getTechnicianProfile(userId: string) {
    if (this.redis) {
      try {
        const cached = await this.redis.get(`d2c:tech:profile:${userId}`);
        if (cached) return JSON.parse(cached);
      } catch {}
    }
    let profile = await this.prisma.d2cTechnicianProfile.findUnique({
      where: { userId },
    });
    if (!profile) {
      const user = await this.prisma.user.findUnique({ where: { id: userId } });
      if (!user) {
        throw new UnauthorizedException('User account no longer exists. Please log in again.');
      }
      profile = await this.prisma.d2cTechnicianProfile.create({
        data: {
          userId,
          fullName: user.name || null,
          onboardingStatus: 'DRAFT',
          operatingCity: 'AHMEDABAD',
          servicePincode: '380001',
          selectedSkills: [],
          experienceYears: '0-1 Years',
          hasOwnVehicle: false,
          hasOwnToolkit: false,
        },
      });
      this.logger.log(
        `[getTechnicianProfile] Auto-provisioned DRAFT D2C profile for user ${userId} (${user.phone})`,
      );
    }
    if (this.redis) {
      try {
        await this.redis.set(`d2c:tech:profile:${userId}`, JSON.stringify(profile), 300);
      } catch {}
    }
    return profile;
  }

  /**
   * Helper: Format D2cOemJob entity into rich TechnicianJob for mobile UI.
   */
  private async formatJobForMobile(job: any, currentTechnicianId?: string) {
    const rawEvidences = job.evidences || [];
    // Strict deduplication: keep only the latest evidence for each category type
    const seenTypes = new Set<string>();
    const evidences: any[] = [];
    for (const e of rawEvidences) {
      if (!seenTypes.has(e.type)) {
        seenTypes.add(e.type);
        evidences.push(e);
      }
    }

    const evidenceTypes = new Set(evidences.map((e: any) => e.type));

    const evidenceChecklist = {
      preInspectionPhoto: evidenceTypes.has(D2cEvidenceType.PRE_INSPECTION_PHOTO),
      nameplateScan: evidenceTypes.has(D2cEvidenceType.NAMEPLATE_SCAN),
      postRepairPhoto: evidenceTypes.has(D2cEvidenceType.POST_REPAIR_PHOTO),
      diagnosisConfirmed: Boolean(job.completionOutcome || job.reportedFault),
    };

    const resolvedEvidences = await Promise.all(
      evidences.map(async (e: any) => {
        const resolvedUrl =
          (await resolveStoredMediaUrl(
            this.storageProvider,
            e.objectKey || e.fileUrl,
            7200,
          )) ||
          e.fileUrl ||
          '';
        return {
          raw: e,
          resolvedUrl,
        };
      }),
    );

    const attachments = resolvedEvidences.map(({ raw: e, resolvedUrl }) => ({
      id: e.id,
      url: resolvedUrl,
      label: e.type,
      uploadedAt: e.uploadedAt.toISOString(),
      checksum: e.checksumSha256,
      mimeType: e.mimeType,
      fileSize: e.fileSize,
    }));

    const pendingApproval = job.approvalRequests?.find(
      (r: any) => r.status === D2cApprovalStatus.PENDING_REVIEW,
    );
    const isTransferring = pendingApproval?.requestType === D2cApprovalRequestType.REASSIGN_REQUEST;
    const transferReason = isTransferring ? (pendingApproval.reason || pendingApproval.technicianRemark) : null;
    const isRescheduling = pendingApproval?.requestType === D2cApprovalRequestType.NEXT_DAY_APPOINTMENT;
    const rescheduleReason = isRescheduling ? (pendingApproval.reason || pendingApproval.technicianRemark) : null;
    const proposedAppointmentDate = isRescheduling && pendingApproval?.proposedDate
      ? (pendingApproval.proposedDate instanceof Date ? pendingApproval.proposedDate.toISOString() : new Date(pendingApproval.proposedDate).toISOString())
      : null;
    const proposedTimeSlot = isRescheduling ? (pendingApproval?.proposedTimeSlot || null) : null;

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
      evidences: resolvedEvidences.map(({ raw: e, resolvedUrl }) => ({
        ...e,
        fileUrl: resolvedUrl,
      })),
      inquiryCode: job.inquiryCode || job.jobTicketNumber,
      isHighPriority: Boolean(job.isHighPriority),
      priorityReason: job.priorityReason,
      cancellationStatus: job.cancellationStatus,
      isTransferring: Boolean(isTransferring),
      transferStatus: isTransferring ? 'PENDING_APPROVAL' : 'NONE',
      transferReason: transferReason || null,
      isRescheduling: Boolean(isRescheduling),
      rescheduleStatus: isRescheduling ? 'PENDING_APPROVAL' : 'NONE',
      rescheduleReason: rescheduleReason || null,
      proposedAppointmentDate,
      proposedTimeSlot,
      pendingApprovalType: pendingApproval?.requestType || null,
      isAssignedToMe: currentTechnicianId ? job.assignedTechnicianId === currentTechnicianId : true,
      isRelieved: currentTechnicianId ? job.assignedTechnicianId !== currentTechnicianId : false,
      assignedAt: job.assignedAt ? job.assignedAt.toISOString() : null,
      acknowledgedAt: job.acknowledgedAt ? job.acknowledgedAt.toISOString() : null,
      startedAt: job.startedAt ? job.startedAt.toISOString() : null,
      completedAt: job.completedAt ? job.completedAt.toISOString() : null,
      createdAt: job.createdAt.toISOString(),
      updatedAt: job.updatedAt.toISOString(),
    };
  }

  /**
   * 1. Get assigned jobs for authenticated technician with lean metadata,
   * high-speed indexing, server-side tab counting, and batch pagination.
   */
  async getJobsForTechnician(userId: string, query: D2cJobsQueryDto) {
    const profile = await this.getTechnicianProfile(userId);

    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(query.limit) || 15));
    const skip = (page - 1) * limit;
    const tabKey = (query.tab || 'all').toLowerCase();
    const searchKey = (query.search || '').trim().toLowerCase();
    const statusKey = query.status || query.statusFilter || 'all';

    const cacheKey = `d2c:tech:jobs:${profile.id}:${tabKey}:${statusKey}:${page}:${limit}:${searchKey}`;

    if (this.redis) {
      try {
        const cached = await this.redis.get(cacheKey);
        if (cached) {
          return JSON.parse(cached);
        }
      } catch {}
    }

    const baseWhere: Prisma.D2cOemJobWhereInput = {
      assignedTechnicianId: profile.id,
      cancellationStatus: {
        notIn: [
          D2cCancellationStatus.APPROVED_CODE_AWAITED,
          D2cCancellationStatus.CODE_RECEIVED,
          D2cCancellationStatus.CRM_PENDING,
          D2cCancellationStatus.CRM_CONFIRMED,
        ],
      },
    };

    // 1. Fast metadata aggregation for dynamic tab counters across technician's entire portfolio
    const allMeta = await this.prisma.d2cOemJob.findMany({
      where: {
        assignedTechnicianId: profile.id,
      },
      select: {
        id: true,
        status: true,
        appointmentDate: true,
        cancellationStatus: true,
      },
    });

    const now = new Date();
    const todayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
    let todayCount = 0;
    let upcomingCount = 0;
    let completedCount = 0;
    let cancellationCount = 0;

    for (const r of allMeta) {
      if (r.cancellationStatus === D2cCancellationStatus.PENDING_APPROVAL) {
        cancellationCount++;
      }
      if (r.status === D2cJobStatus.COMPLETED) {
        completedCount++;
      } else {
        const isApprovedCancelled = (
          [
            D2cCancellationStatus.APPROVED_CODE_AWAITED,
            D2cCancellationStatus.CODE_RECEIVED,
            D2cCancellationStatus.CRM_PENDING,
            D2cCancellationStatus.CRM_CONFIRMED,
          ] as D2cCancellationStatus[]
        ).includes(r.cancellationStatus as D2cCancellationStatus);

        if (!isApprovedCancelled && r.cancellationStatus !== D2cCancellationStatus.PENDING_APPROVAL) {
          const appt = r.appointmentDate ? new Date(r.appointmentDate) : null;
          if (!appt || appt <= todayEnd) {
            todayCount++;
          } else {
            upcomingCount++;
          }
        }
      }
    }

    // 2. Build target query where condition based on segmented tab
    const where: Prisma.D2cOemJobWhereInput = { ...baseWhere };
    const andConditions: Prisma.D2cOemJobWhereInput[] = [];

    if (tabKey === 'today') {
      where.status = { not: D2cJobStatus.COMPLETED };
      where.appointmentDate = { lte: todayEnd };
      where.cancellationStatus = {
        notIn: [
          D2cCancellationStatus.PENDING_APPROVAL,
          D2cCancellationStatus.APPROVED_CODE_AWAITED,
          D2cCancellationStatus.CODE_RECEIVED,
          D2cCancellationStatus.CRM_PENDING,
          D2cCancellationStatus.CRM_CONFIRMED,
        ],
      };
    } else if (tabKey === 'upcoming') {
      where.status = { not: D2cJobStatus.COMPLETED };
      where.appointmentDate = {
        gt: todayEnd,
      };
      where.cancellationStatus = {
        notIn: [
          D2cCancellationStatus.PENDING_APPROVAL,
          D2cCancellationStatus.APPROVED_CODE_AWAITED,
          D2cCancellationStatus.CODE_RECEIVED,
          D2cCancellationStatus.CRM_PENDING,
          D2cCancellationStatus.CRM_CONFIRMED,
        ],
      };
    } else if (tabKey === 'completed') {
      where.status = D2cJobStatus.COMPLETED;
    } else if (tabKey === 'cancellation') {
      delete (where as any).cancellationStatus;
      where.cancellationStatus = D2cCancellationStatus.PENDING_APPROVAL;
    } else if (tabKey === 'active') {
      where.status = {
        in: [
          D2cJobStatus.ASSIGNED,
          D2cJobStatus.ACKNOWLEDGED,
          D2cJobStatus.ON_THE_WAY,
          D2cJobStatus.ARRIVED,
          D2cJobStatus.IN_PROGRESS,
        ],
      };
    } else if (tabKey === 'pending') {
      where.status = {
        in: [D2cJobStatus.ASSIGNED, D2cJobStatus.ACKNOWLEDGED],
      };
    }

    if (query.status) {
      where.status = query.status;
    } else if (query.statusFilter && query.statusFilter !== 'ALL') {
      where.status = query.statusFilter as D2cJobStatus;
    }

    if (query.search && query.search.trim()) {
      const q = query.search.trim();
      andConditions.push({
        OR: [
          { customerName: { contains: q, mode: 'insensitive' } },
          { jobTicketNumber: { contains: q, mode: 'insensitive' } },
          { inquiryCode: { contains: q, mode: 'insensitive' } },
          { serviceAddress: { contains: q, mode: 'insensitive' } },
          { customerPhone: { contains: q } },
          { applianceCategory: { contains: q, mode: 'insensitive' } },
        ],
      });
    }

    if (andConditions.length > 0) {
      where.AND = andConditions;
    }

    // 3. Lean batch pagination query (Notice: Omit heavy evidences join for fast sub-50ms execution!)
    const [total, jobs] = await Promise.all([
      this.prisma.d2cOemJob.count({ where }),
      this.prisma.d2cOemJob.findMany({
        where,
        skip,
        take: limit,
        orderBy: [
          { isHighPriority: 'desc' },
          { appointmentDate: 'asc' },
          { createdAt: 'desc' },
        ],
        include: {
          approvalRequests: {
            where: { status: D2cApprovalStatus.PENDING_REVIEW },
            orderBy: { submittedAt: 'desc' },
            select: {
              id: true,
              requestType: true,
              status: true,
              reason: true,
              technicianRemark: true,
              proposedDate: true,
              proposedTimeSlot: true,
            },
          },
        },
      }),
    ]);

    const formatted = await Promise.all(
      jobs.map((j) => this.formatJobForMobile(j)),
    );

    // Sort low-priority cancellation and transfer jobs to the bottom of the batch
    if (tabKey === 'today' || tabKey === 'upcoming') {
      formatted.sort((a, b) => {
        const aLow = Boolean(
          (a.cancellationStatus &&
            a.cancellationStatus !== 'NONE' &&
            a.cancellationStatus !== 'REJECTED') ||
            a.isTransferring,
        );
        const bLow = Boolean(
          (b.cancellationStatus &&
            b.cancellationStatus !== 'NONE' &&
            b.cancellationStatus !== 'REJECTED') ||
            b.isTransferring,
        );
        if (aLow && !bLow) return 1;
        if (!aLow && bLow) return -1;
        return 0;
      });
    }

    const responsePayload = {
      success: true,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
        hasMore: skip + jobs.length < total,
        counts: {
          today: todayCount,
          upcoming: upcomingCount,
          completed: completedCount,
          cancellation: cancellationCount,
        },
      },
      data: formatted,
    };

    if (this.redis) {
      try {
        await this.redis.set(cacheKey, JSON.stringify(responsePayload), 20);
      } catch {}
    }

    return responsePayload;
  }

  /**
   * 2. Get single job details.
   */
  async getJobById(userId: string, jobId: string) {
    const profile = await this.getTechnicianProfile(userId);

    const cacheKey = `d2c:tech:job:${profile.id}:${jobId}`;
    if (this.redis) {
      try {
        const cached = await this.redis.get(cacheKey);
        if (cached) {
          return JSON.parse(cached);
        }
      } catch {}
    }

    const job = await this.prisma.d2cOemJob.findUnique({
      where: { id: jobId },
      include: {
        evidences: {
          orderBy: { uploadedAt: 'desc' },
        },
        approvalRequests: {
          where: { status: D2cApprovalStatus.PENDING_REVIEW },
          orderBy: { submittedAt: 'desc' },
        },
      },
    });

    if (!job) {
      throw new NotFoundException(`OEM Service Job "${jobId}" not found.`);
    }

    if (job.assignedTechnicianId !== profile.id) {
      // Authoritatively verify if technician was previously assigned to this job
      const pastAssignment = await this.prisma.d2cJobAssignment.findFirst({
        where: { jobId, technicianId: profile.id },
      });

      if (!pastAssignment) {
        throw new ForbiddenException(
          'This ticket is not assigned to your queue.',
        );
      }
    }

    const payload = {
      success: true,
      data: await this.formatJobForMobile(job, profile.id),
    };

    if (this.redis) {
      try {
        await this.redis.set(cacheKey, JSON.stringify(payload), 15);
      } catch {}
    }

    return payload;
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
    if (job.status === D2cJobStatus.COMPLETED || job.status === D2cJobStatus.CANCELLED) {
      throw new BadRequestException('Cannot acknowledge a completed or cancelled service ticket.');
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
    await this.invalidateD2cCache();

    // Broadcast live acknowledgment to Operations Admin Console
    try {
      this.realtimeService?.emitToD2cAdmins('d2c:admin:job:acknowledged', {
        jobId: job.id,
        jobTicketNumber: job.jobTicketNumber,
        inquiryCode: job.inquiryCode,
        technicianId: profile.id,
        technicianName: profile.fullName,
        status: D2cJobStatus.ACKNOWLEDGED,
        acknowledgedAt: updated.acknowledgedAt,
      });
      this.realtimeService?.emitToD2cTechnician(
        profile.id,
        'd2c:job:updated',
        {
          jobId: job.id,
          status: D2cJobStatus.ACKNOWLEDGED,
          acknowledgedAt: updated.acknowledgedAt,
        },
        profile.userId,
      );
    } catch (e: any) {
      this.logger.warn(`Failed to emit job acknowledgment socket event: ${e?.message}`);
    }
    return {
      success: true,
      message: 'Job ticket acknowledged successfully.',
      data: await this.formatJobForMobile(updated),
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
    if (job.status === D2cJobStatus.COMPLETED || job.status === D2cJobStatus.CANCELLED) {
      throw new BadRequestException('Cannot start a completed or cancelled service ticket.');
    }

    const updated = await this.prisma.d2cOemJob.update({
      where: { id: jobId },
      data: {
        status: D2cJobStatus.IN_PROGRESS,
        startedAt: new Date(),
        ...(job.acknowledgedAt ? {} : { acknowledgedAt: new Date() }),
      },
      include: { evidences: true },
    });

    this.logger.log(`Job ${job.jobTicketNumber} started by technician ${profile.id}`);
    await this.invalidateD2cCache();

    // Broadcast live technician arrival & job start to Operations Admin Console
    try {
      this.realtimeService?.emitToD2cAdmins('d2c:admin:job:started', {
        jobId: job.id,
        jobTicketNumber: job.jobTicketNumber,
        inquiryCode: job.inquiryCode,
        technicianId: profile.id,
        technicianName: profile.fullName,
        status: D2cJobStatus.IN_PROGRESS,
        startedAt: updated.startedAt,
      });
      this.realtimeService?.emitToD2cTechnician(
        profile.id,
        'd2c:job:updated',
        {
          jobId: job.id,
          status: D2cJobStatus.IN_PROGRESS,
          startedAt: updated.startedAt,
        },
        profile.userId,
      );
    } catch (e: any) {
      this.logger.warn(`Failed to emit job start socket event: ${e?.message}`);
    }
    return {
      success: true,
      message: 'Service marked in-progress.',
      data: await this.formatJobForMobile(updated),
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
    if (job.status === D2cJobStatus.COMPLETED || job.status === D2cJobStatus.CANCELLED) {
      throw new BadRequestException('Cannot upload evidence to a completed or cancelled service ticket.');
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
    const objectKey = `d2c/jobs/${job.id}/evidence/${upperType}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${ext}`;

    const existingEvidences = await this.prisma.d2cJobEvidence.findMany({
      where: {
        jobId: job.id,
        type: upperType,
      },
      select: { objectKey: true, fileUrl: true },
    });

    const storedRef = await this.storageProvider.upload({
      key: objectKey,
      buffer: fileData.buffer,
      mimeType: fileData.mimetype,
      isPrivate: true,
      metadata: {
        checksumSha256,
        jobId: job.id,
        evidenceType: upperType,
      },
    });

    let evidence: any;
    try {
      // Enforce strict 1 document per category atomically
      evidence = await this.prisma.$transaction(async (tx) => {
        await tx.d2cJobEvidence.deleteMany({
          where: {
            jobId: job.id,
            type: upperType,
          },
        });

        return tx.d2cJobEvidence.create({
          data: {
            jobId: job.id,
            type: upperType,
            fileUrl: storedRef,
            objectKey,
            checksumSha256,
            mimeType: fileData.mimetype,
            fileSize: fileData.buffer.length,
          },
        });
      });
    } catch (err) {
      await this.storageProvider.delete(objectKey).catch((cleanupErr: any) => {
        this.logger.warn(
          `Failed to cleanup orphan D2C evidence object ${objectKey}: ${cleanupErr?.message}`,
        );
      });
      throw err;
    }

    const oldKeys = new Set(
      existingEvidences
        .map((item) => extractCanonicalKey(item.objectKey || item.fileUrl))
        .filter((k): k is string => Boolean(k) && k !== objectKey),
    );
    for (const oldKey of oldKeys) {
      await this.storageProvider.delete(oldKey).catch((err: any) => {
        this.logger.warn(
          `Failed to retire superseded D2C evidence object ${oldKey}: ${err?.message}`,
        );
      });
    }

    const resolvedUrl =
      (await resolveStoredMediaUrl(this.storageProvider, objectKey, 7200)) ||
      storedRef;

    this.logger.log(
      `Job evidence uploaded: jobId=${job.id}, type=${upperType}, checksum=${checksumSha256.slice(0, 8)}...`,
    );

    await this.invalidateD2cCache();

    // Broadcast evidence upload event to Admin Console
    try {
      this.realtimeService?.emitToD2cAdmins('d2c:admin:job:evidence_uploaded', {
        jobId: job.id,
        jobTicketNumber: job.jobTicketNumber,
        technicianId: profile.id,
        evidenceId: evidence.id,
        evidenceType: upperType,
        fileUrl: resolvedUrl,
      });
    } catch (e: any) {
      this.logger.warn(`Failed to emit evidence upload socket event: ${e?.message}`);
    }

    return {
      success: true,
      message: 'Evidence document uploaded successfully.',
      data: {
        id: evidence.id,
        url: resolvedUrl,
        label: evidence.type,
        checksum: evidence.checksumSha256,
        uploadedAt: evidence.uploadedAt.toISOString(),
      },
    };
  }

  /**
   * Delete all evidence attachments from a job ticket (Clear All).
   */
  async clearAllEvidence(userId: string, jobId: string) {
    const profile = await this.getTechnicianProfile(userId);

    const job = await this.prisma.d2cOemJob.findUnique({
      where: { id: jobId },
    });

    if (!job) throw new NotFoundException(`Job "${jobId}" not found.`);
    if (job.assignedTechnicianId !== profile.id) {
      throw new ForbiddenException('You are not assigned to this job.');
    }
    if (job.status === D2cJobStatus.COMPLETED || job.status === D2cJobStatus.CANCELLED) {
      throw new BadRequestException('Cannot clear evidence from a completed or cancelled service ticket.');
    }

    const existing = await this.prisma.d2cJobEvidence.findMany({
      where: { jobId: job.id },
      select: { objectKey: true, fileUrl: true },
    });

    const result = await this.prisma.d2cJobEvidence.deleteMany({
      where: { jobId: job.id },
    });

    for (const item of existing) {
      const key = extractCanonicalKey(item.objectKey || item.fileUrl);
      if (key) {
        await this.storageProvider.delete(key).catch((err: any) => {
          this.logger.warn(`Failed to delete D2C evidence object ${key}: ${err?.message}`);
        });
      }
    }

    this.logger.log(`Cleared ${result.count} evidence attachments from job ${job.id}`);
    await this.invalidateD2cCache();

    return {
      success: true,
      message: 'All evidence attachments have been cleared.',
      count: result.count,
    };
  }

  /**
   * Delete a single evidence attachment by ID.
   */
  async deleteEvidence(userId: string, jobId: string, evidenceId: string) {
    const profile = await this.getTechnicianProfile(userId);

    const job = await this.prisma.d2cOemJob.findUnique({
      where: { id: jobId },
    });

    if (!job) throw new NotFoundException(`Job "${jobId}" not found.`);
    if (job.assignedTechnicianId !== profile.id) {
      throw new ForbiddenException('You are not assigned to this job.');
    }
    if (job.status === D2cJobStatus.COMPLETED || job.status === D2cJobStatus.CANCELLED) {
      throw new BadRequestException('Cannot delete evidence from a completed or cancelled service ticket.');
    }

    const existing = await this.prisma.d2cJobEvidence.findMany({
      where: { id: evidenceId, jobId: job.id },
      select: { objectKey: true, fileUrl: true },
    });

    await this.prisma.d2cJobEvidence.deleteMany({
      where: { id: evidenceId, jobId: job.id },
    });

    for (const item of existing) {
      const key = extractCanonicalKey(item.objectKey || item.fileUrl);
      if (key) {
        await this.storageProvider.delete(key).catch((err: any) => {
          this.logger.warn(`Failed to delete D2C evidence object ${key}: ${err?.message}`);
        });
      }
    }

    this.logger.log(`Deleted evidence ${evidenceId} from job ${job.id}`);
    await this.invalidateD2cCache();

    return {
      success: true,
      message: 'Evidence attachment removed.',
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
    if (job.status === D2cJobStatus.COMPLETED || job.status === D2cJobStatus.CANCELLED) {
      throw new BadRequestException('Cannot reschedule a completed or cancelled service ticket.');
    }

    const existingPending = await this.prisma.d2cApprovalRequest.findFirst({
      where: {
        jobId,
        requestType: D2cApprovalRequestType.NEXT_DAY_APPOINTMENT,
        status: D2cApprovalStatus.PENDING_REVIEW,
      },
    });
    if (existingPending) {
      throw new BadRequestException('A reschedule request is already awaiting admin review for this ticket.');
    }

    const parsedDate = new Date(dto.newDate);
    const appointmentDateObj = isNaN(parsedDate.getTime()) ? new Date() : parsedDate;

    const result = await this.prisma.$transaction(async (tx) => {
      // Enterprise Governance: Technician creates approval request without modifying actual job schedule
      const req = await tx.d2cApprovalRequest.create({
        data: {
          jobId,
          technicianId: profile.id,
          requestType: D2cApprovalRequestType.NEXT_DAY_APPOINTMENT,
          technicianRemark: dto.remarks?.trim() || dto.reason,
          reason: dto.reason,
          proposedDate: appointmentDateObj,
          proposedTimeSlot: dto.newTimeSlot,
          status: D2cApprovalStatus.PENDING_REVIEW,
          attachments: {
            ...(dto.attachments && typeof dto.attachments === 'object' ? (dto.attachments as any) : {}),
            originalAppointmentDate: job.appointmentDate ? job.appointmentDate.toISOString() : null,
            originalTimeSlot: job.timeSlot,
            originalStatus: job.status,
          },
        },
      });

      await tx.d2cJobAuditLog.create({
        data: {
          jobId,
          inquiryCodeSnapshot: job.inquiryCode || job.jobTicketNumber,
          actorId: profile.id,
          actorRole: 'D2C_TECHNICIAN',
          action: 'RESCHEDULE_REQUESTED',
          reason: `Technician submitted reschedule request to ${dto.newDate} (${dto.newTimeSlot}): ${dto.reason}`,
          source: 'TECHNICIAN_APP',
          beforeState: {
            appointmentDate: job.appointmentDate,
            timeSlot: job.timeSlot,
            status: job.status,
          },
          afterState: {
            requestId: req.id,
            proposedDate: appointmentDateObj,
            proposedTimeSlot: dto.newTimeSlot,
            reason: dto.reason,
            remarks: dto.remarks,
            status: 'PENDING_REVIEW',
          },
        },
      });

      return tx.d2cOemJob.findUnique({
        where: { id: jobId },
        include: {
          evidences: true,
          approvalRequests: {
            where: { status: D2cApprovalStatus.PENDING_REVIEW },
            orderBy: { submittedAt: 'desc' },
          },
        },
      });
    });

    await this.invalidateD2cCache();

    this.logger.log(`Job ${job.jobTicketNumber} reschedule requested for ${dto.newDate} (${dto.newTimeSlot})`);

    // Broadcast reschedule request to Operations Admin Console
    try {
      this.realtimeService?.emitToD2cAdmins('d2c:admin:job:request_submitted', {
        requestId: result?.approvalRequests?.[0]?.id,
        jobId: job.id,
        jobTicketNumber: job.jobTicketNumber,
        inquiryCode: job.inquiryCode,
        technicianId: profile.id,
        technicianName: profile.fullName,
        requestType: D2cApprovalRequestType.NEXT_DAY_APPOINTMENT,
        proposedDate: dto.newDate,
        proposedTimeSlot: dto.newTimeSlot,
        reason: dto.reason,
      });
      this.realtimeService?.emitToD2cTechnician(
        profile.id,
        'd2c:job:updated',
        {
          jobId: job.id,
          status: job.status,
          isRescheduling: true,
          rescheduleStatus: 'PENDING_APPROVAL',
          rescheduleReason: dto.reason,
          proposedAppointmentDate: appointmentDateObj.toISOString(),
          proposedTimeSlot: dto.newTimeSlot,
        },
        profile.userId,
      );
    } catch (e: any) {
      this.logger.warn(`Failed to emit reschedule socket event: ${e?.message}`);
    }
    return {
      success: true,
      message: 'Reschedule request submitted successfully. Awaiting approval from Operations Desk.',
      data: await this.formatJobForMobile(result, profile.id),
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
    if (job.status === D2cJobStatus.COMPLETED) {
      throw new BadRequestException('This service ticket is already completed.');
    }
    if (job.status === D2cJobStatus.CANCELLED) {
      throw new BadRequestException('Cannot complete a cancelled service ticket.');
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

    await this.invalidateD2cCache();

    // Broadcast job completion to Operations Admin Console
    try {
      this.realtimeService?.emitToD2cAdmins('d2c:admin:job:completed', {
        jobId: job.id,
        jobTicketNumber: job.jobTicketNumber,
        inquiryCode: job.inquiryCode,
        technicianId: profile.id,
        technicianName: profile.fullName,
        status: D2cJobStatus.COMPLETED,
        completedAt: updated.completedAt,
        completionOutcome: updated.completionOutcome,
        crmSyncStatus: updated.crmSyncStatus,
      });
      this.realtimeService?.emitToD2cTechnician(
        profile.id,
        'd2c:job:updated',
        {
          jobId: job.id,
          status: D2cJobStatus.COMPLETED,
          completedAt: updated.completedAt,
        },
        profile.userId,
      );
    } catch (e: any) {
      this.logger.warn(`Failed to emit job completion socket event: ${e?.message}`);
    }

    return {
      success: true,
      message: 'Job completed successfully and submitted to Admin CRM Audit queue.',
      data: await this.formatJobForMobile(updated),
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
    if (job.status === D2cJobStatus.COMPLETED || job.status === D2cJobStatus.CANCELLED) {
      throw new BadRequestException('Cannot update model number on a completed or cancelled service ticket.');
    }

    const updated = await this.prisma.d2cOemJob.update({
      where: { id: jobId },
      data: {
        verifiedModel: dto.modelNumber.trim(),
        modelNumber: dto.modelNumber.trim(),
      },
      include: { evidences: true },
    });

    await this.invalidateD2cCache();

    return {
      success: true,
      message: 'Appliance model number updated successfully.',
      data: await this.formatJobForMobile(updated),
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
    if (job.status === D2cJobStatus.COMPLETED || job.status === D2cJobStatus.CANCELLED) {
      throw new BadRequestException(
        'Operational requests (cancellation/transfer) cannot be submitted for a closed or completed service ticket.',
      );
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
          technicianRemark: dto.technicianRemark?.trim() || dto.reason?.trim() || 'No technician remarks provided',
          reason: dto.reason?.trim() || null,
          proposedDate: dto.proposedDate ? (!isNaN(new Date(dto.proposedDate).getTime()) ? new Date(dto.proposedDate) : null) : null,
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

    // Broadcast approval request submission to Operations Admin Console
    try {
      this.realtimeService?.emitToD2cAdmins('d2c:admin:job:request_submitted', {
        requestId: req.id,
        jobId: job.id,
        jobTicketNumber: job.jobTicketNumber,
        inquiryCode: job.inquiryCode,
        technicianId: profile.id,
        technicianName: profile.fullName,
        requestType: resolvedType,
        reason: dto.reason || dto.technicianRemark,
      });
    } catch (e: any) {
      this.logger.warn(`Failed to emit request submission socket event: ${e?.message}`);
    }

    return {
      success: true,
      message: 'Request submitted successfully to operations review queue.',
      data: req,
    };
  }

  /**
   * Get operational notifications specifically for D2C technician.
   * Strictly filters out standard customer bookings and only returns D2C OEM job updates.
   */
  async getNotifications(userId: string) {
    const profile = await this.getTechnicianProfile(userId);
    const all = await this.prisma.notification.findMany({
      where: { recipientId: userId },
      orderBy: { createdAt: 'desc' },
      take: 80,
    });

    const jobIds = all
      .map((n) => (n.metadata as any)?.jobId || n.bookingId)
      .filter(Boolean) as string[];

    const jobs = await this.prisma.d2cOemJob.findMany({
      where: { id: { in: jobIds } },
      select: {
        id: true,
        status: true,
        cancellationStatus: true,
        assignedTechnicianId: true,
        jobTicketNumber: true,
        customerName: true,
        appointmentDate: true,
        timeSlot: true,
        completionOutcome: true,
      },
    });
    const jobMap = new Map(jobs.map((j) => [j.id, j]));
    const d2cJobIdSet = new Set(jobs.map((j) => j.id));

    const obsoleteNotificationIds: string[] = [];

    const filtered = all.filter((n) => {
      // Strictly ignore regular B2C customer booking dispatch notices
      if (
        n.type === 'booking:incoming' ||
        n.type === 'BOOKING_ASSIGNED' ||
        n.type === 'BOOKING_RESCHEDULED' ||
        n.type === 'BOOKING_CANCELLED'
      ) {
        return false;
      }

      const meta = n.metadata as any;
      const refJobId = meta?.jobId || n.bookingId;
      const job = refJobId ? jobMap.get(refJobId) : null;

      // Enterprise Filter: Remove obsolete assignment notifications for jobs that are cancelled or transferred away
      const isAssignmentNotice =
        n.type === 'D2C_JOB_ASSIGNED' ||
        n.type === 'JOB_ASSIGNED' ||
        (n.title && n.title.startsWith('New OEM Ticket'));

      if (isAssignmentNotice && job) {
        const isCancelled =
          Boolean(job.cancellationStatus && job.cancellationStatus !== D2cCancellationStatus.NONE) ||
          job.status === D2cJobStatus.CANCELLED;
        const isTransferredAway = job.assignedTechnicianId !== profile.id;

        if (isCancelled || isTransferredAway) {
          obsoleteNotificationIds.push(n.id);
          return false;
        }
      }

      if (meta?.isD2c === true) return true;
      if (n.type?.startsWith('D2C_') || n.type?.startsWith('KYC_')) return true;
      if (meta?.jobId && d2cJobIdSet.has(meta.jobId)) return true;
      if (n.bookingId && d2cJobIdSet.has(n.bookingId)) return true;

      return false;
    });

    // Delete obsolete notifications from database
    if (obsoleteNotificationIds.length > 0) {
      this.prisma.notification
        .deleteMany({
          where: { id: { in: obsoleteNotificationIds } },
        })
        .catch((err) =>
          this.logger.warn(`Failed to clean obsolete notifications: ${err?.message}`),
        );
    }

    // Enrich notifications with live job data
    return filtered.map((n) => {
      const meta = (n.metadata as any) || {};
      const refJobId = meta?.jobId || n.bookingId;
      const job = refJobId ? jobMap.get(refJobId) : null;
      return {
        ...n,
        metadata: {
          ...meta,
          jobStatus: job?.status || meta.jobStatus,
          jobCancellationStatus: job?.cancellationStatus || meta.jobCancellationStatus,
          isAssignedToMe: job ? job.assignedTechnicianId === profile.id : true,
          completionOutcome: job?.completionOutcome,
          appointmentDate: job?.appointmentDate ? job.appointmentDate.toISOString() : meta.appointmentDate,
          timeSlot: job?.timeSlot || meta.timeSlot,
          jobTicketNumber: job?.jobTicketNumber || meta.jobTicketNumber,
          customerName: job?.customerName || meta.customerName,
        },
      };
    });
  }

  /**
   * Mark a single D2C notification as read.
   */
  async markNotificationRead(userId: string, notificationId: string) {
    const notification = await this.prisma.notification.findUnique({
      where: { id: notificationId },
    });

    if (!notification || notification.recipientId !== userId) {
      throw new BadRequestException('Notification not found.');
    }

    return this.prisma.notification.update({
      where: { id: notificationId },
      data: { isRead: true },
    });
  }

  /**
   * Mark all D2C notifications as read for authenticated technician.
   */
  async markAllNotificationsRead(userId: string) {
    const notifs = await this.getNotifications(userId);
    const notifIds = notifs.map((n) => n.id);

    if (notifIds.length > 0) {
      await this.prisma.notification.updateMany({
        where: { id: { in: notifIds } },
        data: { isRead: true },
      });
    }

    return { success: true, count: notifIds.length };
  }
}


