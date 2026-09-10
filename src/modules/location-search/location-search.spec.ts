import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';

jest.mock(
  '@nestjs/bullmq',
  () => ({
    Processor: () => () => {},
    WorkerHost: class MockWorkerHost {
      process(_job: any) {
        return Promise.resolve();
      }
    },
    InjectQueue: () => () => {},
  }),
  { virtual: true },
);

import { QueryProcessorService } from './services/query-processor.service';
import { LocationRankingService } from './services/location-ranking.service';
import { CandidateSearchService } from './services/candidate-search.service';
import { SearchIndexProcessor } from './processors/search-index.processor';
import { PrismaService } from '../../prisma/prisma.service';
import { LocationCandidate } from './interfaces/location-search.interface';
import { JOB_NAMES } from '../../infrastructure/queues/queues.constants';

describe('LocationSearchModule', () => {
  let queryProcessor: QueryProcessorService;
  let rankingService: LocationRankingService;
  let searchIndexProcessor: SearchIndexProcessor;

  const ahmedabadUserLocation = { lat: 23.0225, lng: 72.5714 };

  const mockCandidates: LocationCandidate[] = [
    {
      placeId: 'poi_joy_living_2_ahmedabad',
      name: 'The Joy Living 2',
      address: 'Near Sola Bridge, SG Highway, Thaltej, Ahmedabad, Gujarat',
      city: 'Ahmedabad',
      state: 'Gujarat',
      postalCode: '380054',
      latitude: 23.0478,
      longitude: 72.5162,
      type: 'pg',
      popularity: 92,
      quality: 95,
    },
    {
      placeId: 'poi_joy_living_2_chennai',
      name: 'The Joy Living 2',
      address: 'OMR Road, Sholinganallur, Chennai, Tamil Nadu',
      city: 'Chennai',
      state: 'Tamil Nadu',
      postalCode: '600119',
      latitude: 12.901,
      longitude: 80.2279,
      type: 'pg',
      popularity: 88,
      quality: 90,
    },
  ];

  let candidateSearchService: CandidateSearchService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        QueryProcessorService,
        LocationRankingService,
        CandidateSearchService,
        SearchIndexProcessor,
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string, defaultVal: any) => defaultVal),
          },
        },
        {
          provide: PrismaService,
          useValue: {
            customerAddress: {
              findMany: jest.fn().mockResolvedValue([]),
              findUnique: jest.fn().mockResolvedValue(null),
            },
          },
        },
      ],
    }).compile();

    queryProcessor = module.get<QueryProcessorService>(QueryProcessorService);
    rankingService = module.get<LocationRankingService>(LocationRankingService);
    candidateSearchService = module.get<CandidateSearchService>(CandidateSearchService);
    searchIndexProcessor = module.get<SearchIndexProcessor>(SearchIndexProcessor);
  });

  describe('QueryProcessorService', () => {
    it('should normalize query text correctly', () => {
      const result = queryProcessor.process('   The   Joy  Living  2!  ');
      expect(result.normalizedQuery).toBe('the joy living 2');
      expect(result.tokens).toEqual(['the', 'joy', 'living', '2']);
      expect(result.explicitLocationIntent).toBeNull();
    });

    it('should detect explicit location intent when present in query', () => {
      const result = queryProcessor.process('The Joy Living 2 Chennai');
      expect(result.explicitLocationIntent).toBe('chennai');
      expect(result.cleanSubjectQuery).toBe('the joy living 2');
    });

    it('should detect multi-word explicit location (e.g. new delhi)', () => {
      const result = queryProcessor.process('Hostel in New Delhi');
      expect(result.explicitLocationIntent).toBe('new delhi');
    });
  });

  describe('LocationRankingService', () => {
    it('Scenario 1: User in Ahmedabad searches "The Joy Living 2" -> Ahmedabad ranks higher due to proximity', () => {
      const processed = queryProcessor.process('The Joy Living 2');
      const ranked = rankingService.rank(
        mockCandidates,
        processed,
        ahmedabadUserLocation,
        10,
      );

      expect(ranked.length).toBe(2);
      // Ahmedabad candidate is ~4km away; Chennai candidate is ~1600km away
      expect(ranked[0].city).toBe('Ahmedabad');
      expect(ranked[0].placeId).toBe('poi_joy_living_2_ahmedabad');
      expect(ranked[1].city).toBe('Chennai');
    });

    it('Scenario 2: User in Ahmedabad searches "The Joy Living 2 Chennai" -> Chennai candidate ranks #1 because explicit intent overrides passive proximity', () => {
      const processed = queryProcessor.process('The Joy Living 2 Chennai');
      const ranked = rankingService.rank(
        mockCandidates,
        processed,
        ahmedabadUserLocation,
        10,
      );

      expect(ranked.length).toBe(2);
      // Even though user's GPS is in Ahmedabad, explicit "chennai" intent dominates!
      expect(ranked[0].city).toBe('Chennai');
      expect(ranked[0].placeId).toBe('poi_joy_living_2_chennai');
      expect(ranked[1].city).toBe('Ahmedabad');
    });

    it('Scenario 3: No GPS available -> text matching and candidate quality still rank correctly', () => {
      const processed = queryProcessor.process('The Joy Living 2');
      const ranked = rankingService.rank(mockCandidates, processed, undefined, 10);

      expect(ranked.length).toBe(2);
      expect(ranked[0].name).toBe('The Joy Living 2');
      expect(ranked[0].distanceKm).toBeUndefined();
    });
  });

  describe('SearchIndexProcessor', () => {
    it('should process INDEX_LOCATION background job successfully', async () => {
      const result = await searchIndexProcessor.process({
        name: JOB_NAMES.INDEX_LOCATION,
        data: { query: 'joy living', userId: 'user123' },
      } as any);

      expect(result.success).toBe(true);
      expect(result.indexedAt).toBeDefined();
    });
  });

  describe('CandidateSearchService.getPlaceById', () => {
    it('should directly find place details for poi_joy_living_2_ahmedabad without 404', async () => {
      const place = await candidateSearchService.getPlaceById(
        'poi_joy_living_2_ahmedabad',
      );
      expect(place).toBeDefined();
      expect(place?.placeId).toBe('poi_joy_living_2_ahmedabad');
      expect(place?.name).toBe('Joy Living 2 Boys Hostel');
      expect(place?.city).toBe('Ahmedabad');
      expect(place?.latitude).toBe(23.0525467);
      expect(place?.longitude).toBe(72.549965);
      expect(place?.postalCode).toBe('380013');
    });

    it('should return null for unknown placeId', async () => {
      const place = await candidateSearchService.getPlaceById('unknown_xyz_123');
      expect(place).toBeNull();
    });
  });
});
