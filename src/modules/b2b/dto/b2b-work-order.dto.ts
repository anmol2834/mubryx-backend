import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  MaxLength,
  ValidateIf,
  Min,
} from 'class-validator';

export const WORK_ORDER_URGENCIES = ['NORMAL', 'HIGH', 'URGENT'] as const;
export type WorkOrderUrgency = (typeof WORK_ORDER_URGENCIES)[number];

/** Max photos per request. */
export const MAX_WORK_ORDER_PHOTOS = 6;

/**
 * Business web → POST /b2b/work-orders. Organization, requester and prices
 * are never accepted from the client: they come from the session and catalog.
 */
export class B2bCreateWorkOrderDto {
  @IsString() @Length(1, 64) branchId!: string;
  @IsString() @Length(1, 64) serviceId!: string;
  @IsString() @Length(3, 1000) issueSummary!: string;
  @IsOptional()
  @IsIn(WORK_ORDER_URGENCIES)
  urgency?: WorkOrderUrgency;
  @IsOptional() @IsString() @MaxLength(60) preferredWindow?: string;
  @IsOptional() @IsString() @MaxLength(120) contactAvailability?: string;
  @IsOptional() @IsString() @MaxLength(80) building?: string;
  @IsOptional() @IsString() @MaxLength(40) floor?: string;
  @IsOptional() @IsString() @MaxLength(60) room?: string;
  @IsOptional() @IsString() @MaxLength(80) assetRef?: string;
  @IsOptional() @IsString() @MaxLength(1000) notes?: string;
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_WORK_ORDER_PHOTOS)
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  attachmentIds?: string[];
}

export class B2bCancelWorkOrderDto {
  @IsString() @Length(3, 300) reason!: string;
  @IsOptional() @IsInt() @Min(1) expectedVersion?: number;
}

export class B2bReopenWorkOrderDto {
  @IsString() @Length(5, 1000) reason!: string;
  @IsOptional() @IsString() @MaxLength(60) preferredWindow?: string;
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_WORK_ORDER_PHOTOS)
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  attachmentIds?: string[];
}

// ── Mubryx platform admin ──────────────────────────────────────────────────

export class AdminWorkOrderReasonDto {
  @IsString() @Length(3, 300) reason!: string;
  @IsOptional() @IsInt() @Min(1) expectedVersion?: number;
}

export class AdminWorkOrderNoteDto {
  @IsString() @Length(1, 1000) note!: string;
  /** false = also shown to the business on the request timeline. */
  @IsOptional() @IsBoolean() internal?: boolean;
}

/** Mubryx's decision on a part line the technician recorded for verification. */
export class AdminPartDecisionDto {
  @IsIn(['CONFIRM', 'REJECT']) decision!: 'CONFIRM' | 'REJECT';
  @ValidateIf((o: AdminPartDecisionDto) => o.decision === 'REJECT')
  @IsString()
  @Length(3, 300)
  reason?: string;
}

export class AdminWorkOrderUrgencyDto {
  @IsIn(WORK_ORDER_URGENCIES) urgency!: WorkOrderUrgency;
  @IsOptional() @IsInt() @Min(1) expectedVersion?: number;
}
