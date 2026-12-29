import {
  Injectable,
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  NotFoundException,
  ServiceUnavailableException,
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
import { EmailService, maskEmail } from '../../infrastructure/mail/email.service';
import {
  TechnicianAuthMode,
  TechnicianRequestOtpDto,
  TechnicianVerifyOtpDto,
} from './dto/auth.dto';
import {
  DRAFT_RETENTION_MS,
  TechnicianDraftCleanupService,
  computeTechnicianResumeStep,
  getDraftExpiresAt,
  isExpiredDraftProfile,
} from './technician-draft-cleanup.service';

interface TechnicianAuthChallenge {
  phone: string;
  email: string | null;
  mode: TechnicianAuthMode | 'LEGACY';
  userId: string | null;
  smsDelivered: boolean;
  emailDelivered: boolean;
  emailToAttach: string | null;
}

const TECH_AUTH_CHALLENGE_TTL_SEC = 30 * 60; // 30m so resend works even after 5m OTP expiry
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function normalizeEmail(raw?: string | null): string | null {
  const cleaned = String(raw ?? '').trim().toLowerCase();
  if (!cleaned || cleaned.length > 160 || !EMAIL_REGEX.test(cleaned)) {
    return null;
  }
  return cleaned;
}

function maskPhone(phone: string | null | undefined): string {
  const clean = String(phone ?? '').replace(/\D/g, '').slice(-10);
  if (clean.length < 4) return '+91 ••••••••';
  return `+91 ••••••${clean.slice(-4)}`;
}

function userHasTechnicianRole(user: { role?: string; roles?: any }): boolean {
  const roles: string[] =
    Array.isArray(user?.roles) && user.roles.length > 0
      ? user.roles
      : user?.role
        ? [user.role]
        : [];
  return roles.includes('TECHNICIAN');
}
import {
  UpdateBasicInfoDto,
  UpdateProfileDto,
  UpsertBankDetailsDto,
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
    @Optional() private readonly emailService?: EmailService,
    @Optional() private readonly draftCleanupService?: TechnicianDraftCleanupService,
  ) {}

  private async purgeDraftIfExpired(profile: any): Promise<boolean> {
    if (!isExpiredDraftProfile(profile)) return false;
    if (this.draftCleanupService) {
      return this.draftCleanupService.purgeExpiredDraft(
        profile,
        new Date(Date.now() - DRAFT_RETENTION_MS),
      );
    }
    const cutoffDate = new Date(Date.now() - DRAFT_RETENTION_MS);
    const deleted = await this.prisma.$transaction(async (tx) => {
      const wallet = await tx.technicianWallet.findUnique({
        where: { technicianId: profile.id },
        select: {
          id: true,
          availableBalance: true,
          _count: { select: { transactions: true } },
        },
      });
      if (wallet && (wallet.availableBalance !== 0 || wallet._count.transactions > 0)) {
        return { count: 0 };
      }
      const stillExpired = await tx.technicianProfile.findFirst({
        where: {
          id: profile.id,
          onboardingStatus: OnboardingStatus.DRAFT,
          submittedAt: null,
          updatedAt: { lt: cutoffDate },
          bookings: { none: {} },
          dispatches: { none: {} },
          bookingItems: { none: {} },
          reviews: { none: {} },
          b2bAssignments: { none: {} },
          b2bJobs: { none: {} },
          b2bJobParts: { none: {} },
          bookingSpareParts: { none: {} },
          b2bJobRemarks: { none: {} },
          b2bJobPhotos: { none: {} },
          attendances: { none: {} },
          leaveRequests: { none: {} },
        },
        select: { id: true },
      });
      if (!stillExpired) return { count: 0 };
      if (wallet) {
        const wDel = await tx.technicianWallet.deleteMany({
          where: {
            id: wallet.id,
            technicianId: profile.id,
            availableBalance: 0,
            transactions: { none: {} },
          },
        });
        if (wDel.count !== 1) return { count: 0 };
      }
      const pDel = await tx.technicianProfile.deleteMany({
        where: {
          id: profile.id,
          onboardingStatus: OnboardingStatus.DRAFT,
          submittedAt: null,
          updatedAt: { lt: cutoffDate },
          bookings: { none: {} },
          dispatches: { none: {} },
          bookingItems: { none: {} },
          reviews: { none: {} },
          b2bAssignments: { none: {} },
          b2bJobs: { none: {} },
          b2bJobParts: { none: {} },
          bookingSpareParts: { none: {} },
          b2bJobRemarks: { none: {} },
          b2bJobPhotos: { none: {} },
          attendances: { none: {} },
          leaveRequests: { none: {} },
        },
      });
      if (pDel.count !== 1 && wallet) {
        throw new Error('DRAFT_CONCURRENT_MODIFICATION');
      }
      return pDel;
    }).catch((err: any) => {
      if (err?.message === 'DRAFT_CONCURRENT_MODIFICATION') {
        return { count: 0 };
      }
      throw err;
    });
    return deleted.count === 1;
  }

  private normalizeAndValidateUpload(
    fileData: { buffer: Buffer; filename: string; mimetype: string },
    allowPdf: boolean,
  ): { mime: string; ext: string } {
    const rawMime = String(fileData.mimetype || '')
      .trim()
      .toLowerCase()
      .replace(/^image\/jpg$/, 'image/jpeg');
    const allowed = allowPdf
      ? ['image/jpeg', 'image/png', 'image/webp', 'application/pdf']
      : ['image/jpeg', 'image/png', 'image/webp'];
    if (!allowed.includes(rawMime)) {
      throw new BadRequestException(
        allowPdf
          ? 'Invalid file type. Allowed formats: JPEG, PNG, WEBP, PDF.'
          : 'Invalid image type. Allowed formats: JPEG, PNG, WEBP.',
      );
    }
    const buf = fileData.buffer;
    const isJpeg = buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    const isPng =
      buf.length >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47;
    const isWebp =
      buf.length >= 12 &&
      buf.toString('ascii', 0, 4) === 'RIFF' &&
      buf.toString('ascii', 8, 12) === 'WEBP';
    const isPdf =
      allowPdf &&
      buf.length >= 4 &&
      buf[0] === 0x25 &&
      buf[1] === 0x50 &&
      buf[2] === 0x44 &&
      buf[3] === 0x46;
    if (!isJpeg && !isPng && !isWebp && !isPdf) {
      throw new BadRequestException(
        allowPdf
          ? 'Uploaded file content does not match a valid JPEG, PNG, WEBP, or PDF.'
          : 'Uploaded file content does not match a valid JPEG, PNG, or WEBP image.',
      );
    }
    if (isPdf) return { mime: 'application/pdf', ext: 'pdf' };
    if (isPng) return { mime: 'image/png', ext: 'png' };
    if (isWebp) return { mime: 'image/webp', ext: 'webp' };
    return { mime: 'image/jpeg', ext: 'jpg' };
  }

  private challengeKey(challengeId: string): string {
    return `tech:auth:challenge:${challengeId}`;
  }

  private async saveChallenge(
    challengeId: string,
    payload: TechnicianAuthChallenge,
  ): Promise<void> {
    await this.redis.set(
      this.challengeKey(challengeId),
      JSON.stringify(payload),
      TECH_AUTH_CHALLENGE_TTL_SEC,
    );
  }

  private async loadChallenge(
    challengeId: string,
  ): Promise<TechnicianAuthChallenge | null> {
    try {
      const raw = await this.redis.get(this.challengeKey(challengeId));
      if (!raw) return null;
      const parsed = JSON.parse(raw) as TechnicianAuthChallenge;
      if (!parsed || typeof parsed.phone !== 'string' || !parsed.phone) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  private buildOtpMessage(
    smsOk: boolean,
    emailOk: boolean,
    emailExpected: boolean,
  ): string {
    if (smsOk && emailOk) {
      return 'OTP sent to your mobile number and email address.';
    }
    if (smsOk && !emailExpected) {
      return 'OTP sent to your registered mobile number.';
    }
    if (smsOk && !emailOk) {
      return 'OTP sent via SMS. Email delivery is temporarily unavailable.';
    }
    if (!smsOk && emailOk) {
      return 'OTP sent to your email address. SMS delivery is temporarily unavailable.';
    }
    return 'OTP sent successfully.';
  }

  async requestOtp(input: TechnicianRequestOtpDto | string) {
    const dto: TechnicianRequestOtpDto =
      typeof input === 'string' ? { phone: input } : input || {};

    let normalizedPhone: string | null = null;
    let targetEmail: string | null = null;
    let emailToAttach: string | null = null;
    let recipientName: string | null = null;
    let existingUserId: string | null = null;
    let resolvedMode: TechnicianAuthMode | 'LEGACY' = 'LEGACY';
    let challengeId = crypto.randomBytes(24).toString('base64url');
    let includeLegacyRawPhone = false;

    if (dto.challengeId) {
      const existing = await this.loadChallenge(dto.challengeId);
      if (!existing) {
        throw new BadRequestException(
          'Your verification session expired. Please enter your details again.',
        );
      }
      challengeId = dto.challengeId;
      normalizedPhone = existing.phone;
      resolvedMode = existing.mode;
      emailToAttach = existing.emailToAttach;
      targetEmail = existing.email;

      // Refresh strictly from technician_profiles.email (never Admin/Customer users.email).
      const user = await this.prisma.user.findUnique({
        where: { phone: normalizedPhone },
        include: { technicianProfile: true },
      });
      if (user) {
        if (!user.isActive) {
          await this.redis.del(this.challengeKey(challengeId));
          throw new ForbiddenException(
            'Your account has been deactivated. Please contact Mubryx support.',
          );
        }
        const isTech = Boolean(user.technicianProfile && userHasTechnicianRole(user));
        if (resolvedMode === 'SIGN_IN' && !isTech) {
          await this.redis.del(this.challengeKey(challengeId));
          throw new NotFoundException(
            'No technician account found for these details. New here? Switch to Onboard to register.',
          );
        }
        if (isTech) {
          existingUserId = user.id;
          recipientName = user.technicianProfile?.fullName || user.name;
          if (user.technicianProfile?.email) {
            targetEmail = user.technicianProfile.email.trim().toLowerCase();
            emailToAttach = null;
          }
        }
      }
    } else if (dto.mode === 'ONBOARD') {
      resolvedMode = 'ONBOARD';
      normalizedPhone = normalizeIndianPhoneNumber(dto.phone || '');
      if (!normalizedPhone) {
        throw new BadRequestException('Please enter a valid 10-digit Indian mobile number.');
      }
      const normalizedEmail = normalizeEmail(dto.email);
      if (!normalizedEmail) {
        throw new BadRequestException('Please enter a valid email address.');
      }

      // Check uniqueness strictly inside technician_profiles (isolated from Admin, Customer, B2B).
      const [userByPhone, techByEmail] = await Promise.all([
        this.prisma.user.findUnique({
          where: { phone: normalizedPhone },
          include: { technicianProfile: true },
        }),
        this.prisma.technicianProfile.findFirst({
          where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
          include: { user: true },
        }),
      ]);

      if (
        (userByPhone && !userByPhone.isActive) ||
        (techByEmail?.user && !techByEmail.user.isActive)
      ) {
        throw new ForbiddenException(
          'Your account has been deactivated. Please contact Mubryx support.',
        );
      }

      let existingTechByPhone =
        userByPhone && userByPhone.technicianProfile && userHasTechnicianRole(userByPhone)
          ? userByPhone.technicianProfile
          : null;

      // Lazily purge expired >30-day DRAFT accounts so users can re-onboard cleanly without 409.
      if (existingTechByPhone && isExpiredDraftProfile(existingTechByPhone)) {
        const purged = await this.purgeDraftIfExpired(existingTechByPhone);
        if (purged) existingTechByPhone = null;
      }
      let activeTechByEmail = techByEmail;
      if (activeTechByEmail && isExpiredDraftProfile(activeTechByEmail)) {
        const purged = await this.purgeDraftIfExpired(activeTechByEmail);
        if (purged) activeTechByEmail = null;
      }

      if (
        existingTechByPhone &&
        activeTechByEmail &&
        existingTechByPhone.userId !== activeTechByEmail.userId
      ) {
        throw new ConflictException(
          'This email address is already linked to a different technician account. Please sign in or use a different email.',
        );
      }
      if (activeTechByEmail && (!userByPhone || activeTechByEmail.userId !== userByPhone.id)) {
        throw new ConflictException(
          'This email address is already registered on the Technician portal. Please switch to Sign In.',
        );
      }
      if (existingTechByPhone) {
        if (
          existingTechByPhone.email &&
          existingTechByPhone.email.trim().toLowerCase() !== normalizedEmail
        ) {
          throw new ConflictException(
            'This mobile number is already registered with a different email address on the Technician portal. Please switch to Sign In.',
          );
        }
        throw new ConflictException(
          'This technician account is already registered. Please switch to Sign In.',
        );
      }

      existingUserId = userByPhone?.id || null;
      recipientName = userByPhone?.name || null;
      targetEmail = normalizedEmail;
      emailToAttach = normalizedEmail;
    } else if (dto.mode === 'SIGN_IN' || (dto.identifier && dto.identifier.trim().length > 0)) {
      resolvedMode = 'SIGN_IN';
      const rawIdentifier = String(dto.identifier || dto.phone || dto.email || '').trim();
      if (!rawIdentifier) {
        throw new BadRequestException('Please enter your registered email address or mobile number.');
      }

      let techRecord: { user: any; techProfile: any } | null = null;
      if (rawIdentifier.includes('@')) {
        const parsedEmail = normalizeEmail(rawIdentifier);
        if (!parsedEmail) {
          throw new BadRequestException('Please enter a valid email address.');
        }
        // Lookup strictly inside technician_profiles — never falls back to users.email (Admin/Customer).
        const byTechEmail = await this.prisma.technicianProfile.findFirst({
          where: { email: { equals: parsedEmail, mode: 'insensitive' } },
          include: { user: true },
        });
        if (byTechEmail?.user && userHasTechnicianRole(byTechEmail.user)) {
          techRecord = { user: byTechEmail.user, techProfile: byTechEmail };
        }
      } else {
        const parsedPhone = normalizeIndianPhoneNumber(rawIdentifier);
        if (!parsedPhone) {
          throw new BadRequestException(
            'Please enter a valid 10-digit Indian mobile number or email address.',
          );
        }
        const byPhone = await this.prisma.user.findUnique({
          where: { phone: parsedPhone },
          include: { technicianProfile: true },
        });
        if (byPhone && byPhone.technicianProfile && userHasTechnicianRole(byPhone)) {
          techRecord = { user: byPhone, techProfile: byPhone.technicianProfile };
        }
      }

      if (!techRecord) {
        throw new NotFoundException(
          'No technician account found for these details. New here? Switch to Onboard and enter both your email address and mobile number.',
        );
      }
      if (!techRecord.user.isActive) {
        throw new ForbiddenException(
          'Your account has been deactivated. Please contact Mubryx support.',
        );
      }

      normalizedPhone = techRecord.user.phone;
      targetEmail = techRecord.techProfile.email
        ? String(techRecord.techProfile.email).trim().toLowerCase()
        : null;
      recipientName = techRecord.techProfile.fullName || techRecord.user.name;
      existingUserId = techRecord.user.id;
    } else if (dto.phone) {
      // Backward compatibility for older Play Store app versions sending { phone } only.
      // Never reads Admin/Customer users.email!
      resolvedMode = 'LEGACY';
      includeLegacyRawPhone = true;
      normalizedPhone = normalizeIndianPhoneNumber(dto.phone);
      if (!normalizedPhone) {
        throw new BadRequestException('Invalid Indian mobile number');
      }
      const user = await this.prisma.user.findUnique({
        where: { phone: normalizedPhone },
        include: { technicianProfile: true },
      });
      if (user) {
        if (!user.isActive) {
          throw new ForbiddenException(
            'Your account has been deactivated. Please contact Mubryx support.',
          );
        }
        if (user.technicianProfile && userHasTechnicianRole(user)) {
          existingUserId = user.id;
          recipientName = user.technicianProfile.fullName || user.name;
          targetEmail = user.technicianProfile.email
            ? user.technicianProfile.email.trim().toLowerCase()
            : null;
        }
      }
    } else {
      throw new BadRequestException(
        'Please enter your registered email address or mobile number.',
      );
    }

    if (!normalizedPhone) {
      throw new BadRequestException('Invalid Indian mobile number');
    }

    // Play Store review account: seed static OTP hash without sending real SMS or email.
    if (this.reviewAccountService.isReviewPhone(normalizedPhone)) {
      await this.reviewAccountService.seedReviewOtp(normalizedPhone, 'technician');
      await this.saveChallenge(challengeId, {
        phone: normalizedPhone,
        email: targetEmail,
        mode: resolvedMode,
        userId: existingUserId,
        smsDelivered: true,
        emailDelivered: Boolean(targetEmail),
        emailToAttach: null,
      });
      return {
        message: this.buildOtpMessage(true, Boolean(targetEmail), Boolean(targetEmail)),
        ...(includeLegacyRawPhone ? { phone: normalizedPhone } : {}),
        challengeId,
        mode: resolvedMode,
        phoneMasked: maskPhone(normalizedPhone),
        emailMasked: maskEmail(targetEmail),
        deliveryChannels: {
          sms: true,
          email: Boolean(targetEmail),
        },
        emailMissing: !targetEmail,
        expiresIn: 300,
        resendAvailableIn: 30,
      };
    }

    const result = await this.otpService.requestDualChannelOtp({
      phone: normalizedPhone,
      email: targetEmail,
      actor: 'TECHNICIAN',
      purpose: 'LOGIN',
      emailPortal: 'TECHNICIAN',
      emailService: this.emailService,
      recipientName,
      contextLabel: 'Mubryx Technician App',
      textSmsOnly: true,
    });

    await this.saveChallenge(challengeId, {
      phone: normalizedPhone,
      email: targetEmail,
      mode: resolvedMode,
      userId: existingUserId,
      smsDelivered: result.deliveryChannels.sms,
      emailDelivered: result.deliveryChannels.email,
      emailToAttach,
    });

    return {
      message: this.buildOtpMessage(
        result.deliveryChannels.sms,
        result.deliveryChannels.email,
        Boolean(targetEmail),
      ),
      ...(includeLegacyRawPhone ? { phone: normalizedPhone } : {}),
      challengeId,
      mode: resolvedMode,
      phoneMasked: maskPhone(normalizedPhone),
      emailMasked: maskEmail(targetEmail),
      deliveryChannels: result.deliveryChannels,
      emailMissing: !targetEmail,
      expiresIn: result.expiresIn,
      resendAvailableIn: result.resendAvailableIn,
    };
  }

  async verifyOtp(dto: TechnicianVerifyOtpDto, deviceInfo?: string) {
    const cleanCode = String(dto.code ?? '').trim();
    if (!/^\d{6}$/.test(cleanCode)) {
      throw new BadRequestException('Please enter a valid 6-digit OTP.');
    }

    let normalizedPhone: string | null = null;
    let emailToAttach: string | null = null;
    let smsDelivered = true;
    let emailDelivered = false;
    let challengeFromRedis = false;

    if (dto.challengeId) {
      const challenge = await this.loadChallenge(dto.challengeId);
      if (!challenge) {
        throw new BadRequestException(
          'Your verification session expired. Please request a new OTP.',
        );
      }
      normalizedPhone = challenge.phone;
      emailToAttach = challenge.emailToAttach;
      smsDelivered = challenge.smsDelivered;
      emailDelivered = challenge.emailDelivered;
      challengeFromRedis = true;
    } else if (dto.identifier && dto.identifier.trim().length > 0) {
      const rawIdentifier = dto.identifier.trim();
      if (rawIdentifier.includes('@')) {
        const parsedEmail = normalizeEmail(rawIdentifier);
        if (!parsedEmail) {
          throw new BadRequestException('Please enter a valid email address.');
        }
        const byEmail = await this.prisma.technicianProfile.findFirst({
          where: { email: { equals: parsedEmail, mode: 'insensitive' } },
          include: { user: { select: { phone: true } } },
        });
        if (!byEmail?.user?.phone) {
          throw new BadRequestException('OTP expired or invalid');
        }
        normalizedPhone = byEmail.user.phone;
      } else {
        normalizedPhone = normalizeIndianPhoneNumber(rawIdentifier);
      }
    } else if (dto.phone) {
      normalizedPhone = normalizeIndianPhoneNumber(dto.phone);
    }

    if (!normalizedPhone) {
      throw new BadRequestException('Invalid Indian mobile number');
    }

    if (this.reviewAccountService.isReviewPhone(normalizedPhone)) {
      if (!this.reviewAccountService.validateReviewOtp(normalizedPhone, cleanCode)) {
        throw new BadRequestException(
          'Invalid OTP. Please check the code and try again.',
        );
      }
      await this.reviewAccountService.reseedAfterVerify(
        normalizedPhone,
        'technician',
      );
    } else {
      await this.otpService.verifyOtp(
        normalizedPhone,
        cleanCode,
        'TECHNICIAN',
        'LOGIN',
      );
    }

    let user = await this.prisma.user.findUnique({
      where: { phone: normalizedPhone },
    });

    if (user && !user.isActive) {
      if (dto.challengeId) {
        await this.redis.del(this.challengeKey(dto.challengeId));
      }
      throw new ForbiddenException(
        'Your account has been deactivated. Please contact Mubryx support.',
      );
    }

    // Only persist a newly collected email if SMTP actually accepted sending the OTP to it.
    const verifiedEmailToSet =
      challengeFromRedis && emailToAttach && emailDelivered
        ? emailToAttach
        : null;

    if (!user) {
      try {
        user = await this.prisma.user.create({
          data: {
            phone: normalizedPhone,
            name: dto.fullName?.trim() || null,
            role: 'TECHNICIAN',
            roles: ['TECHNICIAN'],
          },
        });
      } catch (err: any) {
        if (err?.code === 'P2002') {
          throw new ConflictException(
            'This mobile number is already registered. Please sign in instead.',
          );
        }
        throw err;
      }
    } else {
      const existingRoles: any[] =
        Array.isArray((user as any).roles) && (user as any).roles.length > 0
          ? (user as any).roles
          : [user.role];

      const mergedRoles = Array.from(new Set([...existingRoles, 'TECHNICIAN']));
      // NEVER overwrite users.email or Admin role on the shared anchor row!
      user = await this.prisma.user.update({
        where: { id: user.id },
        data: {
          roles: { set: mergedRoles as any },
        },
      });
    }

    let profile: any = await this.prisma.technicianProfile.findUnique({
      where: { userId: user.id },
      include: {
        documents: true,
        experiences: true,
        skills: true,
        bankDetails: true,
      },
    });

    // If an unsubmitted DRAFT onboarding profile is older than 30 days, purge it
    // cleanly so the technician starts fresh from Step 1 instead of seeing stale drafts.
    if (profile && isExpiredDraftProfile(profile)) {
      const purged = await this.purgeDraftIfExpired(profile);
      if (purged) {
        profile = null;
      }
    }

    if (!profile) {
      try {
        profile = await this.prisma.technicianProfile.create({
          data: {
            userId: user.id,
            fullName: dto.fullName?.trim() || user.name,
            contact: user.phone,
            email: verifiedEmailToSet,
            isEmailVerified: Boolean(verifiedEmailToSet),
            wallet: {
              create: {
                availableBalance: 0.0,
              },
            },
          },
          include: {
            documents: true,
            experiences: true,
            skills: true,
            bankDetails: true,
          },
        });
      } catch (err: any) {
        if (err?.code === 'P2002') {
          throw new ConflictException(
            'This email address is already registered to another technician account.',
          );
        }
        throw err;
      }
    } else if (verifiedEmailToSet && !profile.email) {
      try {
        profile = await this.prisma.technicianProfile.update({
          where: { id: profile.id },
          data: {
            email: verifiedEmailToSet,
            isEmailVerified: true,
          },
          include: {
            documents: true,
            experiences: true,
            skills: true,
            bankDetails: true,
          },
        });
      } catch (err: any) {
        if (err?.code === 'P2002') {
          throw new ConflictException(
            'This email address is already registered to another technician account.',
          );
        }
        throw err;
      }
    }

    if (!profile) {
      throw new BadRequestException('Failed to initialize technician profile.');
    }

    // Issue strictly platform-scoped TECHNICIAN token (cannot access /admin/* or customer routes).
    const tokens = await this.tokenService.generateTokens(
      user,
      deviceInfo,
      undefined,
      'TECHNICIAN',
    );

    if (dto.challengeId) {
      await this.redis.del(this.challengeKey(dto.challengeId));
    }

    return {
      user: {
        id: user.id,
        fullName: profile.fullName || user.name,
        phone: user.phone,
        email: profile.email ?? null,
        role: 'TECHNICIAN',
        roles: ['TECHNICIAN'],
        isPhoneVerified: smsDelivered,
        isEmailVerified: Boolean(profile.email && (emailDelivered || profile.isEmailVerified)),
      },
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      onboardingStatus: profile.onboardingStatus,
      resumeStep: computeTechnicianResumeStep(profile),
      draftExpiresAt: getDraftExpiresAt(profile),
      emailPendingVerification: Boolean(emailToAttach && !emailDelivered),
    };
  }

  async refreshTokens(refreshToken: string, deviceInfo?: string) {
    if (!refreshToken) {
      throw new UnauthorizedException('Refresh token is required');
    }
    return this.tokenService.rotateTokens(refreshToken, deviceInfo);
  }

  async getProfile(userId: string, forceRefresh = false) {
    const cacheKey = `technician:profile:${userId}`;
    if (!forceRefresh) {
      try {
        const cached = await this.redis.get(cacheKey);
        if (cached) {
          return JSON.parse(cached);
        }
      } catch {
        // Redis fallback
      }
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

    if (profile && isExpiredDraftProfile(profile)) {
      const purged = await this.purgeDraftIfExpired(profile);
      if (purged) {
        profile = null;
      }
    }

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
    const passbookDocument = await this.resolvePassbookDocument(profile.documents || []);
    const enrichedBankDetails = profile.bankDetails
      ? {
          ...profile.bankDetails,
          branchName: profile.bankDetails.branchName || null,
          passbookDocumentId:
            profile.bankDetails.passbookDocumentId || passbookDocument?.id || null,
          passbookDocument,
        }
      : null;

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
      totalExperience: profile.experiences?.[0]?.totalExperience ?? null,
      resumeStep: computeTechnicianResumeStep(profile),
      draftExpiresAt: getDraftExpiresAt(profile),
      profilePhoto: signedProfilePhoto,
      bankDetails: enrichedBankDetails,
      passbookDocument,
      phone: profile.user?.phone,
      email: profile.email ?? null,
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
        workforceMode: true,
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
      workforceMode: profile.workforceMode,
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

    const canEditBasicInfo =
      profile.onboardingStatus === OnboardingStatus.DRAFT ||
      profile.onboardingStatus === OnboardingStatus.REJECTED ||
      profile.onboardingStatus === OnboardingStatus.SUBMITTED ||
      profile.onboardingStatus === OnboardingStatus.UNDER_REVIEW ||
      profile.allowDocumentReupload === true;
    if (!canEditBasicInfo) {
      throw new ForbiddenException(
        'Basic onboarding details cannot be modified while your account is approved or suspended. Use Edit Profile to update your name, city, or email.',
      );
    }

    const cleanFullName = dto.fullName?.trim();
    if (cleanFullName) {
      await this.prisma.user.update({
        where: { id: userId },
        data: { name: cleanFullName },
      });
    }

    const contactToSave =
      dto.contact?.trim() || profile.contact || profile.user?.phone || null;

    const updated = await this.prisma.technicianProfile.update({
      where: { userId },
      data: {
        ...(cleanFullName !== undefined ? { fullName: cleanFullName } : {}),
        ...(dto.dateOfBirth !== undefined ? { dateOfBirth: dto.dateOfBirth.trim() } : {}),
        ...(dto.gender !== undefined ? { gender: dto.gender } : {}),
        ...(dto.currentCity !== undefined ? { currentCity: dto.currentCity.trim() } : {}),
        ...(dto.currentState !== undefined ? { currentState: dto.currentState.trim() } : {}),
        ...(dto.pinCode !== undefined ? { pinCode: dto.pinCode.trim() } : {}),
        ...(dto.bio !== undefined ? { bio: dto.bio.trim() } : {}),
        ...(typeof dto.latitude === 'number' && Number.isFinite(dto.latitude)
          ? { latitude: dto.latitude }
          : {}),
        ...(typeof dto.longitude === 'number' && Number.isFinite(dto.longitude)
          ? { longitude: dto.longitude }
          : {}),
        contact: contactToSave,
      },
      include: {
        documents: true,
        experiences: true,
        skills: true,
      },
    });

    await Promise.allSettled([
      this.redis.del(`technician:profile:${userId}`),
      this.redis.del(`technician:p0:${userId}`),
      this.redis.del(`cache:admin:technician:${profile.id}`),
      this.redis.delByPattern('cache:admin:technicians:*'),
    ]);

    return updated;
  }

  async updateProfile(userId: string, dto: UpdateProfileDto) {
    const profile = await this.prisma.technicianProfile.findUnique({
      where: { userId },
      include: { user: { select: { id: true, name: true, phone: true, email: true } } },
    });
    if (!profile) {
      throw new BadRequestException('Technician profile not found');
    }

    const cleanName = dto.fullName !== undefined ? dto.fullName.trim() : undefined;
    const cleanCity = dto.currentCity !== undefined ? dto.currentCity.trim() : undefined;
    const cleanState = dto.currentState !== undefined ? dto.currentState.trim() : undefined;

    if (cleanName !== undefined && cleanName.length < 2) {
      throw new BadRequestException('Please enter a valid full name.');
    }
    if (cleanCity !== undefined && cleanCity.length < 2) {
      throw new BadRequestException('Please enter a valid city.');
    }

    if (cleanName !== undefined) {
      await this.prisma.user.update({
        where: { id: userId },
        data: { name: cleanName },
      });
    }

    const updated = await this.prisma.technicianProfile.update({
      where: { userId },
      data: {
        ...(cleanName !== undefined ? { fullName: cleanName } : {}),
        ...(cleanCity !== undefined ? { currentCity: cleanCity } : {}),
        ...(cleanState !== undefined ? { currentState: cleanState } : {}),
        ...(typeof dto.latitude === 'number' && Number.isFinite(dto.latitude)
          ? { latitude: dto.latitude }
          : {}),
        ...(typeof dto.longitude === 'number' && Number.isFinite(dto.longitude)
          ? { longitude: dto.longitude }
          : {}),
      },
      include: {
        user: { select: { id: true, name: true, phone: true, email: true, role: true } },
      },
    });

    await Promise.allSettled([
      this.redis.del(`technician:profile:${userId}`),
      this.redis.del(`technician:p0:${userId}`),
      this.redis.del(`tech:profile:${userId}`),
      this.redis.del(`cache:admin:technician:${profile.id}`),
      this.redis.delByPattern('cache:admin:technicians:*'),
    ]);

    return {
      user: {
        id: updated.user.id,
        fullName: updated.user.name,
        phone: updated.user.phone,
        email: updated.email ?? null,
        role: 'TECHNICIAN',
      },
      fullName: updated.fullName,
      currentCity: updated.currentCity,
      currentState: updated.currentState,
      latitude: updated.latitude,
      longitude: updated.longitude,
    };
  }

  private emailChangeKey(userId: string): string {
    return `tech:email-change:${userId}`;
  }

  private emailChangeCooldownKey(userId: string): string {
    return `tech:email-change:cooldown:${userId}`;
  }

  private hashEmailChangeOtp(userId: string, newEmail: string, code: string): string {
    const secret =
      process.env.OTP_HASH_SECRET ||
      process.env.JWT_ACCESS_SECRET ||
      'mubryx-secure-otp-hash-secret-2026';
    return crypto
      .createHmac('sha256', secret)
      .update(`tech-email-change:${userId}:${newEmail}:${code}`)
      .digest('hex');
  }

  async requestEmailChangeOtp(userId: string, rawEmail: string) {
    const normalizedEmail = normalizeEmail(rawEmail);
    if (!normalizedEmail) {
      throw new BadRequestException('Please enter a valid email address.');
    }

    const tech = await this.prisma.technicianProfile.findUnique({
      where: { userId },
      include: { user: { select: { id: true, name: true, phone: true, isActive: true } } },
    });
    if (!tech || !tech.user) {
      throw new NotFoundException('Technician account not found.');
    }
    if (!tech.user.isActive) {
      throw new ForbiddenException(
        'Your account has been deactivated. Please contact Mubryx support.',
      );
    }

    if (tech.email && tech.email.trim().toLowerCase() === normalizedEmail) {
      throw new BadRequestException(
        'This is already your current registered email address.',
      );
    }

    // Uniqueness checked strictly inside technician_profiles (isolated from Admin/Customer/B2B).
    const taken = await this.prisma.technicianProfile.findFirst({
      where: {
        email: { equals: normalizedEmail, mode: 'insensitive' },
        userId: { not: userId },
      },
      select: { id: true },
    });
    if (taken) {
      throw new ConflictException(
        'This email address is already registered to another technician account.',
      );
    }

    const cooldownKey = this.emailChangeCooldownKey(userId);
    const lockAcquired = await this.redis.setNx(cooldownKey, '1', 30);
    if (!lockAcquired) {
      const ttl = await this.redis.ttl(cooldownKey);
      throw new HttpException(
        `Please wait ${ttl > 0 ? ttl : 30} seconds before requesting another OTP.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    if (!this.emailService) {
      await this.redis.del(cooldownKey);
      throw new ServiceUnavailableException(
        'Email verification service is temporarily unavailable.',
      );
    }

    const otp = crypto.randomInt(100000, 1000000).toString();
    const expiresIn = 300;
    const payload = {
      newEmail: normalizedEmail,
      otpHash: this.hashEmailChangeOtp(userId, normalizedEmail, otp),
      attempts: 0,
    };

    const key = this.emailChangeKey(userId);
    await this.redis.set(key, JSON.stringify(payload), expiresIn);

    const dispatch = await this.emailService.sendOtpEmail({
      to: normalizedEmail,
      otp,
      portal: 'TECHNICIAN',
      recipientName: tech.fullName || tech.user.name || 'Partner',
      contextLabel: 'Email Address Update Verification',
      expiresInSeconds: expiresIn,
    });

    if (dispatch.status !== 'ACCEPTED') {
      await this.redis.del(key, cooldownKey);
      throw new ServiceUnavailableException(
        'Could not send the verification code to that email address. Please check the email and try again.',
      );
    }

    return {
      message: 'Verification OTP sent to your new email address.',
      emailMasked: maskEmail(normalizedEmail),
      expiresIn,
      resendAvailableIn: 30,
    };
  }

  async verifyEmailChangeOtp(userId: string, rawCode: string) {
    const cleanCode = String(rawCode ?? '').trim();
    if (!/^\d{6}$/.test(cleanCode)) {
      throw new BadRequestException('Please enter a valid 6-digit OTP.');
    }

    const key = this.emailChangeKey(userId);
    const raw = await this.redis.get(key);
    if (!raw) {
      throw new BadRequestException(
        'Verification code expired. Please request a new OTP.',
      );
    }

    let state: { newEmail: string; otpHash: string; attempts: number };
    try {
      state = JSON.parse(raw);
    } catch {
      await this.redis.del(key);
      throw new BadRequestException(
        'Verification session invalid. Please request a new OTP.',
      );
    }

    if (state.attempts >= 5) {
      await this.redis.del(key);
      throw new HttpException(
        'Too many invalid attempts. Please request a new OTP.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const expectedBuf = Buffer.from(state.otpHash, 'hex');
    const providedBuf = Buffer.from(
      this.hashEmailChangeOtp(userId, state.newEmail, cleanCode),
      'hex',
    );
    const isMatch =
      expectedBuf.length === providedBuf.length &&
      crypto.timingSafeEqual(expectedBuf, providedBuf);

    if (!isMatch) {
      const nextAttempts = state.attempts + 1;
      if (nextAttempts >= 5) {
        await this.redis.del(key);
        throw new HttpException(
          'Too many invalid attempts. Please request a new OTP.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      const remainingTtl = await this.redis.ttl(key);
      await this.redis.set(
        key,
        JSON.stringify({ ...state, attempts: nextAttempts }),
        remainingTtl > 0 ? remainingTtl : 180,
      );
      throw new BadRequestException(
        `Invalid OTP. You have ${5 - nextAttempts} attempts left.`,
      );
    }

    // Consume atomically via Lua when available so parallel replay cannot succeed twice
    const client =
      typeof this.redis.getClient === 'function' ? this.redis.getClient() : null;
    if (client && typeof client.eval === 'function') {
      const lua = `
        if redis.call("GET", KEYS[1]) == ARGV[1] then
          redis.call("DEL", KEYS[1], KEYS[2])
          return 1
        end
        return 0
      `;
      const consumed = Number(
        await client.eval(lua, 2, key, this.emailChangeCooldownKey(userId), raw),
      );
      if (consumed !== 1) {
        throw new BadRequestException('Verification code already used or expired.');
      }
    } else {
      await this.redis.del(key, this.emailChangeCooldownKey(userId));
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { technicianProfile: true },
    });
    if (!user || !user.isActive || !user.technicianProfile) {
      throw new ForbiddenException(
        'Your technician account is inactive. Please contact Mubryx support.',
      );
    }

    // Update ONLY technician_profiles.email — Admin & Customer emails stay untouched!
    let updatedProfile: any;
    try {
      updatedProfile = await this.prisma.technicianProfile.update({
        where: { userId },
        data: {
          email: state.newEmail,
          isEmailVerified: true,
        },
      });
    } catch (err: any) {
      if (err?.code === 'P2002') {
        throw new ConflictException(
          'This email address was just claimed by another technician account. Please use a different email.',
        );
      }
      throw err;
    }

    const profile = { id: updatedProfile.id };

    await Promise.allSettled([
      this.redis.del(`otp:technician:login:${user.phone}`),
      this.redis.del(`otp:cooldown:technician:login:${user.phone}`),
      this.redis.del(`otp:attempts:technician:login:${user.phone}`),
      this.redis.del(`technician:profile:${userId}`),
      this.redis.del(`technician:p0:${userId}`),
      this.redis.del(`tech:profile:${userId}`),
      ...(profile ? [this.redis.del(`cache:admin:technician:${profile.id}`)] : []),
      this.redis.delByPattern('cache:admin:technicians:*'),
    ]);

    return {
      message: 'Email address updated successfully.',
      email: updatedProfile.email,
      user: {
        id: user.id,
        fullName: updatedProfile.fullName || user.name,
        phone: user.phone,
        email: updatedProfile.email,
        role: 'TECHNICIAN',
      },
    };
  }

  private async resolvePassbookDocument(documents: any[]) {
    const passbookDoc = (documents || [])
      .filter((d: any) => d?.type === DocumentType.PASSBOOK)
      .sort(
        (a: any, b: any) =>
          new Date(b.updatedAt || b.createdAt || 0).getTime() -
          new Date(a.updatedAt || a.createdAt || 0).getTime(),
      )[0];
    if (!passbookDoc) return null;

    const url = await resolveStoredMediaUrl(
      this.storageProvider,
      passbookDoc.objectKey,
      7200,
    );
    return {
      id: passbookDoc.id,
      type: passbookDoc.type,
      objectKey: passbookDoc.objectKey,
      mimeType: passbookDoc.mimeType,
      fileSize: passbookDoc.fileSize,
      status: passbookDoc.status || 'PENDING',
      rejectionReason: passbookDoc.rejectionReason || null,
      url: url || null,
      createdAt: passbookDoc.createdAt,
      updatedAt: passbookDoc.updatedAt,
    };
  }

  private async invalidateBankAndProfileCaches(
    userId: string,
    profileId: string,
    includeDocs = false,
  ) {
    const tasks: Array<Promise<any>> = [
      this.redis.del(`technician:profile:${userId}`),
      this.redis.del(`technician:p0:${userId}`),
      this.redis.del(`tech:profile:${userId}`),
      this.redis.del(`cache:admin:technician:${profileId}`),
      this.redis.delByPattern('cache:admin:technicians:*'),
    ];
    if (includeDocs) {
      tasks.push(this.redis.delByPattern('cache:admin:documents:*'));
    }
    await Promise.allSettled(tasks);
  }

  async getBankDetails(userId: string) {
    const profile = await this.prisma.technicianProfile.findUnique({
      where: { userId },
      select: {
        id: true,
        onboardingStatus: true,
        bankDetails: true,
        documents: {
          where: { type: DocumentType.PASSBOOK },
          orderBy: { updatedAt: 'desc' },
        },
      },
    });
    if (!profile) {
      throw new BadRequestException('Technician profile not found');
    }

    const passbookDocument = await this.resolvePassbookDocument(profile.documents || []);
    const bankDetails = profile.bankDetails
      ? {
          id: profile.bankDetails.id,
          bankName: profile.bankDetails.bankName,
          branchName: profile.bankDetails.branchName || null,
          accountNumber: profile.bankDetails.accountNumber,
          maskedAccount:
            profile.bankDetails.accountNumber &&
            profile.bankDetails.accountNumber !== 'REDACTED'
              ? `•••• ${profile.bankDetails.accountNumber.slice(-4)}`
              : null,
          ifsc: profile.bankDetails.ifsc,
          accountHolder: profile.bankDetails.accountHolder,
          upiId: profile.bankDetails.upiId || null,
          isVerified: Boolean(profile.bankDetails.isVerified),
          upiVerified: Boolean(profile.bankDetails.upiVerified),
          passbookDocumentId:
            profile.bankDetails.passbookDocumentId || passbookDocument?.id || null,
          passbookDocument,
          updatedAt: profile.bankDetails.updatedAt,
        }
      : null;

    return {
      bankDetails,
      passbookDocument,
      onboardingStatus: profile.onboardingStatus,
    };
  }

  async upsertBankDetails(userId: string, dto: UpsertBankDetailsDto) {
    const accountHolder = String(dto.accountHolder ?? '').trim();
    const bankName = String(dto.bankName ?? '').trim();
    const branchName = String(dto.branchName ?? '').trim();
    const accountNumber = String(dto.accountNumber ?? '').replace(/\s+/g, '');
    const ifsc = String(dto.ifsc ?? '').replace(/\s+/g, '').toUpperCase();
    const upiId =
      dto.upiId === undefined || dto.upiId === null || String(dto.upiId).trim() === ''
        ? null
        : String(dto.upiId).trim().toLowerCase();

    if (dto.confirmAccountNumber !== undefined) {
      const confirm = String(dto.confirmAccountNumber).replace(/\s+/g, '');
      if (confirm !== accountNumber) {
        throw new BadRequestException('Account number and confirm account number do not match.');
      }
    }

    const profile = await this.prisma.technicianProfile.findUnique({
      where: { userId },
      select: {
        id: true,
        userId: true,
        onboardingStatus: true,
        user: { select: { phone: true } },
        bankDetails: true,
        documents: {
          where: { type: DocumentType.PASSBOOK },
          orderBy: { updatedAt: 'desc' },
          take: 1,
        },
      },
    });
    if (!profile) {
      throw new BadRequestException('Technician profile not found');
    }

    const existing = profile.bankDetails;
    const latestPassbook = profile.documents?.[0] || null;
    const bankFieldsChanged =
      !existing ||
      existing.accountHolder !== accountHolder ||
      existing.bankName !== bankName ||
      (existing.branchName || null) !== branchName ||
      existing.accountNumber !== accountNumber ||
      existing.ifsc !== ifsc;
    const upiChanged = !existing || (existing.upiId || null) !== upiId;

    const nextIsVerified = bankFieldsChanged ? false : Boolean(existing?.isVerified);
    const nextUpiVerified =
      upiId === null ? false : upiChanged ? false : Boolean(existing?.upiVerified);

    await this.prisma.technicianBankDetails.upsert({
      where: { technicianId: profile.id },
      create: {
        technicianId: profile.id,
        accountHolder,
        bankName,
        branchName,
        accountNumber,
        ifsc,
        upiId,
        passbookDocumentId: latestPassbook?.id || null,
        isVerified: false,
        upiVerified: false,
      },
      update: {
        accountHolder,
        bankName,
        branchName,
        accountNumber,
        ifsc,
        upiId,
        passbookDocumentId: latestPassbook?.id || existing?.passbookDocumentId || null,
        isVerified: nextIsVerified,
        upiVerified: nextUpiVerified,
      },
    });

    if (profile.onboardingStatus === OnboardingStatus.DRAFT) {
      await this.prisma.technicianProfile.updateMany({
        where: { id: profile.id, onboardingStatus: OnboardingStatus.DRAFT },
        data: { updatedAt: new Date() },
      });
    }

    try {
      await this.prisma.auditLog.create({
        data: {
          userId,
          userPhone: profile.user?.phone || null,
          action: existing
            ? 'TECHNICIAN_BANK_DETAILS_UPDATED'
            : 'TECHNICIAN_BANK_DETAILS_CREATED',
          resourceType: 'TECHNICIAN_BANK_DETAILS',
          resourceId: profile.id,
          details: {
            bankName,
            branchName,
            maskedAccount: `****${accountNumber.slice(-4)}`,
            hasUpi: Boolean(upiId),
            passbookDocumentId: latestPassbook?.id || null,
            verificationReset: Boolean(existing && bankFieldsChanged && existing.isVerified),
          },
          status: 'SUCCESS',
        },
      });
    } catch (auditErr: any) {
      this.logger.warn(`Audit log warning on bank upsert: ${auditErr?.message}`);
    }

    await this.invalidateBankAndProfileCaches(userId, profile.id, false);
    return this.getBankDetails(userId);
  }

  async uploadPassbookDocument(
    userId: string,
    fileData: { buffer: Buffer; filename: string; mimetype: string },
  ) {
    const profile = await this.prisma.technicianProfile.findUnique({
      where: { userId },
      select: {
        id: true,
        userId: true,
        onboardingStatus: true,
        user: { select: { phone: true } },
        bankDetails: { select: { id: true, isVerified: true } },
      },
    });
    if (!profile) throw new BadRequestException('Technician profile not found');

    if (!fileData || !fileData.buffer) {
      throw new BadRequestException('File payload is missing');
    }

    const { mime: validatedMime, ext } = this.normalizeAndValidateUpload(fileData, true);
    const MAX_DOC_SIZE = 5 * 1024 * 1024;
    if (fileData.buffer.length > MAX_DOC_SIZE) {
      throw new BadRequestException('Passbook file size exceeds the 5MB limit.');
    }

    const objectKey = `technicians/${profile.id}/documents/PASSBOOK_${Date.now()}_${crypto.randomUUID().slice(0, 6)}.${ext}`;

    await this.storageProvider.upload({
      key: objectKey,
      buffer: fileData.buffer,
      mimeType: validatedMime,
      isPrivate: true,
    });

    const oldObjectKeys: string[] = [];
    let newDoc: any;
    try {
      newDoc = await this.prisma.$transaction(async (tx) => {
        const existingDocs = await tx.technicianDocument.findMany({
          where: { technicianId: profile.id, type: DocumentType.PASSBOOK },
          select: { id: true, objectKey: true },
        });
        for (const doc of existingDocs) {
          if (doc.objectKey) oldObjectKeys.push(doc.objectKey);
        }

        const created = await tx.technicianDocument.create({
          data: {
            technicianId: profile.id,
            type: DocumentType.PASSBOOK,
            objectKey,
            mimeType: fileData.mimetype,
            fileSize: fileData.buffer.length,
            status: 'PENDING',
          },
        });

        // Reset bank verification whenever a new passbook/cheque proof is uploaded
        if (profile.bankDetails) {
          await tx.technicianBankDetails.update({
            where: { technicianId: profile.id },
            data: {
              passbookDocumentId: created.id,
              isVerified: false,
            },
          });
        }

        if (existingDocs.length > 0) {
          await tx.technicianDocument.deleteMany({
            where: { id: { in: existingDocs.map((d) => d.id) } },
          });
        }

        if (profile.onboardingStatus === OnboardingStatus.DRAFT) {
          await tx.technicianProfile.updateMany({
            where: { id: profile.id, onboardingStatus: OnboardingStatus.DRAFT },
            data: { updatedAt: new Date() },
          });
        }

        return created;
      });
    } catch (err) {
      await this.storageProvider.delete(objectKey).catch(() => null);
      throw err;
    }

    await Promise.allSettled(
      oldObjectKeys
        .filter((k) => k !== objectKey)
        .map((k) => this.storageProvider.delete(k)),
    );

    try {
      await this.prisma.auditLog.create({
        data: {
          userId,
          userPhone: profile.user?.phone || null,
          action: 'TECHNICIAN_PASSBOOK_UPLOADED',
          resourceType: 'DOCUMENT',
          resourceId: newDoc.id,
          details: {
            technicianId: profile.id,
            mimeType: fileData.mimetype,
            fileSize: fileData.buffer.length,
            replacedCount: oldObjectKeys.length,
          },
          status: 'SUCCESS',
        },
      });
    } catch (auditErr: any) {
      this.logger.warn(`Audit log warning on passbook upload: ${auditErr?.message}`);
    }

    await this.invalidateBankAndProfileCaches(userId, profile.id, true);

    const signedUrl = await resolveStoredMediaUrl(this.storageProvider, objectKey, 7200);
    return {
      ...newDoc,
      url: signedUrl || null,
    };
  }

  async uploadDocument(
    userId: string,
    documentType: DocumentType,
    fileData: { buffer: Buffer; filename: string; mimetype: string },
  ) {
    // Bank passbook/cheque updates are always self-service (onboarding + profile edit).
    if (documentType === DocumentType.PASSBOOK) {
      return this.uploadPassbookDocument(userId, fileData);
    }

    const profile = await this.prisma.technicianProfile.findUnique({
      where: { userId },
    });
    if (!profile) throw new BadRequestException('Technician profile not found');

    // Document Re-upload Permission Guard:
    // Allow edits during onboarding (DRAFT, REJECTED, SUBMITTED, UNDER_REVIEW),
    // or after approval/suspension only when Admin enabled allowDocumentReupload.
    const canUpload =
      profile.onboardingStatus === OnboardingStatus.DRAFT ||
      profile.onboardingStatus === OnboardingStatus.REJECTED ||
      profile.onboardingStatus === OnboardingStatus.SUBMITTED ||
      profile.onboardingStatus === OnboardingStatus.UNDER_REVIEW ||
      profile.allowDocumentReupload === true;
    if (!canUpload) {
      throw new ForbiddenException(
        'Document re-upload is currently disabled by Admin. Please contact Mubryx support to request document re-upload permission.',
      );
    }

    if (!documentType)
      throw new BadRequestException('documentType is required');
    if (!fileData || !fileData.buffer)
      throw new BadRequestException('File payload is missing');

    const { mime: validatedMime, ext } = this.normalizeAndValidateUpload(fileData, true);
    const MAX_DOC_SIZE = 5 * 1024 * 1024; // 5MB
    if (fileData.buffer.length > MAX_DOC_SIZE) {
      throw new BadRequestException('Document file size exceeds the 5MB limit.');
    }

    const objectKey = `technicians/${profile.id}/documents/${documentType}_${Date.now()}_${crypto.randomUUID().slice(0, 6)}.${ext}`;

    await this.storageProvider.upload({
      key: objectKey,
      buffer: fileData.buffer,
      mimeType: validatedMime,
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

        const createdDoc = await tx.technicianDocument.create({
          data: {
            technicianId: profile.id,
            type: documentType,
            objectKey,
            mimeType: fileData.mimetype,
            fileSize: fileData.buffer.length,
            status: 'PENDING',
          },
        });

        if (profile.onboardingStatus === OnboardingStatus.DRAFT) {
          await tx.technicianProfile.updateMany({
            where: { id: profile.id, onboardingStatus: OnboardingStatus.DRAFT },
            data: { updatedAt: new Date() },
          });
        }

        return createdDoc;
      });
    } catch (err) {
      await this.storageProvider.delete(objectKey).catch(() => null);
      throw err;
    }

    if (oldObjectKey && oldObjectKey !== objectKey) {
      await this.storageProvider.delete(oldObjectKey).catch(() => null);
    }

    // Instantly invalidate caches so both admin & mobile dashboard see newly re-uploaded document
    await this.invalidateBankAndProfileCaches(userId, profile.id, true);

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
    // During onboarding / under-review (before approval), allow self-service updates.
    // Verified self-service profile photo updates use POST /technicians/profile/photo.
    if (!options?.allowSelfServiceUpdate) {
      const canUpload =
        profile.onboardingStatus === OnboardingStatus.DRAFT ||
        profile.onboardingStatus === OnboardingStatus.REJECTED ||
        profile.onboardingStatus === OnboardingStatus.SUBMITTED ||
        profile.onboardingStatus === OnboardingStatus.UNDER_REVIEW ||
        profile.allowDocumentReupload === true;
      if (!canUpload) {
        throw new ForbiddenException(
          'Document re-upload is currently disabled by Admin. Please contact Mubryx support to request document re-upload permission.',
        );
      }
    }

    if (!fileData || !fileData.buffer)
      throw new BadRequestException('File payload is missing');

    const { mime: validatedMime, ext } = this.normalizeAndValidateUpload(fileData, false);
    const MAX_PHOTO_SIZE = 3 * 1024 * 1024; // 3MB
    if (fileData.buffer.length > MAX_PHOTO_SIZE) {
      throw new BadRequestException('Profile photo size exceeds the 3MB limit.');
    }

    const objectKey = `technicians/${profile.id}/photo_${Date.now()}_${crypto.randomUUID().slice(0, 6)}.${ext}`;

    const uploadedRef = await this.storageProvider.upload({
      key: objectKey,
      buffer: fileData.buffer,
      mimeType: validatedMime,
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

    // Notify / discover open requests for newly added skills right away.
    // Online JOB_BASED engineers receive matching nearby retail requests too.
    if (addedCategories.length > 0 && updated.onboardingStatus === 'APPROVED') {
      if (updated.isOnline && updated.latitude && updated.longitude) {
        // Notify first so silent discovery rows cannot suppress fresh push/socket alerts.
        void this.notifyAddedTaskSkills(
          updated,
          addedCategories.map((c) => c.id),
        )
          .then(() => this.runBackgroundLeadDiscovery(updated, nextSkillIds))
          .catch((err) =>
            this.logger.warn(
              `Skill-update retail discovery failed for tech=${profile.id}: ${err?.message}`,
            ),
          );
      }
      if (updated.workforceMode === 'JOB_BASED') {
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

    const canEditExp =
      profile.onboardingStatus === OnboardingStatus.DRAFT ||
      profile.onboardingStatus === OnboardingStatus.REJECTED ||
      profile.onboardingStatus === OnboardingStatus.SUBMITTED ||
      profile.onboardingStatus === OnboardingStatus.UNDER_REVIEW ||
      profile.allowDocumentReupload === true;
    if (!canEditExp) {
      throw new ForbiddenException(
        'Experience details cannot be modified while your account is approved or suspended.',
      );
    }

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

      if (profile.onboardingStatus === OnboardingStatus.DRAFT) {
        await tx.technicianProfile.updateMany({
          where: { id: profile.id, onboardingStatus: OnboardingStatus.DRAFT },
          data: { updatedAt: new Date() },
        });
      }
    });

    await Promise.allSettled([
      this.redis.del(`technician:profile:${userId}`),
      this.redis.del(`technician:p0:${userId}`),
      this.redis.del(`cache:admin:technician:${profile.id}`),
      this.redis.delByPattern('cache:admin:technicians:*'),
    ]);

    return this.getProfile(userId);
  }

  async submitApplication(userId: string) {
    // Always read fresh from DB so cached profile never blocks or bypasses guards.
    const profile = await this.prisma.technicianProfile.findUnique({
      where: { userId },
      include: {
        documents: true,
        experiences: true,
        skills: true,
        bankDetails: true,
      },
    });
    if (!profile) throw new BadRequestException('Technician profile not found');

    if (
      profile.onboardingStatus === OnboardingStatus.SUBMITTED ||
      profile.onboardingStatus === OnboardingStatus.UNDER_REVIEW
    ) {
      return profile;
    }

    if (
      profile.onboardingStatus !== OnboardingStatus.DRAFT &&
      profile.onboardingStatus !== OnboardingStatus.REJECTED
    ) {
      throw new ConflictException(
        `Application cannot be submitted while status is ${profile.onboardingStatus}.`,
      );
    }

    if (!profile.fullName || !profile.dateOfBirth || !profile.currentCity) {
      throw new BadRequestException('Basic information is incomplete');
    }

    const docTypes = profile.documents.map((d: any) => d.type);
    if (!docTypes.includes('AADHAAR') || !docTypes.includes('PAN')) {
      throw new BadRequestException(
        'Mandatory documents (AADHAAR, PAN) are missing',
      );
    }

    const b = profile.bankDetails;
    if (
      !b ||
      !b.accountHolder?.trim() ||
      !b.bankName?.trim() ||
      !b.branchName?.trim() ||
      !b.accountNumber?.trim() ||
      b.accountNumber === 'REDACTED' ||
      !b.ifsc?.trim()
    ) {
      throw new BadRequestException(
        'Complete bank details (account holder, bank name, branch, account number, IFSC) are required',
      );
    }

    if (!docTypes.includes('PASSBOOK')) {
      throw new BadRequestException(
        'Bank passbook or cancelled cheque photo is required',
      );
    }

    if (!profile.profilePhoto) {
      throw new BadRequestException('Profile photo is missing');
    }

    if (!profile.skills || profile.skills.length === 0) {
      throw new BadRequestException('At least one skill must be selected');
    }

    // Conditional transition prevents overwriting a concurrent admin APPROVED decision.
    const transition = await this.prisma.technicianProfile.updateMany({
      where: {
        userId,
        onboardingStatus: {
          in: [OnboardingStatus.DRAFT, OnboardingStatus.REJECTED],
        },
      },
      data: {
        onboardingStatus: OnboardingStatus.SUBMITTED,
        submittedAt: new Date(),
        allowDocumentReupload: false,
        reuploadRequestedAt: null,
        reuploadReason: null,
      },
    });

    if (transition.count === 0) {
      const fresh = await this.prisma.technicianProfile.findUnique({
        where: { userId },
        include: {
          documents: true,
          experiences: true,
          skills: true,
          bankDetails: true,
        },
      });
      if (
        fresh &&
        (fresh.onboardingStatus === OnboardingStatus.SUBMITTED ||
          fresh.onboardingStatus === OnboardingStatus.UNDER_REVIEW)
      ) {
        return fresh;
      }
      throw new ConflictException(
        `Application cannot be submitted while status is ${fresh?.onboardingStatus || 'CHANGED'}.`,
      );
    }

    const updated = await this.prisma.technicianProfile.findUnique({
      where: { userId },
      include: {
        documents: true,
        experiences: true,
        skills: true,
        bankDetails: true,
      },
    });

    await Promise.allSettled([
      this.redis.del(`technician:profile:${userId}`),
      this.redis.del(`technician:p0:${userId}`),
      this.redis.del(`tech:profile:${userId}`),
      this.redis.del(`cache:admin:technician:${profile.id}`),
      this.redis.delByPattern('cache:admin:technicians:*'),
      this.redis.delByPattern('cache:admin:documents:*'),
      this.redis.del('cache:admin:dashboard:operations-overview'),
      this.redis.del('cache:admin:dashboard:stats'),
    ]);

    return updated;
  }

  async updateStatus(userId: string, isOnline: boolean) {
    const profile = await this.prisma.technicianProfile.findUnique({
      where: { userId },
      select: {
        id: true,
        latitude: true,
        longitude: true,
        workforceMode: true,
        onboardingStatus: true,
      },
    });
    if (!profile) throw new BadRequestException('Technician profile not found');

    // Enforce selfie check-in + 9:00 AM–8:00 PM IST shift window + approved leave
    // guard for JOB_BASED technicians going online.
    if (isOnline && profile.workforceMode === 'JOB_BASED') {
      if (profile.onboardingStatus !== OnboardingStatus.APPROVED) {
        throw new ForbiddenException(
          'Your technician account must be approved before going online.',
        );
      }
      const now = new Date();
      const istNow = new Date(now.getTime() + 330 * 60_000);
      const totalMin = istNow.getUTCHours() * 60 + istNow.getUTCMinutes();
      if (totalMin < 9 * 60) {
        throw new BadRequestException(
          'Check-in opens at 9:00 AM IST. You can come online starting at 9:00 AM.',
        );
      }
      if (totalMin >= 20 * 60) {
        throw new BadRequestException(
          'Your shift ended at 8:00 PM IST. Check-in opens again tomorrow at 9:00 AM IST.',
        );
      }

      const todayIst = new Date(
        Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate()),
      );
      const todayAttendance = await this.prisma.technicianAttendance.findUnique({
        where: {
          technicianId_attendanceDate: {
            technicianId: profile.id,
            attendanceDate: todayIst,
          },
        },
        select: { status: true, checkInPhotoKey: true },
      });

      if (todayAttendance?.status === 'ON_LEAVE') {
        throw new ConflictException(
          'You are on approved leave today. Contact Admin if you need to resume duty.',
        );
      }

      if (!todayAttendance?.checkInPhotoKey) {
        throw new ConflictException({
          code: 'CHECKIN_PHOTO_REQUIRED',
          errorCode: 'CHECKIN_PHOTO_REQUIRED',
          message:
            'Please take your live selfie wearing the Mubryx T-shirt to check in and go online.',
        });
      }
    }

    // Enforce shift lock: once a JOB_BASED engineer checks in / is online,
    // they cannot manually switch offline until shift end at 8:00 PM IST.
    // (TASK_BASED technicians can go offline anytime; 8 PM cron & leave approval
    // update Prisma directly so they are unaffected.)
    if (!isOnline && profile.workforceMode === 'JOB_BASED') {
      const now = new Date();
      const istNow = new Date(now.getTime() + 330 * 60_000);
      const totalMin = istNow.getUTCHours() * 60 + istNow.getUTCMinutes();
      if (totalMin >= 9 * 60 && totalMin < 20 * 60) {
        const todayIst = new Date(
          Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate()),
        );
        const todayAttendance = await this.prisma.technicianAttendance.findUnique({
          where: {
            technicianId_attendanceDate: {
              technicianId: profile.id,
              attendanceDate: todayIst,
            },
          },
          select: { status: true },
        });
        if (todayAttendance?.status !== 'ON_LEAVE') {
          throw new ForbiddenException(
            'Job-based engineers cannot go offline during shift hours. You will automatically go offline at 8:00 PM IST.',
          );
        }
      }
    }

    // Do NOT overwrite lastLocationUpdatedAt without receiving new GPS coordinates;
    // otherwise stale coordinates from a previous city appear freshly verified.
    const updated = await this.prisma.technicianProfile.update({
      where: { userId },
      data: { isOnline },
      include: { skills: true },
    });
    this.redis.del(`technician:profile:${userId}`).catch(() => {});
    this.redis.del(`technician:p0:${userId}`).catch(() => {});
    this.redis.del(`tech:profile:${userId}`).catch(() => {});
    void bumpNearbyVersion(this.redis, updated.id);

    // If technician just went online and has fresh coordinates, discover pending open bookings within 25km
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
    meta?: {
      accuracy?: number;
      heading?: number;
      speed?: number;
      timestamp?: number | string;
    },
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

    // Reject extremely coarse cell-tower fixes (> 5 km accuracy) so bad pings
    // cannot falsely place a technician inside another city's 25 km radius.
    if (
      typeof meta?.accuracy === 'number' &&
      Number.isFinite(meta.accuracy) &&
      meta.accuracy > 5000
    ) {
      this.logger.warn(
        `[updateLocation] Ignored coarse GPS fix (accuracy=${Math.round(meta.accuracy)}m) for user=${userId}`,
      );
      return { skipped: true, reason: 'LOW_ACCURACY' };
    }

    const profile = await this.prisma.technicianProfile.findUnique({
      where: { userId },
      select: {
        id: true,
        latitude: true,
        longitude: true,
        lastLocationUpdatedAt: true,
        isOnline: true,
        onboardingStatus: true,
        workforceMode: true,
        skills: { select: { id: true } },
      },
    });
    if (!profile) throw new BadRequestException('Technician profile not found');

    const nowMs = Date.now();
    let fixTime = new Date(nowMs);
    if (meta?.timestamp !== undefined && meta?.timestamp !== null) {
      const parsed =
        typeof meta.timestamp === 'number'
          ? new Date(meta.timestamp)
          : new Date(String(meta.timestamp));
      if (Number.isFinite(parsed.getTime())) {
        // Clamp future-skewed device clocks to server `now`, and ignore stale
        // out-of-order background pings captured before the currently saved fix.
        fixTime = parsed.getTime() > nowMs ? new Date(nowMs) : parsed;
        if (
          profile.lastLocationUpdatedAt &&
          fixTime.getTime() < new Date(profile.lastLocationUpdatedAt).getTime() - 5000
        ) {
          this.logger.debug(
            `[updateLocation] Ignored out-of-order stale fix for user=${userId}`,
          );
          return { skipped: true, reason: 'STALE_FIX' };
        }
      }
    }

    const movedKm =
      typeof profile.latitude === 'number' &&
      typeof profile.longitude === 'number' &&
      Number.isFinite(profile.latitude) &&
      Number.isFinite(profile.longitude) &&
      !(profile.latitude === 0 && profile.longitude === 0)
        ? calculateHaversineDistanceKm(
            profile.latitude,
            profile.longitude,
            latitude,
            longitude,
          )
        : Number.POSITIVE_INFINITY;

    const dataToUpdate: any = {
      latitude,
      longitude,
      lastLocationUpdatedAt: fixTime,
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
        `cache:admin:technician:${profile.id}`,
      )
      .catch(() => undefined);

    if (movedKm >= 0.1) {
      void bumpNearbyVersion(this.redis, profile.id);
      if (
        updated.isOnline &&
        updated.onboardingStatus === OnboardingStatus.APPROVED &&
        profile.skills?.length > 0
      ) {
        this.runBackgroundLeadDiscovery(
          updated,
          profile.skills.map((s) => s.id),
        ).catch((err) =>
          this.logger.warn(
            `[updateLocation] Background lead discovery failed for tech=${profile.id}: ${err?.message}`,
          ),
        );
      }
    }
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
        lastLocationUpdatedAt: true,
        isOnline: true,
        onboardingStatus: true,
        currentCity: true,
        currentState: true,
        workforceMode: true,
        user: { select: { isActive: true } },
        skills: { select: { id: true } },
      },
    });
    if (!profile) throw new BadRequestException('Technician profile not found');
    if (profile.onboardingStatus !== OnboardingStatus.APPROVED || !profile.user?.isActive) {
      return { data: [], items: [], nextCursor: null, hasMore: false };
    }
    // Online JOB_BASED technicians can see nearby retail task-based leads too;
    // offline JOB_BASED technicians must go online via check-in first (never auto-online!).
    if (profile.workforceMode === 'JOB_BASED' && !profile.isOnline) {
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
        const fixAt = new Date();
        await this.prisma.technicianProfile.update({
          where: { id: profile.id },
          data: {
            latitude: options.latitude,
            longitude: options.longitude,
            lastLocationUpdatedAt: fixAt,
          },
        }).catch(() => {});
        profile.lastLocationUpdatedAt = fixAt;
      }
      profile.latitude = options.latitude;
      profile.longitude = options.longitude;
    }

    // Auto-online ONLY for TASK_BASED technicians (never bypass JOB_BASED selfie
    // check-in, 9 AM–8 PM shift window, or approved leave guards), and NEVER
    // overwrite lastLocationUpdatedAt without receiving new GPS coordinates.
    if (!profile.isOnline && profile.workforceMode === 'TASK_BASED') {
      profile.isOnline = true;
      this.prisma.technicianProfile
        .update({
          where: { id: profile.id },
          data: { isOnline: true },
        })
        .catch(() => {});
      this.redis.del(`technician:profile:${userId}`).catch(() => {});
      this.redis.del(`technician:p0:${userId}`).catch(() => {});
      this.redis.del(`tech:profile:${userId}`).catch(() => {});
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
      // Strict live proximity: never fall back to stale offer-time distance when
      // current GPS coordinates are missing/invalid.
      return km !== null && km <= TECHNICIAN_DISPATCH_RADIUS_KM;
    });

    let hasMore = false;
    let nextCursor: string | null = null;

    let rawItems = inRange;
    if (inRange.length > limit) {
      hasMore = true;
      rawItems = inRange.slice(0, limit);
      nextCursor = rawItems[rawItems.length - 1]?.id ?? null;
    } else if (dispatches.length === (limit + 1) * 3) {
      hasMore = true;
      nextCursor = dispatches[dispatches.length - 1]?.id ?? null;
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
      // Strictly never discover retail leads for a technician with no skills,
      // offline JOB_BASED mode, unapproved status, or stale/missing GPS.
      if (!Array.isArray(skillCategoryIds) || skillCategoryIds.length === 0) {
        return;
      }
      if (profile.workforceMode === 'JOB_BASED' && !profile.isOnline) {
        return;
      }
      if (profile.isOnline === false) {
        return;
      }
      if (
        profile.onboardingStatus &&
        profile.onboardingStatus !== OnboardingStatus.APPROVED
      ) {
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
      if (profile.lastLocationUpdatedAt) {
        const ageMs = Date.now() - new Date(profile.lastLocationUpdatedAt).getTime();
        if (ageMs > 2 * 60 * 60 * 1000) {
          return;
        }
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
      if (upsertPromises.length > 0) {
        void bumpNearbyVersion(this.redis, profile.id);
      }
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

      // Identify stale or skill-mismatched incoming booking notifications.
      // (Online JOB_BASED engineers can receive retail requests too, so do NOT
      // purge valid open retail notifications solely because workforceMode === 'JOB_BASED'.)
      const staleNotifIds = incomingBookingNotifs
        .filter((n) => {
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
        bank:
          profile.bankDetails &&
          profile.bankDetails.accountNumber &&
          profile.bankDetails.accountNumber !== 'REDACTED'
            ? {
                bankName: profile.bankDetails.bankName,
                branchName: profile.bankDetails.branchName || null,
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
