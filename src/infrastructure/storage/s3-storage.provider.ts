import {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  HeadBucketCommand,
  GetObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl as presignS3Url } from '@aws-sdk/s3-request-presigner';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import { existsSync, readFileSync, createReadStream, statSync } from 'fs';
import { Readable } from 'stream';
import {
  StorageHealthResult,
  StorageProvider,
  StoredObjectMetadata,
  StoredObjectStream,
  UploadOptions,
} from './storage.provider';
import {
  cleanObjectKey,
  extractCanonicalKey,
  isExplicitlyExternalUrl,
  isMockStorageRef,
  MediaKeyResolveOptions,
  resolveSafeLocalUploadPath,
} from './media-key.util';
import { signUploadPath } from '../../common/security/signed-url.util';

function isS3NotFoundError(err: any): boolean {
  const status = err?.$metadata?.httpStatusCode;
  const name = err?.name || err?.Code || '';
  return status === 404 || name === 'NotFound' || name === 'NoSuchKey';
}

function isS3BucketMissingError(err: any): boolean {
  const name = err?.name || err?.Code || '';
  return name === 'NoSuchBucket';
}

function isS3AccessDeniedError(err: any): boolean {
  const status = err?.$metadata?.httpStatusCode;
  const name = err?.name || err?.Code || '';
  return (
    status === 403 ||
    name === 'AccessDenied' ||
    name === 'Forbidden' ||
    name === 'InvalidAccessKeyId' ||
    name === 'SignatureDoesNotMatch' ||
    name === 'CredentialsProviderError'
  );
}

function isS3RegionMismatchError(err: any): boolean {
  const status = err?.$metadata?.httpStatusCode;
  const name = err?.name || err?.Code || '';
  return (
    status === 301 ||
    name === 'PermanentRedirect' ||
    name === 'AuthorizationHeaderMalformed'
  );
}

@Injectable()
export class S3StorageProvider implements StorageProvider {
  private readonly logger = new Logger(S3StorageProvider.name);
  private readonly s3Client: S3Client;
  private readonly legacyWasabiClient: S3Client | null = null;
  private readonly bucket: string;
  private readonly region: string;
  private readonly endpoint?: string;
  private readonly forcePathStyle: boolean;
  private readonly healthcheckKey: string;
  private readonly legacyLocalFallback: boolean;
  private readonly legacyLocalRoots: string[];
  private readonly legacyWasabiBucket: string;
  private readonly legacyWasabiFallback: boolean;
  private readonly keyOptions: MediaKeyResolveOptions;
  private static readonly MAX_SIGNED_URL_CACHE = 5000;
  private readonly signedUrlCache = new Map<string, { url: string; expiresAt: number }>();

  private evictSignedUrlsForKey(objectKey: string): void {
    const prefix = `${objectKey}:`;
    for (const cacheKey of this.signedUrlCache.keys()) {
      if (cacheKey.startsWith(prefix)) {
        this.signedUrlCache.delete(cacheKey);
      }
    }
  }

