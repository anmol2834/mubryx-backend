import { ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';
import { S3StorageProvider } from '../s3-storage.provider';
import {
  cleanObjectKey,
  extractCanonicalKey,
  resolveStoredMediaUrl,
} from '../media-key.util';
import { StorageHealthIndicator } from '../../../modules/health/storage.health';

const mockSend = jest.fn();
const mockGetSignedUrl = jest.fn();

jest.mock('@aws-sdk/client-s3', () => {
  class BaseCmd {
    input: any;
    constructor(input: any) {
      this.input = input;
    }
  }
  return {
    S3Client: jest.fn().mockImplementation(() => ({ send: mockSend })),
    PutObjectCommand: class PutObjectCommand extends BaseCmd {},
    DeleteObjectCommand: class DeleteObjectCommand extends BaseCmd {},
    HeadObjectCommand: class HeadObjectCommand extends BaseCmd {},
    HeadBucketCommand: class HeadBucketCommand extends BaseCmd {},
    GetObjectCommand: class GetObjectCommand extends BaseCmd {},
  };
});

jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: (...args: any[]) => mockGetSignedUrl(...args),
}));

function makeConfig(overrides: Record<string, any> = {}): ConfigService {
  const values: Record<string, any> = {
    'storage.provider': 's3',
    'storage.s3.region': 'ap-south-1',
    'storage.s3.bucket': 'mubryx-prod-storage-565916799815-ap-south-1-an',
    'storage.s3.forcePathStyle': false,
    'storage.s3.healthcheckKey': '.health-check',
    'storage.legacy.localFallback': false,
    'storage.legacy.localUploadRoots': '',
    'storage.legacy.wasabiFallback': false,
    'storage.wasabi.bucket': 'mubryx-technician-private',
    ...overrides,
  };
  return {
    get: jest.fn((key: string) => values[key]),
  } as unknown as ConfigService;
}

describe('media-key.util', () => {
  const opts = {
    s3Bucket: 'mubryx-prod-storage-565916799815-ap-south-1-an',
    s3Region: 'ap-south-1',
    legacyBuckets: ['mubryx-technician-private'],
  };

  it('normalizes legacy Wasabi, S3, local, and LAN URLs while preserving case', () => {
    expect(
      extractCanonicalKey(
        'https://s3.ap-southeast-1.wasabisys.com/mubryx-technician-private/technicians/t1/documents/AADHAAR_123.png?X-Amz-Signature=abc',
        opts,
      ),
    ).toBe('technicians/t1/documents/AADHAAR_123.png');

    expect(
      extractCanonicalKey(
        'https://mubryx-prod-storage-565916799815-ap-south-1-an.s3.ap-south-1.amazonaws.com/invoices/b1/INV-MBX-1.pdf?X-Amz-Expires=3600',
        opts,
      ),
    ).toBe('invoices/b1/INV-MBX-1.pdf');

    expect(
      extractCanonicalKey('http://10.162.197.103:3000/public/uploads/technicians/t1/photo_1.jpg', opts),
    ).toBe('technicians/t1/photo_1.jpg');

    expect(
      extractCanonicalKey('/uploads/invoices/b1/INV-MBX-2026-0001.pdf', opts),
    ).toBe('invoices/b1/INV-MBX-2026-0001.pdf');

    expect(
      extractCanonicalKey('s3://mubryx-prod-storage-565916799815-ap-south-1-an/d2c/jobs/j1/evidence/PRE_1.jpg', opts),
    ).toBe('d2c/jobs/j1/evidence/PRE_1.jpg');
  });

  it('filters mock:// refs, treats external URLs as external, and blocks path traversal', () => {
    expect(extractCanonicalKey('mock://storage/technicians/t1/p.jpg', opts)).toBeNull();
    expect(extractCanonicalKey('https://res.cloudinary.com/demo/image/upload/v1/sample.jpg', opts)).toBeNull();
    expect(() => cleanObjectKey('../etc/passwd')).toThrow(/traversal/i);
    expect(() => extractCanonicalKey('/uploads/%2e%2e/secret', opts)).toThrow(/Invalid/i);
  });

  it('resolveStoredMediaUrl returns null for mock:// and presigns real keys', async () => {
    const provider = { getSignedUrl: jest.fn(async (k: string) => `https://signed.example/${k}`) };
    expect(await resolveStoredMediaUrl(provider, 'mock://storage/x.jpg')).toBeNull();
    expect(await resolveStoredMediaUrl(provider, null)).toBeNull();
    expect(await resolveStoredMediaUrl(provider, 'technicians/t1/p.jpg', 1800)).toBe(
      'https://signed.example/technicians/t1/p.jpg',
    );
  });
});

