import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import {
  STORAGE_PROVIDER,
  StorageProvider,
} from '../../../infrastructure/storage/storage.provider';
import {
  signResource,
  verifyResourceSignature,
} from '../../../common/security/signed-url.util';

/** Accepted photo types, detected from the bytes (never the client's claim). */
const IMAGE_SIGNATURES: Array<{
  mime: string;
  ext: string;
  test: (b: Buffer) => boolean;
}> = [
  {
    mime: 'image/jpeg',
    ext: 'jpg',
    test: (b) =>
      b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  },
  {
    mime: 'image/png',
    ext: 'png',
    test: (b) =>
      b.length > 8 &&
      b
        .subarray(0, 8)
        .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  },
  {
    mime: 'image/webp',
    ext: 'webp',
    test: (b) =>
      b.length > 12 &&
      b.subarray(0, 4).toString('ascii') === 'RIFF' &&
      b.subarray(8, 12).toString('ascii') === 'WEBP',
  },
];

export function sniffImage(
  buffer: Buffer,
): { mime: string; ext: string } | null {
  for (const sig of IMAGE_SIGNATURES)
    if (sig.test(buffer)) return { mime: sig.mime, ext: sig.ext };
  return null;
}

/** Signed links stay valid long enough to view a request, short enough to not leak. */
export const MEDIA_URL_TTL_SECONDS = 15 * 60;

export const mediaResource = (attachmentId: string) =>
  `b2b-media:${attachmentId}`;

/**
 * Photo bytes for B2B service requests. Objects are private (S3 in
 * production). Viewers receive short-lived links only after the API has
 * authorized them for the request: a presigned S3 URL, or — with the local
 * mock/legacy providers — an HMAC-signed `/api/v1/b2b-media/:id` link served
 * by this backend.
 */
@Injectable()
export class B2bWorkOrderMediaService {
  private readonly logger = new Logger(B2bWorkOrderMediaService.name);
  private readonly useS3Presign: boolean;

  constructor(
    @Inject(STORAGE_PROVIDER) private readonly storage: StorageProvider,
    config: ConfigService,
  ) {
    this.useS3Presign =
      (config.get<string>('storage.provider') || 'mock') === 's3';
  }

  objectKey(organizationId: string, ext: string): string {
    return `b2b/${organizationId}/work-orders/${crypto.randomUUID()}.${ext}`;
  }

  async put(
    key: string,
    buffer: Buffer,
    mime: string,
    meta: Record<string, string>,
  ) {
    await this.storage.upload({
      key,
      buffer,
      mimeType: mime,
      isPrivate: true,
      metadata: meta,
    });
  }

  /** Best-effort deletion (objects are unreachable once their row is gone). */
  async removeMany(keys: string[]): Promise<void> {
    await Promise.all(
      keys.map((k) =>
        this.storage
          .delete(k)
          .catch((err: unknown) =>
            this.logger.warn(
              `Could not delete B2B media ${k}: ${(err as Error)?.message}`,
            ),
          ),
      ),
    );
  }

  async urlFor(att: { id: string; storageKey: string }): Promise<string> {
    if (this.useS3Presign) {
      try {
        return await this.storage.getSignedUrl(
          att.storageKey,
          MEDIA_URL_TTL_SECONDS,
        );
      } catch (err) {
        this.logger.warn(
          `Presign failed for ${att.id}, using signed API link: ${(err as Error)?.message}`,
        );
      }
    }
    const { exp, sig } = signResource(
      mediaResource(att.id),
      MEDIA_URL_TTL_SECONDS,
    );
    return `/api/v1/b2b-media/${att.id}?exp=${exp}&sig=${encodeURIComponent(sig)}`;
  }

  async urlsFor<
    T extends {
      id: string;
      storageKey: string;
      mimeType: string;
      sizeBytes: number;
    },
  >(atts: T[]) {
    return Promise.all(
      atts.map(async (a) => ({
        id: a.id,
        mimeType: a.mimeType,
        sizeBytes: a.sizeBytes,
        url: await this.urlFor(a),
      })),
    );
  }

  verify(attachmentId: string, exp: unknown, sig: unknown): boolean {
    return verifyResourceSignature(mediaResource(attachmentId), exp, sig);
  }

  async read(key: string): Promise<Buffer | null> {
    if (this.storage.getObjectBuffer) return this.storage.getObjectBuffer(key);
    return null;
  }
}
