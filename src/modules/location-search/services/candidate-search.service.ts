import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  LocationCandidate,
  ProcessedQuery,
} from '../interfaces/location-search.interface';
import { LOCATION_SEARCH_CONSTANTS } from '../location-search.constants';

// Seed representative high-quality POIs, PGs, and residential/commercial centers
// Coordinates aligned with real-world Google Maps entities
const SEED_PLACES: LocationCandidate[] = [
  {
    placeId: 'poi_joy_living_2_ahmedabad',
    name: 'Joy Living 2 Boys Hostel',
    address: '238, CHAMUNDA NAGAR, E.CO.OFFICE, B/H-A, Sundar Nagar, Naranpura, Ahmedabad, Gujarat 380013',
    city: 'Ahmedabad',
    state: 'Gujarat',
    postalCode: '380013',
    country: 'India',
    latitude: 23.0525467,
    longitude: 72.549965,
    type: 'hostel',
    popularity: 95,
    quality: 98,
  },
  {
    placeId: 'poi_joy_living_2_chennai',
    name: 'The Joy Living 2',
    address: 'OMR Road, Sholinganallur, Chennai, Tamil Nadu',
    city: 'Chennai',
    state: 'Tamil Nadu',
    postalCode: '600119',
    country: 'India',
    latitude: 12.901,
    longitude: 80.2279,
    type: 'pg',
    popularity: 88,
    quality: 90,
  },
  {
    placeId: 'poi_joy_living_1_ahmedabad',
    name: 'The Joy Living 1',
    address: 'Opposite HL College, Navrangpura, Ahmedabad, Gujarat',
    city: 'Ahmedabad',
    state: 'Gujarat',
    postalCode: '380009',
    country: 'India',
    latitude: 23.0365,
    longitude: 72.5611,
    type: 'pg',
    popularity: 85,
    quality: 89,
  },
  {
    placeId: 'poi_joy_living_pune',
    name: 'Joy Living Executive Hostel',
    address: 'Symbiosis Road, Viman Nagar, Pune, Maharashtra',
    city: 'Pune',
    state: 'Maharashtra',
    postalCode: '411014',
    country: 'India',
    latitude: 18.5679,
    longitude: 73.9143,
    type: 'hostel',
    popularity: 80,
    quality: 85,
  },
  {
    placeId: 'poi_joy_living_bengaluru',
    name: 'Joy Living Serviced Residences',
    address: 'ITPB Main Road, Whitefield, Bengaluru, Karnataka',
    city: 'Bengaluru',
    state: 'Karnataka',
    postalCode: '560066',
    country: 'India',
    latitude: 12.9698,
    longitude: 77.75,
    type: 'apartment',
    popularity: 82,
    quality: 88,
  },
  {
    placeId: 'poi_iscon_mega_mall_ahmedabad',
    name: 'Iscon Mega Mall',
    address: 'Sarkhej - Gandhinagar Highway, Bodakdev, Ahmedabad, Gujarat',
    city: 'Ahmedabad',
    state: 'Gujarat',
    postalCode: '380054',
    country: 'India',
    latitude: 23.0312,
    longitude: 72.5074,
    type: 'commercial',
    popularity: 95,
    quality: 94,
  },
  {
    placeId: 'poi_phoenix_marketcity_chennai',
    name: 'Phoenix Marketcity Chennai',
    address: 'Velachery Road, Indira Gandhi Nagar, Velachery, Chennai, Tamil Nadu',
    city: 'Chennai',
    state: 'Tamil Nadu',
    postalCode: '600042',
    country: 'India',
    latitude: 12.9915,
    longitude: 80.217,
    type: 'commercial',
    popularity: 96,
    quality: 95,
  },
];

