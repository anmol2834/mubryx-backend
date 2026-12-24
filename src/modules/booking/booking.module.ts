import { Module } from '@nestjs/common';
import { BookingController } from './booking.controller';
import { BookingService } from './booking.service';
import { DispatchService } from './dispatch.service';
import { AssignmentService } from './assignment.service';
import { DispatchReminderService } from './dispatch-reminder.service';

import { NotificationsModule } from '@modules/notifications/notifications.module';
import { WalletModule } from '../wallet/wallet.module';
import { StorageModule } from '../../infrastructure/storage/storage.module';
import { CoverageModule } from '../coverage/coverage.module';
import { DiagnosticsModule } from '../diagnostics/diagnostics.module';
import { OffersModule } from '../offers/offers.module';

import { PdfInvoiceService } from './pdf-invoice.service';
import { InvoiceService } from './invoice.service';
import { InvoiceProcessor } from './invoice.processor';
import { BookingPartsPricingService } from './booking-parts-pricing.service';

@Module({
  imports: [
    NotificationsModule,
    WalletModule,
    StorageModule,
    CoverageModule,
    DiagnosticsModule,
    OffersModule,
  ],
  controllers: [BookingController],
  providers: [
    BookingService,
    DispatchService,
    DispatchReminderService,
    AssignmentService,
    PdfInvoiceService,
    InvoiceService,
    InvoiceProcessor,
    BookingPartsPricingService,
  ],
  exports: [
    BookingService,
    DispatchService,
    AssignmentService,
    PdfInvoiceService,
    InvoiceService,
    BookingPartsPricingService,
  ],
})
export class BookingModule {}
