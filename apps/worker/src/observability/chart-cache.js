import {
  MAX_CHART_POINTS,
  OBSERVABILITY_RANGES,
  RESOLUTION_MS,
  chartKey,
  histogramQuantile,
} from '@hellodeploy/contracts';

import { mergeTrafficRows } from './history-store.js';

const REFRESH_MS = Object.freeze({ minute: 60_000, hour: 600_000, day: 3_600_000 });
const TTL_SECONDS = Object.freeze({ minute: 300, hour: 1800, day: 7200 });

/**
 * Materializes bounded chart series from the SQLite history into Redis
 * (decision D17), so the web process reads history without opening the
 * worker's database and every administrator shares one computed copy.
 * A bucket the feed did not cover becomes a gap point, never a zero.
 */
export function createChartCache({ store, redis, logger = null, nowMs = () => Date.now() }) {
  const lastRun = new Map();

  function materializeRange(range, spec) {
    const step = RESOLUTION_MS[spec.resolution];
    const to = Math.floor(nowMs() / step) * step;
    const from = to - spec.seconds * 1000;
    const scopes = store.listScopes(spec.resolution, from);
    const ingest = store.readIngest(spec.resolution, from, to);
    const writes = [];
    for (const { kind, scope, scopeId } of scopes) {
      if (kind === 'traffic') {
        const rows = store.readTraffic(scopeId, spec.resolution, from, to);
        writes.push([
          chartKey('traffic', scopeId, range),
          trafficSeries({ rows, ingest, step, range, resolution: spec.resolution, scopeId }),
        ]);
      } else {
        const rows = store.readResources(scope, scopeId, spec.resolution, from, to);
        writes.push([
          chartKey(`resource-${scope}`, scopeId, range),
          resourceSeries({ rows, step, range, resolution: spec.resolution, scope, scopeId }),
        ]);
      }
    }
    return writes;
  }

  return {
    /** Refresh every range that is due; returns the number of keys written. */
    async refresh() {
      let written = 0;
      // Commands queue on the shared connection while Redis is away; skip
      // the round and retry on the next maintenance pass instead.
      if (redis.status !== undefined && redis.status !== 'ready') {
        return written;
      }
      for (const [range, spec] of Object.entries(OBSERVABILITY_RANGES)) {
        const due = (lastRun.get(range) ?? 0) + REFRESH_MS[spec.resolution];
        if (nowMs() < due) {
          continue;
        }
        try {
          const writes = materializeRange(range, spec);
          if (writes.length > 0) {
            const generatedAt = new Date(nowMs()).toISOString();
            const pipeline = redis.pipeline();
            for (const [key, payload] of writes) {
              pipeline.set(
                key,
                JSON.stringify({ ...payload, generatedAt }),
                'EX',
                TTL_SECONDS[spec.resolution],
              );
            }
            await pipeline.exec();
            written += writes.length;
          }
          lastRun.set(range, nowMs());
        } catch (error) {
          logger?.warn('Observability: chart refresh failed', { range, error: error.message });
        }
      }
      return written;
    },
  };
}

/** Group consecutive bucket starts so no series exceeds MAX_CHART_POINTS. */
function stride(step, from, to) {
  const buckets = Math.ceil((to - from) / step);
  return Math.max(1, Math.ceil(buckets / MAX_CHART_POINTS));
}

export function trafficSeries({ rows, ingest, step, range, resolution, scopeId }) {
  const factor = stride(step, ingest[0]?.startMs ?? 0, (ingest.at(-1)?.startMs ?? 0) + step);
  const groupStep = step * factor;
  const groups = new Map();
  for (const coverage of ingest) {
    const start = Math.floor(coverage.startMs / groupStep) * groupStep;
    const group = groups.get(start) ?? {
      coveredSeconds: 0,
      expectedSeconds: 0,
      isPartial: false,
      rows: [],
    };
    group.coveredSeconds += coverage.coveredSeconds;
    group.expectedSeconds += coverage.expectedSeconds;
    group.isPartial ||= coverage.quality !== 'complete';
    groups.set(start, group);
  }
  for (const row of rows) {
    const start = Math.floor(row.startMs / groupStep) * groupStep;
    // A traffic row without ingest coverage cannot happen in practice; keep it visible anyway.
    const group = groups.get(start) ?? {
      coveredSeconds: row.coveredSeconds,
      expectedSeconds: 0,
      isPartial: true,
      rows: [],
    };
    group.rows.push(row);
    groups.set(start, group);
  }
  const points = [...groups.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([start, group]) => {
      if (group.coveredSeconds === 0) {
        return { t: new Date(start).toISOString(), gap: true };
      }
      const [merged] = mergeTrafficRows(group.rows, start);
      const requests = merged?.requests ?? 0;
      return {
        t: new Date(start).toISOString(),
        requests,
        rps: round(requests / group.coveredSeconds, 3),
        peakRps: merged?.peakRps ?? 0,
        error4xxPercent: requests ? round((merged.status['4xx'] / requests) * 100, 2) : null,
        error5xxPercent: requests ? round((merged.status['5xx'] / requests) * 100, 2) : null,
        avgMs: requests ? Math.round(merged.durationSumMs / requests) : null,
        p95Ms: merged ? histogramQuantile(merged.histogram, 0.95) : null,
        bytesIn: merged?.bytesIn ?? 0,
        bytesOut: merged?.bytesOut ?? 0,
        bytesOutPerSecond: round((merged?.bytesOut ?? 0) / group.coveredSeconds, 1),
        visitorsPeak: merged?.visitorsPeak ?? null,
        coverage: round(group.coveredSeconds / Math.max(group.expectedSeconds, 1), 3),
        quality: group.isPartial ? 'partial' : 'complete',
      };
    });
  return {
    kind: 'traffic',
    scopeId,
    range,
    resolution,
    pointSeconds: groupStep / 1000,
    source: 'sqlite-history',
    units: { rps: 'requests/s', avgMs: 'ms', p95Ms: 'ms', bytesOutPerSecond: 'bytes/s' },
    points,
  };
}

export function resourceSeries({ rows, step, range, resolution, scope, scopeId }) {
  const first = rows[0]?.startMs ?? 0;
  const last = (rows.at(-1)?.startMs ?? 0) + step;
  const groupStep = step * stride(step, first, last);
  const series = {};
  for (const row of rows) {
    const start = Math.floor(row.startMs / groupStep) * groupStep;
    const metric = (series[row.metric] ??= new Map());
    const point = metric.get(start) ?? { count: 0, sum: 0, max: null };
    point.count += row.count;
    point.sum += (row.avg ?? 0) * row.count;
    point.max = point.max === null ? row.max : Math.max(point.max, row.max);
    metric.set(start, point);
  }
  const metrics = {};
  for (const [metric, points] of Object.entries(series)) {
    metrics[metric] = [...points.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([start, p]) => ({
        t: new Date(start).toISOString(),
        avg: p.count ? round(p.sum / p.count, 2) : null,
        max: p.max,
      }));
  }
  return {
    kind: 'resource',
    scope,
    scopeId,
    range,
    resolution,
    pointSeconds: groupStep / 1000,
    source: 'sqlite-history',
    metrics,
  };
}

function round(value, digits) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
