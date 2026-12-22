# 06 Admin dashboard and API

## Experience

Extend existing /admin command center, not a new competing dashboard. Full-width desktop compact layout, responsive mobile with stacked cards, keyboard navigation, contrast, accessible text alternatives and readable graph labels. Existing design tokens and EJS/vanilla JS; no new framework unless audit establishes necessity and owner approves.

- Overview: sampled time/freshness, host CPU/memory/disk, ingress RPS, active visitor estimate, service health, open alerts.
- Projects: sortable/filterable list with identity, deployment/environment, RPS, active visitors, p95 latency, 5xx, CPU/RAM, status; drill into 1h/24h/7d/30d/90d/365d ranges (resolution constrained by retention).
- History: charts with units, missing gaps distinct from zero, source and coverage indicator.
- Capacity: last verified result, test workload, date, bottleneck, headroom estimate, report link; untested state clear.
- Alerts/incidents: severity, owner/project, status, observed vs threshold, sample time, acknowledge action with audit.
- Test reports: profile, commit, environment, duration, VUs, throughput, p95/p99, errors, recovery, result. No browser action triggers real load/fault tests by default.
- Settings: authorized configurable intervals/retention/thresholds, bounds and effective config, validate and audit changes.

## Suggested API contracts (adapt to existing admin prefix)

| Method/path                                       | Purpose                                      |
| ------------------------------------------------- | -------------------------------------------- |
| GET /api/admin/observability/overview             | cached bounded current samples               |
| GET /api/admin/observability/projects             | cursor-paginated scoped summaries            |
| GET /api/admin/observability/projects/:id/history | metric, from, to, resolution, bounded points |
| GET /api/admin/observability/alerts               | filtered state and severity                  |
| POST /api/admin/observability/alerts/:id/ack      | CSRF, role check, audit                      |
| GET /api/admin/observability/reports              | authorized report summaries                  |
| GET /api/admin/observability/settings             | effective config                             |
| PATCH /api/admin/observability/settings           | validation, CSRF, audit, safe-effects policy |
| Existing SSE endpoint or scoped new stream        | typed critical and deployment events         |

Every response uses established error envelope and includes sampledAt, generatedAt, source, quality, units, coverage and stale status as applicable. Use allowlist for metrics/ranges/sort, cap proposed 1000 points/request and pagination 50 default/100 max, reject invalid/future/too-large range, no wildcard arbitrary SQL. Access policy enforced per request and stream subscription; avoid project names/private data on public site. Fail closed when auth unavailable, degrade unavailable metrics honestly.

## Refresh

Cache shared across tabs/users with permission-safe keys. Resource refresh 15s; disk/service 30s; charts 60s; SSE critical/deploy events with bounded connection limits, heartbeat and reconnect jitter; last event ID only when existing stream supports replay, otherwise fetch fresh snapshot. Pause/reduce requests in hidden tabs and fetch once on return; cancel obsolete fetches and prevent out-of-order updates. Manual refresh uses shared cache and rate limits. Label stale data after configurable threshold (proposed 2x expected cadence); show last successful sample. No full-page reloads.
