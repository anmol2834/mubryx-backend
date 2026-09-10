import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { AdminFinanceService } from '../services/admin-finance.service';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { Roles } from '../../../common/decorators/roles.decorator';
import { UserRole } from '../../../common/enums/user-role.enum';

@ApiTags('Admin Finance')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller('admin/finance')
export class AdminFinanceController {
  constructor(private readonly financeService: AdminFinanceService) {}

  @Get('overview')
  @ApiOperation({ summary: 'Get Admin Wallet and financial revenue overview' })
  async getOverview() {
    return this.financeService.getOverview();
  }
}
