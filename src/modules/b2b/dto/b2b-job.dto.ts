import {
  IsBoolean,
  IsIn,
  IsInt,
  IsLatitude,
  IsLongitude,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';

export const ISSUE_CAUSES = [
  'TECHNICAL_FAULT',
  'WEAR_AND_TEAR',
  'RAT_BITE',
  'PHYSICAL_DAMAGE',
  'WATER_DAMAGE',
  'ELECTRICAL_SURGE',
  'INSTALLATION_DEFECT',
  'USAGE_ERROR',
  'NO_FAULT_FOUND',
  'OTHER',
] as const;
export type IssueCause = (typeof ISSUE_CAUSES)[number];

export const PART_UNITS = [
  'pcs',
  'each',
  'm',
  'ft',
  'kg',
  'g',
  'l',
  'ml',
  'set',
  'roll',
] as const;
export const REMARK_PROGRESS = [
  'ON_TRACK',
  'WAITING_FOR_PARTS',
  'WAITING_FOR_ACCESS',
  'NEEDS_REVISIT',
  'WORK_DONE',
] as const;
/** Why a job is still open at day end (the day report's required answer). */
export const PENDING_REASONS = [
  'NEEDS_MORE_TIME',
  'WAITING_FOR_PARTS',
  'WAITING_FOR_ACCESS',
  'WAITING_FOR_APPROVAL',
  'NEEDS_REVISIT',
  'NOT_VISITED',
  'WORK_DONE',
  'OTHER',
] as const;
export type PendingReason = (typeof PENDING_REASONS)[number];
export const JOB_RESOLUTIONS = [
  'RESOLVED',
  'PARTIALLY_RESOLVED',
  'NOT_REPAIRABLE',
  'REPLACEMENT_RECOMMENDED',
] as const;
export const JOB_PHOTO_KINDS = ['DIAGNOSIS', 'PART', 'COMPLETION'] as const;
export type JobPhotoKind = (typeof JOB_PHOTO_KINDS)[number];

/** Optional device position captured with an action (anti-cheat evidence). */
class WithLocation {
  @IsOptional() @IsLatitude() lat?: number;
  @IsOptional() @IsLongitude() lng?: number;
}

export class JobExpectedVersionDto {
  @IsOptional() @IsInt() @Min(1) expectedVersion?: number;
}

export class JobReleaseDto {
  @IsString() @Length(3, 300) reason!: string;
  @IsOptional() @IsInt() @Min(1) expectedVersion?: number;
}

export class JobNotAvailableDto {
  @IsString() @Length(5, 300) reason!: string;
  @IsOptional() @IsInt() @Min(1) expectedVersion?: number;
}

/**
 * Close a warranty reopen visit on site when the fault found is completely new
 * and unrelated to the original complaint. Cause and photos are optional.
 */
export class JobMarkNewFaultDto extends WithLocation {
  @IsOptional() @IsIn(ISSUE_CAUSES) cause?: IssueCause;
  @IsString() @Length(15, 1500) explanation!: string;
  @IsOptional() @IsInt() @Min(1) expectedVersion?: number;
}

export class JobStartDto extends WithLocation {
  @IsString()
  @Matches(/^\d{6}$/, { message: 'Enter the 6-digit start code.' })
  otp!: string;
}

export class JobDiagnosisDto {
  @IsIn(ISSUE_CAUSES) cause!: IssueCause;
  /** No longer asked: today's report says what was found and done. Older apps still send it. */
  @IsOptional() @IsString() @MaxLength(1000) notes?: string;
}

export class JobPartDto {
  /** Catalogue entry for this job's category (from GET jobs/:id/parts/catalog). */
  @IsOptional() @IsString() @MaxLength(64) partId?: string;
  /** Free-text name: required without partId; such parts are verified by Mubryx. */
  @ValidateIf((o: JobPartDto) => !o.partId) @IsString() @Length(2, 120) name?: string;
  @IsOptional() @IsString() @MaxLength(80) partNumber?: string;
  @IsOptional() @IsString() @MaxLength(80) serialNumber?: string;
  /** Whole numbers for counted units; up to 3 decimals for m, kg … */
  @IsNumber({ maxDecimalPlaces: 3, allowNaN: false, allowInfinity: false }) @Min(0.001) @Max(999) quantity!: number;
  @IsOptional() @IsIn(PART_UNITS) unit?: string;
  /** Same key on a retry = the same part (a double tap never adds two). */
  @IsOptional() @IsString() @Matches(/^[A-Za-z0-9._:-]{8,80}$/) idempotencyKey?: string;
  @IsOptional() @IsString() @MaxLength(300) notes?: string;
  @IsOptional() @IsString() @MaxLength(64) photoId?: string;
}

export class JobPartRemoveDto {
  @IsString() @Length(3, 300) reason!: string;
}

export class JobNoPartsDto {
  @IsBoolean() noPartsUsed!: boolean;
}

/**
 * End-of-day report for a job that is not finished today: what was done,
 * why it is still pending and when the technician comes back.
 */
export class JobDayReportDto extends WithLocation {
  @IsBoolean() visitedSite!: boolean;
  @IsString() @Length(15, 1000) workDone!: string;
  @IsIn(PENDING_REASONS) pendingReason!: PendingReason;
  @IsOptional() @IsString() @MaxLength(500) pendingNote?: string;
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Pick the next visit date.' })
  nextVisitOn?: string;
}

export class JobCompleteDto extends WithLocation {
  @IsString()
  @Matches(/^\d{6}$/, { message: 'Enter the 6-digit happy code.' })
  happyCode!: string;
  @IsIn(JOB_RESOLUTIONS)
  resolution!: (typeof JOB_RESOLUTIONS)[number];
  /** Optional: without it the bill carries today's report ("what did you do"). */
  @IsOptional() @IsString() @Length(10, 2000) workSummary?: string;
}

export class AdminAssignJobDto {
  @IsString() @MaxLength(64) technicianId!: string;
  @IsString() @Length(3, 300) reason!: string;
  @IsOptional() @IsInt() @Min(1) expectedVersion?: number;
}

export class RegenerateCodeDto {
  @IsIn(['START', 'HAPPY']) which!: 'START' | 'HAPPY';
}
