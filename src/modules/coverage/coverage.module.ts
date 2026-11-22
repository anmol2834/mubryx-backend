import { Module } from '@nestjs/common';
import { CoverageService } from './coverage.service';
import { ServiceabilityService } from './serviceability.service';
import { CoverageController } from './coverage.controller';
import { PrismaModule } from '../../prisma/prisma.module';
import { RedisModule } from '../../infrastructure/redis/redis.module';

@Module({
  imports: [PrismaModule, RedisModule],
  controllers: [CoverageController],
  providers: [CoverageService, ServiceabilityService],
  exports: [CoverageService, ServiceabilityService],
})
export class CoverageModule {}
