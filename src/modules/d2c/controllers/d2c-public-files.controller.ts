import {
  Controller,
  Get,
  NotFoundException,
  Param,
  Req,
  Res,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { createReadStream, existsSync, statSync } from 'fs';
import { basename, extname, join } from 'path';
import { PrismaService } from '../../../prisma/prisma.service';

/**
 * High-performance Public Media & Document Streaming Controller.
 * Ensures zero-configuration static file delivery for appliance photos and legal PDFs.
 * Bypasses global prefix issues and handles both local dev (LAN IP) and production (api.mubryx.com).
 */
@ApiTags('D2C Public Storage Streamer')
@Controller()
export class D2cPublicFilesController {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Universal Public Upload Streamer.
   * Handles:
   *   GET /public/uploads/*
   *   GET /api/v1/public/uploads/*
   */
  @Get('public/uploads/*')
  async servePublicUpload(@Req() req: any, @Res() res: any) {
    return this.streamFileFromUrl(req.url, res);
  }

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
  @Get('d2c/documents/:id/download')
  async downloadDocumentDirect(@Param('id') docId: string, @Res() res: any) {
    return this.streamDocumentDownload(docId, res);
  }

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
      'Cache-Control': 'public, max-age=2592000, immutable',
    });

    createReadStream(fullDiskPath).pipe(res.raw);
  }

  private async streamDocumentDownload(docId: string, res: any) {
    const evidence = await this.prisma.d2cJobEvidence.findUnique({
      where: { id: docId },
      include: { job: true },
    });

    if (!evidence) {
      throw new NotFoundException(`Document evidence "${docId}" not found.`);
    }

    // Try resolving on local mirror first
    let filePath = join(process.cwd(), 'public', 'uploads', evidence.objectKey || '');
    if (!existsSync(filePath) && evidence.fileUrl) {
      const marker = '/public/uploads/';
      const idx = evidence.fileUrl.indexOf(marker);
      if (idx !== -1) {
        const sub = evidence.fileUrl.substring(idx + marker.length);
        filePath = join(process.cwd(), 'public', 'uploads', sub);
      }
    }

    // Fallback search by filename
    if (!existsSync(filePath) && evidence.fileUrl) {
      const fname = basename(evidence.fileUrl);
      filePath = join(
        process.cwd(),
        'public',
        'uploads',
        'd2c',
        'jobs',
        evidence.jobId,
        'evidence',
        fname,
      );
    }

    if (existsSync(filePath)) {
      const ext = extname(filePath).toLowerCase();
      const customerClean = (evidence.job?.customerName || 'Customer')
        .replace(/[^a-zA-Z0-9]/g, '_')
        .replace(/_+/g, '_');
      const standardFilename = `${customerClean}_${evidence.type}${ext}`;
      const stat = statSync(filePath);

      res.raw.writeHead(200, {
        'Content-Type': evidence.mimeType || 'application/octet-stream',
        'Content-Length': stat.size,
        'Content-Disposition': `attachment; filename="${standardFilename}"`,
        'Access-Control-Allow-Origin': '*',
      });

      createReadStream(filePath).pipe(res.raw);
      return;
    }

    // If file is stored on remote S3
    if (evidence.fileUrl && evidence.fileUrl.startsWith('http')) {
      return res.redirect(evidence.fileUrl);
    }

    throw new NotFoundException('Document file content is currently unavailable.');
  }
}
