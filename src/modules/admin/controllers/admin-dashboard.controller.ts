import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { AdminDashboardService } from '../services/admin-dashboard.service';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { Roles } from '../../../common/decorators/roles.decorator';
import { UserRole } from '../../../common/enums/user-role.enum';

@ApiTags('Admin Dashboard')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller('admin/dashboard')
export class AdminDashboardController {
  constructor(private readonly dashboardService: AdminDashboardService) {}

  @Get('stats')
  @ApiOperation({ summary: 'Get aggregated platform statistics' })
  @ApiQuery({ name: 'refresh', required: false, type: Boolean })
  async getStats(@Query('refresh') refresh?: string) {
    return this.dashboardService.getStats(refresh === 'true');
  }

  @Get('operations-overview')
  @ApiOperation({ summary: 'High-performance aggregated feed for Operations Overview dashboard' })
  @ApiQuery({ name: 'refresh', required: false, type: Boolean })
  async getOperationsOverview(@Query('refresh') refresh?: string) {
    return this.dashboardService.getOperationsOverview(refresh === 'true');
  }
}
