import { chmodSync, mkdirSync, statSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { dirname } from 'node:path';

import {
  MetricQuality,
  OBSERVABILITY_SCHEMA_VERSION,
  RESOLUTION_MS,
  emptyHistogram,
  mergeHistograms,
} from '@hellodeploy/contracts';

const PURGE_BATCH = 5000;
const PURGE_MAX_BATCHES = 20;
// A minute is rolled into its hour only once the hour ended this long ago, so
// the last minute bucket (closed 15 s after its end) is surely written.
const ROLLUP_LAG_MS = 2 * 60_000;

const MIGRATIONS = [
  {
    version: 1,
    sql: `
CREATE TABLE traffic_bucket (
  resolution TEXT NOT NULL CHECK (resolution IN ('minute','hour','day')),
  scope_id TEXT NOT NULL,
  start_ms INTEGER NOT NULL,
  schema_version INTEGER NOT NULL,
  requests INTEGER NOT NULL,
  s1xx INTEGER NOT NULL, s2xx INTEGER NOT NULL, s3xx INTEGER NOT NULL,
  s4xx INTEGER NOT NULL, s5xx INTEGER NOT NULL,
  duration_sum_ms INTEGER NOT NULL,
  histogram_json TEXT NOT NULL,
  upstream_sum_ms INTEGER NOT NULL,
  upstream_count INTEGER NOT NULL,
  bytes_in INTEGER NOT NULL,
  bytes_out INTEGER NOT NULL,
  class_human INTEGER NOT NULL, class_bot INTEGER NOT NULL, class_unknown INTEGER NOT NULL,
  peak_rps INTEGER NOT NULL,
  visitors_peak INTEGER,
  covered_seconds INTEGER NOT NULL,
  quality TEXT NOT NULL,
  updated_ms INTEGER NOT NULL,
  PRIMARY KEY (resolution, scope_id, start_ms, schema_version)
);
CREATE INDEX traffic_retention ON traffic_bucket (resolution, start_ms);
CREATE TABLE ingest_bucket (
  resolution TEXT NOT NULL,
  start_ms INTEGER NOT NULL,
  covered_seconds INTEGER NOT NULL,
  expected_seconds INTEGER NOT NULL,
  quality TEXT NOT NULL,
  updated_ms INTEGER NOT NULL,
  PRIMARY KEY (resolution, start_ms)
);
CREATE TABLE resource_bucket (
  resolution TEXT NOT NULL,
  scope TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  metric TEXT NOT NULL,
  start_ms INTEGER NOT NULL,
  sample_count INTEGER NOT NULL,
  value_sum REAL NOT NULL,
  value_min REAL NOT NULL,
  value_max REAL NOT NULL,
  updated_ms INTEGER NOT NULL,
  PRIMARY KEY (resolution, scope, scope_id, metric, start_ms)
);
CREATE INDEX resource_retention ON resource_bucket (resolution, start_ms);
CREATE TABLE rollup_checkpoint (
  job TEXT PRIMARY KEY,
  until_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL
);
CREATE TABLE performance_report (
  report_id TEXT PRIMARY KEY,
  created_ms INTEGER NOT NULL,
  profile TEXT NOT NULL,
  environment TEXT NOT NULL,
  commit_sha TEXT,
  result TEXT NOT NULL,
  summary_json TEXT NOT NULL,
  expires_ms INTEGER NOT NULL
);
CREATE INDEX report_created ON performance_report (created_ms);
`,
  },
];

/**
 * Long-term aggregate history in a worker-owned SQLite file (decision D16).
 * Single writer, WAL, versioned migrations, idempotent upserts, rollups over
 * finalized UTC intervals with checkpoints, and bounded purges that only
 * touch intervals already rolled up. Holds counters, sums and histograms;
 * never a request, path or visitor token.
 *
 * `node:sqlite` is loaded lazily: where it is unavailable, `openHistoryStore`
 * rejects and the caller runs without history.
 */
export async function openHistoryStore({
  path,
  logger = null,
  nowMs = () => Date.now(),
  minFreeBytes = 1024 * 1024 * 1024,
  readFreeBytes = defaultFreeBytes,
}) {
  const { DatabaseSync, backup } = await import('node:sqlite');
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true, mode: 0o750 });
  }
  const db = new DatabaseSync(path);
  if (path !== ':memory:') {
    chmodSync(path, 0o600);
  }
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  // node:sqlite is synchronous: a lock wait blocks the worker's event loop
  // (and BullMQ's heartbeats). The worker is the only writer, so a lock can
  // only come from an operator tool; give up quickly and retry next minute.
  db.exec('PRAGMA busy_timeout = 250');
  migrate(db, nowMs);

  const status = {
    lastWriteMs: null,
    lastError: null,
    isDiskGuarded: false,
    skippedWrites: 0,
  };

  async function guardDisk() {
    if (path === ':memory:') {
      return true;
    }
    const free = await readFreeBytes(dirname(path)).catch(() => null);
    status.isDiskGuarded = free !== null && free < minFreeBytes;
    if (status.isDiskGuarded) {
      status.skippedWrites += 1;
    }
    return !status.isDiskGuarded;
  }

  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      // SQLite rolls back by itself on some errors (SQLITE_FULL among them);
      // report the original cause, not the failed second rollback.
      if (db.isTransaction) {
        db.exec('ROLLBACK');
      }
      throw error;
    }
  }

  async function guardedWrite(label, work) {
    if (!(await guardDisk())) {
      return false;
    }
    try {
      transaction(work);
      status.lastWriteMs = nowMs();
      status.lastError = null;
      return true;
    } catch (error) {
      status.lastError = `${label}: ${String(error.message).split('\n')[0].slice(0, 160)}`;
      logger?.warn('Observability: history write failed', { label, error: error.message });
      return false;
    }
  }

  const upsertTraffic = db.prepare(`
INSERT INTO traffic_bucket VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
ON CONFLICT (resolution, scope_id, start_ms, schema_version) DO UPDATE SET
  requests=excluded.requests, s1xx=excluded.s1xx, s2xx=excluded.s2xx, s3xx=excluded.s3xx,
  s4xx=excluded.s4xx, s5xx=excluded.s5xx, duration_sum_ms=excluded.duration_sum_ms,
  histogram_json=excluded.histogram_json, upstream_sum_ms=excluded.upstream_sum_ms,
  upstream_count=excluded.upstream_count, bytes_in=excluded.bytes_in, bytes_out=excluded.bytes_out,
  class_human=excluded.class_human, class_bot=excluded.class_bot,
  class_unknown=excluded.class_unknown, peak_rps=excluded.peak_rps,
  visitors_peak=excluded.visitors_peak, covered_seconds=excluded.covered_seconds,
  quality=excluded.quality, updated_ms=excluded.updated_ms`);
  const upsertIngest = db.prepare(`
INSERT INTO ingest_bucket VALUES (?,?,?,?,?,?)
ON CONFLICT (resolution, start_ms) DO UPDATE SET covered_seconds=excluded.covered_seconds,
  expected_seconds=excluded.expected_seconds, quality=excluded.quality, updated_ms=excluded.updated_ms`);
  const upsertResource = db.prepare(`
INSERT INTO resource_bucket VALUES (?,?,?,?,?,?,?,?,?,?)
ON CONFLICT (resolution, scope, scope_id, metric, start_ms) DO UPDATE SET
  sample_count=excluded.sample_count, value_sum=excluded.value_sum,
  value_min=excluded.value_min, value_max=excluded.value_max, updated_ms=excluded.updated_ms`);

  function writeTrafficRow(resolution, row) {
    upsertTraffic.run(
      resolution,
      row.scopeId,
      row.startMs,
      OBSERVABILITY_SCHEMA_VERSION,
      row.requests,
      row.status['1xx'],
      row.status['2xx'],
      row.status['3xx'],
      row.status['4xx'],
      row.status['5xx'],
      row.durationSumMs,
      JSON.stringify(row.histogram),
      row.upstreamSumMs,
      row.upstreamCount,
      row.bytesIn,
      row.bytesOut,
      row.classes.human,
      row.classes.bot,
      row.classes.unknown,
      row.peakRps,
      row.visitorsPeak ?? null,
      row.coveredSeconds,
      row.quality,
      nowMs(),
    );
  }

  function rollupInto(source, intoResolution) {
    const step = RESOLUTION_MS[intoResolution];
    const checkpointJob = `rollup:${intoResolution}`;
    const until = readCheckpoint(checkpointJob);
    const end = Math.floor((nowMs() - ROLLUP_LAG_MS) / step) * step;
    let start = until ?? firstStart(source, step);
    if (start === null) {
      return 0;
    }
    let rolled = 0;
    while (start + step <= end) {
      const intervalStart = start;
      transaction(() => {
        const rows = db
          .prepare(
            'SELECT * FROM traffic_bucket WHERE resolution = ? AND start_ms >= ? AND start_ms < ? AND schema_version = ?',
          )
          .all(source, intervalStart, intervalStart + step, OBSERVABILITY_SCHEMA_VERSION);
        for (const merged of mergeTrafficRows(rows.map(toTrafficRow), intervalStart)) {
          writeTrafficRow(intoResolution, merged);
        }
        const ingest = db
          .prepare(
            'SELECT covered_seconds, quality FROM ingest_bucket WHERE resolution = ? AND start_ms >= ? AND start_ms < ?',
          )
          .all(source, intervalStart, intervalStart + step);
        if (ingest.length > 0) {
          const covered = ingest.reduce((sum, r) => sum + r.covered_seconds, 0);
          const expected = step / 1000;
          const isComplete =
            covered >= expected && ingest.every((r) => r.quality === MetricQuality.COMPLETE);
          upsertIngest.run(
            intoResolution,
            intervalStart,
            covered,
            expected,
            isComplete ? MetricQuality.COMPLETE : MetricQuality.PARTIAL,
            nowMs(),
          );
        }
        rollupResources(source, intoResolution, intervalStart, step);
        writeCheckpoint(checkpointJob, intervalStart + step);
      });
      start += step;
      rolled += 1;
    }
    return rolled;
  }

  function rollupResources(source, intoResolution, intervalStart, step) {
    const rows = db
      .prepare(
        `SELECT scope, scope_id, metric, SUM(sample_count) AS n, SUM(value_sum) AS s,
                MIN(value_min) AS lo, MAX(value_max) AS hi
         FROM resource_bucket WHERE resolution = ? AND start_ms >= ? AND start_ms < ?
         GROUP BY scope, scope_id, metric`,
      )
      .all(source, intervalStart, intervalStart + step);
    for (const row of rows) {
      upsertResource.run(
        intoResolution,
        row.scope,
        row.scope_id,
        row.metric,
        intervalStart,
        row.n,
        row.s,
        row.lo,
        row.hi,
        nowMs(),
      );
    }
  }

  function firstStart(resolution, step) {
    const row = db
      .prepare(
        `SELECT MIN(start_ms) AS m FROM (
           SELECT start_ms FROM traffic_bucket WHERE resolution = ?1
           UNION ALL SELECT start_ms FROM ingest_bucket WHERE resolution = ?1
           UNION ALL SELECT start_ms FROM resource_bucket WHERE resolution = ?1)`,
      )
      .get(resolution);
    return row?.m === null || row?.m === undefined ? null : Math.floor(row.m / step) * step;
  }

  function readCheckpoint(job) {
    return (
      db.prepare('SELECT until_ms FROM rollup_checkpoint WHERE job = ?').get(job)?.until_ms ?? null
    );
  }

  function writeCheckpoint(job, untilMs) {
    db.prepare(
      `INSERT INTO rollup_checkpoint VALUES (?,?,?)
       ON CONFLICT (job) DO UPDATE SET until_ms=excluded.until_ms, updated_ms=excluded.updated_ms`,
    ).run(job, untilMs, nowMs());
  }

  function purgeTable(table, resolution, beforeMs) {
    let removed = 0;
    for (let batch = 0; batch < PURGE_MAX_BATCHES; batch += 1) {
      const { changes } = db
        .prepare(
          `DELETE FROM ${table} WHERE rowid IN (
             SELECT rowid FROM ${table} WHERE resolution = ? AND start_ms < ? LIMIT ${PURGE_BATCH})`,
        )
        .run(resolution, beforeMs);
      removed += Number(changes);
      if (Number(changes) < PURGE_BATCH) {
        break;
      }
    }
    return removed;
  }

  return {
    status,

    /** Minutes closed by the traffic service, with the visitor count at close. */
    async writeTrafficMinutes({ ingest, buckets }, visitorsAt = () => null) {
      return guardedWrite('traffic', () => {
        for (const minute of ingest) {
          upsertIngest.run(
            'minute',
            minute.startMs,
            minute.coveredSeconds,
            60,
            minute.quality,
            nowMs(),
          );
        }
        for (const bucket of buckets) {
          writeTrafficRow('minute', { ...bucket, visitorsPeak: visitorsAt(bucket.scopeId) });
        }
      });
    },

    /** Closed per-minute resource gauges: [{ scope, scopeId, metric, startMs, count, sum, min, max }]. */
    async writeResourceMinutes(rows) {
      return guardedWrite('resources', () => {
        for (const row of rows) {
          upsertResource.run(
            'minute',
            row.scope,
            row.scopeId,
            row.metric,
            row.startMs,
            row.count,
            row.sum,
            row.min,
            row.max,
            nowMs(),
          );
        }
      });
    },

    /** Roll completed minutes into hours, then hours into days. Safe to rerun. */
    rollup() {
      try {
        return {
          hours: rollupInto('minute', 'hour'),
          days: rollupInto('hour', 'day'),
        };
      } catch (error) {
        status.lastError = `rollup: ${String(error.message).slice(0, 160)}`;
        logger?.warn('Observability: rollup failed', { error: error.message });
        return null;
      }
    },

    /**
     * Delete buckets past retention, never beyond what has been rolled up:
     * minutes only before the hour checkpoint, hours only before the day
     * checkpoint. Days and reports go once past their own retention.
     */
    purge(retention) {
      const now = nowMs();
      const day = RESOLUTION_MS.day;
      const hourCheckpoint = readCheckpoint('rollup:hour') ?? 0;
      const dayCheckpoint = readCheckpoint('rollup:day') ?? 0;
      const minuteBefore = Math.min(now - retention.minuteDays * day, hourCheckpoint);
      const hourBefore = Math.min(now - retention.hourDays * day, dayCheckpoint);
      const dayBefore = now - retention.dayDays * day;
      const removed = { minute: 0, hour: 0, day: 0, reports: 0 };
      try {
        for (const table of ['traffic_bucket', 'ingest_bucket', 'resource_bucket']) {
          removed.minute += purgeTable(table, 'minute', minuteBefore);
          removed.hour += purgeTable(table, 'hour', hourBefore);
          removed.day += purgeTable(table, 'day', dayBefore);
        }
        removed.reports = Number(
          db.prepare('DELETE FROM performance_report WHERE expires_ms < ?').run(now).changes,
        );
      } catch (error) {
        status.lastError = `purge: ${String(error.message).slice(0, 160)}`;
        logger?.warn('Observability: purge failed', { error: error.message });
      }
      return removed;
    },

    /** Traffic rows for one scope at one resolution, oldest first. */
    readTraffic(scopeId, resolution, fromMs, toMs) {
      return db
        .prepare(
          `SELECT * FROM traffic_bucket WHERE resolution = ? AND scope_id = ? AND start_ms >= ?
           AND start_ms < ? AND schema_version = ? ORDER BY start_ms`,
        )
        .all(resolution, scopeId, fromMs, toMs, OBSERVABILITY_SCHEMA_VERSION)
        .map(toTrafficRow);
    },

    readIngest(resolution, fromMs, toMs) {
      return db
        .prepare(
          'SELECT start_ms, covered_seconds, expected_seconds, quality FROM ingest_bucket WHERE resolution = ? AND start_ms >= ? AND start_ms < ? ORDER BY start_ms',
        )
        .all(resolution, fromMs, toMs)
        .map((r) => ({
          startMs: r.start_ms,
          coveredSeconds: r.covered_seconds,
          expectedSeconds: r.expected_seconds,
          quality: r.quality,
        }));
    },

    readResources(scope, scopeId, resolution, fromMs, toMs) {
      return db
        .prepare(
          `SELECT metric, start_ms, sample_count, value_sum, value_min, value_max FROM resource_bucket
           WHERE resolution = ? AND scope = ? AND scope_id = ? AND start_ms >= ? AND start_ms < ?
           ORDER BY start_ms`,
        )
        .all(resolution, scope, scopeId, fromMs, toMs)
        .map((r) => ({
          metric: r.metric,
          startMs: r.start_ms,
          count: r.sample_count,
          avg: r.sample_count > 0 ? r.value_sum / r.sample_count : null,
          min: r.value_min,
          max: r.value_max,
        }));
    },

    /** Scope ids with traffic or resource rows in a window, for chart materialization. */
    listScopes(resolution, fromMs) {
      return db
        .prepare(
          `SELECT DISTINCT 'traffic' AS kind, scope_id AS id, 'project' AS scope FROM traffic_bucket WHERE resolution = ?1 AND start_ms >= ?2
           UNION SELECT DISTINCT 'resource', scope_id, scope FROM resource_bucket WHERE resolution = ?1 AND start_ms >= ?2`,
        )
        .all(resolution, fromMs)
        .map((r) => ({ kind: r.kind, scope: r.scope, scopeId: r.id }));
    },

    async insertReport(report, reportDays) {
      return guardedWrite('report', () => {
        db.prepare(
          `INSERT INTO performance_report VALUES (?,?,?,?,?,?,?,?)
           ON CONFLICT (report_id) DO UPDATE SET summary_json=excluded.summary_json,
             result=excluded.result, expires_ms=excluded.expires_ms`,
        ).run(
          report.reportId,
          report.createdMs,
          report.profile,
          report.environment,
          report.commitSha ?? null,
          report.result,
          JSON.stringify(report.summary),
          report.createdMs + reportDays * RESOLUTION_MS.day,
        );
      });
    },

    /** Unexpired reports, newest first. */
    listReports(limit = 50) {
      return db
        .prepare(
          `SELECT report_id, created_ms, profile, environment, commit_sha, result, summary_json
           FROM performance_report WHERE expires_ms >= ? ORDER BY created_ms DESC LIMIT ?`,
        )
        .all(nowMs(), limit)
        .map((r) => ({
          reportId: r.report_id,
          createdAt: new Date(r.created_ms).toISOString(),
          profile: r.profile,
          environment: r.environment,
          commitSha: r.commit_sha,
          result: r.result,
          summary: JSON.parse(r.summary_json),
        }));
    },

    /** Consistent online snapshot to `destination` (a new file). */
    async backupTo(destination) {
      await backup(db, destination);
    },

    sizeBytes() {
      if (path === ':memory:') {
        return null;
      }
      let total = 0;
      for (const file of [path, `${path}-wal`, `${path}-shm`]) {
        try {
          total += statSync(file).size;
        } catch {
          // A missing WAL or shm file simply adds nothing.
        }
      }
      return total;
    },

    close() {
      db.close();
    },
  };
}

