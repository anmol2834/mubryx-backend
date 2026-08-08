import { Module } from '@nestjs/common';
import { CheckoutController, CheckoutDirectController } from './checkout.controller';
import { CheckoutService } from './checkout.service';
import { CartModule } from '../cart/cart.module';
import { AvailabilityModule } from '../availability/availability.module';
import { PricingModule } from '../pricing/pricing.module';
import { PromotionsModule } from '../promotions/promotions.module';
import { PrismaModule } from '../../prisma/prisma.module';

@Module({
  imports: [
    PrismaModule,
    CartModule,
    AvailabilityModule,
    PricingModule,
    PromotionsModule,
  ],
  controllers: [CheckoutController, CheckoutDirectController],
  providers: [CheckoutService],
  exports: [CheckoutService],
})
export class CheckoutModule {}
