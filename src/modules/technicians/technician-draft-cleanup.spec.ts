import {
  DRAFT_RETENTION_MS,
  TechnicianDraftCleanupService,
  computeTechnicianResumeStep,
  getDraftExpiresAt,
  isExpiredDraftProfile,
} from './technician-draft-cleanup.service';
import { DocumentType, OnboardingStatus } from '../../generated/prisma/client';

describe('technician onboarding draft retention & resume', () => {
  const baseCompleteDraft = {
    id: 'tp_1',
    userId: 'u_1',
    onboardingStatus: OnboardingStatus.DRAFT,
    submittedAt: null,
    updatedAt: new Date(),
    fullName: 'Aarav Sharma',
    dateOfBirth: '10/05/1995',
    currentCity: 'Ahmedabad',
    pinCode: '380001',
    profilePhoto: 'technicians/tp_1/photo_123.jpg',
    documents: [
      { type: DocumentType.AADHAAR, objectKey: 'technicians/tp_1/documents/aadhaar.jpg' },
      { type: DocumentType.PAN, objectKey: 'technicians/tp_1/documents/pan.jpg' },
      { type: DocumentType.PASSBOOK, objectKey: 'technicians/tp_1/documents/passbook.jpg' },
    ],
    bankDetails: {
      accountHolder: 'Aarav Sharma',
      bankName: 'HDFC Bank',
      branchName: 'Navrangpura',
      accountNumber: '123456789012',
      ifsc: 'HDFC0001234',
    },
    skills: [{ id: 'cat_1' }],
  };

  function makePrismaMock({
    wallet = { id: 'w_1', availableBalance: 0, _count: { transactions: 0 } },
    stillExpired = { id: 'tp_1' },
    walletDeleteCount = 1,
    profileDeleteCount = 1,
  }: {
    wallet?: any;
    stillExpired?: any;
    walletDeleteCount?: number;
    profileDeleteCount?: number;
  } = {}) {
    const tx = {
      technicianWallet: {
        findUnique: jest.fn().mockResolvedValue(wallet),
        deleteMany: jest.fn().mockResolvedValue({ count: walletDeleteCount }),
      },
      technicianProfile: {
        findFirst: jest.fn().mockResolvedValue(stillExpired),
        deleteMany: jest.fn().mockResolvedValue({ count: profileDeleteCount }),
      },
    };
    return {
      $transaction: jest.fn((fn: any) => fn(tx)),
      tx,
    };
  }

  describe('computeTechnicianResumeStep', () => {
    it('routes APPROVED directly to dashboard /(tabs)', () => {
      expect(
        computeTechnicianResumeStep({
          ...baseCompleteDraft,
          onboardingStatus: OnboardingStatus.APPROVED,
        }),
      ).toBe('/(tabs)');
    });

    it('routes SUBMITTED/UNDER_REVIEW/REJECTED/SUSPENDED to under-review', () => {
      for (const status of [
        OnboardingStatus.SUBMITTED,
        OnboardingStatus.UNDER_REVIEW,
        OnboardingStatus.REJECTED,
        OnboardingStatus.SUSPENDED,
      ]) {
        expect(
          computeTechnicianResumeStep({ ...baseCompleteDraft, onboardingStatus: status }),
        ).toBe('/(auth)/under-review');
      }
    });

    it('walks draft steps sequentially from first incomplete requirement', () => {
      expect(
        computeTechnicianResumeStep({ ...baseCompleteDraft, pinCode: '' }),
      ).toBe('/(auth)/onboarding');

      expect(
        computeTechnicianResumeStep({
          ...baseCompleteDraft,
          documents: [{ type: DocumentType.AADHAAR }],
        }),
      ).toBe('/(auth)/upload-documents');

      expect(
        computeTechnicianResumeStep({
          ...baseCompleteDraft,
          bankDetails: { ...baseCompleteDraft.bankDetails, ifsc: '' },
        }),
      ).toBe('/(auth)/bank-details');

      expect(
        computeTechnicianResumeStep({
          ...baseCompleteDraft,
          documents: [
            { type: DocumentType.AADHAAR },
            { type: DocumentType.PAN },
          ],
        }),
      ).toBe('/(auth)/bank-details');

      expect(
        computeTechnicianResumeStep({ ...baseCompleteDraft, profilePhoto: null }),
      ).toBe('/(auth)/profile-photo');

      expect(
        computeTechnicianResumeStep({ ...baseCompleteDraft, skills: [] }),
      ).toBe('/(auth)/select-skills');

      expect(computeTechnicianResumeStep(baseCompleteDraft)).toBe(
        '/(auth)/experience-details',
      );
    });
  });

  describe('30-day draft expiry checks', () => {
    const now = Date.parse('2026-12-29T12:00:00.000Z');

    it('keeps DRAFT alive within 30 days and expires strictly after 30 days', () => {
      const day29 = new Date(now - 29 * 86_400_000);
      const day31 = new Date(now - 31 * 86_400_000);

      expect(
        isExpiredDraftProfile(
          { onboardingStatus: OnboardingStatus.DRAFT, submittedAt: null, updatedAt: day29 },
          now,
        ),
      ).toBe(false);
      expect(
        isExpiredDraftProfile(
          { onboardingStatus: OnboardingStatus.DRAFT, submittedAt: null, updatedAt: day31 },
          now,
        ),
      ).toBe(true);
      expect(
        getDraftExpiresAt({
          onboardingStatus: OnboardingStatus.DRAFT,
          submittedAt: null,
          updatedAt: day29,
        }),
      ).toBe(new Date(day29.getTime() + DRAFT_RETENTION_MS).toISOString());
    });

    it('never expires SUBMITTED, UNDER_REVIEW, REJECTED, APPROVED, or SUSPENDED profiles', () => {
      const day90 = new Date(now - 90 * 86_400_000);
      for (const status of [
        OnboardingStatus.SUBMITTED,
        OnboardingStatus.UNDER_REVIEW,
        OnboardingStatus.REJECTED,
        OnboardingStatus.APPROVED,
        OnboardingStatus.SUSPENDED,
      ]) {
        expect(
          isExpiredDraftProfile(
            { onboardingStatus: status, submittedAt: null, updatedAt: day90 },
            now,
          ),
        ).toBe(false);
        expect(
          getDraftExpiresAt({ onboardingStatus: status, submittedAt: null, updatedAt: day90 }),
        ).toBeNull();
      }
      expect(
        isExpiredDraftProfile(
          { onboardingStatus: OnboardingStatus.DRAFT, submittedAt: day90, updatedAt: day90 },
          now,
        ),
      ).toBe(false);
    });
  });

  describe('purgeExpiredDraft', () => {
    it('deletes empty wallet before profile inside transaction, then removes only managed S3 keys', async () => {
      const prisma = makePrismaMock();
      const redis = {
        del: jest.fn().mockResolvedValue(1),
        delByPattern: jest.fn().mockResolvedValue(1),
      };
      const storage = {
        delete: jest.fn().mockResolvedValue(undefined),
      };
      const svc = new TechnicianDraftCleanupService(prisma as any, redis as any, storage as any);
      const oldDate = new Date(Date.now() - 35 * 86_400_000);

      const purged = await svc.purgeExpiredDraft({
        ...baseCompleteDraft,
        updatedAt: oldDate,
        profilePhoto: 'technicians/tp_1/photo_123.jpg',
        documents: [
          { type: DocumentType.AADHAAR, objectKey: 'technicians/tp_1/documents/aadhaar.jpg' },
          { type: DocumentType.PAN, objectKey: 'https://cdn.example.com/external.jpg' },
        ],
      });

      expect(purged).toBe(true);
      expect(prisma.tx.technicianWallet.deleteMany).toHaveBeenCalledTimes(1);
      expect(prisma.tx.technicianProfile.deleteMany).toHaveBeenCalledTimes(1);
      expect(storage.delete).toHaveBeenCalledTimes(2);
      expect(storage.delete).toHaveBeenCalledWith('technicians/tp_1/documents/aadhaar.jpg');
      expect(storage.delete).toHaveBeenCalledWith('technicians/tp_1/photo_123.jpg');
      expect(redis.del).toHaveBeenCalledWith('technician:profile:u_1');
    });

    it('refuses to delete a draft whose wallet has balance or transactions', async () => {
      const prisma = makePrismaMock({
        wallet: { id: 'w_1', availableBalance: 100, _count: { transactions: 1 } },
      });
      const redis = {
        del: jest.fn().mockResolvedValue(1),
        delByPattern: jest.fn().mockResolvedValue(1),
      };
      const storage = { delete: jest.fn().mockResolvedValue(undefined) };
      const svc = new TechnicianDraftCleanupService(prisma as any, redis as any, storage as any);

      const purged = await svc.purgeExpiredDraft({
        ...baseCompleteDraft,
        updatedAt: new Date(Date.now() - 35 * 86_400_000),
      });

      expect(purged).toBe(false);
      expect(prisma.tx.technicianWallet.deleteMany).not.toHaveBeenCalled();
      expect(prisma.tx.technicianProfile.deleteMany).not.toHaveBeenCalled();
      expect(storage.delete).not.toHaveBeenCalled();
    });

    it('rolls back and never deletes S3 objects if concurrent submit wins', async () => {
      const prisma = makePrismaMock({ profileDeleteCount: 0 });
      const redis = {
        del: jest.fn().mockResolvedValue(1),
        delByPattern: jest.fn().mockResolvedValue(1),
      };
      const storage = { delete: jest.fn().mockResolvedValue(undefined) };
      const svc = new TechnicianDraftCleanupService(prisma as any, redis as any, storage as any);

      const purged = await svc.purgeExpiredDraft({
        ...baseCompleteDraft,
        updatedAt: new Date(Date.now() - 35 * 86_400_000),
      });

      expect(purged).toBe(false);
      expect(storage.delete).not.toHaveBeenCalled();
    });
  });
});
