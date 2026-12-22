# 00 Master plan

## Objectives

- ORF-01: audit and reuse existing observability, dashboard, health, deployment, metrics, queue and audit capabilities.
- ORF-02: attribute inbound traffic to individual hosted projects; show current and historical active visitors, requests/sec, peaks, bandwidth, response times and HTTP error rate.
- ORF-03: show host, project and runtime CPU, memory, disk/network and operational service health without heavy continuous sampling.
- ORF-04: maintain bounded real-time and historical storage with minute/hour/day rollups and configurable collection and retention.
- ORF-05: extend admin dashboard with live status, history, alerts, capacity evidence and test summaries.
- ORF-06: threshold alerts with durable state, deduplication and actionable diagnostics.
- ORF-07: capacity intelligence, verified test results and per-project server attribution; identify bottlenecks and reserve headroom.
- ORF-08: automated k6 load, stress, spike, breakpoint, soak and regression tests using an external generator.
- ORF-09: isolated Toxiproxy network faults plus service, container and deployment recovery scenarios.
- ORF-10: release with repeatable evidence, operational controls, privacy, rollback and documentation.

## Approved decisions

Sentinel-inspired collection/aggregation, Umami-inspired five-minute active-visitor definition, k6 performance testing and Toxiproxy isolated resilience testing. Inspiration does not imply installing or copying Sentinel or Umami. Extend existing HelloDeploy collectors, Docker metrics and dashboard. Redis maintains real-time activity; SQLite holds historical aggregates; MongoDB retains accounts/projects/deployments/events. Cloudflare Tunnel to Nginx to hosted applications. Verify actual topology first. Use external load generator rather than competing with the host under test.

Five-minute rolling activity, minute metrics 7 days, hourly 90 days, daily 365 days, performance reports 365 days; configurable. Verify 100, then 250, then 500 concurrent virtual users only when preceding stage is safe and passes. These are test milestones, not supported concurrent real-user claims.

Prior Live Operations Command Center choices: desktop-first full-width compact responsive admin UI, no full-page reloads, 15-second cached resource polling, 30-second disk/service polling, 60-second charts, SSE for critical/deployment events, shared cache, stale/reconnect handling, hidden-tab optimization and manual/configurable refresh. No external Prometheus/Grafana requirement initially. Preserve existing privilege separation and application stack.

## Out of scope

- New hosting provider, replacing database/auth/queue, wholesale admin redesign, new public SLA or billing, invasive tracking SDK, raw request warehouse, unrestricted shell or Docker socket access, exposing private project telemetry, destructive live fault testing.
- No production change, paid service, new infrastructure commitment, merge or release without owner approval.
- No capacity claim from calculation alone, no assumption that a process is a distinct visitor or that a virtual user equals a logged-in user.

## Success

Each ORF item has evidence in 13_TESTING_AND_ACCEPTANCE.md and the progress tracker. Build passes existing checks. Observability failure does not block serving traffic or deploying. Reports distinguish tested workload/environment from production. Failed or unavailable metrics are clearly labeled. No cross-tenant leakage. Recovery tests run only against disposable or expressly authorized non-production systems.
