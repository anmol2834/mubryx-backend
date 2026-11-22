export interface UploadOptions {
  key: string;
  buffer: Buffer;
  mimeType: string;
  isPrivate?: boolean;
}

export abstract class StorageProvider {
  abstract upload(options: UploadOptions): Promise<string>;
  abstract delete(key: string): Promise<void>;
  abstract getSignedUrl(key: string, expiresInSeconds?: number): Promise<string>;
  abstract exists(key: string): Promise<boolean>;
  getObjectBuffer?(key: string): Promise<Buffer | null>;
}

export const STORAGE_PROVIDER = 'STORAGE_PROVIDER';
