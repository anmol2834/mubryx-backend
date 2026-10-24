import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { AuthModule } from '../auth/auth.module';
import { RealtimeModule } from '../../realtime/realtime.module';
import { RedisModule } from '../../infrastructure/redis/redis.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { D2cAuthController } from './controllers/d2c-auth.controller';
import { D2cOnboardingController } from './controllers/d2c-onboarding.controller';
import { D2cAdminJobsController } from './admin/controllers/d2c-admin-jobs.controller';
import { D2cAdminCrmSyncController } from './admin/controllers/d2c-admin-crm-sync.controller';
import { D2cJobsController } from './jobs/controllers/d2c-jobs.controller';
import { D2cPublicFilesController } from './controllers/d2c-public-files.controller';
import { D2cAuthService } from './services/d2c-auth.service';
import { D2cOnboardingService } from './services/d2c-onboarding.service';
import { D2cAdminJobsService } from './admin/services/d2c-admin-jobs.service';
import { D2cAdminCrmSyncService } from './admin/services/d2c-admin-crm-sync.service';
import { D2cJobsService } from './jobs/services/d2c-jobs.service';

@Module({
  imports: [PrismaModule, AuthModule, RealtimeModule, RedisModule, NotificationsModule],
  controllers: [
    D2cAuthController,
    D2cOnboardingController,
    D2cAdminJobsController,
    D2cAdminCrmSyncController,
    D2cJobsController,
    D2cPublicFilesController,
  ],
  providers: [
    D2cAuthService,
    D2cOnboardingService,
    D2cAdminJobsService,
    D2cAdminCrmSyncService,
    D2cJobsService,
  ],
  exports: [
    D2cAuthService,
    D2cOnboardingService,
    D2cAdminJobsService,
    D2cAdminCrmSyncService,
    D2cJobsService,
  ],
})
export class D2cModule {}
