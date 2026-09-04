import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { PrismaModule } from '../../prisma/prisma.module';
import { RedisModule } from '../../infrastructure/redis/redis.module';
import { QUEUE_NAMES } from '../../infrastructure/queues/queues.constants';
import { LocationSearchController } from './location-search.controller';
import { LocationSearchService } from './services/location-search.service';
import { QueryProcessorService } from './services/query-processor.service';
import { CandidateSearchService } from './services/candidate-search.service';
import { LocationRankingService } from './services/location-ranking.service';
import { SearchIndexProcessor } from './processors/search-index.processor';

@Module({
  imports: [
    PrismaModule,
    RedisModule,
    BullModule.registerQueue({
      name: QUEUE_NAMES.SEARCH_INDEXING,
    }),
  ],
  controllers: [LocationSearchController],
  providers: [
    QueryProcessorService,
    CandidateSearchService,
    LocationRankingService,
    LocationSearchService,
    SearchIndexProcessor,
  ],
  exports: [LocationSearchService],
})
export class LocationSearchModule {}
