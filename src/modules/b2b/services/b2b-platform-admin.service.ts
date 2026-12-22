import { Injectable, Logger, NotFoundException, Optional, BadRequestException, ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RealtimeService } from '../../../realtime/services/realtime.service';
import { EmailService } from '../../../infrastructure/mail/email.service';
import { createHash } from 'crypto';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditLogService } from '../../admin/services/audit-log.service';
import { CoverageService } from '../../coverage/coverage.service';
import { B2bPasswordService } from './b2b-password.service';
import { B2bSessionService } from './b2b-session.service';
import { B2bTechnicianService } from './b2b-technician.service';
import {
  digest,
  maskPhone,
  newOpaqueToken,
  normalizeEmail,
  normalizeIdentifier,
  normalizeIndianMobile,
  normalizeLoginId,
} from '../b2b-crypto.util';
import { ACTIVATION_TTL_SECONDS, B2B_POLICY_VERSION } from '../b2b.constants';
import { B2bWorkOrderMediaService } from './b2b-work-order-media.service';
import {
  BRANCH_DTO_SELECT,
  MEMBER_DTO_SELECT,
  toBranchDto,
  toMemberDto,
} from '../b2b.mappers';
import {
  GENERATED_LOGIN_ID_PATTERN,
  generateLoginId,
  generatePassword,
  internalCodeFor,
} from '../b2b-credentials.util';

const BUSINESS_TYPES = [
  'HOSTEL',
  'PG',
  'HOSPITAL',
  'OFFICE_BUILDING',
  'COLLEGE',
  'COMMERCIAL_SPACE',
  'OTHER',
];

/**
 * Onboarding input. The login ID and password come from
 * suggestCredentials() (the admin never types them); the internal code is the
 * login ID upper-cased, the legal name defaults to the display name and the
 * owner is the first coordinator. Dedicated technicians are assigned after
 * onboarding from the organization page.
 */
export interface OnboardInput {
  idempotencyKey?: string;
  displayName: string;
  businessType: string;
  loginId: string;
  password: string;
  /** Optional email sign-in alias; not collected by the admin console. */
  loginEmail?: string;
  requireActivation?: boolean;
  branch: {
    name: string;
    code?: string;
    addressLine: string;
    city: string;
    state: string;
    pinCode: string;
    buildings?: string[];
  };
  owner: {
    fullName: string;
    email: string;
    phone: string;
    identifier?: string;
  };
}

/**
 * Mubryx platform-admin operations on business organizations. Every write is
 * attributed to the authenticated admin user. Passwords are never returned,
 * logged or written to audit JSON.
 */
