import { IsNotEmpty, IsOptional, IsString, Matches, Length } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';

export class VerifyOtpDto {
  @ApiProperty({ example: '9876543210', description: '10-digit mobile number' })
  @Transform(({ value }) => (typeof value === 'string' ? value.replace(/\D/g, '').slice(-10) : value))
  @IsString()
  @IsNotEmpty()
  @Matches(/^[6-9]\d{9}$/, { message: 'Enter a valid 10-digit mobile number' })
  phone!: string;

  @ApiProperty({ example: '123456', description: '6-digit OTP code' })
  @Transform(({ value }) => (value !== undefined && value !== null ? String(value).trim() : value))
  @IsString()
  @IsNotEmpty()
  @Length(6, 6, { message: 'OTP must be 6 digits' })
  code!: string;

  @ApiPropertyOptional({ example: 'John Doe', description: 'Full name of user (for new registrations)' })
  @IsOptional()
  @IsString()
  fullName?: string;
}

