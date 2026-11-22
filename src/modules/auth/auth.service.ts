import {
  Injectable,
  BadRequestException,
  UnauthorizedException,
} from '@nestjs/common';
import { OtpService } from './services/otp.service';
import { TokenService } from './services/token.service';
import { ReviewAccountService } from './services/review-account.service';
import { PrismaService } from '../../prisma/prisma.service';
import { normalizeIndianPhoneNumber } from '../../common/utils/phone.util';

@Injectable()
export class AuthService {
  constructor(
    private readonly otpService: OtpService,
    private readonly tokenService: TokenService,
    private readonly prisma: PrismaService,
    private readonly reviewAccountService: ReviewAccountService,
  ) {}

  async sendOtp(phone: string) {
    const normalizedPhone = normalizeIndianPhoneNumber(phone);
    if (!normalizedPhone) {
      throw new BadRequestException('Invalid Indian mobile number');
    }

    // Dedicated review account: seed static OTP hash instead of sending real SMS
    if (this.reviewAccountService.isReviewPhone(normalizedPhone)) {
      await this.reviewAccountService.seedReviewOtp(normalizedPhone, 'customer');
      return {
        message: 'OTP sent successfully',
        phone: normalizedPhone,
        expiresIn: 300,
        resendAvailableIn: 30,
      };
    }

    const result = await this.otpService.requestOtp(normalizedPhone);
    return {
      message: 'OTP sent successfully',
      phone: normalizedPhone,
      expiresIn: result.expiresIn,
      resendAvailableIn: result.resendAvailableIn,
    };
  }

  async verifyOtp(
    phone: string,
    code: string,
    fullName?: string,
    deviceInfo?: string,
  ) {
    const normalizedPhone = normalizeIndianPhoneNumber(phone);
    if (!normalizedPhone) {
      throw new BadRequestException('Invalid Indian mobile number');
    }

    // Review account validation
    if (this.reviewAccountService.isReviewPhone(normalizedPhone)) {
      if (!this.reviewAccountService.validateReviewOtp(normalizedPhone, code)) {
        throw new BadRequestException('Invalid OTP. Please check the code and try again.');
      }
      // Re-seed so repeated review logins work across multiple test passes
      await this.reviewAccountService.reseedAfterVerify(normalizedPhone, 'customer');
    } else {
      // Normal user: standard OTP verification with Redis and attempt tracking
      await this.otpService.verifyOtp(normalizedPhone, code);
    }

    // 1. Upsert User
    let isNewUser = false;
    let user = await this.prisma.user.findUnique({
      where: { phone: normalizedPhone },
    });

    if (!user) {
      isNewUser = true;
      user = await this.prisma.user.create({
        data: {
          phone: normalizedPhone,
          name: fullName?.trim() || null,
          role: 'CUSTOMER',
          roles: ['CUSTOMER'],
        },
      });
      await this.prisma.customerProfile.create({
        data: { userId: user.id },
      });
    } else {
      const existingRoles: any[] =
        Array.isArray((user as any).roles) && (user as any).roles.length > 0
          ? (user as any).roles
          : [user.role];

      const mergedRoles = Array.from(new Set([...existingRoles, 'CUSTOMER']));

      const shouldUpdateName =
        fullName &&
        fullName.trim().length > 0 &&
        (!user.name || user.name.trim() === '' || user.name === 'User');

      user = await this.prisma.user.update({
        where: { id: user.id },
        data: {
          ...(shouldUpdateName ? { name: fullName!.trim() } : {}),
          roles: { set: mergedRoles as any },
        },
      });

      // Ensure customer profile exists for existing users transitioning or logging into customer app
      const existingProfile = await this.prisma.customerProfile.findUnique({
        where: { userId: user.id },
      });
      if (!existingProfile) {
        await this.prisma.customerProfile.create({
          data: { userId: user.id },
        });
      }
    }

    // If user's name is missing, empty, or placeholder 'User', they are considered "new" for profile completion purposes
    const needsProfileCompletion =
      !user.name || user.name.trim() === '' || user.name === 'User';

    // 2. Generate Tokens
    const tokens = await this.tokenService.generateTokens(user, deviceInfo);

    const userRoles =
      Array.isArray((user as any).roles) && (user as any).roles.length > 0
        ? (user as any).roles
        : [user.role];

    return {
      user: {
        id: user.id,
        fullName: user.name,
        phone: user.phone,
        role: user.role,
        roles: userRoles,
        isPhoneVerified: true,
      },
      ...tokens,
      isNewUser: needsProfileCompletion,
    };
  }

  async refreshTokens(refreshToken: string, deviceInfo?: string) {
    if (!refreshToken)
      throw new UnauthorizedException('Refresh token is required');
    return this.tokenService.rotateTokens(refreshToken, deviceInfo);
  }

  async logout(refreshToken?: string, accessToken?: string) {
    if (refreshToken) {
      await this.tokenService.revokeToken(refreshToken).catch(() => undefined);
    }
    if (accessToken) {
      await this.tokenService.revokeByAccessToken(accessToken).catch(() => false);
    }
    return { message: 'Logged out successfully' };
  }
}
