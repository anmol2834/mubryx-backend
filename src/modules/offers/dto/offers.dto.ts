import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type, Transform } from 'class-transformer';
import {
  CouponScope,
  CouponStatus,
  CouponType,
  CouponVisibility,
} from '../../../generated/prisma/client';
import { COUPON_CODE_REGEX } from '../offers.utils';

const trimUpper = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim().toUpperCase().replace(/\s+/g, '') : value;

const trimStr = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class CreateOfferDto {
  @Transform(trimUpper)
  @IsString()
  @Length(3, 32)
  @Matches(COUPON_CODE_REGEX, {
    message:
      'Coupon code must be 3–32 characters using uppercase letters, numbers, hyphens, or underscores.',
  })
  code!: string;

  @Transform(trimStr)
  @IsString()
  @Length(2, 120)
  title!: string;

  @IsOptional()
  @Transform(trimStr)
  @IsString()
  @MaxLength(500)
  description?: string;

  @IsOptional()
  @Transform(trimStr)
  @IsString()
  @MaxLength(32)
  badgeLabel?: string;

  @IsEnum(CouponType)
  type!: CouponType;

  @Type(() => Number)
  @IsNumber()
  @Min(0.01)
  @Max(100000)
  value!: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(100000)
  maxDiscountAmount?: number | null;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(500000)
  minOrderAmount?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(500000)
  maxOrderAmount?: number | null;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  perUserLimit?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10000000)
  totalUsageLimit?: number | null;

  @IsOptional()
  @IsBoolean()
  firstBookingOnly?: boolean;

  @IsOptional()
  @IsBoolean()
  restoreOnCancel?: boolean;

  @IsOptional()
  @IsBoolean()
  excludeAlreadyDiscounted?: boolean;

  @IsOptional()
  @IsEnum(CouponScope)
  scope?: CouponScope;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  applicableCategoryIds?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  applicableSubCategoryIds?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  applicableServiceIds?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  applicableCities?: string[];

  @IsOptional()
  @IsEnum(CouponVisibility)
  visibility?: CouponVisibility;

  @IsOptional()
  @IsEnum(CouponStatus)
  status?: CouponStatus;

  @IsOptional()
  @IsDateString()
  startsAt?: string;

  @IsOptional()
  @IsDateString()
  expiresAt?: string | null;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(10000)
  displayOrder?: number;
}

export class UpdateOfferDto {
  @IsOptional()
  @Transform(trimStr)
  @IsString()
  @Length(2, 120)
  title?: string;

  @IsOptional()
  @Transform(trimStr)
  @IsString()
  @MaxLength(500)
  description?: string | null;

  @IsOptional()
  @Transform(trimStr)
  @IsString()
  @MaxLength(32)
  badgeLabel?: string | null;

  @IsOptional()
  @IsEnum(CouponType)
  type?: CouponType;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0.01)
  @Max(100000)
  value?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(100000)
  maxDiscountAmount?: number | null;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(500000)
  minOrderAmount?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(500000)
  maxOrderAmount?: number | null;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  perUserLimit?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10000000)
  totalUsageLimit?: number | null;

  @IsOptional()
  @IsBoolean()
  firstBookingOnly?: boolean;

  @IsOptional()
  @IsBoolean()
  restoreOnCancel?: boolean;

  @IsOptional()
  @IsBoolean()
  excludeAlreadyDiscounted?: boolean;

  @IsOptional()
  @IsEnum(CouponScope)
  scope?: CouponScope;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  applicableCategoryIds?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  applicableSubCategoryIds?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  applicableServiceIds?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  applicableCities?: string[];

  @IsOptional()
  @IsEnum(CouponVisibility)
  visibility?: CouponVisibility;

  @IsOptional()
  @IsEnum(CouponStatus)
  status?: CouponStatus;

  @IsOptional()
  @IsDateString()
  startsAt?: string;

  @IsOptional()
  @IsDateString()
  expiresAt?: string | null;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(10000)
  displayOrder?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expectedVersion?: number;
}

export class UpdateOfferStatusDto {
  @IsEnum(CouponStatus)
  status!: CouponStatus;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expectedVersion?: number;
}

export class AdminOfferQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(80)
  search?: string;

  @IsOptional()
  @IsString()
  status?: string;

  @IsOptional()
  @IsString()
  type?: string;

  @IsOptional()
  @IsString()
  visibility?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class ValidateOfferItemDto {
  @IsString()
  @Length(1, 100)
  serviceId!: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10)
  quantity!: number;
}

export class ValidateOfferDto {
  @Transform(trimUpper)
  @IsString()
  @Length(2, 40)
  code!: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => ValidateOfferItemDto)
  items?: ValidateOfferItemDto[];

  @IsOptional()
  @IsString()
  @MaxLength(80)
  city?: string;
}

export class ApplyCartCouponDto {
  @Transform(trimUpper)
  @IsString()
  @Length(2, 40)
  code!: string;
}
