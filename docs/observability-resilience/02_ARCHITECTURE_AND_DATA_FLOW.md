# 02 Architecture and data flow

## Logical system

```mermaid
flowchart LR
 C[Client] --> CF[Cloudflare Tunnel]
 CF --> NG[Nginx]
 NG --> APP[Hosted app/runtime]
 NG -->|sanitized traffic records| COL[Bounded collector]
 H[Host / runtime stats] --> COL
 EV[Web / worker deployment events] --> COL
 COL --> R[Redis live windows and cache]
 COL --> S[SQLite historical aggregates]
 M[MongoDB project registry / deployment events] --> COL
 R --> API[Admin API and SSE]
 S --> API
 API --> UI[Admin dashboard]
 COL --> AL[Alert evaluator]
 AL --> M
 G[External k6 generator] --> ST[Isolated test application]
 ST --> T[Toxiproxy / disposable dependencies]
 G --> REP[Sanitized performance report]
 REP --> API
```

Actual placement and interfaces must follow audited repository. A single logical collector owner per source, not one collector per web request or dashboard tab. Reuse existing shared packages and worker jobs if safe. SQLite lives on durable local storage, not shared network filesystems; avoid per-web-worker competing writers. Redis holds bounded ephemeral keys, MongoDB continues as source of truth for identity/projects/deployment and operational events.

## Collection pipeline

1. Build canonical project mapping from trusted deployment registry: projectId, environmentId, deployment/runtimeId, internal routing identity, effective interval.
2. Read sanitized Nginx access records using a tail/checkpoint mechanism. Prefer a structured dedicated telemetry format with no query strings, request bodies, auth/cookies or full client identifiers.
3. Validate bounds/types, attribute only by configured routing identity, accumulate counts, sums, histograms and transient visitor tokens. Unmapped events go to a platform/unknown bucket with counter, not guessed ownership.
4. Poll host/runtime stats independently; cached values include sampledAt, freshness, unit, source, quality. Reconcile containers/PM2 process groups through trusted metadata.
5. Batch flush at minute boundaries into durable SQLite. Merge late samples within a bounded reconciliation interval (proposed 2 minutes); avoid reopening finalized buckets without idempotent contribution tracking. Store counters and histogram, not request logs.
6. Build hour/day rollups over completed UTC buckets. Serve live cache and preaggregated history via authenticated APIs.
7. Evaluate alerts on fresh data, publish authorized events via existing SSE. Failure counters and collector heartbeat expose observability degradation.

## Reliability contracts

- Observability is not inline on the hosted application's success path. If Redis, SQLite, Nginx log ingestion or a collector fails, hosted requests and deploy operations continue.
- Bounded memory, queues, file reads, concurrency, timeouts, retries with capped exponential backoff and jitter, circuit breaking. No unbounded log replay. Record lost/late/unmapped counts and gaps.
- Read-only host agent uses least privileges; no web-process root, unrestricted Docker daemon access, arbitrary filename/command/query or user-provided URL.
- Rotation/truncation detection, inode + offset/checkpoint, single-reader lease and fencing. If exact-once recovery is not feasible, document at-least-once/dedup or best-effort semantics and coverage. Never imply precision unsupported by source.
- Treat UTC timestamps with synchronized system clock. Display local timezone in browser only.
