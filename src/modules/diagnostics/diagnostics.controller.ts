import {
  Controller,
  Post,
  Get,
  Param,
  Body,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
  BadRequestException,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { DiagnosticsService } from './diagnostics.service';
import { EstimateRevisionService } from './estimate-revision.service';
import { CreateOrUpdateDiagnosticDto } from './dto/create-diagnostic.dto';
import {
  CreateEstimateRevisionDto,
  EstimateDecisionDto,
} from './dto/estimate-revision.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { UserRole } from '../../common/enums/user-role.enum';
import { ApplianceCategory } from '../../generated/prisma/client';

import { Public } from '../../common/decorators/public.decorator';
function getUserIdFromUser(user: any): string {
  return user.sub || user.id || user.userId;
}

function getUserRoleFromUser(user: any): UserRole {
  return user.role || UserRole.CUSTOMER;
}

@ApiTags('Diagnostics & Appliance Intelligence')
@Controller()
export class DiagnosticsController {
  constructor(
    private readonly diagnosticsService: DiagnosticsService,
    private readonly estimateRevisionService: EstimateRevisionService,
  ) {}

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.TECHNICIAN, UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @Post('technicians/bookings/:bookingId/items/:bookingItemId/diagnostic')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Record or update diagnostic record for an explicit booking item' })
  async recordItemDiagnostic(
    @CurrentUser() user: any,
    @Param('bookingId') bookingId: string,
    @Param('bookingItemId') bookingItemId: string,
    @Body() dto: CreateOrUpdateDiagnosticDto,
  ) {
    const userId = getUserIdFromUser(user);
    const userRole = getUserRoleFromUser(user);
    dto.bookingItemId = bookingItemId;
    return this.diagnosticsService.recordOrUpdateDiagnostic(userId, userRole, bookingId, dto);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.TECHNICIAN, UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @Get('technicians/bookings/:bookingId/items/:bookingItemId/diagnostic')
  @ApiOperation({ summary: 'Retrieve diagnostic record and revisions for an explicit booking item' })
  async getItemDiagnostic(
    @CurrentUser() user: any,
    @Param('bookingId') bookingId: string,
    @Param('bookingItemId') bookingItemId: string,
  ) {
    const userId = getUserIdFromUser(user);
    const userRole = getUserRoleFromUser(user);
    return this.diagnosticsService.getDiagnosticByBookingId(userId, userRole, bookingId, bookingItemId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.TECHNICIAN, UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @Post('technicians/bookings/:id/diagnostic')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Record or update diagnostic record for a booking' })
  async recordDiagnostic(
    @CurrentUser() user: any,
    @Param('id') bookingId: string,
    @Body() dto: CreateOrUpdateDiagnosticDto,
  ) {
    const userId = getUserIdFromUser(user);
    const userRole = getUserRoleFromUser(user);
    return this.diagnosticsService.recordOrUpdateDiagnostic(userId, userRole, bookingId, dto);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.TECHNICIAN, UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @Get('technicians/bookings/:id/diagnostic')
  @ApiOperation({ summary: 'Retrieve full diagnostic record and revisions for a booking' })
  async getDiagnostic(
    @CurrentUser() user: any,
    @Param('id') bookingId: string,
    @Query('bookingItemId') bookingItemId?: string,
  ) {
    const userId = getUserIdFromUser(user);
    const userRole = getUserRoleFromUser(user);
    return this.diagnosticsService.getDiagnosticByBookingId(userId, userRole, bookingId, bookingItemId);
  }

  @Public()
  @Get('diagnostics/taxonomy/:category')
  @ApiOperation({
    summary: 'Retrieve versioned domain taxonomy catalog and measurement metadata for an appliance category',
  })
  async getTaxonomy(@Param('category') category: string) {
    const catUpper = category.toUpperCase();
    if (!Object.values(ApplianceCategory).includes(catUpper as ApplianceCategory)) {
      throw new BadRequestException(
        `Invalid category '${category}'. Valid categories: ${Object.values(ApplianceCategory).join(', ')}`,
      );
    }
    return this.diagnosticsService.getTaxonomyForCategory(catUpper as ApplianceCategory);
  }

  @Public()
  @Get('diagnostics/brands')
  @ApiOperation({ summary: 'Retrieve canonical appliance brands with optional search query' })
  async getBrands(@Query('q') query?: string) {
    return this.diagnosticsService.getCanonicalBrands(query);
  }

  @Public()
  @Get('public/research/intelligence-summary')
  @ApiOperation({
    summary: 'Public privacy-safe aggregated research intelligence (enforces N >= 20 cohort suppression)',
  })
  async getPublicIntelligenceSummary(@Query('category') category?: ApplianceCategory) {
    const selectedCategory = category || ApplianceCategory.AIR_CONDITIONER;
    if (!Object.values(ApplianceCategory).includes(selectedCategory)) {
      throw new BadRequestException('Invalid appliance category provided.');
    }
    return this.diagnosticsService.getPublicIntelligenceSummary(selectedCategory);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @Post('admin/diagnostics/seed-brands')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Seed standard canonical appliance brands (Admin only)' })
  async seedBrands() {
    await this.diagnosticsService.seedStandardBrands();
    return { success: true, message: 'Standard brands seeded successfully.' };
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.TECHNICIAN, UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @Post('diagnostics/bookings/:id/estimates')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Record estimate revision with physical damage / billable extras',
  })
  async recordEstimate(
    @CurrentUser() user: any,
    @Param('id') bookingId: string,
    @Body() dto: CreateEstimateRevisionDto,
  ) {
    const userId = getUserIdFromUser(user);
    const userRole = getUserRoleFromUser(user);
    return this.estimateRevisionService.recordEstimateRevision(
      userId,
      userRole,
      bookingId,
      dto,
    );
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Get('diagnostics/bookings/:id/estimates')
  @ApiOperation({ summary: 'Get all estimate revisions for a booking' })
  async getEstimates(@CurrentUser() user: any, @Param('id') bookingId: string) {
    return this.estimateRevisionService.getEstimateRevisionsForUser(user, bookingId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Post('diagnostics/bookings/:id/estimates/:revisionNumber/decision')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Approve or reject estimate revision' })
  async decideEstimate(
    @CurrentUser() user: any,
    @Param('id') bookingId: string,
    @Param('revisionNumber') revisionNumber: string,
    @Body() dto: EstimateDecisionDto,
  ) {
    const userId = getUserIdFromUser(user);
    const userRole = getUserRoleFromUser(user);
    return this.estimateRevisionService.approveOrRejectRevision(
      userId,
      userRole,
      bookingId,
      parseInt(revisionNumber, 10),
      dto.decision,
      dto.reason,
    );
  }
}