  private setCachedSignedUrl(cacheKey: string, url: string, expiresAt: number): void {
    if (this.signedUrlCache.has(cacheKey)) {
      this.signedUrlCache.delete(cacheKey);
    } else if (this.signedUrlCache.size >= S3StorageProvider.MAX_SIGNED_URL_CACHE) {
      const oldestKey = this.signedUrlCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.signedUrlCache.delete(oldestKey);
      }
    }
    this.signedUrlCache.set(cacheKey, { url, expiresAt });
  }

  constructor(private readonly configService: ConfigService) {
    const region = this.configService.get<string>('storage.s3.region')?.trim();
    const bucket = this.configService.get<string>('storage.s3.bucket')?.trim();
    const endpoint = this.configService.get<string>('storage.s3.endpoint')?.trim() || undefined;
    const forcePathStyle = Boolean(
      this.configService.get<boolean>('storage.s3.forcePathStyle'),
    );

    if (!region) {
      throw new Error('AWS_REGION must be configured when STORAGE_PROVIDER=s3.');
    }
    if (!bucket) {
      throw new Error('AWS_S3_BUCKET_NAME must be configured when STORAGE_PROVIDER=s3.');
    }

    const envAccessKey = process.env['AWS_ACCESS_KEY_ID']?.trim();
    const envSecretKey = process.env['AWS_SECRET_ACCESS_KEY']?.trim();
    if ((envAccessKey && !envSecretKey) || (!envAccessKey && envSecretKey)) {
      throw new Error(
        'Partial AWS environment credentials detected: both AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY must be set together or omitted to use IAM role / profile credentials.',
      );
    }

    this.region = region;
    this.bucket = bucket;
    this.endpoint = endpoint;
    this.forcePathStyle = Boolean(endpoint && forcePathStyle);
    this.healthcheckKey =
      this.configService.get<string>('storage.s3.healthcheckKey')?.trim() ||
      '.health-check';

    this.legacyLocalFallback =
      this.configService.get<boolean>('storage.legacy.localFallback') !== false;
    const rawRoots =
      this.configService.get<string>('storage.legacy.localUploadRoots') || '';
    this.legacyLocalRoots = rawRoots
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    this.legacyWasabiFallback = Boolean(
      this.configService.get<boolean>('storage.legacy.wasabiFallback'),
    );
    this.legacyWasabiBucket =
      this.configService.get<string>('storage.wasabi.bucket')?.trim() ||
      'mubryx-technician-private';

    this.keyOptions = {
      s3Bucket: this.bucket,
      s3Region: this.region,
      s3Endpoint: this.endpoint,
      legacyBuckets: [this.legacyWasabiBucket, 'mubryx-technician-private'],
      extraLocalRoots: this.legacyLocalRoots,
    };

    // Use AWS SDK v3 default credential provider chain (IAM Role / SSO / Profile / Env Vars).
    // Never pass hardcoded credentials or force Wasabi path-style onto AWS S3.
    const clientConfig: ConstructorParameters<typeof S3Client>[0] = {
      region: this.region,
      maxAttempts: 3,
      requestHandler: new NodeHttpHandler({
        connectionTimeout: 5000,
        requestTimeout: 15000,
      }),
    };

    if (this.endpoint) {
      clientConfig.endpoint = this.endpoint;
      clientConfig.forcePathStyle = this.forcePathStyle;
    }

    this.s3Client = new S3Client(clientConfig);

    // Optional read-only legacy Wasabi reader for transition fallback on 404
    const wasabiEndpoint = this.configService.get<string>('storage.wasabi.endpoint')?.trim();
    const wasabiRegion = this.configService.get<string>('storage.wasabi.region')?.trim();
    const wasabiAccessKey = this.configService.get<string>('storage.wasabi.accessKey')?.trim();
    const wasabiSecretKey = this.configService.get<string>('storage.wasabi.secretKey')?.trim();
    if (
      this.legacyWasabiFallback &&
      wasabiEndpoint &&
      wasabiRegion &&
      wasabiAccessKey &&
      wasabiSecretKey
    ) {
      this.legacyWasabiClient = new S3Client({
        endpoint: wasabiEndpoint,
        region: wasabiRegion,
        credentials: {
          accessKeyId: wasabiAccessKey,
          secretAccessKey: wasabiSecretKey,
        },
        forcePathStyle: true,
        maxAttempts: 2,
        requestHandler: new NodeHttpHandler({
          connectionTimeout: 4000,
          requestTimeout: 10000,
        }),
      });
    }

    this.logger.log(
      `Initialized S3StorageProvider (bucket="${this.bucket}", region="${this.region}", endpoint="${this.endpoint || 'AWS regional default'}", legacyLocalFallback=${this.legacyLocalFallback})`,
    );
  }

  resolveObjectKey(refOrKey: string | null | undefined): string | null {
    return extractCanonicalKey(refOrKey, this.keyOptions);
  }

  /**
   * Uploads bytes to the pre-provisioned private S3 bucket (no ACL, no CreateBucket,
   * no silent local disk fallback). Returns the canonical durable object key.
   */
  async upload(options: UploadOptions): Promise<string> {
    if (!options?.buffer || !Buffer.isBuffer(options.buffer) || options.buffer.length === 0) {
      throw new Error('Cannot upload empty or invalid buffer to S3.');
    }

    const objectKey = cleanObjectKey(options.key);
    const sha256 = crypto.createHash('sha256').update(options.buffer).digest('hex');

    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: objectKey,
      Body: options.buffer,
      ContentType: options.mimeType || 'application/octet-stream',
      Metadata: {
        ...(options.metadata || {}),
        sha256,
      },
    });

    try {
      await this.s3Client.send(command);
      this.evictSignedUrlsForKey(objectKey);
      this.logger.log(`[S3 UPLOAD] Stored object key="${objectKey}" (${options.buffer.length} bytes, sha256=${sha256.slice(0, 12)})`);
      return objectKey;
    } catch (err: any) {
      this.logger.error(
        `[S3 UPLOAD FAILED] key="${objectKey}": ${err?.name || 'Error'} - ${err?.message}`,
      );
      throw new ServiceUnavailableException(
        `Object storage upload failed for key "${objectKey}": ${err?.message || 'S3 error'}`,
      );
    }
  }

  async delete(refOrKey: string): Promise<void> {
    if (!refOrKey || isMockStorageRef(refOrKey)) return;
    const objectKey = this.resolveObjectKey(refOrKey);
    if (!objectKey) return;

    try {
      await this.s3Client.send(
        new DeleteObjectCommand({
          Bucket: this.bucket,
          Key: objectKey,
        }),
      );
      // Clear any cached presigned URLs for this key
      this.evictSignedUrlsForKey(objectKey);
      this.logger.log(`[S3 DELETE] Deleted key="${objectKey}"`);
    } catch (err: any) {
      this.logger.error(`[S3 DELETE FAILED] key="${objectKey}": ${err?.message}`);
      throw err;
    }
  }

  /**
   * Issues a short-lived S3 presigned GET URL (or signed local fallback URL ONLY if the
   * reference is a known unmigrated legacy local path absent from S3 during compatibility window).
   */
  async getSignedUrl(refOrKey: string, expiresInSeconds = 3600): Promise<string> {
    if (!refOrKey) return refOrKey;
    if (isMockStorageRef(refOrKey)) return refOrKey;
    if (isExplicitlyExternalUrl(refOrKey, this.keyOptions)) return refOrKey;

    const objectKey = this.resolveObjectKey(refOrKey);
    if (!objectKey) {
      return refOrKey;
    }

    const ttl = Math.max(60, Math.min(604800, Math.floor(expiresInSeconds || 3600)));

    // For legacy URLs (/uploads/..., /public/uploads/..., wasabi, LAN IPs),
    // use destination-first: serve S3 presigned URL if backfilled, else signed local link if on disk.
    const isLegacyRef =
      refOrKey.startsWith('/uploads/') ||
      refOrKey.startsWith('uploads/') ||
      refOrKey.startsWith('/public/uploads/') ||
      refOrKey.startsWith('public/uploads/') ||
      refOrKey.includes('wasabisys.com') ||
      refOrKey.includes('/public/uploads/') ||
      refOrKey.includes('/uploads/');

    if (isLegacyRef && this.legacyLocalFallback) {
      const localPath = resolveSafeLocalUploadPath(objectKey, this.legacyLocalRoots);
      if (localPath && existsSync(localPath)) {
        const s3Meta = await this.headObject(objectKey);
        if (!s3Meta) {
          return signUploadPath(objectKey, ttl);
        }
      }
    }

    const now = Date.now();
    const cacheKey = `${objectKey}:${ttl}`;
    const cached = this.signedUrlCache.get(cacheKey);
    if (cached && cached.expiresAt > now + 60_000) {
      // Refresh LRU recency
      this.signedUrlCache.delete(cacheKey);
      this.signedUrlCache.set(cacheKey, cached);
      return cached.url;
    }
    if (cached) {
      this.signedUrlCache.delete(cacheKey);
    }

    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: objectKey,
    });

    const url = await presignS3Url(this.s3Client, command, { expiresIn: ttl });
    this.setCachedSignedUrl(cacheKey, url, now + ttl * 1000);
    return url;
  }

  /**
   * Checks object existence in S3. Returns false ONLY for 404/NotFound/NoSuchKey.
   * Access denial, wrong region, missing bucket, timeouts, and 5xx errors throw loudly.
   */
  async exists(refOrKey: string): Promise<boolean> {
    const meta = await this.headObject(refOrKey);
    return meta !== null;
  }

  async headObject(refOrKey: string): Promise<StoredObjectMetadata | null> {
    const objectKey = this.resolveObjectKey(refOrKey);
    if (!objectKey) return null;

    try {
      const res = await this.s3Client.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: objectKey,
        }),
      );
      if (!res) return null;
      return {
        size: Number(res.ContentLength ?? 0),
        eTag: res.ETag?.replace(/"/g, ''),
        contentType: res.ContentType,
        metadata: res.Metadata,
      };
    } catch (err: any) {
      if (isS3NotFoundError(err) && !isS3BucketMissingError(err)) {
        return null;
      }
      throw this.wrapS3Error('HeadObject', objectKey, err);
    }
  }

  async getObjectStream(refOrKey: string): Promise<StoredObjectStream | null> {
    const objectKey = this.resolveObjectKey(refOrKey);
    if (!objectKey) return null;

    // 1. Destination-first read from S3
    try {
      const res = await this.s3Client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: objectKey,
        }),
      );
      if (res.Body) {
        return {
          stream: res.Body as Readable,
          contentType: res.ContentType,
          contentLength: res.ContentLength,
          eTag: res.ETag?.replace(/"/g, ''),
        };
      }
      return null;
    } catch (err: any) {
      if (!isS3NotFoundError(err) || isS3BucketMissingError(err)) {
        // Surface S3 permission errors, region errors, timeouts, and outages
        throw this.wrapS3Error('GetObject', objectKey, err);
      }
    }

    // 2. Confirmed S3 404 miss -> optional legacy read-only fallback
    if (this.legacyLocalFallback) {
      const localPath = resolveSafeLocalUploadPath(objectKey, this.legacyLocalRoots);
      if (localPath && existsSync(localPath)) {
        const stat = statSync(localPath);
        return {
          stream: createReadStream(localPath),
          contentLength: stat.size,
        };
      }
    }

    if (this.legacyWasabiClient && this.legacyWasabiFallback) {
      try {
        const res = await this.legacyWasabiClient.send(
          new GetObjectCommand({
            Bucket: this.legacyWasabiBucket,
            Key: objectKey,
          }),
        );
        if (res.Body) {
          return {
            stream: res.Body as Readable,
            contentType: res.ContentType,
            contentLength: res.ContentLength,
            eTag: res.ETag?.replace(/"/g, ''),
          };
        }
      } catch (wasabiErr: any) {
        if (!isS3NotFoundError(wasabiErr)) {
          this.logger.warn(
            `[LEGACY WASABI READ] Failed reading unmigrated key="${objectKey}": ${wasabiErr?.message}`,
          );
        }
      }
    }

    return null;
  }

  async getObjectBuffer(refOrKey: string): Promise<Buffer | null> {
    const objectKey = this.resolveObjectKey(refOrKey);
    if (!objectKey) return null;

    // 1. Destination-first read from S3
    try {
      const res = await this.s3Client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: objectKey,
        }),
      );
      if (res.Body) {
        const bytes = await res.Body.transformToByteArray();
        return Buffer.from(bytes);
      }
      return null;
    } catch (err: any) {
      if (!isS3NotFoundError(err) || isS3BucketMissingError(err)) {
        throw this.wrapS3Error('GetObject', objectKey, err);
      }
    }

    // 2. Confirmed S3 404 miss -> optional legacy local/Wasabi read-only fallback (NEVER writes to local disk)
    if (this.legacyLocalFallback) {
      const localPath = resolveSafeLocalUploadPath(objectKey, this.legacyLocalRoots);
      if (localPath && existsSync(localPath)) {
        return readFileSync(localPath);
      }
    }

    if (this.legacyWasabiClient && this.legacyWasabiFallback) {
      try {
        const res = await this.legacyWasabiClient.send(
          new GetObjectCommand({
            Bucket: this.legacyWasabiBucket,
            Key: objectKey,
          }),
        );
        if (res.Body) {
          const bytes = await res.Body.transformToByteArray();
          return Buffer.from(bytes);
        }
      } catch (wasabiErr: any) {
        if (!isS3NotFoundError(wasabiErr)) {
          this.logger.warn(
            `[LEGACY WASABI BUFFER] Failed reading unmigrated key="${objectKey}": ${wasabiErr?.message}`,
          );
        }
      }
    }

    return null;
  }

  /**
   * Verifies S3 readiness using the configured sentinel object ('.health-check' by default).
   * Explicitly distinguishes missing sentinel vs access denial vs wrong region vs timeout/outage.
   */
  async checkHealth(): Promise<StorageHealthResult> {
    // 1. Validate bucket reachability & region
    try {
      await this.s3Client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch (err: any) {
      throw this.wrapS3Error('HeadBucket', this.bucket, err);
    }

    // 2. Verify sentinel object exists and is readable (HeadObject)
    const meta = await this.headObject(this.healthcheckKey);
    if (!meta) {
      throw new Error(
        `S3 sentinel object "${this.healthcheckKey}" is missing in bucket "${this.bucket}". Provision the healthcheck sentinel before marking readiness healthy.`,
      );
    }

    return {
      healthy: true,
      provider: 's3',
      bucket: this.bucket,
      region: this.region,
      sentinelKey: this.healthcheckKey,
    };
  }

  private wrapS3Error(operation: string, target: string, err: any): Error {
    if (isS3AccessDeniedError(err)) {
      return new Error(
        `S3 access denied during ${operation} on "${target}" (bucket=${this.bucket}, region=${this.region}): ${err?.message}`,
      );
    }
    if (isS3RegionMismatchError(err)) {
      return new Error(
        `S3 region mismatch during ${operation} on "${target}" (configured region=${this.region}, bucket=${this.bucket}): ${err?.message}`,
      );
    }
    if (isS3BucketMissingError(err)) {
      return new Error(
        `S3 bucket "${this.bucket}" does not exist in region "${this.region}": ${err?.message}`,
      );
    }
    if (err?.name === 'TimeoutError' || err?.code === 'ETIMEDOUT' || err?.code === 'ECONNABORTED') {
      return new Error(
        `S3 timeout during ${operation} on "${target}" (bucket=${this.bucket}, region=${this.region}): ${err?.message}`,
      );
    }
    return new Error(
      `S3 failure during ${operation} on "${target}": ${err?.name || 'Error'} - ${err?.message || 'Unknown error'}`,
    );
  }
}
