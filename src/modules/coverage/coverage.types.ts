export enum CoverageChannel {
  RETAIL = 'RETAIL',
  D2C = 'D2C',
}

export enum CityDirectoryStatus {
  ACTIVE = 'ACTIVE',
  PAUSED = 'PAUSED',
  INACTIVE = 'INACTIVE',
}

export enum CoveragePolicyStatus {
  DRAFT = 'DRAFT',
  PUBLISHED = 'PUBLISHED',
  SUPERSEDED = 'SUPERSEDED',
  ARCHIVED = 'ARCHIVED',
}

export enum RuleStatus {
  ENABLED = 'ENABLED',
  PAUSED = 'PAUSED',
  DISABLED = 'DISABLED',
}

export enum ServiceabilityStatus {
  AVAILABLE = 'AVAILABLE',
  UNAVAILABLE = 'UNAVAILABLE',
  NEEDS_ADDRESS_CONFIRMATION = 'NEEDS_ADDRESS_CONFIRMATION',
  TEMPORARILY_UNVERIFIABLE = 'TEMPORARILY_UNVERIFIABLE',
}

export enum CoverageResolutionProvenance {
  POSTAL_EXACT = 'POSTAL_EXACT',
  POLYGON_BOUNDARY = 'POLYGON_BOUNDARY',
  REVERSE_GEOCODE_CORROBORATED = 'REVERSE_GEOCODE_CORROBORATED',
  FALLBACK_PIN_STRING = 'FALLBACK_PIN_STRING',
  MANUAL_OVERRIDE = 'MANUAL_OVERRIDE',
}

export interface ServiceabilityCheckInput {
  channel?: CoverageChannel;
  type: 'POINT' | 'PLACE' | 'PIN_PREVIEW' | 'OWNED_ADDRESS';
  latitude?: number;
  longitude?: number;
  accuracyMeters?: number;
  postalCode?: string;
  placeId?: string;
  addressId?: string;
  locality?: string;
  city?: string;
  state?: string;
  customerId?: string;
}

export interface ServiceabilityCheckResult {
  status: ServiceabilityStatus;
  channel: CoverageChannel;
  policyVersion: number;
  revisionId: string;
  postalCode?: string;
  locality?: string;
  city?: {
    id: string;
    name: string;
    slug: string;
    state: string;
    status: CityDirectoryStatus;
  };
  pinRule?: {
    status: RuleStatus;
    leadTimeHours: number;
    localityLabels: string[];
    postalDistrict?: string;
  };
  resolutionProvenance: CoverageResolutionProvenance;
  schedulingAvailable: boolean;
  reasons: string[];
  userMessage: string;
}

export interface PinCoverageEvaluation {
  isServiceable: boolean;
  status: ServiceabilityStatus;
  channel: CoverageChannel;
  policyVersion: number;
  revisionId: string;
  cityId?: string;
  cityName?: string;
  cityStatus?: CityDirectoryStatus;
  postalCode: string;
  pinStatus?: RuleStatus;
  leadTimeHours?: number;
  reason?: string;
}
