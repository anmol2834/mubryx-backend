import { Module } from '@nestjs/common';
import { TechniciansController } from './technicians.controller';
import { TechniciansService } from './technicians.service';
import { TechnicianBookingController } from './technician-booking.controller';
import { TechnicianBookingService } from './technician-booking.service';
import { ReviewAccountService } from '../auth/services/review-account.service';
import { AuthModule } from '../auth/auth.module';
import { StorageModule } from '../../infrastructure/storage/storage.module';
import { WalletModule } from '../wallet/wallet.module';
import { NotificationsModule } from '../notifications/notifications.module';

import { BookingModule } from '../booking/booking.module';
import { DiagnosticsModule } from '../diagnostics/diagnostics.module';
import { PartsCatalogModule } from '../parts-catalog/parts-catalog.module';

@Module({
  imports: [
    AuthModule,
    StorageModule,
    WalletModule,
    NotificationsModule,
    BookingModule,
    DiagnosticsModule,
    PartsCatalogModule,
  ],
  controllers: [TechniciansController, TechnicianBookingController],
  providers: [TechniciansService, TechnicianBookingService, ReviewAccountService],
  exports: [TechniciansService],
})
export class TechniciansModule {}

