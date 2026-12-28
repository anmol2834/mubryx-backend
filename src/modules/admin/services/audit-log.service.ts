import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';

export interface AuditLogPayload {
  userId?: string;
  userPhone?: string;
  action: string;
  resourceType: string;
  resourceId?: string;
  details?: Record<string, any>;
  ipAddress?: string;
  userAgent?: string;
  status?: 'SUCCESS' | 'FAILURE';
  reason?: string;
}

@Injectable()
export class AuditLogService {
  private readonly logger = new Logger(AuditLogService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Records a security-relevant administrative or business-critical action.
   * Sanitizes sensitive fields before persisting to database.
   */
  async log(payload: AuditLogPayload): Promise<void> {
    try {
      const sanitizedDetails = this.sanitizeDetails(payload.details);

      await this.prisma.auditLog.create({
        data: {
          userId: payload.userId || null,
          userPhone: payload.userPhone || null,
          action: payload.action,
          resourceType: payload.resourceType,
          resourceId: payload.resourceId || null,
          details: sanitizedDetails,
          ipAddress: payload.ipAddress || null,
          userAgent: payload.userAgent || null,
          status: payload.status || 'SUCCESS',
          reason: payload.reason || null,
        },
      });
    } catch (err: any) {
      // Non-blocking: audit log failure should not crash transaction, but must log loudly
      this.logger.error(
        `Failed to write audit log for action ${payload.action}: ${err?.message}`,
      );
    }
  }

  /**
   * Strips out passwords, secrets, JWT tokens, and private credentials.
   */
  private sanitizeDetails(details?: Record<string, any>): Record<string, any> | undefined {
    if (!details || typeof details !== 'object') return details;
    const clone = { ...details };
    const sensitiveKeys = [
      'password',
      'token',
      'secret',
      'accessToken',
      'refreshToken',
      'otp',
      'pin',
      'key',
      'apikey',
      'credential',
      'authorization',
      'cookie',
      'privateKey',
      'accountNumber',
      'confirmAccountNumber',
      'ifsc',
      'upiId',
      'accountHolder',
    ];

    for (const key of Object.keys(clone)) {
      if (sensitiveKeys.some((s) => key.toLowerCase().includes(s.toLowerCase()))) {
        clone[key] = '[REDACTED]';
      } else if (typeof clone[key] === 'object' && clone[key] !== null) {
        clone[key] = this.sanitizeDetails(clone[key]);
      }
    }
    return clone;
  }
}
