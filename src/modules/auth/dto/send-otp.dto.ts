import { IsNotEmpty, IsString, Matches } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';

export class SendOtpDto {
  @ApiProperty({ example: '9876543210', description: '10-digit mobile number' })
  @Transform(({ value }) => (typeof value === 'string' ? value.replace(/\D/g, '').slice(-10) : value))
  @IsString()
  @IsNotEmpty()
  @Matches(/^[6-9]\d{9}$/, { message: 'Enter a valid 10-digit mobile number' })
  phone!: string;
}

