import {
  MetricQuality,
  TrafficClass,
  emptyHistogram,
  histogramQuantile,
  histogramSlot,
  mergeHistograms,
} from '@hellodeploy/contracts';

const MINUTE_MS = 60_000;
// nginx stamps a record when the response completes and sends it at once, so
// records arrive within milliseconds; the grace absorbs scheduling jitter.
const DEFAULT_GRACE_MS = 15_000;
const FUTURE_TOLERANCE_MS = 5_000;
const WINDOW_MINUTES = 5;

/**
 * Accumulates request events into one bucket per scope per UTC minute and
 * closes each minute once its grace period has passed. Only counts, sums and
 * a histogram are kept; no request is retained.
 *
 * Every closed minute also yields an ingest record with the seconds the feed
 * was listening, so a minute with no requests reads as zero traffic when it
 * was covered and as a gap when it was not.
 */
export function createTrafficAggregator({ graceMs = DEFAULT_GRACE_MS, startMs }) {
  const open = new Map();
  const windows = new Map();
  let nextMinute = floorMinute(startMs);
  let latestClosed = null;
  let ingestWindow = [];
  const counters = { late: 0, future: 0 };

  function bucketFor(minute, scopeId) {
    let scopes = open.get(minute);
    if (!scopes) {
      scopes = new Map();
      open.set(minute, scopes);
    }
    let bucket = scopes.get(scopeId);
    if (!bucket) {
      bucket = createBucket(minute, scopeId);
      scopes.set(scopeId, bucket);
    }
    return bucket;
  }

  return {
    counters,

    /** Add one event; false when it is too late, from the future, or before start. */
    record(event, scopeId, trafficClass, nowMs) {
      if (event.observedAtMs > nowMs + FUTURE_TOLERANCE_MS) {
        counters.future += 1;
        return false;
      }
      const minute = floorMinute(event.observedAtMs);
      if (minute < nextMinute) {
        counters.late += 1;
        return false;
      }
      const bucket = bucketFor(minute, scopeId);
      bucket.requests += 1;
      bucket.status[statusClass(event.status)] += 1;
      bucket.durationSumMs += event.durationMs;
      bucket.histogram[histogramSlot(event.durationMs)] += 1;
      if (event.upstreamMs !== null) {
        bucket.upstreamSumMs += event.upstreamMs;
        bucket.upstreamCount += 1;
      }
      bucket.bytesIn += event.bytesIn;
      bucket.bytesOut += event.bytesOut;
      bucket.classes[trafficClass] += 1;
      bucket.perSecond[Math.floor((event.observedAtMs - minute) / 1000)] += 1;
      return true;
    },

    /**
     * Close every minute whose grace has passed.
     * @param {number} nowMs
     * @param {(minuteStartMs: number) => {coveredSeconds: number, quality: string}} coverageOf
     * @returns {{ingest: object[], buckets: object[]}} closed records, oldest first
     */
    closeDue(nowMs, coverageOf) {
      const ingest = [];
      const buckets = [];
      while (nextMinute + MINUTE_MS + graceMs <= nowMs) {
        const minute = nextMinute;
        const coverage = coverageOf(minute);
        const scopes = open.get(minute) ?? new Map();
        open.delete(minute);
        ingest.push({ startMs: minute, ...coverage, scopes: scopes.size });
        for (const bucket of scopes.values()) {
          const closed = finalize(bucket, coverage);
          buckets.push(closed);
          const window = windows.get(bucket.scopeId) ?? [];
          window.push(closed);
          windows.set(bucket.scopeId, window);
        }
        latestClosed = { startMs: minute, ...coverage };
        ingestWindow.push(latestClosed);
        nextMinute += MINUTE_MS;
      }
      ingestWindow = ingestWindow.slice(-WINDOW_MINUTES);
      for (const [scopeId, window] of windows) {
        const kept = window.filter((b) => b.startMs >= nextMinute - WINDOW_MINUTES * MINUTE_MS);
        if (kept.length === 0) {
          windows.delete(scopeId);
        } else {
          windows.set(scopeId, kept);
        }
      }
      return { ingest, buckets };
    },

    /**
     * Per-scope figures for the last closed minute and the last five closed
     * minutes. A scope absent from a covered minute had zero requests.
     */
    summarize() {
      if (!latestClosed) {
        return { latestMinute: null, scopes: [] };
      }
      const windowCoverage = {
        coveredSeconds: ingestWindow.reduce((sum, m) => sum + m.coveredSeconds, 0),
        isPartial: ingestWindow.some((m) => m.quality !== MetricQuality.COMPLETE),
      };
      const lastCoverage = {
        coveredSeconds: latestClosed.coveredSeconds,
        isPartial: latestClosed.quality !== MetricQuality.COMPLETE,
      };
      const scopes = [];
      for (const [scopeId, window] of windows) {
        const last = window.filter((b) => b.startMs === latestClosed.startMs);
        scopes.push({
          scopeId,
          lastMinute: toFigures(last, lastCoverage),
          window5m: toFigures(window, windowCoverage),
        });
      }
      return { latestMinute: latestClosed, scopes };
    },
  };
}

