import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../../../prisma/prisma.service';
import {
  STORAGE_PROVIDER,
  StorageProvider,
} from '../../../../infrastructure/storage/storage.provider';
import { resolveStoredMediaUrl } from '../../../../infrastructure/storage/media-key.util';
import {
  D2cCity,
  D2cCrmSyncStatus,
  D2cJobStatus,
  Prisma,
} from '../../../../generated/prisma/client';
import {
  D2cCrmSyncQueueQueryDto,
  D2cUpdateCrmSyncStatusDto,
} from '../dto/d2c-admin-crm-sync.dto';

const ALLOWED_CITIES_MAP: Record<string, D2cCity> = {
  AHMEDABAD: D2cCity.AHMEDABAD,
  GANDHINAGAR: D2cCity.GANDHINAGAR,
  MUMBAI: D2cCity.MUMBAI,
  CHENNAI: D2cCity.CHENNAI,
};

@Injectable()
export class D2cAdminCrmSyncService {
  private readonly logger = new Logger(D2cAdminCrmSyncService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional()
    @Inject(STORAGE_PROVIDER)
    private readonly storageProvider?: StorageProvider,
  ) {}

  /**
   * 1. Get Admin CRM Sync Queue.
   * Shows completed jobs waiting to be manually entered into external brand CRMs.
   */
  async getCrmSyncQueue(query: D2cCrmSyncQueueQueryDto) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(query.limit) || 20));
    const skip = (page - 1) * limit;

    const where: Prisma.D2cOemJobWhereInput = {
      status: D2cJobStatus.COMPLETED,
    };

    if (query.syncStatus) {
      where.crmSyncStatus = query.syncStatus;
    } else {
      where.crmSyncStatus = D2cCrmSyncStatus.PENDING_SYNC;
    }

    if (query.brand) {
      where.brandName = { equals: query.brand.trim(), mode: 'insensitive' };
    }

    if (query.city) {
      const cityKey = query.city.trim().toUpperCase().replace(/\s+/g, '');
      const mapped = ALLOWED_CITIES_MAP[cityKey];
      if (mapped) where.city = mapped;
    }

    if (query.search && query.search.trim()) {
      const s = query.search.trim();
      where.OR = [
        { jobTicketNumber: { contains: s, mode: 'insensitive' } },
        { customerName: { contains: s, mode: 'insensitive' } },
        { customerPhone: { contains: s } },
        { verifiedModel: { contains: s, mode: 'insensitive' } },
        { verifiedSerial: { contains: s, mode: 'insensitive' } },
      ];
    }

    const [total, jobs] = await Promise.all([
      this.prisma.d2cOemJob.count({ where }),
      this.prisma.d2cOemJob.findMany({
        where,
        skip,
        take: limit,
        orderBy: { completedAt: 'asc' }, // FIFO: oldest completed jobs first
        include: {
          assignedTechnician: {
            select: {
              id: true,
              fullName: true,
              operatingCity: true,
              user: { select: { phone: true } },
            },
          },
          _count: {
            select: { evidences: true },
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
        pendingCount: total,
      },
      data: jobs,
    };
  }

  /**
   * 2. Get Consolidated Post-Service Audit Package for single job.
   * Consolidates all evidentiary photos, nameplate data, and completion proof for copying into OEM portal.
   */
  async getJobAuditDetails(jobId: string) {
    const job = await this.prisma.d2cOemJob.findUnique({
      where: { id: jobId },
      include: {
        assignedTechnician: {
          select: {
            id: true,
            fullName: true,
            operatingCity: true,
            alternatePhone: true,
            user: { select: { id: true, phone: true } },
          },
        },
        evidences: {
          orderBy: { uploadedAt: 'asc' },
        },
      },
    });

    if (!job) {
      throw new NotFoundException(`OEM Service Job "${jobId}" not found.`);
    }

    const nameplateEvidence = job.evidences.find(
      (e) => e.type === 'NAMEPLATE_SCAN',
    );
    const prePhotos = job.evidences.filter(
      (e) => e.type === 'PRE_INSPECTION_PHOTO',
    );
    const postPhotos = job.evidences.filter(
      (e) => e.type === 'POST_REPAIR_PHOTO',
    );
    const jobSheets = job.evidences.filter(
      (e) => e.type === 'JOB_SHEET_DOCUMENT',
    );

    const resolveEvidenceUrl = async (ev: { objectKey?: string | null; fileUrl?: string | null }) =>
      (await resolveStoredMediaUrl(this.storageProvider, ev.objectKey || ev.fileUrl, 7200)) ||
      ev.fileUrl ||
      null;

    return {
      success: true,
      data: {
        jobId: job.id,
        ticketNumber: job.jobTicketNumber,
        brand: job.brandName,
        customer: {
          name: job.customerName,
          phone: job.customerPhone,
          alternatePhone: job.alternatePhone,
          address: job.serviceAddress,
          city: job.city,
          pinCode: job.pinCode,
        },
        equipment: {
          category: job.applianceCategory,
          reportedModel: job.modelNumber,
          reportedSerial: job.serialNumber,
          warrantyType: job.warrantyType,
          reportedFault: job.reportedFault,
        },
        fieldExecution: {
          verifiedModel: job.verifiedModel || job.modelNumber,
          verifiedSerial: job.verifiedSerial || job.serialNumber,
          completionOutcome: job.completionOutcome,
          completionRemark: job.completionRemark,
          customerFeedbackScore: job.customerFeedbackScore,
          appointmentDate: job.appointmentDate,
          timeSlot: job.timeSlot,
          completedAt: job.completedAt,
          technician: job.assignedTechnician,
        },
        evidenceSummary: {
          totalFiles: job.evidences.length,
          nameplateScan: nameplateEvidence
            ? {
                url: await resolveEvidenceUrl(nameplateEvidence),
                checksum: nameplateEvidence.checksumSha256,
                uploadedAt: nameplateEvidence.uploadedAt,
              }
            : null,
          preInspectionPhotos: await Promise.all(
            prePhotos.map(async (p) => ({
              id: p.id,
              url: await resolveEvidenceUrl(p),
              checksum: p.checksumSha256,
              uploadedAt: p.uploadedAt,
            })),
          ),
          postRepairPhotos: await Promise.all(
            postPhotos.map(async (p) => ({
              id: p.id,
              url: await resolveEvidenceUrl(p),
              checksum: p.checksumSha256,
              uploadedAt: p.uploadedAt,
            })),
          ),
          jobSheets: await Promise.all(
            jobSheets.map(async (s) => ({
              id: s.id,
              url: await resolveEvidenceUrl(s),
              checksum: s.checksumSha256,
              uploadedAt: s.uploadedAt,
            })),
          ),
        },
        crmSyncStatus: {
          status: job.crmSyncStatus,
          syncedAt: job.crmSyncedAt,
          syncedByAdminId: job.crmSyncedByAdminId,
          syncNotes: job.crmSyncNotes,
        },
      },
    };
  }

  /**
   * 3. Update Manual Brand CRM Sync Status.
   * Admin records that this completed job has been successfully input into the OEM's external CRM portal.
   */
  async updateCrmSyncStatus(
    jobId: string,
    dto: D2cUpdateCrmSyncStatusDto,
    adminId: string,
  ) {
    const job = await this.prisma.d2cOemJob.findUnique({
      where: { id: jobId },
    });

    if (!job) {
      throw new NotFoundException(`OEM Service Job "${jobId}" not found.`);
    }

    if (job.status !== D2cJobStatus.COMPLETED) {
      throw new BadRequestException(
        `Cannot update CRM sync status for job with status "${job.status}". Job must be COMPLETED first.`,
      );
    }

    const noteChunks = [
      dto.crmTicketCloseReference
        ? `Brand CRM Ref: ${dto.crmTicketCloseReference}`
        : null,
      dto.syncNotes ? dto.syncNotes : null,
    ].filter(Boolean);

    const consolidatedNotes = noteChunks.length > 0 ? noteChunks.join(' | ') : null;

    const updated = await this.prisma.d2cOemJob.update({
      where: { id: jobId },
      data: {
        crmSyncStatus: dto.status,
        crmSyncedAt: new Date(),
        crmSyncedByAdminId: adminId || 'ADMIN',
        ...(consolidatedNotes ? { crmSyncNotes: consolidatedNotes } : {}),
      },
    });

    this.logger.log(
      `Job ${job.jobTicketNumber} CRM Sync Status updated to ${dto.status} by Admin ${adminId}`,
    );

    return {
      success: true,
      message: `Job ${job.jobTicketNumber} CRM sync status updated to "${dto.status}".`,
      data: updated,
    };
  }

  /**
   * 4. Aggregate CRM Sync Statistics.
   */
  async getCrmSyncStats() {
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const [pendingSyncCount, syncedTodayCount, syncRejectedCount, totalCompleted] =
      await Promise.all([
        this.prisma.d2cOemJob.count({
          where: {
            status: D2cJobStatus.COMPLETED,
            crmSyncStatus: D2cCrmSyncStatus.PENDING_SYNC,
          },
        }),
        this.prisma.d2cOemJob.count({
          where: {
            crmSyncStatus: D2cCrmSyncStatus.SYNCED_TO_CRM,
            crmSyncedAt: { gte: todayStart },
          },
        }),
        this.prisma.d2cOemJob.count({
          where: {
            crmSyncStatus: D2cCrmSyncStatus.SYNC_REJECTED,
          },
        }),
        this.prisma.d2cOemJob.count({
          where: { status: D2cJobStatus.COMPLETED },
        }),
      ]);

    return {
      success: true,
      data: {
        pendingSyncCount,
        syncedTodayCount,
        syncRejectedCount,
        totalCompleted,
      },
    };
  }
}
