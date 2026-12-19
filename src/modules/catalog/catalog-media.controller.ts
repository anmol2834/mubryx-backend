import { Controller, Get, NotFoundException, Param, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { Public } from '../../common/decorators/public.decorator';
import { CatalogMediaService } from './catalog-media.service';
import { isValidCatalogMediaKey } from './catalog-media.util';

/**
 * Public read-only delivery endpoint strictly scoped to `catalog/(services|categories|subcategories)/*`.
 * Keeps the AWS S3 bucket private and isolates invoices, KYC, technician docs, and B2B media.
 */
@Public()
@Controller('catalog-media')
export class CatalogMediaController {
  constructor(private readonly mediaService: CatalogMediaService) {}

  @Get('catalog/:scope/:entityId/:filename')
  async serveCatalogMedia(
    @Param('scope') scope: string,
    @Param('entityId') entityId: string,
    @Param('filename') filename: string,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ) {
    const key = `catalog/${scope}/${entityId}/${filename}`;
    if (!isValidCatalogMediaKey(key)) {
      reply.header('Cache-Control', 'no-store');
      throw new NotFoundException('Catalogue media not found');
    }

    const result = await this.mediaService.readMediaObject(key);
    if (!result) {
      reply.header('Cache-Control', 'no-store');
      throw new NotFoundException('Catalogue media not found');
    }

    const eTag = result.kind === 'stream' && result.eTag ? `"${result.eTag}"` : undefined;
    if (eTag && req.headers['if-none-match'] === eTag) {
      return reply.status(304).send();
    }

    const ext = filename.split('.').pop()?.toLowerCase();
    const fallbackMime =
      ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';

    reply
      .header('Content-Type', result.contentType || fallbackMime)
      .header('Cache-Control', 'public, max-age=31536000, immutable')
      .header('Cross-Origin-Resource-Policy', 'cross-origin')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox");

    if (eTag) {
      reply.header('ETag', eTag);
    }

    if (result.kind === 'stream') {
      if (result.contentLength !== undefined) {
        reply.header('Content-Length', String(result.contentLength));
      }
      return reply.send(result.stream);
    }

    reply.header('Content-Length', String(result.buffer.length));
    return reply.send(result.buffer);
  }
}
