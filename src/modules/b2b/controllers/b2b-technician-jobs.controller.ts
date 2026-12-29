import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  PayloadTooLargeException,
  Post,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import { Roles } from '../../../common/decorators/roles.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { UserRole } from '../../../common/enums/user-role.enum';
import { B2bJobService } from '../services/b2b-job.service';
import { B2bAttendanceService } from '../services/b2b-attendance.service';
import { CreateLeaveRequestDto } from '../dto/b2b-attendance.dto';
import type { MultipartRequest } from '../services/b2b-work-order.service';
import {
  JobCompleteDto,
  JobDayReportDto,
  JobDiagnosisDto,
  JobExpectedVersionDto,
  JobNoPartsDto,
  JobNotAvailableDto,
  JobMarkNewFaultDto,
  JobPartDto,
  JobPartRemoveDto,
  JobReleaseDto,
  JobStartDto,
} from '../dto/b2b-job.dto';

function userIdOf(
  user: { userId?: string; sub?: string; id?: string } | undefined,
): string {
  const id = user?.userId || user?.sub || user?.id;
  if (!id)
    throw new BadRequestException('Invalid or missing user context in token');
  return id;
}

type AuthUser = { userId?: string; sub?: string; id?: string };

/**
 * Mubryx Business jobs for dedicated (job-based) technicians. Every route
 * resolves the technician from the token and scopes to businesses they are
 * actively assigned to; the job id alone never grants access.
 */
@Roles(UserRole.TECHNICIAN)
@Controller('technicians/b2b')
export class B2bTechnicianJobsController {
  constructor(
    private readonly jobs: B2bJobService,
    private readonly attendance: B2bAttendanceService,
  ) {}

  // ── Job-Based Attendance Check-In & Leave Requests ─────────────────────

  @Get('attendance/today')
  todayAttendance(@CurrentUser() user: AuthUser) {
    return this.attendance.getTodayAttendanceForTechnician(userIdOf(user));
  }

