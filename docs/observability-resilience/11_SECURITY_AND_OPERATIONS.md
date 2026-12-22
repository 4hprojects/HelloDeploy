# 11 Security, privacy and operations

## Trust boundaries

- Admin authorization on every API, history query, settings write, SSE connection and report download. Use existing MongoDB-backed auth/session roles; admin is not implied by login. Tenant scope checked server-side; hide other project IDs and data. Preserve CSRF protection, session expiration, rate limits, secure cookies and existing audit.
- No public metrics/dashboard endpoint without explicit separate scope. Expose only bounded sanitized summaries. No arbitrary user-controlled URLs (SSRF), shell commands, Docker socket, paths, SQL fragments or raw metric expressions. Parameterize queries and normalize identifiers; validate report names and file root.
- No raw IP, full UA, cookies, OAuth/API tokens, environment secrets, query strings, body content, personal account details or sensitive URLs in telemetry. Redact errors, logs, incident messages and test reports. No cross-project visitor joins or visitor identity exports.
- Redis namespace/ACL, bounded TTL/capacity; local SQLite restrictive permissions, non-web-root location, compatible backup and restore. Do not change Redis eviction policy globally as part of this feature. Keep existing production services and queues unaffected.
- Audit settings and acknowledgements: actor, previous/new value (redacted), scope, timestamp, result; no secrets. Validate bounded settings and protect changes that shorten retention.
- New packages reviewed for license, maintenance, compatibility, vulnerabilities and lockfile impact. Do not execute arbitrary internet install scripts.

## Operational checklist

Collector heartbeat and last-success/lag, dead-letter/drop counts, DB size/WAL, disk/inodes, Redis memory, alert state and failure trends. Provide config dictionary, startup/shutdown instructions, upgrade/rollback and restoration procedures. Default new collectors and tests disabled until staged validation or existing feature-safe conditions. Proposed flags for traffic/history/alerts/reports/test harness map to existing flag system. Safe defaults fallback to existing monitoring.

## Failure playbook

| Condition                   | Operator action                                                                                         |
| --------------------------- | ------------------------------------------------------------------------------------------------------- |
| Collector stale             | verify heartbeat, permissions, time sync, log rotation; restart only via approved operator path         |
| Redis pressure              | inspect namespace and cap, pause new telemetry keys if required; never flush entire Redis               |
| SQLite full/lock            | pause historical writes, check disk, backup and use maintenance window; never delete arbitrary DB files |
| Traffic attribution unknown | review registered domain mappings, report coverage gap                                                  |
| Alert storm                 | authorized maintenance window/dedup adjustment with audit, not disabling underlying security            |
| Test abort                  | stop generator, remove toxic, verify clean target and service health                                    |
| Data exposure               | disable affected access path, preserve evidence, escalate owner, follow incident process                |
