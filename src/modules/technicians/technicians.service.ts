import {
  Injectable,
  BadRequestException,
  UnauthorizedException,
  ForbiddenException,
  Inject,
  Logger,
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
  STORAGE_PROVIDER,
  StorageProvider,
} from '../../infrastructure/storage/storage.provider';
import { DocumentType, OnboardingStatus } from '../../generated/prisma/client';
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

    let signedProfilePhoto = profile.profilePhoto;
    if (signedProfilePhoto) {
      try {
        signedProfilePhoto =
          await this.storageProvider.getSignedUrl(signedProfilePhoto);
      } catch (err) {
        // Fallback to original url if signing fails
      }
    }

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

    // Fast query for single highest-priority active job
    const activeJob = await this.prisma.booking.findFirst({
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
    });

    // Upcoming jobs (assigned/accepted but not active)
    const upcomingJobs = await this.prisma.booking.findMany({
      where: {
        technicianId: profile.id,
        status: { in: ['TECHNICIAN_ASSIGNED', 'TECHNICIAN_ACCEPTED'] },
        ...(activeJob ? { id: { not: activeJob.id } } : {}),
      },
      orderBy: { scheduledAt: 'asc' },
      take: 3,
      include: {
        customer: { select: { name: true, phone: true } },
        address: true,
        items: { include: { service: true } },
      },
    });

    // Count assigned active jobs currently assigned to technician
    const activeAssignedCount = await this.prisma.booking.count({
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
    });

    const [todayCompleted] = await Promise.all([
      this.prisma.booking.count({
        where: {
          technicianId: profile.id,
          status: { in: ['COMPLETED', 'SERVICE_COMPLETED'] },
        },
      }),
    ]);

    return {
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
  }

  async getP1Dashboard(userId: string) {
    const [performance, earningsRes] = await Promise.all([
      this.getPerformance(userId),
      this.getEarnings(userId),
    ]);

    const todayEarnings =
      earningsRes?.summary?.today ?? performance.todayEarnings;

    return {
      earnings: todayEarnings,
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
      // Check if user exists and auto-provision TechnicianProfile to prevent blocking new/review accounts
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
      });

      if (user) {
        profile = await this.prisma.technicianProfile.create({
          data: {
            userId: user.id,
            fullName: user.name || 'Technician',
            onboardingStatus: 'APPROVED',
            currentCity: (user as any).city || 'Ahmedabad',
            currentState: (user as any).state || 'Gujarat',
          },
          select: { id: true, rating: true, totalRatings: true },
        });
      } else {
        // Return resilient zero-state metrics instead of crashing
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
    const objectKey = `technicians/${profile.id}/documents/${documentType}_${Date.now()}.${ext}`;

    const uploadedUrl = await this.storageProvider.upload({
      key: objectKey,
      buffer: fileData.buffer,
      mimeType: fileData.mimetype,
      isPrivate: true,
    });

    try {
      const existingDoc = await this.prisma.technicianDocument.findFirst({
        where: { technicianId: profile.id, type: documentType },
      });

      if (existingDoc) {
        await this.storageProvider
          .delete(existingDoc.objectKey)
          .catch(() => null);
        await this.prisma.technicianDocument.delete({
          where: { id: existingDoc.id },
        });
      }

      const newDoc = await this.prisma.technicianDocument.create({
        data: {
          technicianId: profile.id,
          type: documentType,
          objectKey,
          mimeType: fileData.mimetype,
          fileSize: fileData.buffer.length,
          status: 'PENDING',
        },
      });

      // Instantly invalidate caches so both admin & mobile dashboard see newly re-uploaded document
      try {
        await this.redis.del(`technician:profile:${userId}`);
        await this.redis.del(`cache:admin:technician:${profile.id}`);
        await this.redis.delByPattern('cache:admin:technicians:*');
        await this.redis.delByPattern('cache:admin:documents:*');
      } catch (cacheErr: any) {
        this.logger.warn(`Redis cache invalidation warning on doc upload: ${cacheErr?.message}`);
      }

      return {
        ...newDoc,
        url: uploadedUrl,
      };
    } catch (err) {
      await this.storageProvider.delete(objectKey).catch(() => null);
      throw err;
    }
  }

  async uploadProfilePhoto(
    userId: string,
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
    const objectKey = `technicians/${profile.id}/photo_${Date.now()}.${ext}`;

    const uploadedUrl = await this.storageProvider.upload({
      key: objectKey,
      buffer: fileData.buffer,
      mimeType: fileData.mimetype,
    });

    try {
      if (profile.profilePhoto) {
        await this.storageProvider
          .delete(profile.profilePhoto)
          .catch(() => null);
      }

      return await this.prisma.technicianProfile.update({
        where: { userId },
        data: { profilePhoto: uploadedUrl },
        include: {
          documents: true,
          experiences: true,
          skills: true,
        },
      });
    } catch (err) {
      await this.storageProvider.delete(objectKey).catch(() => null);
      throw err;
    }
  }

  async updateSkills(userId: string, dto: UpdateSkillsDto) {
    const profile = await this.prisma.technicianProfile.findUnique({
      where: { userId },
    });
    if (!profile) throw new BadRequestException('Technician profile not found');

    return this.prisma.technicianProfile.update({
      where: { userId },
      data: {
        skills: {
          set: dto.categoryIds.map((id) => ({ id })),
        },
      },
      include: {
        documents: true,
        experiences: true,
        skills: true,
      },
    });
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

    return this.prisma.technicianProfile.update({
      where: { userId },
      data: dataToUpdate,
    });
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
        skills: { select: { id: true } },
      },
    });
    if (!profile) throw new BadRequestException('Technician profile not found');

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

    const cacheKey = `nearby:${profile.id}:${roundedLat}:${roundedLng}:${sort}:${category || 'all'}:${limit}:${cursor || '0'}`;

    try {
      const cached = await this.redis.get(cacheKey);
      if (cached) {
        return JSON.parse(cached);
      }
    } catch {
      // Ignore Redis read errors
    }


    const now = new Date();
    const whereCondition: any = {
      technicianId: profile.id,
      status: 'OFFERED',
      expiresAt: { gt: now },
      booking: {
        status: {
          in: ['TECHNICIAN_SEARCHING', 'PENDING_MATCHING', 'PARTIALLY_ASSIGNED'],
        },
      },
      bookingItem: {
        status: {
          in: ['TECHNICIAN_SEARCHING', 'PENDING_MATCHING'],
        },
      },
    };

    if (category) {
      whereCondition.bookingItem = {
        OR: [
          { categoryNameSnapshot: { contains: category, mode: 'insensitive' } },
          {
            service: {
              category: { name: { contains: category, mode: 'insensitive' } },
            },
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
      take: limit + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });

    let hasMore = false;
    let nextCursor: string | null = null;

    let rawItems = dispatches;
    if (rawItems.length > limit) {
      hasMore = true;
      rawItems = rawItems.slice(0, limit);
      nextCursor = rawItems[rawItems.length - 1].id;
    }

    const formattedData = rawItems.map((dispatch: any) => {
      const bItem = dispatch.bookingItem;
      const booking = dispatch.booking;
      const service = bItem?.service;
      const customer = booking?.customer;
      const address = booking?.address;

      const bookingLat = booking?.serviceLatitude ?? address?.latitude ?? null;
      const bookingLng =
        booking?.serviceLongitude ?? address?.longitude ?? null;
      const realDistance = calculateHaversineDistanceKm(
        profile.latitude,
        profile.longitude,
        bookingLat,
        bookingLng,
      );
      const finalDistanceKm =
        dispatch.distanceKm && dispatch.distanceKm > 0
          ? dispatch.distanceKm
          : realDistance > 0
            ? realDistance
            : 0;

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
      if (
        typeof profile.latitude !== 'number' ||
        typeof profile.longitude !== 'number' ||
        !Number.isFinite(profile.latitude) ||
        !Number.isFinite(profile.longitude) ||
        (profile.latitude === 0 && profile.longitude === 0)
      ) {
        return;
      }

      const RADIUS_KM = 50.0; // Metropolitan 50 km discovery radius
      const lat0 = profile.latitude;
      const lng0 = profile.longitude;
      const deltaLat = RADIUS_KM / 110.574;
      const radLat = (lat0 * Math.PI) / 180;
      const cosLat = Math.cos(radLat);
      const safeCos = Math.abs(cosLat) > 0.01 ? Math.abs(cosLat) : 1;
      const deltaLng = RADIUS_KM / (111.32 * safeCos);

      const openBookings = await this.prisma.booking.findMany({
        where: {
          status: 'TECHNICIAN_SEARCHING',
          serviceLatitude: {
            gte: lat0 - deltaLat,
            lte: lat0 + deltaLat,
          },
          serviceLongitude: {
            gte: lng0 - deltaLng,
            lte: lng0 + deltaLng,
          },
          ...(skillCategoryIds.length > 0
            ? {
                items: {
                  some: {
                    service: {
                      categoryId: { in: skillCategoryIds },
                    },
                  },
                },
              }
            : {}),
        },
        include: {
          items: { include: { service: true } },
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

        const matchingItems = booking.items.filter((item) => {
          const isUnassigned =
            item.status === 'PENDING_MATCHING' ||
            item.status === 'TECHNICIAN_SEARCHING';
          const matchesSkill =
            skillCategoryIds.length === 0 ||
            (item.service?.categoryId &&
              skillCategoryIds.includes(item.service.categoryId));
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

          // Strictly respect technician's rejection or assignment decision: NEVER resurrect rejected offers
          if (
            existingDispatch &&
            ['REJECTED', 'ACCEPTED', 'CANCELLED', 'EXPIRED', 'SUPERSEDED'].includes(
              existingDispatch.status,
            )
          ) {
            continue;
          }

          upsertPromises.push(
            this.prisma.bookingDispatch.upsert({
              where: {
                bookingItemId_technicianId: {
                  bookingItemId: item.id,
                  technicianId: profile.id,
                },
              },
              update: {
                status: 'OFFERED',
                expiresAt,
                distanceKm: Number(distance.toFixed(1)),
                bookingId: booking.id,
              },
              create: {
                bookingId: booking.id,
                bookingItemId: item.id,
                technicianId: profile.id,
                distanceKm: Number(distance.toFixed(1)),
                status: 'OFFERED',
                expiresAt,
              },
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

      const [bookings, bookingItems] = await Promise.all([
        this.prisma.booking.findMany({
          where: { id: { in: bookingIds } },
          select: { id: true, status: true },
        }),
        itemIds.length > 0
          ? this.prisma.bookingItem.findMany({
              where: { id: { in: itemIds } },
              select: { id: true, status: true },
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

      const activeItemIds = new Set(
        bookingItems
          .filter(
            (i) =>
              i.status === 'TECHNICIAN_SEARCHING' ||
              i.status === 'PENDING_MATCHING',
          )
          .map((i) => i.id),
      );

      // Identify stale notifications
      const staleNotifIds = incomingBookingNotifs
        .filter((n) => {
          if (!activeBookingIds.has(n.bookingId as string)) return true;
          const itemId = (n.metadata as any)?.bookingItemId;
          if (itemId && !activeItemIds.has(itemId)) return true;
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
    const bookings = await this.prisma.booking.findMany({
      where: { id: { in: bookingIds } },
      include: {
        customer: { select: { name: true } },
        items: { include: { service: { include: { Category: true } } } },
      },
    });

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
