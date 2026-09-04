import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { RedisService } from '../../../infrastructure/redis/redis.service';
import { QueryProcessorService } from './query-processor.service';
import { CandidateSearchService } from './candidate-search.service';
import { LocationRankingService } from './location-ranking.service';
import { LocationSearchDto } from '../dto/location-search.dto';
import {
  LocationSearchResult,
  SearchGatewayResponse,
} from '../interfaces/location-search.interface';
import { LOCATION_SEARCH_CONSTANTS } from '../location-search.constants';
import { QUEUE_NAMES, JOB_NAMES } from '../../../infrastructure/queues/queues.constants';

@Injectable()
export class LocationSearchService {
  private readonly logger = new Logger(LocationSearchService.name);

  constructor(
    private readonly queryProcessor: QueryProcessorService,
    private readonly candidateSearch: CandidateSearchService,
    private readonly rankingService: LocationRankingService,
    private readonly redisService: RedisService,
    private readonly config: ConfigService,
    @InjectQueue(QUEUE_NAMES.SEARCH_INDEXING)
    private readonly searchQueue: Queue,
  ) {}

  /**
   * Orchestrates the complete location-aware search pipeline:
   * Redis Hot Cache -> Query Processing -> Candidate Retrieval -> Ranking -> Cache Write -> BullMQ Telemetry.
   */
  async searchPlaces(
    dto: LocationSearchDto,
    userId?: string,
  ): Promise<SearchGatewayResponse> {
    const rawQuery = (dto.q || '').trim();
    if (!rawQuery) {
      return {
        query: '',
        totalCandidates: 0,
        results: [],
      };
    }

    const processed = this.queryProcessor.process(rawQuery);

    // Rounded coordinate grid (0.05 deg ~ 5km) for spatial cache sharing
    const roundedLat = dto.lat !== undefined ? dto.lat.toFixed(2) : 'none';
    const roundedLng = dto.lng !== undefined ? dto.lng.toFixed(2) : 'none';
    const cacheKey = `loc-search:${processed.normalizedQuery}:lat:${roundedLat}:lng:${roundedLng}`;

    // 1. Check Redis Cache
    try {
      const cached = await this.redisService.get(cacheKey);
      if (cached) {
        const parsedResults = JSON.parse(cached) as LocationSearchResult[];
        return {
          query: rawQuery,
          totalCandidates: parsedResults.length,
          results: parsedResults,
          fromCache: true,
          userContextApplied: {
            hasGps: dto.lat !== undefined && dto.lng !== undefined,
            explicitIntent: processed.explicitLocationIntent,
          },
        };
      }
    } catch (cacheErr: any) {
      this.logger.debug(`Redis search cache lookup error: ${cacheErr?.message}`);
    }

    // 2. Candidate Retrieval
    const userLocation =
      dto.lat !== undefined && dto.lng !== undefined
        ? { lat: dto.lat, lng: dto.lng }
        : undefined;

    const candidates = await this.candidateSearch.searchCandidates(
      processed,
      userId,
      userLocation,
    );

    // 3. Multi-Signal Ranking
    const limit = dto.limit || LOCATION_SEARCH_CONSTANTS.DEFAULT_RESULT_LIMIT;

    const ranked = this.rankingService.rank(
      candidates,
      processed,
      userLocation,
      limit,
    );

    // 4. Write back to Redis Cache with TTL
    try {
      const ttl = this.config.get<number>(
        LOCATION_SEARCH_CONSTANTS.CACHE_TTL_KEY,
        LOCATION_SEARCH_CONSTANTS.DEFAULT_CACHE_TTL_SECONDS,
      );
      await this.redisService.set(cacheKey, JSON.stringify(ranked), ttl);
    } catch (cacheWriteErr: any) {
      this.logger.debug(
        `Redis search cache write error: ${cacheWriteErr?.message}`,
      );
    }

    // 5. Asynchronously queue background search telemetry / indexing (Non-blocking!)
    try {
      await this.searchQueue.add(
        JOB_NAMES.INDEX_LOCATION,
        {
          query: rawQuery,
          normalizedQuery: processed.normalizedQuery,
          userId: userId || null,
          resultCount: ranked.length,
          timestamp: new Date().toISOString(),
        },
        {
          removeOnComplete: true,
          attempts: 2,
        },
      );
    } catch (queueErr: any) {
      this.logger.debug(
        `Failed to enqueue search indexing job: ${queueErr?.message}`,
      );
    }

    return {
      query: rawQuery,
      totalCandidates: candidates.length,
      results: ranked,
      fromCache: false,
      userContextApplied: {
        hasGps: userLocation !== undefined,
        explicitIntent: processed.explicitLocationIntent,
      },
    };
  }

  /**
   * Retrieves detailed place information by place ID.
   */
  async getPlaceDetails(
    placeId: string,
    userId?: string,
  ): Promise<LocationSearchResult | null> {
    const found = await this.candidateSearch.getPlaceById(placeId, userId);

    if (found) {
      return {
        placeId: found.placeId,
        name: found.name,
        address: found.address,
        city: found.city,
        state: found.state,
        postalCode: found.postalCode,
        latitude: found.latitude,
        longitude: found.longitude,
        type: found.type,
      };
    }

    return null;
  }
}
