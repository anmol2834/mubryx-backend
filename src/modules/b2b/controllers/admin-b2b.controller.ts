import {
  BadRequestException,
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
  Put,
  Query,
  Res,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { Roles } from '../../../common/decorators/roles.decorator';
import { RawResponse } from '../../../common/decorators/raw-response.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { UserRole } from '../../../common/enums/user-role.enum';
import { B2bPlatformAdminService } from '../services/b2b-platform-admin.service';
import { B2bTechnicianService } from '../services/b2b-technician.service';
import { B2bRecoveryService } from '../services/b2b-recovery.service';
import { B2bWorkOrderAdminService } from '../services/b2b-work-order-admin.service';
import { B2bJobService } from '../services/b2b-job.service';
import { B2bJobNotifierService } from '../services/b2b-job-notifier.service';
import { B2bBillingService } from '../services/b2b-billing.service';
import { B2bAttendanceService } from '../services/b2b-attendance.service';
import { PrismaService } from '../../../prisma/prisma.service';
import { AdminAssignJobDto } from '../dto/b2b-job.dto';
import {
  BulkMarkTechnicianAttendanceDto,
  MarkTechnicianAttendanceDto,
  ReviewLeaveRequestDto,
} from '../dto/b2b-attendance.dto';
import {
  IssueB2bInvoiceDto,
  ReissueB2bInvoiceDto,
  SettleB2bInvoiceDto,
} from '../dto/b2b-billing.dto';
import {
  AdminPartDecisionDto,
  AdminWorkOrderNoteDto,
  AdminWorkOrderReasonDto,
  AdminWorkOrderUrgencyDto,
} from '../dto/b2b-work-order.dto';
import {
  AdminB2bBranchInput,
  AdminB2bBranchUpdateDto,
  AdminB2bAssignTechniciansDto,
  AdminB2bBranchReviewDto,
  AdminB2bDeleteOrganizationDto,
  AdminB2bRecoveryResolveDto,
  AdminB2bLoginIdDto,
  AdminB2bCredentialSuggestDto,
  AdminB2bOnboardDto,
  AdminB2bOwnerRecoveryDto,
  AdminB2bPasswordDto,
  AdminB2bReasonDto,
  AdminWorkforceModeDto,
} from '../dto/b2b-auth.dto';

/**
 * Mubryx platform-admin B2B management. Authenticated by the existing admin
 * mechanism (global JwtAuthGuard: session-bound JWT, forwarded as a bearer by
 * the mubryx-Admin server routes) and authorized by RolesGuard. A business
 * portal "ADMIN" never reaches these routes: B2B sessions are cookies on a
 * separate table, not JWTs. Standard { success, data } envelope.
 */
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller('admin/b2b')
export class AdminB2bController {
  constructor(
    private readonly admin: B2bPlatformAdminService,
    private readonly technicians: B2bTechnicianService,
    private readonly recovery: B2bRecoveryService,
    private readonly workOrders: B2bWorkOrderAdminService,
    private readonly jobs: B2bJobService,
    private readonly notifier: B2bJobNotifierService,
    private readonly billing: B2bBillingService,
    private readonly attendance: B2bAttendanceService,
    private readonly prisma: PrismaService,
  ) {}

  // ── Service requests (work orders) ───────────────────────────────────

  @Get('work-orders/overview')
  workOrderOverview(@Query('organizationId') organizationId?: string) {
    return this.workOrders.overview({ organizationId });
  }

  @Get('work-orders')
  workOrderList(
    @Query('organizationId') organizationId?: string,
    @Query('branchId') branchId?: string,
    @Query('status') status?: string,
    @Query('warranty') warranty?: string,
    @Query('search') search?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    return this.workOrders.list({
      organizationId,
      branchId,
      status: status?.slice(0, 200),
      warranty: warranty?.slice(0, 16),
      search,
      cursor: cursor?.slice(0, 400),
      limit,
    });
  }

  @Get('work-orders/:id')
  workOrderDetail(@Param('id') id: string) {
    return this.workOrders.detail(id);
  }

  /** Complete warranty reopen audit chain (every visit sharing the root work order). */
  @Get('work-orders/:id/previous-audit')
  workOrderAudit(@Param('id') id: string) {
    return this.jobs.previousAudit(id, { audience: 'ADMIN' });
  }

  @Post('work-orders/:id/hold')
  @HttpCode(HttpStatus.OK)
  holdWorkOrder(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: AdminWorkOrderReasonDto,
  ) {
    return this.workOrders.hold(user.sub, id, body);
  }

  @Post('work-orders/:id/resume')
  @HttpCode(HttpStatus.OK)
  resumeWorkOrder(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: AdminWorkOrderReasonDto,
  ) {
    return this.workOrders.resume(user.sub, id, body);
  }

  @Post('work-orders/:id/cancel')
  @HttpCode(HttpStatus.OK)
  cancelWorkOrder(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: AdminWorkOrderReasonDto,
  ) {
    return this.workOrders.cancel(user.sub, id, body);
  }

  @Post('work-orders/:id/urgency')
  @HttpCode(HttpStatus.OK)
  workOrderUrgency(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: AdminWorkOrderUrgencyDto,
  ) {
    return this.workOrders.setUrgency(user.sub, id, body);
  }

  @Post('work-orders/:id/notes')
  @HttpCode(HttpStatus.CREATED)
  workOrderNote(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: AdminWorkOrderNoteDto,
  ) {
    return this.workOrders.addNote(user.sub, id, body);
  }

  /** Confirm a part line for billing, or reject it with a reason. */
  @Post('work-orders/:id/parts/:partId/decision')
  @HttpCode(HttpStatus.OK)
  decidePart(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Param('partId') partId: string,
    @Body() body: AdminPartDecisionDto,
  ) {
    return this.workOrders.decidePart(user.sub, id, partId, body);
  }

  /** Dedicated technicians eligible for this request (least busy first). */
  @Get('work-orders/:id/candidates')
  workOrderCandidates(@Param('id') id: string) {
    return this.jobs.candidates(id);
  }

  /** Assign or reassign to an eligible dedicated technician; rings their phone. */
  @Post('work-orders/:id/assign')
  @HttpCode(HttpStatus.OK)
  async assignWorkOrder(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: AdminAssignJobDto,
  ) {
    let adminName: string = user?.name?.trim?.() || '';
    if (!adminName) {
      const admin = await this.prisma.user.findUnique({
        where: { id: user.sub },
        select: { name: true },
      });
      adminName = admin?.name?.trim() || 'Mubryx admin';
    }
    await this.jobs.assignByAdmin(user.sub, adminName, id, body);
    return this.workOrders.detail(id);
  }

  // Static paths are declared before `organizations/:id` on purpose.
  @Get('recovery-requests')
  recoveryRequests(
    @Query('status') status?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.recovery.list({
      status,
      page: Number(page),
      limit: Number(limit),
    });
  }

  @Get('branch-requests')
  branchRequests(
    @Query('status') status?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.admin.listBranchRequests({
      status,
      page: Number(page),
      limit: Number(limit),
    });
  }

  @Post('recovery-requests/:requestId/resolve')
  @HttpCode(HttpStatus.OK)
  resolveRecovery(
    @CurrentUser() user: any,
    @Param('requestId') requestId: string,
    @Body() body: AdminB2bRecoveryResolveDto,
  ) {
    return this.recovery.resolve(user.sub, requestId, body);
  }

  /** Free login ID (= internal code) + strong password for the admin form. */
  @Post('credentials/suggest')
  @HttpCode(HttpStatus.OK)
  suggestCredentials(@Body() body: AdminB2bCredentialSuggestDto) {
    return this.admin.suggestCredentials(body.displayName);
  }

  @Post('organizations')
  @HttpCode(HttpStatus.CREATED)
  onboard(
    @CurrentUser() user: any,
    @Body() body: AdminB2bOnboardDto,
    @Headers('x-idempotency-key') idemHeader?: string,
  ) {
    return this.admin.onboard(user.sub, {
      ...body,
      idempotencyKey: body.idempotencyKey || idemHeader,
    });
  }

  @Get('organizations')
  list(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
  ) {
    return this.admin.list({
      page: Number(page),
      limit: Number(limit),
      search,
    });
  }

  @Get('organizations/:id')
  detail(@Param('id') id: string) {
    return this.admin.getSummary(id);
  }

  @Get('organizations/:id/members')
  members(
    @Param('id') id: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
  ) {
    return this.admin.listMembers(id, {
      cursor,
      limit: Number(limit),
      search,
    });
  }

  @Delete('organizations/:id')
  deleteOrganization(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: AdminB2bDeleteOrganizationDto,
  ) {
    return this.admin.deleteOrganization(user.sub, id, body);
  }

  @Post('organizations/:id/branches/:branchId/review')
  @HttpCode(HttpStatus.OK)
  reviewBranch(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Param('branchId') branchId: string,
    @Body() body: AdminB2bBranchReviewDto,
  ) {
    return this.admin.reviewBranch(user.sub, id, branchId, body);
  }

  @Post('organizations/:id/branches')
  @HttpCode(HttpStatus.CREATED)
  createBranch(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: AdminB2bBranchInput,
  ) {
    return this.admin.createBranch(user.sub, id, body);
  }

  @Patch('organizations/:id/branches/:branchId')
  updateBranch(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Param('branchId') branchId: string,
    @Body() body: AdminB2bBranchUpdateDto,
  ) {
    return this.admin.updateBranch(user.sub, id, branchId, body);
  }

  @Patch('organizations/:id/login-id')
  updateLoginId(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: AdminB2bLoginIdDto,
  ) {
    return this.admin.updateLoginId(user.sub, id, body);
  }

  @Post('organizations/:id/password')
  @HttpCode(HttpStatus.OK)
  resetPassword(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: AdminB2bPasswordDto,
  ) {
    return this.admin.resetPassword(user.sub, id, body);
  }

  @Post('organizations/:id/suspend')
  @HttpCode(HttpStatus.OK)
  suspend(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: AdminB2bReasonDto,
  ) {
    return this.admin.setStatus(user.sub, id, 'SUSPENDED', body.reason);
  }

  @Post('organizations/:id/reactivate')
  @HttpCode(HttpStatus.OK)
  reactivate(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: AdminB2bReasonDto,
  ) {
    return this.admin.setStatus(user.sub, id, 'ACTIVE', body.reason);
  }

  @Post('organizations/:id/activation-token')
  @HttpCode(HttpStatus.OK)
  activationToken(@CurrentUser() user: any, @Param('id') id: string) {
    return this.admin.issueActivationToken(user.sub, id);
  }

  @Post('organizations/:id/owner-recovery')
  @HttpCode(HttpStatus.OK)
  ownerRecovery(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: AdminB2bOwnerRecoveryDto,
  ) {
    return this.admin.recoverOwner(user.sub, id, body);
  }

  /** Approved technicians for the picker: browse or ranked search, cursor-paged. */
  @Get('technicians/search')
  searchTechnicians(
    @Query('q') q?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
    @Query('organizationId') organizationId?: string,
    @Query('mode') mode?: 'TASK_BASED' | 'JOB_BASED',
  ) {
    return this.technicians.searchCandidates({
      q,
      cursor,
      limit: Number(limit),
      organizationId,
      mode,
    });
  }

  @Post('organizations/:id/technicians')
  @HttpCode(HttpStatus.OK)
  async assignTechnicians(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: AdminB2bAssignTechniciansDto,
  ) {
    const result = await this.technicians.assignTechnicians(id, body, user.sub);
    // Newly added (or re-territoried) technicians hear about jobs already waiting.
    const fresh = [...result.assigned, ...result.updated];
    if (fresh.length) {
      const pending = await this.prisma.b2bWorkOrder.findMany({
        where: {
          organizationId: id,
          status: 'PENDING_ASSIGNMENT',
          assignedTechnicianId: null,
        },
        select: { id: true },
        orderBy: { createdAt: 'asc' },
        take: 50,
      });
      for (const w of pending)
        void this.notifier.announce(w.id, { only: fresh });
    }
    return result;
  }

  @Delete('organizations/:id/technicians/:technicianId')
  async unassignTechnician(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Param('technicianId') technicianId: string,
    @Query('reason') reason?: string,
    @Query('release') release?: string,
  ) {
    const result = await this.technicians.unassignTechnician(
      id,
      technicianId,
      user.sub,
      {
        reason: reason?.trim().slice(0, 300) || undefined,
        releaseToTaskBased: release === 'true',
      },
    );
    // Their open jobs at this business go back to the queue for the others.
    const releasedJobs = await this.jobs.releaseForRemovedTechnician(
      id,
      technicianId,
      user.sub,
    );
    return { ...result, releasedJobs };
  }

  @Put('technicians/:technicianId/workforce-mode')
  async setWorkforceMode(
    @CurrentUser() user: any,
    @Param('technicianId') technicianId: string,
    @Body() body: AdminWorkforceModeDto,
  ) {
    const result = await this.technicians.setWorkforceMode(
      technicianId,
      body.mode,
      user.sub,
      body.reason,
    );
    const endedOrgs: string[] = (result as any).endedOrganizationIds ?? [];
    const releasedJobs: string[] = [];
    if (body.mode === 'TASK_BASED' && endedOrgs.length > 0) {
      for (const orgId of endedOrgs) {
        const released = await this.jobs.releaseForRemovedTechnician(
          orgId,
          technicianId,
          user.sub,
        );
        releasedJobs.push(...released);
      }
    }
    return { ...result, releasedJobs };
  }

  // ── B2B Billing & Invoicing ──────────────────────────────────────────────

  @Get('billing/overview')
  billingOverview(@Query('organizationId') organizationId?: string) {
    return this.billing.overview(organizationId);
  }

  @Get('billing/queue')
  billingQueue(
    @Query('organizationId') organizationId?: string,
    @Query('branchId') branchId?: string,
    @Query('stage') stage?: string,
    @Query('search') search?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    return this.billing.queue({
      organizationId,
      branchId,
      stage,
      search,
      cursor,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Get('billing/work-orders/:id/prepare')
  prepareWorkOrderBill(@Param('id') id: string) {
    return this.billing.prepare(id);
  }

  @Post('billing/work-orders/:id/issue')
  issueWorkOrderBill(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: IssueB2bInvoiceDto,
  ) {
    return this.billing.issue(id, body, user.sub);
  }

  @Get('billing/invoices/:invoiceId')
  getBillingInvoice(@Param('invoiceId') invoiceId: string) {
    return this.billing.getAdminInvoice(invoiceId);
  }

  @Post('billing/invoices/:invoiceId/settle')
  @HttpCode(HttpStatus.OK)
  settleBillingInvoice(
    @CurrentUser() user: any,
    @Param('invoiceId') invoiceId: string,
    @Body() body: SettleB2bInvoiceDto,
  ) {
    return this.billing.settleInvoice(invoiceId, body, user.sub);
  }

  /** Edit & reissue an invoice ONLY after the business owner rejected it (DISPUTED). */
  @Post('billing/invoices/:invoiceId/reissue')
  @HttpCode(HttpStatus.OK)
  reissueBillingInvoice(
    @CurrentUser() user: any,
    @Param('invoiceId') invoiceId: string,
    @Body() body: ReissueB2bInvoiceDto,
  ) {
    return this.billing.reissueInvoice(invoiceId, body, user.sub);
  }

  @Get('billing/invoices/:invoiceId/pdf')
  @RawResponse()
  async downloadBillingInvoicePdf(
    @Param('invoiceId') invoiceId: string,
    @Res() reply: FastifyReply,
  ) {
    const { buffer, fileName } =
      await this.billing.getAdminInvoicePdf(invoiceId);
    return reply
      .header('Content-Type', 'application/pdf')
      .header('Content-Disposition', `attachment; filename="${fileName}"`)
      .header('Cache-Control', 'private, no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .send(buffer);
  }

  // ── Job-Based Technician Attendance ─────────────────────────────────────

  @Get('attendance/daily')
  attendanceDaily(
    @Query('date') date?: string,
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('organizationId') organizationId?: string,
    @Query('city') city?: string,
  ) {
    return this.attendance.getDailyRegister({
      date,
      search,
      status,
      organizationId,
      city,
    });
  }

  @Put('attendance/mark')
  @HttpCode(HttpStatus.OK)
  markTechnicianAttendance(
    @CurrentUser() user: any,
    @Body() body: MarkTechnicianAttendanceDto,
  ) {
    return this.attendance.markAttendance(body, user.sub);
  }

  @Delete('attendance/mark')
  @HttpCode(HttpStatus.OK)
  clearTechnicianAttendance(
    @CurrentUser() user: any,
    @Query('technicianId') technicianId: string,
    @Query('date') date: string,
  ) {
    const cleanTechId = String(technicianId ?? '').trim();
    const cleanDate = String(date ?? '').trim();
    if (!cleanTechId) {
      throw new BadRequestException('technicianId is required.');
    }
    if (!cleanDate) {
      throw new BadRequestException('date (YYYY-MM-DD) is required.');
    }
    return this.attendance.clearAttendance(cleanTechId, cleanDate, user.sub);
  }

  @Post('attendance/bulk-mark')
  @HttpCode(HttpStatus.OK)
  bulkMarkTechnicianAttendance(
    @CurrentUser() user: any,
    @Body() body: BulkMarkTechnicianAttendanceDto,
  ) {
    return this.attendance.bulkMarkAttendance(body, user.sub);
  }

  @Get('attendance/overview')
  attendanceOverview(
    @Query('month') month?: string,
    @Query('organizationId') organizationId?: string,
    @Query('city') city?: string,
  ) {
    return this.attendance.getMonthlyOverview({
      month,
      organizationId,
      city,
    });
  }

  @Get('attendance/technicians/:technicianId/stats')
  attendanceTechnicianStats(
    @Param('technicianId') technicianId: string,
    @Query('month') month?: string,
  ) {
    return this.attendance.getTechnicianStats(technicianId, month);
  }

  @Get('attendance/leave-requests')
  attendanceLeaveRequests(@Query('status') status?: string) {
    return this.attendance.listAdminLeaveRequests(status);
  }

  @Post('attendance/leave-requests/:id/review')
  @HttpCode(HttpStatus.OK)
  reviewLeaveRequest(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: ReviewLeaveRequestDto,
  ) {
    return this.attendance.reviewLeaveRequest(id, body, user.sub);
  }
}
