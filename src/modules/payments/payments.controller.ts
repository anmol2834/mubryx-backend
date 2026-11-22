import { Controller, Post, Body, UseGuards, HttpCode, HttpStatus } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { PaymentsService } from './payments.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { UserRole } from '../../common/enums/user-role.enum';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { CreateWalletRechargeOrderDto, VerifyPaymentDto } from './dto/payments.dto';

@ApiTags('Payments')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.TECHNICIAN)
@Controller('payments')
export class PaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

  @Post('create-order')
  @ApiOperation({ summary: 'Create a Razorpay order for a technician wallet recharge' })
  async createOrder(@CurrentUser() user: any, @Body() body: CreateWalletRechargeOrderDto) {
    const userId = user?.userId || user?.id || user?.sub;
    return this.paymentsService.createWalletRechargeOrder(userId, body.amount);
  }

  @Post('verify-payment')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify a Razorpay payment and credit the wallet once' })
  async verifyPayment(@CurrentUser() user: any, @Body() body: VerifyPaymentDto) {
    const userId = user?.userId || user?.id || user?.sub;
    const result = await this.paymentsService.verifyWalletRechargePayment(
      userId,
      body.razorpay_order_id,
      body.razorpay_payment_id,
      body.razorpay_signature,
    );
    return {
      message: result.alreadyProcessed
        ? 'Payment was already processed'
        : 'Payment verified successfully',
      ...result,
    };
  }
}
