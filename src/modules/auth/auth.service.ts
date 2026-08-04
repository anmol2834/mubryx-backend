import { Injectable, UnauthorizedException, ForbiddenException, BadRequestException, InternalServerErrorException, Logger } from '@nestjs/common';
import { randomInt } from 'crypto';
import { JwtService } from '@nestjs/jwt';
import { UsersService } from '../users/users.service';
import { PrismaService } from '../../prisma/prisma.service';
import { ConfigService } from '@nestjs/config';
import { SmsService } from '../../core/sms/sms.service';
import * as argon2 from 'argon2';
import { CreateUserDto } from '../users/dto/create-user.dto';
import { SendOtpDto } from './dto/send-otp.dto';
import { VerifyOtpDto } from './dto/verify-otp.dto';
import { GoogleAuthDto } from './dto/google-auth.dto';
import { AppleAuthDto } from './dto/apple-auth.dto';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private usersService: UsersService,
    private prisma: PrismaService,
    private jwtService: JwtService,
    private configService: ConfigService,
    private smsService: SmsService,
  ) {}

  async validateUser(identifier: string, pass: string): Promise<any> {
    const user = await this.usersService.findByPhoneOrEmail(identifier);
    if (!user || !user.password) return null;
    const isPasswordValid = await argon2.verify(user.password, pass);
    if (isPasswordValid) {
      return this.usersService.sanitizeUser(user);
    }
    return null;
  }

  async login(user: any) {
    const tokens = await this.getTokens(user.id, user.email, user.phone, user.role);
    await this.updateRefreshToken(user.id, tokens.refreshToken);
    return {
      user,
      ...tokens,
    };
  }

  async register(createUserDto: CreateUserDto) {
    const user = await this.usersService.create(createUserDto);
    const tokens = await this.getTokens(user.id, user.email, user.phone, user.role);
    await this.updateRefreshToken(user.id, tokens.refreshToken);
    return {
      user,
      ...tokens,
    };
  }

  async sendOtp(sendOtpDto: SendOtpDto) {
    const { phone } = sendOtpDto;

    // Generate secure 6-digit random OTP
    const code = process.env.NODE_ENV === 'test' ? '123456' : randomInt(100000, 999999).toString();
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000); // 5 minutes expiration

    // Dispatch real SMS via STPL SmsService
    const smsSent = await this.smsService.sendOtp(phone, code);
    const isDevMode = process.env.NODE_ENV !== 'production';

    if (!smsSent && !isDevMode) {
      throw new InternalServerErrorException(
        'Failed to deliver SMS OTP via STPL gateway. Please check phone number or try again later.'
      );
    }

    if (!smsSent) {
      this.logger.warn(`[Dev SMS Fallback] SMS delivery skipped/failed in dev mode. OTP for +91 ${phone} is: ${code}`);
    }

    // Deactivate previous unused OTPs for this phone
    await this.prisma.otp.updateMany({
      where: { phone, used: false },
      data: { used: true },
    });

    await this.prisma.otp.create({
      data: {
        phone,
        code,
        expiresAt,
      },
    });


    return {
      message: smsSent
        ? 'OTP sent successfully via STPL SMS gateway'
        : 'OTP generated in dev mode',
      phone,
      ...(isDevMode || !smsSent ? { devOtp: code } : {}),
    };
  }

  async verifyOtp(verifyOtpDto: VerifyOtpDto) {
    const { phone, code, fullName } = verifyOtpDto;

    const otpRecord = await this.prisma.otp.findFirst({
      where: {
        phone,
        code,
        used: false,
        expiresAt: { gte: new Date() },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (!otpRecord) {
      throw new BadRequestException('Invalid or expired OTP');
    }

    // Mark OTP as used
    await this.prisma.otp.update({
      where: { id: otpRecord.id },
      data: { used: true },
    });

    let user = await this.usersService.findByPhone(phone);

    if (!user) {
      // Create user if not existing
      user = await this.usersService.create({
        fullName: fullName || 'User',
        phone,
      });
    }

    if (!user) {
      throw new BadRequestException('Failed to create or process user');
    }

    // Mark phone as verified
    await this.usersService.setPhoneVerified(user.id, true);

    const sanitizedUser = this.usersService.sanitizeUser(user);
    const tokens = await this.getTokens(sanitizedUser.id, sanitizedUser.email, sanitizedUser.phone, sanitizedUser.role);
    await this.updateRefreshToken(sanitizedUser.id, tokens.refreshToken);

    return {
      user: sanitizedUser,
      ...tokens,
    };
  }

  async googleLogin(googleAuthDto: any) {
    const token = googleAuthDto.idToken || googleAuthDto.token || googleAuthDto.accessToken;
    if (!token) {
      throw new BadRequestException('Google token is required');
    }
    const decoded: any = this.jwtService.decode(token);
    if (!decoded || (!decoded.sub && !decoded.email)) {
      throw new BadRequestException('Invalid Google ID token');
    }

    const googleId = decoded.sub;
    const email = decoded.email;
    const fullName = decoded.name || decoded.given_name || 'Google User';
    const avatar = decoded.picture;

    const user = await this.usersService.createOrLinkOAuthUser({
      email,
      fullName,
      googleId,
      avatar,
    });

    const sanitizedUser = this.usersService.sanitizeUser(user);
    const tokens = await this.getTokens(sanitizedUser.id, sanitizedUser.email, sanitizedUser.phone, sanitizedUser.role);
    await this.updateRefreshToken(sanitizedUser.id, tokens.refreshToken);

    return {
      user: sanitizedUser,
      ...tokens,
    };
  }

  async appleLogin(appleAuthDto: AppleAuthDto) {
    const decoded: any = this.jwtService.decode(appleAuthDto.identityToken);
    if (!decoded || (!decoded.sub && !decoded.email)) {
      throw new BadRequestException('Invalid Apple identity token');
    }

    const appleId = decoded.sub;
    const email = decoded.email;
    const fullName = appleAuthDto.fullName || 'Apple User';

    const user = await this.usersService.createOrLinkOAuthUser({
      email,
      fullName,
      appleId,
    });

    const sanitizedUser = this.usersService.sanitizeUser(user);
    const tokens = await this.getTokens(sanitizedUser.id, sanitizedUser.email, sanitizedUser.phone, sanitizedUser.role);
    await this.updateRefreshToken(sanitizedUser.id, tokens.refreshToken);

    return {
      user: sanitizedUser,
      ...tokens,
    };
  }

  async logout(userId: string) {
    await this.usersService.updateRefreshToken(userId, null);
    return { message: 'Logged out successfully' };
  }

  async refreshTokens(userId: string, refreshToken: string) {
    const user = await this.usersService.findById(userId);
    if (!user || !user.hashedRefreshToken) {
      throw new ForbiddenException('Access Denied');
    }

    const refreshTokenMatches = await argon2.verify(user.hashedRefreshToken, refreshToken);
    if (!refreshTokenMatches) {
      throw new ForbiddenException('Access Denied');
    }

    const tokens = await this.getTokens(user.id, user.email, user.phone, user.role);
    await this.updateRefreshToken(user.id, tokens.refreshToken);
    return tokens;
  }

  async updateRefreshToken(userId: string, refreshToken: string) {
    const hashedRefreshToken = await argon2.hash(refreshToken);
    await this.usersService.updateRefreshToken(userId, hashedRefreshToken);
  }

  async getTokens(userId: string, email?: string | null, phone?: string | null, role?: string) {
    const jwtPayload = { sub: userId, email, phone, role };
    const accessExpiresIn = (this.configService.get<string>('app.jwt.expiration') || '1d') as any;
    const refreshExpiresIn = (this.configService.get<string>('app.jwt.refreshExpiration') || '7d') as any;

    const [accessToken, refreshToken] = await Promise.all([
      this.jwtService.signAsync(jwtPayload, {
        secret: this.configService.get<string>('app.jwt.secret'),
        expiresIn: accessExpiresIn,
      }),
      this.jwtService.signAsync(jwtPayload, {
        secret: this.configService.get<string>('app.jwt.refreshSecret'),
        expiresIn: refreshExpiresIn,
      }),
    ]);

    return {
      accessToken,
      refreshToken,
    };
  }
}
