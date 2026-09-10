import { IsNotEmpty, IsEnum, IsOptional, IsString } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { BookingStatus } from '../../../generated/prisma/client';

export class AdminUpdateBookingStatusDto {
  @ApiProperty({ enum: BookingStatus, description: 'Target booking status' })
  @IsNotEmpty()
  @IsEnum(BookingStatus)
  status!: BookingStatus;

  @ApiProperty({ required: false, description: 'Reason or context for status change' })
  @IsOptional()
  @IsString()
  reason?: string;
}
