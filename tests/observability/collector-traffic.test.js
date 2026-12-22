import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createMonitoringCollector } from '../../apps/worker/src/monitoring/collector.js';

function collectorWith(readTraffic) {
  return createMonitoringCollector({
    redis: null,
    logger: { info() {}, warn() {}, error() {} },
    deps: {
      coreCount: 4,
      readHostCounters: async () => ({
        cpu: { total: 1000, idle: 600, iowait: 0 },
        memory: {
          totalBytes: 100,
          availableBytes: 40,
          usedBytes: 60,
          swapTotalBytes: 0,
          swapUsedBytes: 0,
        },
        pressure: null,
        interfaces: {},
        load: { load1: 1, load5: 1, load15: 1 },
        uptimeSeconds: 10,
      }),
      readFilesystem: async () => ({
        totalBytes: 100,
        usedBytes: 10,
        availableBytes: 90,
        usedPercent: 10,
      }),
      listContainerIds: async () => [],
      inspectContainers: async () => [],
      readContainerStats: async () => new Map(),
      readDockerDiskUsage: async () => ({}),
      readUnits: async () => new Map(),
      loadRecords: async () => ({ projects: [], deployments: [] }),
      loadPolicy: async () => null,
      readTraffic,
    },
  });
}

test('the snapshot carries the traffic section', async () => {
  const snapshot = await collectorWith(() => ({ enabled: true, scopes: [] })).collect();
  assert.deepEqual(snapshot.traffic, { enabled: true, scopes: [] });
});

test('a failing traffic read leaves traffic null and the rest of the snapshot intact', async () => {
  const snapshot = await collectorWith(() => {
    throw new Error('boom');
  }).collect();
  assert.deepEqual(
    [snapshot.traffic, snapshot.sources.traffic.ok, snapshot.disks.length],
    [null, false, 1],
  );
});

test('without a traffic reader the snapshot reports no traffic section', async () => {
  const snapshot = await collectorWith(undefined).collect();
  assert.equal(snapshot.traffic, null);
});
