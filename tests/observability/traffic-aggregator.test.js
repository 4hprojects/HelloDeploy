import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createTrafficAggregator } from '../../apps/worker/src/observability/traffic-aggregator.js';

const T0 = Date.UTC(2026, 11, 22, 10, 0, 0);
const covered = () => ({ coveredSeconds: 60, quality: 'complete' });
const event = (overrides = {}) => ({
  observedAtMs: T0 + 1000,
  host: 'x',
  status: 200,
  durationMs: 40,
  upstreamMs: 30,
  bytesIn: 100,
  bytesOut: 1000,
  ...overrides,
});

function feed(events) {
  const aggregator = createTrafficAggregator({ startMs: T0 });
  for (const [scopeId, e] of events) {
    aggregator.record(e, scopeId, 'human', e.observedAtMs);
  }
  return aggregator;
}

const closeFirstMinute = (aggregator) => aggregator.closeDue(T0 + 75_000, covered);

test('two projects are counted separately', () => {
  const aggregator = feed([
    ['p1', event()],
    ['p1', event()],
    ['p2', event()],
  ]);
  const { buckets } = closeFirstMinute(aggregator);
  assert.deepEqual(
    buckets.map((b) => [b.scopeId, b.requests]),
    [
      ['p1', 2],
      ['p2', 1],
    ],
  );
});

test('status codes are counted by class', () => {
  const aggregator = feed([
    ['p1', event({ status: 404 })],
    ['p1', event({ status: 503 })],
    ['p1', event({ status: 200 })],
  ]);
  const [bucket] = closeFirstMinute(aggregator).buckets;
  assert.deepEqual([bucket.status['2xx'], bucket.status['4xx'], bucket.status['5xx']], [1, 1, 1]);
});

test('request and response bytes are summed separately', () => {
  const aggregator = feed([
    ['p1', event({ bytesIn: 10, bytesOut: 100 })],
    ['p1', event({ bytesIn: 20, bytesOut: 200 })],
  ]);
  const [bucket] = closeFirstMinute(aggregator).buckets;
  assert.deepEqual([bucket.bytesIn, bucket.bytesOut], [30, 300]);
});

test('the last millisecond of a minute stays in that minute', () => {
  const aggregator = feed([
    ['p1', event({ observedAtMs: T0 + 59_999 })],
    ['p1', event({ observedAtMs: T0 + 60_000 })],
  ]);
  const { buckets } = aggregator.closeDue(T0 + 135_000, covered);
  assert.deepEqual(
    buckets.map((b) => b.startMs - T0),
    [0, 60_000],
  );
});

test('a minute is not closed before its grace period ends', () => {
  const aggregator = feed([['p1', event()]]);
  assert.equal(aggregator.closeDue(T0 + 74_999, covered).buckets.length, 0);
});

test('an event for an already closed minute is rejected as late', () => {
  const aggregator = feed([]);
  closeFirstMinute(aggregator);
  aggregator.record(event(), 'p1', 'human', T0 + 80_000);
  assert.equal(aggregator.counters.late, 1);
});

test('an event stamped well in the future is rejected', () => {
  const aggregator = createTrafficAggregator({ startMs: T0 });
  aggregator.record(event({ observedAtMs: T0 + 10_000 }), 'p1', 'human', T0);
  assert.equal(aggregator.counters.future, 1);
});

test('a covered minute without requests still yields an ingest record', () => {
  const aggregator = feed([]);
  assert.deepEqual(closeFirstMinute(aggregator).ingest, [
    { startMs: T0, coveredSeconds: 60, quality: 'complete', scopes: 0 },
  ]);
});

test('peak rps is the busiest second of the minute', () => {
  const aggregator = feed([
    ['p1', event({ observedAtMs: T0 + 5000 })],
    ['p1', event({ observedAtMs: T0 + 5500 })],
    ['p1', event({ observedAtMs: T0 + 5900 })],
    ['p1', event({ observedAtMs: T0 + 9000 })],
  ]);
  assert.equal(closeFirstMinute(aggregator).buckets[0].peakRps, 3);
});

test('rps divides by the covered seconds', () => {
  const aggregator = feed(Array.from({ length: 30 }, () => ['p1', event()]));
  closeFirstMinute(aggregator);
  assert.equal(aggregator.summarize().scopes[0].lastMinute.rps, 0.5);
});

test('a project idle in the latest covered minute reads zero requests', () => {
  const aggregator = feed([['p1', event()]]);
  aggregator.closeDue(T0 + 135_000, covered);
  assert.equal(aggregator.summarize().scopes[0].lastMinute.requests, 0);
});

test('the five-minute window keeps the error rate across minutes', () => {
  const aggregator = feed([
    ['p1', event({ status: 500 })],
    ['p1', event({ observedAtMs: T0 + 61_000 })],
  ]);
  aggregator.closeDue(T0 + 135_000, covered);
  assert.equal(aggregator.summarize().scopes[0].window5m.error5xxPercent, 50);
});

test('partial coverage marks the figures partial', () => {
  const aggregator = feed([['p1', event()]]);
  aggregator.closeDue(T0 + 75_000, () => ({ coveredSeconds: 30, quality: 'partial' }));
  assert.equal(aggregator.summarize().scopes[0].lastMinute.quality, 'partial');
});

test('p95 comes from the merged histogram', () => {
  const aggregator = feed(Array.from({ length: 20 }, () => ['p1', event({ durationMs: 200 })]));
  closeFirstMinute(aggregator);
  assert.equal(aggregator.summarize().scopes[0].lastMinute.p95Ms, 243);
});
