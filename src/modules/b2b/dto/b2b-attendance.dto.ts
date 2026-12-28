import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export const ATTENDANCE_STATUSES = [
  'PRESENT',
  'LATE',
  'HALF_DAY',
  'ABSENT',
  'ON_LEAVE',
] as const;

export type AttendanceStatusValue = (typeof ATTENDANCE_STATUSES)[number];

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

export class MarkTechnicianAttendanceDto {
  @IsString()
  @Length(1, 64)
  technicianId!: string;

  /** IST calendar date in YYYY-MM-DD format. */
  @IsString()
  @Matches(DATE_PATTERN, { message: 'date must be in YYYY-MM-DD format.' })
  date!: string;

  @IsIn(ATTENDANCE_STATUSES)
  status!: AttendanceStatusValue;

  /** Optional 24-hour IST check-in time in HH:mm format. */
  @IsOptional()
  @IsString()
  @Matches(TIME_PATTERN, {
    message: 'checkInTime must be in 24-hour HH:mm format.',
  })
  checkInTime?: string | null;

  /** Optional 24-hour IST check-out time in HH:mm format. */
  @IsOptional()
  @IsString()
  @Matches(TIME_PATTERN, {
    message: 'checkOutTime must be in 24-hour HH:mm format.',
  })
  checkOutTime?: string | null;

  /** Optional manual override for hours worked (0 to 24). */
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(24)
  workHours?: number | null;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string | null;
}

export class BulkMarkTechnicianAttendanceDto {
  /** IST calendar date in YYYY-MM-DD format. */
  @IsString()
  @Matches(DATE_PATTERN, { message: 'date must be in YYYY-MM-DD format.' })
  date!: string;

  @IsIn(ATTENDANCE_STATUSES)
  status!: AttendanceStatusValue;

  /**
   * Optional explicit technician IDs. When omitted (with `onlyUnmarked` true
   * or false), applies to all eligible active JOB_BASED technicians.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  technicianIds?: string[];

  /** When true, existing records on `date` are left untouched. */
  @IsOptional()
  @IsBoolean()
  onlyUnmarked?: boolean;

  @IsOptional()
  @IsString()
  @Matches(TIME_PATTERN, {
    message: 'checkInTime must be in 24-hour HH:mm format.',
  })
  checkInTime?: string | null;

  @IsOptional()
  @IsString()
  @Matches(TIME_PATTERN, {
    message: 'checkOutTime must be in 24-hour HH:mm format.',
  })
  checkOutTime?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string | null;
}

export class CreateLeaveRequestDto {
  @IsString()
  @Matches(DATE_PATTERN, { message: 'startDate must be in YYYY-MM-DD format.' })
  startDate!: string;

  @IsString()
  @Matches(DATE_PATTERN, { message: 'endDate must be in YYYY-MM-DD format.' })
  endDate!: string;

  @IsString()
  @Length(3, 500, { message: 'Please provide a brief leave reason (3-500 characters).' })
  reason!: string;
}

export class ReviewLeaveRequestDto {
  @IsIn(['APPROVE', 'REJECT'])
  decision!: 'APPROVE' | 'REJECT';

  @IsOptional()
  @IsString()
  @MaxLength(500)
  adminNote?: string | null;
}
