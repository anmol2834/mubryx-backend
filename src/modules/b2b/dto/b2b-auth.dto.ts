import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  Length,
  MaxLength,
  ValidateNested,
} from 'class-validator';

// ── Business web (exact payloads from mubryx-business-web) ───────────────

export class B2bLoginDto {
  @IsIn(['USER_ID', 'EMAIL'])
  mode!: 'USER_ID' | 'EMAIL';

  @IsString()
  @Length(1, 254)
  identifier!: string;

  @IsString()
  @Length(1, 256)
  password!: string;
}

export class B2bMemberChallengeDto {
  @IsString()
  @Length(10, 200)
  challengeToken!: string;

  @IsString()
  @Length(1, 64)
  memberId!: string;
}

/** Exactly { challengeToken, memberId, otp } — the client sends no challengeId. */
export class B2bVerifyDto {
  @IsString()
  @Length(10, 200)
  challengeToken!: string;

  @IsString()
  @Length(1, 64)
  memberId!: string;

  @IsString()
  @Length(4, 12)
  otp!: string;
}

export class B2bActivateDto {
  @IsString()
  @Length(6, 200)
  token!: string;

  @IsString()
  @Length(1, 256)
  password!: string;
}

export class B2bMemberWriteDto {
  @IsString()
  @MaxLength(120)
  fullName!: string;

  @IsString()
  @MaxLength(254)
  email!: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  phone?: string;

  @IsArray()
  @ArrayMaxSize(4)
  @IsString({ each: true })
  roles!: string[];

  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  branchIds!: string[];

  @IsOptional()
  @IsString()
  @MaxLength(40)
  identifier?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  designation?: string;

  @IsOptional()
  @IsIn(['ACTIVE', 'INVITED', 'SUSPENDED'])
  inviteStatus?: 'ACTIVE' | 'INVITED' | 'SUSPENDED';
}

// ── Platform admin ───────────────────────────────────────────────────────

export class AdminB2bBranchInput {
  @IsString() @MaxLength(160) name!: string;
  @IsOptional() @IsString() @MaxLength(32) code?: string;
  @IsString() @MaxLength(300) addressLine!: string;
  @IsString() @MaxLength(80) city!: string;
  @IsString() @MaxLength(80) state!: string;
  @IsString() @Length(6, 6) pinCode!: string;
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  buildings?: string[];
}

export class AdminB2bOwnerInput {
  @IsString() @MaxLength(120) fullName!: string;
  @IsString() @MaxLength(254) email!: string;
  @IsString() @MaxLength(20) phone!: string;
  @IsOptional() @IsString() @MaxLength(40) identifier?: string;
}

export class AdminB2bOnboardDto {
  @IsOptional() @IsString() @MaxLength(120) idempotencyKey?: string;
  @IsString() @MaxLength(160) displayName!: string;
  @IsString() businessType!: string;
  /** From POST /admin/b2b/credentials/suggest; never typed by the admin. */
  @IsString() @MaxLength(16) loginId!: string;
  @IsString() @Length(10, 128) password!: string;
  @IsOptional() @IsString() @MaxLength(254) loginEmail?: string;
  @IsOptional() @IsBoolean() requireActivation?: boolean;
  @ValidateNested()
  @Type(() => AdminB2bBranchInput)
  branch!: AdminB2bBranchInput;
  @ValidateNested() @Type(() => AdminB2bOwnerInput) owner!: AdminB2bOwnerInput;
}

export class AdminB2bCredentialSuggestDto {
  @IsOptional() @IsString() @MaxLength(160) displayName?: string;
}

export class AdminB2bLoginIdDto {
  @IsString() @MaxLength(16) loginId!: string;
  @IsOptional() @IsString() @MaxLength(254) loginEmail?: string;
  @IsOptional() @IsString() @MaxLength(300) reason?: string;
}

