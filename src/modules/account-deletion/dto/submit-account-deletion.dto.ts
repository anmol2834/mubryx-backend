import {
  IsEnum,
  IsNotEmpty,
  IsString,
  MinLength,
  MaxLength,
  IsBoolean,
  Equals,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { AccountDeletionType } from '../../../generated/prisma/client';

export class SubmitAccountDeletionDto {
  @ApiProperty({
    enum: AccountDeletionType,
    description: 'Account type requesting deletion: CUSTOMER or TECHNICIAN',
    example: 'CUSTOMER',
  })
  @IsEnum(AccountDeletionType, {
    message: 'accountType must be either CUSTOMER or TECHNICIAN',
  })
  @IsNotEmpty({ message: 'accountType is required' })
  accountType!: AccountDeletionType;

  @ApiProperty({
    description: 'Registered Indian mobile number (10 digits, or with +91)',
    example: '+91 98765 43210',
  })
  @IsString({ message: 'phone must be a string' })
  @IsNotEmpty({ message: 'phone is required' })
  phone!: string;

  @ApiProperty({
    description: 'Reason explaining why account deletion is requested',
    example: 'I no longer require home appliance services and wish to delete my account data.',
  })
  @IsString({ message: 'reason must be a string' })
  @IsNotEmpty({ message: 'reason is required' })
  @MinLength(10, { message: 'reason must be at least 10 characters long' })
  @MaxLength(1000, { message: 'reason cannot exceed 1000 characters' })
  reason!: string;

  @ApiProperty({
    description: 'User acknowledgement that deletion is not instant and requires manual review',
    example: true,
  })
  @IsBoolean({ message: 'confirmed must be a boolean' })
  @Equals(true, { message: 'You must confirm that you understand account deletion requires manual review' })
  confirmed!: boolean;
}
