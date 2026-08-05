import { Module } from '@nestjs/common';
import { PromotionsService } from './promotions.service';
import { PrismaModule } from '../../prisma/prisma.module';

@Module({
  imports: [PrismaModule],
  providers: [PromotionsService],
  exports: [PromotionsService],
})
export class PromotionsModule {}