@Injectable()
export class B2bPlatformAdminService {
  private readonly logger = new Logger(B2bPlatformAdminService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: B2bPasswordService,
    private readonly sessions: B2bSessionService,
    private readonly technicians: B2bTechnicianService,
    private readonly coverage: CoverageService,
    private readonly audit: AuditLogService,
    private readonly workOrderMedia: B2bWorkOrderMediaService,
    @Optional() private readonly realtime?: RealtimeService,
    @Optional() private readonly emailService?: EmailService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  // ── Onboarding (idempotent, single transaction) ────────────────────────

  async onboard(adminId: string, input: OnboardInput) {
    const v = this.validateOnboard(input);
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify({ ...v, password: undefined, passwordHash: undefined }),
      )
      .digest('hex');

    if (v.idempotencyKey) {
      const existing = await this.prisma.b2bOrganization.findUnique({
        where: { onboardingKey: v.idempotencyKey },
        select: { id: true, onboardingFingerprint: true },
      });
      if (existing) {
        if (existing.onboardingFingerprint !== fingerprint) {
          throw new ConflictException(
            'This idempotency key was already used for a different onboarding request.',
          );
        }
        return {
          replayed: true,
          organization: await this.getSummary(existing.id),
        };
      }
    }

    // Expensive work outside the transaction.
    const passwordHash = await this.passwords.hashPassword(input.password);
    const coverage = await this.coverage
      .evaluatePinCoverage(v.branch.pinCode)
      .catch(() => ({ isServiceable: false }) as any);
    const activationToken = v.requireActivation ? newOpaqueToken('b2ba') : null;

    let orgId: string;
    try {
      orgId = await this.prisma.$transaction(async (tx) => {
        const org = await tx.b2bOrganization.create({
          data: {
            internalCode: v.internalCode,
            legalName: v.legalName,
            displayName: v.displayName,
            businessType: v.businessType as any,
            loginId: v.loginId,
            loginIdNormalized: v.loginIdNormalized,
            loginEmail: v.loginEmail,
            loginEmailNormalized: v.loginEmail,
            passwordHash,
            status: v.requireActivation ? 'PENDING_ACTIVATION' : 'ACTIVE',
            coordinatorName: v.coordinatorName,
            coordinatorPhone: v.coordinatorPhone,
            activationTokenDigest: activationToken
              ? digest('b2b-activation', activationToken)
              : null,
            activationExpiresAt: activationToken
              ? new Date(Date.now() + ACTIVATION_TTL_SECONDS * 1000)
              : null,
            onboardingKey: v.idempotencyKey ?? null,
            onboardingFingerprint: fingerprint,
            createdByAdminId: adminId,
          },
          select: { id: true },
        });
        const branch = await tx.b2bBranch.create({
          data: {
            organizationId: org.id,
            name: v.branch.name,
            code: v.branch.code,
            addressLine: v.branch.addressLine,
            city: v.branch.city,
            state: v.branch.state,
            pinCode: v.branch.pinCode,
            buildings: v.branch.buildings,
            isPinCovered: Boolean(coverage?.isServiceable),
            policyVersion: B2B_POLICY_VERSION,
          },
          select: { id: true },
        });
        const owner = await tx.b2bMember.create({
          data: {
            organizationId: org.id,
            fullName: v.owner.fullName,
            email: v.owner.email,
            emailNormalized: v.owner.email,
            identifier: v.owner.identifier,
            identifierNormalized: v.owner.identifier,
            designation: 'Organization Owner',
            phone: v.owner.phone,
            roles: ['ADMIN'],
            status: 'ACTIVE',
            createdByAdminId: adminId,
          },
          select: { id: true },
        });
        await tx.b2bMemberBranch.create({
          data: {
            memberId: owner.id,
            branchId: branch.id,
            organizationId: org.id,
          },
        });
        await tx.b2bOrganization.update({
          where: { id: org.id },
          data: { ownerMemberId: owner.id },
        });
        await tx.auditLog.create({
          data: {
            userId: adminId,
            action: 'B2B_ORGANIZATION_ONBOARDED',
            resourceType: 'B2B_ORGANIZATION',
            resourceId: org.id,
            details: {
              branchId: branch.id,
              ownerMemberId: owner.id,
              requireActivation: Boolean(v.requireActivation),
            },
          },
        });
        return org.id;
      });
    } catch (err: any) {
      if (err?.code === 'P2002') {
        // Concurrent retry with the same key → return the winner.
        if (v.idempotencyKey) {
          const winner = await this.prisma.b2bOrganization.findUnique({
            where: { onboardingKey: v.idempotencyKey },
            select: { id: true, onboardingFingerprint: true },
          });
          if (winner && winner.onboardingFingerprint === fingerprint) {
            return {
              replayed: true,
              organization: await this.getSummary(winner.id),
            };
          }
        }
        throw new ConflictException({
          field: this.uniqueField(err),
          message:
            'This login ID was just taken by another business. Generate a new one and try again.',
        });
      }
      throw err;
    }

    const organization = await this.getSummary(orgId);
    const portalUrl = (
      this.config?.get<string>('urls.businessApp') ||
      process.env.B2B_PORTAL_URL ||
      process.env.BUSINESS_APP_URL ||
      'https://business.mubryx.com'
    )
      .trim()
      .replace(/\/+$/, '');

    // Non-blocking welcome email to the owner after commit. Never rolls back
    // onboarding and never logs the plaintext password or activation token.
    let welcomeEmail: {
      sent: boolean;
      status: 'ACCEPTED' | 'SKIPPED' | 'FAILED';
      to: string;
      error?: string;
    };
    if (!this.emailService) {
      welcomeEmail = {
        sent: false,
        status: 'SKIPPED',
        to: v.owner.email,
        error: 'MAILER_UNAVAILABLE',
      };
    } else {
      try {
        const dispatch = await this.emailService.sendB2bOrganizationWelcomeEmail({
          to: v.owner.email,
          ownerName: v.owner.fullName,
          ownerPhone: v.owner.phone,
          organizationName: v.displayName,
          businessType: v.businessType,
          loginId: v.loginId,
          internalCode: v.internalCode,
          password: input.password,
          portalUrl,
          requireActivation: Boolean(v.requireActivation),
          activationToken,
          branch: {
            name: v.branch.name,
            code: v.branch.code,
            addressLine: v.branch.addressLine,
            city: v.branch.city,
            state: v.branch.state,
            pinCode: v.branch.pinCode,
            buildings: v.branch.buildings,
          },
        });
        welcomeEmail = {
          sent: dispatch.status === 'ACCEPTED',
          status: dispatch.status,
          to: v.owner.email,
          ...(dispatch.error ? { error: dispatch.error } : {}),
        };
      } catch (err: any) {
        const msg = err?.message || 'Unexpected mail dispatch error';
        this.logger.warn(
          `Welcome email failed for org=${orgId}: ${msg}`,
        );
        welcomeEmail = {
          sent: false,
          status: 'FAILED',
          to: v.owner.email,
          error: msg,
        };
      }
    }

    return {
      replayed: false,
      organization,
      welcomeEmail,
      // Shown once, for out-of-band handoff. Never logged or audited.
      ...(activationToken ? { activationToken } : {}),
    };
  }

  // ── Generated credentials ──────────────────────────────────────────────

  /**
   * A login ID that is free right now (checked against every organization's
   * login ID and internal code) plus a strong random password. Uniqueness is
   * still enforced by the unique indexes at write time; a lost race returns
   * 409 and the console asks for a fresh suggestion.
   */
  async suggestCredentials(displayName?: string) {
    return {
      loginId: await this.freeLoginId(String(displayName ?? '')),
      password: generatePassword(),
    };
  }

  private async freeLoginId(displayName: string): Promise<string> {
    for (let round = 0; round < 5; round++) {
      const candidates = Array.from(
        new Set(Array.from({ length: 8 }, () => generateLoginId(displayName))),
      );
      const taken = await this.prisma.b2bOrganization.findMany({
        where: {
          OR: [
            { loginIdNormalized: { in: candidates } },
            { internalCode: { in: candidates.map(internalCodeFor) } },
          ],
        },
        select: { loginIdNormalized: true, internalCode: true },
      });
      const used = new Set(
        taken.flatMap((t) => [
          t.loginIdNormalized,
          t.internalCode.toLowerCase(),
        ]),
      );
      const free = candidates.find((c) => !used.has(c));
      if (free) return free;
    }
    // 40 straight collisions in a ~887M space means something is wrong.
    throw new ConflictException(
      'Could not generate a free login ID. Try again.',
    );
  }

  private assertGeneratedLoginId(loginIdNormalized: string) {
    if (!GENERATED_LOGIN_ID_PATTERN.test(loginIdNormalized)) {
      throw new BadRequestException({
        field: 'loginId',
        message: 'Use a system-generated login ID (for example sunr-7k3m9q).',
      });
    }
  }

  // ── Reads (masked) ─────────────────────────────────────────────────────

