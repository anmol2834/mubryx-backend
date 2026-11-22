import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiConsumes,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { FastifyRequest } from 'fastify';
import { JwtAuthGuard } from '../../../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../../../common/decorators/current-user.decorator';
import { D2cJobsService } from '../services/d2c-jobs.service';
import {
  D2cCompleteJobDto,
  D2cJobsQueryDto,
  D2cRescheduleJobDto,
  D2cSubmitRequestDto,
  D2cUpdateModelNumberDto,
} from '../dto/d2c-jobs.dto';

import { Roles } from '../../../../common/decorators/roles.decorator';
import { UserRole } from '../../../../common/enums/user-role.enum';
function getUserId(user: any): string {
  const userId = user?.sub || user?.id || user?.userId;
  if (!userId) {
    throw new UnauthorizedException('Authentication required.');
  }
  return userId;
}

@ApiTags('D2C Field Engineering — Mobile Job Execution')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Roles(UserRole.D2C_TECHNICIAN)
@Controller('d2c/jobs')
export class D2cJobsController {
  constructor(private readonly d2cJobsService: D2cJobsService) {}

  @Get()
  @ApiOperation({
    summary:
      'Get assigned OEM tickets for authenticated technician (supports tab: active, pending, completed)',
  })
  @ApiResponse({ status: 200, description: 'Assigned jobs returned' })
  async getJobs(
    @CurrentUser() user: any,
    @Query() query: D2cJobsQueryDto,
  ) {
    const userId = getUserId(user);
    return this.d2cJobsService.getJobsForTechnician(userId, query);
  }

  @Get('metrics')
  @ApiOperation({
    summary:
      'Get dashboard performance metrics (total, pending, inProgress, completed)',
  })
  @ApiResponse({ status: 200, description: 'Metrics returned' })
  async getMetrics(@CurrentUser() user: any) {
    const userId = getUserId(user);
    return this.d2cJobsService.getMetrics(userId);
  }

  @Get('notifications')
  @ApiOperation({ summary: 'Get notifications specifically for D2C technician' })
  @ApiResponse({ status: 200, description: 'D2C notifications returned' })
  async getNotifications(@CurrentUser() user: any) {
    const userId = getUserId(user);
    return this.d2cJobsService.getNotifications(userId);
  }

  @Patch('notifications/read-all')
  @ApiOperation({ summary: 'Mark all D2C notifications as read' })
  @ApiResponse({ status: 200, description: 'Notifications marked as read' })
  async markAllNotificationsRead(@CurrentUser() user: any) {
    const userId = getUserId(user);
    return this.d2cJobsService.markAllNotificationsRead(userId);
  }

