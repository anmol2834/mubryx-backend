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
import {
  STORAGE_PROVIDER,
  StorageProvider,
} from '../../../infrastructure/storage/storage.provider';
import { AuditLogService } from './audit-log.service';
import { AdminTechniciansQueryDto } from '../dto/admin-query.dto';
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
    @Inject(STORAGE_PROVIDER) private readonly storageProvider: StorageProvider,
  ) {}

  async getTechnicians(query: AdminTechniciansQueryDto) {
    const page = Math.max(1, query.page || 1);
    const limit = Math.min(100, Math.max(1, query.limit || 20));
    const skip = (page - 1) * limit;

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

    const [total, items] = await Promise.all([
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
          documents: true,
          bankDetails: true,
          skills: { select: { id: true, name: true, slug: true } },
          wallet: { select: { availableBalance: true } },
        },
      }),
    ]);

    return {
      items,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  async getTechnicianById(id: string) {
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

    return updated;
  }

  async getDocumentSignedUrl(technicianId: string, documentId: string) {
    const doc = await this.prisma.technicianDocument.findFirst({
      where: { id: documentId, technicianId },
    });

    if (!doc) {
      throw new NotFoundException('Document not found for this technician');
    }

    const signedUrl = await this.storageProvider.getSignedUrl(doc.objectKey, 3600);

    return {
      url: signedUrl,
      type: doc.type,
      mimeType: doc.mimeType,
      expiresIn: 3600,
    };
  }
}
