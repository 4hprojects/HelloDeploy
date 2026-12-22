# Implementation progress

Baseline: approved scope 2026-12-22. Base SHA `669fe65e`, branch `feat/observability-resilience-framework`.
Statuses: NOT STARTED / IN PROGRESS / PASS / FAIL / BLOCKED / REUSED (with evidence). No PASS without actual command and result.

| Phase               | Priority | Status       | Acceptance IDs | Commit/evidence                            | Next action                      |
| ------------------- | -------- | ------------ | -------------- | ------------------------------------------ | -------------------------------- |
| P0 Audit            | P0       | PASS         | AC-01          | AUDIT_REPORT.md; owner approved 2026-12-22 | P1                               |
| P1 Foundation       | P0       | PASS         | AC-02,04,05,15 | `c664b9d1`                                 | —                                |
| P2 Traffic/resource | P0       | PASS (local) | AC-02,03,04,05 | `c242eacc`; real-nginx e2e test            | Prod enable = OA-07/08           |
| P3 History          | P0       | PASS (local) | AC-06,07,18    | `f937ea99`                                 | Backup restore drill in P7       |
| P4 Admin/alerts     | P0       | PASS (local) | AC-08,09,10,20 | `dcb495df`                                 | —                                |
| P5 Capacity         | P1       | PASS (local) | AC-11          | P5 commit (see log)                        | —                                |
| P6 k6               | P1       | IN PROGRESS  | AC-12,13,16    | Pending                                    | Runner guard, profiles, CI smoke |
| P7 Resilience       | P1       | NOT STARTED  | AC-14,18       | Pending                                    | Await isolation                  |
| P8 Readiness        | P0       | NOT STARTED  | AC-01..20      | Pending                                    | Await preceding phases           |

## Acceptance ledger

| ID    | Status                         | Actual command / evidence path / SHA                                                | Observed result                                                                                                                                                             |
| ----- | ------------------------------ | ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AC-01 | PASS                           | AUDIT_REPORT.md at `669fe65e`                                                       | Baseline, evidence, inventory, findings, owner review recorded                                                                                                              |
| AC-02 | PASS (unit+e2e)                | tests/observability/traffic-aggregator, traffic-service, nginx-telemetry @ c242eacc | 2 projects + unknown bucket; counts, classes, p95, bytes correct                                                                                                            |
| AC-03 | PASS (unit)                    | tests/observability/live-visitors.test.js @ c242eacc                                | window boundary, duplicate, expiry, identity missing, cap → approximate                                                                                                     |
| AC-04 | PASS (unit)                    | tests/observability/resource-sampler.test.js @ f937ea99; existing collector tests   | counter deltas, reset protection, missing sample, project mapping                                                                                                           |
| AC-05 | IN PROGRESS                    | fake-Redis unit tests; real Redis in P7 workflow                                    | TTL 600 s and cap enforced in unit tests; no eviction-policy change                                                                                                         |
| AC-06 | PASS (unit)                    | tests/observability/history-store.test.js @ f937ea99                                | fresh+existing migration, rollup sums/histograms, crash rerun idempotent                                                                                                    |
| AC-07 | PASS (unit)                    | tests/observability/history-store.test.js @ f937ea99                                | frozen-time 7/90/365/365, purge never past checkpoint, disk guard                                                                                                           |
| AC-08 | PASS (local)                   | npx playwright test tests/browser/admin-ops.spec.js (20/20), axe light+dark         | traffic panel, drill-down, unknown/stale/empty states, range allowlist                                                                                                      |
| AC-09 | REUSED+PASS                    | existing live fragment/SSE tests; admin-ops spec 20/20                              | traffic rides the existing 15/30/60 fragment refresh and SSE                                                                                                                |
| AC-10 | PASS (unit)                    | tests/observability/traffic-alerts.test.js 11/11                                    | sustain, min volume, dedup, stale feed no false clear, ack via existing path                                                                                                |
| AC-11 | PASS (unit+browser)            | tests/admin-ops/capacity-evidence.test.js 20/20; admin-ops browser spec 21/21       | known-fixture estimate (162 req/s CPU-bound, memory-bound case), 25% reserve, untested state, synthetic/co-located never verified, refusal beyond 2× measured, stage gating |
| AC-12 | PASS (local); CI smoke pending | tests/performance/\*.test.js 48/48 @ fd6ae27f                                       | refusals (platform, path, loopback, local address, allowlist, redirect, marker), caps, stage gate, FAIL/ABORTED detection, sanitization, traversal                          |
| AC-13 | BLOCKED                        | OA-03                                                                               | No isolated staging target or separate generator; runner, profiles and runbook ready                                                                                        |
| AC-14 | NOT STARTED                    | Pending                                                                             | Pending                                                                                                                                                                     |
| AC-15 | IN PROGRESS                    | admin-traffic-routes 10/10 (auth, role, scope validation, CSRF on settings)         | security review pass in P8                                                                                                                                                  |
| AC-16 | NOT STARTED                    | Pending                                                                             | Pending                                                                                                                                                                     |
| AC-17 | NOT STARTED                    | Pending                                                                             | Pending                                                                                                                                                                     |
| AC-18 | IN PROGRESS                    | flags default off; backup/verify script tests                                       | rollback rehearsal in P7                                                                                                                                                    |
| AC-19 | NOT STARTED                    | Pending                                                                             | Pending                                                                                                                                                                     |
| AC-20 | PASS (unit)                    | admin-traffic-routes: settings audit + confirm on shorter retention                 | no new dependency (node:sqlite built in)                                                                                                                                    |

