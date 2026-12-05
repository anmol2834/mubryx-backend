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
  Put,
  Query,
} from '@nestjs/common';
import { Roles } from '../../../common/decorators/roles.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { UserRole } from '../../../common/enums/user-role.enum';
import { B2bPlatformAdminService } from '../services/b2b-platform-admin.service';
import { B2bTechnicianService } from '../services/b2b-technician.service';
import { B2bRecoveryService } from '../services/b2b-recovery.service';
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
  ) {}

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
  assignTechnicians(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: AdminB2bAssignTechniciansDto,
  ) {
    return this.technicians.assignTechnicians(id, body, user.sub);
  }

  @Delete('organizations/:id/technicians/:technicianId')
  unassignTechnician(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Param('technicianId') technicianId: string,
    @Query('reason') reason?: string,
    @Query('release') release?: string,
  ) {
    return this.technicians.unassignTechnician(id, technicianId, user.sub, {
      reason: reason?.trim().slice(0, 300) || undefined,
      releaseToTaskBased: release === 'true',
    });
  }

  @Put('technicians/:technicianId/workforce-mode')
  setWorkforceMode(
    @CurrentUser() user: any,
    @Param('technicianId') technicianId: string,
    @Body() body: AdminWorkforceModeDto,
  ) {
    return this.technicians.setWorkforceMode(
      technicianId,
      body.mode,
      user.sub,
      body.reason,
    );
  }
}
