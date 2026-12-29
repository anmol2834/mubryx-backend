import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditLogService } from '../../admin/services/audit-log.service';
import { RedisService } from '../../../infrastructure/redis/redis.service';
import { RealtimeService } from '../../../realtime/services/realtime.service';
import { technicianHasCategorySkill } from '../../../common/utils/skill-match.util';
import { bumpNearbyVersion } from '../../booking/nearby-cache.util';

export interface Recipient {
  technicianId: string;
  technicianUserId: string;
  fullName?: string | null;
  assignmentId: string;
  assignmentVersion: number;
}

type IneligibleReason =
  | 'ORGANIZATION_INACTIVE'
  | 'BRANCH_NOT_FOUND'
  | 'BRANCH_INACTIVE'
  | 'NO_DEDICATED_TECHNICIAN'
  | 'TECHNICIAN_NOT_APPROVED'
  | 'TECHNICIAN_ACCOUNT_INACTIVE'
  | 'TECHNICIAN_NOT_JOB_BASED'
  | 'BRANCH_OUT_OF_AREA'
  | 'TECHNICIAN_SKILL_MISMATCH';

export type RecipientResolution =
  | {
      eligible: true;
      /** Every dedicated technician allowed to receive this branch's work. */
      recipients: Recipient[];
    }
  | {
      eligible: false;
      reason: IneligibleReason;
      /** Always operations: pending admin action, zero technician notifications. */
      action: 'PENDING_ADMIN_ACTION';
    };

export interface TechnicianCandidate {
  id: string;
  fullName: string;
  phone: string;
  currentCity: string | null;
  pinCode: string | null;
  profilePhoto: string | null;
  rating: number | null;
  experienceYears: number | null;
  workforceMode: 'TASK_BASED' | 'JOB_BASED';
  /** Active dedicated assignments across all businesses. */
  activeBusinesses: number;
  /** Only when searching for a specific organization. */
  assignedHere: boolean;
  /** Search relevance (0 when browsing). */
  score: number;
}

const MAX_BATCH = 25;
const SEARCH_RESULT_CAP = 500;

function encodeCursor(v: unknown): string {
  return Buffer.from(JSON.stringify(v)).toString('base64url');
}
function decodeCursor<T>(c?: string): T | null {
  if (!c) return null;
  try {
    return JSON.parse(Buffer.from(c, 'base64url').toString('utf8')) as T;
  } catch {
    throw new BadRequestException('Invalid cursor.');
  }
}

/**
 * Dedicated job-based technicians for B2B work. A business can have several;
 * each assignment is versioned so a queued delivery dies the moment its
 * mapping changes.
 *
 * Integration point (no live B2B inquiry producer exists yet): a future
 * work-order service calls `resolveRecipient({ organizationId, branchId })`
 * with the trusted org/branch from the B2B session, stores each recipient's
 * `assignmentId` + `assignmentVersion` on the queued delivery, and the
 * notification worker calls `isDeliveryStillValid()` immediately before
 * sending. It must never fall back to nearby search, broadcast or OEM
 * engineers. This resolver is deliberately not wired into retail or D2C.
 */
