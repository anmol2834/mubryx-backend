import {
  IsEnum,
  IsString,
  IsOptional,
  IsNumber,
  IsBoolean,
  IsArray,
  ValidateNested,
  Min,
  Max,
} from 'class-validator';
import { Type } from 'class-transformer';
import {
  ApplianceCategory,
  AgeSource,
  EvidenceType,
  DiagnosisCertainty,
  FaultSeverity,
  RootCauseCategory,
  ResolutionType,
} from '../../../generated/prisma/client';

export class DiagnosticSymptomDto {
  @IsString()
  symptomCode!: string;

  @IsOptional()
  @IsBoolean()
  isPrimary?: boolean;
}

export class DiagnosticFindingDto {
  @IsString()
  findingCode!: string;

  @IsOptional()
  @IsString()
  observation?: string;

  @IsOptional()
  @IsBoolean()
  isAbnormal?: boolean;
}

export class DiagnosticEvidenceDto {
  @IsEnum(EvidenceType)
  evidenceType!: EvidenceType;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsNumber()
  measurementValue?: number;

  @IsOptional()
  @IsString()
  measurementUnit?: string;

  @IsOptional()
  @IsNumber()
  referenceMin?: number;

  @IsOptional()
  @IsNumber()
  referenceMax?: number;

  @IsOptional()
  @IsBoolean()
  isAbnormal?: boolean;
}

export class DiagnosticFaultDto {
  @IsString()
  faultedComponent!: string;

  @IsEnum(RootCauseCategory)
  rootCauseCategory!: RootCauseCategory;

  @IsOptional()
  @IsEnum(FaultSeverity)
  severity?: FaultSeverity;

  @IsOptional()
  @IsBoolean()
  isPrimary?: boolean;
}

export class DiagnosticResolutionDto {
  @IsEnum(ResolutionType)
  resolutionType!: ResolutionType;

  @IsOptional()
  @IsBoolean()
  isPrimary?: boolean;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  sparePartId?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  cost?: number;
}

export enum DiagnosticSubmissionMode {
  DRAFT = 'DRAFT',
  CONFIRM = 'CONFIRM',
}

export class CreateOrUpdateDiagnosticDto {
  @IsOptional()
  @IsEnum(DiagnosticSubmissionMode)
  mode?: DiagnosticSubmissionMode;

  @IsOptional()
  @IsString()
  clientInstanceId?: string;

  @IsOptional()
  @IsString()
  clientSubmissionId?: string;

  @IsOptional()
  @IsNumber()
  clientSequence?: number;

  @IsOptional()
  @IsNumber()
  baseRevision?: number; // Base server revision the client read before editing; prevents stale writes across devices/reinstalls

  @IsOptional()
  @IsString()
  bookingItemId?: string;

  @IsEnum(ApplianceCategory)
  applianceCategory!: ApplianceCategory;

  @IsOptional()
  @IsString()
  brand?: string; // Will be resolved by Brand service against canonical slugs & aliases (defaults to 'Other' if omitted)

  @IsOptional()
  @IsString()
  modelNumber?: string;

  @IsOptional()
  @IsNumber()
  @Min(1990)
  @Max(2035)
  manufactureYear?: number;

  @IsOptional()
  @IsString()
  purchaseDate?: string;

  @IsOptional()
  @IsEnum(AgeSource)
  ageSource?: AgeSource;

  @IsOptional()
  @IsEnum(DiagnosisCertainty)
  certainty?: DiagnosisCertainty;

  @IsOptional()
  @IsNumber()
  @Min(0)
  diagnosticFee?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  laborCost?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  partsCost?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  totalCustomerCharge?: number;

  @IsOptional()
  @IsString()
  technicianNotes?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(5000)
  waterTdsPpm?: number;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => DiagnosticSymptomDto)
  symptoms?: DiagnosticSymptomDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => DiagnosticFindingDto)
  findings?: DiagnosticFindingDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => DiagnosticEvidenceDto)
  evidences?: DiagnosticEvidenceDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => DiagnosticFaultDto)
  faults?: DiagnosticFaultDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => DiagnosticResolutionDto)
  resolutions?: DiagnosticResolutionDto[];

  @IsOptional()
  @IsString()
  changeReason?: string; // Required when updating an existing diagnostic to explain revision
}
