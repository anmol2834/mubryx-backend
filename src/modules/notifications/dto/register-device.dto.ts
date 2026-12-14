import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsArray,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  IsIn,
} from 'class-validator';

export class RegisterDeviceDto {
  @ApiProperty({
    description: 'Native FCM or Expo Push device token',
    example: 'dK3-9_vQ7R8:APA91bF...',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(512)
  pushToken!: string;

  @ApiPropertyOptional({
    description: 'Device operating system / platform',
    enum: ['android', 'ios', 'web'],
    default: 'android',
  })
  @IsString()
  @IsOptional()
  @IsIn(['android', 'ios', 'web'])
  platform?: string;

  @ApiPropertyOptional({
    description: 'Unique device hardware/OS model identifier',
    example: 'Pixel 8 Pro (TQ3A.230901.001)',
  })
  @IsString()
  @IsOptional()
  @MaxLength(128)
  deviceId?: string;

  @ApiPropertyOptional({
    description: 'Technician Dashboard application build version',
    example: '1.0.0',
  })
  @IsString()
  @IsOptional()
  @MaxLength(32)
  appVersion?: string;

  @ApiPropertyOptional({
    description: 'Application client type (CUSTOMER, TECHNICIAN, D2C, or D2C_TECHNICIAN)',
    enum: ['CUSTOMER', 'TECHNICIAN', 'D2C', 'D2C_TECHNICIAN'],
    default: 'TECHNICIAN',
  })
  @IsString()
  @IsOptional()
  @IsIn(['CUSTOMER', 'TECHNICIAN', 'D2C', 'D2C_TECHNICIAN'])
  appType?: string;

  @ApiPropertyOptional({
    description: 'Optional explicit role associated with device registration',
    example: 'TECHNICIAN',
  })
  @IsString()
  @IsOptional()
  @MaxLength(32)
  role?: string;

  @ApiPropertyOptional({
    description: 'Optional native client capabilities (e.g. insistent_alarm_v1)',
    example: ['insistent_alarm_v1'],
  })
  @IsArray()
  @IsOptional()
  @IsString({ each: true })
  capabilities?: string[];
}
