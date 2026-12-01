import { Injectable, Logger } from '@nestjs/common';
import { Readable } from 'stream';
import {
  StorageHealthResult,
  StorageProvider,
  StoredObjectMetadata,
  StoredObjectStream,
  UploadOptions,
} from './storage.provider';

@Injectable()
export class MockStorageProvider implements StorageProvider {
  private readonly logger = new Logger(MockStorageProvider.name);
  private readonly memoryStore = new Map<string, { buffer: Buffer; mimeType: string; metadata?: Record<string, string> }>();

  async upload(options: UploadOptions): Promise<string> {
    this.logger.debug(`[MOCK] Upload: ${options.key} (${options.mimeType})`);
    const cleanKey = options.key.replace(/^\/+/, '');
    this.memoryStore.set(cleanKey, {
      buffer: Buffer.from(options.buffer),
      mimeType: options.mimeType,
      metadata: options.metadata,
    });
    return `mock://storage/${cleanKey}`;
  }

  async delete(key: string): Promise<void> {
    this.logger.debug(`[MOCK] Delete: ${key}`);
    const cleanKey = key.replace(/^mock:\/\/storage\//, '').replace(/^\/+/, '');
    this.memoryStore.delete(cleanKey);
  }

  async getSignedUrl(key: string, expiresInSeconds = 3600): Promise<string> {
    this.logger.debug(`[MOCK] SignedUrl: ${key} expires=${expiresInSeconds}s`);
    const cleanKey = key.replace(/^mock:\/\/storage\//, '').replace(/^\/+/, '');
    return `mock://storage/${cleanKey}?expires=${expiresInSeconds}`;
  }

  async exists(key: string): Promise<boolean> {
    const cleanKey = key.replace(/^mock:\/\/storage\//, '').replace(/^\/+/, '');
    return this.memoryStore.has(cleanKey);
  }

  async headObject(key: string): Promise<StoredObjectMetadata | null> {
    const cleanKey = key.replace(/^mock:\/\/storage\//, '').replace(/^\/+/, '');
    const entry = this.memoryStore.get(cleanKey);
    if (!entry) return null;
    return {
      size: entry.buffer.length,
      contentType: entry.mimeType,
      metadata: entry.metadata,
    };
  }

  async getObjectBuffer(key: string): Promise<Buffer | null> {
    const cleanKey = key.replace(/^mock:\/\/storage\//, '').replace(/^\/+/, '');
    return this.memoryStore.get(cleanKey)?.buffer ?? null;
  }

  async getObjectStream(key: string): Promise<StoredObjectStream | null> {
    const cleanKey = key.replace(/^mock:\/\/storage\//, '').replace(/^\/+/, '');
    const entry = this.memoryStore.get(cleanKey);
    if (!entry) return null;
    return {
      stream: Readable.from(entry.buffer),
      contentType: entry.mimeType,
      contentLength: entry.buffer.length,
    };
  }

  async checkHealth(): Promise<StorageHealthResult> {
    return {
      healthy: true,
      provider: 'mock',
    };
  }
}
