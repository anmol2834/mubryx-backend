import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { UsersModule } from '../users/users.module';
import { AuthController } from './auth.controller';
import { DlrController } from './controllers/dlr.controller';
import { AuthService } from './auth.service';
import { OtpService } from './services/otp.service';
import { OtpTrackingService } from './services/otp-tracking.service';
import { TextSmsFailoverService } from './services/text-sms-failover.service';
import { TokenService } from './services/token.service';
import { TemplateResolver } from './services/template.resolver';
import { OTP_PROVIDER } from './providers/otp.provider.interface';
import { DevelopmentOtpProvider } from './providers/development-otp.provider';
import { TwoFactorOtpProvider } from './providers/twofactor-otp.provider';
import { Msg91OtpProvider } from './providers/msg91-otp.provider';
import { ShreeSmsOtpProvider } from './providers/shreesms-otp.provider';
import { FailoverOtpProvider } from './providers/failover-otp.provider';
import { JwtStrategy } from '../../common/strategies/jwt.strategy';
import { ReviewAccountService } from './services/review-account.service';

@Module({
  imports: [
    UsersModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.get('jwt.accessSecret'),
        signOptions: { expiresIn: config.get('jwt.accessExpiresIn') },
      }),
    }),
  ],
  controllers: [AuthController, DlrController],
  providers: [
    AuthService,
    OtpService,
    OtpTrackingService,
    TokenService,
    TemplateResolver,
    ReviewAccountService,
    JwtStrategy,
    TwoFactorOtpProvider,
    Msg91OtpProvider,
    ShreeSmsOtpProvider,
    FailoverOtpProvider,
    DevelopmentOtpProvider,
    TextSmsFailoverService,
    {
      provide: OTP_PROVIDER,
      useFactory: (
        configService: ConfigService,
        failoverOtpProvider: FailoverOtpProvider,
        shreeSmsOtpProvider: ShreeSmsOtpProvider,
        twoFactorOtpProvider: TwoFactorOtpProvider,
        msg91OtpProvider: Msg91OtpProvider,
        developmentOtpProvider: DevelopmentOtpProvider,
      ) => {
        const smsProvider = (configService.get<string>('SMS_PROVIDER') || 'failover').toLowerCase();
        if (smsProvider === 'shreesms_strict' || smsProvider === 'shreesms') {
          return shreeSmsOtpProvider;
        } else if (smsProvider === 'twofactor' || smsProvider === '2factor') {
          return twoFactorOtpProvider;
        } else if (smsProvider === 'msg91') {
          return msg91OtpProvider;
        } else if (smsProvider === 'mock' || smsProvider === 'development') {
          return developmentOtpProvider;
        }
        // Default to Enterprise Dual-Dispatch (Priority Parallel Text SMS across ShreeSMS DLT & 2Factor SMS)
        return failoverOtpProvider;
      },
      inject: [
        ConfigService,
        FailoverOtpProvider,
        ShreeSmsOtpProvider,
        TwoFactorOtpProvider,
        Msg91OtpProvider,
        DevelopmentOtpProvider,
      ],
    },
  ],
  exports: [
    AuthService,
    OtpService,
    OtpTrackingService,
    TokenService,
    TemplateResolver,
    ShreeSmsOtpProvider,
    Msg91OtpProvider,
    TextSmsFailoverService,
    ReviewAccountService,
    OTP_PROVIDER,
  ],
})
export class AuthModule {}
