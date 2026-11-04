# Mubryx Performance, Load & Scalability Test Plan

## 1. Objectives & Metrics
Empirically determine the sustainable throughput, breaking point, and latency distribution of `Mubryx-Server` across:
- **Throughput**: Requests Per Second (RPS), Successful RPS, Business Operations/sec.
- **Latency**: P50, P90, P95, P99, and Maximum Latency.
- **Error Rates**: HTTP 4xx, 5xx, timeouts, socket resets.
- **System Utilization**: Node.js CPU %, Memory (RSS / Heap), Event Loop Lag.

## 2. Test Scenarios Matrix

| Scenario ID | Name | Concurrency / VUs | Workload Profile | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| `LOAD-001` | **Baseline** | 1 VU | Lightweight read (`/health`, `/catalog`) | Establish zero-contention baseline latency |
| `LOAD-002` | **Gradual Scale** | 10 -> 25 -> 50 -> 100 -> 250 -> 500 VUs | Stepwise load ramp over 60s | Find linear scaling limit and latency inflection point |
| `LOAD-003` | **1-Second Burst** | 100, 500, 1000 req/s | Sudden 1s impulse burst | Measure queuing, burst rejection, and connection backlog |
| `LOAD-004` | **Spike Surge** | 10 -> 300 VUs instantaneously | Sudden 30x traffic jump | Evaluate system survival, crash resistance, and recovery |
| `LOAD-005` | **Stress to Break** | Increasing concurrency until 5xx > 1% or P95 > 2000ms | Saturation workload | Identify the first component that fails |
| `LOAD-006` | **Soak Test** | 50 concurrent VUs for 10-15 minutes | Steady read/write workload | Monitor for memory leaks, socket leaks, and GC pressure |
| `LOAD-007` | **Recovery Test** | High load -> Immediate idle | Step down to 0 | Verify socket connection drain & memory reclamation |

