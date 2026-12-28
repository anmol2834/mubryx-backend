import { IsIn, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export type TechnicianAuthMode = 'SIGN_IN' | 'ONBOARD';

export class TechnicianRequestOtpDto {
  /** Flow selector: SIGN_IN (unified email or phone), ONBOARD (both email & phone). Optional for legacy Play Store clients. */
  @IsOptional()
  @IsIn(['SIGN_IN', 'ONBOARD'])
  mode?: TechnicianAuthMode;

  /** Unified sign-in field accepting either email address or 10-digit Indian mobile number. */
  @IsOptional()
  @IsString()
  @MaxLength(160)
  identifier?: string;

  /** Mobile number (required for ONBOARD and legacy clients). */
  @IsOptional()
  @IsString()
  @MaxLength(20)
  phone?: string;

  /** Email address (required for ONBOARD so OTP goes to both email and SMS). */
  @IsOptional()
  @IsString()
  @MaxLength(160)
  email?: string;

  /** Opaque challenge token returned by request-otp, used to resend OTP without re-sending raw PII. */
  @IsOptional()
  @IsString()
  @MaxLength(128)
  challengeId?: string;
}

export class TechnicianVerifyOtpDto {
  /** Opaque challenge token returned by request-otp (preferred). */
  @IsOptional()
  @IsString()
  @MaxLength(128)
  challengeId?: string;

  /** Mobile number (backward-compatible for legacy clients). */
  @IsOptional()
  @IsString()
  @MaxLength(20)
  phone?: string;

  /** Unified sign-in identifier fallback (email or phone). */
  @IsOptional()
  @IsString()
  @MaxLength(160)
  identifier?: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(10)
  code!: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  fullName?: string;
}
