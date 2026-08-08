import { Controller, Get, Post, Patch, Put, Body, HttpCode, HttpStatus, UseGuards, Req, Param, UseInterceptors, UploadedFile, ParseFilePipeBuilder, MaxFileSizeValidator, FileTypeValidator } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiTags, ApiOperation, ApiResponse, ApiBearerAuth } from '@nestjs/swagger';
import { TechniciansService } from './technicians.service';
import { TechnicianRequestOtpDto, TechnicianVerifyOtpDto } from './dto/auth.dto';
import { Public } from '@modules/auth/decorators/public.decorator';
import { Role, DocumentType } from '@prisma/client';
import { TechnicianGuard } from './guards/technician.guard';
import {
  UpdateBasicInfoDto,
  UploadDocumentUrlDto,
  CompleteDocumentUploadDto,
  CompleteProfilePhotoDto,
  UpdateSkillsDto,
  UpdateExperienceDto
} from './dto/onboarding.dto';

@ApiTags('Technicians')
@Controller('technicians')
export class TechniciansController {
  constructor(private readonly techniciansService: TechniciansService) {}

  @Public()
  @Post('auth/request-otp')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Request OTP for Technician Login/Signup' })
  @ApiResponse({ status: 200, description: 'OTP sent successfully' })
  async requestOtp(@Body() dto: TechnicianRequestOtpDto) {
    return this.techniciansService.requestOtp(dto.phone);
  }

  @Public()
  @Post('auth/verify-otp')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify OTP and get Technician token' })
  @ApiResponse({ status: 200, description: 'OTP verified successfully' })
  async verifyOtp(@Body() dto: TechnicianVerifyOtpDto) {
    return this.techniciansService.verifyOtp({
      ...dto,
      role: Role.TECHNICIAN,
    });
  }

  @ApiBearerAuth()
  @UseGuards(TechnicianGuard)
  @Get('onboarding/profile')
  @ApiOperation({ summary: 'Get current technician profile and status' })
  async getProfile(@Req() req: any) {
    return this.techniciansService.getProfile(req.user.id);
  }

  @ApiBearerAuth()
  @UseGuards(TechnicianGuard)
  @Patch('onboarding/basic-info')
  @ApiOperation({ summary: 'Update basic information' })
  async updateBasicInfo(@Req() req: any, @Body() dto: UpdateBasicInfoDto) {
    return this.techniciansService.updateBasicInfo(req.user.id, dto);
  }

  @ApiBearerAuth()
  @UseGuards(TechnicianGuard)
  @Post('onboarding/documents')
  @UseInterceptors(FileInterceptor('file'))
  @ApiOperation({ summary: 'Upload a technician verification document directly' })
  async uploadDocument(
    @Req() req: any,
    @Body('documentType') documentType: DocumentType,
    @UploadedFile(
      new ParseFilePipeBuilder()
        .addFileTypeValidator({
          fileType: /(jpg|jpeg|png|webp|pdf)$/,
        })
        .addMaxSizeValidator({
          maxSize: 10 * 1024 * 1024 // 10MB
        })
        .build({
          errorHttpStatusCode: HttpStatus.UNPROCESSABLE_ENTITY
        }),
    ) file: Express.Multer.File,
  ) {
    return this.techniciansService.uploadDocument(req.user.id, documentType, file);
  }

  @ApiBearerAuth()
  @UseGuards(TechnicianGuard)
  @Post('onboarding/profile-photo')
  @UseInterceptors(FileInterceptor('file'))
  @ApiOperation({ summary: 'Upload a technician profile photo directly' })
  async uploadProfilePhoto(
    @Req() req: any,
    @UploadedFile(
      new ParseFilePipeBuilder()
        .addFileTypeValidator({
          fileType: /(jpg|jpeg|png|webp)$/,
        })
        .addMaxSizeValidator({
          maxSize: 5 * 1024 * 1024 // 5MB
        })
        .build({
          errorHttpStatusCode: HttpStatus.UNPROCESSABLE_ENTITY
        }),
    ) file: Express.Multer.File,
  ) {
    return this.techniciansService.uploadProfilePhoto(req.user.id, file);
  }

  @ApiBearerAuth()
  @UseGuards(TechnicianGuard)
  @Put('onboarding/skills')
  @ApiOperation({ summary: 'Update selected skills (services)' })
  async updateSkills(@Req() req: any, @Body() dto: UpdateSkillsDto) {
    return this.techniciansService.updateSkills(req.user.id, dto);
  }

  @ApiBearerAuth()
  @UseGuards(TechnicianGuard)
  @Put('onboarding/experience')
  @ApiOperation({ summary: 'Update work experience history' })
  async updateExperience(@Req() req: any, @Body() dto: UpdateExperienceDto) {
    return this.techniciansService.updateExperience(req.user.id, dto);
  }

  @ApiBearerAuth()
  @UseGuards(TechnicianGuard)
  @Post('onboarding/submit')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Submit application for review' })
  async submitApplication(@Req() req: any) {
    return this.techniciansService.submitApplication(req.user.id);
  }
}
