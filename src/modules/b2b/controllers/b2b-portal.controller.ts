import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { B2bActor, B2bRoute, CurrentB2bActor } from '../b2b.decorators';
import { B2bRosterService } from '../services/b2b-roster.service';
import { B2bCatalogQueryService } from '../services/b2b-catalog.service';
import { B2bBillingService } from '../services/b2b-billing.service';
import { B2bOwnerSecurityService } from '../services/b2b-owner-security.service';
import {
  B2bBranchRequestDto,
  B2bMemberWriteDto,
  B2bOwnerChangePasswordByOldDto,
  B2bOwnerChangePasswordByOtpDto,
} from '../dto/b2b-auth.dto';
import { clientIp } from './b2b-auth.controller';
import {
  B2bWorkOrderService,
  MultipartRequest,
} from '../services/b2b-work-order.service';
import {
  B2bCancelWorkOrderDto,
  B2bCreateWorkOrderDto,
  B2bReopenWorkOrderDto,
} from '../dto/b2b-work-order.dto';
import { RegenerateCodeDto } from '../dto/b2b-job.dto';
import { RejectB2bInvoiceDto } from '../dto/b2b-billing.dto';
import { B2B_SOCKET_TICKET_TYPE } from '../../../realtime/middleware/socket-auth.middleware';

export const B2B_SOCKET_TICKET_TTL_SECONDS = 120;

/**
 * Authenticated business-portal routes. Organization, member and branches are
 * derived from the server session — never from the request body or the
 * browser's activeBranchId / role state.
 */
@B2bRoute({ session: true })
@Controller('b2b')
export class B2bPortalController {
  constructor(
    private readonly roster: B2bRosterService,
    private readonly catalog: B2bCatalogQueryService,
    private readonly workOrders: B2bWorkOrderService,
    private readonly billing: B2bBillingService,
    private readonly ownerSecurity: B2bOwnerSecurityService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
  ) {}

  @Post('realtime/ticket')
  @HttpCode(HttpStatus.OK)
  issueRealtimeTicket(@CurrentB2bActor() actor: B2bActor) {
    const token = this.jwtService.sign(
      {
        sub: actor.memberId,
        organizationId: actor.organizationId,
        sessionId: actor.sessionId,
        typ: B2B_SOCKET_TICKET_TYPE,
      },
      {
        secret: this.configService.get<string>('jwt.accessSecret'),
        expiresIn: B2B_SOCKET_TICKET_TTL_SECONDS,
      },
    );
    return { token, expiresIn: B2B_SOCKET_TICKET_TTL_SECONDS };
  }

  // ── Service requests ─────────────────────────────────────────────────
  // Static paths are declared before `work-orders/:id` on purpose.

  /** Members see their own requests; the owner and business admins see the branch. */
  @Get('work-orders')
  listWorkOrders(
    @CurrentB2bActor() actor: B2bActor,
    @Query('branchId') branchId: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    return this.workOrders.list(actor, {
      branchId,
      cursor: cursor?.slice(0, 400),
      limit,
    });
  }

  @Get('work-orders/summary')
  workOrderSummary(
    @CurrentB2bActor() actor: B2bActor,
    @Query('branchId') branchId: string,
  ) {
    return this.workOrders.summary(actor, { branchId });
  }

  /** One photo per call (multipart field "file"), staged until the request is submitted. */
  @Post('work-orders/attachments')
  @HttpCode(HttpStatus.CREATED)
  uploadWorkOrderPhoto(
    @CurrentB2bActor() actor: B2bActor,
    @Req() req: MultipartRequest,
  ) {
    return this.workOrders.upload(actor, req);
  }

  @Delete('work-orders/attachments/:attachmentId')
  removeWorkOrderPhoto(
    @CurrentB2bActor() actor: B2bActor,
    @Param('attachmentId') attachmentId: string,
  ) {
    return this.workOrders.removeStaged(actor, attachmentId);
  }

