import {
  IsNotEmpty,
  IsString,
  IsOptional,
  IsNumber,
  IsBoolean,
  IsArray,
  IsEnum,
  Min,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { CategoryPlacement } from '../../../generated/prisma/client';

export class CreateCategoryDto {
  @ApiProperty({ example: 'AC Repair' })
  @IsNotEmpty()
  @IsString()
  name!: string;

  @ApiProperty({ example: 'ac-repair' })
  @IsNotEmpty()
  @IsString()
  slug!: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  description?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  icon?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  image?: string;

  @ApiProperty({ required: false, enum: CategoryPlacement })
  @IsOptional()
  @IsEnum(CategoryPlacement)
  placement?: CategoryPlacement;

  @ApiProperty({ required: false, default: 0 })
  @IsOptional()
  @IsNumber()
  displayOrder?: number;
}

export class UpdateCategoryDto {
  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  name?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  description?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  icon?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  image?: string;

  @ApiProperty({ required: false, enum: CategoryPlacement })
  @IsOptional()
  @IsEnum(CategoryPlacement)
  placement?: CategoryPlacement;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsNumber()
  displayOrder?: number;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class CreateSubCategoryDto {
  @ApiProperty({ example: 'cat_123' })
  @IsNotEmpty()
  @IsString()
  categoryId!: string;

  @ApiProperty({ example: 'VRV / VRF Systems' })
  @IsNotEmpty()
  @IsString()
  name!: string;

  @ApiProperty({ example: 'vrv-ac' })
  @IsNotEmpty()
  @IsString()
  slug!: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  description?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  image?: string;

  @ApiProperty({ required: false, default: true })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiProperty({ required: false, default: 0 })
  @IsOptional()
  @IsNumber()
  displayOrder?: number;
}

export class UpdateSubCategoryDto {
  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  name?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  description?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsNumber()
  displayOrder?: number;
}

export class CreateServiceDto {
  @ApiProperty({ example: 'cat_123' })
  @IsNotEmpty()
  @IsString()
  categoryId!: string;

  @ApiProperty({ required: false, example: 'subcat_123' })
  @IsOptional()
  @IsString()
  subCategoryId?: string;

  @ApiProperty({ example: 'AC Deep Cleaning' })
  @IsNotEmpty()
  @IsString()
  title!: string;

  @ApiProperty({ example: 'Complete foam cleaning of indoor & outdoor units' })
  @IsNotEmpty()
  @IsString()
  description!: string;

  @ApiProperty({ example: 499 })
  @IsNotEmpty()
  @IsNumber()
  @Min(0)
  price!: number;

  @ApiProperty({ required: false, example: 399 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  discountPrice?: number;

  @ApiProperty({ required: false, example: '45 mins' })
  @IsOptional()
  @IsString()
  duration?: string;

  @ApiProperty({ required: false, type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  features?: string[];

  @ApiProperty({ required: false, default: true })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiProperty({ required: false, default: false })
  @IsOptional()
  @IsBoolean()
  isPopular?: boolean;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  image?: string;
}

export class UpdateServiceDto {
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
  title?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  description?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsNumber()
  @Min(0)
  price?: number;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsNumber()
  @Min(0)
  discountPrice?: number;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  duration?: string;

  @ApiProperty({ required: false, type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  features?: string[];

  @ApiProperty({ required: false })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsBoolean()
  isPopular?: boolean;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  image?: string;
}
