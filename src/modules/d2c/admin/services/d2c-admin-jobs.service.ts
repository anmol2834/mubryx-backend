import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../../../prisma/prisma.service';
import { RealtimeService } from '../../../../realtime/services/realtime.service';
import { RedisService } from '../../../../infrastructure/redis/redis.service';
import {
  STORAGE_PROVIDER,
  StorageProvider,
} from '../../../../infrastructure/storage/storage.provider';
import {
  extractCanonicalKey,
  resolveStoredMediaUrl,
} from '../../../../infrastructure/storage/media-key.util';
import { NotificationsService } from '../../../notifications/notifications.service';
import {
  D2cApprovalRequestType,
  D2cApprovalStatus,
  D2cAssignmentStatus,
  D2cCancellationStatus,
  D2cCity,
  D2cCrmSyncStatus,
  D2cJobStatus,
  D2cOnboardingStatus,
  Prisma,
} from '../../../../generated/prisma/client';
import {
  D2cAdminJobsQueryDto,
  D2cAdminTechniciansQueryDto,
  D2cApprovalRequestsQueryDto,
  D2cApproveRequestDto,
  D2cAssignJobDto,
  D2cAuditLogsQueryDto,
  D2cCancellationsQueryDto,
  D2cConfirmCrmCancellationDto,
  D2cCreateOemJobDto,
  D2cMarkCodeReceivedDto,
  D2cReassignJobDto,
  D2cUnassignJobDto,
  D2cDeleteJobDto,
  D2cRejectRequestDto,
  D2cRevokeCancellationDto,
  D2cUpdateJobDetailsDto,
  D2cUpdatePriorityDto,
  D2cUpdateTechnicianStatusDto,
} from '../dto/d2c-admin-job.dto';

const ALLOWED_CITIES_MAP: Record<string, D2cCity> = {
  AHMEDABAD: D2cCity.AHMEDABAD,
  GANDHINAGAR: D2cCity.GANDHINAGAR,
  MUMBAI: D2cCity.MUMBAI,
  CHENNAI: D2cCity.CHENNAI,
};

export function normalizeInquiryCode(raw: string): string {
  if (!raw) return '';
  return raw.trim().toUpperCase().replace(/\s+/g, '');
}

export function sanitizeFilename(name: string): string {
  return name.trim().replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_');
}

/**
 * Standardized Document Filename Formatter:
 * - Bill / Invoice: <customername>_bill.<ext>
 * - Model Plate:    <customername>_model.<ext>
 * - Happy Code:     <customername>_happycode.<ext>
 * - Demo:           <customername>_demo.<ext>
 */
export function formatStandardDocumentFilename(
  customerName: string,
  typeOrDoc: string,
  ext: string = 'jpg',
): string {
  const safeCustomer = (customerName || 'customer')
    .trim()
    .replace(/\s+/g, '_')
    .replace(/[^a-zA-Z0-9_-]/g, '');

  const upper = (typeOrDoc || '').toUpperCase();
  let suffix = 'document';

  if (
    upper === 'JOB_SHEET_DOCUMENT' ||
    upper.includes('BILL') ||
    upper.includes('INVOICE') ||
    upper.includes('SHEET')
  ) {
    suffix = 'bill';
  } else if (
    upper === 'NAMEPLATE_SCAN' ||
    upper.includes('MODEL') ||
    upper.includes('PLATE') ||
    upper.includes('BARCODE')
  ) {
    suffix = 'model';
  } else if (
    upper === 'PRE_INSPECTION_PHOTO' ||
    upper.includes('HAPPY') ||
    upper.includes('CODE') ||
    upper.includes('INSPECTION') ||
    upper.includes('PRE')
  ) {
    suffix = 'happycode';
  } else if (
    upper === 'POST_REPAIR_PHOTO' ||
    upper.includes('DEMO') ||
    upper.includes('WORKING') ||
    upper.includes('REPAIR') ||
    upper.includes('POST')
  ) {
    suffix = 'demo';
  } else {
    suffix = typeOrDoc.toLowerCase().replace(/[^a-z0-9_-]/g, '_');
  }

  const cleanExt = ext.replace(/^\./, '').toLowerCase() || 'jpg';
  return `${safeCustomer}_${suffix}.${cleanExt}`;
}

@Injectable()
export class D2cAdminJobsService {
  private readonly logger = new Logger(D2cAdminJobsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtimeService: RealtimeService,
    @Optional() private readonly redis?: RedisService,
    @Optional() private readonly notificationsService?: NotificationsService,
    @Optional()
    @Inject(STORAGE_PROVIDER)
    private readonly storageProvider?: StorageProvider,
  ) {}

  private async resolveJobMediaUrls<T extends Record<string, any>>(
    job: T,
  ): Promise<T> {
    const [documents, evidences] = await Promise.all([
      Array.isArray(job.documents)
        ? Promise.all(
            job.documents.map(async (doc) => ({
              ...doc,
              fileUrl:
                (await resolveStoredMediaUrl(
                  this.storageProvider,
                  doc.objectKey || doc.fileUrl,
                  7200,
                )) || doc.fileUrl,
            })),
          )
        : Promise.resolve(job.documents),
      Array.isArray(job.evidences)
        ? Promise.all(
            job.evidences.map(async (ev) => ({
              ...ev,
              fileUrl:
                (await resolveStoredMediaUrl(
                  this.storageProvider,
                  ev.objectKey || ev.fileUrl,
                  7200,
                )) || ev.fileUrl,
            })),
          )
        : Promise.resolve(job.evidences),
    ]);

    return {
      ...job,
      ...(documents !== undefined ? { documents } : {}),
      ...(evidences !== undefined ? { evidences } : {}),
    };
  }

  private async resolveD2cTechnicianUrls<
    T extends {
      profilePhotoUrl?: string | null;
      aadhaarPhotoUrl?: string | null;
      drivingLicenseUrl?: string | null;
    },
  >(tech: T): Promise<T> {
    const [profilePhotoUrl, aadhaarPhotoUrl, drivingLicenseUrl] = await Promise.all([
      resolveStoredMediaUrl(this.storageProvider, tech.profilePhotoUrl, 7200),
      resolveStoredMediaUrl(this.storageProvider, tech.aadhaarPhotoUrl, 7200),
      resolveStoredMediaUrl(this.storageProvider, tech.drivingLicenseUrl, 7200),
    ]);

    return {
      ...tech,
      profilePhotoUrl,
      aadhaarPhotoUrl,
      drivingLicenseUrl,
    };
  }

  /**
   * Enterprise Cache Invalidation:
   * Evicts metrics and workspace batch cache in Redis upon any state mutation.
   */
  async invalidateD2cCache(): Promise<void> {
    if (!this.redis) return;
    try {
      await this.redis.del('d2c:admin:metrics');
      await this.redis.delByPattern('d2c:admin:batch*');
      await this.redis.delByPattern('d2c:tech:jobs:*');
      await this.redis.delByPattern('d2c:tech:profile:*');
    } catch (e: any) {
      this.logger.debug(`Cache invalidation notice: ${e?.message}`);
    }
  }

  /**
   * Helper: Generate unique, collision-proof, human-readable ticket number.
   * Queries existing ticket numbers to find the highest sequence and ensures uniqueness.
   * e.g. MBX-LG-2026-00101
   */
  private async generateTicketNumber(brandName: string): Promise<string> {
    const brandClean =
      brandName.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4) || 'OEM';
    const year = new Date().getFullYear();
    const prefix = `MBX-${brandClean}-${year}-`;

    // Find the latest ticket number with this prefix
    const latestJob = await this.prisma.d2cOemJob.findFirst({
      where: {
        jobTicketNumber: { startsWith: prefix },
      },
      orderBy: {
        jobTicketNumber: 'desc',
      },
      select: { jobTicketNumber: true },
    });

    let nextSeq = 1;
    if (latestJob?.jobTicketNumber) {
      const parts = latestJob.jobTicketNumber.split('-');
      const lastSeqStr = parts[parts.length - 1];
      const parsed = parseInt(lastSeqStr, 10);
      if (!isNaN(parsed) && parsed >= 1) {
        nextSeq = parsed + 1;
      }
    }

    // Guard against any collision with while loop check
    let candidate = `${prefix}${String(nextSeq).padStart(5, '0')}`;
    let collision = await this.prisma.d2cOemJob.findUnique({
      where: { jobTicketNumber: candidate },
      select: { id: true },
    });

    while (collision) {
      nextSeq += 1;
      candidate = `${prefix}${String(nextSeq).padStart(5, '0')}`;
      collision = await this.prisma.d2cOemJob.findUnique({
        where: { jobTicketNumber: candidate },
        select: { id: true },
      });
    }

