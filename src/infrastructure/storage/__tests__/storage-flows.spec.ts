import { D2cJobsService } from '../../../modules/d2c/jobs/services/d2c-jobs.service';
import { TechniciansService } from '../../../modules/technicians/technicians.service';

describe('S3 Storage Application Flows', () => {
  it('D2cJobsService.uploadEvidence cleans up new S3 object on DB failure and retires old object only after commit', async () => {
    const deleteCalls: string[] = [];
    const storageProvider: any = {
      upload: jest.fn(async ({ key }: any) => key),
      delete: jest.fn(async (key: string) => {
        deleteCalls.push(key);
      }),
      getSignedUrl: jest.fn(
        async (key: string) =>
          `https://mubryx-prod-storage-565916799815-ap-south-1-an.s3.ap-south-1.amazonaws.com/${key}?X-Amz-Signature=sig`,
      ),
      exists: jest.fn(async () => true),
    };

    const basePrisma: any = {
      d2cTechnicianProfile: {
        findUnique: jest.fn(async () => ({ id: 'tech-1', userId: 'u-1', fullName: 'Test Tech' })),
      },
      d2cOemJob: {
        findUnique: jest.fn(async () => ({
          id: 'job-1',
          jobTicketNumber: 'D2C-001',
          assignedTechnicianId: 'tech-1',
          status: 'IN_PROGRESS',
        })),
      },
      d2cJobEvidence: {
        findMany: jest.fn(async () => [
          {
            objectKey: 'd2c/jobs/job-1/evidence/PRE_INSPECTION_PHOTO_old.jpg',
            fileUrl: '/public/uploads/old.jpg',
          },
        ]),
      },
      $transaction: jest.fn(async () => {
        throw new Error('Simulated DB outage');
      }),
    };

    const svc = new D2cJobsService(basePrisma, storageProvider);
    await expect(
      svc.uploadEvidence('u-1', 'job-1', 'PRE_INSPECTION_PHOTO', {
        filename: 'photo.jpg',
        mimetype: 'image/jpeg',
        buffer: Buffer.from('jpeg-bytes'),
      }),
    ).rejects.toThrow('Simulated DB outage');

    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0]).toMatch(/^d2c\/jobs\/job-1\/evidence\/PRE_INSPECTION_PHOTO_/);
    expect(deleteCalls[0]).not.toContain('_old.jpg');

    deleteCalls.length = 0;
    basePrisma.$transaction = jest.fn(async (cb: any) =>
      cb({
        d2cJobEvidence: {
          deleteMany: jest.fn(async () => ({ count: 1 })),
          create: jest.fn(async ({ data }: any) => ({
            ...data,
            id: 'ev-new',
            uploadedAt: new Date('2026-11-30T10:00:00.000Z'),
          })),
        },
      }),
    );

    const result = await svc.uploadEvidence('u-1', 'job-1', 'PRE_INSPECTION_PHOTO', {
      filename: 'photo.jpg',
      mimetype: 'image/jpeg',
      buffer: Buffer.from('jpeg-bytes'),
    });

    expect(result.success).toBe(true);
    expect(result.data.url).toContain('X-Amz-Signature=sig');
    expect(deleteCalls).toEqual(['d2c/jobs/job-1/evidence/PRE_INSPECTION_PHOTO_old.jpg']);
  });

  it('TechniciansService.uploadProfilePhoto preserves old photo on DB failure and retires it after DB commit', async () => {
    const deleteCalls: string[] = [];
    const storageProvider: any = {
      upload: jest.fn(async ({ key }: any) => key),
      delete: jest.fn(async (key: string) => {
        deleteCalls.push(key);
      }),
      getSignedUrl: jest.fn(
        async (key: string) =>
          `https://mubryx-prod-storage-565916799815-ap-south-1-an.s3.ap-south-1.amazonaws.com/${key}?X-Amz-Signature=ok`,
      ),
      exists: jest.fn(async () => true),
    };

    const previousPhotoUrl =
      'https://s3.ap-southeast-1.wasabisys.com/mubryx-technician-private/technicians/tp-1/photo_old.jpg';

    const prisma: any = {
      technicianProfile: {
        findUnique: jest.fn(async () => ({
          id: 'tp-1',
          userId: 'u-1',
          onboardingStatus: 'DRAFT',
          allowDocumentReupload: true,
          profilePhoto: previousPhotoUrl,
        })),
      },
      $transaction: jest.fn(async () => {
        throw new Error('DB timeout');
      }),
    };
    const redis: any = {
      del: jest.fn(async () => 1),
      delByPattern: jest.fn(async () => 1),
    };
    const svc = new TechniciansService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
      redis,
      storageProvider,
    );

    await expect(
      svc.uploadProfilePhoto('u-1', {
        buffer: Buffer.from('img'),
        filename: 'avatar.jpg',
        mimetype: 'image/jpeg',
      }),
    ).rejects.toThrow('DB timeout');

    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0]).toMatch(/^technicians\/tp-1\/photo_/);
    expect(deleteCalls[0]).not.toContain('photo_old.jpg');

    deleteCalls.length = 0;
    prisma.$transaction = jest.fn(async (cb: any) =>
      cb({
        technicianProfile: {
          findUnique: jest.fn(async () => ({ profilePhoto: previousPhotoUrl })),
          update: jest.fn(async ({ data }: any) => ({
            id: 'tp-1',
            profilePhoto: data.profilePhoto,
          })),
        },
      }),
    );

    const res = await svc.uploadProfilePhoto('u-1', {
      buffer: Buffer.from('img'),
      filename: 'avatar.jpg',
      mimetype: 'image/jpeg',
    });

    expect(res.profilePhoto).toContain('X-Amz-Signature=ok');
    expect(deleteCalls).toEqual([previousPhotoUrl]);
  });

  it('TechniciansService.uploadProfilePhoto permits self-service avatar update when KYC re-upload is locked', async () => {
    const storageProvider: any = {
      upload: jest.fn(async ({ key }: any) => key),
      delete: jest.fn(async () => undefined),
      getSignedUrl: jest.fn(
        async (key: string) =>
          `https://mubryx-prod-storage-565916799815-ap-south-1-an.s3.ap-south-1.amazonaws.com/${key}?X-Amz-Signature=self`,
      ),
      exists: jest.fn(async () => true),
    };

    const prisma: any = {
      technicianProfile: {
        findUnique: jest.fn(async () => ({
          id: 'tp-2',
          userId: 'u-2',
          onboardingStatus: 'APPROVED',
          allowDocumentReupload: false,
          profilePhoto: null,
        })),
      },
      $transaction: jest.fn(async (cb: any) =>
        cb({
          technicianProfile: {
            findUnique: jest.fn(async () => ({ profilePhoto: null })),
            update: jest.fn(async ({ data }: any) => ({
              id: 'tp-2',
              profilePhoto: data.profilePhoto,
            })),
          },
        }),
      ),
    };
    const redis: any = { del: jest.fn(async () => 1), delByPattern: jest.fn(async () => 1) };
    const svc = new TechniciansService(prisma, {} as any, {} as any, {} as any, redis, storageProvider);

    await expect(
      svc.uploadProfilePhoto('u-2', {
        buffer: Buffer.from('img'),
        filename: 'avatar.jpg',
        mimetype: 'image/jpeg',
      }),
    ).rejects.toThrow(/disabled by Admin/i);

    const updated = await svc.uploadProfilePhoto(
      'u-2',
      {
        buffer: Buffer.from('img'),
        filename: 'avatar.jpg',
        mimetype: 'image/jpeg',
      },
      { allowSelfServiceUpdate: true },
    );

    expect(updated.profilePhoto).toContain('X-Amz-Signature=self');
  });
});
