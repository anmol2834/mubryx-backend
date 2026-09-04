export type PlaceType =
  | 'pg'
  | 'hostel'
  | 'apartment'
  | 'commercial'
  | 'locality'
  | 'landmark'
  | 'poi';

export interface LocationCandidate {
  placeId: string;
  name: string;
  address: string;
  city?: string;
  state?: string;
  postalCode?: string;
  country?: string;
  latitude: number;
  longitude: number;
  type: PlaceType;
  popularity?: number;
  quality?: number;
  isUserSaved?: boolean;
}

export interface ProcessedQuery {
  rawQuery: string;
  normalizedQuery: string;
  cleanSubjectQuery: string;
  explicitLocationIntent: string | null;
  tokens: string[];
}

export interface LocationSearchResult {
  placeId: string;
  name: string;
  address: string;
  city?: string;
  state?: string;
  postalCode?: string;
  latitude: number;
  longitude: number;
  type: PlaceType;
  distanceMeters?: number;
  distanceKm?: number;
  score?: number;
}

export interface SearchGatewayResponse {
  query: string;
  totalCandidates: number;
  results: LocationSearchResult[];
  fromCache?: boolean;
  userContextApplied?: {
    hasGps: boolean;
    explicitIntent: string | null;
  };
}