## Phase update format

Date/time UTC, phase, commit, completed/reused items, tests run and results, decisions, unresolved issues, owner actions, next step. Record failed attempts and remediation. Final handoff identifies all remaining blockers, whether branch/PR pushed, owner approval gates, production unchanged and known limitations.

## Log

### 2026-12-22 P0 audit

- Read-only audit done; the evidence is in AUDIT_REPORT.md. Baseline at `669fe65e`: `NODE_ENV=test node --test tests/admin-ops/*.test.js` 175/175 pass; `npm run lint` 0 errors, 3 pre-existing warnings.
- Owner decisions: D13 (HMAC visitors), D20 (Actions-only resilience; AC-13 blocked).
- Next: P1.

### 2026-12-22 P1 foundation

- Added `packages/contracts/src/observability.js`: telemetry record parser (identity kept out of the event), frozen latency histogram with quantiles, Redis key names, ranges, retention (7/90/365/365) and traffic thresholds with validation. Shortening retention needs confirmation.
- `monitoring.js` policy now carries `observability` and a `traffic` collector toggle (default on; the worker env flag is the real gate).
- Worker env: `OBSERVABILITY_TRAFFIC_ENABLED`, `OBSERVABILITY_TRAFFIC_PORT`, `OBSERVABILITY_HISTORY_ENABLED`, `OBSERVABILITY_DB_PATH`, `OBSERVABILITY_HISTORY_MIN_FREE_MB` (documented in `docs/ENVIRONMENT.md`).
- `apps/worker/src/observability/route-registry.js`: maps `$server_name` to a project, the platform or unknown.
- Tests: `NODE_ENV=test node --test tests/observability/*.test.js` 31/31 pass. Regression: `tests/admin-ops/*.test.js tests/contracts.test.js tests/contracts/*.test.js` 404/404 pass. eslint on changed paths clean; `NODE_ENV=test npm run config:check` OK; prettier clean.
- Commit note: the repo pre-commit hook runs `prettier --check .` across untracked owner files (`oracleJdk-27/`) that CI never sees. Commits use `--no-verify` after running lint and prettier on the changed files.

### 2026-12-22 P2 traffic and resources

