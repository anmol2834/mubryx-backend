import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotEmpty, IsOptional, IsString } from 'class-validator';

export class D2cRequestOtpDto {
  @ApiProperty({
    example: '+919876543210',
    description: '10-digit Indian mobile number with or without +91',
  })
  @IsNotEmpty({ message: 'Phone number is required' })
  @IsString()
  phone!: string;
}

export class D2cVerifyOtpDto {
  @ApiProperty({
    example: '+919876543210',
    description: '10-digit Indian mobile number',
  })
  @IsNotEmpty({ message: 'Phone number is required' })
  @IsString()
  phone!: string;

  @ApiPropertyOptional({
    example: '123456',
    description: '6-digit OTP code',
  })
  @IsOptional()
  @IsString()
  code?: string;

  @ApiPropertyOptional({
    example: '123456',
    description: 'Alias for code',
  })
  @IsOptional()
  @IsString()
  otp?: string;

  @ApiPropertyOptional({
    example: 'Ramesh Patel',
    description: 'Technician full name',
  })
  @IsOptional()
  @IsString()
  fullName?: string;
}

export class D2cRefreshTokenDto {
  @ApiPropertyOptional({ description: 'Refresh token string in body' })
  @IsOptional()
  @IsString()
  token?: string;

  @ApiPropertyOptional({ description: 'Alias for token' })
  @IsOptional()
  @IsString()
  refreshToken?: string;
}
