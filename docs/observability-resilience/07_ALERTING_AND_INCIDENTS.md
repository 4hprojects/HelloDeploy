# 07 Alerting and incidents

## Proposed initial rules (validate audit and staging)

| Signal                      |            Warning |           Critical | Sustain                   |
| --------------------------- | -----------------: | -----------------: | ------------------------- |
| Host CPU utilization        |                80% |                90% | 5 min                     |
| Host memory utilization     |                80% |                90% | 5 min                     |
| Disk used                   |                80% |                90% | 2 samples                 |
| Project 5xx rate            |                 1% |                 5% | 5 min, >=100 requests     |
| Project p95 latency         |              500ms |             1000ms | 5 min, >=100 requests     |
| Service/collector unhealthy |    2 missed checks |    5 missed checks | consecutive               |
| Queue backlog               | baseline-dependent | baseline-dependent | configured                |
| Project CPU/RAM limits      |                80% |                90% | 5 min of configured limit |

These are proposed configuration seeds, not SLO commitments. Establish per-environment applicability, sample count, source and threshold. Missing signals trigger separate collector/coverage alert, not false application outage. Disable rule for unsupported metrics. Account for recovery hysteresis (e.g. 5 percentage points below threshold and 3 healthy evaluations), cooldown, aggregation and maintenance mode.

## State model

PENDING -> OPEN -> ACKNOWLEDGED -> RESOLVED; severity can escalate while open, acknowledge does not resolve. Stable dedup key rule+scope+environment; unique active incident guarantee at storage/service boundary; record firstSeen, lastSeen, consecutive violations, observed value, rule version, acknowledgement actor/time, recovery evidence. Protect against concurrent evaluator duplication by lease/atomic write. Persist incidents in existing event/audit infrastructure where compatible.

## Delivery

Admin dashboard and existing critical SSE first. Reuse approved notification channels if already configured; queue sends with idempotency key, retry cap, cooldown and quota limits. No external emails/webhooks activation without explicit approval; never include secrets/raw visitor identifiers. Record delivery success/failure separately from incident. Suppress flapping, aggregate repeats, log maintenance justification and end time. Alert on monitor failures with independent heartbeat where possible.

## Runbook

For each alert: confirm freshness, inspect correlated deployments and service health, decide scope, check load/limits, mitigate via existing authorized controls, verify healthy samples, resolve and document. No autonomous restart, kill, rollback, scaling or project suspension from threshold breaches. Test duplicates, sustained vs transient, low-volume threshold, stale data, acknowledgement, escalation, recovery, restart persistence and notification cap.
