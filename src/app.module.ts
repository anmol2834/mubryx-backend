import { B2bModule } from './modules/b2b/b2b.module';
import { B2bAccessGuard } from './modules/b2b/guards/b2b-access.guard';
import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { RolesGuard } from './common/guards/roles.guard';
import { ConfigModule } from '@nestjs/config';
import { LoggerModule } from 'nestjs-pino';
import { envValidationSchema } from './config/env.validation';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { PrismaModule } from './prisma/prisma.module';
import { RedisModule } from './infrastructure/redis/redis.module';
import { MailModule } from './infrastructure/mail/mail.module';
import { QueuesModule } from './infrastructure/queues/queues.module';
import { HealthModule } from './modules/health/health.module';
import { UsersModule } from './modules/users/users.module';
import { AuthModule } from './modules/auth/auth.module';

import { StorageModule } from './infrastructure/storage/storage.module';
import { CatalogModule } from './modules/catalog/catalog.module';
import { CartModule } from './modules/cart/cart.module';
import { TechniciansModule } from './modules/technicians/technicians.module';
import { AddressesModule } from './modules/addresses/addresses.module';
import { BookingModule } from './modules/booking/booking.module';
import { ReviewsModule } from './modules/reviews/reviews.module';

import { RealtimeModule } from './realtime/realtime.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { WalletModule } from './modules/wallet/wallet.module';
import { FirebaseModule } from './infrastructure/firebase/firebase.module';
import { PaymentsModule } from './modules/payments/payments.module';
import { LocationSearchModule } from './modules/location-search/location-search.module';
import { AdminModule } from './modules/admin/admin.module';
import { DiagnosticsModule } from './modules/diagnostics/diagnostics.module';
import { AccountDeletionModule } from './modules/account-deletion/account-deletion.module';
import { D2cModule } from './modules/d2c/d2c.module';
import { CoverageModule } from './modules/coverage/coverage.module';
import { OffersModule } from './modules/offers/offers.module';

import configuration from './config/configuration';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [configuration],
      validationSchema: envValidationSchema,
    }),
    LoggerModule.forRoot({
      pinoHttp: {
        level: process.env.NODE_ENV !== 'production' ? 'debug' : 'info',
        transport:
          process.env.NODE_ENV !== 'production'
            ? { target: 'pino-pretty', options: { singleLine: true } }
            : undefined,
        redact: {
          paths: [
            'req.headers.authorization',
            'req.headers.cookie',
            // Session cookies issued in responses (B2B HTTP-only session).
            'res.headers["set-cookie"]',
            'req.body.challengeToken',
            'res.body.challengeToken',
            'req.headers["x-refresh-token"]',
            'req.headers["x-access-token"]',
            'req.body.password',
            'req.body.token',
            'req.body.otp',
            'req.body.refreshToken',
            'req.body.accessToken',
            'req.body.secret',
            'req.body.razorpay_signature',
            'res.body.accessToken',
            'res.body.refreshToken',
              'res.body.data.accessToken',
              'res.body.data.refreshToken',
              'req.body.code',
          ],
          censor: '[REDACTED]',
        },
      },
      forRoutes: ['{*path}'],
    }),
    PrismaModule,
    RedisModule,
    MailModule,
    QueuesModule,
    StorageModule,
    RealtimeModule,
    HealthModule,
    UsersModule,
    AuthModule,
    CatalogModule,
    CartModule,
    TechniciansModule,
    AddressesModule,
    BookingModule,
    ReviewsModule,
    NotificationsModule,
    WalletModule,
    FirebaseModule,
    PaymentsModule,
    LocationSearchModule,
    AdminModule,
    DiagnosticsModule,
    AccountDeletionModule,
    D2cModule,
    CoverageModule,
    OffersModule,
    B2bModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    // Fail-closed HTTP auth: every route needs a valid session-bound token
    // unless marked @Public(); @Roles() is enforced everywhere it is declared.
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    // B2B surface: exact-origin policy + cookie session for routes marked
    // @B2bRoute (JwtAuthGuard/RolesGuard defer to it only for those routes).
    { provide: APP_GUARD, useClass: B2bAccessGuard },
  ],
})
export class AppModule {}
