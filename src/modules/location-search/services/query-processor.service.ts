import { Injectable } from '@nestjs/common';
import { ProcessedQuery } from '../interfaces/location-search.interface';

// Dynamic recognized cities and geographical entities in India (and major metros)
const RECOGNIZED_LOCATIONS = new Set<string>([
  'ahmedabad',
  'surat',
  'vadodara',
  'rajkot',
  'gandhinagar',
  'bhavnagar',
  'jamnagar',
  'mumbai',
  'pune',
  'nagpur',
  'nashik',
  'delhi',
  'new delhi',
  'noida',
  'gurugram',
  'gurgaon',
  'ghaziabad',
  'faridabad',
  'bengaluru',
  'bangalore',
  'chennai',
  'hyderabad',
  'secunderabad',
  'kolkata',
  'jaipur',
  'udaipur',
  'jodhpur',
  'indore',
  'bhopal',
  'lucknow',
  'kanpur',
  'varanasi',
  'patna',
  'chandigarh',
  'mohali',
  'panchkula',
  'kochi',
  'coimbatore',
  'madurai',
  'visakhapatnam',
  'vijayawada',
  'goa',
  'dehradun',
]);

@Injectable()
export class QueryProcessorService {
  /**
   * Normalizes raw user search input and extracts explicit location intent.
   */
  process(rawQuery: string): ProcessedQuery {
    if (!rawQuery) {
      return {
        rawQuery: '',
        normalizedQuery: '',
        cleanSubjectQuery: '',
        explicitLocationIntent: null,
        tokens: [],
      };
    }

    // 1. Normalize query: trim, lowercase, collapse multiple whitespaces, remove excessive punctuation
    const normalized = rawQuery
      .toLowerCase()
      .trim()
      .replace(/[^\w\s\d]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    const tokens = normalized.split(' ').filter(Boolean);

    // 2. Detect explicit location intent
    // Checks multi-word and single-word tokens from end of query first
    let explicitIntent: string | null = null;
    let cleanTokens = [...tokens];

    // Check 2-word combinations at the end (e.g., "new delhi")
    if (tokens.length >= 2) {
      const lastTwo = `${tokens[tokens.length - 2]} ${tokens[tokens.length - 1]}`;
      if (RECOGNIZED_LOCATIONS.has(lastTwo)) {
        explicitIntent = lastTwo;
        cleanTokens = tokens.slice(0, tokens.length - 2);
      }
    }

    // Check single-word location (e.g., "chennai", "ahmedabad", "mumbai")
    if (!explicitIntent && tokens.length >= 1) {
      const lastToken = tokens[tokens.length - 1];
      if (RECOGNIZED_LOCATIONS.has(lastToken)) {
        explicitIntent = lastToken;
        cleanTokens = tokens.slice(0, tokens.length - 1);
      } else {
        // Also check if any token matches a recognized location (e.g. "hotel in chennai near airport")
        const foundIdx = tokens.findIndex((t) => RECOGNIZED_LOCATIONS.has(t));
        if (foundIdx >= 0) {
          explicitIntent = tokens[foundIdx];
          cleanTokens = tokens.filter((_, idx) => idx !== foundIdx && tokens[idx] !== 'in' && tokens[idx] !== 'near');
        }
      }
    }

    const cleanSubjectQuery = cleanTokens.join(' ').trim() || normalized;

    return {
      rawQuery,
      normalizedQuery: normalized,
      cleanSubjectQuery,
      explicitLocationIntent: explicitIntent,
      tokens,
    };
  }
}
