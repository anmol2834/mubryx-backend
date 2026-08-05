import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class UpdateCartItemDto {
  @ApiProperty({ example: 2 })
  quantity: number;

  @ApiPropertyOptional({ example: 1, description: 'Expected cart version for optimistic locking' })
  expectedVersion?: number;
}
