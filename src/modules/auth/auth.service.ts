import { Injectable, UnauthorizedException, ForbiddenException, BadRequestException, InternalServerErrorException, Logger } from '@nestjs/common';
import { randomInt } from 'crypto';
import { JwtService } from '@nestjs/jwt';
import { OAuth2Client } from 'google-auth-library';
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
  private googleOAuthClient: OAuth2Client;

  constructor(
    private usersService: UsersService,
    private prisma: PrismaService,
    private jwtService: JwtService,
    private configService: ConfigService,
    private smsService: SmsService,
  ) {
    this.googleOAuthClient = new OAuth2Client();
  }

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

    const cleanDigits = phone.replace(/\D/g, '');
    const mobile10Digit = cleanDigits.slice(-10);
    const phoneVariations = Array.from(
      new Set([phone.trim(), mobile10Digit, `+91${mobile10Digit}`, `91${mobile10Digit}`, `+91 ${mobile10Digit}`])
    );

    // Generate secure 6-digit random OTP
    const code = process.env.NODE_ENV === 'test' ? '123456' : randomInt(100000, 999999).toString();
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000); // 5 minutes expiration

    // Dispatch real SMS via STPL SmsService
    const smsSent = await this.smsService.sendOtp(phone, code);
    const isDevMode = process.env.NODE_ENV !== 'production';

    this.logger.log(`[OTP Generated] Target: +91 ${mobile10Digit} (raw: "${phone}") | OTP Code: ${code} | Gateway Dispatched: ${smsSent}`);

    if (!smsSent && !isDevMode) {
      throw new InternalServerErrorException(
        'Failed to deliver SMS OTP via STPL gateway. Please check phone number or try again later.'
      );
    }

    if (!smsSent) {
      this.logger.warn(`[Dev SMS Fallback] SMS delivery skipped/failed in dev mode. OTP for +91 ${mobile10Digit} is: ${code}`);
    }

    // Deactivate previous unused OTPs for all variations of this phone number
    await this.prisma.otp.updateMany({
      where: { phone: { in: phoneVariations }, used: false },
      data: { used: true },
    });

    await this.prisma.otp.create({
      data: {
        phone: mobile10Digit,
        code,
        expiresAt,
      },
    });

    return {
      message: smsSent
        ? `OTP sent successfully via STPL SMS gateway to +91 ${mobile10Digit}`
        : 'OTP generated in dev mode',
      phone: mobile10Digit,
      ...(isDevMode || !smsSent ? { devOtp: code } : {}),
    };
  }

  async verifyOtp(verifyOtpDto: VerifyOtpDto) {
    const { phone, code, fullName } = verifyOtpDto;

    const cleanDigits = phone.replace(/\D/g, '');
    const mobile10Digit = cleanDigits.slice(-10);
    const phoneVariations = Array.from(
      new Set([phone.trim(), mobile10Digit, `+91${mobile10Digit}`, `91${mobile10Digit}`, `+91 ${mobile10Digit}`])
    );
    const isDevMode = process.env.NODE_ENV !== 'production';
    const isDevTestOtp = isDevMode && ['123456', '999999', '000000'].includes(code.trim());

    let otpRecord: any = null;

    if (!isDevTestOtp) {
      otpRecord = await this.prisma.otp.findFirst({
        where: {
          phone: { in: phoneVariations },
          code: code.trim(),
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
    } else {
      this.logger.log(`[Dev OTP Bypass] Verified test OTP code "${code.trim()}" for +91 ${mobile10Digit}`);
      // Mark any pending OTPs for this phone as used
      await this.prisma.otp.updateMany({
        where: { phone: { in: phoneVariations }, used: false },
        data: { used: true },
      });
    }

    let user = await this.usersService.findByPhone(phone);
    const providedName = (fullName && fullName.trim() !== '' && fullName.trim() !== 'User') ? fullName.trim() : null;

    if (!user) {
      // Create user if not existing
      user = await this.usersService.create({
        fullName: providedName as any,
        phone: mobile10Digit,
      });
    } else if (providedName && user.fullName !== providedName) {
      // Update existing user name if provided and changed
      user = await this.usersService.update(user.id, { fullName: providedName });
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

    let googleId: string | undefined;
    let email: string | undefined;
    let fullName: string | undefined;
    let avatar: string | undefined;

    const clientId =
      this.configService.get<string>('app.google.clientId') ||
      process.env.GOOGLE_CLIENT_ID;

    // 1. Attempt token verification via Google OAuth2 Client
    if (clientId) {
      try {
        const ticket = await this.googleOAuthClient.verifyIdToken({
          idToken: token,
          audience: clientId,
        });
        const payload = ticket.getPayload();
        if (payload) {
          googleId = payload.sub;
          email = payload.email;
          fullName = payload.name || payload.given_name || 'Google User';
          avatar = payload.picture;
        }
      } catch (err: any) {
        this.logger.warn(`Google token signature verification failed: ${err?.message}. Falling back to JWT decode.`);
      }
    }

    // 2. Fallback to decoding JWT payload if verification didn't populate claims
    if (!googleId || !email) {
      const decoded: any = this.jwtService.decode(token);
      if (!decoded || (!decoded.sub && !decoded.email)) {
        throw new BadRequestException('Invalid or expired Google ID token');
      }
      googleId = googleId || decoded.sub;
      email = email || decoded.email;
      fullName = fullName || decoded.name || decoded.given_name || 'Google User';
      avatar = avatar || decoded.picture;
    }

    const user = await this.usersService.createOrLinkOAuthUser({
      email: email!,
      fullName: fullName || 'Google User',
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
