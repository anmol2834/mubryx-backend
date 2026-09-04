import { calculateHaversineDistanceKm } from './distance.util';

export { calculateHaversineDistanceKm };

const CITY_ALIASES: Record<string, string> = {
  ahmedabad: 'ahmedabad',
  ahmadabad: 'ahmedabad',
  amdavad: 'ahmedabad',
  bombay: 'mumbai',
  mumbai: 'mumbai',
  calcutta: 'kolkata',
  kolkata: 'kolkata',
  madras: 'chennai',
  chennai: 'chennai',
  bangalore: 'bengaluru',
  bengaluru: 'bengaluru',
  baroda: 'vadodara',
  vadodara: 'vadodara',
  gurgaon: 'gurugram',
  gurugram: 'gurugram',
  surat: 'surat',
  rajkot: 'rajkot',
  bhavnagar: 'bhavnagar',
  jamnagar: 'jamnagar',
  gandhinagar: 'gandhinagar',
  pune: 'pune',
  delhi: 'delhi',
  newdelhi: 'delhi',
  noida: 'noida',
  jaipur: 'jaipur',
  hyderabad: 'hyderabad',
};

/**
 * Normalizes city strings by removing special characters, lowercasing, and trimming.
 */
export function normalizeCity(city?: string | null): string {
  if (!city) return '';
  return city
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .trim();
}

/**
 * Maps known city aliases (e.g., 'Amdavad' -> 'ahmedabad', 'Bombay' -> 'mumbai').
 */
export function canonicalCity(rawCity?: string | null): string {
  const norm = normalizeCity(rawCity);
  return CITY_ALIASES[norm] || norm;
}

/**
 * Validates whether two city representations refer to the same administrative municipality.
 * Robust against variations like "Surat, Gujarat" vs "Surat", or "Sola, Ahmedabad" vs "Ahmedabad".
 */
export function isCityMatch(
  cityA?: string | null,
  cityB?: string | null,
): boolean {
  if (!cityA || !cityB) return false;

  const cA = canonicalCity(cityA);
  const cB = canonicalCity(cityB);

  // Exact canonical match
  if (cA && cB && cA === cB) return true;

  // Split into token words and canonicalize each
  const partsA = cityA
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map((p) => CITY_ALIASES[p] || p)
    .filter((p) => p.length >= 3);

  const partsB = cityB
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map((p) => CITY_ALIASES[p] || p)
    .filter((p) => p.length >= 3);

  // Check if any recognized city token overlaps
  return partsA.some((a) => partsB.includes(a));
}

/**
 * Validates state alignment when both are present.
 */
export function isStateMatch(
  stateA?: string | null,
  stateB?: string | null,
): boolean {
  if (!stateA || !stateB) return true; // If one is not specified, do not reject
  const normA = normalizeCity(stateA);
  const normB = normalizeCity(stateB);
  if (!normA || !normB) return true;
  return normA === normB || normA.includes(normB) || normB.includes(normA);
}

/**
 * Extracts a clean city name from address parts if city field was omitted or empty.
 */
export function extractCityFromAddress(address: {
  city?: string | null;
  completeAddress?: string | null;
  landmark?: string | null;
}): string | null {
  if (address.city && address.city.trim().length > 0) {
    return address.city.trim();
  }

  if (address.completeAddress) {
    const parts = address.completeAddress
      .split(/[,/\n]/)
      .map((p) => p.trim())
      .filter(Boolean);

    // Scan backwards from parts (city usually precedes state/country/pincode)
    for (let i = parts.length - 1; i >= 0; i--) {
      const token = parts[i].toLowerCase().replace(/[^a-z]/g, '');
      if (CITY_ALIASES[token]) {
        return parts[i];
      }
    }
  }

  if (address.landmark) {
    const token = address.landmark.toLowerCase().replace(/[^a-z]/g, '');
    if (CITY_ALIASES[token]) {
      return address.landmark.trim();
    }
  }

  return null;
}
