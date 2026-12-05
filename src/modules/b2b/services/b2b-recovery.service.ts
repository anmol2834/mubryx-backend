import {
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  ConflictException,
} from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditLogService } from '../../admin/services/audit-log.service';
import { B2bThrottleService } from './b2b-throttle.service';
import {
  digest,
  maskPhone,
  normalizeEmail,
  normalizeIndianMobile,
  normalizeLoginId,
} from '../b2b-crypto.util';

const GENERIC_RECEIPT = {
  received: true,
  message:
    'If this matches a Mubryx Business account, our team will contact the registered coordinator within one business day.',
} as const;

const MAX_PER_IP_PER_HOUR = 5;
const MAX_PER_IDENTIFIER_PER_DAY = 3;
/** One open request per organization per day is enough for the ops queue. */
const DEDUPE_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * "Can't sign in" requests from the public portal. The response never says
 * whether the identifier matched an organization (no account enumeration);
 * matching happens server-side for the admin queue only. Recovery itself is
 * performed by a platform admin through the audited admin commands.
 */
@Injectable()
export class B2bRecoveryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly throttle: B2bThrottleService,
    private readonly audit: AuditLogService,
  ) {}

  async submit(
    body: { identifier: string; reason: string; contactPhone?: string },
    meta: { ip: string; userAgent?: string },
  ) {
    const ipDigest = digest('b2b-recovery-ip', meta.ip || 'unknown');
    if (
      !(await this.throttle.hit(
        `recovery:ip:${ipDigest}`,
        MAX_PER_IP_PER_HOUR,
        3600,
      ))
    ) {
      throw new HttpException(
        'Too many requests. Please try again later.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const identifier = String(body.identifier ?? '')
      .trim()
      .slice(0, 254);
    const reason = String(body.reason ?? '')
      .trim()
      .slice(0, 500);
    const contactPhone = body.contactPhone
      ? normalizeIndianMobile(body.contactPhone)
      : null;
    if (body.contactPhone && !contactPhone) {
      throw new HttpException(
        {
          field: 'contactPhone',
          message: 'Enter a valid 10-digit mobile number.',
        },
        HttpStatus.BAD_REQUEST,
      );
    }

    // Silently absorb repeats for the same identifier (still generic).
    const idKey = digest('b2b-recovery-id', identifier.toLowerCase());
    if (
      !(await this.throttle.hit(
        `recovery:id:${idKey}`,
        MAX_PER_IDENTIFIER_PER_DAY,
        86400,
      ))
    ) {
      return GENERIC_RECEIPT;
    }

    const org = await this.prisma.b2bOrganization.findFirst({
      where: identifier.includes('@')
        ? { loginEmailNormalized: normalizeEmail(identifier) }
        : { loginIdNormalized: normalizeLoginId(identifier) },
      select: { id: true },
    });

    if (org) {
      const open = await this.prisma.b2bRecoveryRequest.findFirst({
        where: {
          organizationId: org.id,
          status: 'OPEN',
          createdAt: { gte: new Date(Date.now() - DEDUPE_WINDOW_MS) },
        },
        select: { id: true },
      });
      if (open) return GENERIC_RECEIPT;
    }

    const row = await this.prisma.b2bRecoveryRequest.create({
      data: {
        organizationId: org?.id ?? null,
        identifierSubmitted: identifier,
        reason,
        contactPhone,
        ipDigest,
        userAgent: meta.userAgent ? String(meta.userAgent).slice(0, 255) : null,
      },
      select: { id: true },
    });
    void this.audit.log({
      action: 'B2B_RECOVERY_REQUESTED',
      resourceType: 'B2B_RECOVERY_REQUEST',
      resourceId: row.id,
      details: { matched: Boolean(org), organizationId: org?.id ?? null },
      userAgent: meta.userAgent,
    });
    return GENERIC_RECEIPT;
  }

  async list(params: { status?: string; page?: number; limit?: number }) {
    const page = Math.max(1, Number(params.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(params.limit) || 20));
    const status = ['OPEN', 'RESOLVED', 'DISMISSED'].includes(
      String(params.status),
    )
      ? (params.status as 'OPEN' | 'RESOLVED' | 'DISMISSED')
      : undefined;
    const where = status ? { status } : {};
    const [total, rows] = await Promise.all([
      this.prisma.b2bRecoveryRequest.count({ where }),
      this.prisma.b2bRecoveryRequest.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true,
          identifierSubmitted: true,
          reason: true,
          contactPhone: true,
          status: true,
          resolutionNote: true,
          resolvedAt: true,
          resolvedByAdminId: true,
          createdAt: true,
          organization: {
            select: {
              id: true,
              displayName: true,
              internalCode: true,
              status: true,
            },
          },
        },
      }),
    ]);
    return {
      data: rows.map(({ contactPhone, ...r }) => ({
        ...r,
        contactPhoneMasked: contactPhone ? maskPhone(contactPhone) : null,
      })),
      meta: { page, limit, total },
    };
  }

  async resolve(
    adminId: string,
    id: string,
    body: { status: 'RESOLVED' | 'DISMISSED'; note: string },
  ) {
    const res = await this.prisma.b2bRecoveryRequest.updateMany({
      where: { id, status: 'OPEN' },
      data: {
        status: body.status,
        resolutionNote: body.note.trim().slice(0, 500),
        resolvedAt: new Date(),
        resolvedByAdminId: adminId,
      },
    });
    if (res.count !== 1) {
      const exists = await this.prisma.b2bRecoveryRequest.findUnique({
        where: { id },
        select: { id: true },
      });
      if (!exists) throw new NotFoundException('Recovery request not found.');
      throw new ConflictException('This request has already been closed.');
    }
    void this.audit.log({
      userId: adminId,
      action:
        body.status === 'RESOLVED'
          ? 'B2B_RECOVERY_RESOLVED'
          : 'B2B_RECOVERY_DISMISSED',
      resourceType: 'B2B_RECOVERY_REQUEST',
      resourceId: id,
      details: { note: body.note },
    });
    return { id, status: body.status };
  }
}
