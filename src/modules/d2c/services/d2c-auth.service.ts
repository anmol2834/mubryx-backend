import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { OtpService } from '../../auth/services/otp.service';
import { TokenService } from '../../auth/services/token.service';
import {
  STORAGE_PROVIDER,
  StorageProvider,
} from '../../../infrastructure/storage/storage.provider';
import { resolveStoredMediaUrl } from '../../../infrastructure/storage/media-key.util';
import { normalizeIndianPhoneNumber } from '../../../common/utils/phone.util';
import {
  D2cCity,
  D2cOnboardingStatus,
} from '../../../generated/prisma/client';
import {
  D2cRequestOtpDto,
  D2cVerifyOtpDto,
} from '../dto/d2c-auth.dto';

@Injectable()
export class D2cAuthService {
  private readonly logger = new Logger(D2cAuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly otpService: OtpService,
    private readonly tokenService: TokenService,
    @Optional()
    @Inject(STORAGE_PROVIDER)
    private readonly storageProvider?: StorageProvider,
  ) {}

  /**
   * Request 6-digit OTP for D2C field technician phone.
   * Real dispatch via configured SMS provider (2Factor/Msg91/ShreeSMS) or Redis in development.
   */
  async requestOtp(dto: D2cRequestOtpDto) {
    const normalizedPhone = normalizeIndianPhoneNumber(dto.phone);
    if (!normalizedPhone) {
      throw new BadRequestException(
        'Invalid Indian mobile number. Please provide a valid 10-digit number.',
      );
    }

    const result = await this.otpService.requestOtp(
      normalizedPhone,
      'D2C',
      'LOGIN',
    );

    return {
      success: true,
      message: 'OTP sent successfully to your mobile number.',
      phone: normalizedPhone,
      expiresIn: result.expiresIn,
      resendAvailableIn: result.resendAvailableIn,
    };
  }

  /**
   * Verify OTP and authenticate D2C field technician.
   * Ensures User entity has role TECHNICIAN and provisions isolated D2cTechnicianProfile in DRAFT status.
   */
  async verifyOtp(dto: D2cVerifyOtpDto, userAgent?: string) {
    const normalizedPhone = normalizeIndianPhoneNumber(dto.phone);
    if (!normalizedPhone) {
      throw new BadRequestException('Invalid Indian mobile number.');
    }

    const code = dto.code || dto.otp;
    if (!code) {
      throw new BadRequestException('OTP code is required.');
    }

    // Verify OTP securely against Redis hash
    await this.otpService.verifyOtp(
      normalizedPhone,
      code,
      'D2C',
      'LOGIN',
    );

    // 1. Find or create base User with multi-role support
    let user = await this.prisma.user.findUnique({
      where: { phone: normalizedPhone },
    });

    if (!user) {
      user = await this.prisma.user.create({
        data: {
          phone: normalizedPhone,
          name: dto.fullName || null,
          role: 'TECHNICIAN',
          roles: ['D2C_TECHNICIAN', 'TECHNICIAN'],
        },
      });
    } else {
      // Retain existing roles (such as SUPER_ADMIN, ADMIN, CUSTOMER) and append D2C_TECHNICIAN & TECHNICIAN
      const existingRoles: any[] =
        Array.isArray((user as any).roles) && (user as any).roles.length > 0
          ? (user as any).roles
          : [user.role];

      const mergedRoles = Array.from(
        new Set([...existingRoles, 'D2C_TECHNICIAN', 'TECHNICIAN']),
      );

      // Keep highest primary role for backwards compatibility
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

    // 2. Provision or retrieve isolated D2cTechnicianProfile
    let d2cProfile = await this.prisma.d2cTechnicianProfile.findUnique({
      where: { userId: user.id },
    });

    let isNewTechnician = false;

    if (!d2cProfile) {
      isNewTechnician = true;
      d2cProfile = await this.prisma.d2cTechnicianProfile.create({
        data: {
          userId: user.id,
          fullName: dto.fullName || user.name || null,
          operatingCity: D2cCity.AHMEDABAD,
          servicePincode: '380001',
          onboardingStatus: D2cOnboardingStatus.DRAFT,
          selectedSkills: [],
          experienceYears: '3-5 Years',
          hasOwnVehicle: true,
          hasOwnToolkit: true,
        },
      });
    }

    // Determine if technician is already registered (onboarding submitted or approved)
    // Strictly requires onboardingStatus to NOT be DRAFT. If in DRAFT, technician must complete onboarding.
    const isRegistered =
      !isNewTechnician &&
      d2cProfile.onboardingStatus !== D2cOnboardingStatus.DRAFT;

    // 3. Issue authoritative JWT session tokens (365d for field technicians)
    const tokens = await this.tokenService.generateTokens(user, userAgent, 365);

    this.logger.log(
      `D2C Field Engineer authenticated: userId=${user.id}, d2cProfileId=${d2cProfile.id}, isRegistered=${isRegistered}, status=${d2cProfile.onboardingStatus}`,
    );

    // Ensure user.name is synchronized with technician's registered fullName
    const effectiveName = d2cProfile.fullName?.trim() || user.name?.trim() || null;
    if (d2cProfile.fullName && user.name !== d2cProfile.fullName) {
      await this.prisma.user.update({
        where: { id: user.id },
        data: { name: d2cProfile.fullName },
      });
      user.name = d2cProfile.fullName;
    }

    const [profilePhotoUrl, aadhaarPhotoUrl, drivingLicenseUrl] = await Promise.all([
      resolveStoredMediaUrl(this.storageProvider, d2cProfile.profilePhotoUrl, 7200),
      resolveStoredMediaUrl(this.storageProvider, d2cProfile.aadhaarPhotoUrl, 7200),
      resolveStoredMediaUrl(this.storageProvider, d2cProfile.drivingLicenseUrl, 7200),
    ]);

    return {
      success: true,
      user: {
        id: user.id,
        phone: user.phone,
        name: effectiveName,
        role: user.role,
        isPhoneVerified: true,
      },
      profile: {
        id: d2cProfile.id,
        fullName: effectiveName,
        alternatePhone: d2cProfile.alternatePhone,
        operatingCity: d2cProfile.operatingCity,
        servicePincode: d2cProfile.servicePincode,
        selectedSkills: d2cProfile.selectedSkills,
        experienceYears: d2cProfile.experienceYears,
        onboardingStatus: d2cProfile.onboardingStatus,
        profilePhotoUrl,
        aadhaarPhotoUrl,
        drivingLicenseUrl,
        isOnline: d2cProfile.isOnline,
      },
      technician: {
        id: d2cProfile.id,
        userId: user.id,
        phone: user.phone,
        fullName: effectiveName,
        onboardingStatus: d2cProfile.onboardingStatus,
      },
      d2cProfileId: d2cProfile.id,
      isRegistered,
      isNewTechnician: !isRegistered,
      onboardingStatus: d2cProfile.onboardingStatus,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
    };
  }

  /**
   * Rotate and refresh access token.
   */
  async refreshTokens(refreshToken: string, userAgent?: string) {
    if (!refreshToken) {
      throw new UnauthorizedException('Refresh token is required');
    }
    return this.tokenService.rotateTokens(refreshToken, userAgent);
  }
}
