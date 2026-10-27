import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, Min } from 'class-validator';

export class GetNearbyLeadsQueryDto {
  @ApiPropertyOptional({ default: 5, minimum: 1, maximum: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(20)
  limit?: number = 5;

  @ApiPropertyOptional({
    description: 'Pagination cursor for subsequent page fetches',
  })
  @IsOptional()
  @IsString()
  cursor?: string;

  @ApiPropertyOptional({
    enum: ['nearest', 'highest_price'],
    default: 'nearest',
  })
  @IsOptional()
  @IsString()
  sort?: string = 'nearest';

  @ApiPropertyOptional({ description: 'Category filter (e.g. AC, Geyser)' })
  @IsOptional()
  @IsString()
  category?: string;

  @ApiPropertyOptional({ description: 'Current technician latitude' })
  @IsOptional()
  @Type(() => Number)
  latitude?: number;

  @ApiPropertyOptional({ description: 'Current technician longitude' })
  @IsOptional()
  @Type(() => Number)
  longitude?: number;
}


export class NearbyLeadItemDto {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  bookingItemId!: string;

  @ApiProperty()
  serviceName!: string;

  @ApiProperty()
  categoryName!: string;

  @ApiProperty()
  customerName!: string;

  @ApiProperty()
  customerRating!: number;

  @ApiProperty()
  distanceKm!: number;

  @ApiProperty()
  etaMinutes!: number;

  @ApiProperty()
  addressSummary!: string;

  @ApiProperty()
  serviceCharge!: number;

  @ApiProperty()
  durationMinutes!: number;

  @ApiProperty()
  bookedAt!: string;

  @ApiProperty()
  isStandard!: boolean;
}

export class PaginatedNearbyLeadsResponseDto {
  @ApiProperty({ type: [NearbyLeadItemDto] })
  data!: NearbyLeadItemDto[];

  @ApiPropertyOptional({ nullable: true })
  nextCursor!: string | null;

  @ApiProperty()
  hasMore!: boolean;
}
