import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  NotFoundException,
  Optional,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';
import { createReadStream, existsSync, statSync } from 'fs';
import { extname } from 'path';
import {
  STORAGE_PROVIDER,
  StorageProvider,
} from '../../../../infrastructure/storage/storage.provider';
import {
  extractCanonicalKey,
  resolveSafeLocalUploadPath,
} from '../../../../infrastructure/storage/media-key.util';
import { JwtAuthGuard } from '../../../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../../../common/guards/roles.guard';
import { Roles } from '../../../../common/decorators/roles.decorator';
import { CurrentUser } from '../../../../common/decorators/current-user.decorator';
import { UserRole } from '../../../../common/enums/user-role.enum';
import { D2cAdminJobsService } from '../services/d2c-admin-jobs.service';
import {
  D2cAdminJobsQueryDto,
  D2cAdminTechniciansQueryDto,
  D2cApprovalRequestsQueryDto,
  D2cApproveRequestDto,
  D2cAssignJobDto,
  D2cAuditLogsQueryDto,
  D2cCancellationsQueryDto,
  D2cConfirmCrmCancellationDto,
  D2cCreateOemJobDto,
  D2cMarkCodeReceivedDto,
  D2cReassignJobDto,
  D2cUnassignJobDto,
  D2cDeleteJobDto,
  D2cRejectRequestDto,
  D2cRevokeCancellationDto,
  D2cUpdateJobDetailsDto,
  D2cUpdatePriorityDto,
  D2cUpdateTechnicianStatusDto,
} from '../dto/d2c-admin-job.dto';

function getAdminId(user: any): string {
  return user?.sub || user?.id || user?.userId || 'ADMIN';
}

@ApiTags('D2C Field Engineering — Admin Operations')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller('d2c/admin')
export class D2cAdminJobsController {
  constructor(
    private readonly adminJobsService: D2cAdminJobsService,
    @Optional()
    @Inject(STORAGE_PROVIDER)
    private readonly storageProvider?: StorageProvider,
  ) {}

  // ─── 1. Inquiries & Job Management ────────────────────────────────────────

  @Get('jobs/check-inquiry')
  @ApiOperation({ summary: 'Inline pre-check if an inquiry code is already registered' })
  @ApiResponse({ status: 200, description: 'Check result returned' })
  async checkInquiryCode(@Query('code') code: string) {
    return this.adminJobsService.checkInquiryCode(code || '');
  }

  @Get('jobs/metrics')
  @ApiOperation({ summary: 'Get operational summary counts for dashboard metrics cards' })
  @ApiResponse({ status: 200, description: 'Operational metrics returned' })
  async getOperationalMetrics() {
    return this.adminJobsService.getOperationalMetrics();
  }

  @Get('jobs/workspace-batch')
  @ApiOperation({ summary: 'Enterprise workspace batch loader (metrics, jobs, queues, audit)' })
  @ApiResponse({ status: 200, description: 'Aggregated workspace batch returned' })
  async getWorkspaceBatch(@Query() query: any) {
    return this.adminJobsService.getWorkspaceBatch(query);
  }

