import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Patch,
  Post,
  Put,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiConsumes,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { FastifyRequest } from 'fastify';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { D2cOnboardingService } from '../services/d2c-onboarding.service';
import {
  D2cUpdatePersonalInfoDto,
  D2cUpdateSkillsDto,
} from '../dto/d2c-onboarding.dto';

import { Roles } from '../../../common/decorators/roles.decorator';
import { UserRole } from '../../../common/enums/user-role.enum';
function getUserId(user: any): string {
  const userId = user?.sub || user?.id || user?.userId;
  if (!userId) {
    throw new UnauthorizedException('Invalid user context');
  }
  return userId;
}

@ApiTags('D2C Field Engineering — Onboarding')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Roles(UserRole.D2C_TECHNICIAN)
@Controller('d2c/onboarding')
export class D2cOnboardingController {
  constructor(private readonly d2cOnboardingService: D2cOnboardingService) {}

  @Get('profile')
  @ApiOperation({
    summary: 'Get current D2C technician profile details & onboarding state',
  })
  @ApiResponse({ status: 200, description: 'Profile retrieved successfully' })
  async getProfile(@CurrentUser() user: any) {
    const userId = getUserId(user);
    return this.d2cOnboardingService.getProfile(userId);
  }

  @Patch('personal-info')
  @ApiOperation({
    summary:
      'Update technician personal details (Name, Alternate Phone, Operating City, Pincode)',
  })
  @ApiResponse({ status: 200, description: 'Personal details updated' })
  async updatePersonalInfo(
    @CurrentUser() user: any,
    @Body() dto: D2cUpdatePersonalInfoDto,
  ) {
    const userId = getUserId(user);
    return this.d2cOnboardingService.updatePersonalInfo(userId, dto);
  }

  @Patch('basic-info')
  @ApiOperation({ summary: 'Alias for personal-info endpoint' })
  async updateBasicInfo(
    @CurrentUser() user: any,
    @Body() dto: D2cUpdatePersonalInfoDto,
  ) {
    const userId = getUserId(user);
    return this.d2cOnboardingService.updatePersonalInfo(userId, dto);
  }

  @Put('skills')
  @ApiOperation({
    summary: 'Update appliance categories and vehicle/toolkit possession',
  })
  @ApiResponse({ status: 200, description: 'Skills updated successfully' })
  async updateSkills(
    @CurrentUser() user: any,
    @Body() dto: D2cUpdateSkillsDto,
  ) {
    const userId = getUserId(user);
    return this.d2cOnboardingService.updateSkills(userId, dto);
  }

  @Post('documents')
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary:
      'Stream KYC document (PROFILE_PHOTO, AADHAAR_FRONT, DRIVING_LICENSE) to Wasabi S3',
  })
  @ApiResponse({ status: 200, description: 'Document uploaded successfully' })
  async uploadDocument(
    @CurrentUser() user: any,
    @Req() req: FastifyRequest,
  ) {
    const userId = getUserId(user);

    if (!req.isMultipart || !req.isMultipart()) {
      throw new BadRequestException('Request must be multipart/form-data');
    }

    try {
      const data = await req.file();
      if (!data) {
        throw new BadRequestException('No document file was uploaded');
      }

      const rawType = (data.fields as any)?.documentType;
      const documentType =
        (req.query as any)?.documentType ||
        (typeof rawType === 'object' ? rawType?.value : rawType);

      if (!documentType) {
        throw new BadRequestException(
          'documentType field is required (PROFILE_PHOTO, AADHAAR_FRONT, or DRIVING_LICENSE).',
        );
      }

      const buffer = await data.toBuffer();
      return await this.d2cOnboardingService.uploadDocument(
        userId,
        documentType,
        {
          buffer,
          filename: data.filename,
          mimetype: data.mimetype,
        },
      );
    } catch (err: any) {
      if (err instanceof HttpException) throw err;
      throw new BadRequestException(
        `Document upload failed: ${err?.message || 'Unknown error'}`,
      );
    }
  }

  @Post('submit')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Submit complete onboarding application for Operations review',
  })
  @ApiResponse({ status: 200, description: 'Application submitted for review' })
  async submitApplication(@CurrentUser() user: any) {
    const userId = getUserId(user);
    return this.d2cOnboardingService.submitApplication(userId);
  }

  @Patch('duty-status')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Update Online / Offline technician duty status' })
  @ApiResponse({ status: 200, description: 'Duty status updated successfully' })
  async updateDutyStatus(
    @CurrentUser() user: any,
    @Body() body: { isOnline: boolean },
  ) {
    const userId = getUserId(user);
    return this.d2cOnboardingService.updateDutyStatus(userId, body.isOnline);
  }

  @Patch('location')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Update technician GPS coordinates on app entry / completion' })
  @ApiResponse({ status: 200, description: 'Location updated successfully' })
  async updateLocation(
    @CurrentUser() user: any,
    @Body() body: { latitude: number; longitude: number },
  ) {
    const userId = getUserId(user);
    return this.d2cOnboardingService.updateLocation(userId, body.latitude, body.longitude);
  }
}
