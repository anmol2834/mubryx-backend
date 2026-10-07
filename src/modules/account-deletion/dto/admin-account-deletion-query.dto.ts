import { IsOptional, IsEnum, IsString, IsInt, Min, Max } from 'class-validator';
import { Type } from 'class-transformer';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { AccountDeletionType, DeletionRequestStatus } from '../../../generated/prisma/client';

export enum DeletionSortOrder {
  NEWEST = 'newest',
  OLDEST = 'oldest',
}

export class AdminAccountDeletionQueryDto {
  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @ApiPropertyOptional({ default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;

  @ApiPropertyOptional({ enum: DeletionRequestStatus })
  @IsOptional()
  @IsEnum(DeletionRequestStatus)
  status?: DeletionRequestStatus;

  @ApiPropertyOptional({ enum: AccountDeletionType })
  @IsOptional()
  @IsEnum(AccountDeletionType)
  accountType?: AccountDeletionType;

  @ApiPropertyOptional({ description: 'Search by phone number, request ID, or user name' })
  @IsOptional()
  @IsString()
  search?: string;

  @ApiPropertyOptional({ enum: DeletionSortOrder, default: DeletionSortOrder.NEWEST })
  @IsOptional()
  @IsEnum(DeletionSortOrder)
  sort?: DeletionSortOrder = DeletionSortOrder.NEWEST;
}
