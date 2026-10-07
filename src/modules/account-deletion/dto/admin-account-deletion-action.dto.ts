import { IsNotEmpty, IsOptional, IsString, MinLength, MaxLength, IsBoolean } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class RejectDeletionRequestDto {
  @ApiProperty({
    description: 'Mandatory reason explaining why the deletion request was rejected',
    example: 'Active booking in progress; please complete or cancel your pending order before requesting deletion.',
  })
  @IsString({ message: 'rejectionReason must be a string' })
  @IsNotEmpty({ message: 'rejectionReason is required when rejecting a request' })
  @MinLength(5, { message: 'rejectionReason must be at least 5 characters long' })
  @MaxLength(1000, { message: 'rejectionReason cannot exceed 1000 characters' })
  rejectionReason!: string;

  @ApiPropertyOptional({
    description: 'Internal administrative remark or notes',
    example: 'Customer contacted via phone and agreed to retain account until invoice settlement.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  adminRemark?: string;
}

export class ApproveDeletionRequestDto {
  @ApiPropertyOptional({
    description: 'Internal administrative remark',
    example: 'Verified customer has zero pending dues. Approved manual deletion.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  adminRemark?: string;

  @ApiPropertyOptional({
    description: 'Force approval flag if overriding non-blocking warnings',
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  force?: boolean;
}
