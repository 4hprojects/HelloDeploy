# 03 Traffic and active visitors

## Definition

An active visitor is an estimated distinct pseudonymous browser/session identifier that made an eligible request in the preceding five minutes, not a count of TCP connections, registered accounts, authenticated users or concurrent requests. Count per project. Separate human-likely, unknown/bot and raw request volume where data supports classification. Do not sum per-project distinct counts and call it global unique visitors.

Use an already lawful opaque session/analytics identifier only if available and permitted. Otherwise use a short-lived, server-generated keyed HMAC over minimized trusted network/client attributes only after privacy review; do not store raw IP/UA or send tracking tokens across tenants. If no approved identity signal exists, show visitor estimate unavailable rather than introduce cookies or fingerprinting. NAT/shared browsers, bots, cache and changing identifiers affect accuracy; explain in UI. Do not inject client SDK into hosted apps.

## Request events (proposed normalized contract)

```json
{
  "projectId": "p1",
  "environmentId": "e1",
  "observedAt": "2026-12-22T00:00:00Z",
  "status": 200,
  "durationMs": 45,
  "bytesOut": 1024,
  "bytesIn": 512,
  "visitorToken": "ephemeral-pseudonym",
  "trafficClass": "unknown"
}
```

Never ingest path/query, referrer, cookies, auth, body, credentials or full raw identifiers. Use the actual Nginx field meaning: request time vs upstream time, body bytes vs total wire bytes. Name metric accordingly. Cloudflare cache hits may bypass Nginx, tunnel and generator; disclose coverage. Trust forwarded headers only from audited trusted reverse proxy chain; strip spoofed identity at boundaries. Count requests once at chosen ingress, not both edge and upstream.

## Calculations

| Metric                   | Formula                                                                                 |
| ------------------------ | --------------------------------------------------------------------------------------- |
| Request rate             | count / actual covered seconds (RPS)                                                    |
| Peak traffic             | max of defined sub-bucket RPS (record interval, proposed 1 min)                         |
| 4xx / 5xx                | counts and percentages over eligible requests; show both separately                     |
| Response time            | sum duration/count; p50/p95/p99 derived from merged histogram; no averaging percentiles |
| Bandwidth                | sum bytes, and bytes / covered seconds; separate inbound/outbound                       |
| Visitors now             | Redis ZSET distinct tokens with score > now-300s and <= now; atomically trim and count  |
| Historical visitor trend | snapshot/peak of active visitor window, NOT daily unique visitors                       |

Include project, environment, bucket boundaries, coverage and source fields. Proposed histogram bounds ms: 10,25,50,100,250,500,1000,2500,5000,10000,+Inf; freeze schema per version. Empty bucket with observed zero traffic differs from unavailable bucket.

## Redis strategy

Use per-project/environment key namespace with opaque validated IDs; sorted-set updates use server clock, trim scores at <=now-300s, expiry beyond window (proposed 600s), bounded cardinality/memory with dropped count. Atomic update/prune or equivalent. No production-wide KEYS scans; scan registry or explicit index. Track bot exclusions and sampling policy. Rate-limit administrative reads. A project that hits cap reports approximate/incomplete, not exact.

## Acceptance

Synthetic known requests across two projects confirm isolation, counts/status/bytes, interval boundaries, unknown mapping; repeated token counts once, expires at five minutes; unavailable identity yields null; log rotation and spool restart tests prove coverage behavior. At 100 req/s continuous, 8,640,000 raw requests/day reduce to 1,440 one-minute buckets/day per series (about 99.98% fewer records, illustrative, excludes other dimensions and overhead).
