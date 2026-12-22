// RES-05: the history writer is SIGKILLed in the middle of a run. Expected:
// the file stays intact, every committed minute is kept, and the rollup over
// what survived is exact and idempotent (no double count on rerun).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { openHistoryStore } from '../../apps/worker/src/observability/history-store.js';
import { assertDisposableEnvironment, recordResult } from './lib/harness.js';

assertDisposableEnvironment();

const HOUR_START = Date.UTC(2026, 11, 1, 10, 0, 0);

test('RES-05: a writer killed mid-run leaves exact, idempotent rollups', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'res05-'));
  const path = join(dir, 'metrics.db');
  try {
    const child = spawn(process.execPath, [
      'tests/resilience/lib/crash-writer.js',
      path,
      String(HOUR_START),
    ]);
    await new Promise((resolve, reject) => {
      child.stdout.on('data', (chunk) => {
        if (String(chunk).includes('half')) {
          child.kill('SIGKILL');
        }
      });
      child.on('exit', (code, signal) =>
        signal === 'SIGKILL' ? resolve() : reject(new Error(`exit ${code}`)),
      );
    });

    const integrity = new DatabaseSync(path, { readOnly: true })
      .prepare('PRAGMA integrity_check')
      .get().integrity_check;
    const store = await openHistoryStore({
      path,
      nowMs: () => HOUR_START + 3 * 3_600_000,
      readFreeBytes: async () => 1e12,
    });
    const minutes = store.readTraffic('p1', 'minute', 0, Infinity).length;
    store.rollup();
    const first = store.readTraffic('p1', 'hour', 0, Infinity)[0].requests;
    new DatabaseSync(path)
      .prepare('DELETE FROM rollup_checkpoint WHERE job = ?')
      .run('rollup:hour');
    store.rollup();
    const rerun = store.readTraffic('p1', 'hour', 0, Infinity)[0].requests;
    store.close();

    assert.deepEqual([integrity, first, rerun], ['ok', minutes * 10, minutes * 10]);
    await recordResult({
      id: 'RES-05',
      name: 'writer SIGKILL mid-run',
      fault: 'SIGKILL after 31 of 60 minutes',
      status: 'PASS',
      minutesKept: minutes,
      integrity,
    });
  } catch (error) {
    await recordResult({
      id: 'RES-05',
      name: 'writer SIGKILL mid-run',
      status: 'FAIL',
      error: error.message,
    });
    throw error;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
