import {
  Controller,
  Get,
  Post,
  Patch,
  Put,
  Body,
  Query,
  HttpCode,
  HttpStatus,
  UseGuards,
  Req,
  BadRequestException,
  HttpException,
  Headers,
  UnauthorizedException,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
} from '@nestjs/swagger';
import { TechniciansService } from './technicians.service';
import {
  TechnicianRequestOtpDto,
  TechnicianVerifyOtpDto,
} from './dto/auth.dto';
import {
  UpdateBasicInfoDto,
  UpdateProfileDto,
  RequestEmailChangeOtpDto,
  VerifyEmailChangeOtpDto,
  UpsertBankDetailsDto,
  UpdateSkillsDto,
  UpdateExperienceDto,
  UpdateStatusDto,
  UpdateLocationDto,
} from './dto/onboarding.dto';
import {
  GetNearbyLeadsQueryDto,
  PaginatedNearbyLeadsResponseDto,
} from './dto/nearby-leads.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { DocumentType } from '../../generated/prisma/client';
import { FastifyRequest } from 'fastify';

import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { UserRole } from '../../common/enums/user-role.enum';
function getUserIdFromUser(user: any): string {
  const userId = user?.userId || user?.sub || user?.id;
  if (!userId) {
    throw new BadRequestException('Invalid or missing user context in token');
  }
  return userId;
}

@ApiTags('Technicians')
@Roles(UserRole.TECHNICIAN)
@Controller('technicians')
export class TechniciansController {
  constructor(private readonly techniciansService: TechniciansService) {}

  @Public()
  @Post('auth/request-otp')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Request dual-channel (SMS + Email) OTP for Technician Sign-In or Onboarding' })
  @ApiResponse({ status: 200, description: 'OTP sent successfully' })
  async requestOtp(@Body() dto: TechnicianRequestOtpDto) {
    return this.techniciansService.requestOtp(dto);
  }

  @Public()
  @Post('auth/verify-otp')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify OTP and get Technician token' })
  @ApiResponse({ status: 200, description: 'OTP verified successfully' })
  async verifyOtp(
    @Body() dto: TechnicianVerifyOtpDto,
    @Headers('user-agent') userAgent: string,
  ) {
    return this.techniciansService.verifyOtp(dto, userAgent);
  }