  @Post('work-orders')
  @HttpCode(HttpStatus.CREATED)
  createWorkOrder(
    @CurrentB2bActor() actor: B2bActor,
    @Body() body: B2bCreateWorkOrderDto,
    @Headers('x-idempotency-key') idempotencyKey?: string,
  ) {
    return this.workOrders.create(actor, body, idempotencyKey);
  }

  @Get('work-orders/:id')
  workOrder(@CurrentB2bActor() actor: B2bActor, @Param('id') id: string) {
    return this.workOrders.detail(actor, id);
  }

  @Post('work-orders/:id/cancel')
  @HttpCode(HttpStatus.OK)
  cancelWorkOrder(
    @CurrentB2bActor() actor: B2bActor,
    @Param('id') id: string,
    @Body() body: B2bCancelWorkOrderDto,
  ) {
    return this.workOrders.cancel(actor, id, body);
  }

  /** Reopen a completed work order within 30 days under free warranty. */
  @Post('work-orders/:id/reopen')
  @HttpCode(HttpStatus.CREATED)
  reopenWorkOrder(
    @CurrentB2bActor() actor: B2bActor,
    @Param('id') id: string,
    @Body() body: B2bReopenWorkOrderDto,
    @Headers('x-idempotency-key') idempotencyKey?: string,
  ) {
    return this.workOrders.reopen(actor, id, body, idempotencyKey);
  }

  /** Chronological audit of prior visit(s) linked to a reopened work order. */
  @Get('work-orders/:id/previous-audit')
  previousAudit(
    @CurrentB2bActor() actor: B2bActor,
    @Param('id') id: string,
  ) {
    return this.workOrders.previousAudit(actor, id);
  }

  /** New start code / happy code (a locked or shared code); resets attempts. */
  @Post('work-orders/:id/codes')
  @HttpCode(HttpStatus.OK)
  regenerateWorkOrderCode(
    @CurrentB2bActor() actor: B2bActor,
    @Param('id') id: string,
    @Body() body: RegenerateCodeDto,
  ) {
    return this.workOrders.regenerateCode(actor, id, body.which);
  }

  /** AC, refrigerator, geyser and washing machine, with images (price-free). */
  @Get('catalog/categories')
  catalogCategories(
    @CurrentB2bActor() actor: B2bActor,
    @Query('branchId') branchId: string,
  ) {
    return this.catalog.listCategories(actor, branchId);
  }

