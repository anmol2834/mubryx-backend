import { Controller, Get, Param, Query, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { Public } from '../../../common/decorators/public.decorator';
import { PrismaService } from '../../../prisma/prisma.service';
import { B2bWorkOrderMediaService } from '../services/b2b-work-order-media.service';

/**
 * GET /api/v1/b2b-media/:id?exp=&sig= — photo bytes for a B2B service
 * request. Public on purpose (an <img> cannot send the B2B cookie across
 * origins or the admin bearer), but every link is HMAC-signed for one
 * attachment and expires in minutes; links are issued only by the
 * authorized portal/admin APIs. Unsigned, expired or tampered links get a
 * plain 404, as do unknown IDs.
 */
@Public()
@Controller('b2b-media')
export class B2bMediaController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly media: B2bWorkOrderMediaService,
  ) {}

  @Get(':id')
  async photo(
    @Param('id') id: string,
    @Query('exp') exp: string,
    @Query('sig') sig: string,
    @Res() reply: FastifyReply,
  ) {
    const notFound = () =>
      reply
        .code(404)
        .header('Cache-Control', 'no-store')
        .send({ message: 'Not found.' });
    const attachmentId = String(id ?? '').slice(0, 64);
    if (
      !/^[A-Za-z0-9_-]{1,64}$/.test(attachmentId) ||
      !this.media.verify(attachmentId, exp, sig)
    ) {
      return notFound();
    }
    // Ids are cuids, unique across both tables: request photos from the
    // business, then technician job evidence.
    const att =
      (await this.prisma.b2bWorkOrderAttachment.findUnique({
        where: { id: attachmentId },
        select: { storageKey: true, mimeType: true },
      })) ??
      (await this.prisma.b2bJobPhoto.findUnique({
        where: { id: attachmentId },
        select: { storageKey: true, mimeType: true },
      }));
    if (!att) return notFound();
    const bytes = await this.media.read(att.storageKey).catch(() => null);
    if (!bytes) return notFound();
    return reply
      .code(200)
      .header('Content-Type', att.mimeType)
      .header('Content-Length', String(bytes.length))
      .header('Cache-Control', 'private, max-age=600')
      .header('Content-Disposition', 'inline')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .send(bytes);
  }
}