describe('S3StorageProvider', () => {
  beforeEach(() => {
    mockSend.mockReset();
    mockGetSignedUrl.mockReset();
  });

  it('uploads objects without ACL or CreateBucket and returns canonical objectKey', async () => {
    mockSend.mockResolvedValueOnce({ ETag: '"etag-1"' });
    const provider = new S3StorageProvider(makeConfig());
    const buf = Buffer.from('hello-s3-object');

    const key = await provider.upload({
      key: '/uploads/invoices/b1/INV-1.pdf',
      buffer: buf,
      mimeType: 'application/pdf',
      isPrivate: true,
    });

    expect(key).toBe('invoices/b1/INV-1.pdf');
    expect(mockSend).toHaveBeenCalledTimes(1);
    const cmd = mockSend.mock.calls[0][0];
    expect(cmd.constructor.name).toBe('PutObjectCommand');
    expect(cmd.input.ACL).toBeUndefined();
    expect(cmd.input.Bucket).toBe('mubryx-prod-storage-565916799815-ap-south-1-an');
    expect(cmd.input.Key).toBe('invoices/b1/INV-1.pdf');
    expect(cmd.input.Metadata.sha256).toHaveLength(64);
  });

  it('throws ServiceUnavailableException on upload failure without writing to local disk', async () => {
    mockSend.mockRejectedValueOnce(Object.assign(new Error('Access Denied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } }));
    const provider = new S3StorageProvider(makeConfig());
    const probeKey = `technicians/test-never-written/file_${Date.now()}.jpg`;

    await expect(
      provider.upload({
        key: probeKey,
        buffer: Buffer.from('bytes'),
        mimeType: 'image/jpeg',
      }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);

    expect(fs.existsSync(path.join(process.cwd(), 'public', 'uploads', probeKey))).toBe(false);
  });

  it('distinguishes 404 from 403, wrong region, and timeouts in exists() and getObjectBuffer()', async () => {
    const provider = new S3StorageProvider(makeConfig());

    mockSend.mockRejectedValueOnce(Object.assign(new Error('Not Found'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } }));
    expect(await provider.exists('technicians/t1/missing.jpg')).toBe(false);

    mockSend.mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } }));
    await expect(provider.exists('technicians/t1/denied.jpg')).rejects.toThrow(/access denied/i);

    mockSend.mockRejectedValueOnce(Object.assign(new Error('Wrong region'), { name: 'PermanentRedirect', $metadata: { httpStatusCode: 301 } }));
    await expect(provider.getObjectBuffer('technicians/t1/a.jpg')).rejects.toThrow(/region mismatch/i);

    mockSend.mockRejectedValueOnce(Object.assign(new Error('Timed out'), { name: 'TimeoutError' }));
    await expect(provider.getObjectBuffer('technicians/t1/b.jpg')).rejects.toThrow(/timeout/i);
  });

  it('reads destination S3 first and falls back read-only to local disk only on confirmed 404', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 's3-fallback-'));
    try {
      const localRel = 'technicians/t1/legacy_photo.jpg';
      const target = path.join(tmpRoot, localRel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, Buffer.from('legacy-disk-bytes'));

      const provider = new S3StorageProvider(
        makeConfig({
          'storage.legacy.localFallback': true,
          'storage.legacy.localUploadRoots': tmpRoot,
        }),
      );

      // 1. S3 hit wins without reading disk
      mockSend.mockResolvedValueOnce({
        Body: { transformToByteArray: async () => new Uint8Array(Buffer.from('s3-bytes')) },
      });
      const fromS3 = await provider.getObjectBuffer(localRel);
      expect(fromS3?.toString()).toBe('s3-bytes');

      // 2. S3 404 falls back to legacy disk read-only
      mockSend.mockRejectedValueOnce(Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } }));
      const fromDisk = await provider.getObjectBuffer(localRel);
      expect(fromDisk?.toString()).toBe('legacy-disk-bytes');

      // 3. Stream also works
      mockSend.mockResolvedValueOnce({
        Body: Readable.from([Buffer.from('stream-chunk')]),
        ContentType: 'image/jpeg',
        ContentLength: 12,
      });
      const streamed = await provider.getObjectStream(localRel);
      expect(streamed?.contentLength).toBe(12);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('enforces bucket and sentinel checks in checkHealth() and StorageHealthIndicator', async () => {
    const provider = new S3StorageProvider(makeConfig());
    const indicator = new StorageHealthIndicator(provider as any);

    // Missing sentinel -> unhealthy
    mockSend
      .mockResolvedValueOnce({}) // HeadBucket OK
      .mockRejectedValueOnce(Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } }));
    await expect(provider.checkHealth()).rejects.toThrow(/sentinel/i);

    mockSend
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } }));
    await expect(indicator.isHealthy('storage')).rejects.toThrow(/Storage health check failed/);

    // Bucket + sentinel present -> healthy
    mockSend
      .mockResolvedValueOnce({}) // HeadBucket OK
      .mockResolvedValueOnce({ ContentLength: 2, ContentType: 'text/plain' });
    const res = await indicator.isHealthy('storage');
    expect(res).toEqual({
      storage: expect.objectContaining({
        status: 'up',
        provider: 's3',
        bucket: 'mubryx-prod-storage-565916799815-ap-south-1-an',
        region: 'ap-south-1',
      }),
    });
  });

  it('presigns URLs and strips credentials cleanly', async () => {
    mockGetSignedUrl.mockResolvedValueOnce(
      'https://mubryx-prod-storage-565916799815-ap-south-1-an.s3.ap-south-1.amazonaws.com/technicians/t1/p.jpg?X-Amz-Signature=sig',
    );
    const provider = new S3StorageProvider(makeConfig());

    const signed = await provider.getSignedUrl(
      'https://s3.ap-southeast-1.wasabisys.com/mubryx-technician-private/technicians/t1/p.jpg',
      1800,
    );
    expect(signed).toContain('X-Amz-Signature=sig');
    expect(mockGetSignedUrl).toHaveBeenCalledTimes(1);
    // Second call uses short-TTL cache
    const cached = await provider.getSignedUrl('technicians/t1/p.jpg', 1800);
    expect(cached).toBe(signed);
    expect(mockGetSignedUrl).toHaveBeenCalledTimes(1);
  });
});
