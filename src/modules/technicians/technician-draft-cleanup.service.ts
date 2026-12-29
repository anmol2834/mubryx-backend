import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import {
  STORAGE_PROVIDER,
  StorageProvider,
} from '../../infrastructure/storage/storage.provider';
import { DocumentType, OnboardingStatus } from '../../generated/prisma/client';

/** Unsubmitted DRAFT onboarding records are kept for exactly 30 days. */
export const DRAFT_RETENTION_DAYS = 30;
export const DRAFT_RETENTION_MS = DRAFT_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000; // every 6 hours
const INITIAL_DELAY_MS = 60_000; // 1 min after boot
const CLEANUP_BATCH_SIZE = 100;
const CLEANUP_LOCK_KEY = 'technician:draft-cleanup:lock';
const CLEANUP_LOCK_TTL_SEC = 300;

export interface TechnicianDraftShape {
  id: string;
  userId: string;
  onboardingStatus: OnboardingStatus | string;
  submittedAt?: Date | string | null;
  updatedAt?: Date | string | null;
  fullName?: string | null;
  dateOfBirth?: string | null;
  currentCity?: string | null;
  pinCode?: string | null;
  profilePhoto?: string | null;
  documents?: { type?: string | null; objectKey?: string | null }[] | null;
  skills?: unknown[] | null;
  bankDetails?: {
    accountHolder?: string | null;
    bankName?: string | null;
    branchName?: string | null;
    accountNumber?: string | null;
    ifsc?: string | null;
  } | null;
}

/**
 * Pure check: true ONLY for never-submitted DRAFT profiles untouched for > 30 days.
 * SUBMITTED, UNDER_REVIEW, REJECTED, APPROVED, and SUSPENDED profiles are NEVER expired.
 */
export function isExpiredDraftProfile(
  profile: Pick<TechnicianDraftShape, 'onboardingStatus' | 'submittedAt' | 'updatedAt'> | null | undefined,
  now = Date.now(),
): boolean {
  if (!profile) return false;
  if (profile.onboardingStatus !== OnboardingStatus.DRAFT) return false;
  if (profile.submittedAt != null) return false;
  if (!profile.updatedAt) return false;
  const updatedMs = new Date(profile.updatedAt).getTime();
  if (!Number.isFinite(updatedMs)) return false;
  return now - updatedMs > DRAFT_RETENTION_MS;
}

export function getDraftExpiresAt(
  profile: Pick<TechnicianDraftShape, 'onboardingStatus' | 'submittedAt' | 'updatedAt'> | null | undefined,
): string | null {
  if (!profile || profile.onboardingStatus !== OnboardingStatus.DRAFT || profile.submittedAt != null) {
    return null;
  }
  const updatedMs = profile.updatedAt ? new Date(profile.updatedAt).getTime() : NaN;
  if (!Number.isFinite(updatedMs)) return null;
  return new Date(updatedMs + DRAFT_RETENTION_MS).toISOString();
}

/**
 * Computes the exact app screen where a technician should resume after login/reinstall
 * based on authoritative database state (rather than brittle step enum flags).
 */
export function computeTechnicianResumeStep(
  profile: TechnicianDraftShape | null | undefined,
): string {
  if (!profile) return '/(auth)/onboarding';

  switch (profile.onboardingStatus) {
    case OnboardingStatus.APPROVED:
      return '/(tabs)';
    case OnboardingStatus.SUBMITTED:
    case OnboardingStatus.UNDER_REVIEW:
    case OnboardingStatus.REJECTED:
    case OnboardingStatus.SUSPENDED:
      return '/(auth)/under-review';
    case OnboardingStatus.DRAFT:
    default:
      break;
  }

  // Step 1: Basic Info
  if (
    !profile.fullName?.trim() ||
    !profile.dateOfBirth?.trim() ||
    !profile.currentCity?.trim() ||
    !profile.pinCode?.trim()
  ) {
    return '/(auth)/onboarding';
  }

  // Step 2: Mandatory KYC documents (Aadhaar + PAN)
  const docTypes = new Set((profile.documents || []).map((d) => String(d?.type || '')));
  if (!docTypes.has(DocumentType.AADHAAR) || !docTypes.has(DocumentType.PAN)) {
    return '/(auth)/upload-documents';
  }

  // Step 3: Bank details + passbook / cancelled cheque
  const b = profile.bankDetails;
  const bankComplete = Boolean(
    b &&
      b.accountHolder?.trim() &&
      b.bankName?.trim() &&
      b.branchName?.trim() &&
      b.accountNumber?.trim() &&
      b.accountNumber !== 'REDACTED' &&
      b.ifsc?.trim() &&
      docTypes.has(DocumentType.PASSBOOK),
  );
  if (!bankComplete) {
    return '/(auth)/bank-details';
  }

  // Step 4: Profile photo
  if (!profile.profilePhoto?.trim()) {
    return '/(auth)/profile-photo';
  }

  // Step 5: At least one service skill
  if (!Array.isArray(profile.skills) || profile.skills.length === 0) {
    return '/(auth)/select-skills';
  }

  // Step 6: Optional experience details & final submission
  return '/(auth)/experience-details';
}

