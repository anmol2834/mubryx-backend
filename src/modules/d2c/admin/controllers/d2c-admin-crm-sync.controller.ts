import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../../../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../../../common/guards/roles.guard';
import { Roles } from '../../../../common/decorators/roles.decorator';
import { CurrentUser } from '../../../../common/decorators/current-user.decorator';
import { UserRole } from '../../../../common/enums/user-role.enum';
import { D2cAdminCrmSyncService } from '../services/d2c-admin-crm-sync.service';
import {
  D2cCrmSyncQueueQueryDto,
  D2cUpdateCrmSyncStatusDto,
} from '../dto/d2c-admin-crm-sync.dto';

function getAdminId(user: any): string {
  return user?.sub || user?.id || user?.userId || 'ADMIN';
}

@ApiTags('D2C Field Engineering — Admin CRM Sync Audit')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller('d2c/admin')
export class D2cAdminCrmSyncController {
  constructor(private readonly crmSyncService: D2cAdminCrmSyncService) {}

  @Get('crm-sync/queue')
  @ApiOperation({
    summary:
      'Audit Queue: List completed OEM jobs pending manual input into Brand CRM portal',
  })
  @ApiResponse({ status: 200, description: 'Audit queue returned' })
  async getCrmSyncQueue(@Query() query: D2cCrmSyncQueueQueryDto) {
    return this.crmSyncService.getCrmSyncQueue(query);
  }

  @Get('crm-sync/stats')
  @ApiOperation({
    summary: 'Get CRM synchronization audit metrics (pending, synced today, rejected)',
  })
  @ApiResponse({ status: 200, description: 'Stats returned' })
  async getCrmSyncStats() {
    return this.crmSyncService.getCrmSyncStats();
  }

  @Get('jobs/:id/audit')
  @ApiOperation({
    summary:
      'Consolidated Audit Package: Full evidentiary photos, verified serial, and customer sign-off for OEM portal entry',
  })
  @ApiResponse({ status: 200, description: 'Audit details returned' })
  async getJobAuditDetails(@Param('id') id: string) {
    return this.crmSyncService.getJobAuditDetails(id);
  }

  @Patch('jobs/:id/crm-sync')
  @ApiOperation({
    summary:
      'Mark job as manually synced into OEM brand CRM with portal closing reference & notes',
  })
  @ApiResponse({ status: 200, description: 'CRM sync status updated' })
  async updateCrmSyncStatus(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: D2cUpdateCrmSyncStatusDto,
  ) {
    const adminId = getAdminId(user);
    return this.crmSyncService.updateCrmSyncStatus(id, dto, adminId);
  }
}