  @Public()
  @Post('auth/refresh')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Refresh technician auth token' })
  @ApiResponse({ status: 200, description: 'Tokens refreshed successfully' })
  async refresh(
    @Body() body: { token?: string; refreshToken?: string } | undefined,
    @Headers('authorization') authHeader: string,
    @Headers('user-agent') userAgent: string,
  ) {
    let token = body?.token || body?.refreshToken;
    if (!token && authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.split(' ')[1];
    }
    if (!token) {
      throw new UnauthorizedException('Refresh token not provided');
    }
    return this.techniciansService.refreshTokens(token, userAgent);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Get('dashboard/p0')
  @ApiOperation({
    summary:
      'Get P0 immediate technician dashboard data (Profile basic info, Active job, Today summary)',
  })
  async getP0Dashboard(@CurrentUser() user: any) {
    const userId = getUserIdFromUser(user);
    return this.techniciansService.getP0Dashboard(userId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Get('dashboard/p1')
  @ApiOperation({
    summary:
      'Get P1 non-blocking technician metrics (Earnings, Rating, Acceptance rate)',
  })
  async getP1Dashboard(@CurrentUser() user: any) {
    const userId = getUserIdFromUser(user);
    return this.techniciansService.getP1Dashboard(userId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Get('onboarding/profile')
  @ApiOperation({
    summary: 'Get current technician profile and onboarding status',
  })
  async getProfile(
    @CurrentUser() user: any,
    @Query('refresh') refresh?: string,
  ) {
    const userId = getUserIdFromUser(user);
    return this.techniciansService.getProfile(userId, refresh === 'true');
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Patch('profile')
  @ApiOperation({
    summary: 'Update technician name and city from profile editor',
  })
  async updateProfile(
    @CurrentUser() user: any,
    @Body() dto: UpdateProfileDto,
  ) {
    const userId = getUserIdFromUser(user);
    return this.techniciansService.updateProfile(userId, dto);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Post('profile/email/request-otp')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Send verification OTP to a new email address before updating login email',
  })
  async requestEmailChangeOtp(
    @CurrentUser() user: any,
    @Body() dto: RequestEmailChangeOtpDto,
  ) {
    const userId = getUserIdFromUser(user);
    return this.techniciansService.requestEmailChangeOtp(userId, dto.newEmail);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Post('profile/email/verify')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Verify OTP and atomically switch technician login email',
  })
  async verifyEmailChangeOtp(
    @CurrentUser() user: any,
    @Body() dto: VerifyEmailChangeOtpDto,
  ) {
    const userId = getUserIdFromUser(user);
    return this.techniciansService.verifyEmailChangeOtp(userId, dto.code);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Get('performance')
  @ApiOperation({
    summary:
      'Get authenticated technician performance metrics (backend-authoritative, no hardcoded values)',
  })
  async getPerformance(@CurrentUser() user: any) {
    const userId = getUserIdFromUser(user);
    return this.techniciansService.getPerformance(userId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Patch('onboarding/basic-info')
  @ApiOperation({ summary: 'Update basic information' })
  async updateBasicInfo(
    @CurrentUser() user: any,
    @Body() dto: UpdateBasicInfoDto,
  ) {
    const userId = getUserIdFromUser(user);
    return this.techniciansService.updateBasicInfo(userId, dto);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Post('onboarding/documents')
  @ApiOperation({
    summary: 'Upload a technician verification document directly',
  })
  async uploadDocument(@CurrentUser() user: any, @Req() req: FastifyRequest) {
    const userId = getUserIdFromUser(user);

    if (!req.isMultipart || !req.isMultipart()) {
      throw new BadRequestException('Request must be multipart/form-data');
    }

    try {
      const data = await req.file();
      if (!data) {
        throw new BadRequestException('No document file was uploaded');
      }

      const rawType = (data.fields as any)?.documentType;
      const rawDocType = String(
        (req.query as any)?.documentType ||
          (typeof rawType === 'object' ? rawType?.value : rawType) ||
          '',
      )
        .trim()
        .toUpperCase();

      if (!rawDocType) {
        throw new BadRequestException('documentType field is required');
      }
      if (!Object.values(DocumentType).includes(rawDocType as DocumentType)) {
        throw new BadRequestException(
          `Invalid documentType. Allowed values: ${Object.values(DocumentType).join(', ')}`,
        );
      }

      const documentType = rawDocType as DocumentType;
      const buffer = await data.toBuffer();
      return await this.techniciansService.uploadDocument(userId, documentType, {
        buffer,
        filename: data.filename,
        mimetype: data.mimetype,
      });
    } catch (err: any) {
      console.error(`[UploadDocument Error] User: ${userId}`, err);
      if (err instanceof HttpException) throw err;
      throw new BadRequestException(`Document upload failed: ${err?.message || 'Unknown error'}`);
    }
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Post('onboarding/profile-photo')
  @ApiOperation({ summary: 'Upload a technician profile photo directly' })
  async uploadProfilePhoto(
    @CurrentUser() user: any,
    @Req() req: FastifyRequest,
  ) {
    const userId = getUserIdFromUser(user);

    if (!req.isMultipart || !req.isMultipart()) {
      throw new BadRequestException('Request must be multipart/form-data');
    }

    try {
      const data = await req.file();
      if (!data) {
        throw new BadRequestException('No photo file was uploaded');
      }

      const buffer = await data.toBuffer();
      return await this.techniciansService.uploadProfilePhoto(userId, {
        buffer,
        filename: data.filename,
        mimetype: data.mimetype,
      });
    } catch (err: any) {
      console.error(`[UploadProfilePhoto Error] User: ${userId}`, err);
      if (err instanceof HttpException) throw err;
      throw new BadRequestException(`Profile photo upload failed: ${err?.message || 'Unknown error'}`);
    }
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Post('profile/photo')
  @ApiOperation({ summary: 'Self-service update for technician profile picture' })
  async updateOwnProfilePhoto(
    @CurrentUser() user: any,
    @Req() req: FastifyRequest,
  ) {
    const userId = getUserIdFromUser(user);

    if (!req.isMultipart || !req.isMultipart()) {
      throw new BadRequestException('Request must be multipart/form-data');
    }

    try {
      const data = await req.file();
      if (!data) {
        throw new BadRequestException('No photo file was uploaded');
      }

      const buffer = await data.toBuffer();
      return await this.techniciansService.uploadProfilePhoto(
        userId,
        {
          buffer,
          filename: data.filename,
          mimetype: data.mimetype,
        },
        { allowSelfServiceUpdate: true },
      );
    } catch (err: any) {
      console.error(`[UpdateProfilePhoto Error] User: ${userId}`, err);
      if (err instanceof HttpException) throw err;
      throw new BadRequestException(`Profile photo update failed: ${err?.message || 'Unknown error'}`);
    }
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Get('bank-details')
  @ApiOperation({ summary: 'Get authenticated technician bank details and passbook document' })
  async getBankDetails(@CurrentUser() user: any) {
    const userId = getUserIdFromUser(user);
    return this.techniciansService.getBankDetails(userId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Put('bank-details')
  @ApiOperation({ summary: 'Create or update technician bank details (onboarding and profile self-service)' })
  async upsertBankDetails(
    @CurrentUser() user: any,
    @Body() dto: UpsertBankDetailsDto,
  ) {
    const userId = getUserIdFromUser(user);
    return this.techniciansService.upsertBankDetails(userId, dto);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Post('bank-details/passbook')
  @ApiOperation({ summary: 'Upload technician bank passbook or cancelled cheque photo' })
  async uploadPassbookDocument(
    @CurrentUser() user: any,
    @Req() req: FastifyRequest,
  ) {
    const userId = getUserIdFromUser(user);

    if (!req.isMultipart || !req.isMultipart()) {
      throw new BadRequestException('Request must be multipart/form-data');
    }

    try {
      const data = await req.file({
        limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 5 },
      });
      if (!data) {
        throw new BadRequestException('No passbook file was uploaded');
      }

      const buffer = await data.toBuffer();
      return await this.techniciansService.uploadPassbookDocument(userId, {
        buffer,
        filename: data.filename,
        mimetype: data.mimetype,
      });
    } catch (err: any) {
      if (err instanceof HttpException) throw err;
      if (err?.code === 'FST_REQ_FILE_TOO_LARGE') {
        throw new BadRequestException('Passbook file size exceeds the 5MB limit.');
      }
      throw new BadRequestException(
        `Passbook upload failed: ${err?.message || 'Unknown error'}`,
      );
    }
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Put('onboarding/skills')
  @ApiOperation({ summary: 'Update selected skills (services)' })
  async updateSkills(@CurrentUser() user: any, @Body() dto: UpdateSkillsDto) {
    const userId = getUserIdFromUser(user);
    return this.techniciansService.updateSkills(userId, dto);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Put('onboarding/experience')
  @ApiOperation({ summary: 'Update work experience history' })
  async updateExperience(
    @CurrentUser() user: any,
    @Body() dto: UpdateExperienceDto,
  ) {
    const userId = getUserIdFromUser(user);
    return this.techniciansService.updateExperience(userId, dto);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Post('onboarding/submit')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Submit application for review' })
  async submitApplication(@CurrentUser() user: any) {
    const userId = getUserIdFromUser(user);
    return this.techniciansService.submitApplication(userId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Patch('status')
  @ApiOperation({ summary: 'Update technician online/offline status' })
  async updateStatus(@CurrentUser() user: any, @Body() dto: UpdateStatusDto) {
    const userId = getUserIdFromUser(user);
    return this.techniciansService.updateStatus(
      userId,
      dto.status === 'online',
    );
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Patch('location')
  @ApiOperation({ summary: 'Update technician GPS location' })
  async updateLocation(
    @CurrentUser() user: any,
    @Body() dto: UpdateLocationDto,
  ) {
    const userId = getUserIdFromUser(user);
    if (dto.latitude === undefined || dto.longitude === undefined) {
      throw new BadRequestException('Latitude and longitude are required');
    }
    return this.techniciansService.updateLocation(
      userId,
      dto.latitude,
      dto.longitude,
      dto.city,
      dto.state,
      {
        accuracy: dto.accuracy,
        heading: dto.heading,
        speed: dto.speed,
        timestamp: dto.timestamp,
      },
    );
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Get('nearby-leads')
  @ApiOperation({
    summary:
      'Get nearby incoming bookings for technician with cursor pagination & filtering',
  })
  @ApiResponse({ status: 200, type: PaginatedNearbyLeadsResponseDto })
  async getNearbyLeads(
    @CurrentUser() user: any,
    @Query() query: GetNearbyLeadsQueryDto,
  ) {
    const userId = getUserIdFromUser(user);
    return this.techniciansService.getNearbyLeads(userId, {
      limit: query.limit,
      cursor: query.cursor,
      sort: query.sort,
      category: query.category,
      latitude: query.latitude,
      longitude: query.longitude,
    });

  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Get('notifications')
  @ApiOperation({ summary: 'Get notifications for technician' })
  async getNotifications(
    @CurrentUser() user: any,
    @Query('scope') scope?: string,
  ) {
    const userId = getUserIdFromUser(user);
    return this.techniciansService.getNotifications(userId, scope);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Patch('notifications/read-all')
  @ApiOperation({ summary: 'Mark all notifications as read' })
  async markAllNotificationsRead(@CurrentUser() user: any) {
    const userId = getUserIdFromUser(user);
    return this.techniciansService.markAllNotificationsRead(userId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Patch('notifications/:id/read')
  @ApiOperation({ summary: 'Mark notification as read' })
  async markNotificationRead(
    @CurrentUser() user: any,
    @Req() req: FastifyRequest,
  ) {
    const userId = getUserIdFromUser(user);
    const notificationId = (req.params as any).id;
    return this.techniciansService.markNotificationRead(userId, notificationId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Get('earnings')
  @ApiOperation({ summary: 'Get detailed earnings and transaction ledger' })
  async getEarnings(@CurrentUser() user: any) {
    const userId = getUserIdFromUser(user);
    return this.techniciansService.getEarnings(userId);
  }
}
