import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsString, IsNotEmpty, IsOptional, IsBoolean, IsNumber } from 'class-validator';

export class CreateAddressDto {
  @ApiProperty({ example: 'Home', description: 'Address label (Home, Work, Other)' })
  @IsString()
  @IsNotEmpty()
  label: string;

  @ApiProperty({ example: 'A-402, Sunshine Apartments, Sector 62' })
  @IsString()
  @IsNotEmpty()
  street: string;

  @ApiPropertyOptional({ example: 'Near Metro Station' })
  @IsString()
  @IsOptional()
  landmark?: string;

  @ApiProperty({ example: 'Noida' })
  @IsString()
  @IsNotEmpty()
  city: string;

  @ApiPropertyOptional({ example: 'Uttar Pradesh' })
  @IsString()
  @IsOptional()
  state?: string;

  @ApiProperty({ example: '201301' })
  @IsString()
  @IsNotEmpty()
  postalCode: string;

  @ApiPropertyOptional({ example: 28.6273 })
  @IsNumber()
  @IsOptional()
  latitude?: number;

  @ApiPropertyOptional({ example: 77.3724 })
  @IsNumber()
  @IsOptional()
  longitude?: number;

  @ApiPropertyOptional({ example: true })
  @IsBoolean()
  @IsOptional()
  isDefault?: boolean;
}
