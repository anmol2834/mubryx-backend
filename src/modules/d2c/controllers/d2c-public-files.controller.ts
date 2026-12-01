import {
  Controller,
  Get,
  Inject,
  NotFoundException,
  Optional,
  Param,
  Req,
  Res,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { createReadStream, existsSync, statSync } from 'fs';
import { basename, extname, join } from 'path';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  STORAGE_PROVIDER,
  StorageProvider,
} from '../../../infrastructure/storage/storage.provider';
import {
  extractCanonicalKey,
  resolveSafeLocalUploadPath,
} from '../../../infrastructure/storage/media-key.util';
import { extractRawUploadKey } from '../../../common/security/uploads-access.hook';

import { Public } from '../../../common/decorators/public.decorator';
import { Roles } from '../../../common/decorators/roles.decorator';
import { UserRole } from '../../../common/enums/user-role.enum';

function inferMimeFromKey(key: string): string {
  const ext = extname(key).toLowerCase();
  if (ext === '.pdf') return 'application/pdf';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  return 'application/octet-stream';
}

/**
 * Media & Document Streaming Controller for legacy `/uploads/*`, `/public/uploads/*`
 * URLs and authenticated `/d2c/documents/:id/download` endpoints.
 * Reads from configured S3/object storage first, then local disk if present.
 */
@ApiTags('D2C Public Storage Streamer')
@Controller()
export class D2cPublicFilesController {
  constructor(
    private readonly prisma: PrismaService,
    @Optional()
    @Inject(STORAGE_PROVIDER)
    private readonly storageProvider?: StorageProvider,
  ) {}

  /**
   * Universal Upload Streamer.
   * Handles:
   *   GET /public/uploads/*
   *   GET /api/v1/public/uploads/*
   *   GET /uploads/*
   *   GET /api/v1/uploads/*
   */
  @Public()
  @Get('public/uploads/*')
  async servePublicUpload(@Req() req: any, @Res() res: any) {
    return this.streamFileFromUrl(req.url, res);
  }

  @Public()
  @Get('api/v1/public/uploads/*')
  async serveApiPrefixedUpload(@Req() req: any, @Res() res: any) {
    return this.streamFileFromUrl(req.url, res);
  }

  @Public()
  @Get('uploads/*')
  async serveRootUpload(@Req() req: any, @Res() res: any) {
    return this.streamFileFromUrl(req.url, res);
  }

  @Public()
  @Get('api/v1/uploads/*')
  async serveApiUpload(@Req() req: any, @Res() res: any) {
    return this.streamFileFromUrl(req.url, res);
  }

  /**
   * Standardized Admin Document Downloader.
   * Handles:
   *   GET /d2c/documents/:id/download
   *   GET /api/v1/d2c/documents/:id/download
   */
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @Get('d2c/documents/:id/download')
  async downloadDocumentDirect(@Param('id') docId: string, @Res() res: any) {
    return this.streamDocumentDownload(docId, res);
  }

  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @Get('api/v1/d2c/documents/:id/download')
  async downloadDocumentApi(@Param('id') docId: string, @Res() res: any) {
    return this.streamDocumentDownload(docId, res);
  }

  // -------------------------------------------------------------------------
  // Helper Implementations
  // -------------------------------------------------------------------------

  private async streamFileFromUrl(rawUrl: string, res: any) {
    const objectKey = extractRawUploadKey(rawUrl);
    if (!objectKey) {
      throw new NotFoundException('Invalid file request path.');
    }

    const defaultContentType = inferMimeFromKey(objectKey);

    if (this.storageProvider?.getObjectStream) {
      const obj = await this.storageProvider.getObjectStream(objectKey);
      if (obj) {
        const headers: Record<string, string | number> = {
          'Content-Type': obj.contentType || defaultContentType,
          'Content-Disposition': 'inline',
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
          'Access-Control-Expose-Headers': 'Content-Disposition, Content-Length',
          'Cache-Control': 'private, no-store',
        };
        if (typeof obj.contentLength === 'number') {
          headers['Content-Length'] = obj.contentLength;
        }
        res.raw.writeHead(200, headers);
        obj.stream.pipe(res.raw);
        return;
      }
    } else if (this.storageProvider?.getObjectBuffer) {
      const buf = await this.storageProvider.getObjectBuffer(objectKey);
      if (buf) {
        res.raw.writeHead(200, {
          'Content-Type': defaultContentType,
          'Content-Length': buf.length,
          'Content-Disposition': 'inline',
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
          'Access-Control-Expose-Headers': 'Content-Disposition, Content-Length',
          'Cache-Control': 'private, no-store',
        });
        res.raw.end(buf);
        return;
      }
    }

    const fullDiskPath = resolveSafeLocalUploadPath(objectKey);
    if (!fullDiskPath || !existsSync(fullDiskPath)) {
      throw new NotFoundException(`File not found: ${objectKey}`);
    }

    const stat = statSync(fullDiskPath);

    res.raw.writeHead(200, {
      'Content-Type': defaultContentType,
      'Content-Length': stat.size,
      'Content-Disposition': 'inline',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Expose-Headers': 'Content-Disposition, Content-Length',
      'Cache-Control': 'private, no-store',
    });

    createReadStream(fullDiskPath).pipe(res.raw);
  }

