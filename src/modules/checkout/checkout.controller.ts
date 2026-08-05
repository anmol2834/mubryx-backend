import { Controller, Post, Body, UseGuards } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { CheckoutService } from './checkout.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CheckoutDto } from './dto/checkout.dto';

@ApiTags('Checkout Pipeline')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('checkout')
export class CheckoutController {
  constructor(private readonly checkoutService: CheckoutService) {}

  @Post()
  @ApiOperation({ summary: 'Process cart checkout and convert to immutable booking snapshot' })
  async processCheckout(@CurrentUser() user: any, @Body() dto: CheckoutDto) {
    return this.checkoutService.processCheckout(user.id, dto);
  }
}