  @Post('jobs')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Manually register external CRM D2C service inquiry with duplicate invariant',
  })
  @ApiResponse({ status: 201, description: 'D2C Job registered successfully' })
  @ApiResponse({ status: 409, description: 'Conflict: Inquiry code is already registered' })
  async createJob(
    @CurrentUser() user: any,
    @Body() dto: D2cCreateOemJobDto,
  ) {
    const adminId = getAdminId(user);
    return this.adminJobsService.createJob(dto, adminId);
  }

  @Get('jobs')
  @ApiOperation({
    summary: 'Query D2C jobs with multi-criteria filters, search, and pagination',
  })
  @ApiResponse({ status: 200, description: 'List of D2C jobs returned' })
  async getJobs(@Query() query: D2cAdminJobsQueryDto) {
    return this.adminJobsService.getJobs(query);
  }

  @Get('jobs/:id')
  @ApiOperation({ summary: 'Get full D2C job details by ID' })
  @ApiResponse({ status: 200, description: 'Job details retrieved' })
  async getJobById(@Param('id') id: string) {
    return this.adminJobsService.getJobById(id);
  }

  @Patch('jobs/:id')
  @ApiOperation({ summary: 'Update customer details and remarks on a registered job' })
  @ApiResponse({ status: 200, description: 'Job updated with audit log' })
  async updateJob(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: D2cUpdateJobDetailsDto,
  ) {
    const adminId = getAdminId(user);
    return this.adminJobsService.updateJob(id, dto, adminId);
  }

  @Get('jobs/:id/timeline')
  @ApiOperation({ summary: 'Get chronological audit and assignment history for a job' })
  @ApiResponse({ status: 200, description: 'Job timeline retrieved' })
  async getJobTimeline(@Param('id') id: string) {
    return this.adminJobsService.getJobTimeline(id);
  }

  // ─── 2. Assignment & Atomic Reassignment ──────────────────────────────────

  @Get('jobs/:id/eligible-technicians')
  @ApiOperation({ summary: 'Search and rank eligible approved technicians for a job' })
  @ApiResponse({ status: 200, description: 'Eligible technicians returned' })
  async getEligibleTechnicians(
    @Param('id') id: string,
    @Query('search') search?: string,
  ) {
    return this.adminJobsService.getEligibleTechnicians(id, search);
  }

  @Post('jobs/:id/assign')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Assign job to an approved D2C field technician' })
  @ApiResponse({ status: 200, description: 'Job assigned atomically' })
  async assignJob(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: D2cAssignJobDto,
  ) {
    const adminId = getAdminId(user);
    return this.adminJobsService.assignJob(id, dto, adminId);
  }

  @Post('jobs/:id/reassign')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Atomic reassignment to replacement technician with mandatory reason and instant revocation',
  })
  @ApiResponse({ status: 200, description: 'Job reassigned atomically' })
  async reassignJob(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: D2cReassignJobDto,
  ) {
    const adminId = getAdminId(user);
    return this.adminJobsService.reassignJob(id, dto, adminId);
  }

  
  @Post('jobs/:id/unassign')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Unassign assigned technician from job atomically with realtime revocation' })
  @ApiResponse({ status: 200, description: 'Job unassigned successfully' })
  async unassignJob(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: D2cUnassignJobDto,
  ) {
    const adminId = getAdminId(user);
    return this.adminJobsService.unassignJob(id, dto, adminId);
  }

  @Delete('jobs/:id')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Delete D2C OEM job completely with cascade cleanup and realtime notification' })
  @ApiResponse({ status: 200, description: 'Job deleted successfully' })
  async deleteJob(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Query('reason') reason?: string,
  ) {
    const adminId = getAdminId(user);
    return this.adminJobsService.deleteJob(id, reason, adminId);
  }

  @Patch('jobs/:id/priority')
  @ApiOperation({ summary: 'Mark or unmark job as High Priority with realtime synchronization' })
  @ApiResponse({ status: 200, description: 'Priority updated and synchronized' })
  async updatePriority(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: D2cUpdatePriorityDto,
  ) {
    const adminId = getAdminId(user);
    return this.adminJobsService.updatePriority(id, dto, adminId);
  }

  // ─── 3. Approval Queue Management ─────────────────────────────────────────

  @Get('approval-requests')
  @ApiOperation({ summary: 'Query pending and reviewed technician approval requests' })
  @ApiResponse({ status: 200, description: 'Approval requests returned' })
  async getApprovalRequests(@Query() query: D2cApprovalRequestsQueryDto) {
    return this.adminJobsService.getApprovalRequests(query);
  }

  @Post('approval-requests/:id/approve')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Approve technician request (reschedule, cancellation, transfer)' })
  @ApiResponse({ status: 200, description: 'Request approved idempotently' })
  async approveApprovalRequest(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: D2cApproveRequestDto,
  ) {
    const adminId = getAdminId(user);
    return this.adminJobsService.approveApprovalRequest(id, dto, adminId);
  }

  @Post('approval-requests/:id/reject')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reject technician request with mandatory reason' })
  @ApiResponse({ status: 200, description: 'Request rejected' })
  async rejectApprovalRequest(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: D2cRejectRequestDto,
  ) {
    const adminId = getAdminId(user);
    return this.adminJobsService.rejectApprovalRequest(id, dto, adminId);
  }

  // ─── 4. Cancellation Tracker & CRM Reconciliation ─────────────────────────

  @Get('cancellations')
  @ApiOperation({ summary: 'Query cancellation workflows and tracking status' })
  @ApiResponse({ status: 200, description: 'Cancellation records returned' })
  async getCancellations(@Query() query: D2cCancellationsQueryDto) {
    return this.adminJobsService.getCancellations(query);
  }

  @Post('cancellations/:id/code-received')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Record receipt of customer cancellation code' })
  @ApiResponse({ status: 200, description: 'Cancellation code status updated' })
  async markCancellationCodeReceived(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: D2cMarkCodeReceivedDto,
  ) {
    const adminId = getAdminId(user);
    return this.adminJobsService.markCancellationCodeReceived(id, dto, adminId);
  }

  @Post('cancellations/:id/confirm-crm-cancellation')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Explicit manual confirmation of external CRM cancellation completion (Closes job)',
  })
  @ApiResponse({ status: 200, description: 'CRM cancellation confirmed and job closed' })
  async confirmCrmCancellation(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: D2cConfirmCrmCancellationDto,
  ) {
    const adminId = getAdminId(user);
    return this.adminJobsService.confirmCrmCancellation(id, dto, adminId);
  }

  @Post('cancellations/:id/revoke')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Revoke cancellation status, reschedule appointment date/time slot, and assign/reassign technician',
  })
  @ApiResponse({ status: 200, description: 'Cancellation revoked and job restored successfully' })
  async revokeCancellation(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: D2cRevokeCancellationDto,
  ) {
    const adminId = getAdminId(user);
    return this.adminJobsService.revokeCancellation(id, dto, adminId);
  }

  // ─── 5. Completed Jobs & Document Downloads ───────────────────────────────

  @Get('completed-jobs')
  @ApiOperation({ summary: 'Query completed service tickets with bill and proof documents' })
  @ApiResponse({ status: 200, description: 'Completed jobs returned' })
  async getCompletedJobs(@Query() query: any) {
    return this.adminJobsService.getCompletedJobs(query);
  }

  @Get('documents/:id/download')
  @ApiOperation({
    summary:
      'Download job document with mandatory filename convention <Customer_Name>_<Doc_Name>.<ext>',
  })
  async downloadDocument(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Res() reply: FastifyReply,
  ) {
    const adminId = getAdminId(user);
    const meta = await this.adminJobsService.getDocumentDownloadMeta(id, adminId);

    // Set authoritative Content-Disposition and expose headers for browser fetch()
    reply.header('Content-Disposition', `attachment; filename="${meta.filename}"`);
    reply.header('Content-Type', meta.mimeType || 'application/octet-stream');
    reply.header('Access-Control-Expose-Headers', 'Content-Disposition, Content-Length');
    reply.header('Cache-Control', 'private, no-store');

    const objectKey = extractCanonicalKey(meta.objectKey || meta.fileUrl);
    if (objectKey) {
      if (this.storageProvider?.getObjectStream) {
        const obj = await this.storageProvider.getObjectStream(objectKey);
        if (obj) {
          if (obj.contentType) {
            reply.header('Content-Type', meta.mimeType || obj.contentType);
          }
          if (typeof obj.contentLength === 'number') {
            reply.header('Content-Length', obj.contentLength);
          }
          return reply.send(obj.stream);
        }
      } else if (this.storageProvider?.getObjectBuffer) {
        const buf = await this.storageProvider.getObjectBuffer(objectKey);
        if (buf) {
          reply.header('Content-Length', buf.length);
          return reply.send(buf);
        }
      }

      const fullDiskPath = resolveSafeLocalUploadPath(objectKey);
      if (fullDiskPath && existsSync(fullDiskPath)) {
        const stat = statSync(fullDiskPath);
        reply.header('Content-Length', stat.size);
        return reply.send(createReadStream(fullDiskPath));
      }
    }

    throw new NotFoundException(`Document file "${meta.filename}" is unavailable in storage.`);
  }

  // ─── 6. Immutable Audit Trail ─────────────────────────────────────────────

  @Get('audit-logs')
  @ApiOperation({ summary: 'Query global append-only D2C audit log' })
  @ApiResponse({ status: 200, description: 'Audit logs returned' })
  async getAuditLogs(@Query() query: D2cAuditLogsQueryDto) {
    return this.adminJobsService.getAuditLogs(query);
  }

  // ─── 7. Technician Directory & Verification Status ────────────────────────

  @Get('technicians')
  @ApiOperation({
    summary:
      'List D2C field technicians filtered by city, onboarding status, and online presence',
  })
  @ApiResponse({ status: 200, description: 'List of D2C technicians returned' })
  async getTechnicians(@Query() query: D2cAdminTechniciansQueryDto) {
    return this.adminJobsService.getTechnicians(query);
  }

  @Get('technicians/:id')
  @ApiOperation({ summary: 'Get full D2C technician profile and audit record' })
  @ApiResponse({ status: 200, description: 'Technician profile retrieved' })
  async getTechnicianById(@Param('id') id: string) {
    return this.adminJobsService.getTechnicianById(id);
  }

  @Get('technicians/:id/documents/:docType/file')
  @ApiOperation({ summary: 'Stream a D2C technician KYC/profile image directly from storage' })
  async getTechnicianKycFile(
    @Param('id') id: string,
    @Param('docType') docType: string,
    @Res() reply: FastifyReply,
  ) {
    const meta = await this.adminJobsService.getTechnicianKycDocumentMeta(id, docType);
    const ext = extname(meta.filename).toLowerCase();
    const contentType =
      ext === '.pdf'
        ? 'application/pdf'
        : ext === '.png'
          ? 'image/png'
          : ext === '.webp'
            ? 'image/webp'
            : 'image/jpeg';

    reply.header('Content-Type', contentType);
    reply.header('Content-Disposition', `inline; filename="${meta.filename}"`);
    reply.header('Cache-Control', 'private, no-store');

    const key = meta.objectKey || extractCanonicalKey(meta.rawRef);
    if (key) {
      if (this.storageProvider?.getObjectStream) {
        const obj = await this.storageProvider.getObjectStream(key);
        if (obj) {
          if (obj.contentType) reply.header('Content-Type', obj.contentType);
          if (typeof obj.contentLength === 'number') {
            reply.header('Content-Length', obj.contentLength);
          }
          return reply.send(obj.stream);
        }
      } else if (this.storageProvider?.getObjectBuffer) {
        const buf = await this.storageProvider.getObjectBuffer(key);
        if (buf) {
          reply.header('Content-Length', buf.length);
          return reply.send(buf);
        }
      }

      const diskPath = resolveSafeLocalUploadPath(key);
      if (diskPath && existsSync(diskPath)) {
        const stat = statSync(diskPath);
        reply.header('Content-Length', stat.size);
        return reply.send(createReadStream(diskPath));
      }
    }

    throw new NotFoundException(`KYC file "${meta.filename}" is unavailable in storage.`);
  }

  @Patch('technicians/:id/status')
  @ApiOperation({
    summary:
      'Update technician onboarding verification status (APPROVED, REJECTED, SUSPENDED)',
  })
  @ApiResponse({
    status: 200,
    description: 'Technician verification status updated',
  })
  async updateTechnicianStatus(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: D2cUpdateTechnicianStatusDto,
  ) {
    const adminId = getAdminId(user);
    return this.adminJobsService.updateTechnicianStatus(id, dto, adminId);
  }
}
