import { BadRequestException, Inject, Injectable, Logger } from '@nestjs/common';
import * as crypto from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import {
  STORAGE_PROVIDER,
  StorageProvider,
} from '../../infrastructure/storage/storage.provider';
import {
  buildCatalogMediaUrl,
  CatalogMediaScope,
  inspectAndValidateCatalogImage,
  isValidCatalogMediaKey,
} from './catalog-media.util';

export interface UploadedCatalogMedia {
  imageKey: string;
  imageUrl: string;
  mimeType: string;
  sizeBytes: number;
  width: number;
  height: number;
}

@Injectable()
export class CatalogMediaService {
  private readonly logger = new Logger(CatalogMediaService.name);

  constructor(
    @Inject(STORAGE_PROVIDER) private readonly storage: StorageProvider,
    private readonly prisma: PrismaService,
  ) {}

  async uploadImage(params: {
    scope: CatalogMediaScope;
    entityId?: string;
    buffer: Buffer;
    declaredMimeType?: string;
    uploadedBy?: string;
  }): Promise<UploadedCatalogMedia> {
    const allowedScopes: CatalogMediaScope[] = ['services', 'categories', 'subcategories'];
    if (!allowedScopes.includes(params.scope)) {
      throw new BadRequestException('Invalid catalogue media scope.');
    }

    const info = inspectAndValidateCatalogImage(params.buffer, params.declaredMimeType);
    const safeEntityId = (params.entityId || 'draft')
      .replace(/[^A-Za-z0-9_-]/g, '')
      .slice(0, 64) || 'draft';
    const versionToken = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    const objectKey = `catalog/${params.scope}/${safeEntityId}/${versionToken}.${info.extension}`;

    const storedKey = await this.storage.upload({
      key: objectKey,
      buffer: params.buffer,
      mimeType: info.mimeType,
      isPrivate: false,
      metadata: {
        scope: params.scope,
        entityId: safeEntityId,
        width: String(info.width),
        height: String(info.height),
        ...(params.uploadedBy ? { uploadedBy: params.uploadedBy } : {}),
      },
    });

    // Verify object creation when provider supports headObject/exists
    if (typeof this.storage.exists === 'function') {
      const ok = await this.storage.exists(storedKey).catch(() => true);
      if (!ok) {
        this.logger.error(`[CatalogMedia] Post-upload verification failed for key="${storedKey}"`);
        throw new BadRequestException('Uploaded image could not be verified in storage.');
      }
    }

    return {
      imageKey: storedKey,
      imageUrl: buildCatalogMediaUrl(storedKey),
      mimeType: info.mimeType,
      sizeBytes: params.buffer.length,
      width: info.width,
      height: info.height,
    };
  }

  /**
   * Checks whether any catalogue table or B2B snapshot still references `imageKey`.
   * Only deletes unreferenced obsolete keys after DB commits.
   */
  async cleanupUnreferencedKey(imageKey: string | null | undefined): Promise<boolean> {
    if (!imageKey || !isValidCatalogMediaKey(imageKey)) return false;

    try {
      const mediaPath = `/api/v1/catalog-media/${imageKey}`;
      const [svcRefs, catRefs, subRefs, woRefs] = await Promise.all([
        this.prisma.service.count({
          where: {
            OR: [{ imageKey }, { image: { contains: imageKey } }],
          },
        }),
        this.prisma.category.count({
          where: {
            OR: [{ imageKey }, { image: { contains: imageKey } }],
          },
        }),
        this.prisma.subCategory.count({
          where: {
            OR: [{ imageKey }, { image: { contains: imageKey } }],
          },
        }),
        this.prisma.b2bWorkOrder.count({
          where: {
            OR: [
              { serviceImage: { contains: imageKey } },
              { categoryImage: { contains: imageKey } },
              { serviceImage: mediaPath },
              { categoryImage: mediaPath },
            ],
          },
        }),
      ]);

      if (svcRefs + catRefs + subRefs + woRefs > 0) {
        return false;
      }

      await this.storage.delete(imageKey);
      this.logger.log(`[CatalogMedia] Retired unreferenced object key="${imageKey}"`);
      return true;
    } catch (err: any) {
      this.logger.warn(
        `[CatalogMedia] Deferred cleanup failed for key="${imageKey}": ${err?.message}`,
      );
      return false;
    }
  }

  async readMediaObject(objectKey: string) {
    if (!isValidCatalogMediaKey(objectKey)) return null;
    if (typeof this.storage.getObjectStream === 'function') {
      const streamed = await this.storage.getObjectStream(objectKey);
      if (streamed) return { kind: 'stream' as const, ...streamed };
    }
    if (typeof this.storage.getObjectBuffer === 'function') {
      const buffer = await this.storage.getObjectBuffer(objectKey);
      if (buffer) {
        const ext = objectKey.split('.').pop()?.toLowerCase();
        const contentType =
          ext === 'png'
            ? 'image/png'
            : ext === 'webp'
              ? 'image/webp'
              : 'image/jpeg';
        return { kind: 'buffer' as const, buffer, contentType };
      }
    }
    return null;
  }
}
