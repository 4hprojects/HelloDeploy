import { test } from 'node:test';
import assert from 'node:assert/strict';

import { normalizeMonitoringPolicy } from '@hellodeploy/contracts';

import { createHistoryService } from '../../apps/worker/src/observability/history-service.js';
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