function migrate(db, nowMs) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_ms INTEGER NOT NULL)',
  );
  const applied = new Set(
    db
      .prepare('SELECT version FROM schema_migrations')
      .all()
      .map((r) => r.version),
  );
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) {
      continue;
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(migration.sql);
      db.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(migration.version, nowMs());
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}

export const LATEST_SCHEMA_MIGRATION = MIGRATIONS.at(-1).version;

async function defaultFreeBytes(directory) {
  const stats = await statfs(directory);
  return stats.bavail * stats.bsize;
}

function toTrafficRow(r) {
  return {
    scopeId: r.scope_id,
    startMs: r.start_ms,
    requests: r.requests,
    status: { '1xx': r.s1xx, '2xx': r.s2xx, '3xx': r.s3xx, '4xx': r.s4xx, '5xx': r.s5xx },
    durationSumMs: r.duration_sum_ms,
    histogram: JSON.parse(r.histogram_json),
    upstreamSumMs: r.upstream_sum_ms,
    upstreamCount: r.upstream_count,
    bytesIn: r.bytes_in,
    bytesOut: r.bytes_out,
    classes: { human: r.class_human, bot: r.class_bot, unknown: r.class_unknown },
    peakRps: r.peak_rps,
    visitorsPeak: r.visitors_peak,
    coveredSeconds: r.covered_seconds,
    quality: r.quality,
  };
}

