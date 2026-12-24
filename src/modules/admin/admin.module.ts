import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { AuthModule } from '../auth/auth.module';
import { RealtimeModule } from '../../realtime/realtime.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { StorageModule } from '../../infrastructure/storage/storage.module';
import { BookingModule } from '../booking/booking.module';
import { CatalogModule } from '../catalog/catalog.module';
import { OffersModule } from '../offers/offers.module';

import { AuditLogService } from './services/audit-log.service';
import { AdminAuthService } from './services/admin-auth.service';
import { AdminDashboardService } from './services/admin-dashboard.service';
import { AdminBookingsService } from './services/admin-bookings.service';
import { AdminTechniciansService } from './services/admin-technicians.service';
import { AdminCatalogService } from './services/admin-catalog.service';
import { AdminFinanceService } from './services/admin-finance.service';

import { AdminAuthController } from './controllers/admin-auth.controller';
import { AdminDashboardController } from './controllers/admin-dashboard.controller';
import { AdminBookingsController } from './controllers/admin-bookings.controller';
import { AdminTechniciansController } from './controllers/admin-technicians.controller';
import { AdminCatalogController } from './controllers/admin-catalog.controller';
import { AdminFinanceController } from './controllers/admin-finance.controller';
import { AdminAuditController } from './controllers/admin-audit.controller';
import { AdminDocumentsController } from './controllers/admin-documents.controller';
import { AdminOffersController } from './controllers/admin-offers.controller';

@Module({
  imports: [
    PrismaModule,
    AuthModule,
    RealtimeModule,
    NotificationsModule,
    StorageModule,
    BookingModule,
    CatalogModule,
    OffersModule,
  ],
  controllers: [
    AdminAuthController,
    AdminDashboardController,
    AdminBookingsController,
    AdminTechniciansController,
    AdminDocumentsController,
    AdminCatalogController,
    AdminFinanceController,
    AdminAuditController,
    AdminOffersController,
  ],
  providers: [
    AuditLogService,
    AdminAuthService,
    AdminDashboardService,
    AdminBookingsService,
    AdminTechniciansService,
    AdminCatalogService,
    AdminFinanceService,
  ],
  exports: [
    AuditLogService,
    AdminAuthService,
    AdminDashboardService,
    AdminBookingsService,
    AdminTechniciansService,
    AdminCatalogService,
    AdminFinanceService,
  ],
})
export class AdminModule {}
