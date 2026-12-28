import { IsIn, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export type CustomerAuthMode = 'SIGN_IN' | 'SIGN_UP';

export class SendCustomerOtpDto {
  /** Flow selector: SIGN_IN (email or phone), SIGN_UP (both phone & email required). Optional for legacy app builds. */
  @IsOptional()
  @IsIn(['SIGN_IN', 'SIGN_UP'])
  mode?: CustomerAuthMode;

  /** Unified sign-in field accepting either email address or 10-digit Indian mobile number. */
  @IsOptional()
  @IsString()
  @MaxLength(160)
  identifier?: string;

  /** Mobile number (required for SIGN_UP and legacy clients). */
  @IsOptional()
  @IsString()
  @MaxLength(20)
  phone?: string;

  /** Email address (required for SIGN_UP so OTP goes to both email and SMS). */
  @IsOptional()
  @IsString()
  @MaxLength(160)
  email?: string;

  /** Optional customer full name captured during SIGN_UP. */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  fullName?: string;

  /** Opaque challenge token returned by send-otp for resending OTP without re-sending PII. */
  @IsOptional()
  @IsString()
  @MaxLength(128)
  challengeId?: string;
}

export class VerifyCustomerOtpDto {
  /** Opaque challenge token returned by send-otp (preferred). */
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
  @IsNotEmpty({ message: 'Verification code is required' })
  @MaxLength(10)
  code!: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  fullName?: string;
}
