import { Module } from '@nestjs/common';
import { DiagnosticsService } from './diagnostics.service';
import { EstimateRevisionService } from './estimate-revision.service';
import { DiagnosticsController } from './diagnostics.controller';
import { PrismaModule } from '../../prisma/prisma.module';
import { RealtimeModule } from '../../realtime/realtime.module';

@Module({
  imports: [PrismaModule, RealtimeModule],
  controllers: [DiagnosticsController],
  providers: [DiagnosticsService, EstimateRevisionService],
  exports: [DiagnosticsService, EstimateRevisionService],
})
export class DiagnosticsModule {}