  async list(params: { page?: number; limit?: number; search?: string }) {
    const page = Math.max(1, Number(params.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(params.limit) || 20));
    const q = String(params.search ?? '').trim();
    const where: any = q
      ? {
          OR: [
            { displayName: { contains: q, mode: 'insensitive' } },
            { legalName: { contains: q, mode: 'insensitive' } },
            { internalCode: { contains: q, mode: 'insensitive' } },
            { loginIdNormalized: { contains: q.toLowerCase() } },
          ],
        }
      : {};
    const [total, rows] = await Promise.all([
      this.prisma.b2bOrganization.count({ where }),
      this.prisma.b2bOrganization.findMany({
        where,
        select: this.summarySelect(),
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);
    return {
      data: rows.map((r) => this.toSummary(r)),
      meta: { page, limit, total },
    };
  }

  async getSummary(id: string) {
    const row = await this.prisma.b2bOrganization.findUnique({
      where: { id },
      select: this.summarySelect(),
    });
    if (!row) throw new NotFoundException('Organization not found.');
    return this.toSummary(row);
  }

  private summarySelect() {
    return {
      id: true,
      internalCode: true,
      legalName: true,
      displayName: true,
      businessType: true,
      loginId: true,
      loginEmail: true,
      status: true,
      credentialVersion: true,
      coordinatorName: true,
      coordinatorPhone: true,
      createdAt: true,
      activatedAt: true,
      suspendedAt: true,
      owner: {
        select: { id: true, fullName: true, phone: true, status: true },
      },
      branches: {
        select: {
          id: true,
          name: true,
          code: true,
          addressLine: true,
          city: true,
          state: true,
          pinCode: true,
          buildings: true,
          isActive: true,
          isPinCovered: true,
          status: true,
          reviewNote: true,
          reviewedAt: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'asc' },
      },
      technicianAssignments: {
        where: { status: 'ACTIVE' },
        orderBy: { effectiveFrom: 'asc' },
        select: {
          id: true,
          version: true,
          technicianId: true,
          coveredPinCodes: true,
          effectiveFrom: true,
          technician: {
            select: {
              id: true,
              fullName: true,
              workforceMode: true,
              onboardingStatus: true,
              currentCity: true,
              pinCode: true,
              profilePhoto: true,
              user: { select: { phone: true } },
            },
          },
        },
      },
      _count: {
        select: {
          members: { where: { status: { not: 'REMOVED' } } },
          recoveryRequests: { where: { status: 'OPEN' } },
          branches: { where: { status: 'IN_REVIEW' } },
        },
      },
    } as const;
  }

  private toSummary(r: any) {
    return {
      id: r.id,
      internalCode: r.internalCode,
      legalName: r.legalName,
      displayName: r.displayName,
      businessType: r.businessType,
      loginId: r.loginId,
      loginEmail: r.loginEmail,
      status: r.status,
      credentialVersion: r.credentialVersion,
      coordinatorName: r.coordinatorName,
      coordinatorPhoneMasked: maskPhone(r.coordinatorPhone),
      owner: r.owner
        ? {
            id: r.owner.id,
            fullName: r.owner.fullName,
            phoneMasked: maskPhone(r.owner.phone),
            status: r.owner.status,
          }
        : null,
      branches: r.branches,
      memberCount: r._count?.members ?? 0,
      openRecoveryRequests: r._count?.recoveryRequests ?? 0,
      pendingBranchRequests: r._count?.branches ?? 0,
      dedicatedTechnicians: (r.technicianAssignments ?? []).map((a: any) => ({
        id: a.id,
        version: a.version,
        technicianId: a.technicianId,
        coveredPinCodes: a.coveredPinCodes,
        effectiveFrom: a.effectiveFrom,
        technician: a.technician
          ? {
              id: a.technician.id,
              fullName: a.technician.fullName,
              workforceMode: a.technician.workforceMode,
              onboardingStatus: a.technician.onboardingStatus,
              currentCity: a.technician.currentCity,
              pinCode: a.technician.pinCode,
              profilePhoto: a.technician.profilePhoto,
              phone: a.technician.user?.phone ?? null,
            }
          : null,
      })),
      createdAt: r.createdAt,
      activatedAt: r.activatedAt,
      suspendedAt: r.suspendedAt,
    };
  }

  /**
   * Roster as the platform admin sees it (masked phones, no removed members).
   * The owner is always returned separately (pinned); everyone else is
   * keyset-paginated by name so long rosters load in batches.
   */
  async listMembers(
    id: string,
    params: { cursor?: string; limit?: number; search?: string } = {},
  ) {
    const org = await this.prisma.b2bOrganization.findUnique({
      where: { id },
      select: { ownerMemberId: true },
    });
    if (!org) throw new NotFoundException('Organization not found.');
    const limit = Math.min(50, Math.max(1, Number(params.limit) || 20));
    const q = String(params.search ?? '')
      .trim()
      .slice(0, 80);
    const digits = q.replace(/\D/g, '');
    const live = { organizationId: id, status: { not: 'REMOVED' as const } };
    const searchWhere = q
      ? {
          OR: [
            { fullName: { contains: q, mode: 'insensitive' as const } },
            { email: { contains: q, mode: 'insensitive' as const } },
            { designation: { contains: q, mode: 'insensitive' as const } },
            ...(digits.length >= 3 ? [{ phone: { contains: digits } }] : []),
          ],
        }
      : {};
    const others = {
      ...live,
      ...searchWhere,
      ...(org.ownerMemberId ? { id: { not: org.ownerMemberId } } : {}),
    };
    const [total, owner, rows] = await Promise.all([
      this.prisma.b2bMember.count({ where: live }),
      org.ownerMemberId && !params.cursor
        ? this.prisma.b2bMember.findUnique({
            where: { id: org.ownerMemberId },
            select: MEMBER_DTO_SELECT,
          })
        : Promise.resolve(null),
      this.prisma.b2bMember.findMany({
        where: others,
        select: MEMBER_DTO_SELECT,
        orderBy: [{ fullName: 'asc' }, { id: 'asc' }],
        take: limit + 1,
        ...(params.cursor ? { cursor: { id: params.cursor }, skip: 1 } : {}),
      }),
    ]);
    const page = rows.slice(0, limit);
    const toDto = (m: any) => ({
      ...toMemberDto(m, org.ownerMemberId),
      isOwner: m.id === org.ownerMemberId,
    });
    return {
      owner: owner ? toDto(owner) : null,
      data: page.map(toDto),
      meta: {
        total,
        limit,
        nextCursor: rows.length > limit ? page[page.length - 1].id : null,
      },
    };
  }

  // ── Branch review (owner-requested branches) ───────────────────────────

  /** Cross-organization queue of branch requests, oldest first. */
  async listBranchRequests(params: {
    status?: string;
    page?: number;
    limit?: number;
  }) {
    const status = ['IN_REVIEW', 'APPROVED', 'REJECTED'].includes(
      String(params.status),
    )
      ? (params.status as 'IN_REVIEW' | 'APPROVED' | 'REJECTED')
      : 'IN_REVIEW';
    const page = Math.max(1, Number(params.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(params.limit) || 20));
    const where = { status, requestedByMemberId: { not: null } };
    const [total, rows] = await Promise.all([
      this.prisma.b2bBranch.count({ where }),
      this.prisma.b2bBranch.findMany({
        where,
        orderBy: [
          { createdAt: status === 'IN_REVIEW' ? 'asc' : 'desc' },
          { id: 'asc' },
        ],
        skip: (page - 1) * limit,
        take: limit,
        select: {
          ...BRANCH_DTO_SELECT,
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
      data: rows.map((r: any) => ({
        ...toBranchDto(r),
        createdAt: r.createdAt,
        organization: r.organization,
      })),
      meta: { page, limit, total },
    };
  }

  /**
   * Approve: the branch becomes active, its coverage is re-checked and the
   * owner is granted it. Reject: it stays inactive with the reason shown to
   * the owner. Only IN_REVIEW branches can be reviewed.
   */
  async reviewBranch(
    adminId: string,
    id: string,
    branchId: string,
    body: { decision: 'APPROVE' | 'REJECT'; note?: string },
  ) {
    const note =
      String(body.note ?? '')
        .trim()
        .slice(0, 500) || null;
    if (body.decision === 'REJECT' && (!note || note.length < 4)) {
      throw new BadRequestException({
        field: 'note',
        message: 'Tell the business why the branch was rejected.',
      });
    }
    const branch = await this.prisma.b2bBranch.findFirst({
      where: { id: branchId, organizationId: id },
      select: { id: true, pinCode: true, status: true },
    });
    if (!branch) throw new NotFoundException('Branch not found.');
    const coverage =
      body.decision === 'APPROVE'
        ? await this.coverage
            .evaluatePinCoverage(branch.pinCode)
            .catch(() => ({ isServiceable: false }) as any)
        : null;

    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "b2b_organizations" WHERE id = ${id} FOR UPDATE`;
      const res = await tx.b2bBranch.updateMany({
        where: { id: branchId, organizationId: id, status: 'IN_REVIEW' },
        data:
          body.decision === 'APPROVE'
            ? {
                status: 'APPROVED',
                isActive: true,
                isPinCovered: Boolean(coverage?.isServiceable),
                reviewedAt: new Date(),
                reviewedByAdminId: adminId,
                reviewNote: note,
              }
            : {
                status: 'REJECTED',
                isActive: false,
                reviewedAt: new Date(),
                reviewedByAdminId: adminId,
                reviewNote: note,
              },
      });
      if (res.count === 0)
        throw new ConflictException(
          'This branch request was already reviewed.',
        );
      if (body.decision === 'APPROVE') {
        const org = await tx.b2bOrganization.findUnique({
          where: { id },
          select: { ownerMemberId: true },
        });
        if (org?.ownerMemberId)
          await tx.b2bMemberBranch.createMany({
            data: [
              { memberId: org.ownerMemberId, branchId, organizationId: id },
            ],
            skipDuplicates: true,
          });
      }
    });
    void this.audit.log({
      userId: adminId,
      action:
        body.decision === 'APPROVE'
          ? 'B2B_BRANCH_APPROVED'
          : 'B2B_BRANCH_REJECTED',
      resourceType: 'B2B_ORGANIZATION',
      resourceId: id,
      details: { branchId, pinCode: branch.pinCode, note },
    });
    this.realtime?.emitB2bBranchToPortal?.({
      organizationId: id,
      branchId,
      action: body.decision === 'APPROVE' ? 'BRANCH_APPROVED' : 'BRANCH_REJECTED',
    });
    return this.getBranch(id, branchId);
  }

  // ── Permanent deletion ─────────────────────────────────────────────────

  /**
   * Irreversibly deletes the organization and everything it owns (branches,
   * members, sessions, challenges, technician assignment history). Requires
   * the login ID typed back as confirmation. A snapshot is kept in the audit
   * log; technicians are not deleted (their mode is left as it is).
   */
  async deleteOrganization(
    adminId: string,
    id: string,
    body: { confirmLoginId: string; reason: string },
  ) {
    const org = await this.prisma.b2bOrganization.findUnique({
      where: { id },
      select: {
        id: true,
        displayName: true,
        internalCode: true,
        loginIdNormalized: true,
        status: true,
        createdAt: true,
        _count: { select: { branches: true, members: true } },
        technicianAssignments: {
          where: { status: 'ACTIVE' },
          select: { technicianId: true },
        },
      },
    });
    if (!org) throw new NotFoundException('Organization not found.');
    if (normalizeLoginId(body.confirmLoginId) !== org.loginIdNormalized) {
      throw new BadRequestException({
        field: 'confirmLoginId',
        message: 'Type the business login ID exactly to confirm.',
      });
    }
    const photoKeys: string[] = [];
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "b2b_organizations" WHERE id = ${id} FOR UPDATE`;
      const invoiceCount = await tx.b2bInvoice.count({
        where: { organizationId: id },
      });
      if (invoiceCount > 0) {
        throw new ConflictException(
          'Organizations with issued tax invoices cannot be deleted; suspend the organization instead.',
        );
      }
      // Service-request photos are removed from storage after the commit.
      const photos = await tx.b2bWorkOrderAttachment.findMany({
        where: { organizationId: id },
        select: { storageKey: true },
      });
      photoKeys.push(...photos.map((p) => p.storageKey));
      const jobPhotos = await tx.b2bJobPhoto.findMany({
        where: { organizationId: id },
        select: { storageKey: true },
      });
      photoKeys.push(...jobPhotos.map((p) => p.storageKey));
      // The owner pointer is RESTRICT; clear it so the cascade can run.
      await tx.b2bOrganization.update({
        where: { id },
        data: { ownerMemberId: null },
      });
      await tx.b2bOrganization.delete({ where: { id } });
    });
    if (photoKeys.length) void this.workOrderMedia.removeMany(photoKeys);
    this.realtime?.disconnectB2bOrganization?.(id);
    void this.audit.log({
      userId: adminId,
      action: 'B2B_ORGANIZATION_DELETED',
      resourceType: 'B2B_ORGANIZATION',
      resourceId: id,
      details: {
        displayName: org.displayName,
        internalCode: org.internalCode,
        statusAtDeletion: org.status,
        createdAt: org.createdAt,
        branches: org._count.branches,
        members: org._count.members,
        releasedTechnicianIds: org.technicianAssignments.map(
          (a) => a.technicianId,
        ),
        reason: body.reason,
      },
    });
    return { deleted: true, id };
  }

  // ── Branches (platform-admin provisioned) ──────────────────────────────

  /**
   * Adds a branch. The owner is granted it in the same transaction so the
   * owner can always reach every active branch of the business.
   */
  async createBranch(
    adminId: string,
    id: string,
    input: OnboardInput['branch'],
  ) {
    const b = this.validateBranch(input, true) as OnboardInput['branch'];
    const coverage = await this.coverage
      .evaluatePinCoverage(b.pinCode)
      .catch(() => ({ isServiceable: false }) as any);
    let branchId: string;
    try {
      branchId = await this.prisma.$transaction(async (tx) => {
        const org = await tx.b2bOrganization.findUnique({
          where: { id },
          select: { id: true, ownerMemberId: true },
        });
        if (!org) throw new NotFoundException('Organization not found.');
        const branch = await tx.b2bBranch.create({
          data: {
            organizationId: id,
            name: b.name,
            code:
              b.code ??
              `BR-${b.pinCode.slice(-3)}-${Date.now().toString(36).slice(-3).toUpperCase()}`,
            addressLine: b.addressLine,
            city: b.city,
            state: b.state,
            pinCode: b.pinCode,
            buildings: b.buildings?.length ? b.buildings : ['Main Building'],
            isPinCovered: Boolean(coverage?.isServiceable),
            policyVersion: B2B_POLICY_VERSION,
          },
          select: { id: true },
        });
        if (org.ownerMemberId) {
          await tx.b2bMemberBranch.create({
            data: {
              memberId: org.ownerMemberId,
              branchId: branch.id,
              organizationId: id,
            },
          });
        }
        return branch.id;
      });
    } catch (err: any) {
      if (err?.code === 'P2002')
        throw new ConflictException({
          field: 'code',
          message: 'A branch with this code already exists for the business.',
        });
      throw err;
    }
    void this.audit.log({
      userId: adminId,
      action: 'B2B_BRANCH_CREATED',
      resourceType: 'B2B_ORGANIZATION',
      resourceId: id,
      details: { branchId, pinCode: b.pinCode },
    });
    this.realtime?.emitB2bBranchToPortal?.({
      organizationId: id,
      branchId,
      action: 'BRANCH_CREATED',
    });
    return this.getBranch(id, branchId);
  }

  /**
   * Edits a branch. Deactivation takes effect on the members' next request
   * (grants to inactive branches are ignored by session validation); the last
   * active branch cannot be deactivated.
   */
  async updateBranch(
    adminId: string,
    id: string,
    branchId: string,
    input: Partial<OnboardInput['branch']> & {
      isActive?: boolean;
      reason?: string;
    },
  ) {
    const patch = this.validateBranch(input, false);
    const current = await this.prisma.b2bBranch.findFirst({
      where: { id: branchId, organizationId: id },
      select: { id: true, pinCode: true, isActive: true, status: true },
    });
    if (!current) throw new NotFoundException('Branch not found.');
    if (input.isActive === true && current.status !== 'APPROVED') {
      throw new ConflictException(
        current.status === 'IN_REVIEW'
          ? 'Approve this branch request before activating it.'
          : 'A rejected branch cannot be activated.',
      );
    }
    let isPinCovered: boolean | undefined;
    if (patch.pinCode && patch.pinCode !== current.pinCode) {
      const coverage = await this.coverage
        .evaluatePinCoverage(patch.pinCode)
        .catch(() => ({ isServiceable: false }) as any);
      isPinCovered = Boolean(coverage?.isServiceable);
    }
    try {
      await this.prisma.$transaction(async (tx) => {
        if (input.isActive === false && current.isActive) {
          await tx.$queryRaw`SELECT id FROM "b2b_organizations" WHERE id = ${id} FOR UPDATE`;
          const others = await tx.b2bBranch.count({
            where: {
              organizationId: id,
              isActive: true,
              id: { not: branchId },
            },
          });
          if (others === 0)
            throw new ConflictException(
              'The last active branch cannot be deactivated. Suspend the organization instead.',
            );
        }
        await tx.b2bBranch.update({
          where: { id: branchId },
          data: {
            ...patch,
            ...(isPinCovered !== undefined ? { isPinCovered } : {}),
            ...(typeof input.isActive === 'boolean'
              ? { isActive: input.isActive }
              : {}),
          },
        });
        if (input.isActive === true && !current.isActive) {
          const org = await tx.b2bOrganization.findUnique({
            where: { id },
            select: { ownerMemberId: true },
          });
          if (org?.ownerMemberId)
            await tx.b2bMemberBranch.createMany({
              data: [
                { memberId: org.ownerMemberId, branchId, organizationId: id },
              ],
              skipDuplicates: true,
            });
        }
      });
    } catch (err: any) {
      if (err?.code === 'P2002')
        throw new ConflictException({
          field: 'code',
          message: 'A branch with this code already exists for the business.',
        });
      throw err;
    }
    void this.audit.log({
      userId: adminId,
      action: 'B2B_BRANCH_UPDATED',
      resourceType: 'B2B_ORGANIZATION',
      resourceId: id,
      details: {
        branchId,
        fields: Object.keys(patch),
        isActive: input.isActive ?? null,
        reason: input.reason ?? null,
      },
    });
    this.realtime?.emitB2bBranchToPortal?.({
      organizationId: id,
      branchId,
      action: 'BRANCH_UPDATED',
    });
    if (input.isActive === false && current.isActive) {
      // Force live sockets to re-authenticate and drop the deactivated branch room.
      this.realtime?.disconnectB2bOrganization?.(id);
    }
    return this.getBranch(id, branchId);
  }

  private async getBranch(id: string, branchId: string) {
    const b = await this.prisma.b2bBranch.findFirst({
      where: { id: branchId, organizationId: id },
      select: BRANCH_DTO_SELECT,
    });
    if (!b) throw new NotFoundException('Branch not found.');
    return toBranchDto(b);
  }

  private validateBranch(
    input: Partial<OnboardInput['branch']>,
    requireAll: boolean,
  ): Partial<OnboardInput['branch']> {
    const out: Partial<OnboardInput['branch']> = {};
    const text = (
      key: 'name' | 'addressLine' | 'city' | 'state',
      max: number,
    ) => {
      const raw = input[key];
      if (raw === undefined || raw === null) {
        if (requireAll)
          throw new BadRequestException({
            field: key,
            message: `${key} is required.`,
          });
        return;
      }
      const s = String(raw).trim();
      if (!s || s.length > max)
        throw new BadRequestException({
          field: key,
          message: `${key} is required.`,
        });
      out[key] = s;
    };
    text('name', 160);
    text('addressLine', 300);
    text('city', 80);
    text('state', 80);
    if (input.pinCode !== undefined || requireAll) {
      const pin = String(input.pinCode ?? '').trim();
      if (!/^\d{6}$/.test(pin))
        throw new BadRequestException({
          field: 'pinCode',
          message: 'A 6-digit PIN is required.',
        });
      out.pinCode = pin;
    }
    if (input.code !== undefined && String(input.code).trim()) {
      out.code = String(input.code).trim().toUpperCase().slice(0, 32);
    }
    if (Array.isArray(input.buildings)) {
      const buildings = input.buildings
        .map((x) => String(x).trim())
        .filter(Boolean)
        .slice(0, 50);
      if (buildings.length) out.buildings = buildings;
    }
    return out;
  }

  // ── Credential commands ────────────────────────────────────────────────

  async updateLoginId(
    adminId: string,
    id: string,
    body: { loginId: string; loginEmail?: string; reason?: string },
  ) {
    const loginIdNormalized = normalizeLoginId(body.loginId);
    this.assertGeneratedLoginId(loginIdNormalized);
    const loginEmail = body.loginEmail
      ? normalizeEmail(body.loginEmail)
      : undefined;
    try {
      await this.prisma.$transaction(async (tx) => {
        const org = await tx.b2bOrganization.findUnique({
          where: { id },
          select: { id: true },
        });
        if (!org) throw new NotFoundException('Organization not found.');
        // A new login ID must not read as another organization's internal code.
        const clash = await tx.b2bOrganization.findFirst({
          where: {
            id: { not: id },
            internalCode: internalCodeFor(loginIdNormalized),
          },
          select: { id: true },
        });
        if (clash) throw Object.assign(new Error('clash'), { code: 'P2002' });
        await tx.b2bOrganization.update({
          where: { id },
          data: {
            loginId: loginIdNormalized,
            loginIdNormalized,
            ...(loginEmail
              ? { loginEmail, loginEmailNormalized: loginEmail }
              : {}),
            // Old stage-one challenges die; signed-in members stay signed in.
            credentialVersion: { increment: 1 },
          },
        });
      });
    } catch (err: any) {
      if (err?.code === 'P2002')
        throw new ConflictException({
          field: 'loginId',
          message: 'This login ID is already in use. Generate a new one.',
        });
      throw err;
    }
    void this.audit.log({
      userId: adminId,
      action: 'B2B_LOGIN_ID_CHANGED',
      resourceType: 'B2B_ORGANIZATION',
      resourceId: id,
      details: {
        loginEmailChanged: Boolean(loginEmail),
        reason: body.reason ?? null,
      },
    });
    return this.getSummary(id);
  }

  /**
   * Replace (never read) the organization password. Invalidates outstanding
   * stage-one/OTP challenges and — credential-compromise model — every
   * session of THIS organization only. Pass revokeSessions:false to keep
   * signed-in members working (e.g. routine rotation).
   */
  async resetPassword(
    adminId: string,
    id: string,
    body: { password: string; revokeSessions?: boolean; reason?: string },
  ) {
    const policy = B2bPasswordService.validatePolicy(body.password);
    if (policy)
      throw new BadRequestException({ field: 'password', message: policy });
    const passwordHash = await this.passwords.hashPassword(body.password);
    const revokeSessions = body.revokeSessions !== false;
    const revoked = await this.prisma.$transaction(async (tx) => {
      const org = await tx.b2bOrganization.findUnique({
        where: { id },
        select: { id: true },
      });
      if (!org) throw new NotFoundException('Organization not found.');
      await tx.b2bOrganization.update({
        where: { id },
        data: { passwordHash, credentialVersion: { increment: 1 } },
      });
      await tx.b2bOtpChallenge.updateMany({
        where: { organizationId: id, status: 'ACTIVE' },
        data: { status: 'SUPERSEDED' },
      });
      return revokeSessions
        ? this.sessions.revokeOrganizationInTx(tx, id, 'PASSWORD_RESET')
        : 0;
    });
    void this.audit.log({
      userId: adminId,
      action: 'B2B_PASSWORD_RESET',
      resourceType: 'B2B_ORGANIZATION',
      resourceId: id,
      details: { sessionsRevoked: revoked, reason: body.reason ?? null },
    });
    if (revokeSessions) {
      this.realtime?.disconnectB2bOrganization?.(id);
    }
    return { passwordReset: true, sessionsRevoked: revoked };
  }

  async setStatus(
    adminId: string,
    id: string,
    status: 'SUSPENDED' | 'ACTIVE',
    reason?: string,
  ) {
    const revoked = await this.prisma.$transaction(async (tx) => {
      const org = await tx.b2bOrganization.findUnique({
        where: { id },
        select: { id: true, status: true },
      });
      if (!org) throw new NotFoundException('Organization not found.');
      if (status === 'ACTIVE' && org.status === 'PENDING_ACTIVATION') {
        throw new ConflictException('Organization has not been activated yet.');
      }
      await tx.b2bOrganization.update({
        where: { id },
        data:
          status === 'SUSPENDED'
            ? {
                status,
                suspendedAt: new Date(),
                suspendedReason: reason ?? null,
                credentialVersion: { increment: 1 },
              }
            : { status, suspendedAt: null, suspendedReason: null },
      });
      if (status === 'SUSPENDED') {
        await tx.b2bOtpChallenge.updateMany({
          where: { organizationId: id, status: 'ACTIVE' },
          data: { status: 'SUPERSEDED' },
        });
        return this.sessions.revokeOrganizationInTx(
          tx,
          id,
          'ORGANIZATION_SUSPENDED',
        );
      }
      return 0;
    });
    void this.audit.log({
      userId: adminId,
      action:
        status === 'SUSPENDED'
          ? 'B2B_ORGANIZATION_SUSPENDED'
          : 'B2B_ORGANIZATION_REACTIVATED',
      resourceType: 'B2B_ORGANIZATION',
      resourceId: id,
      details: { sessionsRevoked: revoked, reason: reason ?? null },
    });
    if (status === 'SUSPENDED') {
      this.realtime?.disconnectB2bOrganization?.(id);
    }
    return this.getSummary(id);
  }

  async issueActivationToken(adminId: string, id: string) {
    const token = newOpaqueToken('b2ba');
    const res = await this.prisma.b2bOrganization.updateMany({
      where: { id, status: 'PENDING_ACTIVATION' },
      data: {
        activationTokenDigest: digest('b2b-activation', token),
        activationExpiresAt: new Date(
          Date.now() + ACTIVATION_TTL_SECONDS * 1000,
        ),
      },
    });
    if (res.count !== 1)
      throw new ConflictException(
        'Only a pending organization can receive an activation token.',
      );
    void this.audit.log({
      userId: adminId,
      action: 'B2B_ACTIVATION_TOKEN_ISSUED',
      resourceType: 'B2B_ORGANIZATION',
      resourceId: id,
    });
    return { activationToken: token, expiresInSeconds: ACTIVATION_TTL_SECONDS };
  }

  /**
   * Admin-assisted owner recovery / transfer (the portal's /recovery form is
   * not wired to any API). Either transfer ownership to an existing member,
   * or replace the current owner's verified phone. Revokes the affected
   * members' sessions and challenges.
   */
  async recoverOwner(
    adminId: string,
    id: string,
    body: {
      newOwnerMemberId?: string;
      ownerPhone?: string;
      reason: string;
      verificationReference: string;
    },
  ) {
    if (!body.reason?.trim() || !body.verificationReference?.trim()) {
      throw new BadRequestException(
        'reason and verificationReference are required for owner recovery.',
      );
    }
    if (!body.newOwnerMemberId && !body.ownerPhone) {
      throw new BadRequestException('Provide newOwnerMemberId or ownerPhone.');
    }
    const phone = body.ownerPhone
      ? normalizeIndianMobile(body.ownerPhone)
      : null;
    if (body.ownerPhone && !phone)
      throw new BadRequestException({
        field: 'ownerPhone',
        message: 'Invalid mobile number.',
      });

    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "b2b_organizations" WHERE id = ${id} FOR UPDATE`;
      const org = await tx.b2bOrganization.findUnique({
        where: { id },
        select: {
          id: true,
          ownerMemberId: true,
          branches: { where: { isActive: true }, select: { id: true } },
        },
      });
      if (!org) throw new NotFoundException('Organization not found.');
      const affected = new Set<string>();
      let ownerId = org.ownerMemberId;

      if (
        body.newOwnerMemberId &&
        body.newOwnerMemberId !== org.ownerMemberId
      ) {
        const target = await tx.b2bMember.findFirst({
          where: {
            id: body.newOwnerMemberId,
            organizationId: id,
            status: { in: ['ACTIVE', 'INVITED', 'SUSPENDED'] },
          },
          select: { id: true, roles: true },
        });
        if (!target)
          throw new BadRequestException({
            field: 'newOwnerMemberId',
            message: 'Member not found in this organization.',
          });
        await tx.b2bMember.update({
          where: { id: target.id },
          data: {
            status: 'ACTIVE',
            roles: Array.from(
              new Set([...(target.roles as string[]), 'ADMIN']),
            ) as any,
            authVersion: { increment: 1 },
          },
        });
        await tx.b2bOrganization.update({
          where: { id },
          data: { ownerMemberId: target.id },
        });
        if (org.ownerMemberId) affected.add(org.ownerMemberId);
        affected.add(target.id);
        ownerId = target.id;
      }
      if (!ownerId)
        throw new ConflictException(
          'Organization has no owner; specify newOwnerMemberId.',
        );

      if (phone) {
        await tx.b2bMember.update({
          where: { id: ownerId },
          data: { phone, authVersion: { increment: 1 } },
        });
        affected.add(ownerId);
      }
      // Repair owner access: grant every active branch.
      await tx.b2bMemberBranch.createMany({
        data: org.branches.map((b) => ({
          memberId: ownerId,
          branchId: b.id,
          organizationId: id,
        })),
        skipDuplicates: true,
      });
      let revoked = 0;
      for (const memberId of affected) {
        revoked += await this.sessions.revokeMemberInTx(
          tx,
          memberId,
          'OWNER_RECOVERY',
        );
        await tx.b2bOtpChallenge.updateMany({
          where: { memberId, status: 'ACTIVE' },
          data: { status: 'SUPERSEDED' },
        });
      }
      return {
        ownerMemberId: ownerId,
        affectedMemberIds: Array.from(affected),
        revoked,
        transferred: Boolean(body.newOwnerMemberId),
      };
    });
    if (result.affectedMemberIds.length > 0) {
      this.realtime?.disconnectB2bMembers?.(result.affectedMemberIds);
    }
    void this.audit.log({
      userId: adminId,
      action: 'B2B_OWNER_RECOVERY',
      resourceType: 'B2B_ORGANIZATION',
      resourceId: id,
      details: {
        ownerMemberId: result.ownerMemberId,
        transferred: result.transferred,
        phoneReplaced: Boolean(phone),
        sessionsRevoked: result.revoked,
        reason: body.reason,
        verificationReference: body.verificationReference,
      },
    });
    return {
      ownerMemberId: result.ownerMemberId,
      sessionsRevoked: result.revoked,
    };
  }

  // ── Validation ─────────────────────────────────────────────────────────

  private validateOnboard(input: OnboardInput) {
    const req = (v: any, field: string, max = 160) => {
      const s = String(v ?? '').trim();
      if (!s || s.length > max)
        throw new BadRequestException({
          field,
          message: `${field} is required.`,
        });
      return s;
    };
    const policy = B2bPasswordService.validatePolicy(input.password);
    if (policy)
      throw new BadRequestException({ field: 'password', message: policy });
    const loginIdNormalized = normalizeLoginId(input.loginId);
    this.assertGeneratedLoginId(loginIdNormalized);
    let loginEmail: string | null = null;
    if (input.loginEmail) {
      loginEmail = normalizeEmail(input.loginEmail);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(loginEmail)) {
        throw new BadRequestException({
          field: 'loginEmail',
          message: 'Valid login email is required.',
        });
      }
    }
    const businessType = String(input.businessType ?? 'OTHER').toUpperCase();
    if (!BUSINESS_TYPES.includes(businessType)) {
      throw new BadRequestException({
        field: 'businessType',
        message: 'Unknown business type.',
      });
    }
    if (!input.branch || !input.owner)
      throw new BadRequestException('branch and owner are required.');
    const pinCode = String(input.branch.pinCode ?? '').trim();
    if (!/^\d{6}$/.test(pinCode))
      throw new BadRequestException({
        field: 'branch.pinCode',
        message: 'A 6-digit PIN is required.',
      });
    const ownerPhone = normalizeIndianMobile(input.owner.phone);
    if (!ownerPhone)
      throw new BadRequestException({
        field: 'owner.phone',
        message: 'Valid owner mobile number required.',
      });
    const ownerEmail = normalizeEmail(input.owner.email);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(ownerEmail)) {
      throw new BadRequestException({
        field: 'owner.email',
        message: 'Valid owner email required.',
      });
    }
    const idempotencyKey = input.idempotencyKey
      ? String(input.idempotencyKey).trim().slice(0, 120)
      : undefined;
    const displayName = req(input.displayName, 'displayName');
    const ownerName = req(input.owner.fullName, 'owner.fullName', 120);
    const branchName = req(input.branch.name, 'branch.name');
    return {
      idempotencyKey,
      // Login ID and internal code are one identifier (search by either).
      internalCode: internalCodeFor(loginIdNormalized),
      legalName: displayName,
      displayName,
      businessType,
      loginId: loginIdNormalized,
      loginIdNormalized,
      loginEmail,
      // The owner is the first coordinator; ops can change it later.
      coordinatorName: ownerName,
      coordinatorPhone: ownerPhone,
      requireActivation: Boolean(input.requireActivation),
      branch: {
        name: branchName,
        code: (input.branch.code
          ? String(input.branch.code).trim().toUpperCase()
          : `BR-${pinCode.slice(-3)}-01`
        ).slice(0, 32),
        addressLine: req(input.branch.addressLine, 'branch.addressLine', 300),
        city: req(input.branch.city, 'branch.city', 80),
        state: req(input.branch.state, 'branch.state', 80),
        pinCode,
        buildings:
          Array.isArray(input.branch.buildings) && input.branch.buildings.length
            ? input.branch.buildings
                .map((b) => String(b).trim())
                .filter(Boolean)
                .slice(0, 50)
            : ['Main Building'],
      },
      owner: {
        fullName: ownerName,
        email: ownerEmail,
        phone: ownerPhone,
        identifier: normalizeIdentifier(input.owner.identifier),
      },
    };
  }

  private uniqueField(err: any): string {
    const target = String(err?.meta?.target ?? err?.message ?? '');
    if (target.includes('loginEmail')) return 'loginEmail';
    // internalCode is derived from the login ID, so report it as the ID.
    return 'loginId';
  }
}
