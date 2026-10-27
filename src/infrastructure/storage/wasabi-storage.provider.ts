import {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  HeadBucketCommand,
  CreateBucketCommand,
  GetObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { writeFileSync, existsSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { StorageProvider, UploadOptions } from './storage.provider';

@Injectable()
export class WasabiStorageProvider implements StorageProvider {
  private readonly logger = new Logger(WasabiStorageProvider.name);
  private readonly s3Client: S3Client;
  private readonly bucket: string;
  private readonly endpoint: string;
  private bucketChecked = false;
  private readonly signedUrlCache = new Map<string, { url: string; expiresAt: number }>();

  constructor(private readonly configService: ConfigService) {
    this.endpoint =
      this.configService.get<string>('storage.wasabi.endpoint') ||
      'https://s3.ap-southeast-1.wasabisys.com';
    const region =
      this.configService.get<string>('storage.wasabi.region') ||
      'ap-southeast-1';
    const accessKeyId =
      this.configService.get<string>('storage.wasabi.accessKey') || '';
    const secretAccessKey =
      this.configService.get<string>('storage.wasabi.secretKey') || '';
    this.bucket =
      this.configService.get<string>('storage.wasabi.bucket') ||
      'mubryx-technician-private';

    this.s3Client = new S3Client({
      endpoint: this.endpoint,
      region,
      credentials: {
        accessKeyId,
        secretAccessKey,
      },
      forcePathStyle: true, // Required for Wasabi / S3-compatible storage
    });

    this.logger.log(
      `Initialized WasabiStorageProvider for bucket: "${this.bucket}" at ${this.endpoint}`,
    );
  }

  private async ensureBucketExists(): Promise<void> {
    if (this.bucketChecked) return;
    try {
      await this.s3Client.send(new HeadBucketCommand({ Bucket: this.bucket }));
      this.bucketChecked = true;
    } catch (err: any) {
      const statusCode = err?.$metadata?.httpStatusCode;
      if (
        statusCode === 404 ||
        err?.name === 'NotFound' ||
        err?.name === 'NoSuchBucket'
      ) {
        this.logger.log(
          `Bucket "${this.bucket}" does not exist. Creating bucket on Wasabi...`,
        );
        try {
          await this.s3Client.send(
            new CreateBucketCommand({ Bucket: this.bucket }),
          );
          this.logger.log(
            `Successfully created bucket "${this.bucket}" on Wasabi.`,
          );
          this.bucketChecked = true;
        } catch (createErr: any) {
          this.logger.error(
            `Failed to create bucket "${this.bucket}": ${createErr?.message}`,
          );
        }
      } else {
        this.logger.warn(
          `HeadBucket check for "${this.bucket}" encountered warning: ${err?.message}`,
        );
        // Mark as checked to prevent infinite retry loops if bucket permissions allow Put but not Head
        this.bucketChecked = true;
      }
    }
  }

  async upload(options: UploadOptions): Promise<string> {
    await this.ensureBucketExists();

    const cleanKey = options.key.replace(/^\//, '');
    const localAccessibleUrl = `/public/uploads/${cleanKey}`;

    // 1. Always write to local public/uploads/ for guaranteed availability & fast delivery
    try {
      const localFilePath = join(process.cwd(), 'public', 'uploads', cleanKey);
      const parentDir = dirname(localFilePath);
      if (!existsSync(parentDir)) {
        mkdirSync(parentDir, { recursive: true });
      }
      writeFileSync(localFilePath, options.buffer);
      this.logger.log(`[STORAGE LOCAL MIRROR] File written to ${localFilePath}`);
    } catch (fsErr: any) {
      this.logger.warn(`[STORAGE LOCAL MIRROR] Warning: ${fsErr?.message}`);
    }

    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: options.key,
      Body: options.buffer,
      ContentType: options.mimeType,
    });

    const publicUrl = `${this.endpoint.replace(/\/$/, '')}/${this.bucket}/${cleanKey}`;

    try {
      await this.s3Client.send(command);
      this.logger.log(
        `[WASABI SUCCESS] File uploaded to Wasabi S3: ${publicUrl}`,
      );
      return publicUrl;
    } catch (err: any) {
      this.logger.warn(
        `[WASABI S3 FALLBACK] Remote Wasabi upload unavailable (${err?.message || 'Error'}). Using high-availability local storage URL: ${localAccessibleUrl}`,
      );
      return localAccessibleUrl;
    }
  }

  async delete(key: string): Promise<void> {
    await this.ensureBucketExists();

    let objectKey = key;
    if (key.startsWith('http://') || key.startsWith('https://')) {
      const urlParts = key.split(`${this.bucket}/`);
      if (urlParts.length > 1) {
        objectKey = urlParts[1];
      }
    }

    const command = new DeleteObjectCommand({
      Bucket: this.bucket,
      Key: objectKey,
    });

    await this.s3Client.send(command);
    this.logger.log(
      `[WASABI DELETE] Deleted object key from Wasabi S3: ${objectKey}`,
    );
  }

  async getSignedUrl(key: string, expiresInSeconds = 3600): Promise<string> {
    if (!key) return key;

    // Local mirror storage paths should never be presigned against Wasabi
    if (key.startsWith('/public/') || key.startsWith('public/')) {
      return key.startsWith('/') ? key : `/${key}`;
    }

    if (key.startsWith('http://') || key.startsWith('https://')) {
      if (!key.includes(this.bucket)) {
        return key;
      }
    }

    let objectKey = key;
    if (key.startsWith('http://') || key.startsWith('https://')) {
      const urlParts = key.split(`${this.bucket}/`);
      if (urlParts.length > 1) {
        objectKey = urlParts[1];
      }
    }

    const now = Date.now();
    const cacheKey = `${objectKey}:${expiresInSeconds}`;
    const cached = this.signedUrlCache.get(cacheKey);
    // Return cached URL if it still has at least 60 seconds validity
    if (cached && cached.expiresAt > now + 60000) {
      return cached.url;
    }

    // Presigning an S3 URL is purely offline HMAC signature generation; no remote bucket call needed.
    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: objectKey,
    });

    const url = await getSignedUrl(this.s3Client, command, {
      expiresIn: expiresInSeconds,
    });

    this.signedUrlCache.set(cacheKey, {
      url,
      expiresAt: now + expiresInSeconds * 1000,
    });

    return url;
  }

  async exists(key: string): Promise<boolean> {
    await this.ensureBucketExists();

    let objectKey = key;
    if (key.startsWith('http://') || key.startsWith('https://')) {
      const urlParts = key.split(`${this.bucket}/`);
      if (urlParts.length > 1) {
        objectKey = urlParts[1];
      }
    }

    try {
      await this.s3Client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: objectKey }),
      );
      return true;
    } catch {
      return false;
    }
  }
}