/** Merge finer rows per scope: sums for counters, merged histograms, maxima for peaks. */
export function mergeTrafficRows(rows, startMs) {
  const byScope = new Map();
  for (const row of rows) {
    let merged = byScope.get(row.scopeId);
    if (!merged) {
      merged = {
        scopeId: row.scopeId,
        startMs,
        requests: 0,
        status: { '1xx': 0, '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0 },
        durationSumMs: 0,
        histogram: emptyHistogram(),
        upstreamSumMs: 0,
        upstreamCount: 0,
        bytesIn: 0,
        bytesOut: 0,
        classes: { human: 0, bot: 0, unknown: 0 },
        peakRps: 0,
        visitorsPeak: null,
        coveredSeconds: 0,
        quality: MetricQuality.COMPLETE,
      };
      byScope.set(row.scopeId, merged);
    }
    merged.requests += row.requests;
    for (const key of Object.keys(merged.status)) {
      merged.status[key] += row.status[key];
    }
    merged.durationSumMs += row.durationSumMs;
    mergeHistograms(merged.histogram, row.histogram);
    merged.upstreamSumMs += row.upstreamSumMs;
    merged.upstreamCount += row.upstreamCount;
    merged.bytesIn += row.bytesIn;
    merged.bytesOut += row.bytesOut;
    for (const key of Object.keys(merged.classes)) {
      merged.classes[key] += row.classes[key];
    }
    merged.peakRps = Math.max(merged.peakRps, row.peakRps);
    if (row.visitorsPeak !== null) {
      merged.visitorsPeak = Math.max(merged.visitorsPeak ?? 0, row.visitorsPeak);
    }
    merged.coveredSeconds += row.coveredSeconds;
    if (row.quality !== MetricQuality.COMPLETE) {
      merged.quality = MetricQuality.PARTIAL;
    }
  }
  return [...byScope.values()];
}
