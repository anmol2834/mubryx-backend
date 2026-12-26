import {
  Injectable,
  BadRequestException,
  UnauthorizedException,
  ForbiddenException,
  Inject,
  Logger,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { OtpService } from '../auth/services/otp.service';
import { TokenService } from '../auth/services/token.service';
import { ReviewAccountService } from '../auth/services/review-account.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { normalizeIndianPhoneNumber } from '../../common/utils/phone.util';
import {
  calculateHaversineDistanceKm,
  isCityMatch,
  isStateMatch,
} from '../../common/utils/geo.util';
import {
  DISPATCH_REMINDER_INTERVAL_SECONDS,
  DispatchService,
  TECHNICIAN_DISPATCH_RADIUS_KM,
} from '../booking/dispatch.service';
import { bumpNearbyVersion, readNearbyVersion } from '../booking/nearby-cache.util';
import { RealtimeService } from '../../realtime/services/realtime.service';
import { NotificationsService } from '../notifications/notifications.service';
import { technicianHasCategorySkill } from '../../common/utils/skill-match.util';
import {
  STORAGE_PROVIDER,
  StorageProvider,
} from '../../infrastructure/storage/storage.provider';
import { DocumentType, OnboardingStatus } from '../../generated/prisma/client';
import * as crypto from 'crypto';
import { resolveStoredMediaUrl } from '../../infrastructure/storage/media-key.util';
import { TechnicianVerifyOtpDto } from './dto/auth.dto';
import {
  UpdateBasicInfoDto,
  UpdateSkillsDto,
  UpdateExperienceDto,
} from './dto/onboarding.dto';

@Injectable()
export class TechniciansService {
  private readonly logger = new Logger(TechniciansService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly otpService: OtpService,
    private readonly tokenService: TokenService,
    private readonly reviewAccountService: ReviewAccountService,
    private readonly redis: RedisService,
    @Inject(STORAGE_PROVIDER) private readonly storageProvider: StorageProvider,
    @Optional() private readonly realtimeService?: RealtimeService,
    @Optional() private readonly notificationsService?: NotificationsService,
    @Optional() private readonly dispatchService?: DispatchService,
  ) {}

  async requestOtp(phone: string) {
    const normalizedPhone = normalizeIndianPhoneNumber(phone);
    if (!normalizedPhone) {
      throw new BadRequestException('Invalid Indian mobile number');
    }

    // Review account: seed static OTP hash instead of sending SMS
    if (this.reviewAccountService.isReviewPhone(normalizedPhone)) {
      await this.reviewAccountService.seedReviewOtp(normalizedPhone);
      return {
        message: 'OTP sent successfully',
        phone: normalizedPhone,
        expiresIn: 300,
        resendAvailableIn: 30,
      };
    }

    const result = await this.otpService.requestOtp(
      normalizedPhone,
      'TECHNICIAN',
      'LOGIN',
    );
    return {
      message: 'OTP sent successfully',
      phone: normalizedPhone,
      expiresIn: result.expiresIn,
      resendAvailableIn: result.resendAvailableIn,
    };
  }

  async verifyOtp(dto: TechnicianVerifyOtpDto) {
    const normalizedPhone = normalizeIndianPhoneNumber(dto.phone);
    if (!normalizedPhone) {
      throw new BadRequestException('Invalid Indian mobile number');
    }

    await this.otpService.verifyOtp(
      normalizedPhone,
      dto.code,
      'TECHNICIAN',
      'LOGIN',
    );

    let user = await this.prisma.user.findUnique({
      where: { phone: normalizedPhone },
    });

    if (!user) {
      user = await this.prisma.user.create({
        data: {
          phone: normalizedPhone,
          name: dto.fullName || null,
          role: 'TECHNICIAN',
          roles: ['TECHNICIAN'],
        },
      });
    } else {
      const existingRoles: any[] =
        Array.isArray((user as any).roles) && (user as any).roles.length > 0
          ? (user as any).roles
          : [user.role];

      const mergedRoles = Array.from(new Set([...existingRoles, 'TECHNICIAN']));
      const primaryRole =
        user.role === 'SUPER_ADMIN' || user.role === 'ADMIN'
          ? user.role
          : 'TECHNICIAN';

      user = await this.prisma.user.update({
        where: { id: user.id },
        data: {
          role: primaryRole,
          roles: { set: mergedRoles as any },
        },
      });
    }

    let profile = await this.prisma.technicianProfile.findUnique({
      where: { userId: user.id },
    });

    if (!profile) {
      profile = await this.prisma.technicianProfile.create({
        data: {
          userId: user.id,
          fullName: user.name,
          wallet: {
            create: {
              availableBalance: 0.0,
            },
          },
        },
      });
    }

    const tokens = await this.tokenService.generateTokens(user);

    // Review account: re-seed OTP hash so reviewer can log in again
    await this.reviewAccountService.reseedAfterVerify(normalizedPhone);

    return {
      user: {
        id: user.id,
        fullName: user.name,
        phone: user.phone,
        role: user.role,
        isPhoneVerified: true,
      },
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      onboardingStatus: profile.onboardingStatus,
    };
  }

  async refreshTokens(refreshToken: string, deviceInfo?: string) {
    if (!refreshToken) {
      throw new UnauthorizedException('Refresh token is required');
    }
    return this.tokenService.rotateTokens(refreshToken, deviceInfo);
  }

  async getProfile(userId: string) {
    const cacheKey = `technician:profile:${userId}`;
    try {
      const cached = await this.redis.get(cacheKey);
      if (cached) {
        return JSON.parse(cached);
      }
    } catch {
      // Redis fallback
    }

    let profile: any = await this.prisma.technicianProfile.findUnique({
      where: { userId },
      include: {
        documents: true,
        experiences: true,
        skills: true,
        bankDetails: true,
        wallet: true,
        user: { select: { phone: true, email: true, createdAt: true } },
      },
    });

    if (!profile) {
      const user = await this.prisma.user.findUnique({ where: { id: userId } });
      if (!user) {
        throw new BadRequestException('User not found');
      }

      profile = await this.prisma.technicianProfile.create({
        data: {
          userId: user.id,
          fullName: user.name,
          contact: user.phone,
          onboardingStatus: 'DRAFT',
          wallet: {
            create: {
              availableBalance: 0,
            },
          },
        },
        include: {
          documents: true,
          experiences: true,
          skills: true,
          bankDetails: true,
          wallet: true,
          user: { select: { phone: true, email: true, createdAt: true } },
        },
      });
    }

    const signedProfilePhoto = await resolveStoredMediaUrl(
      this.storageProvider,
      profile.profilePhoto,
    );

    // Use optimized aggregate queries with Redis cache
    const performance = await this.getPerformance(userId);

    // Reuse pre-fetched wallet from profile relation; only query or create if absent
    let wallet = profile.wallet;
    if (!wallet) {
      wallet = await this.prisma.technicianWallet.findUnique({
        where: { technicianId: profile.id },
      });

      if (!wallet) {
        wallet = await this.prisma.technicianWallet.create({
          data: {
            technicianId: profile.id,
            availableBalance: 0.0,
          },
        });
      }
    }

    // Fetch Active Jobs and determine highest priority
    const activeJobs = await this.prisma.booking.findMany({
      where: {
        technicianId: profile.id,
        status: {
          in: [
            'TECHNICIAN_ACCEPTED',
            'TECHNICIAN_ON_THE_WAY',
            'TECHNICIAN_ARRIVED',
            'SERVICE_STARTED',
          ],
        },
      },
      include: {
        customer: { select: { name: true, phone: true } },
        address: true,
        items: { include: { service: true } },
      },
    });

    const statusPriority: Record<string, number> = {
      SERVICE_STARTED: 4,
      TECHNICIAN_ARRIVED: 3,
      TECHNICIAN_ON_THE_WAY: 2,
      TECHNICIAN_ACCEPTED: 1,
    };

    activeJobs.sort((a, b) => {
      const diff =
        (statusPriority[b.status] || 0) - (statusPriority[a.status] || 0);
      if (diff !== 0) return diff;
      return (
        new Date(a.scheduledAt || 0).getTime() -
        new Date(b.scheduledAt || 0).getTime()
      );
    });

    const activeJob = activeJobs[0] || null;

    // Fetch Upcoming Jobs (Jobs assigned but not yet started/active)
    const upcomingJobs = await this.prisma.booking.findMany({
      where: {
        technicianId: profile.id,
        status: { in: ['TECHNICIAN_ASSIGNED', 'TECHNICIAN_ACCEPTED'] },
        ...(activeJob ? { id: { not: activeJob.id } } : {}),
      },
      orderBy: { scheduledAt: 'asc' },
      take: 5,
      include: {
        customer: { select: { name: true, phone: true } },
        address: true,
        items: { include: { service: true } },
      },
    });

    const unreadNotifications = await this.prisma.notification.count({
      where: { recipientId: userId, isRead: false },
    });

    const result = {
      ...profile,
      profilePhoto: signedProfilePhoto,
      phone: profile.user?.phone,
      email: profile.user?.email,
      joinedDate: profile.user?.createdAt,
      performance,
      // Flatten performance metrics for backward compatibility with frontend
      assignedJobs: performance.jobsCompleted, // Map to semantic usage on frontend
      completedJobs: performance.jobsCompleted,
      pendingJobs: upcomingJobs.length,
      earnings: performance.todayEarnings, // Map to daily earnings for home page Today Summary
      lifetimeEarnings: performance.totalEarnings,
      averageRating: performance.averageRating,
      acceptanceRate: performance.acceptanceRate,
      activeJob,
      upcomingJobs,
      wallet,
      unreadNotifications,
    };

    try {
      await this.redis.set(cacheKey, JSON.stringify(result), 20);
    } catch {
      // Non-critical
    }

    return result;
  }

  async getP0Dashboard(userId: string) {
    const cacheKey = `technician:p0:${userId}`;
    try {
      const cached = await this.redis.get(cacheKey);
      if (cached) {
        return JSON.parse(cached);
      }
    } catch {
      // Redis read fallback
    }

    const profile = await this.prisma.technicianProfile.findUnique({
      where: { userId },
      select: {
        id: true,
        fullName: true,
        isOnline: true,
        onboardingStatus: true,
        userId: true,
        rating: true,
      },
    });

    if (!profile) {
      throw new BadRequestException('Technician profile not found');
    }

    // Run all P0 dashboard queries in parallel instead of 4 sequential round-trips.
    const [activeJob, upcomingCandidates, activeAssignedCount, todayCompleted] =
      await Promise.all([
        this.prisma.booking.findFirst({
          where: {
            technicianId: profile.id,
            status: {
              in: [
                'SERVICE_STARTED',
                'TECHNICIAN_ARRIVED',
                'TECHNICIAN_ON_THE_WAY',
                'TECHNICIAN_ACCEPTED',
              ],
            },
          },
          orderBy: { scheduledAt: 'asc' },
          include: {
            customer: { select: { name: true, phone: true } },
            address: true,
            items: { include: { service: true } },
          },
        }),
        this.prisma.booking.findMany({
          where: {
            technicianId: profile.id,
            status: { in: ['TECHNICIAN_ASSIGNED', 'TECHNICIAN_ACCEPTED'] },
          },
          orderBy: { scheduledAt: 'asc' },
          take: 4,
          include: {
            customer: { select: { name: true, phone: true } },
            address: true,
            items: { include: { service: true } },
          },
        }),
        this.prisma.booking.count({
          where: {
            technicianId: profile.id,
            status: {
              in: [
                'TECHNICIAN_ASSIGNED',
                'TECHNICIAN_ACCEPTED',
                'TECHNICIAN_ON_THE_WAY',
                'TECHNICIAN_ARRIVED',
                'SERVICE_STARTED',
              ],
            },
          },
        }),
        this.prisma.booking.count({
          where: {
            technicianId: profile.id,
            status: { in: ['COMPLETED', 'SERVICE_COMPLETED'] },
          },
        }),
      ]);

    const upcomingJobs = upcomingCandidates
      .filter((b) => !activeJob || b.id !== activeJob.id)
      .slice(0, 3);

    const result = {
      id: profile.id,
      userId: profile.userId,
      fullName: profile.fullName,
      isOnline: profile.isOnline,
      onboardingStatus: profile.onboardingStatus,
      rating: profile.rating,
      activeJob,
      upcomingJobs,
      todaySummary: {
        assignedJobs: activeAssignedCount + upcomingJobs.length,
        completedJobs: todayCompleted,
        pendingJobs: upcomingJobs.length,
      },
    };

    try {
      await this.redis.set(cacheKey, JSON.stringify(result), 15);
    } catch {
      // Non-critical
    }

    return result;
  }

  async getP1Dashboard(userId: string) {
    // getPerformance already aggregates todayEarnings, totalEarnings, rating,
    // acceptanceRate, and jobsCompleted (and caches in Redis), avoiding the
    // unbounded walletTransaction + booking fetch in getEarnings.
    const performance = await this.getPerformance(userId);

    return {
      earnings: performance.todayEarnings,
      lifetimeEarnings: performance.totalEarnings,
      averageRating: performance.averageRating,
      acceptanceRate: performance.acceptanceRate,
      completedJobs: performance.jobsCompleted,
      totalJobs: performance.jobsCompleted,
    };
  }

  async getPerformance(userId: string) {
    const cacheKey = `technician:performance:${userId}`;
    try {
      const cached = await this.redis.get(cacheKey);
      if (cached) {
        return JSON.parse(cached);
      }
    } catch {
      // Redis fallback
    }

    // Resolve technician profile ID from userId (JWT subject)
    let profile = await this.prisma.technicianProfile.findUnique({
      where: { userId },
      select: { id: true, rating: true, totalRatings: true },
    });

    if (!profile) {
      // Never auto-provision or auto-approve profiles during read-only metric lookups.
      return {
        jobsCompleted: 0,
        thisMonthJobs: 0,
        todayEarnings: 0,
        totalEarnings: 0,
        acceptanceRate: 0,
        completionRate: 0,
        averageRating: 0,
        ratingCount: 0,
        period: {
          acceptanceRatePeriod: 'last_30_days',
          completionRatePeriod: 'last_30_days',
          jobsCompletedPeriod: 'all_time',
          periodStart: new Date(Date.now() - 30 * 86400000).toISOString(),
          periodEnd: new Date().toISOString(),
        },
      };
    }

    const technicianId = profile.id;
    const now = new Date();

    // ── Period boundaries ─────────────────────────────────────────────────────
    const last30DaysStart = new Date(now);
    last30DaysStart.setDate(last30DaysStart.getDate() - 30);

    const thisMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const todayStart = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
    );

    // ── Run ALL queries in parallel for high performance ────────────────────────
    const [
      jobsCompleted,
      thisMonthJobs,
      earningsResult,
      todayEarningsResult,
      acceptedDispatches,
      rejectedDispatches,
      expiredDispatches,
      completedCount,
      cancelledCount,
      failedCount,
    ] = await Promise.all([
      // 1. Jobs Completed (All Time)
      this.prisma.booking.count({
        where: {
          technicianId,
          status: { in: ['COMPLETED', 'SERVICE_COMPLETED'] },
        },
      }),
      // 2. This Month Jobs
      this.prisma.booking.count({
        where: {
          technicianId,
          status: { in: ['COMPLETED', 'SERVICE_COMPLETED'] },
          completedAt: { gte: thisMonthStart },
        },
      }),
      // 3. Total Earnings (All Time)
      this.prisma.walletTransaction.aggregate({
        where: {
          wallet: { technicianId },
          type: 'JOB_EARNING',
        },
        _sum: { amount: true },
      }),
      // 4. Today's Earnings
      this.prisma.walletTransaction.aggregate({
        where: {
          wallet: { technicianId },
          type: 'JOB_EARNING',
          createdAt: { gte: todayStart },
        },
        _sum: { amount: true },
      }),
      // 5-7. Dispatches count (Last 30 days)
      this.prisma.bookingDispatch.count({
        where: {
          technicianId,
          status: 'ACCEPTED',
          createdAt: { gte: last30DaysStart },
        },
      }),
      this.prisma.bookingDispatch.count({
        where: {
          technicianId,
          status: 'REJECTED',
          createdAt: { gte: last30DaysStart },
        },
      }),
      this.prisma.bookingDispatch.count({
        where: {
          technicianId,
          status: 'EXPIRED',
          createdAt: { gte: last30DaysStart },
        },
      }),
      // 8-10. Terminal bookings count (Last 30 days)
      this.prisma.booking.count({
        where: {
          technicianId,
          status: { in: ['COMPLETED', 'SERVICE_COMPLETED'] },
          assignedAt: { gte: last30DaysStart },
        },
      }),
      this.prisma.booking.count({
        where: {
          technicianId,
          status: 'CANCELLED',
          assignedAt: { gte: last30DaysStart },
        },
      }),
      this.prisma.booking.count({
        where: {
          technicianId,
          status: 'FAILED',
          assignedAt: { gte: last30DaysStart },
        },
      }),
    ]);

    const totalEarnings =
      Math.round((earningsResult._sum.amount ?? 0) * 100) / 100;
    const todayEarnings =
      Math.round((todayEarningsResult._sum.amount ?? 0) * 100) / 100;

    const totalEligibleDispatches =
      acceptedDispatches + rejectedDispatches + expiredDispatches;
    const acceptanceRate =
      totalEligibleDispatches > 0
        ? Math.round((acceptedDispatches / totalEligibleDispatches) * 100)
        : 0;

    const totalTerminalBookings = completedCount + cancelledCount + failedCount;
    const completionRate =
      totalTerminalBookings > 0
        ? Math.round((completedCount / totalTerminalBookings) * 100)
        : 0;

    const averageRating = profile.totalRatings > 0 ? (profile.rating ?? 0) : 0;
    const ratingCount = profile.totalRatings ?? 0;

    const result = {
      jobsCompleted,
      thisMonthJobs,
      todayEarnings,
      totalEarnings,
      acceptanceRate,
      completionRate,
      averageRating,
      ratingCount,
      period: {
        acceptanceRatePeriod: 'last_30_days',
        completionRatePeriod: 'last_30_days',
        jobsCompletedPeriod: 'all_time',
        periodStart: last30DaysStart.toISOString(),
        periodEnd: now.toISOString(),
      },
    };

    try {
      await this.redis.set(cacheKey, JSON.stringify(result), 45);
    } catch {
      // Non-critical
    }

    return result;
  }

  async updateBasicInfo(userId: string, dto: UpdateBasicInfoDto) {
    const profile = await this.prisma.technicianProfile.findUnique({
      where: { userId },
      include: { user: true },
    });
    if (!profile) throw new BadRequestException('Technician profile not found');

    if (dto.fullName) {
      await this.prisma.user.update({
        where: { id: userId },
        data: { name: dto.fullName },
      });
    }

    const contactToSave =
      dto.contact || profile.contact || profile.user?.phone || null;

    return this.prisma.technicianProfile.update({
      where: { userId },
      data: {
        ...dto,
        contact: contactToSave,
      },
      include: {
        documents: true,
        experiences: true,
        skills: true,
      },
    });
  }

  async uploadDocument(
    userId: string,
    documentType: DocumentType,
    fileData: { buffer: Buffer; filename: string; mimetype: string },
  ) {
    const profile = await this.prisma.technicianProfile.findUnique({
      where: { userId },
    });
    if (!profile) throw new BadRequestException('Technician profile not found');

    // Document Re-upload Permission Guard:
    // If onboarding is not in DRAFT, technician can ONLY re-upload documents if Admin enabled allowDocumentReupload
    const canUpload = profile.onboardingStatus === 'DRAFT' || profile.allowDocumentReupload === true;
    if (!canUpload) {
      throw new ForbiddenException(
        'Document re-upload is currently disabled by Admin. Please contact Mubryx support to request document re-upload permission.',
      );
    }

    if (!documentType)
      throw new BadRequestException('documentType is required');
    if (!fileData || !fileData.buffer)
      throw new BadRequestException('File payload is missing');

    const allowedMimeTypes = [
      'image/jpeg',
      'image/png',
      'image/webp',
      'application/pdf',
    ];
    if (!allowedMimeTypes.includes(fileData.mimetype)) {
      throw new BadRequestException(
        'Invalid document file type. Allowed formats: JPEG, PNG, WEBP, PDF.',
      );
    }

    const MAX_DOC_SIZE = 5 * 1024 * 1024; // 5MB
    if (fileData.buffer.length > MAX_DOC_SIZE) {
      throw new BadRequestException('Document file size exceeds the 5MB limit.');
    }

    const rawExt = fileData.filename.split('.').pop()?.toLowerCase() || 'png';
    const ext = ['jpeg', 'jpg', 'png', 'webp', 'pdf'].includes(rawExt)
      ? rawExt
      : fileData.mimetype === 'application/pdf'
      ? 'pdf'
      : 'png';
    const objectKey = `technicians/${profile.id}/documents/${documentType}_${Date.now()}_${crypto.randomUUID().slice(0, 6)}.${ext}`;

    await this.storageProvider.upload({
      key: objectKey,
      buffer: fileData.buffer,
      mimeType: fileData.mimetype,
      isPrivate: true,
    });

    let oldObjectKey: string | null = null;
    let newDoc: any;
    try {
      newDoc = await this.prisma.$transaction(async (tx) => {
        const existingDoc = await tx.technicianDocument.findFirst({
          where: { technicianId: profile.id, type: documentType },
        });

        if (existingDoc) {
          oldObjectKey = existingDoc.objectKey;
          await tx.technicianDocument.delete({
            where: { id: existingDoc.id },
          });
        }

        return tx.technicianDocument.create({
          data: {
            technicianId: profile.id,
            type: documentType,
            objectKey,
            mimeType: fileData.mimetype,
            fileSize: fileData.buffer.length,
            status: 'PENDING',
          },
        });
      });
    } catch (err) {
      await this.storageProvider.delete(objectKey).catch(() => null);
      throw err;
    }

    if (oldObjectKey && oldObjectKey !== objectKey) {
      await this.storageProvider.delete(oldObjectKey).catch(() => null);
    }

    // Instantly invalidate caches so both admin & mobile dashboard see newly re-uploaded document
    try {
      await this.redis.del(`technician:profile:${userId}`);
      await this.redis.del(`cache:admin:technician:${profile.id}`);
      await this.redis.delByPattern('cache:admin:technicians:*');
      await this.redis.delByPattern('cache:admin:documents:*');
    } catch (cacheErr: any) {
      this.logger.warn(`Redis cache invalidation warning on doc upload: ${cacheErr?.message}`);
    }

    const signedUrl = await resolveStoredMediaUrl(this.storageProvider, objectKey, 7200);
    return {
      ...newDoc,
      url: signedUrl || objectKey,
    };
  }

  async uploadProfilePhoto(
    userId: string,
    fileData: { buffer: Buffer; filename: string; mimetype: string },
    options?: { allowSelfServiceUpdate?: boolean },
  ) {
    const profile = await this.prisma.technicianProfile.findUnique({
      where: { userId },
    });
    if (!profile) throw new BadRequestException('Technician profile not found');

    // Document Re-upload Permission Guard:
    // During onboarding, gate uploads behind DRAFT || allowDocumentReupload.
    // Verified self-service profile photo updates use POST /technicians/profile/photo.
    if (!options?.allowSelfServiceUpdate) {
      const canUpload =
        profile.onboardingStatus === 'DRAFT' ||
        profile.allowDocumentReupload === true;
      if (!canUpload) {
        throw new ForbiddenException(
          'Document re-upload is currently disabled by Admin. Please contact Mubryx support to request document re-upload permission.',
        );
      }
    }

    if (!fileData || !fileData.buffer)
      throw new BadRequestException('File payload is missing');

    const allowedPhotoMimes = ['image/jpeg', 'image/png', 'image/webp'];
    if (!allowedPhotoMimes.includes(fileData.mimetype)) {
      throw new BadRequestException(
        'Invalid profile photo type. Allowed formats: JPEG, PNG, WEBP.',
      );
    }

    const MAX_PHOTO_SIZE = 3 * 1024 * 1024; // 3MB
    if (fileData.buffer.length > MAX_PHOTO_SIZE) {
      throw new BadRequestException('Profile photo size exceeds the 3MB limit.');
    }

    const rawExt = fileData.filename.split('.').pop()?.toLowerCase() || 'png';
    const ext = ['jpeg', 'jpg', 'png', 'webp'].includes(rawExt) ? rawExt : 'png';
    const objectKey = `technicians/${profile.id}/photo_${Date.now()}_${crypto.randomUUID().slice(0, 6)}.${ext}`;

    const uploadedRef = await this.storageProvider.upload({
      key: objectKey,
      buffer: fileData.buffer,
      mimeType: fileData.mimetype,
    });

    let previousPhoto: string | null = null;
    let updated: any;
    try {
      updated = await this.prisma.$transaction(async (tx) => {
        const current = await tx.technicianProfile.findUnique({
          where: { userId },
          select: { profilePhoto: true },
        });
        previousPhoto = current?.profilePhoto || null;

        return tx.technicianProfile.update({
          where: { userId },
          data: { profilePhoto: uploadedRef },
          include: {
            documents: true,
            experiences: true,
            skills: true,
          },
        });
      });
    } catch (err) {
      await this.storageProvider.delete(objectKey).catch(() => null);
      throw err;
    }

    if (previousPhoto && previousPhoto !== uploadedRef) {
      await this.storageProvider.delete(previousPhoto).catch(() => null);
    }

    try {
      await this.redis.del(`technician:profile:${userId}`);
      await this.redis.del(`cache:admin:technician:${profile.id}`);
      await this.redis.delByPattern('cache:admin:technicians:*');
    } catch {}

    const signedPhoto = await resolveStoredMediaUrl(this.storageProvider, uploadedRef);
    return {
      ...updated,
      profilePhoto: signedPhoto,
    };
  }

  async updateSkills(userId: string, dto: UpdateSkillsDto) {
    const profile = await this.prisma.technicianProfile.findUnique({
      where: { userId },
      include: {
        skills: { select: { id: true, slug: true } },
      },
    });
    if (!profile) throw new BadRequestException('Technician profile not found');

    const requestedIds = Array.from(
      new Set(
        (dto.categoryIds || [])
          .map((id) => String(id ?? '').trim())
          .filter(Boolean),
      ),
    );
    if (requestedIds.length === 0) {
      throw new BadRequestException('Select at least one service skill.');
    }

    const validCategories = await this.prisma.category.findMany({
      where: { id: { in: requestedIds }, isActive: true },
      select: { id: true, slug: true },
    });
    if (validCategories.length === 0) {
      throw new BadRequestException('No valid active service categories selected.');
    }

    const nextSkillIds = validCategories.map((c) => c.id);
    const nextSkillIdSet = new Set(nextSkillIds);
    const prevSkillIdSet = new Set((profile.skills || []).map((s) => s.id));
    const addedCategories = validCategories.filter((c) => !prevSkillIdSet.has(c.id));
    const removedSkillIds = (profile.skills || [])
      .map((s) => s.id)
      .filter((id) => !nextSkillIdSet.has(id));

    const updated = await this.prisma.technicianProfile.update({
      where: { userId },
      data: {
        skills: {
          set: nextSkillIds.map((id) => ({ id })),
        },
      },
      include: {
        documents: true,
        experiences: true,
        skills: true,
      },
    });

    // Invalidate all profile, dashboard, admin, and nearby-leads caches immediately
    await Promise.allSettled([
      this.redis.del(`technician:profile:${userId}`),
      this.redis.del(`tech:profile:${userId}`),
      this.redis.del(`technician:p0:${userId}`),
      this.redis.del(`cache:admin:technician:${profile.id}`),
      this.redis.delByPattern('cache:admin:technicians:*'),
      bumpNearbyVersion(this.redis, profile.id),
    ]);

    // Clean up pending dispatches & notifications for any removed skills so
    // the technician never sees or receives alerts for categories they dropped.
    if (removedSkillIds.length > 0) {
      void this.reconcileRemovedSkills(
        profile.id,
        userId,
        nextSkillIds,
        updated.skills || [],
      );
    }

    // Notify / discover open requests for newly added skills right away
    if (addedCategories.length > 0 && updated.onboardingStatus === 'APPROVED') {
      if (updated.workforceMode === 'TASK_BASED') {
        if (updated.isOnline && updated.latitude && updated.longitude) {
          void this.runBackgroundLeadDiscovery(updated, nextSkillIds)
            .then(() =>
              this.notifyAddedTaskSkills(
                updated,
                addedCategories.map((c) => c.id),
              ),
            )
            .catch((err) =>
              this.logger.warn(
                `Skill-update retail discovery failed for tech=${profile.id}: ${err?.message}`,
              ),
            );
        }
      } else if (updated.workforceMode === 'JOB_BASED') {
        void this.notifyAddedB2bSkills(
          profile.id,
          userId,
          addedCategories.map((c) => String(c.slug).trim().toLowerCase()),
        );
      }
    } else if (
      updated.workforceMode === 'JOB_BASED' &&
      removedSkillIds.length > 0 &&
      this.realtimeService
    ) {
      // Prompt B2B dashboard to drop open jobs from removed categories
      this.realtimeService.emitToRooms(
        [`technician:${profile.id}`, `technician:${userId}`],
        'b2b:job',
        { action: 'UPDATED', at: new Date().toISOString() },
      );
    }

    return updated;
  }

  private async reconcileRemovedSkills(
    technicianId: string,
    userId: string,
    nextSkillIds: string[],
    nextSkills: Array<{ id: string; slug?: string | null }>,
  ) {
    try {
      const pendingOffers = await this.prisma.bookingDispatch.findMany({
        where: {
          technicianId,
          status: { in: ['OFFERED', 'VIEWED'] },
        },
        select: {
          id: true,
          bookingId: true,
          bookingItemId: true,
          bookingItem: {
            select: {
              service: {
                select: {
                  categoryId: true,
                  Category: { select: { id: true, slug: true, parentId: true } },
                },
              },
            },
          },
        },
      });

      const invalidDispatches = pendingOffers.filter((d) => {
        const svc = d.bookingItem?.service;
        if (!svc) return false;
        return !technicianHasCategorySkill(nextSkills, {
          categoryId: svc.categoryId,
          parentCategoryId: svc.Category?.parentId ?? null,
          categorySlug: svc.Category?.slug ?? null,
        });
      });

      if (invalidDispatches.length > 0) {
        await this.prisma.bookingDispatch.updateMany({
          where: {
            id: { in: invalidDispatches.map((d) => d.id) },
            status: { in: ['OFFERED', 'VIEWED'] },
          },
          data: { status: 'CANCELLED' },
        });

        const rooms = [`technician:${userId}`, `technician:${technicianId}`];
        for (const d of invalidDispatches) {
          const payload = {
            bookingId: d.bookingId,
            bookingItemId: d.bookingItemId,
            reason: 'SKILL_UPDATED',
          };
          this.realtimeService?.emitToRooms(
            rooms,
            'booking:no-longer-available',
            payload,
          );
          this.realtimeService?.emitToRooms(rooms, 'booking:removed', payload);
        }
      }

      // Remove persisted booking:incoming notifications for removed skills
      const incoming = await this.prisma.notification.findMany({
        where: { recipientId: userId, type: 'booking:incoming' },
        select: { id: true, bookingId: true, metadata: true },
      });
      if (incoming.length > 0) {
        const itemIds = incoming
          .map((n) => (n.metadata as any)?.bookingItemId)
          .filter(Boolean) as string[];
        const items = itemIds.length
          ? await this.prisma.bookingItem.findMany({
              where: { id: { in: itemIds } },
              select: {
                id: true,
                service: {
                  select: {
                    categoryId: true,
                    Category: { select: { id: true, slug: true, parentId: true } },
                  },
                },
              },
            })
          : [];
        const itemMap = new Map(items.map((i) => [i.id, i]));
        for (const n of incoming) {
          const meta = (n.metadata || {}) as any;
          const item = meta?.bookingItemId ? itemMap.get(meta.bookingItemId) : null;
          if (!item?.service) continue;
          const stillMatches = technicianHasCategorySkill(nextSkills, {
            categoryId: item.service.categoryId,
            parentCategoryId: item.service.Category?.parentId ?? null,
            categorySlug: item.service.Category?.slug ?? null,
          });
          if (!stillMatches) {
            await this.prisma.notification
              .delete({ where: { id: n.id } })
              .catch(() => null);
            this.realtimeService?.emitToRooms(
              [`technician:${userId}`],
              'notification:removed',
              {
                notificationId: n.id,
                bookingId: n.bookingId,
                bookingItemId: meta?.bookingItemId,
              },
            );
          }
        }
      }
      void nextSkillIds;
    } catch (err: any) {
      this.logger.warn(
        `[reconcileRemovedSkills] Cleanup failed for tech=${technicianId}: ${err?.message}`,
      );
    }
  }

  private async notifyAddedTaskSkills(
    profile: any,
    addedCategoryIds: string[],
  ) {
    if (!this.dispatchService || addedCategoryIds.length === 0) return;
    const RADIUS_KM = TECHNICIAN_DISPATCH_RADIUS_KM;
    const lat0 = profile.latitude;
    const lng0 = profile.longitude;
    if (typeof lat0 !== 'number' || typeof lng0 !== 'number') return;

    const deltaLat = RADIUS_KM / 110.574;
    const safeCos = Math.max(0.01, Math.abs(Math.cos((lat0 * Math.PI) / 180)));
    const deltaLng = RADIUS_KM / (111.32 * safeCos);

    const waitingBookings = await this.prisma.booking.findMany({
      where: {
        status: {
          in: ['TECHNICIAN_SEARCHING', 'PENDING_MATCHING', 'PARTIALLY_ASSIGNED'],
        },
        serviceLatitude: { gte: lat0 - deltaLat, lte: lat0 + deltaLat },
        serviceLongitude: { gte: lng0 - deltaLng, lte: lng0 + deltaLng },
        items: {
          some: {
            status: { in: ['TECHNICIAN_SEARCHING', 'PENDING_MATCHING'] },
            service: {
              OR: [
                { categoryId: { in: addedCategoryIds } },
                { Category: { parentId: { in: addedCategoryIds } } },
              ],
            },
          },
        },
      },
      select: { id: true },
      orderBy: { createdAt: 'desc' },
      take: 15,
    });

    for (const b of waitingBookings) {
      await this.dispatchService
        .dispatchBooking(b.id, { reason: 'manual' })
        .catch(() => null);
    }
  }

  private async notifyAddedB2bSkills(
    technicianId: string,
    userId: string,
    addedSlugs: string[],
  ) {
    try {
      const rooms = [`technician:${technicianId}`, `technician:${userId}`];
      this.realtimeService?.emitToRooms(rooms, 'b2b:job', {
        action: 'UPDATED',
        at: new Date().toISOString(),
      });
      if (addedSlugs.length === 0) return;

      const assignments = await this.prisma.b2bTechnicianAssignment.findMany({
        where: { technicianId, status: 'ACTIVE' },
        select: { organizationId: true, coveredPinCodes: true },
      });
      const orgPinClauses = assignments
        .filter((a) => a.coveredPinCodes.length > 0)
        .map((a) => ({
          organizationId: a.organizationId,
          branchPinCode: { in: a.coveredPinCodes },
        }));
      if (orgPinClauses.length === 0) return;

      const waitingJobs = await this.prisma.b2bWorkOrder.findMany({
        where: {
          status: 'PENDING_ASSIGNMENT',
          assignedTechnicianId: null,
          categorySlug: { in: addedSlugs },
          OR: orgPinClauses,
          organization: { status: 'ACTIVE' },
          branch: { isActive: true, status: 'APPROVED' },
        },
        select: {
          id: true,
          requestNumber: true,
          status: true,
          version: true,
          serviceTitle: true,
          branchName: true,
          branchPinCode: true,
          urgency: true,
          isWarrantyReopen: true,
          reopenCount: true,
          organization: { select: { displayName: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 10,
      });

      for (const job of waitingJobs) {
        const at = new Date().toISOString();
        const data = {
          action: 'AVAILABLE',
          workOrderId: job.id,
          requestNumber: job.requestNumber,
          status: job.status,
          version: job.version,
          serviceTitle: job.serviceTitle,
          organizationName: job.organization.displayName,
          branchName: job.branchName,
          branchPinCode: job.branchPinCode,
          urgency: job.urgency,
          isWarrantyReopen: job.isWarrantyReopen,
          reopenCount: job.reopenCount,
          at,
        };
        this.realtimeService?.emitToRooms(rooms, 'b2b:job', data);
        if (this.notificationsService) {
          const urgent = job.urgency === 'URGENT' ? 'URGENT · ' : '';
          await this.notificationsService
            .sendB2bJobPush(userId, 'alert', {
              title: `🚨 ${urgent}New business job`,
              body: `${job.serviceTitle} · ${job.organization.displayName}, ${job.branchName} (${job.branchPinCode})`,
              data: {
                type: 'B2B_JOB_AVAILABLE',
                action: 'AVAILABLE',
                workOrderId: job.id,
                requestNumber: job.requestNumber,
                status: job.status,
                version: String(job.version),
                urgency: job.urgency,
                branchPinCode: job.branchPinCode,
                serviceTitle: job.serviceTitle,
                organizationName: job.organization.displayName,
                branchName: job.branchName,
                isWarrantyReopen: job.isWarrantyReopen ? 'true' : 'false',
                reopenCount: String(job.reopenCount ?? 0),
                at,
              },
            })
            .catch(() => null);
        }
      }
    } catch (err: any) {
      this.logger.warn(
        `[notifyAddedB2bSkills] Failed for tech=${technicianId}: ${err?.message}`,
      );
    }
  }

  async updateExperience(userId: string, dto: UpdateExperienceDto) {
    const profile = await this.prisma.technicianProfile.findUnique({
      where: { userId },
    });
    if (!profile) throw new BadRequestException('Technician profile not found');

    await this.prisma.$transaction(async (tx) => {
      await tx.technicianExperience.deleteMany({
        where: { technicianId: profile.id },
      });

      if (dto.history && dto.history.length > 0) {
        await tx.technicianExperience.createMany({
          data: dto.history.map((h) => ({
            technicianId: profile.id,
            totalExperience: dto.totalExperience || 'Less than 1 Year',
            companyName: h.companyName,
            role: h.role,
            startDate: h.startDate,
            endDate: h.endDate,
            city: h.city || null,
            responsibilities: h.responsibilities || null,
          })),
        });
      } else {
        await tx.technicianExperience.create({
          data: {
            technicianId: profile.id,
            totalExperience: dto.totalExperience || 'Less than 1 Year',
            companyName: 'Independent / Fresher',
            role: 'Technician',
            startDate: 'N/A',
            endDate: 'N/A',
          },
        });
      }
    });

    return this.getProfile(userId);
  }

  async submitApplication(userId: string) {
    const profile = await this.getProfile(userId);
    if (!profile) throw new BadRequestException('Technician profile not found');

    if (!profile.fullName || !profile.dateOfBirth || !profile.currentCity) {
      throw new BadRequestException('Basic information is incomplete');
    }

    const docTypes = profile.documents.map((d: any) => d.type);
    if (!docTypes.includes('AADHAAR') || !docTypes.includes('PAN')) {
      throw new BadRequestException(
        'Mandatory documents (AADHAAR, PAN) are missing',
      );
    }

    if (!profile.profilePhoto) {
      throw new BadRequestException('Profile photo is missing');
    }

    if (!profile.skills || profile.skills.length === 0) {
      throw new BadRequestException('At least one skill must be selected');
    }

    return this.prisma.technicianProfile.update({
      where: { userId },
      data: {
        onboardingStatus: OnboardingStatus.SUBMITTED,
        submittedAt: new Date(),
      },
      include: {
        documents: true,
        experiences: true,
        skills: true,
      },
    });
  }

  async updateStatus(userId: string, isOnline: boolean) {
    const profile = await this.prisma.technicianProfile.findUnique({
      where: { userId },
      select: { id: true, latitude: true, longitude: true },
    });
    if (!profile) throw new BadRequestException('Technician profile not found');

    const updateData: any = { isOnline };
    if (isOnline) {
      updateData.lastLocationUpdatedAt = new Date();
    }

    const updated = await this.prisma.technicianProfile.update({
      where: { userId },
      data: updateData,
      include: { skills: true },
    });
    this.redis.del(`technician:profile:${userId}`).catch(() => {});
    this.redis.del(`technician:p0:${userId}`).catch(() => {});

    // If technician just went online and has coordinates, discover pending open bookings within 25km
    if (isOnline && updated.latitude && updated.longitude) {
      const skillIds = (updated.skills || []).map((s: any) => s.id);
      this.runBackgroundLeadDiscovery(updated, skillIds).catch((err) => {
        this.logger.warn(`Auto lead discovery on going online failed: ${err?.message}`);
      });
    }

    return updated;
  }

  async updateLocation(
    userId: string,
    latitude: number,
    longitude: number,
    city?: string,
    state?: string,
  ) {
    if (
      typeof latitude !== 'number' ||
      typeof longitude !== 'number' ||
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude) ||
      latitude < -90 ||
      latitude > 90 ||
      longitude < -180 ||
      longitude > 180 ||
      (latitude === 0 && longitude === 0)
    ) {
      throw new BadRequestException('Invalid geographic coordinates supplied');
    }

    const profile = await this.prisma.technicianProfile.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!profile) throw new BadRequestException('Technician profile not found');

    const dataToUpdate: any = {
      latitude,
      longitude,
      lastLocationUpdatedAt: new Date(),
    };

    if (city && city.trim().length > 0) {
      dataToUpdate.currentCity = city.trim();
    }
    if (state && state.trim().length > 0) {
      dataToUpdate.currentState = state.trim();
    }

    const updated = await this.prisma.technicianProfile.update({
      where: { userId },
      data: dataToUpdate,
    });
    await this.redis
      .del(
        `technician:profile:${userId}`,
        `technician:p0:${userId}`,
        `tech:profile:${userId}`,
      )
      .catch(() => undefined);
    return updated;
  }

  async getNearbyLeads(
    userId: string,
    options?: {
      limit?: number;
      cursor?: string;
      sort?: string;
      category?: string;
      latitude?: number;
      longitude?: number;
    },
  ) {
    const startTime = Date.now();
    const profile = await this.prisma.technicianProfile.findUnique({
      where: { userId },
      select: {
        id: true,
        latitude: true,
        longitude: true,
        isOnline: true,
        currentCity: true,
        currentState: true,
        workforceMode: true,
        skills: { select: { id: true } },
      },
    });
    if (!profile) throw new BadRequestException('Technician profile not found');
    if (profile.workforceMode === 'JOB_BASED') {
      // Dedicated B2B engineers see no retail leads.
      return { data: [], items: [], nextCursor: null, hasMore: false };
    }

    // If live GPS coordinates are provided in query, update profile only if moved significantly (> ~10 meters)
    if (
      typeof options?.latitude === 'number' &&
      typeof options?.longitude === 'number' &&
      Number.isFinite(options.latitude) &&
      Number.isFinite(options.longitude) &&
      options.latitude >= -90 &&
      options.latitude <= 90 &&
      options.longitude >= -180 &&
      options.longitude <= 180 &&
      !(options.latitude === 0 && options.longitude === 0)
    ) {
      const latDiff = Math.abs((profile.latitude || 0) - options.latitude);
      const lngDiff = Math.abs((profile.longitude || 0) - options.longitude);
      if (latDiff > 0.0001 || lngDiff > 0.0001) {
        await this.prisma.technicianProfile.update({
          where: { id: profile.id },
          data: {
            latitude: options.latitude,
            longitude: options.longitude,
            lastLocationUpdatedAt: new Date(),
          },
        }).catch(() => {});
      }
      profile.latitude = options.latitude;
      profile.longitude = options.longitude;
    }

    // If technician is requesting nearby leads, auto-mark online so they receive real-time leads
    if (!profile.isOnline) {
      profile.isOnline = true;
      this.prisma.technicianProfile
        .update({
          where: { id: profile.id },
          data: { isOnline: true, lastLocationUpdatedAt: new Date() },
        })
        .catch(() => {});
      this.redis.del(`technician:profile:${userId}`).catch(() => {});
      this.redis.del(`technician:p0:${userId}`).catch(() => {});
    }

    const limit = Math.min(Math.max(options?.limit ?? 5, 1), 20);
    const category = options?.category?.trim();
    const sort = options?.sort ?? 'nearest';
    const cursor = options?.cursor;

    const roundedLat = profile.latitude
      ? Math.round(profile.latitude * 100) / 100
      : 0;
    const roundedLng = profile.longitude
      ? Math.round(profile.longitude * 100) / 100
      : 0;

    const techSkills = profile.skills || [];
    const skillCategoryIds = techSkills.map((s: any) => s.id);
    if (skillCategoryIds.length === 0) {
      // Technicians with no skills selected never receive retail leads.
      return { data: [], items: [], nextCursor: null, hasMore: false };
    }

    // Discover eligible open leads matching skills & location (<=25km) asynchronously in background (throttled to once per 15s)
    if (profile.latitude && profile.longitude) {
      const lockKey = `lead_discovery:lock:${profile.id}`;
      this.redis.get(lockKey).then((hasLock) => {
        if (!hasLock) {
          this.redis.set(lockKey, '1', 15).catch(() => {});
          this.runBackgroundLeadDiscovery(profile, skillCategoryIds).catch(
            (err) => this.logger.warn(`Lead discovery non-critical error: ${err.message}`),
          );
        }
      }).catch(() => {});
    }

    // Versioned key: any offer change for this technician bumps the version
    // (nearby-cache.util), so a response cached just before a new booking can
    // never hide it.
    const nearbyVersion = await readNearbyVersion(this.redis, profile.id);
    const cacheKey = `nearby:${profile.id}:v${nearbyVersion}:${roundedLat}:${roundedLng}:${sort}:${category || 'all'}:${limit}:${cursor || '0'}`;

    try {
      const cached = await this.redis.get(cacheKey);
      if (cached) {
        return JSON.parse(cached);
      }
    } catch {
      // Ignore Redis read errors
    }


    const now = new Date();
    // Every request still waiting for a technician stays listed until
    // someone accepts it: a live offer, one the technician passed on ("not
    // now") or one whose offer window lapsed. Assigned / superseded items
    // drop out through the item and booking status filters.
    const whereCondition: any = {
      technicianId: profile.id,
      status: { in: ['OFFERED', 'VIEWED', 'REJECTED', 'EXPIRED'] },
      booking: {
        status: {
          in: ['TECHNICIAN_SEARCHING', 'PENDING_MATCHING', 'PARTIALLY_ASSIGNED'],
        },
      },
      bookingItem: {
        status: {
          in: ['TECHNICIAN_SEARCHING', 'PENDING_MATCHING'],
        },
        service: {
          OR: [
            { categoryId: { in: skillCategoryIds } },
            { Category: { parentId: { in: skillCategoryIds } } },
          ],
        },
      },
    };

    if (category) {
      whereCondition.bookingItem = {
        AND: [
          whereCondition.bookingItem,
          {
            OR: [
              { categoryNameSnapshot: { contains: category, mode: 'insensitive' } },
              {
                service: {
                  Category: { name: { contains: category, mode: 'insensitive' } },
                },
              },
            ],
          },
        ],
      };
    }

    let orderBy: any[] = [{ createdAt: 'desc' }, { id: 'desc' }];
    if (sort === 'nearest') {
      orderBy = [{ distanceKm: 'asc' }, { createdAt: 'desc' }, { id: 'desc' }];
    } else if (sort === 'highest_price') {
      orderBy = [
        { booking: { totalAmount: 'desc' } },
        { createdAt: 'desc' },
        { id: 'desc' },
      ];
    }

    const dispatches = await this.prisma.bookingDispatch.findMany({
      where: whereCondition,
      select: {
        id: true,
        bookingItemId: true,
        bookingId: true,
        distanceKm: true,
        status: true,
        expiresAt: true,
        respondedAt: true,
        createdAt: true,
        bookingItem: {
          select: {
            id: true,
            serviceTitleSnapshot: true,
            categoryNameSnapshot: true,
            unitPrice: true,
            lineTotal: true,
            durationSnapshot: true,
            service: {
              select: {
                id: true,
                title: true,
                duration: true,
                Category: { select: { name: true } },
              },
            },
          },
        },
        booking: {
          select: {
            id: true,
            totalAmount: true,
            createdAt: true,
            status: true,
            snapshotAddress: true,
            snapshotCity: true,
            snapshotLandmark: true,
            serviceLatitude: true,
            serviceLongitude: true,
            customer: { select: { name: true, phone: true } },
            address: {
              select: {
                completeAddress: true,
                city: true,
                landmark: true,
                latitude: true,
                longitude: true,
              },
            },
          },
        },
      },
      orderBy,
      // Over-fetch: rows outside the radius of the technician's CURRENT
      // position are dropped below.
      take: (limit + 1) * 3,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });

    // Nearby means nearby NOW: a technician who travelled (e.g. Ahmedabad ->
    // Surat) never keeps seeing requests from where they used to be.
    const techCoordsValid =
      typeof profile.latitude === 'number' &&
      typeof profile.longitude === 'number' &&
      Number.isFinite(profile.latitude) &&
      Number.isFinite(profile.longitude) &&
      !(profile.latitude === 0 && profile.longitude === 0);
    const currentDistance = (d: any): number | null => {
      const lat = d.booking?.serviceLatitude ?? d.booking?.address?.latitude;
      const lng = d.booking?.serviceLongitude ?? d.booking?.address?.longitude;
      if (!techCoordsValid || typeof lat !== 'number' || typeof lng !== 'number') return null;
      const km = calculateHaversineDistanceKm(profile.latitude as number, profile.longitude as number, lat, lng);
      return Number.isFinite(km) ? km : null;
    };
    const inRange = dispatches.filter((d: any) => {
      const km = currentDistance(d);
      if (km !== null) return km <= TECHNICIAN_DISPATCH_RADIUS_KM;
      return typeof d.distanceKm === 'number' && d.distanceKm <= TECHNICIAN_DISPATCH_RADIUS_KM;
    });

    let hasMore = false;
    let nextCursor: string | null = null;

    let rawItems = inRange;
    if (rawItems.length > limit || dispatches.length === (limit + 1) * 3) {
      hasMore = rawItems.length > limit || dispatches.length === (limit + 1) * 3;
      rawItems = rawItems.slice(0, limit);
      nextCursor = rawItems.length > 0 ? rawItems[rawItems.length - 1].id : (dispatches[dispatches.length - 1]?.id ?? null);
    }
    const snoozeMs = DISPATCH_REMINDER_INTERVAL_SECONDS * 1000;

    const formattedData = rawItems.map((dispatch: any) => {
      const bItem = dispatch.bookingItem;
      const booking = dispatch.booking;
      const service = bItem?.service;
      const customer = booking?.customer;
      const address = booking?.address;

      const bookingLat = booking?.serviceLatitude ?? address?.latitude ?? null;
      const bookingLng =
        booking?.serviceLongitude ?? address?.longitude ?? null;
      const realDistance = currentDistance(dispatch);
      const finalDistanceKm =
        realDistance !== null
          ? Number(realDistance.toFixed(1))
          : dispatch.distanceKm && dispatch.distanceKm > 0
            ? dispatch.distanceKm
            : 0;
      void bookingLat;
      void bookingLng;
      // May the app pop the request sheet for this lead (e.g. on app open)?
      // Not while a "not now" from the last 10 minutes is still in effect.
      const rejectedAt = dispatch.respondedAt ? new Date(dispatch.respondedAt).getTime() : 0;
      const promptable =
        dispatch.status !== 'REJECTED' || Date.now() - rejectedAt >= snoozeMs;

      const fullAddr =
        booking?.snapshotAddress ||
        address?.completeAddress ||
        address?.landmark ||
        booking?.snapshotLandmark ||
        '';
      const city = booking?.snapshotCity || address?.city || '';
      const addressSummary = fullAddr
        ? city && !fullAddr.toLowerCase().includes(city.toLowerCase())
          ? `${fullAddr}, ${city}`
          : fullAddr
        : city || 'Customer Location';

      return {
        id: dispatch.id,
        bookingItemId: dispatch.bookingItemId,
        serviceName:
          service?.title || bItem?.serviceTitleSnapshot || 'Home Service',
        categoryName:
          bItem?.categoryNameSnapshot ||
          service?.Category?.name ||
          'General Service',
        customerName: customer?.name || 'Customer',
        customerRating: 4.8,
        distanceKm: finalDistanceKm,
        etaMinutes: Math.max(5, Math.round(finalDistanceKm * 3) + 10),
        addressSummary,
        serviceCharge: Number(
          booking?.totalAmount ?? bItem?.lineTotal ?? bItem?.unitPrice ?? 0,
        ),
        durationMinutes:
          parseInt(bItem?.durationSnapshot || service?.duration || '60', 10) ||
          60,
        bookedAt: booking?.createdAt
          ? new Date(booking.createdAt).toISOString()
          : new Date().toISOString(),
        isStandard: true,
        isOpen: true,
        promptable,
        passedEarlier: dispatch.status === 'REJECTED',

        // Legacy fields for backward compatibility
        bookingDispatchId: dispatch.id,
        bookingId: dispatch.bookingId,
        distance: finalDistanceKm,
        status: dispatch.status,
        expiresAt: dispatch.expiresAt,
        bookingItem: bItem,
        booking: booking,
      };
    });

    const responsePayload = {
      data: formattedData,
      items: formattedData,
      nextCursor,
      hasMore,
    };

    const queryDuration = Date.now() - startTime;
    this.logger.log(
      `[getNearbyLeads] Executed query in ${queryDuration}ms for technician=${profile.id}`,
    );

    try {
      await this.redis.set(cacheKey, JSON.stringify(responsePayload), 20);
    } catch {
      // Ignore Redis write errors
    }

    return responsePayload;
  }

  private async runBackgroundLeadDiscovery(
    profile: any,
    skillCategoryIds: string[],
  ) {
    try {
      // Strictly never discover leads for a technician with no skills or JOB_BASED mode.
      if (!Array.isArray(skillCategoryIds) || skillCategoryIds.length === 0) {
        return;
      }
      if (profile.workforceMode === 'JOB_BASED') {
        return;
      }
      if (
        typeof profile.latitude !== 'number' ||
        typeof profile.longitude !== 'number' ||
        !Number.isFinite(profile.latitude) ||
        !Number.isFinite(profile.longitude) ||
        (profile.latitude === 0 && profile.longitude === 0)
      ) {
        return;
      }

      const RADIUS_KM = 25.0; // Strictly 25 km discovery radius
      const lat0 = profile.latitude;
      const lng0 = profile.longitude;
      const deltaLat = RADIUS_KM / 110.574;
      const radLat = (lat0 * Math.PI) / 180;
      const cosLat = Math.cos(radLat);
      const safeCos = Math.abs(cosLat) > 0.01 ? Math.abs(cosLat) : 1;
      const deltaLng = RADIUS_KM / (111.32 * safeCos);

      const openBookings = await this.prisma.booking.findMany({
        where: {
          status: {
            in: ['TECHNICIAN_SEARCHING', 'PENDING_MATCHING', 'PARTIALLY_ASSIGNED'],
          },
          serviceLatitude: {
            gte: lat0 - deltaLat,
            lte: lat0 + deltaLat,
          },
          serviceLongitude: {
            gte: lng0 - deltaLng,
            lte: lng0 + deltaLng,
          },
          items: {
            some: {
              service: {
                OR: [
                  { categoryId: { in: skillCategoryIds } },
                  { Category: { parentId: { in: skillCategoryIds } } },
                ],
              },
            },
          },
        },
        include: {
          items: {
            include: {
              service: {
                include: {
                  Category: { select: { id: true, slug: true, parentId: true } },
                },
              },
            },
          },
        },
      });

      const expiresAt = new Date(Date.now() + 900 * 1000); // 15 minutes offer window
      const upsertPromises: Promise<any>[] = [];

      for (const booking of openBookings) {
        // Exact Geodesic Radius Check (Haversine <= 25.0 km)
        const distance = calculateHaversineDistanceKm(
          booking.serviceLatitude,
          booking.serviceLongitude,
          profile.latitude,
          profile.longitude,
        );

        if (distance > RADIUS_KM || !Number.isFinite(distance)) {
          continue;
        }

        const skillObjs = skillCategoryIds.map((id) => ({ id }));
        const matchingItems = booking.items.filter((item) => {
          const isUnassigned =
            item.status === 'PENDING_MATCHING' ||
            item.status === 'TECHNICIAN_SEARCHING';
          const matchesSkill = technicianHasCategorySkill(skillObjs, {
            categoryId: item.service?.categoryId ?? null,
            parentCategoryId: (item.service as any)?.Category?.parentId ?? null,
            categorySlug: (item.service as any)?.Category?.slug ?? null,
          });
          return isUnassigned && matchesSkill;
        });

        for (const item of matchingItems) {
          // Check if technician has already responded or rejected this item
          const existingDispatch = await this.prisma.bookingDispatch.findUnique({
            where: {
              bookingItemId_technicianId: {
                bookingItemId: item.id,
                technicianId: profile.id,
              },
            },
            select: { status: true },
          });

          // Never touch decided offers (accepted / superseded / cancelled) and
          // keep a recent "not now" (REJECTED) as is; the 10-minute reminder
          // re-offers it. A lapsed (EXPIRED) offer for a still-open item is
          // reopened so the request stays listed for nearby technicians.
          if (
            existingDispatch &&
            ['REJECTED', 'ACCEPTED', 'CANCELLED', 'SUPERSEDED'].includes(
              existingDispatch.status,
            )
          ) {
            continue;
          }

          // Race-safe writes (no unconditional upsert): create if missing
          // (a concurrent dispatch round's row wins on the unique key), and
          // reopen only a still-lapsed offer (compare-and-set on EXPIRED).
          const km = Number(distance.toFixed(1));
          upsertPromises.push(
            existingDispatch
              ? existingDispatch.status === 'EXPIRED'
                ? this.prisma.bookingDispatch.updateMany({
                    where: {
                      bookingItemId: item.id,
                      technicianId: profile.id,
                      status: 'EXPIRED',
                    },
                    data: { status: 'OFFERED', expiresAt, distanceKm: km },
                  })
                : Promise.resolve(null)
              : this.prisma.bookingDispatch.createMany({
                  data: [
                    {
                      bookingId: booking.id,
                      bookingItemId: item.id,
                      technicianId: profile.id,
                      distanceKm: km,
                      status: 'OFFERED',
                      expiresAt,
                    },
                  ],
                  skipDuplicates: true,
                }),
          );
        }
      }

      await Promise.all(upsertPromises);
    } catch (err) {
      this.logger.error(
        `[runBackgroundLeadDiscovery] Error discovering leads: ${err}`,
      );
    }
  }


  async getNotifications(userId: string, scope?: string) {
    // 1. Proactively auto-clean stale incoming booking notifications
    const allNotifications = await this.prisma.notification.findMany({
      where: { recipientId: userId },
      orderBy: { createdAt: 'desc' },
    });

    let result = allNotifications;

    const incomingBookingNotifs = allNotifications.filter(
      (n) => n.type === 'booking:incoming' && n.bookingId,
    );

    if (incomingBookingNotifs.length > 0) {
      const itemIds = incomingBookingNotifs
        .map((n) => (n.metadata as any)?.bookingItemId)
        .filter(Boolean) as string[];

      const bookingIds = incomingBookingNotifs.map(
        (n) => n.bookingId as string,
      );

      const [techProfile, bookings, bookingItems] = await Promise.all([
        this.prisma.technicianProfile.findUnique({
          where: { userId },
          select: {
            workforceMode: true,
            skills: { select: { id: true, slug: true } },
          },
        }),
        this.prisma.booking.findMany({
          where: { id: { in: bookingIds } },
          select: { id: true, status: true },
        }),
        itemIds.length > 0
          ? this.prisma.bookingItem.findMany({
              where: { id: { in: itemIds } },
              select: {
                id: true,
                status: true,
                service: {
                  select: {
                    categoryId: true,
                    Category: { select: { id: true, slug: true, parentId: true } },
                  },
                },
              },
            })
          : [],
      ]);

      const activeBookingIds = new Set(
        bookings
          .filter(
            (b) =>
              b.status === 'TECHNICIAN_SEARCHING' ||
              b.status === 'PENDING_MATCHING' ||
              b.status === 'PARTIALLY_ASSIGNED',
          )
          .map((b) => b.id),
      );

      const itemById = new Map(bookingItems.map((i) => [i.id, i]));
      const techSkills = techProfile?.skills ?? [];
      const isJobBased = techProfile?.workforceMode === 'JOB_BASED';

      // Identify stale or skill-mismatched incoming booking notifications
      const staleNotifIds = incomingBookingNotifs
        .filter((n) => {
          if (isJobBased) return true;
          if (!activeBookingIds.has(n.bookingId as string)) return true;
          const itemId = (n.metadata as any)?.bookingItemId;
          if (itemId) {
            const item = itemById.get(itemId);
            if (
              !item ||
              (item.status !== 'TECHNICIAN_SEARCHING' &&
                item.status !== 'PENDING_MATCHING')
            ) {
              return true;
            }
            if (
              item.service &&
              !technicianHasCategorySkill(techSkills, {
                categoryId: item.service.categoryId,
                parentCategoryId: item.service.Category?.parentId ?? null,
                categorySlug: item.service.Category?.slug ?? null,
              })
            ) {
              return true;
            }
          }
          return false;
        })
        .map((n) => n.id);

      if (staleNotifIds.length > 0) {
        // Delete them from DB
        await this.prisma.notification.deleteMany({
          where: { id: { in: staleNotifIds } },
        });

        // Filter them out of the return array
        result = allNotifications.filter((n) => !staleNotifIds.includes(n.id));
      }
    }

    if (scope === 'd2c') {
      const d2cJobs = await this.prisma.d2cOemJob.findMany({
        select: { id: true },
      });
      const d2cJobIdSet = new Set(d2cJobs.map((j) => j.id));

      return result.filter((n) => {
        // Strictly exclude standard B2C customer booking requests
        if (
          n.type === 'booking:incoming' ||
          n.type === 'BOOKING_ASSIGNED' ||
          n.type === 'BOOKING_RESCHEDULED' ||
          n.type === 'BOOKING_CANCELLED'
        ) {
          return false;
        }

        const meta = n.metadata as any;
        if (meta?.isD2c === true) return true;
        if (n.type?.startsWith('D2C_') || n.type?.startsWith('KYC_')) return true;
        if (meta?.jobId && d2cJobIdSet.has(meta.jobId)) return true;
        if (n.bookingId && d2cJobIdSet.has(n.bookingId)) return true;

        return false;
      });
    }

    // Enterprise Isolation: Strictly filter OUT all D2C notifications from regular technician dashboard.
    // Even if registered under the exact same phone number or userId, D2C notifications belong strictly to the D2C application.
    return result.filter((n) => {
      const meta = n.metadata as any;
      if (meta?.isD2c === true) return false;
      if (meta?.jobTicketNumber) return false;
      if (meta?.inquiryCode) return false;
      if (meta?.appType === 'D2C' || meta?.appType === 'D2C_TECHNICIAN') return false;
      if (n.type?.startsWith('D2C_') || n.type?.startsWith('d2c:')) return false;
      return true;
    });
  }

  async markNotificationRead(userId: string, notificationId: string) {
    const notification = await this.prisma.notification.findUnique({
      where: { id: notificationId },
    });

    if (!notification || notification.recipientId !== userId) {
      throw new BadRequestException('Notification not found');
    }

    return this.prisma.notification.update({
      where: { id: notificationId },
      data: { isRead: true },
    });
  }

  async markAllNotificationsRead(userId: string) {
    // Strictly isolate: mark only regular technician notifications as read so unread D2C notifications in D2C app are preserved
    const result = await this.prisma.notification.updateMany({
      where: {
        recipientId: userId,
        isRead: false,
        NOT: [
          { type: { startsWith: 'D2C_' } },
          { type: { startsWith: 'd2c:' } },
        ],
      },
      data: { isRead: true },
    });
    return { success: true, count: result.count };
  }

  async getEarnings(userId: string) {
    const profile = await this.prisma.technicianProfile.findUnique({
      where: { userId },
      include: { bankDetails: true },
    });

    if (!profile) throw new BadRequestException('Technician profile not found');

    let wallet = await this.prisma.technicianWallet.findUnique({
      where: { technicianId: profile.id },
    });

    if (!wallet) {
      wallet = await this.prisma.technicianWallet.create({
        data: {
          technicianId: profile.id,
          availableBalance: 0.0,
        },
      });
    }

    const now = new Date();
    const todayStart = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
    );
    const weekStart = new Date(now);
    weekStart.setDate(now.getDate() - now.getDay());
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

    const transactions = await this.prisma.walletTransaction.findMany({
      where: { walletId: wallet.id },
      orderBy: { createdAt: 'desc' },
    });

    let today = 0,
      thisWeek = 0,
      thisMonth = 0,
      lifetime = 0;

    const mappedTransactions = [];

    const bookingIds = transactions
      .filter((t) => t.referenceId)
      .map((t) => t.referenceId as string);
    const bookings =
      bookingIds.length > 0
        ? await this.prisma.booking.findMany({
            where: { id: { in: bookingIds } },
            select: {
              id: true,
              customer: { select: { name: true } },
              items: {
                take: 1,
                select: {
                  service: {
                    select: {
                      title: true,
                      Category: { select: { name: true } },
                    },
                  },
                },
              },
            },
          })
        : [];

    const bookingMap = new Map(bookings.map((b) => [b.id, b]));

    for (const tx of transactions) {
      if (tx.type === 'JOB_EARNING') {
        const amount = tx.amount;
        lifetime += amount;
        if (tx.createdAt >= todayStart) today += amount;
        if (tx.createdAt >= weekStart) thisWeek += amount;
        if (tx.createdAt >= monthStart) thisMonth += amount;
      }

      const booking = tx.referenceId ? bookingMap.get(tx.referenceId) : null;
      let serviceName =
        booking?.items[0]?.service?.title || tx.description || 'Service';
      let categoryName =
        booking?.items[0]?.service?.Category?.name || 'Category';

      if (tx.type === 'RECHARGE') {
        serviceName = 'Wallet Recharge';
        categoryName = 'Wallet';
      } else if (tx.type === 'WITHDRAWAL') {
        serviceName = 'Payout Withdrawal';
        categoryName = 'Payout';
      } else if (tx.type === 'CASH_COLLECTION_SETTLEMENT') {
        serviceName = 'Platform Commission Deduction';
        categoryName = 'Settlement';
      }

      mappedTransactions.push({
        id: tx.id,
        bookingId: tx.referenceId || tx.id,
        customerName:
          booking?.customer?.name ||
          (tx.type === 'RECHARGE' ? 'Self' : 'Mubryx Platform'),
        serviceName,
        applianceName: categoryName,
        amount: tx.amount,
        date: tx.createdAt.toISOString(),
        status: 'paid',
      });
    }

    const totalJobsResult = await this.prisma.booking.count({
      where: {
        technicianId: profile.id,
        status: { in: ['COMPLETED', 'SERVICE_COMPLETED'] },
      },
    });

    return {
      summary: {
        today: Math.round(today * 100) / 100,
        todayChange: 0,
        thisWeek: Math.round(thisWeek * 100) / 100,
        weekChange: 0,
        thisMonth: Math.round(thisMonth * 100) / 100,
        monthLabel: monthStart.toLocaleString('default', { month: 'long' }),
        lifetime: Math.round(lifetime * 100) / 100,
        totalJobs: totalJobsResult,
      },
      transactions: mappedTransactions,
      payoutInfo: {
        availableBalance:
          Math.round((wallet?.availableBalance || 0) * 100) / 100,
        bank: profile.bankDetails
          ? {
              bankName: profile.bankDetails.bankName,
              maskedAccount:
                '•••• ' + profile.bankDetails.accountNumber.slice(-4),
              ifsc: profile.bankDetails.ifsc,
              isVerified: profile.bankDetails.isVerified,
            }
          : null,
        upi: profile.bankDetails?.upiId
          ? {
              upiId: profile.bankDetails.upiId,
              isVerified: profile.bankDetails.upiVerified,
            }
          : null,
      },
      withdrawalHistory: [],
    };
  }
}