  @Patch('notifications/:notifId/read')
  @ApiOperation({ summary: 'Mark D2C notification as read' })
  @ApiResponse({ status: 200, description: 'Notification marked as read' })
  async markNotificationRead(
    @CurrentUser() user: any,
    @Param('notifId') notifId: string,
  ) {
    const userId = getUserId(user);
    return this.d2cJobsService.markNotificationRead(userId, notifId);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get full ticket details with customer address and appliance info' })
  @ApiResponse({ status: 200, description: 'Job details returned' })
  async getJobById(
    @CurrentUser() user: any,
    @Param('id') id: string,
  ) {
    const userId = getUserId(user);
    return this.d2cJobsService.getJobById(userId, id);
  }

  @Post(':id/acknowledge')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Technician acknowledges/accepts assigned ticket' })
  @ApiResponse({ status: 200, description: 'Ticket acknowledged' })
  async acknowledgeJob(
    @CurrentUser() user: any,
    @Param('id') id: string,
  ) {
    const userId = getUserId(user);
    return this.d2cJobsService.acknowledgeJob(userId, id);
  }

  @Post(':id/start')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Mark arrival and start service repair' })
  @ApiResponse({ status: 200, description: 'Service started' })
  async startJob(
    @CurrentUser() user: any,
    @Param('id') id: string,
  ) {
    const userId = getUserId(user);
    return this.d2cJobsService.startJob(userId, id);
  }

  @Post(':id/evidence')
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary:
      'Upload mandatory audit evidence photo (NAMEPLATE_SCAN, PRE_INSPECTION_PHOTO, POST_REPAIR_PHOTO, JOB_SHEET_DOCUMENT)',
  })
  @ApiResponse({ status: 200, description: 'Evidence uploaded and hashed' })
  async uploadEvidence(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Req() req: FastifyRequest,
  ) {
    const userId = getUserId(user);

    if (!req.isMultipart || !req.isMultipart()) {
      throw new BadRequestException('Request must be multipart/form-data');
    }

    try {
      const data = await req.file();
      if (!data) {
        throw new BadRequestException('No evidence file was uploaded.');
      }

      const rawType = (data.fields as any)?.type || (data.fields as any)?.evidenceType;
      const type =
        (req.query as any)?.type ||
        (req.query as any)?.evidenceType ||
        (typeof rawType === 'object' ? rawType?.value : rawType);

      if (!type) {
        throw new BadRequestException(
          'Evidence type is required (NAMEPLATE_SCAN, PRE_INSPECTION_PHOTO, POST_REPAIR_PHOTO, or JOB_SHEET_DOCUMENT).',
        );
      }

      const buffer = await data.toBuffer();
      return await this.d2cJobsService.uploadEvidence(userId, id, type, {
        buffer,
        filename: data.filename,
        mimetype: data.mimetype,
      });
    } catch (err: any) {
      if (err instanceof HttpException) throw err;
      throw new BadRequestException(
        `Evidence upload failed: ${err?.message || 'Unknown error'}`,
      );
    }
  }

  @Delete(':id/evidence')
  @ApiOperation({ summary: 'Clear all evidence attachments from job ticket' })
  @ApiResponse({ status: 200, description: 'All evidence cleared' })
  async clearAllEvidence(
    @CurrentUser() user: any,
    @Param('id') id: string,
  ) {
    const userId = getUserId(user);
    return this.d2cJobsService.clearAllEvidence(userId, id);
  }

  @Delete(':id/evidence/:evidenceId')
  @ApiOperation({ summary: 'Delete a single evidence attachment by ID' })
  @ApiResponse({ status: 200, description: 'Evidence attachment deleted' })
  async deleteEvidence(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Param('evidenceId') evidenceId: string,
  ) {
    const userId = getUserId(user);
    return this.d2cJobsService.deleteEvidence(userId, id, evidenceId);
  }

  @Post(':id/reschedule')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reschedule appointment with customer reason' })
  @ApiResponse({ status: 200, description: 'Ticket rescheduled' })
  async rescheduleJob(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: D2cRescheduleJobDto,
  ) {
    const userId = getUserId(user);
    return this.d2cJobsService.rescheduleJob(userId, id, dto);
  }

  @Post(':id/complete')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Complete service ticket with field outcome, remarks, and verified appliance serial',
  })
  @ApiResponse({
    status: 200,
    description: 'Ticket completed and queued for CRM sync',
  })
  async completeJob(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: D2cCompleteJobDto,
  ) {
    const userId = getUserId(user);
    return this.d2cJobsService.completeJob(userId, id, dto);
  }

  @Patch(':id/model-number')
  @ApiOperation({ summary: 'Update verified appliance model number on ticket' })
  @ApiResponse({ status: 200, description: 'Model number updated' })
  async updateModelNumber(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: D2cUpdateModelNumberDto,
  ) {
    const userId = getUserId(user);
    return this.d2cJobsService.updateModelNumber(userId, id, dto);
  }

  @Post(':id/request')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Submit operational request to Admin Approval Queue (NEXT_DAY_APPOINTMENT, CANCELLATION_REQUEST, REASSIGN_REQUEST)',
  })
  @ApiResponse({ status: 200, description: 'Request submitted to approval queue' })
  async submitRequest(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: D2cSubmitRequestDto,
  ) {
    const userId = getUserId(user);
    return this.d2cJobsService.submitRequest(userId, id, dto);
  }
}

