import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsUUID, IsInt, IsOptional, IsString, ValidateNested, Min, MaxLength, IsArray } from 'class-validator';
import { Type } from 'class-transformer';

export class CartOptionInputDto {
  @ApiProperty({ example: 'package' })
  @IsString()
  @MaxLength(100)
  optionKey: string;

  @ApiProperty({ example: 'Premium Foam Wash' })
  @IsString()
  @MaxLength(200)
  optionValue: string;
}

export class AddCartItemDto {
  @ApiProperty({ example: 'service-uuid-123' })
  @IsUUID('4')
  serviceId: string;

  @ApiPropertyOptional({ example: 1, default: 1 })
  @IsOptional()
  @IsInt()
  @Min(1)
  quantity?: number;

  @ApiPropertyOptional({ example: 'Please bring extra ladder' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  specialNotes?: string;

  @ApiPropertyOptional({ type: [CartOptionInputDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CartOptionInputDto)
  options?: CartOptionInputDto[];

  @ApiPropertyOptional({ example: 1, description: 'Expected cart version for optimistic locking' })
  @IsOptional()
  @IsInt()
  @Min(1)
  expectedVersion?: number;
}
