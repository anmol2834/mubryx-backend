import { IsNotEmpty, IsEnum, IsOptional, IsString } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { OnboardingStatus } from '../../../generated/prisma/client';

export class AdminUpdateTechnicianStatusDto {
  @ApiProperty({ enum: OnboardingStatus, description: 'Target onboarding status' })
  @IsNotEmpty()
  @IsEnum(OnboardingStatus)
  status!: OnboardingStatus;

  @ApiProperty({ required: false, description: 'Reason for status update (approval notes or rejection reason)' })
  @IsOptional()
  @IsString()
  reason?: string;
}
