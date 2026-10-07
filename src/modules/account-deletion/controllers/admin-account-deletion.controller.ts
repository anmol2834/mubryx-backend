import {
  Controller,
  Get,
  Post,
  Param,
  Query,
  Body,
  UseGuards,
  Req,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { FastifyRequest } from 'fastify';
import { AccountDeletionService } from '../services/account-deletion.service';
import { AdminAccountDeletionQueryDto } from '../dto/admin-account-deletion-query.dto';
import {
  RejectDeletionRequestDto,
  ApproveDeletionRequestDto,
} from '../dto/admin-account-deletion-action.dto';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { Roles } from '../../../common/decorators/roles.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { UserRole } from '../../../common/enums/user-role.enum';

function getIpAndAgent(req: FastifyRequest) {
  const ip =
    (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
    req.ip ||
    '127.0.0.1';
  const userAgent = (req.headers['user-agent'] as string) || 'Unknown';
  return { ip, userAgent };
}

@ApiTags('Admin Account Deletion')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller('admin/account-deletion-requests')
export class AdminAccountDeletionController {
  constructor(private readonly service: AccountDeletionService) {}

  @Get()
  @ApiOperation({ summary: 'List and filter account deletion requests' })
  async list(@Query() query: AdminAccountDeletionQueryDto) {
    return this.service.getAdminRequests(query);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get account deletion request details and account diagnostics' })
  async getById(@Param('id') id: string) {
    return this.service.getAdminRequestById(id);
  }

  @Post(':id/approve')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Approve and execute safe account deletion / anonymization workflow' })
  async approve(
    @Param('id') id: string,
    @Body() dto: ApproveDeletionRequestDto,
    @CurrentUser() adminUser: any,
    @Req() req: FastifyRequest,
  ) {
    const adminId = adminUser?.userId || adminUser?.sub || adminUser?.id;
    const { ip, userAgent } = getIpAndAgent(req);
    return this.service.approveAndExecuteDeletion(id, dto, adminId, ip, userAgent);
  }

  @Post(':id/reject')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reject an account deletion request with a reason' })
  async reject(
    @Param('id') id: string,
    @Body() dto: RejectDeletionRequestDto,
    @CurrentUser() adminUser: any,
    @Req() req: FastifyRequest,
  ) {
    const adminId = adminUser?.userId || adminUser?.sub || adminUser?.id;
    const { ip, userAgent } = getIpAndAgent(req);
    return this.service.rejectRequest(id, dto, adminId, ip, userAgent);
  }

  @Post(':id/retry')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Retry a failed account deletion transaction' })
  async retry(
    @Param('id') id: string,
    @CurrentUser() adminUser: any,
    @Req() req: FastifyRequest,
  ) {
    const adminId = adminUser?.userId || adminUser?.sub || adminUser?.id;
    const { ip, userAgent } = getIpAndAgent(req);
    return this.service.retryDeletion(id, adminId, ip, userAgent);
  }
}
