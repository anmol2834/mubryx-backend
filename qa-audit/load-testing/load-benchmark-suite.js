const autocannon = require('autocannon');
const jwt = require('jsonwebtoken');
const fs = require('fs');
require('dotenv').config();

const BASE_URL = 'http://127.0.0.1:3000/api/v1';
const JWT_SECRET = process.env.JWT_ACCESS_SECRET || '3f392c8968c1e51aa22fa02f66797990962f520556faf92d07f96aaf509b2124';

const token = jwt.sign(
  { sub: 'cmvs53hin002ofyo09qx67ame', role: 'TECHNICIAN', roles: ['TECHNICIAN', 'D2C_TECHNICIAN'] },
  JWT_SECRET,
  { expiresIn: '1h' }
);

async function runScenario(scenarioConfig) {
  return new Promise((resolve, reject) => {
    const memStart = process.memoryUsage();
    const cpuStart = process.cpuUsage();

    const instance = autocannon({
      url: scenarioConfig.url,
      connections: scenarioConfig.connections || 10,
      duration: scenarioConfig.duration || 10,
      amount: scenarioConfig.amount,
      overallRate: scenarioConfig.overallRate,
      method: scenarioConfig.method || 'GET',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...(scenarioConfig.headers || {})
      },
      body: scenarioConfig.body ? JSON.stringify(scenarioConfig.body) : undefined,
    }, (err, result) => {
      if (err) return reject(err);

      const memEnd = process.memoryUsage();
      const cpuEnd = process.cpuUsage(cpuStart);

      const summary = {
        name: scenarioConfig.name,
        connections: scenarioConfig.connections,
        durationSeconds: result.duration,
        totalRequests: result.requests.total,
        rpsAverage: Math.round(result.requests.average),
        throughputBytesSec: Math.round(result.throughput.average),
        p50LatencyMs: result.latency.p50,
        p90LatencyMs: result.latency.p90,
        p95LatencyMs: result.latency.p95,
        p99LatencyMs: result.latency.p99,
        maxLatencyMs: result.latency.max,
        non2xxResponses: result.non2xx,
        errors: result.errors,
        timeouts: result.timeouts,
        errorRatePercent: Number(((result.non2xx + result.errors + result.timeouts) / (result.requests.total || 1) * 100).toFixed(2)),
        rssMemoryMb: Math.round(memEnd.rss / 1024 / 1024),
        heapUsedMb: Math.round(memEnd.heapUsed / 1024 / 1024)
      };

      console.log(`\n======================================================`);
      console.log(`SCENARIO: ${summary.name}`);
      console.log(`- Connections / VUs: ${summary.connections}`);
      console.log(`- Average RPS: ${summary.rpsAverage} req/sec`);
      console.log(`- Latency (P50/P95/P99): ${summary.p50LatencyMs}ms / ${summary.p95LatencyMs}ms / ${summary.p99LatencyMs}ms`);
      console.log(`- Max Latency: ${summary.maxLatencyMs}ms`);
      console.log(`- Total Requests: ${summary.totalRequests}`);
      console.log(`- Non-2xx: ${summary.non2xxResponses} | Errors: ${summary.errors} | Timeouts: ${summary.timeouts}`);
      console.log(`- Error Rate: ${summary.errorRatePercent}%`);
      console.log(`======================================================\n`);

      resolve(summary);
    });

    autocannon.track(instance, { renderProgressBar: false });
  });
}

async function main() {
  const benchmarkResults = [];

  console.log('Starting Production Load & Performance Benchmark Suite...');

  // 1. BASELINE TEST (1 VU, 10s)
  const baseline = await runScenario({
    name: 'Test 1: Baseline Single User (1 VU)',
    url: `${BASE_URL}/health`,
    connections: 1,
    duration: 10
  });
  benchmarkResults.push(baseline);

  // 2. GRADUAL LOAD TEST (Lightweight API /health)
  for (const vu of [10, 25, 50, 100, 250]) {
    const step = await runScenario({
      name: `Test 2: Gradual Load (${vu} VUs)`,
      url: `${BASE_URL}/health`,
      connections: vu,
      duration: 10
    });
    benchmarkResults.push(step);
  }

  // 3. DATABASE-BACKED API GRADUAL LOAD (GET /d2c/jobs?tab=today)
  for (const vu of [10, 25, 50, 100]) {
    const dbStep = await runScenario({
      name: `Test 2b: Database Read (${vu} VUs)`,
      url: `${BASE_URL}/d2c/jobs?tab=today`,
      connections: vu,
      duration: 10
    });
    benchmarkResults.push(dbStep);
  }

  // 4. ONE-SECOND BURST TEST (100, 500, 1000 requests)
  for (const burst of [100, 500, 1000]) {
    const burstStep = await runScenario({
      name: `Test 3: 1-Second Burst (${burst} reqs)`,
      url: `${BASE_URL}/health`,
      connections: 50,
      amount: burst
    });
    benchmarkResults.push(burstStep);
  }

  // 5. SPIKE TEST (Instant jump from 10 to 300 VUs)
  const spike = await runScenario({
    name: 'Test 4: Spike Surge (300 VUs)',
    url: `${BASE_URL}/health`,
    connections: 300,
    duration: 10
  });
  benchmarkResults.push(spike);

  // 6. STRESS TEST TO SATURATION (500 VUs on DB endpoint)
  const stress = await runScenario({
    name: 'Test 5: Stress to Limit (250 VUs on DB Endpoint)',
    url: `${BASE_URL}/d2c/jobs?tab=today`,
    connections: 250,
    duration: 10
  });
  benchmarkResults.push(stress);

  // 7. RECOVERY TEST (1 VU immediately following stress)
  const recovery = await runScenario({
    name: 'Test 7: Post-Stress Recovery Test (1 VU)',
    url: `${BASE_URL}/health`,
    connections: 1,
    duration: 10
  });
  benchmarkResults.push(recovery);

  fs.writeFileSync(
    'C:/app/Mubryx-Server/qa-audit/results/performance-results.json',
    JSON.stringify(benchmarkResults, null, 2),
    'utf8'
  );
  console.log('All performance benchmarks completed. Results written to qa-audit/results/performance-results.json');
}

main().catch(console.error);

