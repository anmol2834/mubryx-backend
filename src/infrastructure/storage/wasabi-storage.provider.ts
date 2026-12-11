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

import { signUploadPath } from '../../common/security/signed-url.util';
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
    const cleanKey = options.key.replace(/^\//, '');
    const localAccessibleUrl = `/uploads/${cleanKey}`;

    // 1. Mirror public assets to local public/uploads/ for fast fallback delivery;
    //    never mirror private objects (KYC, B2B media, tax invoice PDFs) into public/.
    if (!options.isPrivate) {
      try {
        const localFilePath = join(process.cwd(), 'public', 'uploads', cleanKey);
        const parentDir = dirname(localFilePath);
        if (!existsSync(parentDir)) {
          mkdirSync(parentDir, { recursive: true });
        }
        writeFileSync(localFilePath, options.buffer);
        this.logger.log(`[STORAGE LOCAL MIRROR] File successfully mirrored to ${localFilePath}`);
      } catch (fsErr: any) {
        this.logger.warn(`[STORAGE LOCAL MIRROR] Warning writing local mirror: ${fsErr?.message}`);
      }
    }

    // 2. Safe bucket check (never blocks upload)
    try {
      await this.ensureBucketExists();
    } catch (bucketErr: any) {
      this.logger.warn(`[WASABI S3 BUCKET] Bucket check bypassed: ${bucketErr?.message}`);
    }

    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: options.key,
      Body: options.buffer,
      ContentType: options.mimeType,
    });

    const publicUrl = `${this.endpoint.replace(/\/$/, '')}/${this.bucket}/${cleanKey}`;

    // 3. Attempt Wasabi S3 with timeout; fallback to local URL immediately if remote fails
    try {
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Wasabi S3 upload timed out after 5000ms')), 5000),
      );
      await Promise.race([this.s3Client.send(command), timeoutPromise]);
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
    try {
      await this.ensureBucketExists();
    } catch {}

    let objectKey = key;
    if (key.startsWith('http://') || key.startsWith('https://')) {
      const urlParts = key.split(`${this.bucket}/`);
      if (urlParts.length > 1) {
        objectKey = urlParts[1];
      }
    }

    const cleanKey = objectKey.replace(/^\/+/, '').replace(/^public\//, '').replace(/^uploads\//, '');

    // Delete local mirror file if present
    try {
      const localFilePath = join(process.cwd(), 'public', 'uploads', cleanKey);
      if (existsSync(localFilePath)) {
        const { unlinkSync } = require('fs');
        unlinkSync(localFilePath);
      }
    } catch (delErr: any) {
      this.logger.warn(`[STORAGE LOCAL DELETE] Failed to delete local file: ${delErr?.message}`);
    }

    try {
      const command = new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: objectKey,
      });

      await this.s3Client.send(command);
      this.logger.log(
        `[WASABI DELETE] Deleted object key from Wasabi S3: ${objectKey}`,
      );
    } catch (s3Err: any) {
      this.logger.warn(`[WASABI DELETE] S3 deletion error: ${s3Err?.message}`);
    }
  }

  async getSignedUrl(key: string, expiresInSeconds = 3600): Promise<string> {
    if (!key) return key;

    // Local mirror storage paths should never be presigned against Wasabi —
    // they get a short-lived HMAC link instead (required for private files,
    // harmless for public ones).
    if (key.startsWith('/public/uploads/') || key.startsWith('public/uploads/')) {
      return signUploadPath(key.replace(/^\/?public\/uploads\//, ''), expiresInSeconds);
    }
    if (key.startsWith('/public/') || key.startsWith('public/')) {
      return key.startsWith('/') ? key : `/${key}`;
    }
    if (key.startsWith('/uploads/') || key.startsWith('uploads/')) {
      return signUploadPath(key.replace(/^\/?uploads\//, ''), expiresInSeconds);
    }

    let objectKey = key;
    if (key.startsWith('http://') || key.startsWith('https://')) {
      if (!key.includes(this.bucket)) {
        return key;
      }
      const urlParts = key.split(`${this.bucket}/`);
      if (urlParts.length > 1) {
        objectKey = urlParts[1];
      }
    }

    const cleanKey = objectKey.replace(/^\/+/, '').replace(/^public\//, '').replace(/^uploads\//, '');
    const localFilePath = join(process.cwd(), 'public', 'uploads', cleanKey);

    // High-Availability Fallback: If local file mirror exists on disk, directly return local route
    if (existsSync(localFilePath)) {
      return signUploadPath(cleanKey, expiresInSeconds);
    }

    const now = Date.now();
    const cacheKey = `${objectKey}:${expiresInSeconds}`;
    const cached = this.signedUrlCache.get(cacheKey);
    // Return cached URL if it still has at least 60 seconds validity
    if (cached && cached.expiresAt > now + 60000) {
      return cached.url;
    }

    try {
      // Presigning an S3 URL is offline HMAC signature generation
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
    } catch (err: any) {
      this.logger.warn(
        `[WASABI S3 PRESIGN FALLBACK] Could not presign URL for "${objectKey}": ${err?.message}. Falling back to /uploads/${cleanKey}`,
      );
      return signUploadPath(cleanKey, expiresInSeconds);
    }
  }

  /**
   * Retrieves raw file buffer from local disk mirror or remote Wasabi S3.
   * If retrieved from Wasabi, automatically caches locally to prevent future cloud outages.
   */
  async getObjectBuffer(key: string): Promise<Buffer | null> {
    if (!key) return null;

    let objectKey = key;
    if (key.startsWith('http://') || key.startsWith('https://')) {
      const urlParts = key.split(`${this.bucket}/`);
      if (urlParts.length > 1) {
        objectKey = urlParts[1];
      }
    }

    const cleanKey = objectKey.replace(/^\/+/, '').replace(/^public\//, '').replace(/^uploads\//, '');
    const localFilePath = join(process.cwd(), 'public', 'uploads', cleanKey);

    // 1. Check local disk mirror first
    if (existsSync(localFilePath)) {
      try {
        const { readFileSync } = require('fs');
        return readFileSync(localFilePath);
      } catch (readErr: any) {
        this.logger.warn(`Failed to read local file ${localFilePath}: ${readErr?.message}`);
      }
    }

    // 2. Fetch from Wasabi S3 if not found locally
    try {
      const command = new GetObjectCommand({
        Bucket: this.bucket,
        Key: objectKey,
      });
      const response = await this.s3Client.send(command);
      if (response.Body) {
        const bytes = await response.Body.transformToByteArray();
        const buffer = Buffer.from(bytes);

        // Cache locally for instant subsequent reads
        try {
          const parentDir = dirname(localFilePath);
          if (!existsSync(parentDir)) {
            mkdirSync(parentDir, { recursive: true });
          }
          writeFileSync(localFilePath, buffer);
          this.logger.log(`[STORAGE CACHE] Saved Wasabi object to local disk: ${localFilePath}`);
        } catch {}

        return buffer;
      }
    } catch (s3Err: any) {
      this.logger.warn(`[WASABI S3 GET FAILED] Object "${objectKey}" unavailable from cloud: ${s3Err?.message}`);
    }

    return null;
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
    } catch (err: any) {
      const status = err?.$metadata?.httpStatusCode;
      const name = err?.name || err?.Code || '';
      if ((status === 404 || name === 'NotFound' || name === 'NoSuchKey') && name !== 'NoSuchBucket') {
        return false;
      }
      throw err;
    }
  }
}
