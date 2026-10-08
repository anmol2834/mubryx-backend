import {
  Controller,
  Get,
  Param,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { AdminTechniciansService } from '../services/admin-technicians.service';
import { AdminDocumentsQueryDto } from '../dto/admin-query.dto';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { Roles } from '../../../common/decorators/roles.decorator';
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
}
