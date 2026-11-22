import {
  IsEnum,
  IsString,
  IsOptional,
  IsNumber,
  IsBoolean,
  IsArray,
  ValidateNested,
  Min,
  IsIn,
} from 'class-validator';
import { Type } from 'class-transformer';
import {
  DiagnosticIssueType,
  EstimatePayer,
} from '../../../generated/prisma/client';

export class CreateExtraChargeDto {
  @IsOptional()
  @IsString()
  bookingItemId?: string;

  @IsOptional()
  @IsString()
  diagnosticId?: string;

  @IsEnum(DiagnosticIssueType)
  issueType!: DiagnosticIssueType;

  @IsString()
  title!: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  evidenceNotes?: string;

  @IsOptional()
  @IsString()
  requiredSkill?: string;

  @IsNumber()
  @Min(0)
  rate!: number;

  @IsOptional()
  @IsNumber()
  @Min(1)
  quantity?: number = 1;

  @IsOptional()
  @IsNumber()
  @Min(0)
  laborCost?: number = 0;

  @IsOptional()
  @IsNumber()
  @Min(0)
  partsCost?: number = 0;

  @IsOptional()
  @IsNumber()
  @Min(0)
  discount?: number = 0;

  @IsOptional()
  @IsBoolean()
  rateAdjusted?: boolean = false;

  @IsOptional()
  @IsString()
  rateAdjustmentReason?: string;

  @IsOptional()
  @IsEnum(EstimatePayer)
  payer?: EstimatePayer = EstimatePayer.CUSTOMER;
}

export class CreateEstimateRevisionDto {
  @IsOptional()
  @IsString()
  changeReason?: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateExtraChargeDto)
  charges!: CreateExtraChargeDto[];
}

export class EstimateDecisionDto {
  @IsIn(['APPROVED', 'REJECTED'])
  decision!: 'APPROVED' | 'REJECTED';

  @IsOptional()
  @IsString()
  reason?: string;
}
