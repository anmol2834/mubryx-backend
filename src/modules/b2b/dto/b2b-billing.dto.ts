import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

export const BILLING_LINE_TYPES = [
  'SERVICE',
  'SPARE_PART',
  'OTHER_FEE',
] as const;

export type B2bInvoiceLineTypeValue = (typeof BILLING_LINE_TYPES)[number];

export class BillLineInputDto {
  @IsIn(BILLING_LINE_TYPES)
  lineType!: B2bInvoiceLineTypeValue;

  @IsString()
  @Length(1, 240)
  description!: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  partCode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  sourcePartId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(24)
  hsnSacCode?: string;

  @IsNumber()
  @Min(0.001)
  @Max(10000)
  quantity!: number;

  @IsOptional()
  @IsString()
  @MaxLength(24)
  unit?: string;

  /** Unit rate in integer paise (Re. 1 = 100 paise); manual admin override allowed. */
  @IsInt()
  @Min(0)
  @Max(500_000_000)
  unitPricePaise!: number;
}

export class InlinePartDecisionDto {
  @IsString()
  @Length(1, 64)
  partId!: string;

  @IsIn(['CONFIRM', 'REJECT'])
  decision!: 'CONFIRM' | 'REJECT';

  @ValidateIf((o: InlinePartDecisionDto) => o.decision === 'REJECT')
  @IsString()
  @Length(3, 300)
  reason?: string;
}

/**
 * Admin payload to verify charges and issue an official GST tax invoice for
 * a completed (`VERIFIED`) B2B work order. Platform and delivery charges are
 * intentionally unsupported; GST is always computed authoritatively at 18%.
 */
export class IssueB2bInvoiceDto {
  @IsOptional()
  @IsString()
  @MaxLength(24)
  organizationGstin?: string;

  @IsOptional()
  @IsBoolean()
  isInterState?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  placeOfSupply?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  dueDate?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;

  /**
   * When true, any remaining PENDING_VERIFICATION technician spare parts
   * included on SPARE_PART lines are confirmed atomically during billing.
   */
  @IsOptional()
  @IsBoolean()
  confirmPendingParts?: boolean;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => InlinePartDecisionDto)
  pendingPartDecisions?: InlinePartDecisionDto[];

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => BillLineInputDto)
  lines!: BillLineInputDto[];
}

export class SettleB2bInvoiceDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  reference?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  settledAt?: string;
}

export class RejectB2bInvoiceDto {
  @IsString()
  @Length(5, 500)
  reason!: string;
}

export class ReissueB2bInvoiceDto {
  @IsOptional()
  @IsString()
  @MaxLength(24)
  organizationGstin?: string;

  @IsOptional()
  @IsBoolean()
  isInterState?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  placeOfSupply?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  dueDate?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reissueNote?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => BillLineInputDto)
  lines!: BillLineInputDto[];
}
