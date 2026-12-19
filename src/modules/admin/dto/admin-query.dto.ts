import { IsOptional, IsString, IsInt, Min, Max } from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty } from '@nestjs/swagger';

export class AdminPaginationQueryDto {
  @ApiProperty({ required: false, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page: number = 1;

  @ApiProperty({ required: false, default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 20;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  search?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  refresh?: string;
}

export class AdminBookingsQueryDto extends AdminPaginationQueryDto {
  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  status?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  tab?: 'all' | 'active' | 'completed' | 'cancelled';
}

export class AdminTechniciansQueryDto extends AdminPaginationQueryDto {
  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  status?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  city?: string;
}

export class AdminServicesQueryDto extends AdminPaginationQueryDto {
  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  categoryId?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  subCategoryId?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  parentId?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  isActive?: string;

  @ApiProperty({ required: false, enum: ['all', 'live', 'paused', 'blocked'] })
  @IsOptional()
  @IsString()
  availability?: 'all' | 'live' | 'paused' | 'blocked';

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  isPopular?: string;

  @ApiProperty({ required: false, enum: ['updatedAt', 'price', 'title', 'createdAt'] })
  @IsOptional()
  @IsString()
  sortBy?: 'updatedAt' | 'price' | 'title' | 'createdAt';

  @ApiProperty({ required: false, enum: ['asc', 'desc'] })
  @IsOptional()
  @IsString()
  sortOrder?: 'asc' | 'desc';
}

export class AdminDocumentsQueryDto extends AdminPaginationQueryDto {
  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  type?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  status?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  technicianId?: string;
}
