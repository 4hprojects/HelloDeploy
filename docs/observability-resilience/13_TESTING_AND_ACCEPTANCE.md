# 13 Verification and acceptance matrix

All entries pending until measured. Map actual test paths, command, SHA and result to tracker. Fixtures must be clearly synthetic. Existing project commands discovered during audit, not guessed.

| ID    | Req    | Test and expected result                                                                                                    |
| ----- | ------ | --------------------------------------------------------------------------------------------------------------------------- |
| AC-01 | ORF-01 | Audit records baseline commit, evidence paths, existing features, permissions, known failures, scope delta and owner review |
| AC-02 | ORF-02 | 2-project synthetic traffic produces correct counts/rates/errors/latency/bytes; unknown attribution visible                 |
| AC-03 | ORF-02 | 5-min distinct active window, duplicate and expiration boundary, identity unavailable and cardinality cap                   |
| AC-04 | ORF-03 | CPU/counter delta, restart/reset, missing sample, project mapping and runtime group aggregation                             |
| AC-05 | ORF-04 | Redis TTL, bounded memory/keyspace, no new shared queue eviction policies; failure yields stale                             |
| AC-06 | ORF-04 | SQLite migration fresh+existing fixture, write/read, rollup sums/histograms/min/max/coverage; idempotent crash rerun        |
| AC-07 | ORF-04 | Frozen-time retention 7/90/365/365, rollup before purge, late samples, disk failure and safe retention change               |
| AC-08 | ORF-05 | Existing admin desktop and mobile views, filtering, empty/unknown/stale states, range caps, accessible keyboard controls    |
| AC-09 | ORF-05 | Cached 15/30/60 cadence, no full reload, SSE reconnect, hidden tab, permission-safe cache and no overlapping calls          |
| AC-10 | ORF-06 | Sustained threshold, minimum volume, dedup, escalation/ack/resolve, maintenance, retry cap, stale signal                    |
| AC-11 | ORF-07 | Known fixture estimates/units, reserve, missing evidence, test reference and no capacity claim from extrapolation           |
| AC-12 | ORF-08 | Local smoke and CI success/failure detection; invalid target redirect/refusal; max load/stop controls, report sanitization  |
| AC-13 | ORF-08 | External staged 100/250/500 VU runs with preceding gate, real reports and recovery, fail/abort handled                      |
| AC-14 | ORF-09 | RES-01..10 isolated scenarios, baseline, expected degradation, recovery and successful teardown                             |
| AC-15 | ORF-10 | Unauthorized/admin/tenant/CSRF/SSRF/path/SQL injection tests, no secret/PII in telemetry or reports                         |
| AC-16 | ORF-10 | Baseline vs candidate latency and collector CPU/RAM/disk budgets, bounded backlog under stress                              |
| AC-17 | ORF-10 | Existing deploy, auth, queue, logs, pause/rollback (where supported) regressions pass; no unauthorized changes              |
| AC-18 | ORF-10 | Flag-off fallback, failed migration restore, SQLite backup/restore on disposable target, docs and operator rollback         |
| AC-19 | ORF-10 | Complete evidence, decision log, owner actions, PR checks, no production rollout/merge                                      |
| AC-20 | ORF-10 | Alerts/settings audit event correctness, dependency review, report access and retention                                     |

## Levels

Unit: deterministic time, counters, aggregation, visitor window, threshold states, config, boundary values and invalid data. Integration: real disposable Redis + SQLite with controlled fixtures, Mongo/test events, REST auth & CSRF, SSE, log rotation, concurrent writers, restart. E2E: admin browser desktop/mobile, auth and scoped data, stale/error handling, regression. Performance: external generator and reproducible environment. Resilience: isolated fault harness and cleanup. Operational: backups, versioned migration, flags, rollback and runbook rehearsal.

## Pass rules

Do not hide failing tests, lower thresholds to get green, skip existing checks or fabricate evidence. Record known pre-existing failures separately with proof. A failed release gate prevents claiming production-ready. A test blocked by unavailable staging/access is BLOCKED, not PASS. Re-run after fixes on the same commit where practical. All critical/high findings resolved or explicit owner risk acceptance; security and safety boundaries cannot be waived by agent alone.