function floorMinute(ms) {
  return Math.floor(ms / MINUTE_MS) * MINUTE_MS;
}

function statusClass(status) {
  return `${Math.floor(status / 100)}xx`;
}

function createBucket(startMs, scopeId) {
  return {
    startMs,
    scopeId,
    requests: 0,
    status: { '1xx': 0, '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0 },
    durationSumMs: 0,
    histogram: emptyHistogram(),
    upstreamSumMs: 0,
    upstreamCount: 0,
    bytesIn: 0,
    bytesOut: 0,
    classes: { [TrafficClass.HUMAN]: 0, [TrafficClass.BOT]: 0, [TrafficClass.UNKNOWN]: 0 },
    perSecond: new Array(60).fill(0),
  };
}

function finalize(bucket, coverage) {
  const { perSecond, ...rest } = bucket;
  return {
    ...rest,
    peakRps: Math.max(...perSecond),
    coveredSeconds: coverage.coveredSeconds,
    quality: coverage.quality,
  };
}

/**
 * Derived figures over closed buckets. Rates divide by the seconds the feed
 * was listening across the whole window (`coverage`), including minutes in
 * which this scope had no requests.
 */
export function toFigures(buckets, coverage) {
  const histogram = emptyHistogram();
  let requests = 0;
  let errors4xx = 0;
  let errors5xx = 0;
  let durationSumMs = 0;
  let bytesIn = 0;
  let bytesOut = 0;
  let peakRps = 0;
  for (const bucket of buckets) {
    requests += bucket.requests;
    errors4xx += bucket.status['4xx'];
    errors5xx += bucket.status['5xx'];
    durationSumMs += bucket.durationSumMs;
    bytesIn += bucket.bytesIn;
    bytesOut += bucket.bytesOut;
    peakRps = Math.max(peakRps, bucket.peakRps);
    mergeHistograms(histogram, bucket.histogram);
  }
  const { coveredSeconds, isPartial } = coverage;
  const rate = (value) => (coveredSeconds > 0 ? round(value / coveredSeconds, 3) : null);
  const percent = (value) => (requests > 0 ? round((value / requests) * 100, 2) : null);
  return {
    requests,
    rps: rate(requests),
    peakRps,
    error4xxPercent: percent(errors4xx),
    error5xxPercent: percent(errors5xx),
    errors5xx,
    avgMs: requests > 0 ? Math.round(durationSumMs / requests) : null,
    p50Ms: histogramQuantile(histogram, 0.5),
    p95Ms: histogramQuantile(histogram, 0.95),
    p99Ms: histogramQuantile(histogram, 0.99),
    bytesIn,
    bytesOut,
    bytesOutPerSecond: rate(bytesOut),
    coveredSeconds,
    quality: isPartial ? MetricQuality.PARTIAL : MetricQuality.COMPLETE,
  };
}

function round(value, digits) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