  private async streamDocumentDownload(docId: string, res: any) {
    // 1. Check D2cJobEvidence
    const evidence = await this.prisma.d2cJobEvidence.findUnique({
      where: { id: docId },
      include: { job: true },
    });

    // 2. Check D2cJobDocument if evidence not found
    let doc: any = null;
    if (!evidence) {
      doc = await this.prisma.d2cJobDocument.findUnique({
        where: { id: docId },
        include: { job: true },
      });
    }

    if (!evidence && !doc) {
      throw new NotFoundException(`Document or evidence "${docId}" not found.`);
    }

    const target = evidence || doc;
    const isDoc = !evidence;
    const customerClean = (target.job?.customerName || 'Customer')
      .replace(/[^a-zA-Z0-9]/g, '_')
      .replace(/_+/g, '_');

    // Standardized business document naming (<Customer>_<DocType>.<ext>)
    const rawDocType = isDoc ? (target.documentName || 'DOCUMENT') : target.type;
    const upper = (rawDocType || '').toUpperCase();
    let friendlyDocName = 'document';
    if (
      upper === 'JOB_SHEET_DOCUMENT' ||
      upper.includes('BILL') ||
      upper.includes('INVOICE') ||
      upper.includes('SHEET')
    ) {
      friendlyDocName = 'bill';
    } else if (
      upper === 'NAMEPLATE_SCAN' ||
      upper.includes('MODEL') ||
      upper.includes('PLATE') ||
      upper.includes('BARCODE')
    ) {
      friendlyDocName = 'model';
    } else if (
      upper === 'PRE_INSPECTION_PHOTO' ||
      upper.includes('HAPPY') ||
      upper.includes('CODE') ||
      upper.includes('INSPECTION') ||
      upper.includes('PRE')
    ) {
      friendlyDocName = 'happycode';
    } else if (
      upper === 'POST_REPAIR_PHOTO' ||
      upper.includes('DEMO') ||
      upper.includes('WORKING') ||
      upper.includes('REPAIR') ||
      upper.includes('POST')
    ) {
      friendlyDocName = 'demo';
    } else {
      friendlyDocName = rawDocType.toLowerCase().replace(/[^a-z0-9_-]/g, '_');
    }

    const objectKey = extractCanonicalKey(target.objectKey || target.fileUrl);
    const inferredExt =
      (objectKey ? extname(objectKey).toLowerCase() : '') ||
      (target.mimeType?.includes('pdf') ? '.pdf' : '.jpg');
    const standardFilename = `${customerClean}_${friendlyDocName}${inferredExt}`;

    if (objectKey) {
      if (this.storageProvider?.getObjectStream) {
        const obj = await this.storageProvider.getObjectStream(objectKey);
        if (obj) {
          const headers: Record<string, string | number> = {
            'Content-Type':
              target.mimeType || obj.contentType || 'application/octet-stream',
            'Content-Disposition': `attachment; filename="${standardFilename}"`,
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Expose-Headers': 'Content-Disposition, Content-Length',
            'Cache-Control': 'private, no-store',
          };
          if (typeof obj.contentLength === 'number') {
            headers['Content-Length'] = obj.contentLength;
          }
          res.raw.writeHead(200, headers);
          obj.stream.pipe(res.raw);
          return;
        }
      } else if (this.storageProvider?.getObjectBuffer) {
        const buffer = await this.storageProvider.getObjectBuffer(objectKey);
        if (buffer) {
          res.raw.writeHead(200, {
            'Content-Type': target.mimeType || 'application/octet-stream',
            'Content-Length': buffer.length,
            'Content-Disposition': `attachment; filename="${standardFilename}"`,
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Expose-Headers': 'Content-Disposition, Content-Length',
            'Cache-Control': 'private, no-store',
          });
          res.raw.end(buffer);
          return;
        }
      }
    }

    const candidatePaths: Array<string | null> = [
      objectKey ? resolveSafeLocalUploadPath(objectKey) : null,
      target.fileUrl
        ? resolveSafeLocalUploadPath(
            `d2c/jobs/${target.jobId}/${isDoc ? 'documents' : 'evidence'}/${basename(target.fileUrl)}`,
          )
        : null,
    ];

    for (const candidate of candidatePaths) {
      if (candidate && existsSync(candidate)) {
        const stat = statSync(candidate);
        res.raw.writeHead(200, {
          'Content-Type': target.mimeType || 'application/octet-stream',
          'Content-Length': stat.size,
          'Content-Disposition': `attachment; filename="${standardFilename}"`,
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Expose-Headers': 'Content-Disposition, Content-Length',
          'Cache-Control': 'private, no-store',
        });
        createReadStream(candidate).pipe(res.raw);
        return;
      }
    }

    throw new NotFoundException(
      `Document file content for "${customerClean}_${friendlyDocName}" is currently unavailable.`,
    );
  }
}
