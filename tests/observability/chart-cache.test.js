import { test } from 'node:test';
import assert from 'node:assert/strict';

import { emptyHistogram } from '@hellodeploy/contracts';

import {
  createChartCache,
  resourceSeries,
  trafficSeries,
} from '../../apps/worker/src/observability/chart-cache.js';
import { openHistoryStore } from '../../apps/worker/src/observability/history-store.js';

const MINUTE = 60_000;
const T0 = Date.UTC(2026, 11, 22, 10, 0, 0);

function row(startMs, requests = 6) {
  const histogram = emptyHistogram();
  histogram[3] = requests;
  return {
    scopeId: 'p1',
    startMs,
    requests,
    status: { '1xx': 0, '2xx': requests, '3xx': 0, '4xx': 0, '5xx': 0 },
    durationSumMs: requests * 60,
    histogram,
    upstreamSumMs: 0,
    upstreamCount: 0,
    bytesIn: 0,
    bytesOut: requests * 100,
    classes: { human: requests, bot: 0, unknown: 0 },
    peakRps: 1,
    visitorsPeak: 3,
    coveredSeconds: 60,
    quality: 'complete',
  };
}

const covered = (startMs, coveredSeconds = 60) => ({
  startMs,
  coveredSeconds,
  expectedSeconds: 60,
  quality: coveredSeconds === 60 ? 'complete' : 'partial',
});

const series = (rows, ingest) =>
  trafficSeries({ rows, ingest, step: MINUTE, range: '1h', resolution: 'minute', scopeId: 'p1' });

test('an uncovered minute is a gap point, not zero', () => {
  const { points } = series([], [covered(T0, 0)]);
  assert.deepEqual(points[0], { t: new Date(T0).toISOString(), gap: true });
});

test('a covered minute without requests is zero traffic', () => {
  const { points } = series([], [covered(T0)]);
  assert.equal(points[0].requests, 0);
});

test('rps uses the covered seconds of the bucket', () => {
  const { points } = series([row(T0, 30)], [covered(T0, 30)]);
  assert.equal(points[0].rps, 1);
});

test('a day of minutes is reduced to at most 1000 points', () => {
  const ingest = Array.from({ length: 1440 }, (_, i) => covered(T0 + i * MINUTE));
  const result = trafficSeries({
    rows: [],
    ingest,
    step: MINUTE,
    range: '24h',
    resolution: 'minute',
    scopeId: 'p1',
  });
  assert.equal(result.points.length <= 1000, true);
});

test('merged points add requests from both minutes', () => {
  const ingest = Array.from({ length: 1440 }, (_, i) => covered(T0 + i * MINUTE));
  const result = trafficSeries({
    rows: [row(T0, 6), row(T0 + MINUTE, 4)],
    ingest,
    step: MINUTE,
    range: '24h',
    resolution: 'minute',
    scopeId: 'p1',
  });
  assert.equal(result.points[0].requests, 10);
});

test('resource series keep the maximum and the weighted average', () => {
  const result = resourceSeries({
    rows: [{ metric: 'cpu', startMs: T0, count: 2, avg: 10, min: 5, max: 15 }],
    step: MINUTE,
    range: '1h',
    resolution: 'minute',
    scope: 'host',
    scopeId: 'host',
  });
  assert.deepEqual(result.metrics.cpu[0], { t: new Date(T0).toISOString(), avg: 10, max: 15 });
});

test('materialized charts are written to Redis with an expiry', async () => {
  const store = await openHistoryStore({ path: ':memory:', nowMs: () => T0 + 10 * MINUTE });
  await store.writeTrafficMinutes({
    ingest: [{ startMs: T0, coveredSeconds: 60, quality: 'complete' }],
    buckets: [row(T0)],
  });
  const sets = [];
  const redis = {
    pipeline() {
      return {
        set(...args) {
          sets.push(args);
          return this;
        },
        exec: async () => [],
      };
    },
  };
  await createChartCache({ store, redis, nowMs: () => T0 + 10 * MINUTE }).refresh();
  store.close();
  const hourChart = sets.find(([key]) => key === 'obs:v1:chart:traffic:p1:1h');
  assert.deepEqual([hourChart[2], hourChart[3]], ['EX', 300]);
});
