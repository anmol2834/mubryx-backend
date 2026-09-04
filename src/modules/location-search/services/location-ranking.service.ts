import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  LocationCandidate,
  LocationSearchResult,
  ProcessedQuery,
} from '../interfaces/location-search.interface';
import { LOCATION_SEARCH_CONSTANTS } from '../location-search.constants';
import { calculateHaversineDistanceKm } from '../../../common/utils/geo.util';

@Injectable()
export class LocationRankingService {
  constructor(private readonly config: ConfigService) {}

  /**
   * Ranks candidates based on text relevance, geographic distance, explicit location intent,
   * user history, and popularity. Returns top results up to limit.
   */
  rank(
    candidates: LocationCandidate[],
    processedQuery: ProcessedQuery,
    userLocation?: { lat: number; lng: number },
    limit = 10,
  ): LocationSearchResult[] {
    if (!candidates || candidates.length === 0) return [];

    // Retrieve configurable weights from ConfigService
    const textWeight = this.config.get<number>(
      LOCATION_SEARCH_CONSTANTS.TEXT_WEIGHT_KEY,
      LOCATION_SEARCH_CONSTANTS.DEFAULT_TEXT_WEIGHT,
    );
    const geoWeight = this.config.get<number>(
      LOCATION_SEARCH_CONSTANTS.GEO_WEIGHT_KEY,
      LOCATION_SEARCH_CONSTANTS.DEFAULT_GEO_WEIGHT,
    );
    const explicitWeight = this.config.get<number>(
      LOCATION_SEARCH_CONSTANTS.EXPLICIT_WEIGHT_KEY,
      LOCATION_SEARCH_CONSTANTS.DEFAULT_EXPLICIT_WEIGHT,
    );
    const historyWeight = this.config.get<number>(
      LOCATION_SEARCH_CONSTANTS.HISTORY_WEIGHT_KEY,
      LOCATION_SEARCH_CONSTANTS.DEFAULT_HISTORY_WEIGHT,
    );
    const popularityWeight = this.config.get<number>(
      LOCATION_SEARCH_CONSTANTS.POPULARITY_WEIGHT_KEY,
      LOCATION_SEARCH_CONSTANTS.DEFAULT_POPULARITY_WEIGHT,
    );

    const hasUserGps = Boolean(
      userLocation &&
        typeof userLocation.lat === 'number' &&
        typeof userLocation.lng === 'number',
    );

    const cleanQuery = processedQuery.cleanSubjectQuery.toLowerCase();
    const cleanTokens = cleanQuery.split(' ').filter(Boolean);
    const explicitIntent = processedQuery.explicitLocationIntent?.toLowerCase() || null;

    const scored = candidates.map((candidate) => {
      const candidateName = candidate.name.toLowerCase();
      const candidateAddress = candidate.address.toLowerCase();
      const candidateCity = (candidate.city || '').toLowerCase();
      const candidateState = (candidate.state || '').toLowerCase();
      const fullCandidateText = `${candidateName} ${candidateAddress} ${candidateCity} ${candidateState}`;

      // 1. Text Relevance Score (0.0 to 1.0)
      let textScore = 0;
      if (candidateName === cleanQuery || fullCandidateText.includes(cleanQuery)) {
        textScore = 1.0;
      } else if (candidateName.startsWith(cleanQuery)) {
        textScore = 0.9;
      } else {
        // Token match ratio
        const matchingTokens = cleanTokens.filter((t) => fullCandidateText.includes(t));
        textScore = cleanTokens.length > 0 ? matchingTokens.length / cleanTokens.length : 0.5;
      }

      // 2. Geographic Distance Score (0.0 to 1.0) via Haversine
      let distanceMeters: number | undefined;
      let distanceKm: number | undefined;
      let geoScore = 0.5; // Neutral when GPS is unavailable

      if (hasUserGps && userLocation) {
        const d = calculateHaversineDistanceKm(
          userLocation.lat,
          userLocation.lng,
          candidate.latitude,
          candidate.longitude,
        );
        distanceKm = d;
        distanceMeters = Math.round(d * 1000);

        // Smooth decay curve: score = 1 / (1 + distanceKm / 20)
        // 2km -> 0.91, 10km -> 0.67, 50km -> 0.29, 1500km -> 0.013
        geoScore = 1 / (1 + d / 20);
      }

      // 3. Explicit Location Intent Score (0.0 to 1.0)
      let explicitScore = 0.5; // Neutral when no explicit location intent in query
      if (explicitIntent) {
        const matchesCity = candidateCity.includes(explicitIntent);
        const matchesState = candidateState.includes(explicitIntent);
        const matchesAddress = candidateAddress.includes(explicitIntent);

        if (matchesCity || matchesState || matchesAddress) {
          explicitScore = 1.0; // Strong match for explicit location intent!
        } else {
          explicitScore = 0.0; // Does not match user's explicit city constraint
        }
      }

      // 4. User History Score (0.0 to 1.0)
      const historyScore = candidate.isUserSaved ? 1.0 : 0.0;

      // 5. Popularity / Quality Score (0.0 to 1.0)
      const popularityScore = (candidate.popularity || 70) / 100;

      // Composite Weighted Score
      const totalScore =
        textScore * textWeight +
        geoScore * geoWeight +
        explicitScore * explicitWeight +
        historyScore * historyWeight +
        popularityScore * popularityWeight;

      const result: LocationSearchResult = {
        placeId: candidate.placeId,
        name: candidate.name,
        address: candidate.address,
        city: candidate.city,
        state: candidate.state,
        postalCode: candidate.postalCode,
        latitude: candidate.latitude,
        longitude: candidate.longitude,
        type: candidate.type,
        distanceMeters,
        distanceKm: distanceKm !== undefined ? parseFloat(distanceKm.toFixed(1)) : undefined,
        score: parseFloat(totalScore.toFixed(4)),
      };

      return { result, totalScore };
    });

    // Sort descending by totalScore
    scored.sort((a, b) => b.totalScore - a.totalScore);

    return scored.map((s) => s.result).slice(0, limit);
  }
}
