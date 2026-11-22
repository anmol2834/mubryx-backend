import {
  Controller,
  Get,
  NotFoundException,
  Param,
  Req,
  Res,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { createReadStream, existsSync, mkdirSync, statSync, writeFileSync } from 'fs';
import { basename, dirname, extname, join } from 'path';
import { PrismaService } from '../../../prisma/prisma.service';

import { Public } from '../../../common/decorators/public.decorator';
import { Roles } from '../../../common/decorators/roles.decorator';
import { UserRole } from '../../../common/enums/user-role.enum';
/**
 * High-performance Public Media & Document Streaming Controller.
 * Ensures zero-configuration static file delivery for appliance photos and legal PDFs.
 * Bypasses global prefix issues and handles both local dev (LAN IP) and production (api.mubryx.com).
 * Includes cross-environment peer mirroring (pulls missing files from live production mirror).
 */
@ApiTags('D2C Public Storage Streamer')
@Controller()
export class D2cPublicFilesController {
  private readonly liveProductionBase = 'https://api.mubryx.com';

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Universal Public Upload Streamer.
   * Handles:
   *   GET /public/uploads/*
   *   GET /api/v1/public/uploads/*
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
    const marker = '/public/uploads/';
    const idx = rawUrl.indexOf(marker);
    if (idx === -1) {
      throw new NotFoundException('Invalid file request path.');
    }

    const relativeSubPath = rawUrl.substring(idx + marker.length).split('?')[0];
    const decodedSubPath = decodeURIComponent(relativeSubPath).replace(/\.\./g, '');
    const fullDiskPath = join(process.cwd(), 'public', 'uploads', decodedSubPath);

    // If missing on local disk, attempt automatic pull from production host mirror
    if (!existsSync(fullDiskPath)) {
      await this.tryFetchFromRemoteMirror(decodedSubPath, fullDiskPath);
    }

    if (!existsSync(fullDiskPath)) {
      throw new NotFoundException(`File not found: ${decodedSubPath}`);
    }

    const ext = extname(fullDiskPath).toLowerCase();
    let contentType = 'application/octet-stream';
    if (ext === '.pdf') {
      contentType = 'application/pdf';
    } else if (ext === '.jpg' || ext === '.jpeg') {
      contentType = 'image/jpeg';
    } else if (ext === '.png') {
      contentType = 'image/png';
    } else if (ext === '.webp') {
      contentType = 'image/webp';
    }

    const stat = statSync(fullDiskPath);

    res.raw.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': stat.size,
      'Content-Disposition': 'inline',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Expose-Headers': 'Content-Disposition, Content-Length',
      'Cache-Control': 'private, max-age=300',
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

    // Try resolving on local mirror first
    let filePath = join(process.cwd(), 'public', 'uploads', target.objectKey || '');
    if (!existsSync(filePath) && target.fileUrl) {
      const marker = '/public/uploads/';
      const idx = target.fileUrl.indexOf(marker);
      if (idx !== -1) {
        const sub = target.fileUrl.substring(idx + marker.length);
        filePath = join(process.cwd(), 'public', 'uploads', sub.replace(/\.\./g, ''));
      }
    }

    // Fallback search by filename in expected directories
    if (!existsSync(filePath) && target.fileUrl) {
      const fname = basename(target.fileUrl);
      filePath = join(
        process.cwd(),
        'public',
        'uploads',
        'd2c',
        'jobs',
        target.jobId,
        isDoc ? 'documents' : 'evidence',
        fname,
      );
    }

    // If still missing locally, try fetching from peer production host (only in dev/local environment)
    if (!existsSync(filePath) && target.objectKey) {
      await this.tryFetchFromRemoteMirror(target.objectKey, filePath);
    }

    if (existsSync(filePath)) {
      const ext = extname(filePath).toLowerCase() || (target.mimeType?.includes('pdf') ? '.pdf' : '.jpg');
      const standardFilename = `${customerClean}_${friendlyDocName}${ext}`;
      const stat = statSync(filePath);

      res.raw.writeHead(200, {
        'Content-Type': target.mimeType || 'application/octet-stream',
        'Content-Length': stat.size,
        'Content-Disposition': `attachment; filename="${standardFilename}"`,
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Expose-Headers': 'Content-Disposition, Content-Length',
      });

      createReadStream(filePath).pipe(res.raw);
      return;
    }

    // If file is stored on remote HTTP S3/Wasabi and accessible
    if (target.fileUrl && target.fileUrl.startsWith('http')) {
      try {
        const remoteRes = await fetch(target.fileUrl, { signal: AbortSignal.timeout(5000) });
        if (remoteRes.ok) {
          const buffer = Buffer.from(await remoteRes.arrayBuffer());
          const ext = target.mimeType?.includes('pdf') ? '.pdf' : '.jpg';
          const standardFilename = `${customerClean}_${friendlyDocName}${ext}`;

          res.raw.writeHead(200, {
            'Content-Type': target.mimeType || 'application/octet-stream',
            'Content-Length': buffer.length,
            'Content-Disposition': `attachment; filename="${standardFilename}"`,
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Expose-Headers': 'Content-Disposition, Content-Length',
          });

          res.raw.end(buffer);
          return;
        }
      } catch {
        // Fallback to redirect
      }
      return res.redirect(target.fileUrl);
    }

    throw new NotFoundException(`Document file content for "${customerClean}_${friendlyDocName}" is currently unavailable.`);
  }

  private async tryFetchFromRemoteMirror(subPath: string, localDestination: string): Promise<boolean> {
    // CRITICAL: Prevent infinite self-referencing HTTP deadlock on production server!
    const isSelfProduction =
      process.env.NODE_ENV === 'production' ||
      existsSync('/home/ubuntu/mubryx/Mubryx-Server');
    if (isSelfProduction) {
      return false;
    }

    try {
      const cleanSub = subPath.startsWith('/') ? subPath.substring(1) : subPath;
      const remoteUrl = `${this.liveProductionBase}/public/uploads/${cleanSub}`;
      const resp = await fetch(remoteUrl, { signal: AbortSignal.timeout(3000) });
      if (resp.ok) {
        const buffer = Buffer.from(await resp.arrayBuffer());
        mkdirSync(dirname(localDestination), { recursive: true });
        writeFileSync(localDestination, buffer);
        return true;
      }
    } catch {
      // Remote mirror attempt failed gracefully
    }
    return false;
  }
}