    return candidate;
  }

  /**
   * 0. Inline duplicate pre-check for admin form debouncing.
   */
  async checkInquiryCode(rawCode: string) {
    const canonical = normalizeInquiryCode(rawCode);
    if (!canonical) {
      return { exists: false, canonical: '' };
    }

    const existing = await this.prisma.d2cOemJob.findUnique({
      where: { canonicalInquiryCode: canonical },
      select: {
        id: true,
        inquiryCode: true,
        canonicalInquiryCode: true,
        jobTicketNumber: true,
        brandName: true,
        customerName: true,
        status: true,
        createdAt: true,
      },
    });

    return {
      exists: Boolean(existing),
      canonical,
      job: existing || null,
    };
  }

  /**
   * 1. Register D2C Job from external CRM.
   * Enforces canonical uniqueness, pre-check, atomic transaction, and audit log.
   */
  async createJob(dto: D2cCreateOemJobDto, adminId?: string) {
    // 1. Canonical Inquiry Code Normalization
    const canonical = normalizeInquiryCode(dto.inquiryCode);
    if (!canonical) {
      throw new BadRequestException('Inquiry code cannot be empty.');
    }

    // 2. Server-side duplicate pre-check
    const existing = await this.prisma.d2cOemJob.findUnique({
      where: { canonicalInquiryCode: canonical },
    });

    if (existing) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: 'This inquiry code is already registered.',
        existingJobId: existing.id,
        inquiryCode: existing.inquiryCode || canonical,
      });
    }

    // 3. Validate City restriction
    const cityKey = dto.city.trim().toUpperCase().replace(/\s+/g, '');
    const resolvedCity = ALLOWED_CITIES_MAP[cityKey];
    if (!resolvedCity) {
      throw new BadRequestException(
        `Invalid operational city "${dto.city}". Mubryx D2C operations are restricted to: Ahmedabad, Gandhinagar, Mumbai, and Chennai.`,
      );
    }

    // 4. Validate Brand Name
    const cleanBrand = (dto.brandName?.trim() || 'LG').toUpperCase();
    const ticketNumber = await this.generateTicketNumber(cleanBrand);

    // 5. Check technician eligibility if immediate assignment requested
    let assignedTech: any = null;
    let initialStatus: D2cJobStatus = D2cJobStatus.PENDING_ASSIGNMENT;
    let assignedAt: Date | null = null;

    if (dto.assignedTechnicianId) {
      const tech = await this.prisma.d2cTechnicianProfile.findUnique({
        where: { id: dto.assignedTechnicianId },
        include: { user: true },
      });
      if (!tech) {
        throw new NotFoundException(
          `Technician with ID "${dto.assignedTechnicianId}" not found.`,
        );
      }
      if (
        tech.onboardingStatus !== D2cOnboardingStatus.APPROVED &&
        tech.onboardingStatus !== D2cOnboardingStatus.UNDER_REVIEW &&
        tech.onboardingStatus !== D2cOnboardingStatus.SUBMITTED
      ) {
        throw new BadRequestException(
          `Cannot assign job to technician "${tech.fullName || tech.id}". Onboarding status is "${tech.onboardingStatus}".`,
        );
      }
      assignedTech = tech;
      initialStatus = D2cJobStatus.ASSIGNED;
      assignedAt = new Date();
    }

    // 6. Execute atomic transaction (Job + Assignment History + Audit Log)
    try {
      const result = await this.prisma.$transaction(async (tx) => {
        const job = await tx.d2cOemJob.create({
          data: {
            jobTicketNumber: ticketNumber,
            inquiryCode: dto.inquiryCode.trim(),
            canonicalInquiryCode: canonical,
            brandName: cleanBrand,
            customerName: dto.customerName.trim(),
            customerPhone: dto.customerPhone.trim(),
            alternatePhone: dto.alternatePhone?.trim() || null,
            serviceAddress: dto.serviceAddress.trim(),
            city: resolvedCity,
            pinCode: dto.pinCode?.trim() || null,
            applianceCategory: dto.applianceCategory.trim(),
            modelNumber: dto.modelNumber?.trim() || null,
            serialNumber: dto.serialNumber?.trim() || null,
            warrantyType: dto.warrantyType?.trim() || 'IN_WARRANTY',
            reportedFault: dto.reportedFault?.trim() || null,
            appointmentDate: new Date(dto.appointmentDate),
            timeSlot: dto.timeSlot.trim(),
            adminRemarks: dto.adminRemarks?.trim() || null,
            initialRemark: dto.initialRemark?.trim() || null,
            isHighPriority: Boolean(dto.isHighPriority),
            priorityReason: dto.priorityReason?.trim() || null,
            priorityChangedAt: dto.isHighPriority ? new Date() : null,
            priorityChangedBy: dto.isHighPriority ? (adminId || 'ADMIN') : null,
            status: initialStatus,
            assignedTechnicianId: assignedTech ? assignedTech.id : null,
            assignedAt,
            crmSyncStatus: D2cCrmSyncStatus.PENDING_SYNC,
          },
          include: {
            assignedTechnician: {
              select: {
                id: true,
                fullName: true,
                alternatePhone: true,
                isOnline: true,
                operatingCity: true,
                user: { select: { phone: true } },
              },
            },
          },
        });

        // If assigned, create active assignment record and approve technician if in review
        if (assignedTech) {
          if (
            assignedTech.onboardingStatus === D2cOnboardingStatus.UNDER_REVIEW ||
            assignedTech.onboardingStatus === D2cOnboardingStatus.SUBMITTED
          ) {
            await tx.d2cTechnicianProfile.update({
              where: { id: assignedTech.id },
              data: {
                onboardingStatus: D2cOnboardingStatus.APPROVED,
                approvedAt: new Date(),
                approvedByAdminId: adminId || 'ADMIN',
              },
            });
          }

          await tx.d2cJobAssignment.create({
            data: {
              jobId: job.id,
              technicianId: assignedTech.id,
              assignedBy: adminId || 'ADMIN',
              reason: 'Initial assignment upon job registration',
              status: D2cAssignmentStatus.ACTIVE,
              assignedAt: new Date(),
            },
          });
        }

        // Create immutable audit log
        await tx.d2cJobAuditLog.create({
          data: {
            jobId: job.id,
            inquiryCodeSnapshot: dto.inquiryCode.trim(),
            actorId: adminId || 'ADMIN',
            actorRole: 'ADMIN',
            action: 'JOB_REGISTERED',
            reason: 'Manual D2C inquiry registration from external CRM',
            source: 'ADMIN_WEB',
            beforeState: Prisma.JsonNull,
            afterState: {
              inquiryCode: job.inquiryCode,
              customerName: job.customerName,
              brandName: job.brandName,
              city: job.city,
              status: job.status,
              isHighPriority: job.isHighPriority,
              assignedTechnicianId: job.assignedTechnicianId,
            },
          },
        });

        return job;
      }, { timeout: 30000, maxWait: 15000 });

      this.logger.log(
        `Registered D2C Job: canonical=${canonical}, ticket=${ticketNumber}, assignedTo=${assignedTech?.id || 'UNASSIGNED'}`,
      );

      // Realtime push if assigned
      if (assignedTech) {
        this.dispatchAssignmentRealtimeEvent(assignedTech.id, result, assignedTech.userId);
      }

      await this.invalidateD2cCache();

      return {
        success: true,
        message: 'D2C Service Job registered successfully.',
        data: result,
      };
    } catch (err: any) {
      // Catch DB unique constraint violation (P2002) for race conditions
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const target = (err.meta?.target as any) || [];
        const targetStr = Array.isArray(target) ? target.join(', ') : String(target);
        if (targetStr.includes('canonicalInquiryCode') || targetStr.includes('inquiryCode')) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            message: 'This inquiry code is already registered.',
          });
        }
        if (targetStr.includes('jobTicketNumber')) {
          this.logger.warn(`P2002 on jobTicketNumber: ${targetStr}. Re-trying ticket generation may be required.`);
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            message: 'Job ticket number collision detected. Please submit again.',
          });
        }
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          message: `Unique constraint violated (${targetStr}).`,
        });
      }
      throw err;
    }
  }

  /**
   * 2. Query OEM Jobs with multi-criteria filters, server pagination, and counts.
   */
  async getJobs(query: D2cAdminJobsQueryDto) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(query.limit) || 20));
    const skip = (page - 1) * limit;

    const where: Prisma.D2cOemJobWhereInput = {};

    if (query.brand) {
      where.brandName = { equals: query.brand.trim(), mode: 'insensitive' };
    }

    if (query.city) {
      const cityKey = query.city.trim().toUpperCase().replace(/\s+/g, '');
      const mapped = ALLOWED_CITIES_MAP[cityKey];
      if (mapped) where.city = mapped;
    }

    if (query.status) {
      where.status = query.status;
    }

    if (query.crmSyncStatus) {
      where.crmSyncStatus = query.crmSyncStatus;
    }

    if (query.technicianId) {
      where.assignedTechnicianId = query.technicianId;
    }

    if (query.pendingOnly) {
      where.status = {
        notIn: [D2cJobStatus.COMPLETED, D2cJobStatus.CANCELLED],
      };
      where.cancellationStatus = D2cCancellationStatus.NONE;
    }

    if (query.search && query.search.trim()) {
      const s = query.search.trim();
      where.OR = [
        { inquiryCode: { contains: s, mode: 'insensitive' } },
        { canonicalInquiryCode: { contains: s, mode: 'insensitive' } },
        { jobTicketNumber: { contains: s, mode: 'insensitive' } },
        { customerName: { contains: s, mode: 'insensitive' } },
        { customerPhone: { contains: s } },
        { pinCode: { contains: s } },
        { applianceCategory: { contains: s, mode: 'insensitive' } },
        { modelNumber: { contains: s, mode: 'insensitive' } },
        { assignedTechnician: { fullName: { contains: s, mode: 'insensitive' } } },
      ];
    }

    const [total, jobs] = await Promise.all([
      this.prisma.d2cOemJob.count({ where }),
      this.prisma.d2cOemJob.findMany({
        where,
        skip,
        take: limit,
        orderBy: [{ isHighPriority: 'desc' }, { createdAt: 'desc' }],
        include: {
          assignedTechnician: {
            select: {
              id: true,
              fullName: true,
              operatingCity: true,
              isOnline: true,
              servicePincode: true,
              user: { select: { phone: true } },
            },
          },
          approvalRequests: {
            where: { status: D2cApprovalStatus.PENDING_REVIEW },
            select: { id: true, requestType: true, status: true, technicianRemark: true, submittedAt: true },
          },
          _count: {
            select: { evidences: true, documents: true, auditLogs: true },
          },
        },
      }),
    ]);

    return {
      success: true,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
      data: jobs,
    };
  }

  /**
   * 3. Get Full OEM Job Details by ID including all sub-collections.
   */
  async getJobById(id: string) {
    const job = await this.prisma.d2cOemJob.findUnique({
      where: { id },
      include: {
        assignedTechnician: {
          select: {
            id: true,
            userId: true,
            fullName: true,
            alternatePhone: true,
            operatingCity: true,
            servicePincode: true,
            experienceYears: true,
            selectedSkills: true,
            isOnline: true,
            user: { select: { id: true, phone: true } },
          },
        },
        assignments: {
          orderBy: { assignedAt: 'desc' },
          include: {
            technician: {
              select: {
                id: true,
                fullName: true,
                operatingCity: true,
                user: { select: { phone: true } },
              },
            },
          },
        },
        approvalRequests: {
          orderBy: { submittedAt: 'desc' },
          include: {
            technician: {
              select: { id: true, fullName: true },
            },
          },
        },
        documents: {
          orderBy: { uploadedAt: 'desc' },
        },
        evidences: {
          orderBy: { uploadedAt: 'desc' },
        },
        auditLogs: {
          orderBy: { timestamp: 'desc' },
          take: 50,
        },
      },
    });

    if (!job) {
      throw new NotFoundException(`OEM Service Job "${id}" not found.`);
    }

    return {
      success: true,
      data: await this.resolveJobMediaUrls(job),
    };
  }

  /**
   * 4. Update Job Details (Customer info, address, remarks) with audit trail.
   */
  async updateJob(id: string, dto: D2cUpdateJobDetailsDto, adminId?: string) {
    const existing = await this.prisma.d2cOemJob.findUnique({
      where: { id },
      include: { assignedTechnician: true },
    });
    if (!existing) {
      throw new NotFoundException(`OEM Service Job "${id}" not found.`);
    }

    const dataToUpdate: Prisma.D2cOemJobUpdateInput = {};
    if (dto.customerName !== undefined) dataToUpdate.customerName = dto.customerName.trim();
    if (dto.customerPhone !== undefined) dataToUpdate.customerPhone = dto.customerPhone.trim();
    if (dto.alternatePhone !== undefined) dataToUpdate.alternatePhone = dto.alternatePhone.trim() || null;
    if (dto.serviceAddress !== undefined) dataToUpdate.serviceAddress = dto.serviceAddress.trim();
    if (dto.pinCode !== undefined) dataToUpdate.pinCode = dto.pinCode.trim() || null;
    if (dto.applianceCategory !== undefined) dataToUpdate.applianceCategory = dto.applianceCategory.trim();
    if (dto.modelNumber !== undefined) dataToUpdate.modelNumber = dto.modelNumber.trim() || null;
    if (dto.adminRemarks !== undefined) dataToUpdate.adminRemarks = dto.adminRemarks.trim() || null;

    if (dto.city !== undefined) {
      const cityKey = dto.city.trim().toUpperCase().replace(/\s+/g, '');
      const mapped = ALLOWED_CITIES_MAP[cityKey];
      if (mapped) dataToUpdate.city = mapped;
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const job = await tx.d2cOemJob.update({
        where: { id },
        data: dataToUpdate,
      });

      await tx.d2cJobAuditLog.create({
        data: {
          jobId: id,
          inquiryCodeSnapshot: existing.inquiryCode || existing.jobTicketNumber,
          actorId: adminId || 'ADMIN',
          actorRole: 'ADMIN',
          action: 'JOB_UPDATED',
          reason: 'Job details updated by administrator',
          source: 'ADMIN_WEB',
          beforeState: {
            customerName: existing.customerName,
            customerPhone: existing.customerPhone,
            serviceAddress: existing.serviceAddress,
            modelNumber: existing.modelNumber,
          },
          afterState: {
            customerName: job.customerName,
            customerPhone: job.customerPhone,
            serviceAddress: job.serviceAddress,
            modelNumber: job.modelNumber,
          },
        },
      });

      return job;
    }, { timeout: 30000, maxWait: 15000 });

    await this.invalidateD2cCache();

    // Realtime broadcast to assigned technician and operations desk
    if (existing.assignedTechnicianId) {
      this.realtimeService.emitToD2cTechnician(
        existing.assignedTechnicianId,
        'd2c:job:updated',
        {
          jobId: id,
          jobTicketNumber: updated.jobTicketNumber,
          customerName: updated.customerName,
          customerPhone: updated.customerPhone,
          serviceAddress: updated.serviceAddress,
          city: updated.city,
          applianceCategory: updated.applianceCategory,
          modelNumber: updated.modelNumber,
        },
        existing.assignedTechnician?.userId,
      );
    }
    this.realtimeService.emitToD2cAdmins('d2c:job:updated', { jobId: id, updated });

    return {
      success: true,
      message: 'Job details updated successfully.',
      data: updated,
    };
  }

  /**
   * 5. Eligible Technicians Query with match scoring and workload indicators.
   */
  async getEligibleTechnicians(jobId: string, search?: string) {
    const job = await this.prisma.d2cOemJob.findUnique({ where: { id: jobId } });
    if (!job) {
      throw new NotFoundException(`OEM Service Job "${jobId}" not found.`);
    }

    const where: Prisma.D2cTechnicianProfileWhereInput = {
      operatingCity: job.city,
      onboardingStatus: {
        in: [
          D2cOnboardingStatus.APPROVED,
          D2cOnboardingStatus.UNDER_REVIEW,
          D2cOnboardingStatus.SUBMITTED,
        ],
      },
    };

    if (search && search.trim()) {
      const s = search.trim();
      where.AND = [
        {
          OR: [
            { fullName: { contains: s, mode: 'insensitive' } },
            { servicePincode: { contains: s } },
            { localityArea: { contains: s, mode: 'insensitive' } },
            { user: { phone: { contains: s } } },
            { alternatePhone: { contains: s } },
          ],
        },
      ];
    }

    const technicians = await this.prisma.d2cTechnicianProfile.findMany({
      where,
      orderBy: [{ isOnline: 'desc' }, { fullName: 'asc' }],
      include: {
        user: { select: { phone: true, name: true } },
        assignedJobs: {
          where: {
            status: { in: [D2cJobStatus.ASSIGNED, D2cJobStatus.ACKNOWLEDGED, D2cJobStatus.IN_PROGRESS] },
          },
          select: { id: true },
        },
      },
    });

    const enriched = technicians.map((t) => {
      const activeJobsCount = t.assignedJobs.length;
      const isCityMatch = t.operatingCity === job.city;
      const isPincodeMatch = t.servicePincode === job.pinCode;
      const isSkillMatch = Array.isArray(t.selectedSkills)
        ? t.selectedSkills.some((skill) =>
            job.applianceCategory.toLowerCase().includes(skill.toLowerCase()),
          )
        : false;

      let matchScore = 0;
      if (isCityMatch) matchScore += 40;
      if (isPincodeMatch) matchScore += 30;
      if (isSkillMatch) matchScore += 20;
      if (t.isOnline) matchScore += 10;

      return {
        id: t.id,
        userId: t.userId,
        fullName: t.fullName || t.user.name || 'Technician',
        phone: t.alternatePhone || t.user.phone,
        operatingCity: t.operatingCity,
        localityArea: t.localityArea,
        servicePincode: t.servicePincode,
        selectedSkills: t.selectedSkills,
        experienceYears: t.experienceYears,
        isOnline: t.isOnline,
        activeJobsCount,
        isCityMatch,
        isPincodeMatch,
        isSkillMatch,
        matchScore,
        isCurrentTechnician: t.id === job.assignedTechnicianId,
      };
    });

    enriched.sort((a, b) => b.matchScore - a.matchScore);

    return {
      success: true,
      meta: {
        total: enriched.length,
        city: job.city,
      },
      data: enriched,
    };
  }

  /**
   * 6. Manually Assign Job to a Technician (Atomic transaction).
   */
  async assignJob(jobId: string, dto: D2cAssignJobDto, adminId?: string) {
    const job = await this.prisma.d2cOemJob.findUnique({
      where: { id: jobId },
      include: { assignedTechnician: true },
    });

    if (!job) {
      throw new NotFoundException(`OEM Service Job "${jobId}" not found.`);
    }

    if (job.status === D2cJobStatus.COMPLETED || job.status === D2cJobStatus.CANCELLED) {
      throw new BadRequestException(`Cannot assign job in terminal status "${job.status}".`);
    }

    const tech = await this.prisma.d2cTechnicianProfile.findUnique({
      where: { id: dto.technicianId },
      include: { user: true },
    });

    if (!tech) {
      throw new NotFoundException(`D2C Technician with ID "${dto.technicianId}" not found.`);
    }

    if (
      tech.onboardingStatus !== D2cOnboardingStatus.APPROVED &&
      tech.onboardingStatus !== D2cOnboardingStatus.UNDER_REVIEW &&
      tech.onboardingStatus !== D2cOnboardingStatus.SUBMITTED
    ) {
      throw new BadRequestException(
        `Cannot assign job to technician "${tech.fullName || tech.id}". Onboarding status is "${tech.onboardingStatus}".`,
      );
    }

    const updatedJob = await this.prisma.$transaction(async (tx) => {
      // 0. If technician was under review or submitted, approve upon official job assignment
      if (
        tech.onboardingStatus === D2cOnboardingStatus.UNDER_REVIEW ||
        tech.onboardingStatus === D2cOnboardingStatus.SUBMITTED
      ) {
        await tx.d2cTechnicianProfile.update({
          where: { id: tech.id },
          data: {
            onboardingStatus: D2cOnboardingStatus.APPROVED,
            approvedAt: new Date(),
            approvedByAdminId: adminId || 'ADMIN',
          },
        });
      }

      // 1. End any existing active assignment
      await tx.d2cJobAssignment.updateMany({
        where: { jobId, status: D2cAssignmentStatus.ACTIVE },
        data: {
          status: D2cAssignmentStatus.ENDED,
          endedAt: new Date(),
          endedBy: adminId || 'ADMIN',
          endedReason: 'New technician assigned',
        },
      });

      // 2. Create new active assignment
      await tx.d2cJobAssignment.create({
        data: {
          jobId,
          technicianId: tech.id,
          assignedBy: adminId || 'ADMIN',
          reason: dto.assignmentReason || 'Manual assignment by Administrator',
          status: D2cAssignmentStatus.ACTIVE,
          assignedAt: new Date(),
        },
      });

      // 3. Update job record
      const j = await tx.d2cOemJob.update({
        where: { id: jobId },
        data: {
          assignedTechnicianId: tech.id,
          status: D2cJobStatus.ASSIGNED,
          assignedAt: new Date(),
          ...(dto.brandName?.trim() ? { brandName: dto.brandName.trim().toUpperCase() } : {}),
        },
        include: {
          assignedTechnician: {
            select: {
              id: true,
              userId: true,
              fullName: true,
              alternatePhone: true,
              isOnline: true,
              operatingCity: true,
              user: { select: { phone: true } },
            },
          },
        },
      });

      // 4. Audit Log
      await tx.d2cJobAuditLog.create({
        data: {
          jobId,
          inquiryCodeSnapshot: job.inquiryCode || job.jobTicketNumber,
          actorId: adminId || 'ADMIN',
          actorRole: 'ADMIN',
          action: 'ASSIGNED',
          reason: dto.assignmentReason || `Assigned to ${tech.fullName || tech.id}`,
          source: 'ADMIN_WEB',
          beforeState: {
            assignedTechnicianId: job.assignedTechnicianId,
            status: job.status,
          },
          afterState: {
            assignedTechnicianId: tech.id,
            technicianName: tech.fullName,
            status: D2cJobStatus.ASSIGNED,
          },
        },
      });

      return j;
    }, { timeout: 30000, maxWait: 15000 });

    this.logger.log(
      `Job ${job.jobTicketNumber} assigned to technician ${tech.fullName} (${tech.id}) by Admin ${adminId || 'ADMIN'}`,
    );

    // Socket notification
    this.dispatchAssignmentRealtimeEvent(tech.id, updatedJob, tech.userId);

    await this.invalidateD2cCache();

    return {
      success: true,
      message: `Job ${updatedJob.jobTicketNumber} successfully assigned to ${tech.fullName || 'technician'}.`,
      data: updatedJob,
    };
  }

  /**
   * 7. Reassign Job to another Technician (Atomic change of ownership).
   * Previous technician loses server access immediately.
   */
  async reassignJob(jobId: string, dto: D2cReassignJobDto, adminId?: string) {
    const job = await this.prisma.d2cOemJob.findUnique({
      where: { id: jobId },
      include: { assignedTechnician: { include: { user: true } } },
    });

    if (!job) {
      throw new NotFoundException(`OEM Service Job "${jobId}" not found.`);
    }

    if (job.status === D2cJobStatus.COMPLETED || job.status === D2cJobStatus.CANCELLED) {
      throw new BadRequestException(`Cannot reassign job in terminal status "${job.status}".`);
    }

    if (job.assignedTechnicianId === dto.technicianId) {
      throw new BadRequestException('The selected technician is already assigned to this job.');
    }

    const replacementTech = await this.prisma.d2cTechnicianProfile.findUnique({
      where: { id: dto.technicianId },
      include: { user: true },
    });

    if (!replacementTech) {
      throw new NotFoundException(`Replacement technician with ID "${dto.technicianId}" not found.`);
    }

    if (
      replacementTech.onboardingStatus !== D2cOnboardingStatus.APPROVED &&
      replacementTech.onboardingStatus !== D2cOnboardingStatus.UNDER_REVIEW &&
      replacementTech.onboardingStatus !== D2cOnboardingStatus.SUBMITTED
    ) {
      throw new BadRequestException(
        `Cannot assign job to technician "${replacementTech.fullName || replacementTech.id}". Onboarding status is "${replacementTech.onboardingStatus}".`,
      );
    }

    const oldTechnicianId = job.assignedTechnicianId;
    const oldTechnicianUserId = job.assignedTechnician?.userId;

    const updatedJob = await this.prisma.$transaction(async (tx) => {
      // 0. If replacement technician was under review or submitted, approve upon official job reassignment
      if (
        replacementTech.onboardingStatus === D2cOnboardingStatus.UNDER_REVIEW ||
        replacementTech.onboardingStatus === D2cOnboardingStatus.SUBMITTED
      ) {
        await tx.d2cTechnicianProfile.update({
          where: { id: replacementTech.id },
          data: {
            onboardingStatus: D2cOnboardingStatus.APPROVED,
            approvedAt: new Date(),
            approvedByAdminId: adminId || 'ADMIN',
          },
        });
      }

      // 1. Terminate old active assignment with reason
      await tx.d2cJobAssignment.updateMany({
        where: { jobId, status: D2cAssignmentStatus.ACTIVE },
        data: {
          status: D2cAssignmentStatus.ENDED,
          endedAt: new Date(),
          endedBy: adminId || 'ADMIN',
          endedReason: dto.reassignmentReason,
        },
      });

      // 2. Create new active assignment record
      await tx.d2cJobAssignment.create({
        data: {
          jobId,
          technicianId: replacementTech.id,
          assignedBy: adminId || 'ADMIN',
          reason: dto.reassignmentReason,
          status: D2cAssignmentStatus.ACTIVE,
          assignedAt: new Date(),
        },
      });

      // 3. Point job to replacement technician
      const j = await tx.d2cOemJob.update({
        where: { id: jobId },
        data: {
          assignedTechnicianId: replacementTech.id,
          status: D2cJobStatus.ASSIGNED,
          assignedAt: new Date(),
          version: { increment: 1 },
        },
        include: {
          assignedTechnician: {
            select: {
              id: true,
              userId: true,
              fullName: true,
              alternatePhone: true,
              isOnline: true,
              operatingCity: true,
              user: { select: { phone: true } },
            },
          },
        },
      });

      // 4. Audit Log
      await tx.d2cJobAuditLog.create({
        data: {
          jobId,
          inquiryCodeSnapshot: job.inquiryCode || job.jobTicketNumber,
          actorId: adminId || 'ADMIN',
          actorRole: 'ADMIN',
          action: 'REASSIGNED',
          reason: dto.reassignmentReason,
          source: 'ADMIN_WEB',
          beforeState: {
            previousTechnicianId: oldTechnicianId,
            previousTechnicianName: job.assignedTechnician?.fullName,
            status: job.status,
          },
          afterState: {
            newTechnicianId: replacementTech.id,
            newTechnicianName: replacementTech.fullName,
            status: D2cJobStatus.ASSIGNED,
            reassignmentReason: dto.reassignmentReason,
          },
        },
      });

      return j;
    }, { timeout: 30000, maxWait: 15000 });

    this.logger.log(
      `Job ${job.jobTicketNumber} reassigned: from ${oldTechnicianId || 'NONE'} to ${replacementTech.id} by Admin ${adminId || 'ADMIN'}`,
    );

    // Isolated notification to relieved old technician (Push + DB + Socket)
    if (oldTechnicianId || oldTechnicianUserId) {
      await this.dispatchIsolatedTechnicianNotification({
        technicianId: oldTechnicianId,
        userId: oldTechnicianUserId,
        type: 'D2C_JOB_TRANSFERRED',
        title: 'Job Reassigned by Admin',
        message: `Ticket #${job.jobTicketNumber} was reassigned to another technician. Reason: ${dto.reassignmentReason}`,
        metadata: {
          jobId: job.id,
          jobTicketNumber: job.jobTicketNumber,
          reason: dto.reassignmentReason,
        },
        socketEvent: 'd2c:job:revoked',
      });
    }

    // Assignment push to replacement technician
    this.dispatchAssignmentRealtimeEvent(replacementTech.id, updatedJob, replacementTech.userId);

    await this.invalidateD2cCache();

    return {
      success: true,
      message: `Job successfully reassigned to ${replacementTech.fullName || 'new technician'}.`,
      data: updatedJob,
    };
  }

  /**
   * 8. Update High-Priority status with real-time push.
   */
  
  /**
   * Unassign technician from an assigned job atomically.
   * Revokes the job from the current technician, terminates active assignment, sets status to PENDING_ASSIGNMENT,
   * writes audit log, and dispatches realtime notification to the technician's app.
   */
  async unassignJob(jobId: string, dto?: D2cUnassignJobDto, adminId?: string) {
    const job = await this.prisma.d2cOemJob.findUnique({
      where: { id: jobId },
      include: { assignedTechnician: { include: { user: true } } },
    });

    if (!job) {
      throw new NotFoundException(`OEM Service Job "${jobId}" not found.`);
    }

    if (job.status === D2cJobStatus.COMPLETED || job.status === D2cJobStatus.CANCELLED) {
      throw new BadRequestException(`Cannot unassign job in terminal status "${job.status}".`);
    }

    if (!job.assignedTechnicianId) {
      throw new BadRequestException('This job is not currently assigned to any technician.');
    }

    const oldTechnicianId = job.assignedTechnicianId;
    const oldTechnicianUserId = job.assignedTechnician?.userId;
    const oldTechnicianName = job.assignedTechnician?.fullName || 'Technician';
    const reasonText = dto?.unassignReason?.trim() || 'Unassigned by Operations Admin';

    const updatedJob = await this.prisma.$transaction(
      async (tx) => {
        // 1. Terminate all active assignments for this job
        await tx.d2cJobAssignment.updateMany({
          where: { jobId, status: D2cAssignmentStatus.ACTIVE },
          data: {
            status: D2cAssignmentStatus.ENDED,
            endedAt: new Date(),
            endedBy: adminId || 'ADMIN',
            endedReason: reasonText,
          },
        });

        // 2. Clear assigned technician and reset status to PENDING_ASSIGNMENT
        const j = await tx.d2cOemJob.update({
          where: { id: jobId },
          data: {
            assignedTechnicianId: null,
            status: D2cJobStatus.PENDING_ASSIGNMENT,
            assignedAt: null,
            acknowledgedAt: null,
            startedAt: null,
            version: { increment: 1 },
          },
          include: {
            assignedTechnician: true,
          },
        });

        // 3. Write immutable audit log
        await tx.d2cJobAuditLog.create({
          data: {
            jobId,
            inquiryCodeSnapshot: job.inquiryCode || job.jobTicketNumber,
            actorId: adminId || 'ADMIN',
            actorRole: 'ADMIN',
            action: 'UNASSIGNED',
            reason: reasonText,
            source: 'ADMIN_WEB',
            beforeState: {
              previousTechnicianId: oldTechnicianId,
              previousTechnicianName: oldTechnicianName,
              status: job.status,
            },
            afterState: {
              assignedTechnicianId: null,
              status: D2cJobStatus.PENDING_ASSIGNMENT,
              unassignReason: reasonText,
            },
          },
        });

        return j;
      },
      { timeout: 30000, maxWait: 15000 },
    );

    this.logger.log(
      `Job ${job.jobTicketNumber} unassigned from ${oldTechnicianId} by Admin ${adminId || 'ADMIN'}`,
    );

    // 4. Isolated notification to unassigned technician (Push + DB + Socket)
    if (oldTechnicianId || oldTechnicianUserId) {
      await this.dispatchIsolatedTechnicianNotification({
        technicianId: oldTechnicianId,
        userId: oldTechnicianUserId,
        type: 'D2C_JOB_UNASSIGNED',
        title: 'Job Unassigned by Admin',
        message: `Ticket #${job.jobTicketNumber} was unassigned from your schedule by Admin.${dto?.unassignReason ? ` Reason: ${dto.unassignReason}` : ''}`,
        metadata: {
          jobId: job.id,
          jobTicketNumber: job.jobTicketNumber,
          reason: reasonText,
        },
        socketEvent: 'd2c:job:revoked',
      });
    }

    await this.invalidateD2cCache();

    return {
      success: true,
      message: `Job ${job.jobTicketNumber} successfully unassigned from ${oldTechnicianName}.`,
      data: updatedJob,
    };
  }

  /**
   * Delete D2C OEM Job completely with cascade cleanup and technician notification if assigned.
   */
  async deleteJob(jobId: string, reason?: string, adminId?: string) {
    const job = await this.prisma.d2cOemJob.findUnique({
      where: { id: jobId },
      include: { assignedTechnician: { include: { user: true } } },
    });

    if (!job) {
      throw new NotFoundException(`OEM Service Job "${jobId}" not found.`);
    }

    const assignedTechId = job.assignedTechnicianId;
    const assignedTechUserId = job.assignedTechnician?.userId;
    const reasonText = reason?.trim() || 'Deleted by Operations Admin';

    // 1. If assigned, notify technician before deletion
    if (assignedTechId || assignedTechUserId) {
      await this.dispatchIsolatedTechnicianNotification({
        technicianId: assignedTechId,
        userId: assignedTechUserId,
        type: 'D2C_JOB_DELETED',
        title: 'Job Removed by Admin',
        message: `Ticket #${job.jobTicketNumber} has been removed from operations. Reason: ${reasonText}`,
        metadata: {
          jobId: job.id,
          jobTicketNumber: job.jobTicketNumber,
          reason: reasonText,
        },
        socketEvent: 'd2c:job:revoked',
      });
    }

    // 2. Cascade delete all related records and the job
    await this.prisma.$transaction(
      async (tx) => {
        await tx.d2cJobEvidence.deleteMany({ where: { jobId } });
        await tx.d2cJobDocument.deleteMany({ where: { jobId } });
        await tx.d2cJobAssignment.deleteMany({ where: { jobId } });
        await tx.d2cApprovalRequest.deleteMany({ where: { jobId } });
        await tx.d2cJobAuditLog.deleteMany({ where: { jobId } });
        await tx.d2cOemJob.delete({ where: { id: jobId } });
      },
      { timeout: 30000, maxWait: 15000 },
    );

    this.logger.log(`Job ${job.jobTicketNumber} (${jobId}) deleted by Admin ${adminId || 'ADMIN'}`);

    await this.invalidateD2cCache();

    return {
      success: true,
      message: `Job ${job.jobTicketNumber} has been permanently deleted.`,
    };
  }

  async updatePriority(jobId: string, dto: D2cUpdatePriorityDto, adminId?: string) {
    const job = await this.prisma.d2cOemJob.findUnique({
      where: { id: jobId },
      include: { assignedTechnician: true },
    });

    if (!job) {
      throw new NotFoundException(`OEM Service Job "${jobId}" not found.`);
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const j = await tx.d2cOemJob.update({
        where: { id: jobId },
        data: {
          isHighPriority: dto.isHighPriority,
          priorityReason: dto.reason?.trim() || null,
          priorityChangedAt: new Date(),
          priorityChangedBy: adminId || 'ADMIN',
        },
      });

      await tx.d2cJobAuditLog.create({
        data: {
          jobId,
          inquiryCodeSnapshot: job.inquiryCode || job.jobTicketNumber,
          actorId: adminId || 'ADMIN',
          actorRole: 'ADMIN',
          action: dto.isHighPriority ? 'HIGH_PRIORITY_ENABLED' : 'HIGH_PRIORITY_DISABLED',
          reason: dto.reason || (dto.isHighPriority ? 'Marked high priority' : 'Removed high priority'),
          source: 'ADMIN_WEB',
          beforeState: { isHighPriority: job.isHighPriority },
          afterState: { isHighPriority: dto.isHighPriority, reason: dto.reason },
        },
      });

      return j;
    }, { timeout: 30000, maxWait: 15000 });

    // Realtime push to assigned technician and admin operations desk
    if (job.assignedTechnicianId) {
      const priorityPayload = {
        jobId: job.id,
        jobTicketNumber: job.jobTicketNumber,
        isHighPriority: dto.isHighPriority,
        reason: dto.reason,
      };
      try {
        this.realtimeService.emitToD2cTechnician(
          job.assignedTechnicianId,
          'd2c:job:priority_changed',
          priorityPayload,
          job.assignedTechnician?.userId,
        );
        this.realtimeService.emitToD2cTechnician(
          job.assignedTechnicianId,
          'd2c:job:updated',
          priorityPayload,
          job.assignedTechnician?.userId,
        );
      } catch (e) {
        this.logger.warn('Priority realtime push failed:', e);
      }
    }
    this.realtimeService.emitToD2cAdmins('d2c:job:priority_changed', {
      jobId: job.id,
      jobTicketNumber: job.jobTicketNumber,
      isHighPriority: dto.isHighPriority,
      reason: dto.reason,
    });

    await this.invalidateD2cCache();

    return {
      success: true,
      message: `Job priority successfully ${dto.isHighPriority ? 'raised to High Priority' : 'set to Standard'}.`,
      data: updated,
    };
  }

  /**
   * 9. Query Technician Approval Requests (Queue).
   */
  async getApprovalRequests(query: D2cApprovalRequestsQueryDto) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(query.limit) || 20));
    const skip = (page - 1) * limit;

    const where: Prisma.D2cApprovalRequestWhereInput = {};

    if (query.status) {
      where.status = query.status;
    }

    if (query.requestType) {
      where.requestType = query.requestType;
    }

    if (query.technicianId) {
      where.technicianId = query.technicianId;
    }

    if (query.search && query.search.trim()) {
      const s = query.search.trim();
      where.OR = [
        { technicianRemark: { contains: s, mode: 'insensitive' } },
        { reason: { contains: s, mode: 'insensitive' } },
        { job: { inquiryCode: { contains: s, mode: 'insensitive' } } },
        { job: { customerName: { contains: s, mode: 'insensitive' } } },
        { technician: { fullName: { contains: s, mode: 'insensitive' } } },
      ];
    }

    const [total, requests] = await Promise.all([
      this.prisma.d2cApprovalRequest.count({ where }),
      this.prisma.d2cApprovalRequest.findMany({
        where,
        skip,
        take: limit,
        orderBy: { submittedAt: 'desc' },
        include: {
          job: {
            select: {
              id: true,
              inquiryCode: true,
              jobTicketNumber: true,
              brandName: true,
              customerName: true,
              customerPhone: true,
              applianceCategory: true,
              modelNumber: true,
              city: true,
              isHighPriority: true,
              status: true,
              appointmentDate: true,
              timeSlot: true,
            },
          },
          technician: {
            select: {
              id: true,
              fullName: true,
              operatingCity: true,
              user: { select: { phone: true } },
            },
          },
        },
      }),
    ]);

    return {
      success: true,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
      data: requests,
    };
  }

  /**
   * 10. Approve Technician Request (Idempotent state machine).
   */
  async approveApprovalRequest(requestId: string, dto: D2cApproveRequestDto, adminId?: string) {
    const request = await this.prisma.d2cApprovalRequest.findUnique({
      where: { id: requestId },
      include: { job: true, technician: true },
    });

    if (!request) {
      throw new NotFoundException(`Approval request "${requestId}" not found.`);
    }

    if (request.status !== D2cApprovalStatus.PENDING_REVIEW) {
      throw new BadRequestException(
        `Cannot approve request in status "${request.status}". Only PENDING_REVIEW requests can be approved.`,
      );
    }

    const result = await this.prisma.$transaction(async (tx) => {
      // 1. Mark request as APPROVED
      const updatedReq = await tx.d2cApprovalRequest.update({
        where: { id: requestId },
        data: {
          status: D2cApprovalStatus.APPROVED,
          reviewedByAdminId: adminId || 'ADMIN',
          reviewReason: dto.remarks || 'Approved by Operations Admin',
          reviewedAt: new Date(),
        },
      });

      // 2. Apply business side-effects based on request type
      if (request.requestType === D2cApprovalRequestType.NEXT_DAY_APPOINTMENT) {
        if (request.proposedDate) {
          await tx.d2cOemJob.update({
            where: { id: request.jobId },
            data: {
              appointmentDate: request.proposedDate,
              timeSlot: request.proposedTimeSlot || request.job.timeSlot,
              status: D2cJobStatus.ACKNOWLEDGED,
              adminRemarks: `Rescheduled to next day: ${dto.remarks || request.technicianRemark}`,
            },
          });
        }
      } else if (request.requestType === D2cApprovalRequestType.CANCELLATION_REQUEST) {
        // Move to APPROVED_CODE_AWAITED and relieve technician immediately
        await tx.d2cOemJob.update({
          where: { id: request.jobId },
          data: {
            cancellationStatus: D2cCancellationStatus.APPROVED_CODE_AWAITED,
            cancellationApprovedAt: new Date(),
            cancellationApprovedBy: adminId || 'ADMIN',
            cancellationReason: request.reason || request.technicianRemark,
            assignedTechnicianId: null,
          },
        });

        // End active technician assignment so technician is relieved
        await tx.d2cJobAssignment.updateMany({
          where: { jobId: request.jobId, status: D2cAssignmentStatus.ACTIVE },
          data: {
            status: D2cAssignmentStatus.ENDED,
            endedAt: new Date(),
            endedBy: adminId || 'ADMIN',
            endedReason: 'Cancellation approved by operations admin',
          },
        });
      } else if (request.requestType === D2cApprovalRequestType.REASSIGN_REQUEST) {
        // End old assignment
        await tx.d2cJobAssignment.updateMany({
          where: { jobId: request.jobId, status: D2cAssignmentStatus.ACTIVE },
          data: {
            status: D2cAssignmentStatus.ENDED,
            endedAt: new Date(),
            endedBy: adminId || 'ADMIN',
            endedReason: `Approved transfer request: ${request.reason || ''}`,
          },
        });

        if (dto.replacementTechnicianId) {
          // Reassign to specified replacement engineer
          await tx.d2cJobAssignment.create({
            data: {
              jobId: request.jobId,
              technicianId: dto.replacementTechnicianId,
              assignedBy: adminId || 'ADMIN',
              reason: 'Reassigned per approved technician transfer request',
              status: D2cAssignmentStatus.ACTIVE,
            },
          });

          await tx.d2cOemJob.update({
            where: { id: request.jobId },
            data: {
              assignedTechnicianId: dto.replacementTechnicianId,
              status: D2cJobStatus.ASSIGNED,
            },
          });
        } else {
          // No immediate replacement: return ticket cleanly to Unassigned Pool
          await tx.d2cOemJob.update({
            where: { id: request.jobId },
            data: {
              assignedTechnicianId: null,
              status: D2cJobStatus.PENDING_ASSIGNMENT,
            },
          });
        }
      }

      // 3. Record Audit Log
      await tx.d2cJobAuditLog.create({
        data: {
          jobId: request.jobId,
          inquiryCodeSnapshot: request.job.inquiryCode || request.job.jobTicketNumber,
          actorId: adminId || 'ADMIN',
          actorRole: 'ADMIN',
          action: 'APPROVAL_REQUEST_APPROVED',
          reason: dto.remarks || `Approved ${request.requestType}`,
          source: 'ADMIN_WEB',
          beforeState: { requestId, status: request.status },
          afterState: { requestId, status: D2cApprovalStatus.APPROVED, remarks: dto.remarks },
        },
      });

      return updatedReq;
    }, { timeout: 30000, maxWait: 15000 });

    // Notify technician that request was approved with strict user isolation (Push + DB + Socket)
    if (request.technicianId) {
      if (request.requestType === D2cApprovalRequestType.NEXT_DAY_APPOINTMENT) {
        const dateStr = request.proposedDate ? new Date(request.proposedDate).toLocaleDateString() : 'Scheduled Date';
        const slotStr = request.proposedTimeSlot || request.job?.timeSlot || '';
        await this.dispatchIsolatedTechnicianNotification({
          technicianId: request.technicianId,
          type: 'D2C_RESCHEDULE_APPROVED',
          title: 'Reschedule Request Approved',
          message: `Reschedule request for Ticket #${request.job?.jobTicketNumber || 'N/A'} was approved. New appointment: ${dateStr}${slotStr ? ' (' + slotStr + ')' : ''}.`,
          metadata: {
            jobId: request.jobId,
            jobTicketNumber: request.job?.jobTicketNumber,
            status: 'APPROVED',
            proposedDate: request.proposedDate,
            proposedTimeSlot: request.proposedTimeSlot,
          },
          socketEvent: 'd2c:job:updated',
        });
      } else if (request.requestType === D2cApprovalRequestType.CANCELLATION_REQUEST) {
        await this.dispatchIsolatedTechnicianNotification({
          technicianId: request.technicianId,
          type: 'D2C_CANCELLATION_APPROVED',
          title: 'Cancellation Request Approved',
          message: `Cancellation for Ticket #${request.job?.jobTicketNumber || 'N/A'} has been approved by operations admin.`,
          metadata: {
            jobId: request.jobId,
            jobTicketNumber: request.job?.jobTicketNumber,
            status: 'APPROVED',
          },
          socketEvent: 'd2c:job:revoked',
        });
      } else if (request.requestType === D2cApprovalRequestType.REASSIGN_REQUEST) {
        await this.dispatchIsolatedTechnicianNotification({
          technicianId: request.technicianId,
          type: 'D2C_TRANSFER_APPROVED',
          title: 'Transfer Request Approved',
          message: `Transfer request for Ticket #${request.job?.jobTicketNumber || 'N/A'} was approved. The ticket has been transferred from your queue.`,
          metadata: {
            jobId: request.jobId,
            jobTicketNumber: request.job?.jobTicketNumber,
            status: 'APPROVED',
          },
          socketEvent: 'd2c:job:revoked',
        });

        // If a replacement engineer was specified, notify them of the new assignment
        if (dto.replacementTechnicianId) {
          try {
            const updatedJobFull = await this.prisma.d2cOemJob.findUnique({
              where: { id: request.jobId },
              include: {
                assignedTechnician: {
                  select: {
                    id: true,
                    userId: true,
                    fullName: true,
                    alternatePhone: true,
                    isOnline: true,
                    operatingCity: true,
                    user: { select: { phone: true } },
                  },
                },
              },
            });
            if (updatedJobFull) {
              await this.dispatchAssignmentRealtimeEvent(
                dto.replacementTechnicianId,
                updatedJobFull,
                updatedJobFull.assignedTechnician?.userId,
              );
            }
          } catch (err: any) {
            this.logger.warn(`Failed to dispatch assignment notice to replacement technician: ${err?.message}`);
          }
        }
      }
    }

    await this.invalidateD2cCache();

    return {
      success: true,
      message: 'Technician request approved successfully.',
      data: result,
    };
  }

  /**
   * 11. Reject Technician Request (Requires mandatory reason).
   */
  async rejectApprovalRequest(requestId: string, dto: D2cRejectRequestDto, adminId?: string) {
    const request = await this.prisma.d2cApprovalRequest.findUnique({
      where: { id: requestId },
      include: { job: true },
    });

    if (!request) {
      throw new NotFoundException(`Approval request "${requestId}" not found.`);
    }

    if (request.status !== D2cApprovalStatus.PENDING_REVIEW) {
      throw new BadRequestException(
        `Cannot reject request in status "${request.status}". Only PENDING_REVIEW requests can be rejected.`,
      );
    }

    const effectiveReason =
      dto.reviewReason?.trim() ||
      (request.requestType === D2cApprovalRequestType.REASSIGN_REQUEST
        ? 'Transfer request declined by operations admin. Assigned back to technician.'
        : 'Request declined by operations admin.');

    const result = await this.prisma.$transaction(async (tx) => {
      const updatedReq = await tx.d2cApprovalRequest.update({
        where: { id: requestId },
        data: {
          status: D2cApprovalStatus.REJECTED,
          reviewedByAdminId: adminId || 'ADMIN',
          reviewReason: effectiveReason,
          reviewedAt: new Date(),
        },
      });

      // If it was a cancellation request, reset job cancellation status
      if (request.requestType === D2cApprovalRequestType.CANCELLATION_REQUEST) {
        await tx.d2cOemJob.update({
          where: { id: request.jobId },
          data: {
            cancellationStatus: D2cCancellationStatus.NONE,
          },
        });
      } else if (request.requestType === D2cApprovalRequestType.NEXT_DAY_APPOINTMENT) {
        // If reschedule was declined, ensure original appointmentDate and timeSlot are restored
        const atts = request.attachments && typeof request.attachments === 'object' ? (request.attachments as any) : {};
        const restoreData: any = {
          adminRemarks: request.job.adminRemarks
            ? `${request.job.adminRemarks} | Reschedule declined: ${effectiveReason}`
            : `Reschedule declined: ${effectiveReason}`,
        };
        if (request.job.status === D2cJobStatus.RESCHEDULED) {
          restoreData.status = atts.originalStatus || D2cJobStatus.ACKNOWLEDGED;
        }
        if (atts.originalAppointmentDate) {
          const origDate = new Date(atts.originalAppointmentDate);
          if (!isNaN(origDate.getTime())) {
            restoreData.appointmentDate = origDate;
          }
        }
        if (atts.originalTimeSlot) {
          restoreData.timeSlot = atts.originalTimeSlot;
        }

        await tx.d2cOemJob.update({
          where: { id: request.jobId },
          data: restoreData,
        });
      } else if (request.requestType === D2cApprovalRequestType.REASSIGN_REQUEST) {
        // Automatically reassign/ensure ticket is active for the requesting technician
        const currentStatus = request.job.status;
        const restoredStatus =
          currentStatus === D2cJobStatus.PENDING_ASSIGNMENT || currentStatus === D2cJobStatus.APPROVAL_PENDING
            ? D2cJobStatus.ASSIGNED
            : currentStatus;

        await tx.d2cOemJob.update({
          where: { id: request.jobId },
          data: {
            assignedTechnicianId: request.technicianId,
            status: restoredStatus,
            adminRemarks: request.job.adminRemarks
              ? `${request.job.adminRemarks} | Transfer declined: ${effectiveReason}`
              : `Transfer declined: ${effectiveReason}`,
          },
        });

        if (request.technicianId) {
          const existingActive = await tx.d2cJobAssignment.findFirst({
            where: {
              jobId: request.jobId,
              technicianId: request.technicianId,
              status: D2cAssignmentStatus.ACTIVE,
            },
          });
          if (!existingActive) {
            await tx.d2cJobAssignment.create({
              data: {
                jobId: request.jobId,
                technicianId: request.technicianId,
                assignedBy: adminId || 'ADMIN',
                reason: `Transfer declined by operations admin. Job retained by technician (${effectiveReason})`,
                status: D2cAssignmentStatus.ACTIVE,
              },
            });
          }
        }
      }

      await tx.d2cJobAuditLog.create({
        data: {
          jobId: request.jobId,
          inquiryCodeSnapshot: request.job.inquiryCode || request.job.jobTicketNumber,
          actorId: adminId || 'ADMIN',
          actorRole: 'ADMIN',
          action: 'APPROVAL_REQUEST_REJECTED',
          reason: effectiveReason,
          source: 'ADMIN_WEB',
          beforeState: { requestId, status: request.status },
          afterState: { requestId, status: D2cApprovalStatus.REJECTED, reviewReason: effectiveReason },
        },
      });

      return updatedReq;
    }, { timeout: 30000, maxWait: 15000 });

    if (request.technicianId) {
      const isTransfer = request.requestType === D2cApprovalRequestType.REASSIGN_REQUEST;
      await this.dispatchIsolatedTechnicianNotification({
        technicianId: request.technicianId,
        type: 'D2C_REQUEST_REJECTED',
        title: isTransfer ? 'Transfer Request Declined' : 'Request Declined by Operations Desk',
        message: isTransfer
          ? `Your transfer request for Ticket #${request.job?.jobTicketNumber || 'N/A'} was declined: ${effectiveReason}. The job remains assigned to you.`
          : `Your request for Ticket #${request.job?.jobTicketNumber || 'N/A'} was declined: ${effectiveReason}`,
        metadata: {
          jobId: request.jobId,
          jobTicketNumber: request.job?.jobTicketNumber,
          status: 'REJECTED',
          reviewReason: effectiveReason,
        },
        socketEvent: 'd2c:job:updated',
      });

      // Also emit explicit d2c:request:rejected event
      if (request.technicianId) {
        // Also emit second event so any listeners on d2c:request:rejected get it
        await this.dispatchIsolatedTechnicianNotification({
          technicianId: request.technicianId,
          type: 'D2C_REQUEST_REJECTED',
          title: 'Transfer Request Declined',
          message: `Ticket #${request.job?.jobTicketNumber || 'N/A'} remains in your active queue.`,
          metadata: {
            jobId: request.jobId,
            jobTicketNumber: request.job?.jobTicketNumber,
            status: 'REJECTED',
            reviewReason: effectiveReason,
          },
          socketEvent: 'd2c:request:rejected',
        });
      }
    }

    await this.invalidateD2cCache();

    return {
      success: true,
      message: 'Technician request rejected.',
      data: result,
    };
  }

  /**
   * 12. Query Cancellation Tracker (All jobs with non-NONE cancellation status).
   */
  async getCancellations(query: D2cCancellationsQueryDto) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(query.limit) || 20));
    const skip = (page - 1) * limit;

    const where: Prisma.D2cOemJobWhereInput = {
      cancellationStatus: query.cancellationStatus || {
        not: D2cCancellationStatus.NONE,
      },
    };

    if (query.technicianId) {
      where.assignedTechnicianId = query.technicianId;
    }

    if (query.search && query.search.trim()) {
      const s = query.search.trim();
      where.OR = [
        { inquiryCode: { contains: s, mode: 'insensitive' } },
        { customerName: { contains: s, mode: 'insensitive' } },
        { customerPhone: { contains: s } },
      ];
    }

    const [total, jobs] = await Promise.all([
      this.prisma.d2cOemJob.count({ where }),
      this.prisma.d2cOemJob.findMany({
        where,
        skip,
        take: limit,
        orderBy: { updatedAt: 'desc' },
        include: {
          assignedTechnician: {
            select: {
              id: true,
              fullName: true,
              operatingCity: true,
              user: { select: { phone: true } },
            },
          },
          approvalRequests: {
            where: { requestType: D2cApprovalRequestType.CANCELLATION_REQUEST },
            orderBy: { submittedAt: 'desc' },
            take: 1,
          },
        },
      }),
    ]);

    return {
      success: true,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
      data: jobs,
    };
  }

  /**
   * 13. Mark Customer Cancellation Code as Received.
   */
  async markCancellationCodeReceived(jobId: string, dto: D2cMarkCodeReceivedDto, adminId?: string) {
    const job = await this.prisma.d2cOemJob.findUnique({ where: { id: jobId } });
    if (!job) {
      throw new NotFoundException(`OEM Service Job "${jobId}" not found.`);
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const j = await tx.d2cOemJob.update({
        where: { id: jobId },
        data: {
          cancellationStatus: D2cCancellationStatus.CODE_RECEIVED,
          cancellationCodeReceivedAt: new Date(),
          cancellationCustomerCode: dto.cancellationCode?.trim() || null,
        },
      });

      await tx.d2cJobAuditLog.create({
        data: {
          jobId,
          inquiryCodeSnapshot: job.inquiryCode || job.jobTicketNumber,
          actorId: adminId || 'ADMIN',
          actorRole: 'ADMIN',
          action: 'CANCELLATION_CODE_RECEIVED',
          reason: dto.remark || 'Customer cancellation code recorded',
          source: 'ADMIN_WEB',
          beforeState: { cancellationStatus: job.cancellationStatus },
          afterState: { cancellationStatus: D2cCancellationStatus.CODE_RECEIVED },
        },
      });

      return j;
    }, { timeout: 30000, maxWait: 15000 });

    await this.invalidateD2cCache();

    return {
      success: true,
      message: 'Cancellation code status marked as RECEIVED.',
      data: updated,
    };
  }

  /**
   * 14. Explicit Confirmation of External CRM Cancellation.
   * Only this explicit admin confirmation closes the cancellation lifecycle.
   */
  async confirmCrmCancellation(jobId: string, dto: D2cConfirmCrmCancellationDto, adminId?: string) {
    const job = await this.prisma.d2cOemJob.findUnique({ where: { id: jobId } });
    if (!job) {
      throw new NotFoundException(`OEM Service Job "${jobId}" not found.`);
    }

    if (job.cancellationStatus === D2cCancellationStatus.CRM_CONFIRMED) {
      throw new BadRequestException('External CRM cancellation has already been confirmed for this job.');
    }

    const remarkText = dto.confirmationRemark?.trim() || 'Confirmed in external OEM CRM';

    const updated = await this.prisma.$transaction(async (tx) => {
      // End any active technician assignment
      await tx.d2cJobAssignment.updateMany({
        where: { jobId, status: D2cAssignmentStatus.ACTIVE },
        data: {
          status: D2cAssignmentStatus.ENDED,
          endedAt: new Date(),
          endedBy: adminId || 'ADMIN',
          endedReason: 'Job cancelled in CRM',
        },
      });

      const j = await tx.d2cOemJob.update({
        where: { id: jobId },
        data: {
          cancellationStatus: D2cCancellationStatus.CRM_CONFIRMED,
          crmCancellationConfirmedAt: new Date(),
          crmCancellationConfirmedBy: adminId || 'ADMIN',
          crmCancellationRemark: remarkText,
          status: D2cJobStatus.CANCELLED,
          cancelledAt: new Date(),
          assignedTechnicianId: null,
        },
      });

      await tx.d2cJobAuditLog.create({
        data: {
          jobId,
          inquiryCodeSnapshot: job.inquiryCode || job.jobTicketNumber,
          actorId: adminId || 'ADMIN',
          actorRole: 'ADMIN',
          action: 'CRM_CANCELLATION_CONFIRMED',
          reason: remarkText,
          source: 'ADMIN_WEB',
          beforeState: {
            cancellationStatus: job.cancellationStatus,
            jobStatus: job.status,
          },
          afterState: {
            cancellationStatus: D2cCancellationStatus.CRM_CONFIRMED,
            jobStatus: D2cJobStatus.CANCELLED,
            crmReference: dto.crmReference,
          },
        },
      });

      return j;
    }, { timeout: 30000, maxWait: 15000 });

    this.logger.log(
      `Job ${job.jobTicketNumber} CRM cancellation confirmed by Admin ${adminId || 'ADMIN'}`,
    );

    if (job.assignedTechnicianId) {
      await this.dispatchIsolatedTechnicianNotification({
        technicianId: job.assignedTechnicianId,
        type: 'D2C_CANCELLATION_APPROVED',
        title: 'Job Cancelled in CRM',
        message: `Ticket #${job.jobTicketNumber} was confirmed cancelled by admin. Reason: ${remarkText}`,
        metadata: {
          jobId: job.id,
          jobTicketNumber: job.jobTicketNumber,
          status: 'CANCELLED',
        },
        socketEvent: 'd2c:job:revoked',
      });
    }

    await this.invalidateD2cCache();

    return {
      success: true,
      message: 'External CRM cancellation confirmed. Job safely marked as Cancelled.',
      data: updated,
    };
  }

  /**
   * 15. Revoke Cancellation: Safely restore a job when customer reschedules,
   * optionally updating the appointment date/slot and assigning/reassigning a technician.
   */
  async revokeCancellation(jobId: string, dto: D2cRevokeCancellationDto, adminId?: string) {
    const job = await this.prisma.d2cOemJob.findUnique({
      where: { id: jobId },
      include: {
        assignedTechnician: true,
      },
    });
    if (!job) {
      throw new NotFoundException(`OEM Service Job "${jobId}" not found.`);
    }

    if (job.cancellationStatus === D2cCancellationStatus.NONE) {
      throw new BadRequestException('Job is not currently in a cancellation state.');
    }

    if (job.cancellationStatus === D2cCancellationStatus.CRM_CONFIRMED) {
      throw new BadRequestException(
        'Cannot revoke a cancellation that has already been reconciled and confirmed in external CRM.',
      );
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      // Prepare core fields to reset cancellation state
      const dataToUpdate: Prisma.D2cOemJobUpdateInput = {
        cancellationStatus: D2cCancellationStatus.NONE,
        cancellationReason: null,
        cancellationRequestedAt: null,
        cancellationApprovedAt: null,
        cancellationApprovedBy: null,
        cancellationCustomerCode: null,
        cancellationCodeReceivedAt: null,
        crmCancellationConfirmedAt: null,
        crmCancellationConfirmedBy: null,
        crmCancellationRemark: null,
        cancelledAt: null,
      };

      if (dto.newDate) {
        const parsedDate = new Date(dto.newDate);
        if (!isNaN(parsedDate.getTime())) {
          dataToUpdate.appointmentDate = parsedDate;
        }
      }
      if (dto.newTimeSlot) {
        dataToUpdate.timeSlot = dto.newTimeSlot;
      }

      let newStatus = job.status;
      let finalTechId = job.assignedTechnicianId;

      if (dto.technicianId && dto.technicianId !== 'UNASSIGN') {
        // Explicit technician assignment
        finalTechId = dto.technicianId;
        newStatus = D2cJobStatus.ASSIGNED;

        await tx.d2cJobAssignment.updateMany({
          where: { jobId, status: D2cAssignmentStatus.ACTIVE },
          data: {
            status: D2cAssignmentStatus.ENDED,
            endedAt: new Date(),
            endedBy: adminId || 'ADMIN',
            endedReason: 'Revoked cancellation and assigned to technician',
          },
        });

        await tx.d2cJobAssignment.create({
          data: {
            jobId,
            technicianId: dto.technicianId,
            status: D2cAssignmentStatus.ACTIVE,
            assignedBy: adminId || 'ADMIN',
            reason: dto.remark || 'Assigned following cancellation revocation',
            assignedAt: new Date(),
          },
        });

        dataToUpdate.assignedTechnician = { connect: { id: dto.technicianId } };
        dataToUpdate.assignedAt = new Date();
        dataToUpdate.status = D2cJobStatus.ASSIGNED;
      } else if (dto.technicianId === '' || dto.technicianId === null || dto.technicianId === 'UNASSIGN') {
        // Explicitly unassign to pending assignment pool
        finalTechId = null;
        newStatus = D2cJobStatus.PENDING_ASSIGNMENT;
        dataToUpdate.assignedTechnician = { disconnect: true };
        dataToUpdate.assignedAt = null;
        dataToUpdate.status = D2cJobStatus.PENDING_ASSIGNMENT;

        await tx.d2cJobAssignment.updateMany({
          where: { jobId, status: D2cAssignmentStatus.ACTIVE },
          data: {
            status: D2cAssignmentStatus.ENDED,
            endedAt: new Date(),
            endedBy: adminId || 'ADMIN',
            endedReason: 'Revoked cancellation and reset to unassigned pool',
          },
        });
      } else if (job.assignedTechnicianId) {
        // Keep previously assigned technician
        newStatus = D2cJobStatus.ASSIGNED;
        dataToUpdate.status = D2cJobStatus.ASSIGNED;
      } else {
        // Reset to unassigned pool
        newStatus = D2cJobStatus.PENDING_ASSIGNMENT;
        dataToUpdate.status = D2cJobStatus.PENDING_ASSIGNMENT;
      }

      // Mark any pending cancellation approval requests as REJECTED/SUPERSEDED
      await tx.d2cApprovalRequest.updateMany({
        where: {
          jobId,
          requestType: D2cApprovalRequestType.CANCELLATION_REQUEST,
          status: D2cApprovalStatus.PENDING_REVIEW,
        },
        data: {
          status: D2cApprovalStatus.REJECTED,
          reviewReason: 'Cancellation revoked by admin (Customer rescheduled)',
          reviewedAt: new Date(),
          reviewedByAdminId: adminId || 'ADMIN',
        },
      });

      const updatedJob = await tx.d2cOemJob.update({
        where: { id: jobId },
        data: dataToUpdate,
        include: {
          assignedTechnician: {
            select: {
              id: true,
              userId: true,
              fullName: true,
              operatingCity: true,
              user: { select: { phone: true } },
            },
          },
        },
      });

      await tx.d2cJobAuditLog.create({
        data: {
          jobId,
          inquiryCodeSnapshot: job.inquiryCode || job.jobTicketNumber,
          actorId: adminId || 'ADMIN',
          actorRole: 'ADMIN',
          action: 'CANCELLATION_REVOKED',
          reason: dto.remark || 'Cancellation revoked; customer rescheduled.',
          source: 'ADMIN_WEB',
          beforeState: {
            cancellationStatus: job.cancellationStatus,
            status: job.status,
            appointmentDate: job.appointmentDate,
            timeSlot: job.timeSlot,
            technicianId: job.assignedTechnicianId,
          },
          afterState: {
            cancellationStatus: D2cCancellationStatus.NONE,
            status: newStatus,
            appointmentDate: updatedJob.appointmentDate,
            timeSlot: updatedJob.timeSlot,
            technicianId: finalTechId,
          },
        },
      });

      return updatedJob;
    }, { timeout: 30000, maxWait: 15000 });

    this.logger.log(
      `Job ${job.jobTicketNumber} cancellation revoked by Admin ${adminId || 'ADMIN'}`,
    );

    // Realtime notification dispatch
    if (updated.assignedTechnician) {
      this.dispatchAssignmentRealtimeEvent(
        updated.assignedTechnician.id,
        updated,
        updated.assignedTechnician.userId,
      );
    }

    if (job.assignedTechnicianId && job.assignedTechnicianId !== updated.assignedTechnicianId) {
      await this.dispatchIsolatedTechnicianNotification({
        technicianId: job.assignedTechnicianId,
        type: 'D2C_JOB_TRANSFERRED',
        title: 'Job Reassigned Following Reschedule',
        message: `Ticket #${job.jobTicketNumber} was reassigned to another technician.`,
        metadata: {
          jobId,
          jobTicketNumber: job.jobTicketNumber,
          reason: 'Cancellation revoked and reassigned',
        },
        socketEvent: 'd2c:job:revoked',
      });
    }

    await this.invalidateD2cCache();

    return {
      success: true,
      message: 'Cancellation revoked successfully. Job has been restored.',
      data: updated,
    };
  }

  /**
   * 15. Completed Jobs & Documents Listing.
   */
  async getCompletedJobs(query: any) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(query.limit) || 20));
    const skip = (page - 1) * limit;

    const where: Prisma.D2cOemJobWhereInput = {
      status: D2cJobStatus.COMPLETED,
    };

    if (query.technicianId) {
      where.assignedTechnicianId = query.technicianId;
    }

    if (query.search && query.search.trim()) {
      const s = query.search.trim();
      where.OR = [
        { inquiryCode: { contains: s, mode: 'insensitive' } },
        { customerName: { contains: s, mode: 'insensitive' } },
        { modelNumber: { contains: s, mode: 'insensitive' } },
        { brandName: { contains: s, mode: 'insensitive' } },
      ];
    }

    const [total, jobs] = await Promise.all([
      this.prisma.d2cOemJob.count({ where }),
      this.prisma.d2cOemJob.findMany({
        where,
        skip,
        take: limit,
        orderBy: { completedAt: 'desc' },
        include: {
          assignedTechnician: {
            select: { id: true, fullName: true },
          },
          documents: true,
          evidences: true,
        },
      }),
    ]);

    const resolvedJobs = await Promise.all(
      jobs.map((job) => this.resolveJobMediaUrls(job)),
    );

    return {
      success: true,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
      data: resolvedJobs,
    };
  }

  /**
   * 16. Document Download Metadata & Filename Formatter.
   * Format: <Customer_Name>_<Document_Name>.<ext>
   * e.g. Rahul_Sharma_Bill.pdf, Rahul_Sharma_Model.pdf
   */
  async getDocumentDownloadMeta(documentId: string, adminId?: string) {
    // Check D2cJobDocument first
    const doc = await this.prisma.d2cJobDocument.findUnique({
      where: { id: documentId },
      include: { job: true },
    });

    if (doc) {
      const ext = doc.originalFilename.split('.').pop() || 'pdf';
      const filename = formatStandardDocumentFilename(doc.job.customerName, doc.documentName, ext);

      // Record download audit event
      await this.prisma.d2cJobAuditLog.create({
        data: {
          jobId: doc.jobId,
          inquiryCodeSnapshot: doc.job.inquiryCode || doc.job.jobTicketNumber,
          actorId: adminId || 'ADMIN',
          actorRole: 'ADMIN',
          action: 'DOCUMENT_DOWNLOADED',
          reason: `Downloaded ${doc.documentName}`,
          source: 'ADMIN_WEB',
          metadata: { documentId: doc.id, filename },
        },
      });

      return {
        filename,
        fileUrl: doc.fileUrl,
        objectKey: doc.objectKey ?? null,
        mimeType: doc.mimeType,
      };
    }

    // Check D2cJobEvidence next
    const evidence = await this.prisma.d2cJobEvidence.findUnique({
      where: { id: documentId },
      include: { job: true },
    });

    if (evidence) {
      const ext = evidence.mimeType.includes('pdf') ? 'pdf' : 'jpg';
      const filename = formatStandardDocumentFilename(evidence.job.customerName, evidence.type, ext);

      await this.prisma.d2cJobAuditLog.create({
        data: {
          jobId: evidence.jobId,
          inquiryCodeSnapshot: evidence.job.inquiryCode || evidence.job.jobTicketNumber,
          actorId: adminId || 'ADMIN',
          actorRole: 'ADMIN',
          action: 'DOCUMENT_DOWNLOADED',
          reason: `Downloaded evidence ${evidence.type}`,
          source: 'ADMIN_WEB',
          metadata: { evidenceId: evidence.id, filename },
        },
      });

      return {
        filename,
        fileUrl: evidence.fileUrl,
        objectKey: evidence.objectKey ?? null,
        mimeType: evidence.mimeType,
      };
    }

    throw new NotFoundException(`Document with ID "${documentId}" not found.`);
  }

  /**
   * 17. Query Global D2C Audit Trail.
   */
  async getAuditLogs(query: D2cAuditLogsQueryDto) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(query.limit) || 30));
    const skip = (page - 1) * limit;

    const where: Prisma.D2cJobAuditLogWhereInput = {};

    if (query.jobId) {
      where.jobId = query.jobId;
    }

    if (query.inquiryCode) {
      where.inquiryCodeSnapshot = { contains: query.inquiryCode.trim(), mode: 'insensitive' };
    }

    if (query.action) {
      where.action = query.action;
    }

    if (query.actorId) {
      where.actorId = query.actorId;
    }

    if (query.search && query.search.trim()) {
      const s = query.search.trim();
      where.OR = [
        { inquiryCodeSnapshot: { contains: s, mode: 'insensitive' } },
        { action: { contains: s, mode: 'insensitive' } },
        { reason: { contains: s, mode: 'insensitive' } },
      ];
    }

    const [total, logs] = await Promise.all([
      this.prisma.d2cJobAuditLog.count({ where }),
      this.prisma.d2cJobAuditLog.findMany({
        where,
        skip,
        take: limit,
        orderBy: { timestamp: 'desc' },
        include: {
          job: {
            select: {
              id: true,
              inquiryCode: true,
              customerName: true,
              brandName: true,
            },
          },
        },
      }),
    ]);

    return {
      success: true,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
      data: logs,
    };
  }

  /**
   * 18. Get Chronological Timeline for a Single Job.
   */
  async getJobTimeline(jobId: string) {
    const job = await this.prisma.d2cOemJob.findUnique({
      where: { id: jobId },
      select: { id: true, inquiryCode: true, jobTicketNumber: true },
    });

    if (!job) {
      throw new NotFoundException(`OEM Service Job "${jobId}" not found.`);
    }

    const [auditLogs, assignments, requests] = await Promise.all([
      this.prisma.d2cJobAuditLog.findMany({
        where: { jobId },
        orderBy: { timestamp: 'desc' },
      }),
      this.prisma.d2cJobAssignment.findMany({
        where: { jobId },
        orderBy: { assignedAt: 'desc' },
        include: {
          technician: {
            select: { id: true, fullName: true, operatingCity: true },
          },
        },
      }),
      this.prisma.d2cApprovalRequest.findMany({
        where: { jobId },
        orderBy: { submittedAt: 'desc' },
        include: {
          technician: { select: { id: true, fullName: true } },
        },
      }),
    ]);

    return {
      success: true,
      data: {
        auditLogs,
        assignments,
        approvalRequests: requests,
      },
    };
  }

  /**
   * 19. Summary Cards / Operational Metrics.
   * High-speed raw SQL CTE query + optional Redis cache (sub-5ms response).
   */
  async getOperationalMetrics() {
    const cacheKey = 'd2c:admin:metrics';
    if (this.redis) {
      const cached = await this.redis.get(cacheKey);
      if (cached) {
        try {
          return { success: true, data: JSON.parse(cached), cached: true };
        } catch {
          // ignore parse error
        }
      }
    }

    try {
      const rows: any[] = await this.prisma.$queryRaw`
        WITH job_counts AS (
          SELECT
            COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE status = 'PENDING_ASSIGNMENT')::int AS unassigned,
            COUNT(*) FILTER (WHERE status = 'ASSIGNED')::int AS assigned,
            COUNT(*) FILTER (WHERE status IN ('IN_PROGRESS', 'ACKNOWLEDGED', 'ON_THE_WAY', 'ARRIVED'))::int AS in_progress,
            COUNT(*) FILTER (WHERE "cancellationStatus" IN ('PENDING_APPROVAL', 'APPROVED_CODE_AWAITED', 'CODE_RECEIVED', 'CRM_PENDING'))::int AS cancellation_pending,
            COUNT(*) FILTER (WHERE "cancellationStatus" = 'CRM_CONFIRMED')::int AS crm_confirmed,
            COUNT(*) FILTER (WHERE status = 'COMPLETED')::int AS completed,
            COUNT(*) FILTER (WHERE "isHighPriority" = true)::int AS high_priority
          FROM "d2c_oem_jobs"
        ),
        approval_counts AS (
          SELECT COUNT(*)::int AS approval_pending
          FROM "d2c_approval_requests"
          WHERE status = 'PENDING_REVIEW'
        )
        SELECT j.*, a.approval_pending
        FROM job_counts j CROSS JOIN approval_counts a;
      `;

      const r = rows && rows[0] ? rows[0] : {};
      const data = {
        total: Number(r.total) || 0,
        unassigned: Number(r.unassigned) || 0,
        assigned: Number(r.assigned) || 0,
        inProgress: Number(r.in_progress) || 0,
        approvalPending: Number(r.approval_pending) || 0,
        cancellationPending: Number(r.cancellation_pending) || 0,
        crmConfirmed: Number(r.crm_confirmed) || 0,
        completed: Number(r.completed) || 0,
        highPriority: Number(r.high_priority) || 0,
      };

      if (this.redis) {
        await this.redis.set(cacheKey, JSON.stringify(data), 30);
      }

      return { success: true, meta: {}, data };
    } catch (err: any) {
      this.logger.warn(`CTE query failed, falling back to count queries: ${err.message}`);
      const [
        total,
        unassigned,
        assigned,
        inProgress,
        approvalPending,
        cancellationPending,
        crmConfirmed,
        completed,
        highPriority,
      ] = await Promise.all([
        this.prisma.d2cOemJob.count(),
        this.prisma.d2cOemJob.count({
          where: { status: D2cJobStatus.PENDING_ASSIGNMENT },
        }),
        this.prisma.d2cOemJob.count({
          where: { status: D2cJobStatus.ASSIGNED },
        }),
        this.prisma.d2cOemJob.count({
          where: {
            status: {
              in: [
                D2cJobStatus.IN_PROGRESS,
                D2cJobStatus.ACKNOWLEDGED,
                D2cJobStatus.ON_THE_WAY,
                D2cJobStatus.ARRIVED,
              ],
            },
          },
        }),
        this.prisma.d2cApprovalRequest.count({
          where: { status: D2cApprovalStatus.PENDING_REVIEW },
        }),
        this.prisma.d2cOemJob.count({
          where: {
            cancellationStatus: {
              in: [
                D2cCancellationStatus.PENDING_APPROVAL,
                D2cCancellationStatus.APPROVED_CODE_AWAITED,
                D2cCancellationStatus.CODE_RECEIVED,
                D2cCancellationStatus.CRM_PENDING,
              ],
            },
          },
        }),
        this.prisma.d2cOemJob.count({
          where: { cancellationStatus: D2cCancellationStatus.CRM_CONFIRMED },
        }),
        this.prisma.d2cOemJob.count({
          where: { status: D2cJobStatus.COMPLETED },
        }),
        this.prisma.d2cOemJob.count({
          where: { isHighPriority: true },
        }),
      ]);

      const data = {
        total,
        unassigned,
        assigned,
        inProgress,
        approvalPending,
        cancellationPending,
        crmConfirmed,
        completed,
        highPriority,
      };

      if (this.redis) {
        await this.redis.set(cacheKey, JSON.stringify(data), 30);
      }

      return { success: true, meta: {}, data };
    }
  }

  /**
   * Enterprise Workspace Batch Loader.
   * Single round-trip retrieval of metrics, initial jobs page, pending approvals,
   * cancellations, completed jobs, and audit logs.
   * Cached in Redis with fast invalidation.
   */
  async getWorkspaceBatch(query: { page?: number; limit?: number }) {
    const page = Math.max(1, Number(query?.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(query?.limit) || 25));
    const cacheKey = `d2c:admin:batch:p${page}_l${limit}`;

    if (this.redis) {
      const cached = await this.redis.get(cacheKey);
      if (cached) {
        try {
          return { success: true, data: JSON.parse(cached), cached: true };
        } catch {}
      }
    }

    // 1. Fast metrics retrieval (Redis cache or single SQL CTE)
    const metricsRes = await this.getOperationalMetrics();

    // 2. Parallel retrieve workspace datasets
    const [
      jobsRes,
      approvalsRes,
      cancellationsRes,
      completedRes,
      auditRes,
      onlineTechsCount,
    ] = await Promise.all([
      this.getJobs({ page, limit, pendingOnly: true }),
      this.getApprovalRequests({ status: D2cApprovalStatus.PENDING_REVIEW, limit: 25 }),
      this.getCancellations({ limit: 25 }),
      this.getCompletedJobs({ limit: 25 }),
      this.getAuditLogs({ limit: 30 }),
      this.prisma.d2cTechnicianProfile.count({ where: { isOnline: true } }),
    ]);

    const batchData = {
      metrics: metricsRes?.data || {},
      jobs: {
        items: jobsRes?.data || [],
        total: jobsRes?.meta?.total || 0,
        page: jobsRes?.meta?.page || 1,
        limit: jobsRes?.meta?.limit || limit,
        totalPages: jobsRes?.meta?.totalPages || 1,
      },
      approvals: {
        items: approvalsRes?.data || [],
        totalPending: approvalsRes?.meta?.total || (approvalsRes?.data?.length || 0),
      },
      cancellations: {
        items: cancellationsRes?.data || [],
        totalActive: cancellationsRes?.meta?.total || (cancellationsRes?.data?.length || 0),
      },
      completed: {
        items: completedRes?.data || [],
        totalCompleted: completedRes?.meta?.total || (completedRes?.data?.length || 0),
      },
      auditLogs: auditRes?.data || [],
      activeTechniciansCount: onlineTechsCount,
      timestamp: new Date().toISOString(),
    };

    if (this.redis) {
      await this.redis.set(cacheKey, JSON.stringify(batchData), 25);
    }

    return {
      success: true,
      meta: {},
      data: batchData,
    };
  }

  /**
   * 20. List D2C Field Technicians with administrative filters.
   */
  async getTechnicians(query: D2cAdminTechniciansQueryDto) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(query.limit) || 20));
    const skip = (page - 1) * limit;

    const where: Prisma.D2cTechnicianProfileWhereInput = {};

    if (query.city) {
      const cityKey = query.city.trim().toUpperCase().replace(/\s+/g, '');
      const mapped = ALLOWED_CITIES_MAP[cityKey];
      if (mapped) where.operatingCity = mapped;
    }

    const isAssignable =
      query.assignable === true || (query.assignable as any) === 'true';

    if (isAssignable) {
      where.onboardingStatus = {
        in: [
          D2cOnboardingStatus.APPROVED,
          D2cOnboardingStatus.UNDER_REVIEW,
          D2cOnboardingStatus.SUBMITTED,
        ],
      };
    } else if (query.status) {
      where.onboardingStatus = query.status;
    }

    if (query.isOnline !== undefined) {
      where.isOnline = Boolean(query.isOnline);
    }

    if (query.search && query.search.trim()) {
      const s = query.search.trim();
      where.OR = [
        { fullName: { contains: s, mode: 'insensitive' } },
        { user: { phone: { contains: s } } },
        { alternatePhone: { contains: s } },
        { servicePincode: { contains: s } },
        { localityArea: { contains: s, mode: 'insensitive' } },
      ];
    }

    // Parallel execution with single raw query for metrics
    const [total, technicians, techMetricsRows] = await Promise.all([
      this.prisma.d2cTechnicianProfile.count({ where }),
      this.prisma.d2cTechnicianProfile.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          user: {
            select: { id: true, phone: true, name: true, createdAt: true },
          },
          _count: {
            select: { assignedJobs: true },
          },
        },
      }),
      this.prisma.$queryRaw<any[]>`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE "onboardingStatus" IN ('SUBMITTED', 'UNDER_REVIEW'))::int AS pending_count,
          COUNT(*) FILTER (WHERE "onboardingStatus" = 'APPROVED')::int AS approved_count,
          COUNT(*) FILTER (WHERE "onboardingStatus" = 'REJECTED')::int AS rejected_count,
          COUNT(*) FILTER (WHERE "onboardingStatus" = 'SUSPENDED')::int AS suspended_count,
          COUNT(*) FILTER (WHERE "isOnline" = true)::int AS online_count
        FROM "d2c_technician_profiles";
      `.catch(() => null),
    ]);

    const m = techMetricsRows && techMetricsRows[0] ? techMetricsRows[0] : {};

    const resolvedTechnicians = await Promise.all(
      technicians.map((tech) => this.resolveD2cTechnicianUrls(tech)),
    );

    return {
      success: true,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
      metrics: {
        total: Number(m.total) || 0,
        pendingCount: Number(m.pending_count) || 0,
        approvedCount: Number(m.approved_count) || 0,
        rejectedCount: Number(m.rejected_count) || 0,
        suspendedCount: Number(m.suspended_count) || 0,
        onlineCount: Number(m.online_count) || 0,
      },
      data: resolvedTechnicians,
    };
  }

  /**
   * 21. Get Single D2C Technician Full Audit Profile.
   */
  async getTechnicianById(id: string) {
    const tech = await this.prisma.d2cTechnicianProfile.findUnique({
      where: { id },
      include: {
        user: { select: { id: true, phone: true, name: true, createdAt: true } },
        assignedJobs: {
          take: 10,
          orderBy: { appointmentDate: 'desc' },
          select: {
            id: true,
            jobTicketNumber: true,
            brandName: true,
            status: true,
            appointmentDate: true,
            customerName: true,
          },
        },
      },
    });

    if (!tech) {
      throw new NotFoundException(`D2C Technician "${id}" not found.`);
    }

    return this.resolveD2cTechnicianUrls(tech);
  }

  async getTechnicianKycDocumentMeta(
    id: string,
    docType: string,
  ): Promise<{ objectKey: string | null; rawRef: string; filename: string }> {
    const normalized = (docType || '').trim().toLowerCase();
    const fieldMap: Record<string, 'profilePhotoUrl' | 'aadhaarPhotoUrl' | 'drivingLicenseUrl'> = {
      profile: 'profilePhotoUrl',
      profilephoto: 'profilePhotoUrl',
      aadhaar: 'aadhaarPhotoUrl',
      license: 'drivingLicenseUrl',
      drivinglicense: 'drivingLicenseUrl',
    };
    const field = fieldMap[normalized];
    if (!field) {
      throw new BadRequestException(
        `Unsupported KYC document type "${docType}". Expected profile, aadhaar, or license.`,
      );
    }

    const tech = await this.prisma.d2cTechnicianProfile.findUnique({
      where: { id },
      select: {
        id: true,
        fullName: true,
        profilePhotoUrl: true,
        aadhaarPhotoUrl: true,
        drivingLicenseUrl: true,
      },
    });

    if (!tech) {
      throw new NotFoundException(`D2C Technician "${id}" not found.`);
    }

    const rawRef = tech[field];
    if (!rawRef) {
      throw new NotFoundException(`D2C Technician "${id}" has no ${normalized} document on file.`);
    }

    const objectKey = extractCanonicalKey(rawRef);
    const ext = (objectKey || rawRef).split('?')[0].split('.').pop()?.toLowerCase() || 'jpg';
    const filename = formatStandardDocumentFilename(tech.fullName || id, normalized, ext);

    return {
      objectKey,
      rawRef,
      filename,
    };
  }

  /**
   * 22. Update Technician Onboarding Status (Approve/Reject/Suspend).
   */
  async updateTechnicianStatus(
    id: string,
    dto: D2cUpdateTechnicianStatusDto,
    adminId?: string,
  ) {
    const tech = await this.prisma.d2cTechnicianProfile.findUnique({
      where: { id },
    });

    if (!tech) {
      throw new NotFoundException(`D2C Technician "${id}" not found.`);
    }

    const isApproved = dto.status === D2cOnboardingStatus.APPROVED;
    const shouldGoOffline =
      dto.status === D2cOnboardingStatus.SUSPENDED ||
      dto.status === D2cOnboardingStatus.REJECTED;

    const updated = await this.prisma.d2cTechnicianProfile.update({
      where: { id },
      data: {
        onboardingStatus: dto.status,
        ...(shouldGoOffline ? { isOnline: false } : {}),
        ...(isApproved
          ? {
              approvedAt: new Date(),
              approvedByAdminId: adminId || 'ADMIN',
            }
          : {}),
      },
    });

    this.logger.log(
      `Technician ${id} status updated to ${dto.status} by Admin ${adminId || 'ADMIN'}`,
    );

    // Notify technician of account status change in real time
    try {
      await this.dispatchIsolatedTechnicianNotification({
        technicianId: tech.id,
        userId: tech.userId,
        type: isApproved ? 'D2C_ONBOARDING_APPROVED' : 'D2C_ONBOARDING_STATUS_CHANGED',
        title: isApproved ? 'Onboarding Approved! Welcome to Mubryx' : `Account Status: ${dto.status}`,
        message: isApproved
          ? 'Your D2C field technician profile has been approved. You are now authorized to receive OEM tickets.'
          : (dto.adminRemarks || `Your technician onboarding status has been updated to ${dto.status}.`),
        metadata: {
          status: dto.status,
          adminRemarks: dto.adminRemarks,
        },
        socketEvent: 'd2c:profile:updated',
      });
    } catch (err: any) {
      this.logger.warn(`Failed to dispatch status notice to technician ${id}: ${err?.message}`);
    }

    await this.invalidateD2cCache();

    return {
      success: true,
      message: `Technician onboarding status updated to "${dto.status}".`,
      data: updated,
    };
  }

  /**
   * Enterprise Isolated Notification Dispatcher:
   * Guarantees that only the targeted technician receives the notification, both in the
   * database (strictly filtered by recipientId: userId) and via push / real-time socket.
   */
  async dispatchIsolatedTechnicianNotification(params: {
    technicianId?: string | null;
    userId?: string | null;
    type: string;
    title: string;
    message: string;
    metadata?: Record<string, any>;
    socketEvent?: string;
  }) {
    try {
      let targetUserId = params.userId;
      let targetTechnicianId = params.technicianId;

      if (!targetUserId && targetTechnicianId) {
        const profile = await this.prisma.d2cTechnicianProfile.findUnique({
          where: { id: targetTechnicianId },
          select: { userId: true },
        });
        targetUserId = profile?.userId;
      } else if (!targetTechnicianId && targetUserId) {
        const profile = await this.prisma.d2cTechnicianProfile.findUnique({
          where: { userId: targetUserId },
          select: { id: true },
        });
        targetTechnicianId = profile?.id;
      }

      if (!targetUserId) {
        this.logger.warn(`Cannot dispatch isolated notification: no target userId resolved`);
        return;
      }

      const socketPayload = {
        jobId: params.metadata?.jobId || null,
        jobTicketNumber: params.metadata?.jobTicketNumber || null,
        type: params.type,
        title: params.title,
        message: params.message,
        metadata: params.metadata || {},
        sentAt: new Date().toISOString(),
      };

      // 1. Isolated Realtime Socket Broadcast (Dedicated D2C rooms only)
      // Uses emitToRooms with combined array so Socket.IO natively deduplicates connected clients
      const targetRooms: string[] = [];
      if (targetTechnicianId) {
        targetRooms.push(`d2c:technician:${targetTechnicianId}`);
      }
      if (targetUserId) {
        targetRooms.push(`d2c:user:${targetUserId}`);
      }
      if (targetRooms.length > 0) {
        this.realtimeService.emitToRooms(
          targetRooms,
          params.socketEvent || 'd2c:notification',
          socketPayload,
        );
      }

      // 2. Persist in database strictly isolated to target technician's user account
      await this.prisma.notification.create({
        data: {
          recipientId: targetUserId,
          type: params.type,
          title: params.title,
          message: params.message,
          bookingId: null,
          metadata: {
            isD2c: true,
            ...(params.metadata || {}),
          },
        },
      });

      // 3. High-Priority FCM Push Notification to technician's mobile device
      if (this.notificationsService) {
        await this.notificationsService.sendD2cNotification(
          targetUserId,
          params.title,
          params.message,
          {
            type: params.type,
            ...(params.metadata || {}),
          },
          'd2c_service_jobs',
        );
      }
    } catch (err: any) {
      this.logger.warn(`Failed to dispatch isolated technician notification: ${err?.message}`);
    }
  }

  /**
   * Private: Dispatches Socket.IO notification, FCM push notification, and persists D2C Notification for the assigned technician.
   */
  private async dispatchAssignmentRealtimeEvent(
    technicianId: string,
    job: any,
    userId?: string,
  ) {
    try {
      let targetUserId = userId;
      if (!targetUserId && technicianId) {
        const profile = await this.prisma.d2cTechnicianProfile.findUnique({
          where: { id: technicianId },
          select: { userId: true },
        });
        targetUserId = profile?.userId;
      }

      const payload = {
        jobId: job.id,
        jobTicketNumber: job.jobTicketNumber,
        inquiryCode: job.inquiryCode,
        brandName: job.brandName,
        customerName: job.customerName,
        customerPhone: job.customerPhone,
        serviceAddress: job.serviceAddress,
        city: job.city,
        applianceCategory: job.applianceCategory,
        reportedFault: job.reportedFault,
        appointmentDate: job.appointmentDate,
        timeSlot: job.timeSlot,
        status: job.status,
        isHighPriority: job.isHighPriority,
      };

      const targetRooms = [`d2c:technician:${technicianId}`];
      if (targetUserId) {
        targetRooms.push(`d2c:user:${targetUserId}`);
      }
      this.realtimeService.emitToRooms(targetRooms, 'd2c:job:assigned', payload);

      if (targetUserId) {
        // Authoritatively persist D2C job notification in DB
        await this.prisma.notification.create({
          data: {
            recipientId: targetUserId,
            type: 'D2C_JOB_ASSIGNED',
            title: `New OEM Ticket: ${job.brandName || 'OEM'} (${job.jobTicketNumber || 'Assigned'})`,
            message: `${job.brandName || 'OEM'} ${job.applianceCategory || 'Service'} • Ticket #${job.jobTicketNumber || 'N/A'}${job.city ? ' • ' + job.city : ''}`,
            bookingId: null,
            metadata: {
              isD2c: true,
              jobId: job.id,
              jobTicketNumber: job.jobTicketNumber,
              brandName: job.brandName,
              applianceCategory: job.applianceCategory,
              customerName: job.customerName,
              customerPhone: job.customerPhone,
              serviceAddress: job.serviceAddress,
              city: job.city,
              appointmentDate: job.appointmentDate,
              timeSlot: job.timeSlot,
            },
          },
        });

        // FCM Push Notification to technician
        if (this.notificationsService) {
          await this.notificationsService.sendD2cNotification(
            targetUserId,
            `New Job Assigned: ${job.brandName || 'OEM'} #${job.jobTicketNumber}`,
            `${job.customerName || 'Customer'} • ${job.applianceCategory || 'Appliance'} • ${job.timeSlot || 'Scheduled'}`,
            {
              jobId: job.id,
              jobTicketNumber: job.jobTicketNumber,
              type: 'D2C_JOB_ASSIGNED',
            },
            'new_job_assignments',
            'new_job_alert',
          );
        }
      }
    } catch (err) {
      this.logger.warn(
        `Failed to broadcast realtime event for assigned job ${job.id}:`,
        err,
      );
    }
  }
}
