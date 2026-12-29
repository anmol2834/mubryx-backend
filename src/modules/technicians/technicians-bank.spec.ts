import 'reflect-metadata';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { DocumentType, OnboardingStatus } from '../../generated/prisma/client';
import { UpsertBankDetailsDto } from './dto/onboarding.dto';
import { TechniciansService } from './technicians.service';
import { AdminTechniciansService } from '../admin/services/admin-technicians.service';
import { AuditLogService } from '../admin/services/audit-log.service';

describe('Technician Bank Details & Passbook', () => {
  describe('UpsertBankDetailsDto', () => {
    it('accepts valid Indian bank details, trims/uppercases IFSC, and normalizes blank UPI', async () => {
      const dto = plainToInstance(UpsertBankDetailsDto, {
        accountHolder: '  Anmol Sinha  ',
        bankName: ' HDFC Bank ',
        branchName: ' Navrangpura Branch ',
        accountNumber: '1234 5678 9012',
        confirmAccountNumber: '123456789012',
        ifsc: 'hdfc0001234',
        upiId: '   ',
      });

      const errors = await validate(dto);
      expect(errors).toHaveLength(0);
      expect(dto.accountHolder).toBe('Anmol Sinha');
      expect(dto.accountNumber).toBe('123456789012');
      expect(dto.ifsc).toBe('HDFC0001234');
      expect(dto.upiId).toBeNull();
    });

    it('rejects invalid IFSC, invalid account number, and invalid UPI', async () => {
      const dto = plainToInstance(UpsertBankDetailsDto, {
        accountHolder: 'A',
        bankName: 'SBI',
        branchName: 'Main',
        accountNumber: '12345abc',
        ifsc: 'INVALID',
        upiId: 'not-a-upi',
      });

      const errors = await validate(dto);
      const props = errors.map((e) => e.property);
      expect(props).toEqual(
        expect.arrayContaining(['accountHolder', 'accountNumber', 'ifsc', 'upiId']),
      );
    });
  });

  const makeService = () => {
    const prisma: any = {
      technicianProfile: {
        findUnique: jest.fn(),
        updateMany: jest.fn(),
      },
      technicianBankDetails: {
        upsert: jest.fn().mockResolvedValue({}),
        update: jest.fn().mockResolvedValue({}),
      },
      technicianDocument: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      auditLog: {
        create: jest.fn().mockResolvedValue({}),
      },
      booking: {
        count: jest.fn().mockResolvedValue(0),
      },
      walletTransaction: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      technicianWallet: {
        findUnique: jest.fn().mockResolvedValue({ id: 'w1', availableBalance: 0 }),
      },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    const redis: any = {
      del: jest.fn().mockResolvedValue(1),
      delByPattern: jest.fn().mockResolvedValue(1),
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue('OK'),
    };
    const storage: any = {
      upload: jest.fn().mockResolvedValue('key'),
      delete: jest.fn().mockResolvedValue(undefined),
      getSignedUrl: jest.fn().mockResolvedValue('https://signed.example.com/passbook.jpg'),
    };

    const service = new TechniciansService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
      redis,
      storage,
    );
    return { service, prisma, redis, storage };
  };

  it('rejects mismatched confirmAccountNumber', async () => {
    const { service } = makeService();
    await expect(
      service.upsertBankDetails('u1', {
        accountHolder: 'Anmol Sinha',
        bankName: 'HDFC Bank',
        branchName: 'Navrangpura',
        accountNumber: '123456789012',
        confirmAccountNumber: '123456789099',
        ifsc: 'HDFC0001234',
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('resets isVerified on bank change for already-approved technicians and logs masked account only', async () => {
    const { service, prisma, redis } = makeService();
    prisma.technicianProfile.findUnique
      .mockResolvedValueOnce({
        id: 'tech1',
        userId: 'u1',
        user: { phone: '9876543210' },
        bankDetails: {
          id: 'b1',
          accountHolder: 'Anmol Sinha',
          bankName: 'HDFC Bank',
          branchName: 'Old Branch',
          accountNumber: '111122223333',
          ifsc: 'HDFC0001234',
          upiId: 'old@upi',
          isVerified: true,
          upiVerified: true,
          passbookDocumentId: 'doc_old',
        },
        documents: [{ id: 'doc_pb', type: DocumentType.PASSBOOK }],
      })
      .mockResolvedValueOnce({
        id: 'tech1',
        onboardingStatus: OnboardingStatus.APPROVED,
        bankDetails: {
          id: 'b1',
          bankName: 'HDFC Bank',
          branchName: 'New Branch',
          accountNumber: '123456789012',
          ifsc: 'HDFC0001234',
          accountHolder: 'Anmol Sinha',
          upiId: null,
          isVerified: false,
          upiVerified: false,
          passbookDocumentId: 'doc_pb',
          updatedAt: new Date(),
        },
        documents: [
          {
            id: 'doc_pb',
            type: DocumentType.PASSBOOK,
            objectKey: 'technicians/tech1/documents/PASSBOOK_1.jpg',
            mimeType: 'image/jpeg',
            fileSize: 1024,
            status: 'PENDING',
            rejectionReason: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ],
      });

    await service.upsertBankDetails('u1', {
      accountHolder: 'Anmol Sinha',
      bankName: 'HDFC Bank',
      branchName: 'New Branch',
      accountNumber: '123456789012',
      confirmAccountNumber: '123456789012',
      ifsc: 'HDFC0001234',
      upiId: null,
    });

    expect(prisma.technicianBankDetails.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          isVerified: false,
          upiVerified: false,
          passbookDocumentId: 'doc_pb',
        }),
      }),
    );

    const auditPayload = prisma.auditLog.create.mock.calls[0][0].data;
    expect(auditPayload.details.maskedAccount).toBe('****9012');
    expect(JSON.stringify(auditPayload.details)).not.toContain('123456789012');
    expect(JSON.stringify(auditPayload.details)).not.toContain('HDFC0001234');
    expect(redis.del).toHaveBeenCalledWith('technician:profile:u1');
    expect(redis.del).toHaveBeenCalledWith('cache:admin:technician:tech1');
  });

  it('allows APPROVED technician with locked re-upload to replace passbook photo and resets bank verification', async () => {
    const { service, prisma, storage } = makeService();
    prisma.technicianProfile.findUnique.mockResolvedValue({
      id: 'tech1',
      userId: 'u1',
      user: { phone: '9876543210' },
      bankDetails: { id: 'b1', isVerified: true },
    });
    prisma.technicianDocument.findMany.mockResolvedValue([
      { id: 'old_pb', objectKey: 'technicians/tech1/documents/PASSBOOK_old.jpg' },
    ]);
    prisma.technicianDocument.create.mockResolvedValue({
      id: 'new_pb',
      type: DocumentType.PASSBOOK,
      objectKey: 'technicians/tech1/documents/PASSBOOK_new.jpg',
      mimeType: 'image/jpeg',
      fileSize: 2048,
      status: 'PENDING',
    });

    const result = await service.uploadPassbookDocument('u1', {
      buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]),
      filename: 'passbook.jpg',
      mimetype: 'image/jpeg',
    });

    expect(result.id).toBe('new_pb');
    expect(prisma.technicianBankDetails.update).toHaveBeenCalledWith({
      where: { technicianId: 'tech1' },
      data: { passbookDocumentId: 'new_pb', isVerified: false },
    });
    expect(prisma.technicianDocument.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['old_pb'] } },
    });
    expect(storage.delete).toHaveBeenCalledWith(
      'technicians/tech1/documents/PASSBOOK_old.jpg',
    );
  });

  it('blocks submitApplication when bank details or PASSBOOK doc are missing', async () => {
    const { service, prisma } = makeService();
    const baseProfile = {
      id: 'tech1',
      userId: 'u1',
      onboardingStatus: OnboardingStatus.DRAFT,
      fullName: 'Anmol Sinha',
      dateOfBirth: '2000-01-01',
      currentCity: 'Ahmedabad',
      profilePhoto: 'photo.jpg',
      skills: [{ id: 'cat1' }],
      documents: [{ type: DocumentType.AADHAAR }, { type: DocumentType.PAN }],
      bankDetails: null,
    };

    prisma.technicianProfile.findUnique.mockResolvedValueOnce(baseProfile);
    await expect(service.submitApplication('u1')).rejects.toThrow(
      /Complete bank details/i,
    );

    prisma.technicianProfile.findUnique.mockResolvedValueOnce({
      ...baseProfile,
      bankDetails: {
        accountHolder: 'Anmol Sinha',
        bankName: 'HDFC Bank',
        branchName: 'Navrangpura',
        accountNumber: '123456789012',
        ifsc: 'HDFC0001234',
      },
    });
    await expect(service.submitApplication('u1')).rejects.toThrow(
      /passbook or cancelled cheque/i,
    );
  });

  it('prevents submitApplication from overwriting a concurrent admin approval', async () => {
    const { service, prisma } = makeService();
    const completeProfile = {
      id: 'tech1',
      userId: 'u1',
      onboardingStatus: OnboardingStatus.DRAFT,
      fullName: 'Anmol Sinha',
      dateOfBirth: '2000-01-01',
      currentCity: 'Ahmedabad',
      profilePhoto: 'photo.jpg',
      skills: [{ id: 'cat1' }],
      documents: [
        { type: DocumentType.AADHAAR },
        { type: DocumentType.PAN },
        { type: DocumentType.PASSBOOK },
      ],
      bankDetails: {
        accountHolder: 'Anmol Sinha',
        bankName: 'HDFC Bank',
        branchName: 'Navrangpura',
        accountNumber: '123456789012',
        ifsc: 'HDFC0001234',
      },
    };

    prisma.technicianProfile.findUnique
      .mockResolvedValueOnce(completeProfile)
      .mockResolvedValueOnce({
        ...completeProfile,
        onboardingStatus: OnboardingStatus.APPROVED,
      });
    prisma.technicianProfile.updateMany.mockResolvedValue({ count: 0 });

    await expect(service.submitApplication('u1')).rejects.toThrow(ConflictException);
  });

  it('returns null bank in getEarnings when accountNumber is REDACTED', async () => {
    const { service, prisma } = makeService();
    prisma.technicianProfile.findUnique.mockResolvedValue({
      id: 'tech1',
      bankDetails: {
        bankName: 'HDFC Bank',
        branchName: 'Main',
        accountNumber: 'REDACTED',
        ifsc: 'HDFC0001234',
        isVerified: false,
        upiId: null,
        upiVerified: false,
      },
    });

    const earnings = await service.getEarnings('u1');
    expect(earnings.payoutInfo.bank).toBeNull();
  });

  it('blocks cross-technician document status update (IDOR guard)', async () => {
    const prisma: any = {
      technicianDocument: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'doc1',
          technicianId: 'tech_A',
          type: DocumentType.PASSBOOK,
          technician: { userId: 'uA' },
        }),
      },
    };
    const adminService = new AdminTechniciansService(
      prisma,
      {} as any,
      {} as any,
      { log: jest.fn() } as any,
      { del: jest.fn(), delByPattern: jest.fn() } as any,
      {} as any,
    );

    await expect(
      adminService.updateDocumentStatus(
        'doc1',
        'VERIFIED',
        undefined,
        'admin1',
        '127.0.0.1',
        'jest',
        'tech_B',
      ),
    ).rejects.toThrow(NotFoundException);
  });

  it('redacts sensitive bank fields in AuditLogService', () => {
    const auditService = new AuditLogService({} as any);
    const sanitized = (auditService as any).sanitizeDetails({
      accountNumber: '123456789012',
      confirmAccountNumber: '123456789012',
      ifsc: 'HDFC0001234',
      upiId: 'test@upi',
      accountHolder: 'Anmol Sinha',
      maskedAccount: '****9012',
      bankName: 'HDFC Bank',
    });

    expect(sanitized.accountNumber).toBe('[REDACTED]');
    expect(sanitized.confirmAccountNumber).toBe('[REDACTED]');
    expect(sanitized.ifsc).toBe('[REDACTED]');
    expect(sanitized.upiId).toBe('[REDACTED]');
    expect(sanitized.accountHolder).toBe('[REDACTED]');
    expect(sanitized.maskedAccount).toBe('****9012');
    expect(sanitized.bankName).toBe('HDFC Bank');
  });
});
