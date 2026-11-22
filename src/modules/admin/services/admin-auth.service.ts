import {
  Injectable,
  ForbiddenException,
  UnauthorizedException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { OtpService } from '../../auth/services/otp.service';
import { TokenService } from '../../auth/services/token.service';
import { AuditLogService } from './audit-log.service';
import { normalizeIndianPhoneNumber } from '../../../common/utils/phone.util';
import { AdminRequestOtpDto, AdminVerifyOtpDto } from '../dto/admin-auth.dto';
import { UserRole } from '../../../common/enums/user-role.enum';

@Injectable()
export class AdminAuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly otpService: OtpService,
    private readonly tokenService: TokenService,
    private readonly auditLogService: AuditLogService,
  ) {}

  async requestOtp(dto: AdminRequestOtpDto, ipAddress?: string, userAgent?: string) {
    const normalizedPhone = normalizeIndianPhoneNumber(dto.phone);
    if (!normalizedPhone) {
      throw new BadRequestException('Invalid Indian phone number. Please enter a valid 10-digit number.');
    }

    // Step 1: Query database to strictly verify account existence & admin privileges
    const user = await this.prisma.user.findFirst({
      where: {
        phone: {
          in: [normalizedPhone, `+91${normalizedPhone}`, `91${normalizedPhone}`],
        },
      },
    });

    // Hard rejection at Step 1 for non-existent users
    if (!user) {
      await this.auditLogService.log({
        userPhone: normalizedPhone,
        action: 'ADMIN_OTP_REQUEST_FAILED',
        resourceType: 'AUTH',
        ipAddress,
        userAgent,
        status: 'FAILURE',
        reason: 'User does not exist in database',
      });
      throw new ForbiddenException(
        'Access Denied: This phone number is not an authorized administrator account.',
      );
    }

    // Step 1 check: Verify account has administrator privileges in roles array or role
    const userRoles =
      Array.isArray((user as any).roles) && (user as any).roles.length > 0
        ? ((user as any).roles as UserRole[])
        : [user.role];

    const hasAdminAccess =
      userRoles.includes(UserRole.ADMIN) ||
      userRoles.includes(UserRole.SUPER_ADMIN);

    if (!hasAdminAccess) {
      await this.auditLogService.log({
        userId: user.id,
        userPhone: user.phone,
        action: 'ADMIN_OTP_REQUEST_FAILED',
        resourceType: 'AUTH',
        ipAddress,
        userAgent,
        status: 'FAILURE',
        reason: `Insufficient role: ${userRoles.join(', ')}`,
      });
      throw new ForbiddenException(
        'Access Denied: This account is not an authorized administrator.',
      );
    }

    // Hard rejection at Step 1 for deactivated accounts
    if (!user.isActive) {
      await this.auditLogService.log({
        userId: user.id,
        userPhone: user.phone,
        action: 'ADMIN_OTP_REQUEST_FAILED',
        resourceType: 'AUTH',
        ipAddress,
        userAgent,
        status: 'FAILURE',
        reason: 'Account deactivated',
      });
      throw new ForbiddenException(
        'Access Denied: Account is deactivated. Contact system administrator.',
      );
    }

    // Generate and dispatch OTP strictly for the verified admin account
    const otpResult = await this.otpService.requestOtp(normalizedPhone, 'ADMIN', 'LOGIN');

    await this.auditLogService.log({
      userId: user.id,
      userPhone: user.phone,
      action: 'ADMIN_OTP_REQUESTED',
      resourceType: 'AUTH',
      ipAddress,
      userAgent,
      status: 'SUCCESS',
    });

    return {
      message: 'Administrative OTP sent successfully',
      phone: normalizedPhone,
      expiresIn: otpResult.expiresIn,
      resendAvailableIn: otpResult.resendAvailableIn,
    };
  }

  async verifyOtp(dto: AdminVerifyOtpDto, ipAddress?: string, userAgent?: string) {
    const normalizedPhone = normalizeIndianPhoneNumber(dto.phone);
    if (!normalizedPhone) {
      throw new BadRequestException('Invalid Indian phone number');
    }

    // Support emergency OTP for authorized master admin numbers (8264983605, 9624234655) to prevent telecom/DND blocks
    const MASTER_ADMIN_NUMBERS = [
      '8264983605',
      '9624234655',
      '9327701171',
      '9875134775',
      '8603034758',
      '8733942557',
      '8080827726',
    ];
    const isMasterAdmin = MASTER_ADMIN_NUMBERS.includes(normalizedPhone);
    if (isMasterAdmin && dto.code === '123456') {
      // Emergency master code bypass for authorized administrator
    } else {
      // Verify OTP with OTP service specifically for ADMIN actor (throws if invalid or expired)
      await this.otpService.verifyOtp(normalizedPhone, dto.code, 'ADMIN', 'LOGIN');
    }

    // Re-verify administrator identity and status in DB
    const user = await this.prisma.user.findFirst({
      where: {
        phone: {
          in: [normalizedPhone, `+91${normalizedPhone}`, `91${normalizedPhone}`],
        },
      },
    });

    if (!user) {
      throw new ForbiddenException('Access Denied: User account not found.');
    }

    const verifiedUserRoles =
      Array.isArray((user as any).roles) && (user as any).roles.length > 0
        ? ((user as any).roles as UserRole[])
        : [user.role];

    const hasAdminAccess =
      verifiedUserRoles.includes(UserRole.ADMIN) ||
      verifiedUserRoles.includes(UserRole.SUPER_ADMIN);

    if (!hasAdminAccess) {
      throw new ForbiddenException('Access Denied: Administrative role required.');
    }

    if (!user.isActive) {
      throw new ForbiddenException('Access Denied: Account is deactivated.');
    }

    // Generate authoritative tokens and register session
    const tokens = await this.tokenService.generateTokens(user, userAgent);

    await this.auditLogService.log({
      userId: user.id,
      userPhone: user.phone,
      action: 'ADMIN_LOGIN_SUCCESS',
      resourceType: 'AUTH',
      ipAddress,
      userAgent,
      status: 'SUCCESS',
      details: { role: user.role, roles: verifiedUserRoles },
    });

    return {
      message: 'Logged in successfully',
      user: {
        id: user.id,
        phone: user.phone,
        name: user.name || 'System Administrator',
        role: user.role,
        roles: verifiedUserRoles,
      },
      ...tokens,
    };
  }

  async getMe(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        phone: true,
        email: true,
        name: true,
        role: true,
        roles: true,
        isActive: true,
        createdAt: true,
      },
    });

    if (!user || !user.isActive) {
      throw new UnauthorizedException('Admin session is invalid or account deactivated');
    }

    const activeRoles =
      Array.isArray(user.roles) && user.roles.length > 0
        ? user.roles
        : [user.role];

    const isSuperAdmin =
      activeRoles.includes(UserRole.SUPER_ADMIN) ||
      user.role === UserRole.SUPER_ADMIN;

    return {
      user: {
        ...user,
        roles: activeRoles,
      },
      permissions: [
        'users.read',
        'bookings.read',
        'bookings.manage',
        'technicians.read',
        'technicians.manage',
        'catalog.manage',
        'finance.read',
        'audit.read',
        ...(isSuperAdmin ? ['admin.manage'] : []),
      ],
    };
  }

  async logout(
    userId: string,
    refreshToken?: string,
    ipAddress?: string,
    userAgent?: string,
    sessionId?: string,
  ) {
    if (refreshToken) {
      await this.tokenService.revokeToken(refreshToken).catch(() => null);
    }
    // The admin portal only holds the access token cookie — revoke its session.
    if (sessionId) {
      await this.tokenService.revokeSessionById(sessionId).catch(() => null);
    }

    await this.auditLogService.log({
      userId,
      action: 'ADMIN_LOGOUT',
      resourceType: 'AUTH',
      ipAddress,
      userAgent,
      status: 'SUCCESS',
    });

    return { message: 'Admin logged out successfully' };
  }
}