  @Post('attendance/check-in')
  @HttpCode(HttpStatus.OK)
  async checkInWithSelfie(
    @CurrentUser() user: AuthUser,
    @Req() req: MultipartRequest,
  ) {
    if (!req.isMultipart || !req.isMultipart()) {
      throw new BadRequestException('Request must be multipart/form-data.');
    }
    const data = await req.file({
      limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 5 },
    });
    if (!data) {
      throw new BadRequestException('Please attach your live check-in selfie photo.');
    }
    let buffer: Buffer;
    try {
      buffer = await data.toBuffer();
    } catch (err: any) {
      if (err?.code === 'FST_REQ_FILE_TOO_LARGE' || /file too large/i.test(String(err?.message))) {
        throw new PayloadTooLargeException('Photo size exceeds the 5MB limit.');
      }
      throw err;
    }
    if (data.file?.truncated) {
      throw new PayloadTooLargeException('Photo size exceeds the 5MB limit.');
    }
    const filename = data.filename || 'selfie.jpg';
    const ext = filename.split('.').pop()?.toLowerCase();
    const inferredMime =
      ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
    return this.attendance.checkInWithSelfie(userIdOf(user), {
      buffer,
      filename,
      mimetype: data.mimetype || inferredMime,
    });
  }

  @Get('leave-requests')
  myLeaveRequests(@CurrentUser() user: AuthUser) {
    return this.attendance.listMyLeaveRequests(userIdOf(user));
  }

  @Post('leave-requests')
  @HttpCode(HttpStatus.CREATED)
  createLeaveRequest(
    @CurrentUser() user: AuthUser,
    @Body() body: CreateLeaveRequestDto,
  ) {
    return this.attendance.createLeaveRequest(userIdOf(user), body);
  }

  @Post('leave-requests/:id/cancel')
  @HttpCode(HttpStatus.OK)
  cancelLeaveRequest(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
  ) {
    return this.attendance.cancelMyLeaveRequest(userIdOf(user), id);
  }

  /** Whether to show the Business jobs screen, plus badge counts. */
  @Get('summary')
  summary(@CurrentUser() user: AuthUser) {
    return this.jobs.summary(userIdOf(user));
  }

  /** tab = available | active | history (cursor-paged, newest first). */
  @Get('jobs')
  list(
    @CurrentUser() user: AuthUser,
    @Query('tab') tab?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    return this.jobs.list(userIdOf(user), {
      tab,
      cursor: cursor?.slice(0, 400),
      limit,
    });
  }

  @Get('jobs/:id')
  detail(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.jobs.detail(userIdOf(user), id);
  }

  @Post('jobs/:id/accept')
  @HttpCode(HttpStatus.OK)
  accept(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: JobExpectedVersionDto,
  ) {
    return this.jobs.accept(userIdOf(user), id, body?.expectedVersion);
  }

  @Post('jobs/:id/release')
  @HttpCode(HttpStatus.OK)
  release(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: JobReleaseDto,
  ) {
    return this.jobs.release(userIdOf(user), id, body.reason);
  }

  /** Mark unavailable on a warranty reopen job; transfers to another org technician. */
  @Post('jobs/:id/not-available')
  @HttpCode(HttpStatus.OK)
  notAvailable(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: JobNotAvailableDto,
  ) {
    return this.jobs.markNotAvailable(userIdOf(user), id, body);
  }

  /** Close a warranty reopen job as a new unrelated fault (not covered by original warranty). */
  @Post('jobs/:id/new-fault')
  @HttpCode(HttpStatus.OK)
  markNewFault(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: JobMarkNewFaultDto,
  ) {
    return this.jobs.markNewFault(userIdOf(user), id, body);
  }

  /** Chronological audit of prior visit(s) for a reopened warranty job. */
  @Get('jobs/:id/previous-audit')
  previousAudit(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.jobs.previousAuditForTechnician(userIdOf(user), id);
  }

  @Post('jobs/:id/start')
  @HttpCode(HttpStatus.OK)
  start(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: JobStartDto,
  ) {
    return this.jobs.start(userIdOf(user), id, body);
  }

  /** One photo per call (multipart field "file"); kind = DIAGNOSIS | PART | COMPLETION. */
  @Post('jobs/:id/photos')
  @HttpCode(HttpStatus.CREATED)
  uploadPhoto(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Query('kind') kind: string,
    @Req() req: MultipartRequest,
  ) {
    return this.jobs.uploadPhoto(userIdOf(user), id, kind, req);
  }

  @Delete('jobs/:id/photos/:photoId')
  removePhoto(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('photoId') photoId: string,
  ) {
    return this.jobs.removePhoto(userIdOf(user), id, photoId);
  }

  @Put('jobs/:id/diagnosis')
  diagnosis(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: JobDiagnosisDto,
  ) {
    return this.jobs.setDiagnosis(userIdOf(user), id, body);
  }

  // `parts/none` is declared before `parts/:partId`.
  @Put('jobs/:id/parts/none')
  noParts(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: JobNoPartsDto,
  ) {
    return this.jobs.setNoPartsUsed(userIdOf(user), id, body.noPartsUsed);
  }

  /** Parts that fit this job's service (category / subcategory), searchable. */
  @Get('jobs/:id/parts/catalog')
  partCatalog(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Query('q') q?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    return this.jobs.partCatalog(userIdOf(user), id, {
      q: typeof q === 'string' ? q.slice(0, 120) : undefined,
      cursor: typeof cursor === 'string' && cursor ? cursor.slice(0, 64) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Post('jobs/:id/parts')
  @HttpCode(HttpStatus.CREATED)
  addPart(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: JobPartDto,
  ) {
    return this.jobs.addPart(userIdOf(user), id, body);
  }

  @Post('jobs/:id/parts/:partId/remove')
  @HttpCode(HttpStatus.OK)
  removePart(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('partId') partId: string,
    @Body() body: JobPartRemoveDto,
  ) {
    return this.jobs.removePart(userIdOf(user), id, partId, body.reason);
  }

  /** Today's day report for a job in hand (what was done, why pending, next visit). */
  @Put('jobs/:id/day-report')
  dayReport(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: JobDayReportDto,
  ) {
    return this.jobs.submitDayReport(userIdOf(user), id, body);
  }

  /** File a missed past day (kept as late); work unlocks once none are left. */
  @Put('day-reports/:reportId')
  fileLateDayReport(
    @CurrentUser() user: AuthUser,
    @Param('reportId') reportId: string,
    @Body() body: JobDayReportDto,
  ) {
    return this.jobs.fileLateDayReport(userIdOf(user), reportId, body);
  }

  @Post('jobs/:id/complete')
  @HttpCode(HttpStatus.OK)
  complete(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: JobCompleteDto,
  ) {
    return this.jobs.complete(userIdOf(user), id, body);
  }
}
