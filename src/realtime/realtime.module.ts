import { Module, Global } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { PrismaModule } from '../prisma/prisma.module';
import { RealtimeGateway } from './realtime.gateway';
import { RealtimeController } from './realtime.controller';
import { RealtimeService } from './services/realtime.service';
import { SocketRoomManagerService } from './services/socket-room-manager.service';
import { SocketAuthMiddleware } from './middleware/socket-auth.middleware';

@Global()
@Module({
  imports: [
    PrismaModule,
    ConfigModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      useFactory: (config: ConfigService) => ({
        secret: config.get<string>('jwt.accessSecret'),
        signOptions: {
          expiresIn: config.get('jwt.accessExpiresIn') || '15m',
        },
      }),
      inject: [ConfigService],
    }),
  ],
  controllers: [RealtimeController],
  providers: [
    RealtimeGateway,
    RealtimeService,
    SocketRoomManagerService,
    SocketAuthMiddleware,
  ],
  exports: [RealtimeService, SocketRoomManagerService, RealtimeGateway, JwtModule],
})
export class RealtimeModule {}