@Injectable()
export class B2bTechnicianService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditLogService,
    @Optional() private readonly redis?: RedisService,
    @Optional() private readonly realtime?: RealtimeService,
  ) {}

  private async emitTechnicianAssignmentChanged(
    technicianIds: string[],
    payload: {
      organizationId?: string;
      workforceMode?: 'TASK_BASED' | 'JOB_BASED';
      reason: 'ASSIGNED' | 'UNASSIGNED' | 'MODE_CHANGED';
    },
  ) {
    const ids = Array.from(new Set(technicianIds.filter(Boolean)));
    if (ids.length === 0) return;

    const profiles = await this.prisma.technicianProfile.findMany({
      where: { id: { in: ids } },
      select: { id: true, userId: true, workforceMode: true },
    });

    if (this.redis) {
      await Promise.allSettled(
        profiles.flatMap((p) => [
          this.redis!.del(`cache:admin:technician:${p.id}`),
          bumpNearbyVersion(this.redis, p.id),
          this.redis!.del(`technician:profile:${p.userId}`),
          this.redis!.del(`technician:p0:${p.userId}`),
          this.redis!.del(`tech:profile:${p.userId}`),
        ]),
      );
      await this.redis.delByPattern('cache:admin:technicians:*').catch(() => null);
    }

    if (this.realtime) {
      const at = new Date().toISOString();
      for (const p of profiles) {
        this.realtime.emitToRooms(
          [`technician:${p.id}`, `technician:${p.userId}`],
          'b2b:job',
          {
            action: 'UPDATED',
            reason: payload.reason,
            organizationId: payload.organizationId,
            workforceMode: payload.workforceMode ?? p.workforceMode,
            at,
          },
        );
      }
    }
  }

  // ── Resolver ──────────────────────────────────────────────────────────

  async resolveRecipient(args: {
    organizationId: string;
    branchId: string;
    categorySlug?: string | null;
    serviceId?: string | null;
  }): Promise<RecipientResolution> {
    const [branch, serviceMeta] = await Promise.all([
      this.prisma.b2bBranch.findFirst({
        where: { id: args.branchId, organizationId: args.organizationId },
        select: {
          isActive: true,
          status: true,
          pinCode: true,
          organization: {
            select: {
              status: true,
              technicianAssignments: {
                where: { status: 'ACTIVE' },
                orderBy: [{ effectiveFrom: 'asc' }, { id: 'asc' }],
                select: {
                  id: true,
                  version: true,
                  coveredPinCodes: true,
                  technician: {
                    select: {
                      id: true,
                      userId: true,
                      fullName: true,
                      onboardingStatus: true,
                      workforceMode: true,
                      user: { select: { isActive: true } },
                      skills: { select: { id: true, slug: true } },
                    },
                  },
                },
              },
            },
          },
        },
      }),
      args.serviceId
        ? this.prisma.service.findUnique({
            where: { id: args.serviceId },
            select: {
              categoryId: true,
              Category: { select: { id: true, slug: true, parentId: true } },
            },
          })
        : Promise.resolve(null),
    ]);
    const pending = (reason: IneligibleReason): RecipientResolution => ({
      eligible: false,
      reason,
      action: 'PENDING_ADMIN_ACTION',
    });
    if (!branch) return pending('BRANCH_NOT_FOUND');
    if (branch.organization.status !== 'ACTIVE')
      return pending('ORGANIZATION_INACTIVE');
    if (!branch.isActive || branch.status !== 'APPROVED')
      return pending('BRANCH_INACTIVE');
    const assignments = branch.organization.technicianAssignments;
    if (assignments.length === 0) return pending('NO_DEDICATED_TECHNICIAN');

    const targetCategoryId = serviceMeta?.categoryId ?? null;
    const targetParentCategoryId = serviceMeta?.Category?.parentId ?? null;
    const targetCategorySlug =
      args.categorySlug?.trim() || serviceMeta?.Category?.slug || null;
    const requireSkill = Boolean(targetCategoryId || targetCategorySlug);

    const recipients: Recipient[] = [];
    let firstReason: IneligibleReason | null = null;
    for (const a of assignments) {
      const t = a.technician;
      const reason: IneligibleReason | null =
        t.onboardingStatus !== 'APPROVED'
          ? 'TECHNICIAN_NOT_APPROVED'
          : !t.user?.isActive
            ? 'TECHNICIAN_ACCOUNT_INACTIVE'
            : t.workforceMode !== 'JOB_BASED'
              ? 'TECHNICIAN_NOT_JOB_BASED'
              : !a.coveredPinCodes.includes(branch.pinCode)
                ? 'BRANCH_OUT_OF_AREA'
                : requireSkill &&
                    !technicianHasCategorySkill(t.skills, {
                      categoryId: targetCategoryId,
                      parentCategoryId: targetParentCategoryId,
                      categorySlug: targetCategorySlug,
                    })
                  ? 'TECHNICIAN_SKILL_MISMATCH'
                  : null;
      if (reason) {
        firstReason ??= reason;
        continue;
      }
      recipients.push({
        technicianId: t.id,
        technicianUserId: t.userId,
        fullName: t.fullName ?? null,
        assignmentId: a.id,
        assignmentVersion: a.version,
      });
    }
    if (recipients.length === 0) return pending(firstReason!);
    return { eligible: true, recipients };
  }

  /**
   * Re-check right before delivering a queued notification: the technician
   * must still be an eligible recipient under the SAME assignment version.
   */
  async isDeliveryStillValid(args: {
    organizationId: string;
    branchId: string;
    technicianId: string;
    assignmentVersion: number;
    categorySlug?: string | null;
    serviceId?: string | null;
  }): Promise<boolean> {
    const now = await this.resolveRecipient(args);
    return (
      now.eligible === true &&
      now.recipients.some(
        (r) =>
          r.technicianId === args.technicianId &&
          r.assignmentVersion === args.assignmentVersion,
      )
    );
  }

  // ── Admin: candidate search ───────────────────────────────────────────

  /**
   * Approved, active technicians for the assignment picker.
   *
   * Browsing (no query): alphabetical, keyset-paginated (stable under
   * concurrent inserts). Searching: every whitespace-separated term must match
   * the name, city, PIN or phone (AND across terms, like a web search engine);
   * matches are ranked by exact > prefix > word-prefix > substring > fuzzy
   * (pg_trgm, tolerates typos such as "rmesh" → "Ramesh"), phone digits match
   * anywhere in the number. Results are capped and offset-paginated.
   */
  async searchCandidates(params: {
    q?: string;
    cursor?: string;
    limit?: number;
    organizationId?: string;
    mode?: 'TASK_BASED' | 'JOB_BASED';
  }): Promise<{
    data: TechnicianCandidate[];
    meta: { nextCursor: string | null; limit: number; query: string };
  }> {
    const limit = Math.min(50, Math.max(1, Number(params.limit) || 20));
    const query = String(params.q ?? '')
      .normalize('NFKC')
      .trim()
      .replace(/\s+/g, ' ')
      .slice(0, 80);
    const terms = Array.from(
      new Set(
        query
          .toLowerCase()
          .split(' ')
          .map((t) => t.replace(/[%_\\]/g, ''))
          .filter(Boolean),
      ),
    ).slice(0, 6);
    const mode =
      params.mode === 'TASK_BASED' || params.mode === 'JOB_BASED'
        ? params.mode
        : null;
    const orgId = params.organizationId ?? null;

    const base = Prisma.sql`
      tp."onboardingStatus" = 'APPROVED'
      AND u."isActive" = true
      AND tp."fullName" IS NOT NULL
      ${mode ? Prisma.sql`AND tp."workforceMode" = ${mode}::"TechnicianWorkforceMode"` : Prisma.empty}`;
    const select = Prisma.sql`
      tp.id, tp."fullName", u.phone, tp."currentCity", tp."pinCode",
      tp."profilePhoto", tp.rating, tp."experienceYears", tp."workforceMode"::text AS "workforceMode",
      (SELECT count(*)::int FROM "b2b_technician_assignments" a
         WHERE a."technicianId" = tp.id AND a.status = 'ACTIVE') AS "activeBusinesses",
      ${
        orgId
          ? Prisma.sql`EXISTS (SELECT 1 FROM "b2b_technician_assignments" a
               WHERE a."technicianId" = tp.id AND a.status = 'ACTIVE'
                 AND a."organizationId" = ${orgId})`
          : Prisma.sql`false`
      } AS "assignedHere"`;

    let rows: any[];
    let nextCursor: string | null = null;

    if (terms.length === 0) {
      const after = decodeCursor<{ n: string; id: string }>(params.cursor);
      rows = await this.prisma.$queryRaw<any[]>`
        SELECT ${select}, 0::float AS score
        FROM "technician_profiles" tp
        JOIN "users" u ON u.id = tp."userId"
        WHERE ${base}
          ${
            after
              ? Prisma.sql`AND (lower(tp."fullName"), tp.id) > (${after.n}, ${after.id})`
              : Prisma.empty
          }
        ORDER BY lower(tp."fullName") ASC, tp.id ASC
        LIMIT ${limit + 1}`;
      if (rows.length > limit) {
        rows = rows.slice(0, limit);
        const last = rows[rows.length - 1];
        nextCursor = encodeCursor({
          n: String(last.fullName).toLowerCase(),
          id: last.id,
        });
      }
    } else {
      const offset = Math.max(
        0,
        Number(decodeCursor<{ o: number }>(params.cursor)?.o) || 0,
      );
      // Typo tolerance like a search engine's "fuzziness: AUTO": a word of the
      // name or city may differ by 1 edit for 3-5 letter terms, 2 for longer.
      // Edit distance (not trigram overlap) keeps "surat" from matching "suresh".
      const fuzzy = (t: string) => {
        if (t.length < 3 || /^\d+$/.test(t)) return Prisma.empty;
        const k = t.length <= 5 ? 1 : 2;
        return Prisma.sql`OR EXISTS (
          SELECT 1 FROM regexp_split_to_table(
            lower(tp."fullName") || ' ' || lower(coalesce(tp."currentCity", '')),
            '[[:space:]]+'
          ) AS w
          WHERE w <> '' AND abs(length(w) - ${t.length}::int) <= ${k}::int
            AND levenshtein_less_equal(w, ${t}, ${k}::int) <= ${k}::int
        )`;
      };
      // Per term: does it match any field, and how well.
      const termMatch = (t: string) => {
        const digits = t.replace(/\D/g, '');
        const isNumeric = digits.length > 0 && digits === t;
        return Prisma.sql`(
          lower(tp."fullName") LIKE ${'%' + t + '%'}
          OR lower(coalesce(tp."currentCity", '')) LIKE ${t + '%'}
          ${fuzzy(t)}
          ${isNumeric && digits.length >= 3 ? Prisma.sql`OR u.phone LIKE ${'%' + digits + '%'}` : Prisma.empty}
          ${isNumeric ? Prisma.sql`OR coalesce(tp."pinCode", '') LIKE ${digits + '%'}` : Prisma.empty}
        )`;
      };
      const termScore = (t: string) => {
        const digits = t.replace(/\D/g, '');
        const isNumeric = digits.length > 0 && digits === t;
        return Prisma.sql`(
          CASE WHEN lower(tp."fullName") = ${t} THEN 120
               WHEN lower(tp."fullName") LIKE ${t + '%'} THEN 90
               WHEN lower(tp."fullName") LIKE ${'% ' + t + '%'} THEN 70
               WHEN lower(tp."fullName") LIKE ${'%' + t + '%'} THEN 45
               ELSE 0 END
          + 40 * word_similarity(${t}, lower(tp."fullName"))
          + CASE WHEN lower(coalesce(tp."currentCity", '')) = ${t} THEN 60
                 WHEN lower(coalesce(tp."currentCity", '')) LIKE ${t + '%'} THEN 40
                 ELSE 20 * similarity(lower(coalesce(tp."currentCity", '')), ${t}) END
          ${
            isNumeric
              ? Prisma.sql`+ CASE WHEN coalesce(tp."pinCode", '') = ${digits} THEN 80
                       WHEN coalesce(tp."pinCode", '') LIKE ${digits + '%'} THEN 50 ELSE 0 END
                 + CASE WHEN ${digits.length >= 3} AND right(u.phone, 10) = right(${digits}, 10) AND length(${digits}) >= 10 THEN 150
                        WHEN ${digits.length >= 3} AND u.phone LIKE ${'%' + digits} THEN 90
                        WHEN ${digits.length >= 3} AND u.phone LIKE ${'%' + digits + '%'} THEN 60 ELSE 0 END`
              : Prisma.empty
          }
        )`;
      };
      const where = Prisma.join(terms.map(termMatch), ' AND ');
      const score = Prisma.join(terms.map(termScore), ' + ');
      const fullPhrase = terms.join(' ');
      rows = await this.prisma.$queryRaw<any[]>`
        SELECT * FROM (
          SELECT ${select},
            (${score}
             + CASE WHEN ${terms.length > 1} AND lower(tp."fullName") LIKE ${fullPhrase + '%'} THEN 60 ELSE 0 END
             + coalesce(tp.rating, 0)
            )::float AS score
          FROM "technician_profiles" tp
          JOIN "users" u ON u.id = tp."userId"
          WHERE ${base} AND ${where}
        ) ranked
        ORDER BY score DESC, lower("fullName") ASC, id ASC
        OFFSET ${offset}
        LIMIT ${limit + 1}`;
      if (rows.length > limit && offset + limit < SEARCH_RESULT_CAP) {
        nextCursor = encodeCursor({ o: offset + limit });
      }
      rows = rows.slice(0, limit);
    }

    return {
      data: rows.map((r) => ({
        id: r.id,
        fullName: r.fullName,
        phone: r.phone,
        currentCity: r.currentCity ?? null,
        pinCode: r.pinCode ?? null,
        profilePhoto: r.profilePhoto ?? null,
        rating: r.rating == null ? null : Number(r.rating),
        experienceYears: r.experienceYears ?? null,
        workforceMode: r.workforceMode,
        activeBusinesses: Number(r.activeBusinesses) || 0,
        assignedHere: Boolean(r.assignedHere),
        score: Math.round(Number(r.score) * 10) / 10,
      })),
      meta: { nextCursor, limit, query },
    };
  }

  // ── Admin: dedicated technicians ─────────────────────────────────────

  /** Validates eligibility; returns the technician row or throws a field error. */
  async assertAssignable(tx: any, technicianId: string) {
    const t = await tx.technicianProfile.findUnique({
      where: { id: technicianId },
      select: {
        id: true,
        fullName: true,
        onboardingStatus: true,
        workforceMode: true,
        user: { select: { isActive: true } },
      },
    });
    const fail = (message: string) =>
      new BadRequestException({
        field: 'technicianIds',
        message,
        details: { technicianId },
      });
    if (!t) throw fail('Technician not found.');
    const name = t.fullName || 'This technician';
    if (t.onboardingStatus !== 'APPROVED')
      throw fail(`${name} is not approved.`);
    if (!t.user?.isActive) throw fail(`${name}'s account is inactive.`);
    if (t.workforceMode !== 'JOB_BASED') {
      throw fail(
        `${name} must be switched to job-based mode before assignment.`,
      );
    }
    return t;
  }

  /**
   * Assign one or more technicians in one transaction. Already-assigned
   * technicians with the same territory are left untouched; a different
   * territory replaces their assignment with a new version.
   */
  async assignTechnicians(
    organizationId: string,
    input: {
      technicianIds: string[];
      pinCodes?: string[];
      switchToJobBased?: boolean;
      reason?: string;
    },
    adminId: string,
  ) {
    const ids = Array.from(
      new Set((input.technicianIds ?? []).map((i) => String(i).trim())),
    )
      .filter(Boolean)
      .sort();
    if (ids.length === 0)
      throw new BadRequestException({
        field: 'technicianIds',
        message: 'Choose at least one technician.',
      });
    if (ids.length > MAX_BATCH)
      throw new BadRequestException({
        field: 'technicianIds',
        message: `Assign at most ${MAX_BATCH} technicians at a time.`,
      });

    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "b2b_organizations" WHERE id = ${organizationId} FOR UPDATE`;
      const org = await tx.b2bOrganization.findUnique({
        where: { id: organizationId },
        select: {
          id: true,
          branches: {
            where: { isActive: true, status: 'APPROVED' },
            select: { pinCode: true },
          },
        },
      });
      if (!org) throw new NotFoundException('Organization not found.');
      const pins = Array.from(
        new Set(
          (input.pinCodes?.length
            ? input.pinCodes
            : org.branches.map((b) => b.pinCode)
          ).map((p) => String(p).trim()),
        ),
      )
        .filter((p) => /^\d{6}$/.test(p))
        .sort();
      if (pins.length === 0) {
        throw new BadRequestException({
          field: 'pinCodes',
          message: 'At least one 6-digit territory PIN is required.',
        });
      }

      const assigned: string[] = [];
      const updated: string[] = [];
      const unchanged: string[] = [];
      const switched: string[] = [];
      let withdrawnOffers = 0;
      let version =
        (
          await tx.b2bTechnicianAssignment.aggregate({
            where: { organizationId },
            _max: { version: true },
          })
        )._max.version ?? 0;

      for (const technicianId of ids) {
        await tx.$queryRaw`SELECT id FROM "technician_profiles" WHERE id = ${technicianId} FOR UPDATE`;
        if (input.switchToJobBased) {
          const sw = await this.switchModeInTx(tx, technicianId, 'JOB_BASED');
          if (sw.changed) {
            switched.push(technicianId);
            withdrawnOffers += sw.withdrawnOffers;
          }
        }
        await this.assertAssignable(tx, technicianId);
        const current = await tx.b2bTechnicianAssignment.findFirst({
          where: { organizationId, technicianId, status: 'ACTIVE' },
          select: { id: true, coveredPinCodes: true },
        });
        if (current) {
          const same =
            JSON.stringify([...current.coveredPinCodes].sort()) ===
            JSON.stringify(pins);
          if (same) {
            unchanged.push(technicianId);
            continue;
          }
          await tx.b2bTechnicianAssignment.update({
            where: { id: current.id },
            data: {
              status: 'ENDED',
              endedAt: new Date(),
              endedByAdminId: adminId,
              endReason: input.reason ?? 'TERRITORY_CHANGED',
            },
          });
          updated.push(technicianId);
        } else {
          assigned.push(technicianId);
        }
        version += 1;
        await tx.b2bTechnicianAssignment.create({
          data: {
            organizationId,
            technicianId,
            status: 'ACTIVE',
            version,
            coveredPinCodes: pins,
            assignedByAdminId: adminId,
            assignReason: input.reason ?? null,
          },
        });
      }
      return { assigned, updated, unchanged, switched, withdrawnOffers, pins };
    });

    const affectedIds = Array.from(
      new Set([...result.assigned, ...result.updated, ...result.switched]),
    );
    if (affectedIds.length > 0) {
      await this.emitTechnicianAssignmentChanged(affectedIds, {
        organizationId,
        workforceMode: 'JOB_BASED',
        reason: 'ASSIGNED',
      });
    }

    void this.audit.log({
      userId: adminId,
      action: 'B2B_DEDICATED_TECHNICIANS_ASSIGNED',
      resourceType: 'B2B_ORGANIZATION',
      resourceId: organizationId,
      details: {
        assigned: result.assigned,
        updated: result.updated,
        switchedToJobBased: result.switched,
        withdrawnOffers: result.withdrawnOffers,
        pinCodes: result.pins,
        reason: input.reason ?? null,
      },
    });
    return {
      assigned: result.assigned,
      updated: result.updated,
      unchanged: result.unchanged,
      switchedToJobBased: result.switched,
      pinCodes: result.pins,
    };
  }

  /**
   * End one technician's assignment. With `releaseToTaskBased`, a technician
   * who no longer serves any business goes back to retail work.
   */
  async unassignTechnician(
    organizationId: string,
    technicianId: string,
    adminId: string,
    opts: { reason?: string; releaseToTaskBased?: boolean } = {},
  ) {
    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "b2b_organizations" WHERE id = ${organizationId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM "technician_profiles" WHERE id = ${technicianId} FOR UPDATE`;
      const current = await tx.b2bTechnicianAssignment.findFirst({
        where: { organizationId, technicianId, status: 'ACTIVE' },
        select: { id: true, version: true },
      });
      if (!current)
        throw new NotFoundException(
          'This technician is not assigned to the business.',
        );
      await tx.b2bTechnicianAssignment.update({
        where: { id: current.id },
        data: {
          status: 'ENDED',
          endedAt: new Date(),
          endedByAdminId: adminId,
          endReason: opts.reason ?? 'REMOVED',
        },
      });
      let released = false;
      if (opts.releaseToTaskBased) {
        const others = await tx.b2bTechnicianAssignment.count({
          where: { technicianId, status: 'ACTIVE' },
        });
        if (others === 0) {
          released = (await this.switchModeInTx(tx, technicianId, 'TASK_BASED'))
            .changed;
        }
      }
      return { assignmentId: current.id, version: current.version, released };
    });
    await this.emitTechnicianAssignmentChanged([technicianId], {
      organizationId,
      workforceMode: result.released ? 'TASK_BASED' : undefined,
      reason: 'UNASSIGNED',
    });
    void this.audit.log({
      userId: adminId,
      action: 'B2B_DEDICATED_TECHNICIAN_REMOVED',
      resourceType: 'B2B_ORGANIZATION',
      resourceId: organizationId,
      details: {
        technicianId,
        assignmentId: result.assignmentId,
        version: result.version,
        releasedToTaskBased: result.released,
        reason: opts.reason ?? null,
      },
    });
    return {
      removed: true,
      assignmentId: result.assignmentId,
      releasedToTaskBased: result.released,
    };
  }

  // ── Admin: workforce mode ────────────────────────────────────────────

  /**
   * TASK_BASED → JOB_BASED withdraws unaccepted retail offers (when offline)
   * in the same transaction.
   * JOB_BASED → TASK_BASED automatically revokes all active dedicated business
   * assignments and cancels pending leave requests so all job-based access &
   * features are immediately removed from the technician dashboard.
   */
  async setWorkforceMode(
    technicianId: string,
    mode: 'TASK_BASED' | 'JOB_BASED',
    adminId: string,
    reason: string,
  ) {
    if (!['TASK_BASED', 'JOB_BASED'].includes(mode))
      throw new BadRequestException('Unknown mode.');
    if (!reason || !String(reason).trim())
      throw new BadRequestException('A reason is required.');
    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "technician_profiles" WHERE id = ${technicianId} FOR UPDATE`;
      return this.switchModeInTx(tx, technicianId, mode, { adminId, reason });
    });
    if (result.changed) {
      await this.emitTechnicianAssignmentChanged([technicianId], {
        workforceMode: mode,
        reason: 'MODE_CHANGED',
      });
      if ((result as any).forceOfflineForSelfie && (result as any).userId) {
        this.realtime?.emitToRooms(
          [`technician:${technicianId}`, `technician:${(result as any).userId}`],
          'technician:status_updated',
          {
            technicianId,
            userId: (result as any).userId,
            isOnline: false,
            reason: 'SELFIE_CHECKIN_REQUIRED',
            updatedAt: new Date().toISOString(),
          },
        );
      }
      void this.audit.log({
        userId: adminId,
        action: 'TECHNICIAN_WORKFORCE_MODE_CHANGED',
        resourceType: 'TECHNICIAN',
        resourceId: technicianId,
        details: {
          from: (result as any).from,
          to: mode,
          version: result.version,
          withdrawnOffers: result.withdrawnOffers,
          endedOrganizationIds: (result as any).endedOrganizationIds ?? [],
          cancelledLeaveCount: (result as any).cancelledLeaveCount ?? 0,
          reason,
        },
      });
    }
    return result;
  }

  /** Caller holds the technician row lock. */
  private async switchModeInTx(
    tx: any,
    technicianId: string,
    mode: 'TASK_BASED' | 'JOB_BASED',
    opts?: { adminId?: string; reason?: string },
  ) {
    const t = await tx.technicianProfile.findUnique({
      where: { id: technicianId },
      select: {
        id: true,
        userId: true,
        isOnline: true,
        workforceMode: true,
        workforceModeVersion: true,
      },
    });
    if (!t) throw new NotFoundException('Technician not found.');
    if (t.workforceMode === mode)
      return {
        changed: false,
        withdrawnOffers: 0,
        endedOrganizationIds: [] as string[],
        cancelledLeaveCount: 0,
        mode,
        version: t.workforceModeVersion,
      };
    let endedOrganizationIds: string[] = [];
    let cancelledLeaveCount = 0;
    if (mode === 'TASK_BASED') {
      // Automatically revoke all active B2B dedicated assignments across every organization.
      const activeAssignments = await tx.b2bTechnicianAssignment.findMany({
        where: { technicianId, status: 'ACTIVE' },
        select: { id: true, organizationId: true },
      });
      if (activeAssignments.length > 0) {
        endedOrganizationIds = Array.from(
          new Set(activeAssignments.map((a: any) => String(a.organizationId))),
        );
        await tx.b2bTechnicianAssignment.updateMany({
          where: { technicianId, status: 'ACTIVE' },
          data: {
            status: 'ENDED',
            endedAt: new Date(),
            endedByAdminId: opts?.adminId ?? 'system',
            endReason: opts?.reason?.trim().slice(0, 300) || 'SWITCHED_TO_TASK_BASED',
          },
        });
      }
      // Cancel any pending job-based leave requests so no stale leave sits awaiting approval.
      if (tx.technicianLeaveRequest?.updateMany) {
        const cancelled = await tx.technicianLeaveRequest.updateMany({
          where: { technicianId, status: 'PENDING' },
          data: {
            status: 'CANCELLED',
            adminNote: 'Auto-cancelled: technician switched to task-based mode.',
          },
        });
        cancelledLeaveCount = cancelled?.count ?? 0;
      }
    }
    let withdrawn = 0;
    let forceOfflineForSelfie = false;
    // Online JOB_BASED engineers remain eligible for nearby retail task-based jobs;
    // only clear unaccepted retail offers if they are currently offline.
    // Also require selfie check-in on today's shift when switching TASK_BASED -> JOB_BASED while online.
    if (mode === 'JOB_BASED') {
      if (t.isOnline) {
        const now = new Date();
        const istNow = new Date(now.getTime() + 330 * 60_000);
        const totalMin = istNow.getUTCHours() * 60 + istNow.getUTCMinutes();
        const todayIst = new Date(
          Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate()),
        );
        const inShiftWindow = totalMin >= 9 * 60 && totalMin < 20 * 60;
        const todayAtt = tx.technicianAttendance?.findUnique
          ? await tx.technicianAttendance.findUnique({
              where: {
                technicianId_attendanceDate: {
                  technicianId,
                  attendanceDate: todayIst,
                },
              },
              select: { status: true, checkInPhotoKey: true },
            })
          : null;
        if (!inShiftWindow || !todayAtt?.checkInPhotoKey || todayAtt?.status === 'ON_LEAVE') {
          forceOfflineForSelfie = true;
        }
      }
      if (!t.isOnline || forceOfflineForSelfie) {
        const res = await tx.bookingDispatch.updateMany({
          where: {
            technicianId,
            status: { in: ['OFFERED', 'VIEWED', 'REJECTED', 'EXPIRED'] },
          },
          data: { status: 'CANCELLED' },
        });
        withdrawn = res.count;
      }
    }
    const updated = await tx.technicianProfile.update({
      where: { id: technicianId },
      data: {
        workforceMode: mode,
        workforceModeVersion: { increment: 1 },
        workforceModeChangedAt: new Date(),
        ...(forceOfflineForSelfie ? { isOnline: false } : {}),
      },
      select: { workforceModeVersion: true },
    });
    return {
      changed: true,
      withdrawnOffers: withdrawn,
      endedOrganizationIds,
      cancelledLeaveCount,
      forceOfflineForSelfie,
      mode,
      version: updated.workforceModeVersion,
      from: t.workforceMode,
      userId: t.userId,
    };
  }
}
