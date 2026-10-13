import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsEnum,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import { D2cCrmSyncStatus } from '../../../../generated/prisma/client';

export class D2cCrmSyncQueueQueryDto {
  @ApiPropertyOptional({ example: 'LG' })
  @IsOptional()
  @IsString()
  brand?: string;

  @ApiPropertyOptional({ example: 'Ahmedabad' })
  @IsOptional()
  @IsString()
  city?: string;

  @ApiPropertyOptional({
    enum: D2cCrmSyncStatus,
    default: D2cCrmSyncStatus.PENDING_SYNC,
    description: 'Filter by CRM sync status (PENDING_SYNC, SYNCED_TO_CRM, SYNC_REJECTED)',
  })
  @IsOptional()
  @IsEnum(D2cCrmSyncStatus)
  syncStatus?: D2cCrmSyncStatus = D2cCrmSyncStatus.PENDING_SYNC;

  @ApiPropertyOptional({
    description: 'Search customer name, phone, ticket number, or brand CRM lead ID',
  })
  @IsOptional()
  @IsString()
  search?: string;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  page?: number = 1;

  @ApiPropertyOptional({ default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  limit?: number = 20;
}

export class D2cUpdateCrmSyncStatusDto {
  @ApiProperty({
    enum: D2cCrmSyncStatus,
    example: D2cCrmSyncStatus.SYNCED_TO_CRM,
    description: 'SYNCED_TO_CRM or SYNC_REJECTED',
  })
  @IsNotEmpty({ message: 'Sync status is required' })
  @IsEnum(D2cCrmSyncStatus)
  status!: D2cCrmSyncStatus;

  @ApiPropertyOptional({
    example: 'LG-CRM-CLOSED-89211',
    description: 'External confirmation reference ID from brand CRM portal',
  })
  @IsOptional()
  @IsString()
  crmTicketCloseReference?: string;

  @ApiPropertyOptional({
    example: 'Warranty sign-off and nameplate photo uploaded to LG Service Portal. Claim approved.',
    description: 'Operator notes regarding external CRM entry',
  })
  @IsOptional()
  @IsString()
  syncNotes?: string;
}
