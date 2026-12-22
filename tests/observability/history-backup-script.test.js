import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openHistoryStore } from '../../apps/worker/src/observability/history-store.js';

const SCRIPT = new URL('../../scripts/observability/history-backup.js', import.meta.url).pathname;

async function seededDatabase(dir) {
  const path = join(dir, 'metrics.db');
  const store = await openHistoryStore({ path, readFreeBytes: async () => 10 * 1024 ** 3 });
  await store.writeResourceMinutes([
    { scope: 'host', scopeId: 'host', metric: 'cpu', startMs: 0, count: 1, sum: 1, min: 1, max: 1 },
  ]);
  store.close();
  return path;
}

test('a backup of a live history file verifies with its rows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hd-backup-'));
  const db = await seededDatabase(dir);
  const run = spawnSync(
    process.execPath,
    [SCRIPT, 'backup', '--db', db, '--out', join(dir, 'out')],
    {
      encoding: 'utf8',
    },
  );
  rmSync(dir, { recursive: true, force: true });
  const report = JSON.parse(run.stdout);
  assert.deepEqual([run.status, report.integrity, report.rows.resource], [0, 'ok', 1]);
});

test('verifying a file that is not a database fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hd-backup-'));
  const file = join(dir, 'broken.db');
  writeFileSync(file, 'not a database');
  const run = spawnSync(process.execPath, [SCRIPT, 'verify', '--file', file], { encoding: 'utf8' });
  rmSync(dir, { recursive: true, force: true });
  assert.equal(run.status, 1);
});
