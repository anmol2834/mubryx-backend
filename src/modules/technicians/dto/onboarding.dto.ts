import { Gender } from '../../../generated/prisma/client';
import { Transform, Type } from 'class-transformer';
import {
  IsArray,
  IsEmail,
  IsEnum,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

export class UpdateBasicInfoDto {
  @IsOptional()
  @IsString()
  fullName?: string;

  @IsOptional()
  @IsString()
  contact?: string;

  @IsOptional()
  @IsString()
  dateOfBirth?: string;

  @IsOptional()
  @IsEnum(Gender)
  gender?: Gender;

  @IsOptional()
  @IsString()
  currentCity?: string;

  @IsOptional()
  @IsString()
  pinCode?: string;

  @IsOptional()
  @IsString()
  bio?: string;

  @IsOptional()
  @IsString()
  currentState?: string;

  @IsOptional()
  @IsNumber()
  latitude?: number;

  @IsOptional()
  @IsNumber()
  longitude?: number;
}

export class UpdateProfileDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  fullName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  currentCity?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  currentState?: string;

  @IsOptional()
  @IsNumber()
  latitude?: number;

  @IsOptional()
  @IsNumber()
  longitude?: number;
}

export class RequestEmailChangeOtpDto {
  @IsEmail()
  @IsNotEmpty()
  @MaxLength(160)
  newEmail!: string;
}

export class VerifyEmailChangeOtpDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(10)
  code!: string;
}

export class UpdateSkillsDto {
  @IsArray()
  @IsString({ each: true })
  categoryIds!: string[];
}

export class ExperienceItemDto {
  @IsString()
  companyName!: string;

  @IsString()
  role!: string;

  @IsString()
  startDate!: string;

  @IsString()
  endDate!: string;

  @IsOptional()
  @IsString()
  city?: string;

  @IsOptional()
  @IsString()
  responsibilities?: string;
}

export class UpdateExperienceDto {
  @IsOptional()
  @IsString()
  totalExperience?: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ExperienceItemDto)
  history?: ExperienceItemDto[];
}

export class UpdateStatusDto {
  @IsString()
  @IsIn(['online', 'offline'])
  status!: 'online' | 'offline';
}

export class UpdateLocationDto {
  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(-90)
  @Max(90)
  latitude?: number;

  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(-180)
  @Max(180)
  longitude?: number;

  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  accuracy?: number;

  @IsOptional()
  @IsNumber()
  heading?: number;

  @IsOptional()
  @IsNumber()
  speed?: number;

  @IsOptional()
  @IsString()
  city?: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  state?: string;

  @IsOptional()
  timestamp?: number | string;
}

const stripSpaces = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.replace(/\s+/g, '') : value;

const trimStr = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class UpsertBankDetailsDto {
  @Transform(trimStr)
  @IsString()
  @IsNotEmpty({ message: 'Account holder name is required' })
  @MinLength(2, { message: 'Account holder name must be at least 2 characters' })
  @MaxLength(120, { message: 'Account holder name is too long' })
  accountHolder!: string;

  @Transform(trimStr)
  @IsString()
  @IsNotEmpty({ message: 'Bank name is required' })
  @MinLength(2, { message: 'Bank name must be at least 2 characters' })
  @MaxLength(120, { message: 'Bank name is too long' })
  bankName!: string;

  @Transform(trimStr)
  @IsString()
  @IsNotEmpty({ message: 'Branch name is required' })
  @MinLength(2, { message: 'Branch name must be at least 2 characters' })
  @MaxLength(120, { message: 'Branch name is too long' })
  branchName!: string;

  @Transform(stripSpaces)
  @IsString()
  @IsNotEmpty({ message: 'Account number is required' })
  @Matches(/^\d{9,18}$/, {
    message: 'Account number must be between 9 and 18 digits',
  })
  accountNumber!: string;

  @IsOptional()
  @Transform(stripSpaces)
  @IsString()
  @Matches(/^\d{9,18}$/, {
    message: 'Confirm account number must be between 9 and 18 digits',
  })
  confirmAccountNumber?: string;

  @Transform(({ value }) =>
    typeof value === 'string' ? value.replace(/\s+/g, '').toUpperCase() : value,
  )
  @IsString()
  @IsNotEmpty({ message: 'IFSC code is required' })
  @Matches(/^[A-Z]{4}0[A-Z0-9]{6}$/, {
    message: 'Enter a valid 11-character IFSC code (e.g. HDFC0001234)',
  })
  ifsc!: string;

  @IsOptional()
  @Transform(({ value }) => {
    if (value === null || value === undefined) return undefined;
    const cleaned = String(value).trim().toLowerCase();
    return cleaned.length > 0 ? cleaned : null;
  })
  @IsString()
  @Matches(/^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z]{2,64}$/, {
    message: 'Enter a valid UPI ID (e.g. name@upi)',
  })
  upiId?: string | null;
}

