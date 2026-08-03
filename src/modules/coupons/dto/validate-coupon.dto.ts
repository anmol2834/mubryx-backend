import { ApiProperty } from '@nestjs/swagger';
import { IsString, IsNotEmpty, IsNumber, Min } from 'class-validator';

export class ValidateCouponDto {
  @ApiProperty({ example: 'MUBRYX50', description: 'Coupon code string' })
  @IsString()
  @IsNotEmpty()
  code: string;

  @ApiProperty({ example: 499, description: 'Order subtotal amount before discount' })
  @IsNumber()
  @Min(0)
  subtotal: number;
}
