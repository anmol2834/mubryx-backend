import type { Readable } from 'stream';

export interface UploadOptions {
  key: string;
  buffer: Buffer;
  mimeType: string;
  isPrivate?: boolean;
  metadata?: Record<string, string>;
}

export interface StoredObjectMetadata {
  size: number;
  eTag?: string;
  contentType?: string;
  metadata?: Record<string, string>;
}

export interface StoredObjectStream {
  stream: Readable;
  contentType?: string;
  contentLength?: number;
  eTag?: string;
}

export interface StorageHealthResult {
  healthy: boolean;
  provider: string;
  bucket?: string;
  region?: string;
  sentinelKey?: string;
}

export abstract class StorageProvider {
  abstract upload(options: UploadOptions): Promise<string>;
  abstract delete(key: string): Promise<void>;
  abstract getSignedUrl(key: string, expiresInSeconds?: number): Promise<string>;
  abstract exists(key: string): Promise<boolean>;
  getObjectBuffer?(key: string): Promise<Buffer | null>;
  getObjectStream?(key: string): Promise<StoredObjectStream | null>;
  headObject?(key: string): Promise<StoredObjectMetadata | null>;
  checkHealth?(): Promise<StorageHealthResult>;
}

export const STORAGE_PROVIDER = 'STORAGE_PROVIDER';
