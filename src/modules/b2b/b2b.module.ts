import { B2bDayReportService } from './services/b2b-day-report.service';
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { AdminModule } from '../admin/admin.module';
import { CoverageModule } from '../coverage/coverage.module';
import { B2bConfig } from './b2b.config';
import { B2bAuthController } from './controllers/b2b-auth.controller';
import { B2bPortalController } from './controllers/b2b-portal.controller';
import { AdminB2bController } from './controllers/admin-b2b.controller';
import { B2bAuthService } from './services/b2b-auth.service';
import { B2bPasswordService } from './services/b2b-password.service';
import { B2bOwnerSecurityService } from './services/b2b-owner-security.service';
import { B2bPlatformAdminService } from './services/b2b-platform-admin.service';
import { B2bRosterService } from './services/b2b-roster.service';
import { B2bRecoveryService } from './services/b2b-recovery.service';
import { B2bSessionService } from './services/b2b-session.service';
import { B2bTechnicianService } from './services/b2b-technician.service';
import { B2bThrottleService } from './services/b2b-throttle.service';
import { B2bCatalogQueryService } from './services/b2b-catalog.service';
import { B2bAccessGuard } from './guards/b2b-access.guard';
import { B2bMediaController } from './controllers/b2b-media.controller';
import { B2bWorkOrderService } from './services/b2b-work-order.service';
import { B2bWorkOrderAdminService } from './services/b2b-work-order-admin.service';
import { B2bWorkOrderMediaService } from './services/b2b-work-order-media.service';
import { B2bJobService } from './services/b2b-job.service';
import { B2bJobNotifierService } from './services/b2b-job-notifier.service';
import { B2bBillingService } from './services/b2b-billing.service';
import { B2bPdfInvoiceService } from './services/b2b-pdf-invoice.service';
import { B2bAttendanceService } from './services/b2b-attendance.service';
import { B2bTechnicianJobsController } from './controllers/b2b-technician-jobs.controller';
import { NotificationsModule } from '../notifications/notifications.module';

/**
 * Mubryx Business identity + authorization. The global B2bAccessGuard is
 * registered in AppModule (after JwtAuthGuard / RolesGuard) and resolves its
 * dependencies from this module's exports.
 */
import { PartsCatalogModule } from '../parts-catalog/parts-catalog.module';

@Module({
  imports: [AuthModule, AdminModule, CoverageModule, NotificationsModule, PartsCatalogModule],
  controllers: [
    B2bAuthController,
    B2bPortalController,
    AdminB2bController,
    B2bMediaController,
    B2bTechnicianJobsController,
  ],
  providers: [
    B2bConfig,
    B2bAuthService,
    B2bPasswordService,
    B2bOwnerSecurityService,
    B2bPlatformAdminService,
    B2bRosterService,
    B2bRecoveryService,
    B2bSessionService,
    B2bTechnicianService,
    B2bDayReportService,
    B2bThrottleService,
    B2bCatalogQueryService,
    B2bWorkOrderService,
    B2bWorkOrderAdminService,
    B2bWorkOrderMediaService,
    B2bJobService,
    B2bJobNotifierService,
    B2bPdfInvoiceService,
    B2bBillingService,
    B2bAttendanceService,
    B2bAccessGuard,
  ],
  exports: [B2bConfig, B2bSessionService, B2bTechnicianService, B2bAccessGuard],
})
export class B2bModule {}
