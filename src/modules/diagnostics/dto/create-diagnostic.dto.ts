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
import { Type, Transform } from 'class-transformer';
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

  @Transform(({ value }) => {
    const map: Record<string, RootCauseCategory> = {
      NORMAL_WEAR_AND_TEAR: RootCauseCategory.NORMAL_AGE_WEAR_AND_TEAR,
      INSTALLATION_WORKMANSHIP_DEFECT: RootCauseCategory.INSTALLATION_POOR_WORKMANSHIP,
      POWER_SURGE_ELECTRICAL_SPIKE: RootCauseCategory.ELECTRICAL_SURGE_POWER_SPIKE,
      ENVIRONMENTAL_CORROSION: RootCauseCategory.CHEMICAL_CORROSION_ENVIRONMENTAL,
      WATER_QUALITY_HARD_WATER_SCALE: RootCauseCategory.HARD_WATER_SCALE_CALCIFICATION,
      MANUFACTURING_MATERIAL_DEFECT: RootCauseCategory.NORMAL_AGE_WEAR_AND_TEAR,
      PEST_RODENT_DAMAGE: RootCauseCategory.RODENT_PEST_DAMAGE,
      UNKNOWN_INCONCLUSIVE: RootCauseCategory.UNKNOWN_UNRESOLVED,
    };
    return map[value] || value;
  })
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
  @Transform(({ value }) => {
    const map: Record<string, ResolutionType> = {
      PART_REPLACED: ResolutionType.PART_REPLACED_OEM,
      REFRIGERANT_LEAK_FIX_AND_CHARGED: ResolutionType.GAS_LEAK_FIXED_AND_CHARGED,
      REPAIRED_COMPONENT_ON_SITE: ResolutionType.COMPONENT_REPAIRED,
      CLEANED_AND_SERVICED: ResolutionType.SERVICED_AND_CLEANED,
      CALIBRATED_ADJUSTED: ResolutionType.ADJUSTED_AND_CALIBRATED,
      CUSTOMER_DECLINED_REPAIR: ResolutionType.UNECONOMIC_OBSOLETE,
      REPAIR_NOT_FEASIBLE_RECOMMEND_REPLACEMENT: ResolutionType.UNECONOMIC_OBSOLETE,
      TEMPORARY_STABILIZATION: ResolutionType.COMPONENT_REPAIRED,
    };
    return map[value] || value;
  })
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