export class AdminB2bPasswordDto {
  @IsString() @Length(10, 128) password!: string;
  @IsOptional() @IsBoolean() revokeSessions?: boolean;
  @IsOptional() @IsString() @MaxLength(300) reason?: string;
}

export class AdminB2bReasonDto {
  @IsOptional() @IsString() @MaxLength(300) reason?: string;
}

export class AdminB2bOwnerRecoveryDto {
  @IsOptional() @IsString() @MaxLength(64) newOwnerMemberId?: string;
  @IsOptional() @IsString() @MaxLength(20) ownerPhone?: string;
  @IsString() @MaxLength(300) reason!: string;
  @IsString() @MaxLength(200) verificationReference!: string;
}

export class AdminB2bAssignTechniciansDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(25)
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  technicianIds!: string[];
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  pinCodes?: string[];
  /** Switch task-based technicians to job-based in the same transaction. */
  @IsOptional() @IsBoolean() switchToJobBased?: boolean;
  @IsOptional() @IsString() @MaxLength(300) reason?: string;
}

export class AdminB2bBranchReviewDto {
  @IsIn(['APPROVE', 'REJECT']) decision!: 'APPROVE' | 'REJECT';
  /** Required when rejecting; shown to the business owner. */
  @IsOptional() @IsString() @MaxLength(500) note?: string;
}

export class AdminB2bDeleteOrganizationDto {
  /** Must equal the organization's login ID (typed confirmation). */
  @IsString() @MaxLength(64) confirmLoginId!: string;
  @IsString() @Length(4, 300) reason!: string;
}

export class AdminWorkforceModeDto {
  @IsIn(['TASK_BASED', 'JOB_BASED']) mode!: 'TASK_BASED' | 'JOB_BASED';
  @IsString() @MaxLength(300) reason!: string;
}

export class AdminB2bBranchUpdateDto {
  @IsOptional() @IsString() @MaxLength(160) name?: string;
  @IsOptional() @IsString() @MaxLength(32) code?: string;
  @IsOptional() @IsString() @MaxLength(300) addressLine?: string;
  @IsOptional() @IsString() @MaxLength(80) city?: string;
  @IsOptional() @IsString() @MaxLength(80) state?: string;
  @IsOptional() @IsString() @Length(6, 6) pinCode?: string;
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  buildings?: string[];
  @IsOptional() @IsBoolean() isActive?: boolean;
  @IsOptional() @IsString() @MaxLength(300) reason?: string;
}

export class AdminB2bRecoveryResolveDto {
  @IsIn(['RESOLVED', 'DISMISSED']) status!: 'RESOLVED' | 'DISMISSED';
  @IsString() @Length(4, 500) note!: string;
}

// ── Business web: public recovery request ────────────────────────────────

export class B2bRecoveryRequestDto {
  @IsString()
  @Length(3, 254)
  identifier!: string;

  @IsString()
  @Length(4, 500)
  reason!: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  contactPhone?: string;
}

/** Business owner asks Mubryx to add a branch (reviewed before use). */
export class B2bBranchRequestDto {
  @IsString() @Length(2, 160) name!: string;
  @IsString() @Length(4, 300) addressLine!: string;
  @IsString() @Length(2, 80) city!: string;
  @IsString() @Length(2, 80) state!: string;
  @IsString() @Length(6, 6) pinCode!: string;
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(80, { each: true })
  buildings?: string[];
}

// ── Business web: owner password change (Settings page) ──────────────────

export class B2bOwnerChangePasswordByOldDto {
  @IsString()
  @Length(1, 256)
  currentPassword!: string;

  @IsString()
  @Length(10, 128)
  newPassword!: string;
}

export class B2bOwnerChangePasswordByOtpDto {
  @IsString()
  @Length(1, 64)
  challengeId!: string;

  @IsString()
  @Length(4, 12)
  otp!: string;

  @IsString()
  @Length(10, 128)
  newPassword!: string;
}
