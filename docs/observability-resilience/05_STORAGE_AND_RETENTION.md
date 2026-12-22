# 05 Storage and retention

## Data owners

Redis: live 5-minute window, cached samples, leases, bounded queue if needed. SQLite: historical numeric aggregates and report index (or project-native durable artifact path). MongoDB: authoritative existing projects/accounts/deployments/events, optionally reuse incident records and audit infrastructure. Do not migrate authentication to SQLite.

## Proposed SQLite DDL shape (adapt after audit)

```sql
CREATE TABLE metric_bucket (
  resolution TEXT NOT NULL CHECK(resolution IN ('minute','hour','day')),
  scope TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  metric TEXT NOT NULL,
  start_ms INTEGER NOT NULL,
  schema_version INTEGER NOT NULL,
  sample_count INTEGER NOT NULL,
  value_sum REAL,
  value_min REAL,
  value_max REAL,
  histogram_json TEXT,
  covered_seconds REAL NOT NULL,
  quality TEXT NOT NULL,
  updated_ms INTEGER NOT NULL,
  PRIMARY KEY(resolution,scope,scope_id,metric,start_ms,schema_version)
);
CREATE INDEX metric_retention ON metric_bucket(resolution,start_ms);
CREATE TABLE rollup_checkpoint (
  job TEXT PRIMARY KEY, until_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL
);
```

Supplement with normalized traffic bucket dimensions and numeric integer counts/bytes if generic schema cannot preserve precision; use explicit project+environment or canonical scoped ID. Required traffic fields: request_count, status-class counts, duration_sum/count/histogram, bytes in/out, observed coverage, peak minute RPS, active peak/snapshot and quality. No visitor tokens in history. Version schema, use parameterized queries and migrations with backup. Single batched writer, bounded busy timeout, transactions and measured WAL behavior; audit local filesystem support. Read connections may be read-only. Never expose DB file via web root. Permissions restrict runtime account. Monitor DB + WAL + free space.

## Retention

| Resolution             |   Default |
| ---------------------- | --------: |
| Active activity window | 5 minutes |
| Minute                 |    7 days |
| Hour                   |   90 days |
| Day                    |  365 days |
| Performance reports    |  365 days |

All configurable with validation, upper/lower limits derived from resource budget. UTC aligned half-open interval [start,end). Persist the effective config and log changes. Roll up minute -> hour -> day before purge, only finalized buckets with coverage. Sum additive counters, merge histograms by bucket, min/max extrema, weighted averages via sum/count; peak active/RPS max, not sum. Use transaction + checkpoint and replacement/upsert from stable source intervals so reruns are idempotent. Avoid rolling up partially retained intervals; flag incomplete coverage. Purge in bounded batches and only after required rollup is committed; avoid expensive full VACUUM in request path. Test clock skew and crash between flush/checkpoint. If disk is critically low, throttle/stop history writes and alert, not app writes.

## Sizing

Minute 10,080 buckets/series across 7 days; hour 2,160 across 90 days; day 365 across 365 days. Total 12,605 logical buckets per series at full retention, before dimensions, indexes, WAL and report overhead; benchmark bytes/row and project cardinality to calculate storage. Back up consistent SQLite snapshot and restore to isolated location; Redis live windows may reset transparently. Preserve Mongo data via existing policy. Retention changes that shorten already stored data or destructive migration require approval before actual production purge.
