import {
  Controller,
  Get,
  Patch,
  Param,
  Query,
  Body,
  UseGuards,
  Req,
  Res,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { FastifyRequest, FastifyReply } from 'fastify';
import { AdminTechniciansService } from '../services/admin-technicians.service';
import { AdminDocumentsQueryDto } from '../dto/admin-query.dto';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { Roles } from '../../../common/decorators/roles.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { UserRole } from '../../../common/enums/user-role.enum';

@ApiTags('Admin Documents')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller('admin/documents')
export class AdminDocumentsController {
  constructor(private readonly techniciansService: AdminTechniciansService) {}

  @Get()
  @ApiOperation({ summary: 'List and filter technician KYC documents with secure Wasabi signed URLs' })
  async getDocuments(
    @Query() query: AdminDocumentsQueryDto,
    @Query('refresh') refresh?: string,
  ) {
    return this.techniciansService.getDocuments(query, refresh === 'true');
  }

  @Get(':id/signed-url')
  @ApiOperation({ summary: 'Get direct signed URL for a specific document by document ID' })
  async getDocumentSignedUrlById(@Param('id') id: string) {
    return this.techniciansService.getDocumentSignedUrlById(id);
  }

  @Get(':id/file')
  @ApiOperation({ summary: 'Stream raw technician document content from S3 or legacy local storage' })
  async getDocumentFile(
    @Param('id') id: string,
    @Res() res: FastifyReply,
  ) {
    const file = await this.techniciansService.getDocumentFile(id);
    res.header('Content-Type', file.mimeType);
    res.header('Content-Disposition', `inline; filename="${file.filename}"`);
    res.header('Cache-Control', 'private, no-store');
    res.header('X-Content-Type-Options', 'nosniff');
    return res.send(file.buffer);
  }

  @Patch(':id/status')
  @ApiOperation({ summary: 'Verify or reject a specific technician document' })
  async updateDocumentStatus(
    @Param('id') id: string,
    @Body() body: { status: 'VERIFIED' | 'REJECTED' | 'PENDING'; reason?: string; rejectionReason?: string },
    @CurrentUser() user: any,
    @Req() req: FastifyRequest,
  ) {
    const adminUserId = user?.userId || user?.sub || user?.id;
    const ip = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.ip || '127.0.0.1';
    const userAgent = req.headers['user-agent'] || 'Unknown';
    const reason = body.reason || body.rejectionReason;
    return this.techniciansService.updateDocumentStatus(
      id,
      body.status,
      reason,
      adminUserId,
      ip,
      userAgent,
    );
  }
}

