import { calculateHaversineDistanceKm } from '../src/common/utils/geo.util';

function benchmarkGeographicCalculations() {
  console.log('\n================================================================');
  console.log('⚡ MUBRYX 10,000 EVENTS & RADIUS DISCOVERY BENCHMARK');
  console.log('================================================================\n');

  const customerLat = 21.1702;
  const customerLng = 72.8311;
  const TOTAL_OPERATIONS = 10000;

  // Generate 10,000 mock candidate technician locations around customer (within and beyond 30 km)
  const candidates: Array<{ lat: number; lng: number }> = [];
  for (let i = 0; i < TOTAL_OPERATIONS; i++) {
    // Generate within ±1.0 degree
    const latOffset = (Math.random() - 0.5) * 1.0;
    const lngOffset = (Math.random() - 0.5) * 1.0;
    candidates.push({
      lat: customerLat + latOffset,
      lng: customerLng + lngOffset,
    });
  }

  // Bounding box prefilter parameters
  const deltaLat = 30.0 / 111.32;
  const radLat = (customerLat * Math.PI) / 180;
  const cosLat = Math.cos(radLat);
  const deltaLng = 30.0 / (111.32 * Math.abs(cosLat));

  const minLat = customerLat - deltaLat;
  const maxLat = customerLat + deltaLat;
  const minLng = customerLng - deltaLng;
  const maxLng = customerLng + deltaLng;

  console.log(`Starting benchmark of ${TOTAL_OPERATIONS.toLocaleString()} two-stage candidate evaluations...`);

  const latencies: number[] = [];
  const startTotal = process.hrtime.bigint();

  let acceptedCount = 0;
  let bboxFilteredCount = 0;
  let haversineFilteredCount = 0;

  for (let i = 0; i < TOTAL_OPERATIONS; i++) {
    const startOp = process.hrtime.bigint();
    const candidate = candidates[i];

    // Stage 1: Bounding-box prefilter
    if (
      candidate.lat < minLat ||
      candidate.lat > maxLat ||
      candidate.lng < minLng ||
      candidate.lng > maxLng
    ) {
      bboxFilteredCount++;
    } else {
      // Stage 2: Exact Haversine verification
      const dist = calculateHaversineDistanceKm(
        customerLat,
        customerLng,
        candidate.lat,
        candidate.lng,
      );

      if (dist <= 30.0) {
        acceptedCount++;
      } else {
        haversineFilteredCount++;
      }
    }

    const endOp = process.hrtime.bigint();
    latencies.push(Number(endOp - startOp) / 1000); // microseconds
  }

  const endTotal = process.hrtime.bigint();
  const totalDurationMs = Number(endTotal - startTotal) / 1000000;
  const opsPerSec = Math.round((TOTAL_OPERATIONS / totalDurationMs) * 1000);

  latencies.sort((a, b) => a - b);
  const p50 = latencies[Math.floor(latencies.length * 0.5)].toFixed(2);
  const p95 = latencies[Math.floor(latencies.length * 0.95)].toFixed(2);
  const p99 = latencies[Math.floor(latencies.length * 0.99)].toFixed(2);
  const min = latencies[0].toFixed(2);
  const max = latencies[latencies.length - 1].toFixed(2);

  console.log(`Results:`);
  console.log(`  Total Evaluated:       ${TOTAL_OPERATIONS.toLocaleString()} candidates`);
  console.log(`  Total Elapsed Time:    ${totalDurationMs.toFixed(2)} ms`);
  console.log(`  Throughput:            ${opsPerSec.toLocaleString()} operations/sec`);
  console.log(`  Stage 1 Bounding-Box Excluded: ${bboxFilteredCount.toLocaleString()} candidates`);
  console.log(`  Stage 2 Haversine Excluded:    ${haversineFilteredCount.toLocaleString()} candidates`);
  console.log(`  Within Exact 30km Radius:     ${acceptedCount.toLocaleString()} candidates`);
  console.log(`\nLatency Percentiles (Microseconds per evaluation):`);
  console.log(`  Min:  ${min} µs`);
  console.log(`  p50:  ${p50} µs (~0.00${p50} ms)`);
  console.log(`  p95:  ${p95} µs`);
  console.log(`  p99:  ${p99} µs`);
  console.log(`  Max:  ${max} µs`);

  if (opsPerSec > 10000) {
    console.log(`\n✅ High-capacity target exceeded: ${opsPerSec.toLocaleString()} ops/sec >> 10,000 ops/sec!`);
  }
}

benchmarkGeographicCalculations();
