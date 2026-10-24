import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsDateString,
  IsEnum,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import { D2cEvidenceType, D2cJobStatus } from '../../../../generated/prisma/client';

export class D2cRescheduleJobDto {
  @ApiProperty({
    example: '2026-10-18T14:00:00.000Z',
    description: 'Proposed new appointment date',
  })
  @IsNotEmpty({ message: 'New date is required' })
  @IsDateString()
  newDate!: string;

  @ApiProperty({ example: '02:00 PM - 05:00 PM' })
  @IsNotEmpty({ message: 'New time slot is required' })
  @IsString()
  newTimeSlot!: string;

  @ApiProperty({ example: 'Customer not at home' })
  @IsNotEmpty({ message: 'Reason for reschedule is required' })
  @IsString()
  reason!: string;

  @ApiPropertyOptional({ example: 'Customer requested reschedule to Sunday afternoon' })
  @IsOptional()
  @IsString()
  remarks?: string;

  @ApiPropertyOptional({ example: 'https://storage.mubryx.com/proof.jpg' })
  @IsOptional()
  @IsString()
  proofUrl?: string;

  @ApiPropertyOptional()
  @IsOptional()
  attachments?: any;
}

export class D2cCompleteJobDto {
  @ApiPropertyOptional({
    example: 'Repaired & Verified',
    description: 'Outcome status (Repaired & Verified, Part Requisitioned, etc.)',
  })
  @IsOptional()
  @IsString()
  outcome?: string;

  @ApiPropertyOptional({
    example: 'Compressor relay replaced and system cooling verified.',
  })
  @IsOptional()
  @IsString()
  completionRemark?: string;

  @ApiPropertyOptional({ example: 'MS-Q18ENZA' })
  @IsOptional()
  @IsString()
  verifiedModel?: string;

  @ApiPropertyOptional({ example: 'SN789123456' })
  @IsOptional()
  @IsString()
  verifiedSerial?: string;

  @ApiPropertyOptional({ example: 5, description: 'Customer feedback rating 1-5' })
  @IsOptional()
  @IsNumber()
  customerFeedbackScore?: number;
}

export class D2cUpdateModelNumberDto {
  @ApiProperty({ example: 'MS-Q18ENZA' })
  @IsNotEmpty({ message: 'Model number is required' })
  @IsString()
  modelNumber!: string;
}

export class D2cJobsQueryDto {
  @ApiPropertyOptional({
    example: 'active',
    description: 'Filter by job tab: active, pending, completed',
  })
  @IsOptional()
  @IsString()
  tab?: 'active' | 'pending' | 'completed' | string;

  @ApiPropertyOptional({ enum: D2cJobStatus })
  @IsOptional()
  @IsEnum(D2cJobStatus)
  status?: D2cJobStatus;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  page?: number = 1;

  @ApiPropertyOptional({ default: 30 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  limit?: number = 30;

  @ApiPropertyOptional({
    description: 'Search by customer name, ticket number, phone or address',
  })
  @IsOptional()
  @IsString()
  search?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  statusFilter?: string;
}

export class D2cSubmitRequestDto {
  @ApiProperty({
    enum: ['NEXT_DAY_APPOINTMENT', 'CANCELLATION_REQUEST', 'REASSIGN_REQUEST', 'OTHER'],
    example: 'NEXT_DAY_APPOINTMENT',
    description: 'Type of operational request',
  })
  @IsNotEmpty({ message: 'Request type is required' })
  @IsString()
  requestType!: 'NEXT_DAY_APPOINTMENT' | 'CANCELLATION_REQUEST' | 'REASSIGN_REQUEST' | 'OTHER';

  @ApiProperty({ example: 'Customer requested service appointment tomorrow morning' })
  @IsNotEmpty({ message: 'Technician remark is required' })
  @IsString()
  technicianRemark!: string;

  @ApiPropertyOptional({ example: 'Customer unavailable today due to emergency' })
  @IsOptional()
  @IsString()
  reason?: string;

  @ApiPropertyOptional({ example: '2026-10-14T10:00:00.000Z' })
  @IsOptional()
  @IsDateString()
  proposedDate?: string;

  @ApiPropertyOptional({ example: '10:00 AM - 01:00 PM' })
  @IsOptional()
  @IsString()
  proposedTimeSlot?: string;

  @ApiPropertyOptional()
  @IsOptional()
  attachments?: any;
}

