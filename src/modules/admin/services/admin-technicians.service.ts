import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ServiceUnavailableException,
  Inject,
  Logger,
} from '@nestjs/common';
import { join } from 'path';
import { existsSync, readFileSync } from 'fs';
import { PrismaService } from '../../../prisma/prisma.service';
import { RealtimeService } from '../../../realtime/services/realtime.service';
import { REALTIME_EVENTS } from '../../../realtime/constants/realtime-events.constant';
import { NotificationsService } from '../../notifications/notifications.service';
import { RedisService } from '../../../infrastructure/redis/redis.service';
import {
  STORAGE_PROVIDER,
  StorageProvider,
} from '../../../infrastructure/storage/storage.provider';
import { resolveStoredMediaUrl } from '../../../infrastructure/storage/media-key.util';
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
          bankDetails: true,
          documents: true,
        },
      }),
      this.prisma.technicianProfile.count(),
      this.prisma.technicianProfile.count({ where: { onboardingStatus: OnboardingStatus.APPROVED } }),
      this.prisma.technicianProfile.count({ where: { onboardingStatus: { in: [OnboardingStatus.SUBMITTED, OnboardingStatus.UNDER_REVIEW] } } }),
      this.prisma.technicianProfile.count({ where: { onboardingStatus: OnboardingStatus.SUSPENDED } }),
    ]);

    const mappedItems = await Promise.all(
      items.map(async (t) => {
        const signedPhoto = await resolveStoredMediaUrl(
          this.storageProvider,
          t.profilePhoto,
          7200,
        );
        return {
          ...t,
          profilePhoto: signedPhoto,
        };
      }),
    );

    const result = {
      items: mappedItems,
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
        bookings: {
          take: 15,
          orderBy: { createdAt: 'desc' },
          include: {
            customer: {
              select: {
                id: true,
                name: true,
                phone: true,
              },
            },
          },
        },
        dispatches: {
          take: 15,
          orderBy: { createdAt: 'desc' },
          include: {
            booking: {
              select: {
                id: true,
                bookingNumber: true,
                status: true,
                totalAmount: true,
                scheduledAt: true,
                customer: {
                  select: { name: true, phone: true },
                },
              },
            },
          },
        },
      },
    });

    if (!technician) {
      throw new NotFoundException(`Technician with ID "${id}" not found`);
    }

    // Generate signed URLs for all documents in parallel
    const docsWithSignedUrls = await Promise.all(
      (technician.documents || []).map(async (doc) => {
        let signedUrl: string | null = null;
        try {
          signedUrl = await this.storageProvider.getSignedUrl(doc.objectKey, 7200);
        } catch (err) {
          this.logger.warn(`Failed to sign URL for ${doc.objectKey}: ${err}`);
        }
        return {
          ...doc,
          signedUrl: signedUrl || `/api/documents/${doc.id}/view`,
          previewUrl: `/api/documents/${doc.id}/view`,
          fileUrl: `/admin/documents/${doc.id}/file`,
          viewUrl: `/api/documents/${doc.id}/view`,
          documentNumber: doc.objectKey.split('/').pop() || 'N/A',
        };
      }),
    );

    // Profile photo signed URL
    const signedProfilePhoto = await resolveStoredMediaUrl(
      this.storageProvider,
      technician.profilePhoto,
      7200,
    );

    // Job progress metrics using valid BookingStatus enum values
    const totalBookingsCount = await this.prisma.booking.count({ where: { technicianId: id } });
    const completedJobsCount = await this.prisma.booking.count({
      where: {
        technicianId: id,
        status: { in: ['COMPLETED', 'SERVICE_COMPLETED'] as any },
      },
    });
    const activeJobsCount = await this.prisma.booking.count({
      where: {
        technicianId: id,
        status: {
          in: [
            'TECHNICIAN_ASSIGNED',
            'TECHNICIAN_ACCEPTED',
            'TECHNICIAN_ON_THE_WAY',
            'TECHNICIAN_ARRIVED',
            'SERVICE_STARTED',
            'PAYMENT_PENDING',
          ] as any,
        },
      },
    });
    const totalDispatchesCount = await this.prisma.bookingDispatch.count({ where: { technicianId: id } });

    const result = {
      ...technician,
      profilePhoto: signedProfilePhoto,
      documents: docsWithSignedUrls,
      metrics: {
        totalJobs: totalBookingsCount,
        completedJobs: completedJobsCount,
        activeJobs: activeJobsCount,
        totalDispatches: totalDispatchesCount,
        rating: technician.rating || 5.0,
        totalRatings: technician.totalRatings || 0,
        walletBalance: technician.wallet?.availableBalance ? Number(technician.wallet.availableBalance) : 0,
      },
    };

    try {
      await this.redis.set(cacheKey, JSON.stringify(result), 30);
    } catch {}

    return result;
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

    // Invalidate technician mobile caches FIRST so the immediate refetch
    // triggered by the socket event below always sees authoritative DB state.
    const adminInvalidations = [
      this.redis.del(`cache:admin:technician:${id}`),
      this.redis.delByPattern('cache:admin:technicians:*'),
      this.redis.del('cache:admin:dashboard:operations-overview'),
      this.redis.del('cache:admin:dashboard:stats'),
      this.redis.del('cache:admin:live-ops'),
      this.redis.delByPattern('cache:admin:documents:*'),
    ];
    if (current.userId) {
      adminInvalidations.push(
        this.redis.del(`technician:profile:${current.userId}`),
        this.redis.del(`technician:p0:${current.userId}`),
        this.redis.del(`technician:performance:${current.userId}`),
        this.redis.del(`tech:profile:${current.userId}`),
      );
    }
    try {
      await Promise.allSettled(adminInvalidations);
    } catch {}

    // Notify technician via realtime socket across all scoped rooms
    if (current.userId) {
      const payload = {
        technicianId: id,
        userId: current.userId,
        onboardingStatus: dto.status,
        reason: dto.reason,
        updatedAt: new Date().toISOString(),
      };
      const targetRooms = [
        `technician:${id}`,
        `technician:${current.userId}`,
        `user:${current.userId}`,
      ];
      this.realtimeService.emitToRooms(
        targetRooms,
        REALTIME_EVENTS.TECHNICIAN.STATUS_UPDATED,
        payload,
      );
      this.realtimeService.emitToRooms(
        targetRooms,
        REALTIME_EVENTS.TECHNICIAN.PERFORMANCE_UPDATED,
        payload,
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
        .sendBookingUpdate(
          current.userId,
          statusTitle,
          statusBody,
          {
            type: 'TECHNICIAN_STATUS_UPDATE',
            status: dto.status,
          },
          'TECHNICIAN',
        )
        .catch((err: any) => {
          this.logger.warn(`Failed to send push notification to technician: ${err?.message}`);
        });
    }

    return updated;
  }

  async toggleDocumentReupload(
    technicianId: string,
    allowReupload: boolean,
    reason?: string,
    adminUserId?: string,
    ipAddress?: string,
    userAgent?: string,
  ) {
    const technician = await this.prisma.technicianProfile.findUnique({
      where: { id: technicianId },
      include: { user: { select: { id: true, phone: true, name: true, email: true } } },
    });

    if (!technician) {
      throw new NotFoundException(`Technician with ID ${technicianId} not found`);
    }

    const updated = await this.prisma.technicianProfile.update({
      where: { id: technicianId },
      data: {
        allowDocumentReupload: allowReupload,
        reuploadRequestedAt: allowReupload ? new Date() : null,
        reuploadReason: allowReupload ? (reason || 'Admin enabled document re-upload') : null,
      },
      include: {
        user: { select: { id: true, phone: true, name: true, email: true } },
        documents: true,
      },
    });

    // Invalidate caches
    try {
      if (technician.userId) {
        await this.redis.del(`technician:profile:${technician.userId}`);
      }
      await Promise.all([
        this.redis.del(`cache:admin:technician:${technicianId}`),
        this.redis.delByPattern('cache:admin:technicians:*'),
        this.redis.delByPattern('cache:admin:documents:*'),
      ]);
    } catch (err: any) {
      this.logger.warn(`Redis invalidation failed in toggleDocumentReupload: ${err?.message}`);
    }

    // Write audit log
    await this.auditLogService.log({
      action: allowReupload ? 'TECHNICIAN_DOCUMENT_REUPLOAD_ENABLED' : 'TECHNICIAN_DOCUMENT_REUPLOAD_DISABLED',
      resourceType: 'TECHNICIAN',
      resourceId: technicianId,
      userId: adminUserId || 'system',
      details: {
        allowDocumentReupload: allowReupload,
        reason: reason || null,
        technicianName: technician.fullName,
        phone: technician.contact || technician.user?.phone,
      },
      ipAddress,
      userAgent,
      status: 'SUCCESS',
    });

    // Notify technician via realtime socket across both user and technician profile rooms
    const socketPayload = {
      technicianId,
      userId: technician.userId,
      allowDocumentReupload: allowReupload,
      reuploadRequestedAt: updated.reuploadRequestedAt,
      reuploadReason: updated.reuploadReason,
      reason,
      updatedAt: new Date().toISOString(),
    };

    const targetRooms = new Set<string>();
    targetRooms.add(`technician:${technicianId}`);
    if (technician.userId) {
      targetRooms.add(`user:${technician.userId}`);
      targetRooms.add(`technician:${technician.userId}`);
    }

    this.realtimeService.emitToRooms(
      Array.from(targetRooms),
      REALTIME_EVENTS.TECHNICIAN.REUPLOAD_PERMISSION_UPDATED,
      socketPayload,
    );
    this.realtimeService.emitToRooms(
      Array.from(targetRooms),
      REALTIME_EVENTS.TECHNICIAN.STATUS_UPDATED,
      socketPayload,
    );
    this.realtimeService.emitToTechnician(
      technicianId,
      REALTIME_EVENTS.TECHNICIAN.STATUS_UPDATED,
      socketPayload,
    );

    if (technician.userId) {
      // Send push notification
      const notifTitle = allowReupload
        ? 'Document Re-upload Enabled 📄'
        : 'Document Re-upload Disabled';
      const notifBody = allowReupload
        ? (reason || 'Admin has enabled document re-upload. You can now update your Aadhaar and Driving License.')
        : 'Document re-upload has been disabled and locked by Admin.';

      this.notificationsService
        .sendBookingUpdate(
          technician.userId,
          notifTitle,
          notifBody,
          {
            type: 'TECHNICIAN_DOCUMENT_REUPLOAD',
            allowDocumentReupload: String(allowReupload),
          },
          'TECHNICIAN',
        )
        .catch((err: any) => {
          this.logger.warn(`Push notification failed: ${err?.message}`);
        });
    }

    return {
      success: true,
      technicianId,
      allowDocumentReupload: updated.allowDocumentReupload,
      reuploadRequestedAt: updated.reuploadRequestedAt,
      reuploadReason: updated.reuploadReason,
    };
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
      fileUrl: `/admin/documents/${doc.id}/file`,
      viewUrl: `/api/documents/${doc.id}/view`,
    };
  }

  async getDocumentFile(documentId: string): Promise<{ buffer: Buffer; mimeType: string; filename: string }> {
    const doc = await this.prisma.technicianDocument.findUnique({
      where: { id: documentId },
      include: {
        technician: {
          select: {
            id: true,
            fullName: true,
            user: { select: { name: true, phone: true } },
          },
        },
      },
    });

    if (!doc) {
      throw new NotFoundException('Document record not found');
    }

    const cleanKey = doc.objectKey.replace(/^\/+/, '').replace(/^public\//, '').replace(/^uploads\//, '');
    const filename = cleanKey.split('/').pop() || `${doc.type}.jpg`;

    // 1. Authoritative destination-first storage retrieval (S3 -> local/legacy fallback on 404 inside provider)
    if (this.storageProvider && typeof this.storageProvider.getObjectBuffer === 'function') {
      try {
        const storageBuffer = await this.storageProvider.getObjectBuffer(doc.objectKey);
        if (storageBuffer) {
          return {
            buffer: storageBuffer,
            mimeType: doc.mimeType || 'image/jpeg',
            filename,
          };
        }
      } catch (err: any) {
        this.logger.error(
          `Storage provider error retrieving document ${doc.id} (${doc.objectKey}): ${err?.message}`,
        );
        throw new ServiceUnavailableException(
          `Document storage temporarily unavailable: ${err?.message || 'Storage read failure'}`,
        );
      }
    }

    // 2. Fallback local mirror check only when provider has no getObjectBuffer implementation (e.g. unit mock)
    const candidatePaths = [
      join(process.cwd(), 'public', 'uploads', cleanKey),
      join(process.cwd(), 'public', 'uploads', doc.objectKey),
      join(process.cwd(), 'public', cleanKey),
    ];

    for (const filePath of candidatePaths) {
      if (existsSync(filePath)) {
        const buffer = readFileSync(filePath);
        return {
          buffer,
          mimeType: doc.mimeType || 'image/jpeg',
          filename,
        };
      }
    }

    // Never return an HTTP 200 synthetic SVG placeholder for missing KYC documents
    throw new NotFoundException(`Document file not found for record "${doc.id}"`);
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
      where.status = query.status as any;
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

    const [
      total,
      rawDocs,
      aadhaarCount,
      panCount,
      dlCount,
      passportCount,
      voterIdCount,
      passbookCount,
      otherCount,
      pendingCount,
      verifiedCount,
      rejectedCount,
    ] = await Promise.all([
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
      this.prisma.technicianDocument.count({ where: { type: 'PASSBOOK' as any } }),
      this.prisma.technicianDocument.count({ where: { type: 'OTHER' as any } }),
      this.prisma.technicianDocument.count({ where: { status: 'PENDING' as any } }),
      this.prisma.technicianDocument.count({ where: { status: 'VERIFIED' as any } }),
      this.prisma.technicianDocument.count({ where: { status: 'REJECTED' as any } }),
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
          status: doc.status || 'PENDING',
          rejectionReason: doc.rejectionReason || null,
          reviewedAt: doc.reviewedAt || null,
          reviewedBy: doc.reviewedBy || null,
          signedUrl: signedUrl || `/api/documents/${doc.id}/view`,
          previewUrl: `/api/documents/${doc.id}/view`,
          fileUrl: `/admin/documents/${doc.id}/file`,
          viewUrl: `/api/documents/${doc.id}/view`,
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
        passbook: passbookCount,
        other: otherCount,
        pending: pendingCount,
        verified: verifiedCount,
        rejected: rejectedCount,
      },
    };

    try {
      await this.redis.set(cacheKey, JSON.stringify(result), 30);
    } catch {}

    return result;
  }

  async verifyBankDetails(
    technicianId: string,
    isVerified: boolean,
    upiVerified?: boolean,
    reason?: string,
    adminUserId?: string,
    ipAddress?: string,
    userAgent?: string,
  ) {
    const profile = await this.prisma.technicianProfile.findUnique({
      where: { id: technicianId },
      include: { bankDetails: true },
    });

    if (!profile) {
      throw new NotFoundException(`Technician with ID "${technicianId}" not found`);
    }
    if (!profile.bankDetails) {
      throw new NotFoundException('No bank details registered for this technician');
    }

    const updated = await this.prisma.technicianBankDetails.update({
      where: { technicianId },
      data: {
        isVerified,
        ...(upiVerified !== undefined && profile.bankDetails.upiId
          ? { upiVerified: Boolean(upiVerified) }
          : {}),
      },
    });

    await Promise.allSettled([
      this.redis.del(`cache:admin:technician:${technicianId}`),
      this.redis.delByPattern('cache:admin:technicians:*'),
      this.redis.del(`technician:profile:${profile.userId}`),
      this.redis.del(`technician:p0:${profile.userId}`),
      this.redis.del(`tech:profile:${profile.userId}`),
    ]);

    await this.auditLogService.log({
      userId: adminUserId || 'SYSTEM',
      action: isVerified
        ? 'ADMIN_TECHNICIAN_BANK_VERIFY'
        : 'ADMIN_TECHNICIAN_BANK_UNVERIFY',
      resourceType: 'TECHNICIAN_BANK_DETAILS',
      resourceId: technicianId,
      details: {
        technicianId,
        bankName: updated.bankName,
        maskedAccount:
          updated.accountNumber && updated.accountNumber !== 'REDACTED'
            ? `****${updated.accountNumber.slice(-4)}`
            : '****',
        isVerified: updated.isVerified,
        upiVerified: updated.upiVerified,
        reason: reason || null,
      },
      ipAddress,
      userAgent,
      status: 'SUCCESS',
    });

    return updated;
  }

  async updateDocumentStatus(
    documentId: string,
    status: 'VERIFIED' | 'REJECTED' | 'PENDING',
    rejectionReason?: string,
    adminUserId?: string,
    ipAddress?: string,
    userAgent?: string,
    technicianId?: string,
  ) {
    const existing = await this.prisma.technicianDocument.findUnique({
      where: { id: documentId },
      include: { technician: true },
    });

    if (!existing) {
      throw new NotFoundException(`Document with ID "${documentId}" not found`);
    }
    if (technicianId && existing.technicianId !== technicianId) {
      throw new NotFoundException(
        `Document "${documentId}" does not belong to technician "${technicianId}"`,
      );
    }

    const updated = await this.prisma.technicianDocument.update({
      where: { id: documentId },
      data: {
        status: status as any,
        rejectionReason: status === 'REJECTED' ? rejectionReason || 'Document unreadable or invalid' : null,
        reviewedAt: new Date(),
        reviewedBy: adminUserId || 'SYSTEM',
        updatedAt: new Date(),
      },
      include: { technician: true },
    });

    // Invalidate both admin and technician caches
    await Promise.allSettled([
      this.redis.delByPattern('cache:admin:documents:*'),
      this.redis.delByPattern('cache:admin:technicians:*'),
      this.redis.del(`cache:admin:technician:${existing.technicianId}`),
      this.redis.delByPattern('docs:audit:*'),
      ...(existing.technician?.userId
        ? [
            this.redis.del(`technician:profile:${existing.technician.userId}`),
            this.redis.del(`technician:p0:${existing.technician.userId}`),
            this.redis.del(`tech:profile:${existing.technician.userId}`),
          ]
        : []),
    ]);

    const auditAction =
      status === 'VERIFIED'
        ? 'ADMIN_DOCUMENT_VERIFY'
        : status === 'REJECTED'
        ? 'ADMIN_DOCUMENT_REJECT'
        : 'ADMIN_DOCUMENT_RESET_PENDING';

    await this.auditLogService.log({
      userId: adminUserId || 'SYSTEM',
      action: auditAction,
      resourceType: 'DOCUMENT',
      resourceId: documentId,
      details: {
        technicianId: existing.technicianId,
        type: existing.type,
        status,
        rejectionReason,
      },
      ipAddress,
      userAgent,
      status: 'SUCCESS',
    });

    return updated;
  }
}
