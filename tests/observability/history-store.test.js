import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { emptyHistogram, normalizeObservabilityPolicy } from '@hellodeploy/contracts';

import { openHistoryStore } from '../../apps/worker/src/observability/history-store.js';

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);
const retention = normalizeObservabilityPolicy(null).retention;

async function withStore(run, { freeBytes = 10 * 1024 ** 3 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hd-history-'));
  const clock = { now: T0 };
  const open = () =>
    openHistoryStore({
      path: join(dir, 'metrics.db'),
      nowMs: () => clock.now,
      readFreeBytes: async () => freeBytes,
    });
  const store = await open();
  try {
    return await run({ store, clock, dir, open });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function bucket(startMs, overrides = {}) {
  const histogram = emptyHistogram();
  histogram[3] = overrides.requests ?? 10;
  return {
    scopeId: 'p1',
    startMs,
    requests: 10,
    status: { '1xx': 0, '2xx': 9, '3xx': 0, '4xx': 0, '5xx': 1 },
    durationSumMs: 500,
    histogram,
    upstreamSumMs: 400,
    upstreamCount: 10,
    bytesIn: 100,
    bytesOut: 1000,
    classes: { human: 10, bot: 0, unknown: 0 },
    peakRps: 2,
    coveredSeconds: 60,
    quality: 'complete',
    ...overrides,
  };
}

const ingest = (startMs) => ({ startMs, coveredSeconds: 60, quality: 'complete', scopes: 1 });

async function writeHour(store, hourStart, overrides = {}) {
  for (let m = 0; m < 60; m += 1) {
    const start = hourStart + m * MINUTE;
    await store.writeTrafficMinutes(
      { ingest: [ingest(start)], buckets: [bucket(start, overrides)] },
      () => m,
    );
  }
}

test('a fresh database is migrated to the latest schema', async () => {
  await withStore(async ({ store }) => {
    assert.deepEqual(store.readTraffic('p1', 'minute', 0, Infinity), []);
  });
});

test('reopening an existing database keeps its data', async () => {
  await withStore(async ({ store, open }) => {
    await store.writeTrafficMinutes({ ingest: [ingest(T0)], buckets: [bucket(T0)] });
    const reopened = await open();
    const rows = reopened.readTraffic('p1', 'minute', 0, Infinity);
    reopened.close();
    assert.equal(rows[0].requests, 10);
  });
});

test('writing the same closed minute twice does not double it', async () => {
  await withStore(async ({ store }) => {
    const closed = { ingest: [ingest(T0)], buckets: [bucket(T0)] };
    await store.writeTrafficMinutes(closed);
    await store.writeTrafficMinutes(closed);
    assert.equal(store.readTraffic('p1', 'minute', 0, Infinity)[0].requests, 10);
  });
});

test('an hour is not rolled up before it is final', async () => {
  await withStore(async ({ store, clock }) => {
    await writeHour(store, T0);
    clock.now = T0 + HOUR + 60_000;
    store.rollup();
    assert.deepEqual(store.readTraffic('p1', 'hour', 0, Infinity), []);
  });
});

test('an hour rollup sums counters across its minutes', async () => {
  await withStore(async ({ store, clock }) => {
    await writeHour(store, T0);
    clock.now = T0 + HOUR + 3 * MINUTE;
    store.rollup();
    const [hour] = store.readTraffic('p1', 'hour', 0, Infinity);
    assert.deepEqual([hour.requests, hour.status['5xx'], hour.bytesOut], [600, 60, 60_000]);
  });
});

test('an hour rollup merges histograms bucket by bucket', async () => {
  await withStore(async ({ store, clock }) => {
    await writeHour(store, T0);
    clock.now = T0 + HOUR + 3 * MINUTE;
    store.rollup();
    assert.equal(store.readTraffic('p1', 'hour', 0, Infinity)[0].histogram[3], 600);
  });
});

test('peaks roll up as maxima, not sums', async () => {
  await withStore(async ({ store, clock }) => {
    await writeHour(store, T0);
    clock.now = T0 + HOUR + 3 * MINUTE;
    store.rollup();
    const [hour] = store.readTraffic('p1', 'hour', 0, Infinity);
    assert.deepEqual([hour.peakRps, hour.visitorsPeak], [2, 59]);
  });
});

test('hour coverage is recorded from the minute ingest records', async () => {
  await withStore(async ({ store, clock }) => {
    await writeHour(store, T0);
    clock.now = T0 + HOUR + 3 * MINUTE;
    store.rollup();
    assert.deepEqual(store.readIngest('hour', 0, Infinity)[0], {
      startMs: T0,
      coveredSeconds: 3600,
      expectedSeconds: 3600,
      quality: 'complete',
    });
  });
});

test('rerunning a rollup after a crash before the checkpoint gives the same hour', async () => {
  await withStore(async ({ store, clock, dir }) => {
    await writeHour(store, T0);
    clock.now = T0 + HOUR + 3 * MINUTE;
    store.rollup();
    // Simulate a crash that lost the checkpoint: the hour is rolled up again.
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(dir, 'metrics.db'));
    db.prepare('DELETE FROM rollup_checkpoint WHERE job = ?').run('rollup:hour');
    db.close();
    store.rollup();
    assert.equal(store.readTraffic('p1', 'hour', 0, Infinity)[0].requests, 600);
  });
});

test('a day rollup sums its hours', async () => {
  await withStore(async ({ store, clock }) => {
    await writeHour(store, T0);
    await writeHour(store, T0 + HOUR);
    clock.now = T0 + DAY + HOUR;
    store.rollup();
    assert.equal(store.readTraffic('p1', 'day', 0, Infinity)[0].requests, 1200);
  });
});

test('minutes past seven days are purged once rolled up', async () => {
  await withStore(async ({ store, clock }) => {
    await writeHour(store, T0);
    clock.now = T0 + 8 * DAY;
    store.rollup();
    store.purge(retention);
    assert.deepEqual(store.readTraffic('p1', 'minute', 0, Infinity), []);
  });
});

test('minutes are kept past retention while their hour is not rolled up', async () => {
  await withStore(async ({ store, clock }) => {
    await writeHour(store, T0);
    clock.now = T0 + 8 * DAY;
    store.purge(retention);
    assert.equal(store.readTraffic('p1', 'minute', 0, Infinity).length, 60);
  });
});

test('hours survive 89 days and are purged after 90', async () => {
  await withStore(async ({ store, clock }) => {
    await writeHour(store, T0);
    clock.now = T0 + 89 * DAY;
    store.rollup();
    store.purge(retention);
    const kept = store.readTraffic('p1', 'hour', 0, Infinity).length;
    clock.now = T0 + 91 * DAY;
    store.rollup();
    store.purge(retention);
    assert.deepEqual([kept, store.readTraffic('p1', 'hour', 0, Infinity).length], [1, 0]);
  });
});

test('days survive 364 days and are purged after 365', async () => {
  await withStore(async ({ store, clock }) => {
    await writeHour(store, T0);
    clock.now = T0 + 364 * DAY;
    store.rollup();
    store.purge(retention);
    const kept = store.readTraffic('p1', 'day', 0, Infinity).length;
    clock.now = T0 + 366 * DAY;
    store.purge(retention);
    assert.deepEqual([kept, store.readTraffic('p1', 'day', 0, Infinity).length], [1, 0]);
  });
});

test('a shortened retention purges older rolled-up hours', async () => {
  await withStore(async ({ store, clock }) => {
    await writeHour(store, T0);
    clock.now = T0 + 40 * DAY;
    store.rollup();
    store.purge({ ...retention, hourDays: 30 });
    assert.deepEqual(store.readTraffic('p1', 'hour', 0, Infinity), []);
  });
});

test('reports expire after their retention', async () => {
  await withStore(async ({ store, clock }) => {
    await store.insertReport(
      {
        reportId: 'r1',
        createdMs: T0,
        profile: 'smoke',
        environment: 'ci',
        result: 'PASS',
        summary: {},
      },
      365,
    );
    clock.now = T0 + 366 * DAY;
    store.purge(retention);
    assert.deepEqual(store.listReports(), []);
  });
});

test('resource gauges roll up with min, max and weighted average', async () => {
  await withStore(async ({ store, clock }) => {
    await store.writeResourceMinutes([
      {
        scope: 'host',
        scopeId: 'host',
        metric: 'cpu',
        startMs: T0,
        count: 4,
        sum: 40,
        min: 5,
        max: 20,
      },
      {
        scope: 'host',
        scopeId: 'host',
        metric: 'cpu',
        startMs: T0 + MINUTE,
        count: 4,
        sum: 80,
        min: 15,
        max: 30,
      },
    ]);
    clock.now = T0 + HOUR + 3 * MINUTE;
    store.rollup();
    const [hour] = store.readResources('host', 'host', 'hour', 0, Infinity);
    assert.deepEqual([hour.avg, hour.min, hour.max], [15, 5, 30]);
  });
});

test('writes pause when the disk is below the free-space guard', async () => {
  await withStore(
    async ({ store }) => {
      await store.writeTrafficMinutes({ ingest: [ingest(T0)], buckets: [bucket(T0)] });
      assert.deepEqual(
        [store.status.isDiskGuarded, store.readTraffic('p1', 'minute', 0, Infinity).length],
        [true, 0],
      );
    },
    { freeBytes: 1024 },
  );
});

test('a backup restores to a readable copy with the same data', async () => {
  await withStore(async ({ store, dir }) => {
    await store.writeTrafficMinutes({ ingest: [ingest(T0)], buckets: [bucket(T0)] });
    const target = join(dir, 'backup.db');
    await store.backupTo(target);
    const copy = await openHistoryStore({
      path: target,
      readFreeBytes: async () => 10 * 1024 ** 3,
    });
    const rows = copy.readTraffic('p1', 'minute', 0, Infinity);
    copy.close();
    assert.equal(rows[0].requests, 10);
  });
});
