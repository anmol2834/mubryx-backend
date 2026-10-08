import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Inject,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { RealtimeService } from '../../../realtime/services/realtime.service';
import { REALTIME_EVENTS } from '../../../realtime/constants/realtime-events.constant';
import { NotificationsService } from '../../notifications/notifications.service';
import { RedisService } from '../../../infrastructure/redis/redis.service';
import {
  STORAGE_PROVIDER,
  StorageProvider,
} from '../../../infrastructure/storage/storage.provider';
import { AuditLogService } from './audit-log.service';
import { AdminTechniciansQueryDto, AdminDocumentsQueryDto } from '../dto/admin-query.dto';
import { AdminUpdateTechnicianStatusDto } from '../dto/update-technician-status.dto';
import { OnboardingStatus, Prisma } from '../../../generated/prisma/client';

@Injectable()
export class AdminTechniciansService {
  private readonly logger = new Logger(AdminTechniciansService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtimeService: RealtimeService,
    private readonly notificationsService: NotificationsService,
    private readonly auditLogService: AuditLogService,
    private readonly redis: RedisService,
    @Inject(STORAGE_PROVIDER) private readonly storageProvider: StorageProvider,
  ) {}

  async getTechnicians(query: AdminTechniciansQueryDto, forceRefresh = false) {
    const page = Math.max(1, query.page || 1);
    const limit = Math.min(100, Math.max(1, query.limit || 20));
    const skip = (page - 1) * limit;

    const cacheKey = `cache:admin:technicians:p=${page}:l=${limit}:s=${query.status || 'all'}:c=${query.city ? encodeURIComponent(query.city.trim()) : 'all'}:q=${query.search ? encodeURIComponent(query.search.trim()) : ''}`;

    if (!forceRefresh) {
      try {
        const cached = await this.redis.get(cacheKey);
        if (cached) {
          return JSON.parse(cached);
        }
      } catch (err: any) {
        this.logger.warn(`Redis get error in technicians: ${err?.message}`);
      }
    }

    const where: Prisma.TechnicianProfileWhereInput = {};

    if (query.status && Object.values(OnboardingStatus).includes(query.status as OnboardingStatus)) {
      where.onboardingStatus = query.status as OnboardingStatus;
    }

    if (query.city && query.city.trim().length > 0) {
      where.currentCity = { equals: query.city.trim(), mode: 'insensitive' };
    }

    if (query.search && query.search.trim().length > 0) {
      const s = query.search.trim();
      where.OR = [
        { fullName: { contains: s, mode: 'insensitive' } },
        { contact: { contains: s } },
        { currentCity: { contains: s, mode: 'insensitive' } },
        { user: { phone: { contains: s } } },
        { user: { name: { contains: s, mode: 'insensitive' } } },
      ];
    }

    const [total, items, totalAll, approvedCount, pendingCount, suspendedCount] = await Promise.all([
      this.prisma.technicianProfile.count({ where }),
      this.prisma.technicianProfile.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          user: {
            select: { id: true, phone: true, name: true, email: true, isActive: true },
          },
          skills: { select: { id: true, name: true, slug: true } },
          wallet: { select: { availableBalance: true } },
          documents: true,
        },
      }),
      this.prisma.technicianProfile.count(),
      this.prisma.technicianProfile.count({ where: { onboardingStatus: OnboardingStatus.APPROVED } }),
      this.prisma.technicianProfile.count({ where: { onboardingStatus: { in: [OnboardingStatus.SUBMITTED, OnboardingStatus.UNDER_REVIEW] } } }),
      this.prisma.technicianProfile.count({ where: { onboardingStatus: OnboardingStatus.SUSPENDED } }),
    ]);

    const result = {
      items,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      metrics: {
        total: totalAll,
        approved: approvedCount,
        pending: pendingCount,
        suspended: suspendedCount,
      },
    };

    try {
      await this.redis.set(cacheKey, JSON.stringify(result), 20);
    } catch {}

    return result;
  }

  async getTechnicianById(id: string, forceRefresh = false) {
    const cacheKey = `cache:admin:technician:${id}`;
    if (!forceRefresh) {
      try {
        const cached = await this.redis.get(cacheKey);
        if (cached) return JSON.parse(cached);
      } catch {}
    }

    const technician = await this.prisma.technicianProfile.findUnique({
      where: { id },
      include: {
        user: true,
        documents: true,
        bankDetails: true,
        experiences: true,
        skills: true,
        wallet: true,
      },
    });

    if (!technician) {
      throw new NotFoundException(`Technician with ID "${id}" not found`);
    }

    try {
      await this.redis.set(cacheKey, JSON.stringify(technician), 30);
    } catch {}

    return technician;
  }

  async updateTechnicianStatus(
    id: string,
    dto: AdminUpdateTechnicianStatusDto,
    adminUserId: string,
    ipAddress?: string,
    userAgent?: string,
  ) {
    const current = await this.prisma.technicianProfile.findUnique({
      where: { id },
      include: { user: true },
    });

    if (!current) {
      throw new NotFoundException(`Technician with ID "${id}" not found`);
    }

    const updated = await this.prisma.technicianProfile.update({
      where: { id },
      data: {
        onboardingStatus: dto.status,
      },
      include: { user: true },
    });

    // Write persistent security audit log
    await this.auditLogService.log({
      userId: adminUserId,
      action: 'ADMIN_TECHNICIAN_STATUS_UPDATE',
      resourceType: 'TECHNICIAN',
      resourceId: id,
      details: {
        fromStatus: current.onboardingStatus,
        toStatus: dto.status,
        reason: dto.reason,
        technicianName: current.fullName,
        phone: current.user?.phone,
      },
      ipAddress,
      userAgent,
      status: 'SUCCESS',
    });

    // Notify technician via realtime socket if connected
    if (current.userId) {
      this.realtimeService.emitToTechnician(
        current.userId,
        REALTIME_EVENTS.TECHNICIAN.PERFORMANCE_UPDATED,
        {
          technicianId: id,
          onboardingStatus: dto.status,
          reason: dto.reason,
          updatedAt: new Date().toISOString(),
        },
      );

      // Send push notification
      const statusTitle =
        dto.status === OnboardingStatus.APPROVED
          ? 'Onboarding Approved! 🎉'
          : dto.status === OnboardingStatus.REJECTED
          ? 'Onboarding Update'
          : 'Profile Status Changed';

      const statusBody =
        dto.status === OnboardingStatus.APPROVED
          ? 'Congratulations! Your Mubryx technician profile has been approved. You can now go online to accept jobs.'
          : dto.reason || `Your verification status was updated to ${dto.status}.`;

      this.notificationsService
        .sendBookingUpdate(current.userId, statusTitle, statusBody, {
          type: 'TECHNICIAN_STATUS_UPDATE',
          status: dto.status,
        })
        .catch((err: any) => {
          this.logger.warn(`Failed to send push notification to technician: ${err?.message}`);
        });
    }

    // Invalidate technician lists, individual technician, and operations overview in Redis
    try {
      await Promise.all([
        this.redis.del(`cache:admin:technician:${id}`),
        this.redis.delByPattern('cache:admin:technicians:*'),
        this.redis.del('cache:admin:dashboard:operations-overview'),
        this.redis.del('cache:admin:dashboard:stats'),
        this.redis.del('cache:admin:live-ops'),
        this.redis.delByPattern('cache:admin:documents:*'),
      ]);
    } catch {}

    return updated;
  }

  async getDocumentSignedUrl(technicianId: string, documentId: string) {
    const doc = await this.prisma.technicianDocument.findFirst({
      where: { id: documentId, technicianId },
    });

    if (!doc) {
      throw new NotFoundException('Document not found for this technician');
    }

    const signedUrl = await this.storageProvider.getSignedUrl(doc.objectKey, 7200);

    return {
      url: signedUrl,
      type: doc.type,
      mimeType: doc.mimeType,
      expiresIn: 7200,
    };
  }

  async getDocumentSignedUrlById(documentId: string) {
    const doc = await this.prisma.technicianDocument.findUnique({
      where: { id: documentId },
      include: {
        technician: {
          select: {
            id: true,
            fullName: true,
            contact: true,
            currentCity: true,
          },
        },
      },
    });

    if (!doc) {
      throw new NotFoundException('Document record not found');
    }

    const signedUrl = await this.storageProvider.getSignedUrl(doc.objectKey, 7200);

    return {
      id: doc.id,
      url: signedUrl,
      type: doc.type,
      mimeType: doc.mimeType,
      objectKey: doc.objectKey,
      technician: doc.technician,
      expiresIn: 7200,
    };
  }

  async getDocuments(query: AdminDocumentsQueryDto, forceRefresh = false) {
    const page = Math.max(1, query.page || 1);
    const limit = Math.min(100, Math.max(1, query.limit || 50));
    const skip = (page - 1) * limit;

    const cacheKey = `cache:admin:documents:p=${page}:l=${limit}:t=${query.type || 'all'}:s=${query.status || 'all'}:q=${query.search ? encodeURIComponent(query.search.trim()) : ''}:tech=${query.technicianId || 'all'}`;

    if (!forceRefresh) {
      try {
        const cached = await this.redis.get(cacheKey);
        if (cached) return JSON.parse(cached);
      } catch {}
    }

    const where: Prisma.TechnicianDocumentWhereInput = {};

    if (query.type && query.type !== 'ALL') {
      where.type = query.type as any;
    }

    if (query.technicianId) {
      where.technicianId = query.technicianId;
    }

    if (query.status && query.status !== 'ALL') {
      where.technician = {
        onboardingStatus: query.status as any,
      };
    }

    if (query.search && query.search.trim().length > 0) {
      const s = query.search.trim();
      where.OR = [
        { objectKey: { contains: s, mode: 'insensitive' } },
        { id: { contains: s } },
        {
          technician: {
            OR: [
              { fullName: { contains: s, mode: 'insensitive' } },
              { contact: { contains: s } },
              { currentCity: { contains: s, mode: 'insensitive' } },
              { user: { phone: { contains: s } } },
              { user: { name: { contains: s, mode: 'insensitive' } } },
            ],
          },
        },
      ];
    }

    const [total, rawDocs, aadhaarCount, panCount, dlCount, passportCount, voterIdCount] =
      await Promise.all([
        this.prisma.technicianDocument.count({ where }),
        this.prisma.technicianDocument.findMany({
          where,
          skip,
          take: limit,
          orderBy: { createdAt: 'desc' },
          include: {
            technician: {
              select: {
                id: true,
                fullName: true,
                contact: true,
                currentCity: true,
                currentState: true,
                onboardingStatus: true,
                createdAt: true,
                user: {
                  select: {
                    id: true,
                    phone: true,
                    name: true,
                    email: true,
                  },
                },
              },
            },
          },
        }),
        this.prisma.technicianDocument.count({ where: { type: 'AADHAAR' as any } }),
        this.prisma.technicianDocument.count({ where: { type: 'PAN' as any } }),
        this.prisma.technicianDocument.count({ where: { type: 'DRIVING_LICENSE' as any } }),
        this.prisma.technicianDocument.count({ where: { type: 'PASSPORT' as any } }),
        this.prisma.technicianDocument.count({ where: { type: 'VOTER_ID' as any } }),
      ]);

    // Generate signed URLs in parallel (purely local HMAC cryptographic signing via Wasabi provider)
    const items = await Promise.all(
      rawDocs.map(async (doc) => {
        let signedUrl: string | null = null;
        try {
          signedUrl = await this.storageProvider.getSignedUrl(doc.objectKey, 7200);
        } catch (err) {
          this.logger.warn(`Failed to sign URL for ${doc.objectKey}: ${err}`);
        }

        const filename = doc.objectKey.split('/').pop() || doc.objectKey;

        return {
          id: doc.id,
          type: doc.type,
          documentNumber: filename,
          objectKey: doc.objectKey,
          fileSize: doc.fileSize,
          mimeType: doc.mimeType,
          status: doc.technician?.onboardingStatus === 'APPROVED' ? 'VERIFIED' : 'PENDING',
          rejectionReason: null,
          signedUrl,
          previewUrl: signedUrl,
          createdAt: doc.createdAt,
          updatedAt: doc.updatedAt,
          technician: {
            id: doc.technician?.id || doc.technicianId,
            fullName: doc.technician?.fullName || doc.technician?.user?.name || 'Technician',
            phone: doc.technician?.contact || doc.technician?.user?.phone || 'N/A',
            city: doc.technician?.currentCity || 'N/A',
            state: doc.technician?.currentState || null,
            onboardingStatus: doc.technician?.onboardingStatus || 'SUBMITTED',
          },
        };
      }),
    );

    const result = {
      items,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      metrics: {
        total,
        aadhaar: aadhaarCount,
        pan: panCount,
        drivingLicense: dlCount,
        passport: passportCount,
        voterId: voterIdCount,
        pending: items.filter((d) => d.status === 'PENDING').length,
        verified: items.filter((d) => d.status === 'VERIFIED').length,
      },
    };

    try {
      await this.redis.set(cacheKey, JSON.stringify(result), 30);
    } catch {}

    return result;
  }
}
