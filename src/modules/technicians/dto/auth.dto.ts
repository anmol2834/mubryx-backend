import { IsNotEmpty, IsString, Matches, Length, IsOptional, IsEnum } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Role } from '@prisma/client';

export class TechnicianRequestOtpDto {
  @ApiProperty({ example: '9876543210', description: '10-digit mobile number' })
  @IsString()
  @IsNotEmpty()
  @Matches(/^[6-9]\d{9}$/, { message: 'Enter a valid 10-digit mobile number' })
  phone!: string;
}

export class TechnicianVerifyOtpDto {
  @ApiProperty({ example: '9876543210', description: '10-digit mobile number' })
  @IsString()
  @IsNotEmpty()
  @Matches(/^[6-9]\d{9}$/, { message: 'Enter a valid 10-digit mobile number' })
  phone!: string;

  @ApiProperty({ example: '0000', description: 'OTP code' })
  @IsString()
  @IsNotEmpty()
  @Length(4, 6, { message: 'OTP must be between 4 and 6 digits' })
  code!: string;

  @ApiPropertyOptional({ example: 'John Doe', description: 'Full name of user (for new registrations)' })
  @IsOptional()
  @IsString()
  fullName?: string;
}