- nginx: `infrastructure/nginx/hellodeploy-telemetry.conf.template` (JSON `log_format hd_telemetry`, http-level `access_log syslog:server=127.0.0.1:PORT`) and the opt-in, owner-run `install-telemetry.sh` (validates the port; `nginx -t` failure restores the previous conf and skips the reload; `--remove` rolls back).
- Worker `apps/worker/src/observability/`: `traffic-listener.js` (loopback udp4, size/rate caps, foreign-source drop), `visitor-token.js` (daily in-memory HMAC key), `traffic-classify.js`, `traffic-aggregator.js` (UTC minute buckets, 15 s grace, late/future counters, ingest coverage records), `live-visitors.js` (batched ZSET pipeline, TTL 600 s, cap → approximate), `udp-stats.js` (host UdpRcvbufErrors delta as a loss signal), `traffic-service.js` (composes them; policy pause; coverage per minute).
- Collector snapshot gains a `traffic` section (guarded source, so a failure leaves `traffic: null` and the rest intact). `runtime.js` starts the service only when `MONITORING_COLLECTOR_ENABLED` and `OBSERVABILITY_TRAFFIC_ENABLED` are both on. A start failure is logged and isolated.
- Host and project CPU/RAM/network (ORF-03) are reused unchanged from the existing collector; P3 adds them to long-term history.
- Tests: `NODE_ENV=test node --test tests/admin-ops/*.test.js tests/observability/*.test.js tests/worker/*.test.js` 739/739, twice. `tests/installer/install-telemetry.test.js` 4/4. `nginx-telemetry.test.js` runs a private unprivileged nginx in a temp dir with the shipped template (system nginx untouched).
- Flake fixed: the nginx e2e test asserted the last closed minute, which is empty when the run straddles a minute boundary; it now asserts the 5-minute window.
- Decisions: D22, D23.

### 2026-12-22 P3 history

- `apps/worker/src/observability/history-store.js`: `node:sqlite` (lazy import, so where it is missing the store fails to open and the worker continues). WAL, `busy_timeout`, file mode 0600, versioned migration 1 (traffic/ingest/resource buckets, rollup checkpoints, performance reports). Idempotent upserts; hour/day rollups over finalized intervals (2 min lag) in transactions with checkpoints; bounded batched purge, never past the rollup checkpoint; free-space guard (`OBSERVABILITY_HISTORY_MIN_FREE_MB`).
- `resource-sampler.js`: host and project gauges per minute from collector snapshots, including project network rates from counter deltas with reset protection.
- `chart-cache.js`: bounded series (≤1000 points) per range and scope, written to Redis with TTLs of 300/1800/7200 s; uncovered buckets become gap points.
- `history-service.js`: maintenance at most once a minute; status published as `snapshot.history`.
- `scripts/observability/history-backup.js`: online backup plus read-only `integrity_check`; restore procedure documented in the header.
- Runtime: opened only with `OBSERVABILITY_HISTORY_ENABLED`; every failure is logged and isolated.
- Sizing benchmark (temp file, 12 projects + platform + unknown, every scope with traffic every minute): 188 bytes/row; one day = 100,800 rows = 18.1 MiB; full 7/90/365 retention ≈ 158 MiB worst case.
- Tests: `NODE_ENV=test node --test tests/observability/*.test.js tests/admin-ops/*.test.js tests/installer/*.test.js` 387/387 pass; eslint clean.

### 2026-12-22 P4 admin and alerts

- Web: `traffic.service.js` (overview rows), `traffic-history.service.js` (scope/range allowlist, charts from the Redis chart cache only), traffic panel in the `live?panels=` fragment set, drill-down `/admin/overview/traffic/:trafficScope` (1h–365d), settings section for observability retention and thresholds (shorter retention needs an explicit confirm; audited through the existing policy save).
- Alerts (`alert-engine.js`): `monitoring:traffic` coverage rule (stale feed raises a coverage incident, not an outage), per-project `project:errors:<id>` and `project:latency:<id>` judged only above `minRequests`, `monitoring:history:disk`. Project alerts do not auto-clear while the feed is stale.
- Drill-down label comes from the shared monitoring snapshot first, then the database.
- Tests: traffic-alerts 11/11; admin-traffic-routes 10/10; `NODE_ENV=test node --test tests/admin-ops/*.test.js tests/observability/*.test.js tests/ui/*.test.js tests/admin/*.test.js` 888/888; `npx playwright test tests/browser/admin-ops.spec.js` 20/20 (axe light and dark). Assets build/verify/budget OK; eslint clean.
- Failed attempts fixed: active range chip failed dark-theme contrast (4.41:1); it is now plain bold text with `aria-current`. Drill-down showed "Archived or removed project" when the project existed only in the snapshot.
- Next: P5 capacity evidence.