  /** Services in one category, A→Z, in cursor-paged batches. */
  @Get('catalog/categories/:slug/services')
  catalogServices(
    @CurrentB2bActor() actor: B2bActor,
    @Param('slug') slug: string,
    @Query('branchId') branchId: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    return this.catalog.listServices(actor, {
      branchId,
      category: slug,
      cursor: cursor?.slice(0, 400),
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Get('branches')
  branches(@CurrentB2bActor() actor: B2bActor) {
    return this.roster.listBranches(actor);
  }

  /** All branches incl. requests in review / rejected (owner + org admins). */
  @Get('admin/branches')
  orgBranches(@CurrentB2bActor() actor: B2bActor) {
    return this.roster.listOrgBranches(actor);
  }

  /** Owner requests a branch; Mubryx verifies it before it can be used. */
  @Post('admin/branches')
  @HttpCode(HttpStatus.CREATED)
  requestBranch(
    @CurrentB2bActor() actor: B2bActor,
    @Body() body: B2bBranchRequestDto,
  ) {
    return this.roster.requestBranch(actor, body);
  }

  @Delete('admin/branches/:id')
  withdrawBranch(@CurrentB2bActor() actor: B2bActor, @Param('id') id: string) {
    return this.roster.withdrawBranchRequest(actor, id);
  }

  @Get('admin/members')
  members(@CurrentB2bActor() actor: B2bActor) {
    return this.roster.listMembers(actor);
  }

  @Post('admin/members')
  @HttpCode(HttpStatus.CREATED)
  createMember(
    @CurrentB2bActor() actor: B2bActor,
    @Body() body: B2bMemberWriteDto,
  ) {
    return this.roster.createMember(actor, body);
  }

  @Patch('admin/members/:id')
  updateMember(
    @CurrentB2bActor() actor: B2bActor,
    @Param('id') id: string,
    @Body() body: B2bMemberWriteDto,
  ) {
    return this.roster.updateMember(actor, id, body);
  }

  @Delete('admin/members/:id')
  removeMember(@CurrentB2bActor() actor: B2bActor, @Param('id') id: string) {
    return this.roster.removeMember(actor, id);
  }

  // ── Owner Security & Password Change (Settings page) ─────────────────────

  @Post('settings/password/change')
  @HttpCode(HttpStatus.OK)
  changePasswordWithOld(
    @CurrentB2bActor() actor: B2bActor,
    @Body() body: B2bOwnerChangePasswordByOldDto,
    @Req() req: any,
  ) {
    return this.ownerSecurity.changePasswordWithOld(actor, body, {
      ip: clientIp(req),
      userAgent: req.headers?.['user-agent'],
    });
  }

  @Post('settings/password/otp/request')
  @HttpCode(HttpStatus.OK)
  requestPasswordChangeOtp(
    @CurrentB2bActor() actor: B2bActor,
    @Req() req: any,
  ) {
    return this.ownerSecurity.requestPasswordChangeOtp(actor, {
      ip: clientIp(req),
      userAgent: req.headers?.['user-agent'],
    });
  }

  @Post('settings/password/otp/verify-and-change')
  @HttpCode(HttpStatus.OK)
  changePasswordWithOtp(
    @CurrentB2bActor() actor: B2bActor,
    @Body() body: B2bOwnerChangePasswordByOtpDto,
    @Req() req: any,
  ) {
    return this.ownerSecurity.changePasswordWithOtp(actor, body, {
      ip: clientIp(req),
      userAgent: req.headers?.['user-agent'],
    });
  }

  // ── Billing & Official Invoices ──────────────────────────────────────────

  @Get('billing/invoices')
  listBillingInvoices(
    @CurrentB2bActor() actor: B2bActor,
    @Query('branchId') branchId?: string,
    @Query('status') status?: string,
    @Query('search') search?: string,
  ) {
    return this.billing.listForPortal(actor, { branchId, status, search });
  }

  @Get('billing/invoices/:invoiceId')
  getBillingInvoice(
    @CurrentB2bActor() actor: B2bActor,
    @Param('invoiceId') invoiceId: string,
  ) {
    return this.billing.getForPortal(actor, invoiceId);
  }

  /** Owner permanently accepts and locks an issued bill. */
  @Post('billing/invoices/:invoiceId/accept')
  @HttpCode(HttpStatus.OK)
  acceptBillingInvoice(
    @CurrentB2bActor() actor: B2bActor,
    @Param('invoiceId') invoiceId: string,
  ) {
    return this.billing.acceptForOwner(actor, invoiceId);
  }

  /** Owner rejects an issued bill with a mandatory reason so Admin can edit & reissue. */
  @Post('billing/invoices/:invoiceId/reject')
  @HttpCode(HttpStatus.OK)
  rejectBillingInvoice(
    @CurrentB2bActor() actor: B2bActor,
    @Param('invoiceId') invoiceId: string,
    @Body() body: RejectB2bInvoiceDto,
  ) {
    return this.billing.rejectForOwner(actor, invoiceId, body);
  }

  @Get('billing/invoices/:invoiceId/pdf')
  async downloadBillingInvoicePdf(
    @CurrentB2bActor() actor: B2bActor,
    @Param('invoiceId') invoiceId: string,
    @Res() reply: FastifyReply,
  ) {
    const { buffer, fileName } = await this.billing.getPortalPdf(
      actor,
      invoiceId,
    );
    return reply
      .header('Content-Type', 'application/pdf')
      .header('Content-Disposition', `attachment; filename="${fileName}"`)
      .header('Cache-Control', 'private, no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .send(buffer);
  }
}