function isManagedObjectKey(ref: string | null | undefined): ref is string {
  const clean = String(ref || '').trim();
  if (!clean) return false;
  return !clean.startsWith('http://') && !clean.startsWith('https://');
}

/**
 * Deletes unsubmitted DRAFT TechnicianProfile rows (and their S3 draft objects)
 * older than 30 days. Never touches the shared User row or any non-DRAFT partner,
 * and never deletes profiles that have any operational history.
 */
@Injectable()
export class TechnicianDraftCleanupService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(TechnicianDraftCleanupService.name);
  private initialTimer: ReturnType<typeof setTimeout> | null = null;
  private intervalTimer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    @Inject(STORAGE_PROVIDER) private readonly storageProvider: StorageProvider,
  ) {}

  onApplicationBootstrap(): void {
    if (
      process.env.NODE_ENV === 'test' ||
      process.env.DRAFT_CLEANUP === 'off'
    ) {
      return;
    }
    this.initialTimer = setTimeout(() => {
      void this.cleanupExpiredDrafts();
    }, INITIAL_DELAY_MS);
    this.initialTimer.unref?.();

    this.intervalTimer = setInterval(() => {
      void this.cleanupExpiredDrafts();
    }, CLEANUP_INTERVAL_MS);
    this.intervalTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.initialTimer) clearTimeout(this.initialTimer);
    if (this.intervalTimer) clearInterval(this.intervalTimer);
    this.initialTimer = null;
    this.intervalTimer = null;
  }

  /**
   * Conditionally deletes a single expired DRAFT profile FIRST inside DB
   * (so a concurrent submission wins safely), then removes its S3 draft files
   * and invalidates Redis caches.
   */
  async purgeExpiredDraft(
    profile: TechnicianDraftShape,
    cutoffDate: Date = new Date(Date.now() - DRAFT_RETENTION_MS),
  ): Promise<boolean> {
    if (!isExpiredDraftProfile(profile, cutoffDate.getTime() + DRAFT_RETENTION_MS)) {
      return false;
    }

    const deleted = await this.prisma.$transaction(async (tx) => {
      // Check if an empty wallet exists (ON DELETE RESTRICT in Postgres).
      // Only remove the draft if wallet has zero balance and zero transactions.
      const wallet = await tx.technicianWallet.findUnique({
        where: { technicianId: profile.id },
        select: {
          id: true,
          availableBalance: true,
          _count: { select: { transactions: true } },
        },
      });
      if (wallet && (wallet.availableBalance !== 0 || wallet._count.transactions > 0)) {
        return { count: 0 };
      }

      // Guard the parent row first inside the transaction by checking it still matches
      // the expired DRAFT predicate before removing the empty wallet.
      const stillExpired = await tx.technicianProfile.findFirst({
        where: {
          id: profile.id,
          onboardingStatus: OnboardingStatus.DRAFT,
          submittedAt: null,
          updatedAt: { lt: cutoffDate },
          bookings: { none: {} },
          dispatches: { none: {} },
          bookingItems: { none: {} },
          reviews: { none: {} },
          b2bAssignments: { none: {} },
          b2bJobs: { none: {} },
          b2bJobParts: { none: {} },
          bookingSpareParts: { none: {} },
          b2bJobRemarks: { none: {} },
          b2bJobPhotos: { none: {} },
          attendances: { none: {} },
          leaveRequests: { none: {} },
        },
        select: { id: true },
      });
      if (!stillExpired) {
        return { count: 0 };
      }

      if (wallet) {
        const wDel = await tx.technicianWallet.deleteMany({
          where: {
            id: wallet.id,
            technicianId: profile.id,
            availableBalance: 0,
            transactions: { none: {} },
          },
        });
        if (wDel.count !== 1) {
          return { count: 0 };
        }
      }

      const pDel = await tx.technicianProfile.deleteMany({
        where: {
          id: profile.id,
          onboardingStatus: OnboardingStatus.DRAFT,
          submittedAt: null,
          updatedAt: { lt: cutoffDate },
          bookings: { none: {} },
          dispatches: { none: {} },
          bookingItems: { none: {} },
          reviews: { none: {} },
          b2bAssignments: { none: {} },
          b2bJobs: { none: {} },
          b2bJobParts: { none: {} },
          bookingSpareParts: { none: {} },
          b2bJobRemarks: { none: {} },
          b2bJobPhotos: { none: {} },
          attendances: { none: {} },
          leaveRequests: { none: {} },
        },
      });
      if (pDel.count !== 1 && wallet) {
        // Throw to roll back the wallet deletion so profile never ends up without a wallet.
        throw new Error('DRAFT_CONCURRENT_MODIFICATION');
      }
      return pDel;
    }).catch((err: any) => {
      if (err?.message === 'DRAFT_CONCURRENT_MODIFICATION') {
        return { count: 0 };
      }
      throw err;
    });

    if (deleted.count !== 1) {
      return false;
    }

    const keysToDelete = new Set<string>();
    for (const doc of profile.documents || []) {
      if (isManagedObjectKey(doc?.objectKey)) {
        keysToDelete.add(doc.objectKey);
      }
    }
    if (isManagedObjectKey(profile.profilePhoto)) {
      keysToDelete.add(profile.profilePhoto);
    }

    await Promise.allSettled(
      Array.from(keysToDelete).map((key) => this.storageProvider.delete(key)),
    );

    await Promise.allSettled([
      this.redis.del(`technician:profile:${profile.userId}`),
      this.redis.del(`technician:p0:${profile.userId}`),
      this.redis.del(`tech:profile:${profile.userId}`),
      this.redis.del(`cache:admin:technician:${profile.id}`),
      this.redis.delByPattern('cache:admin:technicians:*'),
      this.redis.delByPattern('cache:admin:documents:*'),
    ]);

    return true;
  }

  async cleanupExpiredDrafts(now = Date.now()): Promise<{ deleted: number }> {
    if (this.running) return { deleted: 0 };
    this.running = true;
    const lockToken = `${process.pid}-${now}-${Math.random().toString(36).slice(2, 10)}`;
    let acquired = false;
    let deletedCount = 0;

    try {
      acquired = await this.redis.tryAcquireLock(
        CLEANUP_LOCK_KEY,
        lockToken,
        CLEANUP_LOCK_TTL_SEC,
      );
      if (!acquired) return { deleted: 0 };

      const cutoffDate = new Date(now - DRAFT_RETENTION_MS);
      const candidates = await this.prisma.technicianProfile.findMany({
        where: {
          onboardingStatus: OnboardingStatus.DRAFT,
          submittedAt: null,
          updatedAt: { lt: cutoffDate },
          bookings: { none: {} },
          dispatches: { none: {} },
          bookingItems: { none: {} },
          reviews: { none: {} },
          b2bAssignments: { none: {} },
          b2bJobs: { none: {} },
          b2bJobParts: { none: {} },
          bookingSpareParts: { none: {} },
          b2bJobRemarks: { none: {} },
          b2bJobPhotos: { none: {} },
          attendances: { none: {} },
          leaveRequests: { none: {} },
        },
        select: {
          id: true,
          userId: true,
          onboardingStatus: true,
          submittedAt: true,
          updatedAt: true,
          profilePhoto: true,
          documents: { select: { type: true, objectKey: true } },
        },
        orderBy: { updatedAt: 'asc' },
        take: CLEANUP_BATCH_SIZE,
      });

      for (const candidate of candidates) {
        const purged = await this.purgeExpiredDraft(candidate, cutoffDate);
        if (purged) deletedCount += 1;
      }

      if (deletedCount > 0) {
        this.logger.log(
          `[DraftCleanup] Purged ${deletedCount} expired technician onboarding draft(s) older than ${DRAFT_RETENTION_DAYS} days`,
        );
      }
    } catch (err: unknown) {
      this.logger.warn(
        `[DraftCleanup] Sweep failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      if (acquired) {
        await (typeof (this.redis as any).releaseLock === 'function'
          ? (this.redis as any).releaseLock(CLEANUP_LOCK_KEY, lockToken)
          : this.redis.del(CLEANUP_LOCK_KEY)
        ).catch(() => undefined);
      }
      this.running = false;
    }

    return { deleted: deletedCount };
  }
}
