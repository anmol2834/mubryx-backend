import { Module } from '@nestjs/common';
import { TechniciansService } from './technicians.service';
import { TechniciansController } from './technicians.controller';
import { TechnicianBookingController } from './technician-booking.controller';
import { TechnicianBookingService } from './technician-booking.service';
import { TechnicianDraftCleanupService } from './technician-draft-cleanup.service';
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
  providers: [TechniciansService, TechnicianBookingService, TechnicianDraftCleanupService],
  exports: [TechniciansService, TechnicianDraftCleanupService],
})
export class TechniciansModule {}

