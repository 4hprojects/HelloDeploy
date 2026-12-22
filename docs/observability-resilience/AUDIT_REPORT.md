# Audit report

Status: COMPLETE. Owner reviewed and approved the audit and action plan on 2026-12-22 (OA-01).

| Field                               | Value                                                                                                                                                                                                                                                  |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Auditor / UTC date                  | Claude Code (Opus 5.5) / 2026-12-22                                                                                                                                                                                                                    |
| Repository / branch / SHA           | 4hprojects/HelloDeploy (public) / main / `669fe65e` (main CI green at this SHA)                                                                                                                                                                        |
| Working tree state                  | Clean tracked tree. Untracked files: the package copy under `docs/todo/`, `images/hellodeploy-adsense-logo-512.png` and `oracleJdk-27/`. All are preserved; none is touched by this work.                                                              |
| Accessible environments             | The development checkout. It runs on the **same machine as production** (`/opt/hellodeploy`, systemd). There is no sudo and no staging environment.                                                                                                    |
| Runtime and infrastructure verified | Node v22.23.5 (dev and `/usr/bin/node`). nginx, cloudflared, redis, hellodeploy-web, hellodeploy-worker and hellodeploy-nginx-helper are all active. 4 cores, 7.3 GiB RAM (3.2 GiB available), swap 2.7 GiB of 4 GiB in use, 937 GB disk at 14 % used. |
| Owner audit review                  | Approved 2026-12-22, with three decisions (see "Owner decisions").                                                                                                                                                                                     |

## Owner decisions taken during the audit

1. **Visitor identity: ephemeral HMAC.** nginx sends telemetry to the worker over loopback syslog, so no raw value is written to disk. The worker computes HMAC-SHA256 over the CF-Connecting-IP and User-Agent values with an in-memory key that rotates daily, then discards the raw values. Tokens exist only in 5-minute Redis sorted sets. The privacy-page wording still needs owner approval before the feature is enabled (OA-04).
2. **Load milestones (AC-13): BLOCKED.** They stay blocked until the owner provides an isolated staging target and a separate generator machine (OA-03). The runner, profiles and reporting are built anyway, and the smoke profile runs in GitHub Actions against a disposable app.
3. **Resilience tests: GitHub Actions only.** No containers start on the production host.

## Commands run (read-only)

| Command                                                                                                          | Result                                                                               |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `git rev-parse HEAD; git status --short`                                                                         | `669fe65e`; untracked files only                                                     |
| `gh run list --workflow ci.yml --branch main`                                                                    | success at `669fe65e`                                                                |
| `systemctl is-active hellodeploy-web hellodeploy-worker hellodeploy-nginx-helper nginx redis-server cloudflared` | all active                                                                           |
| `nproc; free -m; df -h /`                                                                                        | 4 cores; 7335 MiB total, 3264 MiB available, swap 2699/4095 MiB used; disk 14 % used |
| `grep log_format/access_log/real_ip /etc/nginx/...`                                                              | only `access_log /var/log/nginx/access.log` (default combined format)                |
| `awk` over the access.log first field, classified only                                                           | every remote address is loopback (cloudflared); about 2.9k lines/day; no IPs printed |
| `grep service: /etc/cloudflared/*.yml`                                                                           | every ingress rule goes to `http://localhost:80`                                     |
| `node -e "require('node:sqlite')..."`                                                                            | SQLite 3.54.1 available; prints an ExperimentalWarning                               |
| `which k6 toxiproxy-server mongod sqlite3`                                                                       | none installed                                                                       |
| `NODE_ENV=test node --test tests/admin-ops/*.test.js`                                                            | 175 tests, 175 pass, 0 fail                                                          |
| `npm run lint`                                                                                                   | 0 errors, 3 pre-existing warnings                                                    |

## Current capability inventory