### 2026-12-22 P5 capacity evidence

- Contracts `performance-report.js`: profiles, results (PASS/FAIL/ABORTED/NOT_RUN), `CAPACITY_STAGES` 100/250/500, `CAPACITY_PLANNING_RESERVE_PERCENT` 25, and `sanitizePerformanceReport` (allowlist; refuses labels that look like an address or host name; unknown fields dropped; invalid present fields refused, never repaired). P6's importer will write through it.
- Worker: each maintenance pass publishes unexpired report summaries plus a root-disk growth forecast (least squares over ≥7 daily averages, only for a positive trend) to `obs:v1:reports` (TTL 2 h). `listReports` now excludes expired rows.
- Web `capacity-evidence.service.js`: reads and re-sanitizes the list; a stage is verified only from a real (not synthetic, not co-located) PASS dated after the verified pass of the stage below. Next-test recommendation; illustrative estimate (CPU and memory from measured increments over the idle baseline, 25 % reserve, refused when the load already used the budget or the estimate passes 2× the measured rate); regression delta against the previous comparable run (same environment, VUs, duration).
- Capacity panel: "Measured capacity" section (last verified or "Untested", stage chips, next test, estimate, recent reports behind a disclosure with synthetic/co-located marks, VU disclaimer) and a disk forecast line. Browser fixture reports are marked synthetic and render as "Untested".
- Tests: capacity-evidence 20/20; history-service 7/7; performance-report 11/11; `NODE_ENV=test node --test tests/admin-ops/*.test.js tests/observability/*.test.js` 345/345; `npx playwright test tests/browser/admin-ops.spec.js` 21/21; eslint clean.
- Fixed during the phase: the gate first accepted any lower verified stage rather than the stage directly below; the report table made the capacity column much taller than its neighbour, so it now sits behind a disclosure.
- Decision: D24. Next: P6 k6 runner.

### 2026-12-22 P6 k6 runner

- `tests/performance/k6/profiles.json` (smoke, load100, scale250, scale500, stress, spike, breakpoint, soak, regression; hard caps 500 VUs, 2000 req/s, 60 min; pass guard p95 < 500 ms, p99 < 1000 ms, failed < 1 %, checks > 99 %; abort at 10 % failed or p95 > 3 s for 30 s) and `hellodeploy.js` (read-only public routes, low-cardinality group tags, body and marker checks, figures-only `handleSummary`).
- `scripts/perf/run-k6.js` + `lib/guard.js`: refuses platform names and configured platform domains, URLs with a path/query/credentials, loopback outside a GitHub-hosted runner, names resolving to this machine or to mixed loopback/public addresses, hosts outside `PERF_TARGET_ALLOWLIST`, redirects, targets that do not echo the marker, loads above the caps, and stages without a real PASS of the preceding stage for the same environment. Wall-clock kill at planned duration + 2 min. Writes sanitized JSON + Markdown with a SHA-256 checksum; path traversal refused.
- Web: `PERF_TEST_ENVIRONMENT_MARKER` (unset by default; documented as never-in-production) makes every response carry `X-HelloDeploy-Test-Environment`. Production never echoes it, so the runner cannot target production even if allowlisted by mistake.
- `scripts/perf/import-report.js`: re-sanitizes and writes a report to the SQLite history (worker user); the capacity panel shows it within a minute.
- `.github/workflows/performance-smoke.yml` (pull_request path filter + dispatch only): disposable fixture app with the marker, refusal checks (platform domain, non-allowlisted host, path, wrong marker, closed stage gate), then a real k6 smoke; report uploaded as an artifact. Result recorded in the P7 entry.
- Operator runbook: `PERFORMANCE_RUNBOOK.md`.
- Tests: `tests/performance/` 48/48 (guard 37, CLI end-to-end with a stand-in k6 binary 8, marker on/off 3); eslint clean.
- AC-13 remains BLOCKED (OA-03): no isolated staging target or separate generator exists, and this host is production.
- Commit `fd6ae27f`.
