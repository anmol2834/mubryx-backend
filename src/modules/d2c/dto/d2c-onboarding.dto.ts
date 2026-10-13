import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsArray,
  IsBoolean,
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
} from 'class-validator';
import { D2cCity } from '../../../generated/prisma/client';

export class D2cUpdatePersonalInfoDto {
  @ApiPropertyOptional({ example: 'Ramesh Patel' })
  @IsOptional()
  @IsString()
  fullName?: string;

  @ApiPropertyOptional({ example: 'Ramesh Patel', description: 'Alias for fullName' })
  @IsOptional()
  @IsString()
  name?: string;

  @ApiPropertyOptional({ example: '9876543211' })
  @IsOptional()
  @IsString()
  alternatePhone?: string;

  @ApiPropertyOptional({
    example: 'Ahmedabad',
    description: 'City (Ahmedabad, Gandhinagar, Mumbai, Chennai)',
  })
  @IsOptional()
  @IsString()
  city?: string;

  @ApiPropertyOptional({ example: 'Navrangpura', description: 'Locality or Area name' })
  @IsOptional()
  @IsString()
  locality?: string;

  @ApiPropertyOptional({ example: 'Navrangpura', description: 'Alias for locality' })
  @IsOptional()
  @IsString()
  localityArea?: string;

  @ApiPropertyOptional({ example: '380001' })
  @IsOptional()
  @IsString()
  pincode?: string;

  @ApiPropertyOptional({ example: '380001', description: 'Alias for pincode' })
  @IsOptional()
  @IsString()
  servicePincode?: string;

  @ApiPropertyOptional({ example: '3-5 Years' })
  @IsOptional()
  experienceYears?: string | number;
}

export class D2cUpdateSkillsDto {
  @ApiPropertyOptional({
    example: ['Air Conditioner', 'Refrigerator'],
    description: 'Array of appliance specialization names',
  })
  @IsOptional()
  @IsArray()
  skills?: string[];

  @ApiPropertyOptional({
    example: ['Air Conditioner', 'Refrigerator'],
    description: 'Alias for skills',
  })
  @IsOptional()
  @IsArray()
  selectedSkills?: string[];

  @ApiPropertyOptional({ example: '3-5 Years' })
  @IsOptional()
  experienceYears?: string | number;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  hasOwnVehicle?: boolean;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  hasOwnToolkit?: boolean;
}

export enum D2cKycDocumentType {
  PROFILE_PHOTO = 'PROFILE_PHOTO',
  AADHAAR_FRONT = 'AADHAAR_FRONT',
  DRIVING_LICENSE = 'DRIVING_LICENSE',
}
