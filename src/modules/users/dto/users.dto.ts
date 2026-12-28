import { IsEmail, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export class UpdateCustomerProfileDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  fullName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  email?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  avatar?: string;
}

export class RequestCustomerEmailChangeOtpDto {
  @IsEmail({}, { message: 'Please enter a valid email address.' })
  @IsNotEmpty({ message: 'New email address is required.' })
  @MaxLength(160)
  newEmail!: string;
}

export class VerifyCustomerEmailChangeOtpDto {
  @IsString()
  @IsNotEmpty({ message: 'Verification code is required.' })
  @MaxLength(10)
  code!: string;
}
