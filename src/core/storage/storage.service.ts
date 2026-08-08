import { Injectable, Logger, InternalServerErrorException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { S3Client, PutObjectCommand, DeleteObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

@Injectable()
export class StorageService {
  private s3Client: S3Client;
  private readonly logger = new Logger(StorageService.name);
  private bucket: string;

  constructor(private configService: ConfigService) {
    const endpoint = this.configService.get<string>('WASABI_ENDPOINT');
    const region = this.configService.get<string>('WASABI_REGION');
    const accessKeyId = this.configService.get<string>('WASABI_ACCESS_KEY');
    const secretAccessKey = this.configService.get<string>('WASABI_SECRET_KEY');
    this.bucket = this.configService.get<string>('WASABI_BUCKET') || 'mubryx-storage';

    if (!endpoint || !region || !accessKeyId || !secretAccessKey) {
      this.logger.warn('Wasabi credentials not fully configured in environment.');
    }

    this.s3Client = new S3Client({
      endpoint,
      region,
      credentials: {
        accessKeyId: accessKeyId || '',
        secretAccessKey: secretAccessKey || '',
      },
      forcePathStyle: true,
    });
  }

  async uploadBuffer(objectKey: string, buffer: Buffer, mimeType: string): Promise<string> {
    try {
      const command = new PutObjectCommand({
        Bucket: this.bucket,
        Key: objectKey,
        Body: buffer,
        ContentType: mimeType,
      });

      await this.s3Client.send(command);
      return objectKey;
    } catch (error) {
      console.error('S3 UPLOAD ERROR:', error);
      this.logger.error(`Failed to upload object: ${objectKey}`, error);
      throw new InternalServerErrorException('Could not upload file to storage');
    }
  }

  async generatePresignedUploadUrl(objectKey: string, contentType: string, expiresIn = 3600): Promise<string> {
    try {
      const command = new PutObjectCommand({
        Bucket: this.bucket,
        Key: objectKey,
        ContentType: contentType,
      });

      return await getSignedUrl(this.s3Client, command, { expiresIn });
    } catch (error) {
      this.logger.error(`Failed to generate upload URL for key: ${objectKey}`, error);
      throw new InternalServerErrorException('Could not generate upload URL');
    }
  }

  async generatePresignedDownloadUrl(objectKey: string, expiresIn = 3600): Promise<string> {
    try {
      const command = new GetObjectCommand({
        Bucket: this.bucket,
        Key: objectKey,
      });

      return await getSignedUrl(this.s3Client, command, { expiresIn });
    } catch (error) {
      this.logger.error(`Failed to generate download URL for key: ${objectKey}`, error);
      throw new InternalServerErrorException('Could not generate download URL');
    }
  }

  async deleteObject(objectKey: string): Promise<void> {
    try {
      const command = new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: objectKey,
      });
      await this.s3Client.send(command);
    } catch (error) {
      this.logger.error(`Failed to delete object: ${objectKey}`, error);
    }
  }
}
