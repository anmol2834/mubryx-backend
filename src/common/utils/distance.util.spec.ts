import { calculateHaversineDistanceKm } from './distance.util';

describe('calculateHaversineDistanceKm - Geospatial Boundary & Edge Cases', () => {
  // Reference point: Ahmedabad Centre (23.0225, 72.5714)
  const originLat = 23.0225;
  const originLng = 72.5714;

  it('should return 0 km for identical coordinates', () => {
    const dist = calculateHaversineDistanceKm(originLat, originLng, originLat, originLng);
    expect(dist).toBe(0);
  });

  it('should calculate accurate distance for 5 km offset', () => {
    // ~5 km north: 1 deg lat ~ 111.045 km -> 5 km is ~0.04502 deg
    const targetLat = originLat + 0.04502;
    const dist = calculateHaversineDistanceKm(originLat, originLng, targetLat, originLng);
    expect(dist).toBeGreaterThanOrEqual(4.99);
    expect(dist).toBeLessThanOrEqual(5.02);
  });

  it('should calculate accurate distance for 8 km offset', () => {
    // ~8 km north: 8 / 111.045 ~ 0.07204 deg
    const targetLat = originLat + 0.07204;
    const dist = calculateHaversineDistanceKm(originLat, originLng, targetLat, originLng);
    expect(dist).toBeGreaterThanOrEqual(7.98);
    expect(dist).toBeLessThanOrEqual(8.03);
  });

  it('should calculate accurate distance for 24.9 km offset (within boundary)', () => {
    // 24.9 / 111.045 ~ 0.22423 deg
    const targetLat = originLat + 0.22423;
    const dist = calculateHaversineDistanceKm(originLat, originLng, targetLat, originLng);
    expect(dist).toBeLessThan(25.0);
    expect(dist).toBeGreaterThan(24.8);
  });

  it('should calculate accurate distance for 25.1 km offset (outside boundary)', () => {
    // 25.1 / 111.045 ~ 0.22603 deg
    const targetLat = originLat + 0.22603;
    const dist = calculateHaversineDistanceKm(originLat, originLng, targetLat, originLng);
    expect(dist).toBeGreaterThan(25.0);
  });

  it('should calculate accurate distance for 30 km offset (outside boundary)', () => {
    // 30 / 111.045 ~ 0.27016 deg
    const targetLat = originLat + 0.27016;
    const dist = calculateHaversineDistanceKm(originLat, originLng, targetLat, originLng);
    expect(dist).toBeGreaterThan(29.8);
    expect(dist).toBeLessThan(30.2);
  });

  it('should return Infinity when (0,0) coordinates are supplied', () => {
    expect(calculateHaversineDistanceKm(0, 0, originLat, originLng)).toBe(Infinity);
    expect(calculateHaversineDistanceKm(originLat, originLng, 0, 0)).toBe(Infinity);
    expect(calculateHaversineDistanceKm(0, 0, 0, 0)).toBe(Infinity);
  });

  it('should return Infinity when null or undefined coordinates are supplied', () => {
    expect(calculateHaversineDistanceKm(null as any, originLng, originLat, originLng)).toBe(Infinity);
    expect(calculateHaversineDistanceKm(originLat, undefined as any, originLat, originLng)).toBe(Infinity);
    expect(calculateHaversineDistanceKm(NaN, originLng, originLat, originLng)).toBe(Infinity);
  });

  it('should return Infinity when out-of-range coordinates are supplied', () => {
    // Latitude must be [-90, 90]
    expect(calculateHaversineDistanceKm(91, originLng, originLat, originLng)).toBe(Infinity);
    expect(calculateHaversineDistanceKm(-91, originLng, originLat, originLng)).toBe(Infinity);
    // Longitude must be [-180, 180]
    expect(calculateHaversineDistanceKm(originLat, 181, originLat, originLng)).toBe(Infinity);
    expect(calculateHaversineDistanceKm(originLat, -181, originLat, originLng)).toBe(Infinity);
  });

  it('should safely exclude swapped coordinates from false nearby match', () => {
    // Swapping lat & lng (72.5714, 23.0225) moves coordinate to Central Asia (Kazakhstan / China border)
    const dist = calculateHaversineDistanceKm(originLat, originLng, originLng, originLat);
    expect(dist).toBeGreaterThan(5000); // Thousands of km away!
    expect(dist <= 25.0).toBe(false);
  });
});
