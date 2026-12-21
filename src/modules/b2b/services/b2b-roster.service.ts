import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditLogService } from '../../admin/services/audit-log.service';
import { RealtimeService } from '../../../realtime/services/realtime.service';
import { B2bActor } from '../b2b.decorators';
import { B2bSessionService } from './b2b-session.service';
import {
  normalizeEmail,
  normalizeIdentifier,
  normalizeIndianMobile,
} from '../b2b-crypto.util';
import {
  BRANCH_DTO_SELECT,
  MEMBER_DTO_SELECT,
  ORG_DTO_SELECT,
  toBranchDto,
  toCapabilities,
  toMemberDto,
  toOrganizationDto,
} from '../b2b.mappers';

const ROLE_VALUES = [
  'MEMBER',
  'COORDINATOR',
  'BILLING_CONTACT',
  'ADMIN',
] as const;
type Role = (typeof ROLE_VALUES)[number];
const STATUS_VALUES = ['ACTIVE', 'INVITED', 'SUSPENDED'] as const;

export interface MemberWriteInput {
  fullName: string;
  email: string;
  phone?: string;
  roles: string[];
  branchIds: string[];
  identifier?: string;
  designation?: string;
  inviteStatus?: string;
}

/**
 * Organization roster. Reads: owner + delegated org ADMIN. Writes: the
 * designated owner only — a role array can never confer owner authority,
 * ownership or platform privileges.
 */
