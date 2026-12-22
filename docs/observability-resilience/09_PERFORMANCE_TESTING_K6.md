# 09 Performance testing with k6

## Safety

Run from external generator on explicitly allowlisted isolated staging/test targets. Require operator-provided test base URL, environment marker, target allowlist validation and identity check; refuse production hostnames, redirects to production/private unauthorized targets and missing test marker. Test accounts and synthetic data only. No real GitHub webhook, deployment side effect, external notifications, payment or secret. Limit request rate, VUs, duration and concurrency; explicit abort control, timeouts and cleanup. Do not commit credentials or raw payloads. CI default smoke only on local disposable service; larger jobs manually invoked, not nightly by default.

## Profiles (proposed)

| Profile    | Workload                                                             | Purpose                        |
| ---------- | -------------------------------------------------------------------- | ------------------------------ |
| Smoke      | 1-5 VUs, 1 min                                                       | contract and basic correctness |
| Load       | ramp 10->100 VUs, hold 10 min, ramp down                             | baseline milestone             |
| Scale      | separate runs 250 and then 500 VUs, hold 10 min                      | verify after previous pass     |
| Stress     | incremental bounded steps above verified baseline, max preauthorized | graceful degradation           |
| Spike      | bounded burst 10->verified milestone->10                             | recovery under sudden arrivals |
| Breakpoint | ramp until first guard breach or configured max                      | identify observed saturation   |
| Soak       | 30-60 min initial at safe sustained load                             | memory/queue/disk drift        |
| Regression | repeat identical baseline on candidate                               | compare controlled runs        |

Use representative workload profiles: static/public routes; dynamic authenticated test read endpoints; write scenario only if disposable/idempotent and cleanup verified. Tag low-cardinality route group, avoid real identifiers; keep control-plane admin and hosted app tests distinct. For arrival rate profiles record requested vs achieved RPS and dropped iterations; closed-loop VU tests can conceal overload. Include think time, realistic cache warm/cold and dataset. Verify checks beyond status (expected body/schema, authorized project, synthetic write result).

## Proposed pass guard

For representative dynamic read workload p95 <=500ms, p99 <=1000ms, HTTP failed <1%, checks >=99%, no unapproved side effects, no unbounded backlog or OOM/restarts, no generator saturation. Calibrate actual SLO by endpoint and baseline during audit. For stress/breakpoint, intentional failure is evidence, not a capacity pass. Abort on sustained excessive error/latency, memory pressure, disk guard, unintended target or loss of telemetry; hard-cap load even if telemetry missing. Cool down and verify recovery before next stage. k6 exit and thresholds plus service metrics determine result; document limitations.

## Reporting schema

reportId, run timestamps UTC, profile/version, target environment (sanitized), commit SHA, infra snapshot, generator specs, dataset/version, limits, actual VUs/RPS, p50/p95/p99, status and failed counts, bytes, iteration/check stats, host/project resource peaks, queue trend, coverage, thresholds/results, stop reason, recovery, baseline comparison, artifact checksum and expiry. Numeric metrics missing = null. Export sanitized machine-readable JSON and Markdown. Retain reports 365 days. Store summaries only in platform history, protect artifacts from path traversal. Do not synthesize results; sample fixtures marked synthetic.
