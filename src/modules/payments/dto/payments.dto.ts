import { ApiProperty } from '@nestjs/swagger';
import { IsInt, IsString, Matches, Max, Min } from 'class-validator';

export class CreateWalletRechargeOrderDto {
  @ApiProperty({ description: 'Amount in paise (₹1 = 100)', minimum: 100, maximum: 5000000 })
  @IsInt()
  @Min(100)
  @Max(5000000)
  amount!: number;
}

export class VerifyPaymentDto {
  @ApiProperty()
  @IsString()
  @Matches(/^order_[A-Za-z0-9]+$/)
  razorpay_order_id!: string;

  @ApiProperty()
  @IsString()
  @Matches(/^pay_[A-Za-z0-9]+$/)
  razorpay_payment_id!: string;

  @ApiProperty()
  @IsString()
  @Matches(/^[a-f0-9]{64}$/)
  razorpay_signature!: string;
}