@Injectable()
export class B2bRosterService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: B2bSessionService,
    private readonly audit: AuditLogService,
    @Optional() private readonly realtime?: RealtimeService,
  ) {}

  // ── Reads ───────────────────────────────────────────────────────────────

  /**
   * Server-authoritative snapshot of the signed-in member, for the portal to
   * rehydrate after a reload instead of trusting sessionStorage. Same DTOs as
   * POST /b2b/auth/verify plus explicit capabilities and session deadlines.
   */
  async getSessionSnapshot(actor: B2bActor) {
    const [org, member, branches, session] = await Promise.all([
      this.prisma.b2bOrganization.findUnique({
        where: { id: actor.organizationId },
        select: ORG_DTO_SELECT,
      }),
      this.prisma.b2bMember.findUnique({
        where: { id: actor.memberId },
        select: MEMBER_DTO_SELECT,
      }),
      this.prisma.b2bBranch.findMany({
        where: {
          organizationId: actor.organizationId,
          isActive: true,
          id: { in: actor.branchIds },
        },
        select: BRANCH_DTO_SELECT,
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.b2bSession.findUnique({
        where: { id: actor.sessionId },
        select: { absoluteExpiresAt: true, idleExpiresAt: true },
      }),
    ]);
    const capabilities = toCapabilities(actor);
    return {
      accessToken: `b2bref_${actor.sessionId}`,
      organization: toOrganizationDto(org),
      member: toMemberDto(member, org?.ownerMemberId),
      branches: branches.map(toBranchDto),
      activeBranchId: branches[0]?.id ?? null,
      capabilities,
      session: {
        absoluteExpiresAt: session?.absoluteExpiresAt ?? null,
        idleExpiresAt: session?.idleExpiresAt ?? null,
      },
    };
  }

  async listBranches(actor: B2bActor) {
    const branches = await this.prisma.b2bBranch.findMany({
      where: {
        organizationId: actor.organizationId,
        isActive: true,
        id: { in: actor.branchIds },
      },
      select: BRANCH_DTO_SELECT,
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
    return branches.map(toBranchDto);
  }

  /**
   * Every branch of the organization for the admin console, including
   * requests still in review (inactive, uncovered until approved) and
   * rejected ones with Mubryx's reason.
   */
  async listOrgBranches(actor: B2bActor) {
    this.assertCanReadRoster(actor);
    const branches = await this.prisma.b2bBranch.findMany({
      where: { organizationId: actor.organizationId },
      select: BRANCH_DTO_SELECT,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return branches.map(toBranchDto);
  }

  async listMembers(actor: B2bActor) {
    this.assertCanReadRoster(actor);
    const [org, members] = await Promise.all([
      this.prisma.b2bOrganization.findUnique({
        where: { id: actor.organizationId },
        select: { ownerMemberId: true },
      }),
      this.prisma.b2bMember.findMany({
        where: {
          organizationId: actor.organizationId,
          status: { not: 'REMOVED' },
        },
        select: MEMBER_DTO_SELECT,
        orderBy: [{ fullName: 'asc' }, { id: 'asc' }],
      }),
    ]);
    return members.map((m) => toMemberDto(m, org?.ownerMemberId));
  }

  // ── Writes (owner only) ────────────────────────────────────────────────

  async createMember(actor: B2bActor, input: MemberWriteInput) {
    this.assertOwner(actor);
    const v = this.validate(input, { requirePhone: true });
    const org = await this.prisma.b2bOrganization.findUnique({
      where: { id: actor.organizationId },
      select: { ownerMemberId: true },
    });
    try {
      const created = await this.prisma.$transaction(async (tx) => {
        await this.assertBranchesInOrg(tx, actor.organizationId, v.branchIds);
        const member = await tx.b2bMember.create({
          data: {
            organizationId: actor.organizationId,
            fullName: v.fullName,
            email: v.email,
            emailNormalized: v.email,
            identifier: v.identifier,
            identifierNormalized: v.identifier,
            designation: v.designation,
            phone: v.phone!,
            roles: v.roles as any,
            status: (v.status ?? 'ACTIVE') as any,
            createdByMemberId: actor.memberId,
          },
          select: { id: true },
        });
        await tx.b2bMemberBranch.createMany({
          data: v.branchIds.map((branchId) => ({
            memberId: member.id,
            branchId,
            organizationId: actor.organizationId,
          })),
        });
        return tx.b2bMember.findUniqueOrThrow({
          where: { id: member.id },
          select: MEMBER_DTO_SELECT,
        });
      });
      void this.audit.log({
        action: 'B2B_MEMBER_CREATED',
        resourceType: 'B2B_MEMBER',
        resourceId: created.id,
        details: {
          organizationId: actor.organizationId,
          actorMemberId: actor.memberId,
          roles: v.roles,
          branchIds: v.branchIds,
        },
      });
      this.realtime?.emitB2bMemberToPortal?.({
        organizationId: actor.organizationId,
        memberId: created.id,
        action: 'MEMBER_CREATED',
      });
      return toMemberDto(created, org?.ownerMemberId);
    } catch (err) {
      throw this.mapUniqueViolation(err);
    }
  }

  async updateMember(
    actor: B2bActor,
    memberId: string,
    input: MemberWriteInput,
  ) {
    this.assertOwner(actor);
    const v = this.validate(input, { requirePhone: false });

    try {
      const result = await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "b2b_members" WHERE id = ${memberId} FOR UPDATE`;
        const org = await tx.b2bOrganization.findUnique({
          where: { id: actor.organizationId },
          select: { ownerMemberId: true },
        });
        const current = await tx.b2bMember.findFirst({
          where: {
            id: memberId,
            organizationId: actor.organizationId,
            status: { not: 'REMOVED' },
          },
          select: {
            id: true,
            phone: true,
            roles: true,
            status: true,
            branchGrants: {
              select: { branchId: true, branch: { select: { isActive: true } } },
            },
          },
        });
        if (!current) throw new NotFoundException('Member not found.');
        const isOwnerTarget = org?.ownerMemberId === current.id;

        const nextPhone = v.phone ?? current.phone; // omitted phone is preserved
        const nextStatus = v.status ?? current.status;
        const currentBranchIds = current.branchGrants
          .filter((g) => g.branch?.isActive !== false)
          .map((g) => g.branchId)
          .sort();
        const nextBranchIds = [...v.branchIds].sort();

        if (isOwnerTarget) {
          // Sole-owner protection: ordinary CRUD may edit display fields only.
          const rolesChanged = !v.roles.includes('ADMIN');
          if (
            nextPhone !== current.phone ||
            nextStatus !== 'ACTIVE' ||
            rolesChanged ||
            JSON.stringify(currentBranchIds) !== JSON.stringify(nextBranchIds)
          ) {
            throw new ForbiddenException(
              'The organization owner’s phone, role, status and branches are managed by Mubryx support.',
            );
          }
        }

        await this.assertBranchesInOrg(tx, actor.organizationId, v.branchIds);

        const storedRoles = isOwnerTarget
          ? Array.from(new Set([...v.roles, 'ADMIN']))
          : v.roles;
        const hasRemovedBranch = currentBranchIds.some(
          (id) => !nextBranchIds.includes(id),
        );
        const sensitive =
          nextPhone !== current.phone ||
          nextStatus !== current.status ||
          hasRemovedBranch ||
          JSON.stringify([...current.roles].sort()) !==
            JSON.stringify([...storedRoles].sort());

        const updated = await tx.b2bMember.update({
          where: { id: current.id },
          data: {
            fullName: v.fullName,
            email: v.email,
            emailNormalized: v.email,
            identifier: v.identifier ?? undefined,
            identifierNormalized: v.identifier ?? undefined,
            designation: v.designation ?? undefined,
            phone: nextPhone,
            roles: storedRoles as any,
            status: nextStatus as any,
            ...(sensitive ? { authVersion: { increment: 1 } } : {}),
          },
          select: { id: true },
        });

        // Replace branch grants (validated above, tenant FKs enforce org).
        const toRemove = currentBranchIds.filter(
          (id) => !nextBranchIds.includes(id),
        );
        const toAdd = nextBranchIds.filter(
          (id) => !currentBranchIds.includes(id),
        );
        if (toRemove.length) {
          await tx.b2bMemberBranch.deleteMany({
            where: { memberId: current.id, branchId: { in: toRemove } },
          });
        }
        if (toAdd.length) {
          await tx.b2bMemberBranch.createMany({
            data: toAdd.map((branchId) => ({
              memberId: current.id,
              branchId,
              organizationId: actor.organizationId,
            })),
          });
        }

        let revoked = 0;
        if (sensitive) {
          revoked = await this.sessions.revokeMemberInTx(
            tx,
            current.id,
            'MEMBER_SENSITIVE_CHANGE',
          );
          await tx.b2bOtpChallenge.updateMany({
            where: { memberId: current.id, status: 'ACTIVE' },
            data: { status: 'SUPERSEDED' },
          });
        }
        const fresh = await tx.b2bMember.findUnique({
          where: { id: updated.id },
          select: MEMBER_DTO_SELECT,
        });
        return { fresh, ownerMemberId: org?.ownerMemberId, sensitive, revoked };
      });
      void this.audit.log({
        action: 'B2B_MEMBER_UPDATED',
        resourceType: 'B2B_MEMBER',
        resourceId: memberId,
        details: {
          organizationId: actor.organizationId,
          actorMemberId: actor.memberId,
          sensitiveChange: result.sensitive,
          sessionsRevoked: result.revoked,
          phoneChanged: Boolean(input.phone),
        },
      });
      if (result.sensitive) {
        this.realtime?.disconnectB2bMembers?.([memberId]);
      }
      this.realtime?.emitB2bMemberToPortal?.({
        organizationId: actor.organizationId,
        memberId,
        action: 'MEMBER_UPDATED',
      });
      return toMemberDto(result.fresh, result.ownerMemberId);
    } catch (err) {
      throw this.mapUniqueViolation(err);
    }
  }

  async removeMember(actor: B2bActor, memberId: string) {
    this.assertOwner(actor);
    const revoked = await this.prisma.$transaction(async (tx) => {
      const org = await tx.b2bOrganization.findUnique({
        where: { id: actor.organizationId },
        select: { ownerMemberId: true },
      });
      const current = await tx.b2bMember.findFirst({
        where: {
          id: memberId,
          organizationId: actor.organizationId,
          status: { not: 'REMOVED' },
        },
        select: { id: true },
      });
      if (!current) throw new NotFoundException('Member not found.');
      if (org?.ownerMemberId === current.id) {
        throw new ForbiddenException(
          'The organization owner cannot be removed. Contact Mubryx support to transfer ownership.',
        );
      }
      // Soft removal keeps the row for attribution; access ends now.
      await tx.b2bMember.update({
        where: { id: current.id },
        data: {
          status: 'REMOVED',
          removedAt: new Date(),
          removedByMemberId: actor.memberId,
          authVersion: { increment: 1 },
        },
      });
      await tx.b2bMemberBranch.deleteMany({ where: { memberId: current.id } });
      await tx.b2bOtpChallenge.updateMany({
        where: { memberId: current.id, status: 'ACTIVE' },
        data: { status: 'SUPERSEDED' },
      });
      return this.sessions.revokeMemberInTx(tx, current.id, 'MEMBER_REMOVED');
    });
    void this.audit.log({
      action: 'B2B_MEMBER_REMOVED',
      resourceType: 'B2B_MEMBER',
      resourceId: memberId,
      details: {
        organizationId: actor.organizationId,
        actorMemberId: actor.memberId,
        sessionsRevoked: revoked,
      },
    });
    this.realtime?.disconnectB2bMembers?.([memberId]);
    this.realtime?.emitB2bMemberToPortal?.({
      organizationId: actor.organizationId,
      memberId,
      action: 'MEMBER_REMOVED',
    });
    return { removed: true, id: memberId };
  }

  // ── Branch requests (owner only, reviewed by Mubryx) ─────────────────

  /**
   * The owner asks for a new branch. It is created IN_REVIEW: inactive,
   * uncovered and without member grants until a Mubryx admin approves it.
   */
  async requestBranch(
    actor: B2bActor,
    input: {
      name: string;
      addressLine: string;
      city: string;
      state: string;
      pinCode: string;
      buildings?: string[];
    },
  ) {
    if (!actor.isOwner) {
      throw new ForbiddenException(
        'Only the organization owner can request a branch.',
      );
    }
    const clean = (v: unknown, max: number) =>
      String(v ?? '')
        .trim()
        .replace(/\s+/g, ' ')
        .slice(0, max);
    const pinCode = clean(input.pinCode, 6);
    if (!/^\d{6}$/.test(pinCode)) {
      throw new BadRequestException({
        field: 'pinCode',
        message: 'Enter a valid 6-digit PIN code.',
      });
    }
    const buildings = (input.buildings ?? [])
      .map((b) => clean(b, 80))
      .filter(Boolean)
      .slice(0, 50);
    const created = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "b2b_organizations" WHERE id = ${actor.organizationId} FOR UPDATE`;
      const open = await tx.b2bBranch.count({
        where: { organizationId: actor.organizationId, status: 'IN_REVIEW' },
      });
      if (open >= 10) {
        throw new ConflictException(
          'You already have 10 branch requests waiting for verification.',
        );
      }
      const seq = await tx.b2bBranch.count({
        where: { organizationId: actor.organizationId },
      });
      return tx.b2bBranch.create({
        data: {
          organizationId: actor.organizationId,
          name: clean(input.name, 160),
          code: `BR-${pinCode.slice(-3)}-${String(seq + 1).padStart(2, '0')}${Date.now().toString(36).slice(-2).toUpperCase()}`,
          addressLine: clean(input.addressLine, 300),
          city: clean(input.city, 80),
          state: clean(input.state, 80),
          pinCode,
          buildings: buildings.length ? buildings : ['Main Building'],
          isActive: false,
          isPinCovered: false,
          status: 'IN_REVIEW',
          requestedByMemberId: actor.memberId,
        },
        select: BRANCH_DTO_SELECT,
      });
    });
    void this.audit.log({
      action: 'B2B_BRANCH_REQUESTED',
      resourceType: 'B2B_ORGANIZATION',
      resourceId: actor.organizationId,
      details: {
        branchId: created.id,
        pinCode,
        requestedByMemberId: actor.memberId,
      },
    });
    this.realtime?.emitB2bBranchToPortal?.({
      organizationId: actor.organizationId,
      branchId: created.id,
      action: 'BRANCH_REQUESTED',
    });
    return toBranchDto(created);
  }

  /** Withdraw a request that Mubryx has not reviewed yet. */
  async withdrawBranchRequest(actor: B2bActor, branchId: string) {
    if (!actor.isOwner) {
      throw new ForbiddenException(
        'Only the organization owner can withdraw a branch request.',
      );
    }
    const res = await this.prisma.b2bBranch.deleteMany({
      where: {
        id: branchId,
        organizationId: actor.organizationId,
        status: 'IN_REVIEW',
      },
    });
    if (res.count === 0) {
      throw new NotFoundException(
        'No branch request waiting for verification was found.',
      );
    }
    this.realtime?.emitB2bBranchToPortal?.({
      organizationId: actor.organizationId,
      branchId,
      action: 'BRANCH_WITHDRAWN',
    });
    return { withdrawn: true, id: branchId };
  }

  // ── Authorization helpers ──────────────────────────────────────────────

  private assertCanReadRoster(actor: B2bActor) {
    if (!actor.isOwner && !actor.roles.includes('ADMIN')) {
      throw new ForbiddenException(
        'Only organization admins can view the roster.',
      );
    }
  }

  private assertOwner(actor: B2bActor) {
    if (!actor.isOwner) {
      throw new ForbiddenException(
        'Only the organization owner can manage members.',
      );
    }
  }

  private async assertBranchesInOrg(
    tx: any,
    organizationId: string,
    branchIds: string[],
  ) {
    const found = await tx.b2bBranch.findMany({
      where: { id: { in: branchIds }, organizationId },
      select: { id: true, isActive: true, status: true },
    });
    if (found.length !== branchIds.length) {
      throw new ForbiddenException(
        'One or more branches do not belong to your organization.',
      );
    }
    if (found.some((b: any) => b.status !== 'APPROVED')) {
      throw new ConflictException({
        field: 'branchIds',
        message:
          'Members can only be added to verified branches. This branch is waiting for Mubryx verification.',
      });
    }
    if (found.some((b: any) => !b.isActive)) {
      throw new ConflictException({
        field: 'branchIds',
        message: 'One or more branches are inactive.',
      });
    }
  }

  private validate(input: MemberWriteInput, opts: { requirePhone: boolean }) {
    const fullName = String(input.fullName ?? '').trim();
    if (!fullName || fullName.length > 120)
      throw new BadRequestException('Full name is required.');
    const email = normalizeEmail(input.email);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      throw new BadRequestException('Enter a valid Email ID.');
    }
    let phone: string | undefined;
    const rawPhone = String(input.phone ?? '').trim();
    if (rawPhone) {
      const p = normalizeIndianMobile(rawPhone);
      if (!p)
        throw new BadRequestException(
          'Enter a valid 10-digit mobile number for OTP.',
        );
      phone = p;
    } else if (opts.requirePhone) {
      throw new BadRequestException(
        'Enter a valid 10-digit mobile number for OTP.',
      );
    }
    const roles = Array.from(
      new Set((input.roles ?? []).map((r) => String(r).toUpperCase())),
    );
    if (roles.length === 0) roles.push('MEMBER');
    if (roles.some((r) => !(ROLE_VALUES as readonly string[]).includes(r))) {
      throw new BadRequestException('Unknown role.');
    }
    const branchIds = Array.from(
      new Set((input.branchIds ?? []).map(String)),
    ).filter(Boolean);
    if (branchIds.length === 0)
      throw new BadRequestException('Select at least one branch.');
    // Screen contract: an ordinary member has one fixed branch; an
    // organization admin may hold several.
    if (!roles.includes('ADMIN') && branchIds.length !== 1) {
      throw new BadRequestException(
        'A member must be assigned to exactly one branch.',
      );
    }
    let status: string | undefined;
    if (input.inviteStatus !== undefined) {
      status = String(input.inviteStatus).toUpperCase();
      if (!(STATUS_VALUES as readonly string[]).includes(status)) {
        throw new BadRequestException('Unknown invite status.');
      }
    }
    return {
      fullName,
      email,
      phone,
      roles: roles as Role[],
      branchIds,
      identifier: normalizeIdentifier(input.identifier),
      designation: input.designation
        ? String(input.designation).trim().slice(0, 120)
        : null,
      status,
    };
  }

  private mapUniqueViolation(err: any) {
    if (err?.code === 'P2002' || /unique/i.test(String(err?.message))) {
      return new ConflictException(
        'A member with this phone, email or member ID already exists in your organization.',
      );
    }
    return err;
  }
}
