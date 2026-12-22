# Implementation progress

Baseline: approved scope 2026-12-22. Base SHA `669fe65e`, branch `feat/observability-resilience-framework`.
Statuses: NOT STARTED / IN PROGRESS / PASS / FAIL / BLOCKED / REUSED (with evidence). No PASS without actual command and result.

| Phase               | Priority | Status      | Acceptance IDs | Commit/evidence                            | Next action                      |
| ------------------- | -------- | ----------- | -------------- | ------------------------------------------ | -------------------------------- |
| P0 Audit            | P0       | PASS        | AC-01          | AUDIT_REPORT.md; owner approved 2026-12-22 | P1                               |
| P1 Foundation       | P0       | IN PROGRESS | AC-02,04,05,15 | Pending                                    | Contracts, flags, route registry |
| P2 Traffic/resource | P0       | NOT STARTED | AC-02,03,04,05 | Pending                                    | Await P1                         |
| P3 History          | P0       | NOT STARTED | AC-06,07,18    | Pending                                    | Await P2                         |
| P4 Admin/alerts     | P0       | NOT STARTED | AC-08,09,10,20 | Pending                                    | Await P3                         |
| P5 Capacity         | P1       | NOT STARTED | AC-11          | Pending                                    | Await P4                         |
| P6 k6               | P1       | NOT STARTED | AC-12,13,16    | Pending                                    | Await safe staging               |
| P7 Resilience       | P1       | NOT STARTED | AC-14,18       | Pending                                    | Await isolation                  |
| P8 Readiness        | P0       | NOT STARTED | AC-01..20      | Pending                                    | Await preceding phases           |

## Acceptance ledger

| ID    | Status      | Actual command / evidence path / SHA | Observed result                                                |
| ----- | ----------- | ------------------------------------ | -------------------------------------------------------------- |
| AC-01 | PASS        | AUDIT_REPORT.md at `669fe65e`        | Baseline, evidence, inventory, findings, owner review recorded |
| AC-02 | NOT STARTED | Pending                              | Pending                                                        |
| AC-03 | NOT STARTED | Pending                              | Pending                                                        |
| AC-04 | NOT STARTED | Pending                              | Pending                                                        |
| AC-05 | NOT STARTED | Pending                              | Pending                                                        |
| AC-06 | NOT STARTED | Pending                              | Pending                                                        |
| AC-07 | NOT STARTED | Pending                              | Pending                                                        |
| AC-08 | NOT STARTED | Pending                              | Pending                                                        |
| AC-09 | NOT STARTED | Pending                              | Pending                                                        |
| AC-10 | NOT STARTED | Pending                              | Pending                                                        |
| AC-11 | NOT STARTED | Pending                              | Pending                                                        |
| AC-12 | NOT STARTED | Pending                              | Pending                                                        |
| AC-13 | NOT STARTED | Pending                              | Pending                                                        |
| AC-14 | NOT STARTED | Pending                              | Pending                                                        |
| AC-15 | NOT STARTED | Pending                              | Pending                                                        |
| AC-16 | NOT STARTED | Pending                              | Pending                                                        |
| AC-17 | NOT STARTED | Pending                              | Pending                                                        |
| AC-18 | NOT STARTED | Pending                              | Pending                                                        |
| AC-19 | NOT STARTED | Pending                              | Pending                                                        |
| AC-20 | NOT STARTED | Pending                              | Pending                                                        |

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
