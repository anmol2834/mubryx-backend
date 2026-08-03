import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsEnum,
  IsNumber,
  IsArray,
  ValidateNested,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ScheduleMode, PaymentMethod } from '@prisma/client';

export class BookingItemDto {
  @ApiPropertyOptional({ example: 'serv_001' })
  @IsString()
  @IsOptional()
  serviceId?: string;

  @ApiProperty({ example: 'Split AC Deep Foam Jet Service' })
  @IsString()
  @IsNotEmpty()
  title: string;

  @ApiProperty({ example: 499 })
  @IsNumber()
  @Min(0)
  price: number;

  @ApiPropertyOptional({ example: 1 })
  @IsNumber()
  @IsOptional()
  @Min(1)
  quantity?: number;
}

export class CreateBookingDto {
  @ApiPropertyOptional({ example: 'addr_123' })
  @IsString()
  @IsOptional()
  addressId?: string;

  @ApiPropertyOptional({ example: 'A-402 Sunshine Apartments, Sector 62, Noida' })
  @IsString()
  @IsOptional()
  addressText?: string;

  @ApiProperty({ type: [BookingItemDto] })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => BookingItemDto)
  items: BookingItemDto[];

  @ApiPropertyOptional({ enum: ScheduleMode, default: ScheduleMode.NOW })
  @IsEnum(ScheduleMode)
  @IsOptional()
  scheduleMode?: ScheduleMode;

  @ApiPropertyOptional({ example: '2026-08-05' })
  @IsString()
  @IsOptional()
  scheduledDate?: string;

  @ApiPropertyOptional({ example: '10:00 AM - 12:00 PM' })
  @IsString()
  @IsOptional()
  scheduledTime?: string;

  @ApiPropertyOptional({ enum: PaymentMethod, default: PaymentMethod.CASH })
  @IsEnum(PaymentMethod)
  @IsOptional()
  paymentMethod?: PaymentMethod;

  @ApiPropertyOptional({ example: 'MUBRYX50' })
  @IsString()
  @IsOptional()
  couponCode?: string;

  @ApiPropertyOptional({ example: 'Please bring ladder' })
  @IsString()
  @IsOptional()
  notes?: string;

  @ApiProperty({ example: 499 })
  @IsNumber()
  @Min(0)
  grandTotal: number;
}
