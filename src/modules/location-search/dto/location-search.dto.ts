import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsNumber,
  Min,
  Max,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class LocationSearchDto {
  @ApiProperty({
    description: 'Search query string (e.g. "the joy living 2" or "the joy living 2 chennai")',
    example: 'the joy living 2',
  })
  @IsString()
  @IsNotEmpty()
  q!: string;

  @ApiPropertyOptional({
    description: 'User GPS latitude for proximity ranking',
    example: 23.0225,
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  lat?: number;

  @ApiPropertyOptional({
    description: 'User GPS longitude for proximity ranking',
    example: 72.5714,
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  lng?: number;

  @ApiPropertyOptional({
    description: 'Search radius bias in kilometers',
    example: 50,
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  @Max(500)
  radiusKm?: number;

  @ApiPropertyOptional({
    description: 'Maximum number of top results to return (5 - 20)',
    example: 10,
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  @Max(20)
  limit?: number;

  @ApiPropertyOptional({
    description: 'Optional session token for external provider session bundling',
  })
  @IsOptional()
  @IsString()
  sessionToken?: string;
}

export class PlaceDetailsQueryDto {
  @ApiProperty({
    description: 'Unique Place ID to retrieve detailed address components and coordinates',
    example: 'place_joy_living_2_ahmedabad',
  })
  @IsString()
  @IsNotEmpty()
  placeId!: string;

  @ApiPropertyOptional({
    description: 'Optional session token',
  })
  @IsOptional()
  @IsString()
  sessionToken?: string;
}
