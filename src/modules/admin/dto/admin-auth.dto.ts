import { IsNotEmpty, IsString, Matches, Length, IsOptional } from 'class-validator';
import { Transform } from 'class-transformer';
import { ApiProperty } from '@nestjs/swagger';

export class AdminRequestOtpDto {
  @ApiProperty({ example: '8080827726', description: 'Admin 10-digit Indian phone number' })
  @IsNotEmpty()
  @IsString()
  @Transform(({ value }) => {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    if (!/^(\+?91[\-\s]?)?[6-9]\d{9}$/.test(trimmed)) {
      return trimmed;
    }
    const digits = trimmed.replace(/\D/g, '');
    return digits.length > 10 ? digits.slice(-10) : digits;
  })
  @Matches(/^[6-9]\d{9}$/, {
    message: 'Phone number must be a valid 10-digit Indian mobile number starting with 6-9',
  })
  phone!: string;
}

export class AdminVerifyOtpDto {
  @ApiProperty({ example: '8080827726', description: 'Admin 10-digit Indian phone number' })
  @IsNotEmpty()
  @IsString()
  @Transform(({ value }) => {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    if (!/^(\+?91[\-\s]?)?[6-9]\d{9}$/.test(trimmed)) {
      return trimmed;
    }
    const digits = trimmed.replace(/\D/g, '');
    return digits.length > 10 ? digits.slice(-10) : digits;
  })
  @Matches(/^[6-9]\d{9}$/, {
    message: 'Phone number must be a valid 10-digit Indian mobile number starting with 6-9',
  })
  phone!: string;

  @ApiProperty({ example: '123456', description: 'OTP code sent to admin phone' })
  @IsNotEmpty()
  @IsString()
  @Transform(({ value }) => (typeof value === 'string' ? value.replace(/\D/g, '').trim() : value))
  @Length(4, 6, { message: 'OTP must be 4 to 6 digits' })
  code!: string;

  @ApiProperty({ required: false, description: 'Optional admin secret key / PIN for secondary verification' })
  @IsOptional()
  @IsString()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  adminPin?: string;
}

