import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createResourceSampler } from '../../apps/worker/src/observability/resource-sampler.js';

const T0 = Date.UTC(2026, 11, 22, 10, 0, 0);

function snapshot(atMs, { cpu = 10, apps = [], containers = [] } = {}) {
  return {
    collectedAt: new Date(atMs).toISOString(),
    metrics: [{ key: 'host.cpu.utilization', value: cpu }],
    apps,
    containers,
  };
}

const container = (id, rx, tx) => ({
  role: 'active',
  projectId: 'p1',
  id,
  netRxBytes: rx,
  netTxBytes: tx,
});
const metricOf = (rows, scopeId, metric) =>
  rows.find((r) => r.scopeId === scopeId && r.metric === metric);

test('a minute closes when the first sample of the next minute arrives', () => {
  const sampler = createResourceSampler();
  sampler.record(snapshot(T0 + 1000, { cpu: 10 }));
  sampler.record(snapshot(T0 + 16_000, { cpu: 30 }));
  const rows = sampler.record(snapshot(T0 + 61_000));
  assert.deepEqual(
    (({ count, sum, min, max, startMs }) => ({ count, sum, min, max, startMs }))(
      metricOf(rows, 'host', 'host.cpu.utilization'),
    ),
    { count: 2, sum: 40, min: 10, max: 30, startMs: T0 },
  );
});

test('an unavailable reading is skipped rather than recorded as zero', () => {
  const sampler = createResourceSampler();
  sampler.record(snapshot(T0 + 1000, { cpu: null }));
  const rows = sampler.record(snapshot(T0 + 61_000));
  assert.equal(metricOf(rows, 'host', 'host.cpu.utilization'), undefined);
});

test('project network rate comes from counter deltas', () => {
  const sampler = createResourceSampler();
  sampler.record(snapshot(T0 + 1000, { containers: [container('c1', 1000, 0)] }));
  sampler.record(snapshot(T0 + 11_000, { containers: [container('c1', 21_000, 0)] }));
  const rows = sampler.record(snapshot(T0 + 61_000, { containers: [] }));
  assert.equal(metricOf(rows, 'p1', 'net.rx').max, 2000);
});

test('a new container does not produce a negative network rate', () => {
  const sampler = createResourceSampler();
  sampler.record(snapshot(T0 + 1000, { containers: [container('c1', 50_000, 0)] }));
  sampler.record(snapshot(T0 + 11_000, { containers: [container('c2', 100, 0)] }));
  const rows = sampler.record(snapshot(T0 + 61_000, { containers: [] }));
  assert.equal(metricOf(rows, 'p1', 'net.rx'), undefined);
});

test('project CPU and memory are recorded per project', () => {
  const sampler = createResourceSampler();
  sampler.record(
    snapshot(T0 + 1000, { apps: [{ projectId: 'p1', cpuPercentOfHost: 3, memoryBytes: 1000 }] }),
  );
  const rows = sampler.record(snapshot(T0 + 61_000));
  assert.equal(metricOf(rows, 'p1', 'memory.bytes').sum, 1000);
});
