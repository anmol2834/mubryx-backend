import {
  Controller,
  Get,
  Patch,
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
import { AdminTechniciansService } from '../services/admin-technicians.service';
import { AdminTechniciansQueryDto } from '../dto/admin-query.dto';
import { AdminUpdateTechnicianStatusDto } from '../dto/update-technician-status.dto';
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
  const userAgent = req.headers['user-agent'] || 'Unknown';
  return { ip, userAgent };
}

@ApiTags('Admin Technicians')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller('admin/technicians')
export class AdminTechniciansController {
  constructor(private readonly techniciansService: AdminTechniciansService) {}

  @Get()
  @ApiOperation({ summary: 'List and filter technicians' })
  async getTechnicians(@Query() query: AdminTechniciansQueryDto, @Query('refresh') refresh?: string) {
    return this.techniciansService.getTechnicians(query, refresh === 'true');
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get full technician profile with documents and bank details' })
  async getTechnicianById(@Param('id') id: string, @Query('refresh') refresh?: string) {
    return this.techniciansService.getTechnicianById(id, refresh === 'true');
  }

  @Patch(':id/status')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Approve, reject, or suspend technician onboarding status' })
  async updateTechnicianStatus(
    @Param('id') id: string,
    @Body() dto: AdminUpdateTechnicianStatusDto,
    @CurrentUser() user: any,
    @Req() req: FastifyRequest,
  ) {
    const adminUserId = user?.userId || user?.sub || user?.id;
    const { ip, userAgent } = getIpAndAgent(req);
    return this.techniciansService.updateTechnicianStatus(id, dto, adminUserId, ip, userAgent);
  }

  @Patch(':id/reupload')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Enable or disable document re-upload for a specific technician' })
  async toggleDocumentReupload(
    @Param('id') id: string,
    @Body() body: { allowReupload: boolean; reason?: string },
    @CurrentUser() user: any,
    @Req() req: FastifyRequest,
  ) {
    const adminUserId = user?.userId || user?.sub || user?.id;
    const { ip, userAgent } = getIpAndAgent(req);
    return this.techniciansService.toggleDocumentReupload(
      id,
      body.allowReupload,
      body.reason,
      adminUserId,
      ip,
      userAgent,
    );
  }

  @Get(':id/documents/:docId/signed-url')
  @ApiOperation({ summary: 'Get secure signed URL for viewing private technician document' })
  async getDocumentSignedUrl(
    @Param('id') id: string,
    @Param('docId') docId: string,
  ) {
    return this.techniciansService.getDocumentSignedUrl(id, docId);
  }

  @Patch(':id/bank-details/verify')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify or unverify a technician bank account and UPI details' })
  async verifyBankDetails(
    @Param('id') technicianId: string,
    @Body() body: { isVerified: boolean; upiVerified?: boolean; reason?: string },
    @CurrentUser() user: any,
    @Req() req: FastifyRequest,
  ) {
    const adminUserId = user?.userId || user?.sub || user?.id;
    const { ip, userAgent } = getIpAndAgent(req);
    return this.techniciansService.verifyBankDetails(
      technicianId,
      Boolean(body.isVerified),
      body.upiVerified,
      body.reason,
      adminUserId,
      ip,
      userAgent,
    );
  }

  @Patch(':id/documents/:docId/status')
  @ApiOperation({ summary: 'Verify or reject a technician document by technician ID and document ID' })
  async updateTechnicianDocumentStatus(
    @Param('id') technicianId: string,
    @Param('docId') docId: string,
    @Body() body: { status: 'VERIFIED' | 'REJECTED' | 'PENDING'; reason?: string; rejectionReason?: string },
    @CurrentUser() user: any,
    @Req() req: FastifyRequest,
  ) {
    const adminUserId = user?.userId || user?.sub || user?.id;
    const { ip, userAgent } = getIpAndAgent(req);
    const reason = body.reason || body.rejectionReason;
    return this.techniciansService.updateDocumentStatus(
      docId,
      body.status,
      reason,
      adminUserId,
      ip,
      userAgent,
      technicianId,
    );
  }
}
