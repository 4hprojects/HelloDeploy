// RES-02: the SQLite history writer locked, out of space on a real (small
// tmpfs) filesystem and behind the free-space guard. Expected: writes fail
// soft and visibly, nothing throws into the caller, and writing resumes.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { emptyHistogram } from '@hellodeploy/contracts';

import { openHistoryStore } from '../../apps/worker/src/observability/history-store.js';
import { assertDisposableEnvironment, recordResult } from './lib/harness.js';

assertDisposableEnvironment();

const SMALL_FS = process.env.RESILIENCE_SMALL_FS;
const T0 = Date.UTC(2026, 11, 22, 10, 0, 0);
let dir;

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'res02-'));
});

after(() => {
  rmSync(dir, { recursive: true, force: true });
});

function minute(startMs, scopeId = 'p1') {
  const histogram = emptyHistogram();
  histogram[3] = 10;
  return {
    ingest: [{ startMs, coveredSeconds: 60, quality: 'complete', scopes: 1 }],
    buckets: [
      {
        scopeId,
        startMs,
        requests: 10,
        status: { '1xx': 0, '2xx': 10, '3xx': 0, '4xx': 0, '5xx': 0 },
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
      },
    ],
  };
}

async function scenario(name, fault, body) {
  try {
    const evidence = await body();
    await recordResult({ id: 'RES-02', name, fault, status: 'PASS', ...evidence });
  } catch (error) {
    await recordResult({ id: 'RES-02', name, fault, status: 'FAIL', error: error.message });
    throw error;
  }
}

test('RES-02: a locked database fails the write softly and the next write succeeds', async () => {
  await scenario('writer locked', 'second connection holds BEGIN EXCLUSIVE', async () => {
    const path = join(dir, 'locked.db');
    const store = await openHistoryStore({ path, readFreeBytes: async () => 1e12 });
    const blocker = new DatabaseSync(path);
    blocker.exec('BEGIN EXCLUSIVE');
    const started = Date.now();
    const whileLocked = await store.writeTrafficMinutes(minute(T0));
    const waitedMs = Date.now() - started;
    const lockError = store.status.lastError;
    blocker.exec('ROLLBACK');
    blocker.close();
    const afterRelease = await store.writeTrafficMinutes(minute(T0 + 60_000));
    const rows = store.readTraffic('p1', 'minute', 0, Infinity).length;
    store.close();
    assert.deepEqual([whileLocked, afterRelease, rows], [false, true, 1]);
    assert.ok(waitedMs < 1000, `event loop blocked ${waitedMs} ms`);
    return { waitedMs, lockError };
  });
});

test('RES-02: the free-space guard pauses writes and they resume when space returns', async () => {
  await scenario('disk guard', 'reported free space below the minimum', async () => {
    let free = 10;
    const store = await openHistoryStore({
      path: join(dir, 'guarded.db'),
      minFreeBytes: 1024,
      readFreeBytes: async () => free,
    });
    const paused = await store.writeTrafficMinutes(minute(T0));
    const guarded = store.status.isDiskGuarded;
    free = 1e12;
    const resumed = await store.writeTrafficMinutes(minute(T0 + 60_000));
    const minutes = store.readTraffic('p1', 'minute', 0, Infinity).map((r) => r.startMs);
    store.close();
    // The paused minute is an explicit gap, not a zero row.
    assert.deepEqual([paused, guarded, resumed, minutes], [false, true, true, [T0 + 60_000]]);
    return { skippedWrites: 1 };
  });
});

test(
  'RES-02: a real full filesystem fails the write softly and resumes after space is freed',
  { skip: !SMALL_FS },
  async () => {
    await scenario('filesystem full', `tmpfs ${SMALL_FS} filled to ENOSPC`, async () => {
      const path = join(SMALL_FS, 'metrics.db');
      // Guard off (0 bytes) so the write reaches the real ENOSPC.
      const store = await openHistoryStore({ path, minFreeBytes: 0 });
      await store.writeTrafficMinutes(minute(T0));
      const filler = join(SMALL_FS, 'filler');
      try {
        writeFileSync(filler, Buffer.alloc(64 * 1024 * 1024));
      } catch (error) {
        assert.equal(error.code, 'ENOSPC');
      }
      let failed = null;
      for (let i = 1; i <= 200 && failed === null; i += 1) {
        if (!(await store.writeTrafficMinutes(minute(T0 + i * 60_000, `scope-${i}`)))) {
          failed = store.status.lastError;
        }
      }
      unlinkSync(filler);
      const resumed = await store.writeTrafficMinutes(minute(T0 + 300 * 60_000));
      const integrity = new DatabaseSync(path, { readOnly: true })
        .prepare('PRAGMA integrity_check')
        .get().integrity_check;
      store.close();
      assert.deepEqual([failed !== null, resumed, integrity], [true, true, 'ok']);
      assert.match(failed, /full|disk/i);
      return { error: failed, integrity };
    });
  },
);
