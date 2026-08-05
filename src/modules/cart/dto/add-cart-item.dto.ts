import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class CartOptionInputDto {
  @ApiProperty({ example: 'package' })
  optionKey: string;

  @ApiProperty({ example: 'Premium Foam Wash' })
  optionValue: string;
}

export class AddCartItemDto {
  @ApiProperty({ example: 'service-uuid-123' })
  serviceId: string;

  @ApiPropertyOptional({ example: 1, default: 1 })
  quantity?: number;

  @ApiPropertyOptional({ example: 'Please bring extra ladder' })
  specialNotes?: string;

  @ApiPropertyOptional({ type: [CartOptionInputDto] })
  options?: CartOptionInputDto[];

  @ApiPropertyOptional({ example: 1, description: 'Expected cart version for optimistic locking' })
  expectedVersion?: number;
}