@Injectable()
export class CandidateSearchService {
  private readonly logger = new Logger(CandidateSearchService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  /**
   * Retrieves candidate set across local seed places, saved user addresses, and geocoding providers.
   */
  async searchCandidates(
    processedQuery: ProcessedQuery,
    userId?: string,
    biasLocation?: { lat: number; lng: number },
  ): Promise<LocationCandidate[]> {
    const candidateLimit = this.config.get<number>(
      LOCATION_SEARCH_CONSTANTS.CANDIDATE_LIMIT_KEY,
      LOCATION_SEARCH_CONSTANTS.DEFAULT_CANDIDATE_LIMIT,
    );

    const candidatesMap = new Map<string, LocationCandidate>();

    // 1. Match from Local Seed POIs
    const queryTokens = processedQuery.tokens;
    const cleanTokens = processedQuery.cleanSubjectQuery
      .split(' ')
      .filter(Boolean);

    for (const place of SEED_PLACES) {
      const placeText =
        `${place.name} ${place.address} ${place.city || ''} ${place.state || ''}`.toLowerCase();
      // Match if clean tokens or query tokens match place name/address
      const matchesClean = cleanTokens.some(
        (t) => t.length > 1 && placeText.includes(t),
      );
      const matchesQuery = queryTokens.some(
        (t) => t.length > 1 && placeText.includes(t),
      );

      if (matchesClean || matchesQuery) {
        candidatesMap.set(place.placeId, place);
      }
    }

    // 2. Match from Saved Customer Addresses in PostgreSQL
    try {
      if (userId) {
        const userAddresses = await this.prisma.customerAddress.findMany({
          where: {
            customerId: userId,
            latitude: { not: null },
            longitude: { not: null },
          },
          take: 20,
        });

        for (const addr of userAddresses) {
          if (addr.latitude && addr.longitude) {
            candidatesMap.set(`user_addr_${addr.id}`, {
              placeId: `user_addr_${addr.id}`,
              name: addr.landmark || addr.label || 'Saved Address',
              address: addr.completeAddress,
              city: addr.city || undefined,
              state: addr.state || undefined,
              postalCode: addr.postalCode || undefined,
              latitude: addr.latitude,
              longitude: addr.longitude,
              type: 'apartment',
              popularity: 70,
              quality: 85,
              isUserSaved: true,
            });
          }
        }
      }
    } catch (err: any) {
      this.logger.warn(
        `Failed to retrieve customer saved addresses for candidate search: ${err?.message}`,
      );
    }

    // 3. Query External Geocoding & Places Providers (Google Places API primary, Nominatim fallback)
    if (processedQuery.normalizedQuery.length >= 2) {
      try {
        const externalCandidates = await this.fetchExternalCandidates(
          processedQuery.rawQuery,
          biasLocation,
        );
        for (const ext of externalCandidates) {
          if (!candidatesMap.has(ext.placeId)) {
            candidatesMap.set(ext.placeId, ext);
          }
        }
      } catch (extErr: any) {
        this.logger.warn(
          `External candidate retrieval error: ${extErr?.message}`,
        );
      }
    }

    return Array.from(candidatesMap.values()).slice(0, candidateLimit);
  }

  private async fetchExternalCandidates(
    query: string,
    biasLocation?: { lat: number; lng: number },
  ): Promise<LocationCandidate[]> {
    const googleApiKey = this.config.get<string>('GOOGLE_PLACES_API_KEY');

    // 1. Primary: Google Places API (New v1) Autocomplete
    if (googleApiKey) {
      try {
        const requestBody: any = {
          input: query,
          includedRegionCodes: ['in'],
        };

        if (biasLocation && typeof biasLocation.lat === 'number' && typeof biasLocation.lng === 'number') {
          requestBody.locationBias = {
            circle: {
              center: {
                latitude: biasLocation.lat,
                longitude: biasLocation.lng,
              },
              radius: 50000.0,
            },
          };
        }

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 4000);

        const autoRes = await fetch('https://places.googleapis.com/v1/places:autocomplete', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Goog-Api-Key': googleApiKey,
          },
          body: JSON.stringify(requestBody),
          signal: controller.signal,
        });
        clearTimeout(timeout);

        if (autoRes.ok) {
          const autoData = await autoRes.json();
          const suggestions = autoData.suggestions || [];

          if (suggestions.length > 0) {
            // Resolve exact coordinates for top suggestions in parallel with timeout
            const resolvedCandidates = await Promise.all(
              suggestions.slice(0, 5).map(async (s: any) => {
                const p = s.placePrediction;
                const placeId = p.placeId || (p.place ? p.place.replace('places/', '') : '');
                if (!placeId) return null;

                try {
                  const detController = new AbortController();
                  const detTimeout = setTimeout(() => detController.abort(), 3000);

                  const detRes = await fetch(
                    `https://places.googleapis.com/v1/places/${encodeURIComponent(
                      placeId,
                    )}?fields=id,displayName,formattedAddress,location,addressComponents`,
                    {
                      headers: { 'X-Goog-Api-Key': googleApiKey },
                      signal: detController.signal,
                    },
                  );
                  clearTimeout(detTimeout);

                  if (detRes.ok) {
                    const d = await detRes.json();
                    if (d && d.location?.latitude && d.location?.longitude) {
                      const comps = d.addressComponents || [];
                      const getComp = (type: string) => {
                        const found = comps.find((c: any) => c.types?.includes(type));
                        return found?.longText || found?.shortText || '';
                      };

                      const city =
                        getComp('locality') ||
                        getComp('administrative_area_level_3') ||
                        getComp('sublocality_level_1') ||
                        '';
                      const state = getComp('administrative_area_level_1') || '';
                      const postalCode = getComp('postal_code') || '';
                      const name = d.displayName?.text || p.structuredFormat?.mainText?.text || query;
                      const address = d.formattedAddress || p.text?.text || '';

                      return {
                        placeId,
                        name,
                        address,
                        city: city || undefined,
                        state: state || undefined,
                        postalCode: postalCode || undefined,
                        country: 'India',
                        latitude: d.location.latitude,
                        longitude: d.location.longitude,
                        type: 'poi' as const,
                        popularity: 90,
                        quality: 95,
                      };
                    }
                  }
                } catch {
                  // Fall through to prediction format if details timeout
                }

                // If details resolution failed or timed out, return prediction metadata
                return {
                  placeId,
                  name: p.structuredFormat?.mainText?.text || query,
                  address: p.text?.text || `${p.structuredFormat?.mainText?.text || ''}, ${p.structuredFormat?.secondaryText?.text || ''}`,
                  city: biasLocation ? undefined : undefined,
                  state: undefined,
                  postalCode: undefined,
                  country: 'India',
                  latitude: biasLocation?.lat || 23.0225,
                  longitude: biasLocation?.lng || 72.5714,
                  type: 'poi' as const,
                  popularity: 80,
                  quality: 85,
                };
              }),
            );

            const filtered = resolvedCandidates.filter(Boolean) as LocationCandidate[];
            if (filtered.length > 0) return filtered;
          }
        }
      } catch (googleErr: any) {
        this.logger.warn(`Google Places candidate search error: ${googleErr?.message}`);
      }
    }

    // 2. Secondary Fallback: Nominatim OpenStreetMap
    const searchUrl = `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(
      query,
    )}&countrycodes=in&addressdetails=1&limit=15`;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3500);

    try {
      const res = await fetch(searchUrl, {
        headers: { 'User-Agent': 'Mubryx-Backend/1.0' },
        signal: controller.signal,
      });
      clearTimeout(timeout);

      if (!res.ok) return [];
      const data = await res.json();
      if (!Array.isArray(data)) return [];

      return data.map((item: any) => {
        const addr = item.address || {};
        const name =
          item.name ||
          addr.road ||
          addr.suburb ||
          addr.city ||
          item.display_name.split(',')[0];
        const city =
          addr.city || addr.town || addr.village || addr.county || '';
        const state = addr.state || '';
        const postalCode = addr.postcode || '';

        return {
          placeId: `nom_${item.place_id}`,
          name,
          address: item.display_name,
          city,
          state,
          postalCode,
          country: addr.country || 'India',
          latitude: parseFloat(item.lat),
          longitude: parseFloat(item.lon),
          type: 'poi' as const,
          popularity: 60,
          quality: 80,
        };
      });
    } catch {
      clearTimeout(timeout);
      return [];
    }
  }

  /**
   * Retrieves full candidate details directly by its unique place ID.
   * Checks SEED_PLACES first, then customer saved addresses, then Google Places Details API, then Nominatim OSM.
   */
  async getPlaceById(
    placeId: string,
    userId?: string,
  ): Promise<LocationCandidate | null> {
    if (!placeId) return null;

    // 1. Direct Seed Places match
    const seed = SEED_PLACES.find((p) => p.placeId === placeId);
    if (seed) return seed;

    // 2. Saved Address match (user_addr_<id>)
    if (placeId.startsWith('user_addr_')) {
      const addressId = placeId.replace('user_addr_', '');
      try {
        const addr = await this.prisma.customerAddress.findUnique({
          where: { id: addressId },
        });
        if (addr && addr.latitude && addr.longitude) {
          return {
            placeId,
            name: addr.landmark || addr.label || 'Saved Address',
            address: addr.completeAddress,
            city: addr.city || undefined,
            state: addr.state || undefined,
            postalCode: addr.postalCode || undefined,
            latitude: addr.latitude,
            longitude: addr.longitude,
            type: 'apartment',
            popularity: 70,
            quality: 85,
            isUserSaved: true,
          };
        }
      } catch (err: any) {
        this.logger.warn(`Failed to resolve saved address by ID ${addressId}: ${err?.message}`);
      }
    }

    // 3. Google Places Details API (for Google Place IDs)
    const googleApiKey = this.config.get<string>('GOOGLE_PLACES_API_KEY');
    if (googleApiKey && !placeId.startsWith('nom_') && !placeId.startsWith('user_addr_')) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 4000);

        const url = `https://places.googleapis.com/v1/places/${encodeURIComponent(
          placeId,
        )}?fields=id,displayName,formattedAddress,location,addressComponents`;

        const res = await fetch(url, {
          headers: { 'X-Goog-Api-Key': googleApiKey },
          signal: controller.signal,
        });
        clearTimeout(timeout);

        if (res.ok) {
          const d = await res.json();
          if (d && d.location?.latitude && d.location?.longitude) {
            const comps = d.addressComponents || [];
            const getComp = (type: string) => {
              const found = comps.find((c: any) => c.types?.includes(type));
              return found?.longText || found?.shortText || '';
            };

            const city =
              getComp('locality') ||
              getComp('administrative_area_level_3') ||
              getComp('sublocality_level_1') ||
              '';
            const state = getComp('administrative_area_level_1') || '';
            const postalCode = getComp('postal_code') || '';
            const name = d.displayName?.text || 'Location';
            const formattedAddress = d.formattedAddress || name;

            return {
              placeId,
              name,
              address: formattedAddress,
              city: city || undefined,
              state: state || undefined,
              postalCode: postalCode || undefined,
              country: 'India',
              latitude: d.location.latitude,
              longitude: d.location.longitude,
              type: 'poi',
              popularity: 95,
              quality: 98,
            };
          }
        }
      } catch (gErr: any) {
        this.logger.warn(`Failed to resolve Google Place ID ${placeId}: ${gErr?.message}`);
      }
    }

    // 4. Nominatim OSM match (nom_<osm_place_id>)
    if (placeId.startsWith('nom_')) {
      const osmPlaceId = placeId.replace('nom_', '');
      try {
        const lookupUrl = `https://nominatim.openstreetmap.org/details?format=json&place_id=${encodeURIComponent(
          osmPlaceId,
        )}&addressdetails=1`;
        const res = await fetch(lookupUrl, {
          headers: { 'User-Agent': 'Mubryx-Backend/1.0' },
        });
        if (res.ok) {
          const item = await res.json();
          if (item && item.geometry && item.geometry.coordinates) {
            const [lon, lat] = item.geometry.coordinates;
            const addr = item.address || {};
            const name =
              item.localname ||
              item.names?.name ||
              addr.road ||
              addr.suburb ||
              item.calculated_postcode ||
              'Location';
            return {
              placeId,
              name,
              address: item.addresstype ? `${name}, ${item.country_code || 'India'}` : name,
              city: addr.city || addr.town || addr.village || undefined,
              state: addr.state || undefined,
              postalCode: item.calculated_postcode || addr.postcode || undefined,
              country: 'India',
              latitude: lat,
              longitude: lon,
              type: 'poi',
              popularity: 60,
              quality: 80,
            };
          }
        }
      } catch (osmErr: any) {
        this.logger.warn(`Failed to resolve OSM place ID ${osmPlaceId}: ${osmErr?.message}`);
      }
    }

    return null;
  }
}

