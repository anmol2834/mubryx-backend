import { ApiProperty } from '@nestjs/swagger';
import { IsNumber, Max, Min } from 'class-validator';

export class RechargeWalletDto {
  @ApiProperty({ description: 'Recharge amount in rupees', minimum: 1, maximum: 50000 })
  @IsNumber({ allowNaN: false, allowInfinity: false, maxDecimalPlaces: 2 })
  @Min(1)
  @Max(50000)
  amount!: number;
}
