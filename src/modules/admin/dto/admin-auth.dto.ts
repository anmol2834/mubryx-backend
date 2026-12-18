import { IsNotEmpty, IsOptional, IsString, Matches } from 'class-validator';
import { Transform } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

function transformIndianPhone(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!/^(\+?91[\-\s]?)?[6-9]\d{9}$/.test(trimmed)) {
    return trimmed;
  }
  const digits = trimmed.replace(/\D/g, '');
  return digits.length > 10 ? digits.slice(-10) : digits;
}

export class AdminRequestOtpDto {
  @ApiProperty({ example: '8080827726', description: 'Admin 10-digit Indian phone number' })
  @IsNotEmpty()
  @IsString()
  @Transform(({ value }) => transformIndianPhone(value))
  @Matches(/^[6-9]\d{9}$/, {
    message: 'Phone number must be a valid 10-digit Indian mobile number starting with 6-9',
  })
  phone!: string;
}

export class AdminVerifyOtpDto {
  @ApiProperty({ example: '8080827726', description: 'Admin 10-digit Indian phone number' })
  @IsNotEmpty()
  @IsString()
  @Transform(({ value }) => transformIndianPhone(value))
  @Matches(/^[6-9]\d{9}$/, {
    message: 'Phone number must be a valid 10-digit Indian mobile number starting with 6-9',
  })
  phone!: string;

  @ApiProperty({ example: '123456', description: '6-digit OTP code sent via SMS & Email' })
  @IsNotEmpty()
  @IsString()
  @Transform(({ value }) =>
    typeof value === 'string' ? value.replace(/\D/g, '').trim() : value,
  )
  @Matches(/^\d{6}$/, { message: 'Enter the 6-digit verification code' })
  code!: string;

  @ApiPropertyOptional({
    description: 'Cryptographic stage challenge token returned by request-otp',
  })
  @IsOptional()
  @IsString()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  challengeToken?: string;

  @ApiPropertyOptional({ description: 'Deprecated legacy secondary key (unused)' })
  @IsOptional()
  @IsString()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  adminPin?: string;
}
