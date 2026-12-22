import { test } from 'node:test';
import assert from 'node:assert/strict';

import { OBS_REPORTS_KEY, normalizeMonitoringPolicy } from '@hellodeploy/contracts';

import {
  createHistoryService,
  forecastDisk,
} from '../../apps/worker/src/observability/history-service.js';
import { openHistoryStore } from '../../apps/worker/src/observability/history-store.js';

const T0 = Date.UTC(2026, 11, 22, 10, 0, 0);
const policy = normalizeMonitoringPolicy(null);
const redis = {
  pipeline: () => ({
    set() {
      return this;
    },
    exec: async () => [],
  }),
};
const snapshot = (atMs) => ({
  collectedAt: new Date(atMs).toISOString(),
  metrics: [{ key: 'host.cpu.utilization', value: 12 }],
  apps: [],
  containers: [],
});

async function service() {
  const clock = { now: T0 };
  const store = await openHistoryStore({ path: ':memory:', nowMs: () => clock.now });
  return { clock, store, subject: createHistoryService({ store, redis, nowMs: () => clock.now }) };
}

test('host gauges from snapshots reach the minute history', async () => {
  const { clock, store, subject } = await service();
  await subject.recordSnapshot(snapshot(T0 + 1000), policy);
  clock.now = T0 + 61_000;
  await subject.recordSnapshot(snapshot(T0 + 61_000), policy);
  const rows = store.readResources('host', 'host', 'minute', 0, Infinity);
  store.close();
  assert.equal(rows[0].avg, 12);
});

test('maintenance runs at most once a minute', async () => {
  const { clock, store, subject } = await service();
  await subject.recordSnapshot(snapshot(T0), policy);
  const first = subject.status().lastMaintenance.at;
  clock.now = T0 + 30_000;
  await subject.recordSnapshot(snapshot(T0 + 30_000), policy);
  store.close();
  assert.equal(subject.status().lastMaintenance.at, first);
});

function recordingRedis() {
  const writes = new Map();
  return {
    writes,
    pipeline: redis.pipeline,
    async set(key, value) {
      writes.set(key, JSON.parse(value));
    },
  };
}

const REPORT = {
  reportId: 'smoke-20261222-ab12cd',
  profile: 'smoke',
  environment: 'ci disposable',
  result: 'PASS',
  summary: { synthetic: false },
};

test('maintenance publishes unexpired performance reports for the capacity panel', async () => {
  const clock = { now: T0 };
  const store = await openHistoryStore({ path: ':memory:', nowMs: () => clock.now });
  const recorder = recordingRedis();
  await store.insertReport({ ...REPORT, createdMs: T0 - 1000 }, 365);
  const subject = createHistoryService({ store, redis: recorder, nowMs: () => clock.now });
  await subject.recordSnapshot(snapshot(T0), policy);
  store.close();
  assert.deepEqual(
    recorder.writes.get(OBS_REPORTS_KEY).reports.map((r) => r.reportId),
    ['smoke-20261222-ab12cd'],
  );
});

test('reports past their retention are not published', async () => {
  const clock = { now: T0 };
  const store = await openHistoryStore({ path: ':memory:', nowMs: () => clock.now });
  const recorder = recordingRedis();
  await store.insertReport({ ...REPORT, createdMs: T0 - 31 * 86_400_000 }, 30);
  const subject = createHistoryService({ store, redis: recorder, nowMs: () => clock.now });
  await subject.recordSnapshot(snapshot(T0), policy);
  store.close();
  assert.deepEqual(recorder.writes.get(OBS_REPORTS_KEY).reports, []);
});

const day = (i, avg) => ({
  metric: 'host.disk.root.usedPercent',
  startMs: T0 + i * 86_400_000,
  avg,
});

test('disk forecast needs a week of daily history', () => {
  assert.equal(forecastDisk([day(0, 10), day(1, 11)]).available, false);
});

test('disk forecast divides the remaining space by the daily growth', () => {
  const days = Array.from({ length: 8 }, (_, i) => day(i, 10 + i));
  assert.equal(forecastDisk(days).daysUntilFull, 83);
});

test('disk that is not growing gets no forecast', () => {
  const days = Array.from({ length: 8 }, (_, i) => day(i, 20 - i));
  assert.equal(forecastDisk(days).reason, 'Disk use is not growing');
});
