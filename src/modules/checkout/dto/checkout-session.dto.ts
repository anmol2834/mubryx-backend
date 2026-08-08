import { IsString, IsNotEmpty, IsOptional, IsDateString } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class AttachAddressDto {
  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174000', description: 'The address ID to attach to the session' })
  @IsString()
  @IsNotEmpty()
  addressId: string;
}

export class AttachScheduleDto {
  @ApiProperty({ example: '2023-12-01', description: 'The scheduled date (YYYY-MM-DD)' })
  @IsString()
  @IsNotEmpty()
  scheduledDate: string;

  @ApiProperty({ example: '10:00 AM', description: 'The scheduled time slot' })
  @IsString()
  @IsNotEmpty()
  scheduledTime: string;
}
