import {
  IsNotEmpty,
  IsString,
  IsOptional,
  IsNumber,
  IsBoolean,
  IsArray,
  IsEnum,
  IsInt,
  Min,
  MaxLength,
  ValidateIf,
  Matches,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { CategoryPlacement } from '../../../generated/prisma/client';

const SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export class CreateCategoryDto {
  @ApiProperty({ example: 'AC Repair' })
  @IsNotEmpty()
  @IsString()
  @MaxLength(120)
  name!: string;

  @ApiProperty({ example: 'ac-repair' })
  @IsNotEmpty()
  @IsString()
  @MaxLength(120)
  @Matches(SLUG_REGEX, { message: 'Slug must be lowercase letters, numbers, and hyphens only.' })
  slug!: string;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(1000)
  description?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(120)
  icon?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(1024)
  image?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(512)
  imageKey?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  parentId?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(64)
  bgColor?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(64)
  iconBg?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(64)
  iconColor?: string | null;

  @ApiProperty({ required: false, enum: CategoryPlacement })
  @IsOptional()
  @IsEnum(CategoryPlacement)
  placement?: CategoryPlacement;

  @ApiProperty({ required: false, default: 0 })
  @IsOptional()
  @IsInt()
  @Min(0)
  displayOrder?: number;

  @ApiProperty({ required: false, default: true })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class UpdateCategoryDto {
  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  @Matches(SLUG_REGEX, { message: 'Slug must be lowercase letters, numbers, and hyphens only.' })
  slug?: string;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(1000)
  description?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(120)
  icon?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(1024)
  image?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(512)
  imageKey?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  parentId?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(64)
  bgColor?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(64)
  iconBg?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(64)
  iconColor?: string | null;

  @ApiProperty({ required: false, enum: CategoryPlacement })
  @IsOptional()
  @IsEnum(CategoryPlacement)
  placement?: CategoryPlacement;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsInt()
  @Min(0)
  displayOrder?: number;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiProperty({ required: false, description: 'Optimistic concurrency version precondition' })
  @IsOptional()
  @IsInt()
  @Min(1)
  expectedVersion?: number;

  @ApiProperty({ required: false, description: 'Optimistic concurrency ISO updatedAt precondition' })
  @IsOptional()
  @IsString()
  expectedUpdatedAt?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class CreateSubCategoryDto {
  @ApiProperty({ example: 'cat_123' })
  @IsNotEmpty()
  @IsString()
  categoryId!: string;

  @ApiProperty({ example: 'VRV / VRF Systems' })
  @IsNotEmpty()
  @IsString()
  @MaxLength(120)
  name!: string;

  @ApiProperty({ example: 'vrv-ac' })
  @IsNotEmpty()
  @IsString()
  @MaxLength(120)
  @Matches(SLUG_REGEX, { message: 'Slug must be lowercase letters, numbers, and hyphens only.' })
  slug!: string;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(1000)
  description?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(1024)
  image?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(512)
  imageKey?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(120)
  icon?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(64)
  iconBg?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(64)
  iconColor?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(64)
  bgColor?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(64)
  vertical?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  parentId?: string | null;

  @ApiProperty({ required: false, default: true })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiProperty({ required: false, default: 0 })
  @IsOptional()
  @IsInt()
  @Min(0)
  displayOrder?: number;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class UpdateSubCategoryDto {
  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  categoryId?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  @Matches(SLUG_REGEX, { message: 'Slug must be lowercase letters, numbers, and hyphens only.' })
  slug?: string;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(1000)
  description?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(1024)
  image?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(512)
  imageKey?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(120)
  icon?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(64)
  iconBg?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(64)
  iconColor?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(64)
  bgColor?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(64)
  vertical?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  parentId?: string | null;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsInt()
  @Min(0)
  displayOrder?: number;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsInt()
  @Min(1)
  expectedVersion?: number;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  expectedUpdatedAt?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class CreateServiceDto {
  @ApiProperty({ example: 'cat_123' })
  @IsNotEmpty()
  @IsString()
  categoryId!: string;

  @ApiProperty({ required: false, nullable: true, example: 'subcat_123' })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  subCategoryId?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  parentId?: string | null;

  @ApiProperty({ example: 'AC Deep Cleaning' })
  @IsNotEmpty()
  @IsString()
  @MaxLength(200)
  title!: string;

  @ApiProperty({ example: 'Complete foam cleaning of indoor & outdoor units' })
  @IsNotEmpty()
  @IsString()
  @MaxLength(4000)
  description!: string;

  @ApiProperty({ example: 499 })
  @IsNotEmpty()
  @IsNumber({ allowNaN: false, allowInfinity: false, maxDecimalPlaces: 2 })
  @Min(0)
  price!: number;

  @ApiProperty({ required: false, nullable: true, example: 399 })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsNumber({ allowNaN: false, allowInfinity: false, maxDecimalPlaces: 2 })
  @Min(0)
  discountPrice?: number | null;

  @ApiProperty({ required: false, example: '45 mins' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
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

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(1024)
  image?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(512)
  imageKey?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(64)
  tag?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(64)
  tagBg?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(64)
  tagColor?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(64)
  iconBg?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(64)
  iconColor?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(64)
  svgType?: string | null;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class UpdateServiceDto {
  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  categoryId?: string;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  subCategoryId?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  parentId?: string | null;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  title?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(4000)
  description?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false, maxDecimalPlaces: 2 })
  @Min(0)
  price?: number;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsNumber({ allowNaN: false, allowInfinity: false, maxDecimalPlaces: 2 })
  @Min(0)
  discountPrice?: number | null;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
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

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(1024)
  image?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(512)
  imageKey?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(64)
  tag?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(64)
  tagBg?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(64)
  tagColor?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(64)
  iconBg?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(64)
  iconColor?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(64)
  svgType?: string | null;

  @ApiProperty({ required: false, description: 'Optimistic concurrency version precondition' })
  @IsOptional()
  @IsInt()
  @Min(1)
  expectedVersion?: number;

  @ApiProperty({ required: false, description: 'Optimistic concurrency ISO updatedAt precondition' })
  @IsOptional()
  @IsString()
  expectedUpdatedAt?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