| Capability                           | Evidence path/command                                                                                                                                                                                                                                                                                            | Status                                                                   | Reuse plan                                                                                                             |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| Observability package/collectors     | `packages/observability` (logger, audit, process errors). The resource collector is `apps/worker/src/monitoring/collector.js`: lease `monitoring:collector:lease`, host `/proc` counters, `docker stats` with project attribution, probes, systemd units, queue, nginx validation, breakers, per-source quality. | existing                                                                 | Reuse. The traffic ingest runs under the same lease and is published in the snapshot.                                  |
| Admin metrics/SSE/API                | `apps/web/src/routes/pages/admin.routes.js` (`/admin`, `/admin/overview/{live,snapshot,events,settings}`), `services/admin-ops/*`, `services/sse-limiter.js`, `tests/admin-ops/*`, `tests/browser/admin-ops.spec.js`                                                                                             | existing (full-width, 15/30/60 s, hidden-tab pause, stale handling, SSE) | Extend with traffic panels, a project drill-down, capacity evidence and reports.                                       |
| Deployment/worker/queue              | `apps/worker/src/jobs/*`, `deployment/pipeline.js`, `lifecycle/*` (pause/resume/restart/freeze, #258)                                                                                                                                                                                                            | existing                                                                 | Untouched; regression-tested in P8.                                                                                    |
| Nginx/Cloudflare/project attribution | `apps/worker/src/nginx/template.js` (one server block per project, `server_name` = FQDN, no access_log), `infrastructure/nginx/*`, cloudflared all to `:80`                                                                                                                                                      | partial: routing exists, no traffic telemetry                            | Add an http-level telemetry `log_format` and a syslog `access_log`. Map `$server_name` to a project from the registry. |
| Host/runtime statistics              | `monitoring/proc.js`, `docker.js`, `systemd.js`; `scripts/measure-monitoring-overhead.js`, `capture-host-baseline.js`                                                                                                                                                                                            | existing                                                                 | Reuse; add per-project series to the long-term history.                                                                |
| Redis and SQLite                     | Redis is shared with BullMQ (`packages/queue`). Monitoring keys: `monitoring:snapshot`, `monitoring:samples`. SQLite is not used.                                                                                                                                                                                | Redis existing; SQLite missing                                           | New `obs:v1:*` keys, each bounded by TTL and a cap. SQLite via built-in `node:sqlite` (no new dependency).             |
| MongoDB/auth/audit                   | Atlas with a readWrite-only user. `MonitoringSample` (host history 1m/5m/1h/1d, TTL), `MonitoringIncident` (dedup, ack, resolve), `AuditEvent`, session auth with role guards and CSRF                                                                                                                           | existing                                                                 | Keep Mongo host history as the rollback path. Incidents and audit are reused.                                          |
| Testing/CI/staging/backup            | `scripts/run-tests.js` (every `tests/**/*.test.js`), `ci.yml`, Playwright with axe, `infrastructure/systemd/hellodeploy-backup.*`                                                                                                                                                                                | existing CI, **no staging**                                              | Perf and resilience workflows trigger on PR and dispatch only, never on push to main (a red main freezes autodeploy).  |

## Baseline tests

| Command                                               | Result                                          | Evidence                     |
| ----------------------------------------------------- | ----------------------------------------------- | ---------------------------- |
| `NODE_ENV=test node --test tests/admin-ops/*.test.js` | PASS 175/175                                    | run 2026-12-22 at `669fe65e` |
| `npm run lint`                                        | PASS (0 errors, 3 pre-existing warnings)        | run 2026-12-22 at `669fe65e` |
| Full `npm test`                                       | NOT RUN in P0 (focused-test policy); runs in P8 | n/a                          |

## Findings

| ID  | Severity | Evidence                                                                           | Impact                                                     | Recommendation                                                                                                                   | ORF/AC                 | Status        |
| --- | -------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------- | ------------- |
| H1  | High     | `/opt/hellodeploy` and the dev tree are on one host; all services active           | Any local load or fault test hits production               | Run perf and fault tests only in GitHub Actions or on owner-provided staging. The runner refuses platform domains and this host. | ORF-08/09, AC-12/13/14 | Accepted plan |
| H2  | High     | swap 2.7 GiB in use, 3.2 GiB available                                             | Little memory headroom for new collectors                  | Budget: worker RSS increase ≤64 MiB, average CPU ≤5 % of one core                                                                | ORF-10, AC-16          | Accepted plan |
| H3  | High     | nginx config is root-owned and written only by the helper                          | Turning on telemetry is a production change                | Ship the conf and an opt-in installer step; the owner applies them (OA-07)                                                       | ORF-02                 | Owner action  |
| H4  | High     | Privacy page does not cover visitor hashing                                        | Legal disclosure gap                                       | Draft text in OWNER_ACTIONS; enable only after approval (OA-04)                                                                  | ORF-02, AC-15          | Owner action  |
| M1  | Medium   | `node:sqlite` emits an ExperimentalWarning                                         | API may change                                             | Isolate it in one module; if unavailable, disable history and keep live metrics                                                  | ORF-04                 | Accepted plan |
| M2  | Medium   | Syslog over UDP has no delivery guarantee                                          | Silent loss under load                                     | Report the `/proc/net/snmp` UdpRcvbufErrors delta and ingest counters as coverage; document best-effort semantics                | ORF-02, AC-02          | Accepted plan |
| M3  | Medium   | Redis is shared with BullMQ (noeviction)                                           | Unbounded keys could starve the queue                      | `obs:v1:` namespace, a TTL on every key, a per-project cap, no KEYS scans                                                        | ORF-04, AC-05          | Accepted plan |
| M4  | Medium   | Host history lives in Mongo with retention capped at 180 days                      | Atlas storage is limited, and the cap is short of 365 days | SQLite holds long-term history; Mongo history stays as is                                                                        | ORF-04, AC-06/07       | Accepted plan |
| M5  | Medium   | web (`hellodeploy-web`, ProtectSystem=strict) cannot share the worker's SQLite WAL | Web cannot read history                                    | The worker writes bounded chart series into Redis; web reads only Redis                                                          | ORF-05, AC-09          | Accepted plan |
| L1  | Low      | Cloudflare cache hits never reach nginx                                            | Request counts undercount                                  | Disclose coverage in the UI                                                                                                      | ORF-02                 | Accepted plan |
| L2  | Low      | A local process could spoof loopback UDP                                           | Fake metrics                                               | Bind to 127.0.0.1, validate schema and size, accept only known server names, rate-cap                                            | AC-15                  | Accepted plan |

## Revised action plan

| Phase                | Reuse                                         | New                                                                                                          | Estimate |
| -------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | -------- |
| P1 Foundation        | monitoring policy contract, env flag pattern  | retention/threshold contract, telemetry event schema, flags, route registry                                  | 4–8 h    |
| P2 Traffic/resources | collector lease and snapshot                  | nginx telemetry conf and installer step, UDP listener, visitor token, aggregator, Redis live store, coverage | 10–16 h  |
| P3 History           | rollup semantics from `monitoring/history.js` | SQLite store, migrations, rollups, retention, disk guard, chart cache, backup/restore                        | 6–10 h   |
| P4 Admin/alerts      | `/admin` overview, SSE, incidents, settings   | traffic panels, drill-down, project error/latency/stale rules, retention settings                            | 8–14 h   |
| P5 Capacity          | `buildCapacity`                               | report-backed evidence, headroom estimates                                                                   | 3–6 h    |
| P6 k6                | none                                          | guarded runner, profiles, report import, CI smoke; AC-13 BLOCKED                                             | 5–9 h    |
| P7 Resilience        | worker and job test helpers                   | Toxiproxy workflow, RES-01..10, CI overhead benchmark                                                        | 6–10 h   |
| P8 Readiness         | repository checks                             | re-audit, security review, PR                                                                                | 5–8 h    |

Total 47–81 focused hours, against the package estimate of 61–116.

Migration and rollback: all changes are additive. New flags default off, which keeps behaviour unchanged. SQLite is a new file. Rollback is to turn the flags off, remove the nginx telemetry conf and reload nginx. Mongo data and schema are untouched.

Unavailable access: sudo, staging, an external generator, a production nginx reload, and a local Docker runtime for tests (read-only by policy).

## Final re-audit (P8, 2026-12-22, branch head `b1e6e629`, PR #259)

### Result

Review-ready, **not production-ready**: AC-13 (staged 100/250/500 VU capacity runs) is BLOCKED on OA-03, and production enablement waits on OA-04, OA-06, OA-07 and OA-08. 19 of 20 acceptance criteria pass with evidence in `IMPLEMENTATION_PROGRESS.md`. Production is unchanged.

### Findings from the P0 audit

| ID  | Status       | How it was handled                                                                                                                                                               |
| --- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| H1  | Mitigated    | No load or fault traffic ran on this host. Perf and resilience run on GitHub-hosted runners; the k6 guard refuses this machine, loopback outside CI and production (marker echo) |
| H2  | Met          | Ingest at 200 req/s: 1.65 % of one core, no measurable RSS increase (budget 5 %, 64 MiB). Existing collector unchanged at 0.05 % of host CPU                                     |
| H3  | Open (OA-07) | nginx include ships in the repo with an installer that runs `nginx -t` and restores on failure; not applied                                                                      |
| H4  | Open (OA-04) | Privacy disclosure drafted in OWNER_ACTIONS; not published; traffic stays off until approved                                                                                     |
| M1  | Met          | `node:sqlite` loaded lazily behind one module; history off or failing leaves live monitoring working                                                                             |
| M2  | Met          | UDP loss is reported (ingest counters, host `UdpRcvbufErrors`, uncovered minutes). RES-08 measured the restart loss, including nginx's one extra lost record                     |
| M3  | Met          | `obs:v1:*` keys all expire (RES-01 SCAN check), visitor sets capped, no keyspace scans, no Redis config changes; flush skipped while Redis is not ready                          |
| M4  | Met          | Mongo host history untouched; SQLite added beside it                                                                                                                             |
| M5  | Met          | Web reads only bounded Redis copies (charts, reports, disk forecast); it never opens the SQLite file                                                                             |
| L1  | Met          | Coverage footnote in the traffic panel                                                                                                                                           |
| L2  | Met          | Listener bound to 127.0.0.1, foreign sources dropped, size and rate caps, schema validation, `$server_name` attribution                                                          |

### New findings during implementation (all fixed)

- A Redis outage stalled the traffic tick and kept the last visitor count as current (shared connection queues commands). Fixed by a readiness check and a 2 s flush bound; RES-01 verifies.
- A MongoDB outage blocked the traffic tick for the 10 s server-selection timeout on every registry refresh. Fixed by a non-blocking, de-duplicated refresh; RES-03 verifies.
- A locked SQLite file blocked the worker's event loop for 2 s. Busy timeout cut to 250 ms; RES-02 verifies.
- A disk-full write reported a misleading rollback error. Fixed; RES-02 verifies the real cause.
- CodeQL `js/polynomial-redos` on the upstream-time split. Fixed.
- Security review Medium (k6 DNS rebinding window) and Lows. Fixed (D28).

### Residual risks and gaps

- No verified capacity figure exists. VU results from CI are co-located smoke evidence only.
- The overhead figures come from one GitHub runner, not from this host under real traffic. Re-check `npm run monitoring:overhead` and the worker's RSS after OA-08.
- `node:sqlite` is still experimental in Node 22 (prints an ExperimentalWarning). A Node upgrade should re-run `tests/observability/history-*.test.js`.
- Cloudflare cache hits never reach nginx, so they are not counted.
- A worker restart loses the telemetry sent during the gap, plus one record.
