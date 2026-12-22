import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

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

test('a restored backup replaces a lost history file and keeps its rows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hd-restore-'));
  const db = await seededDatabase(dir);
  const run = spawnSync(
    process.execPath,
    [SCRIPT, 'backup', '--db', db, '--out', join(dir, 'out')],
    {
      encoding: 'utf8',
    },
  );
  const backupFile = JSON.parse(run.stdout).file;
  // The documented restore: worker stopped, old file and its WAL removed, copy put back.
  rmSync(db, { force: true });
  rmSync(`${db}-wal`, { force: true });
  rmSync(`${db}-shm`, { force: true });
  copyFileSync(backupFile, db);
  const store = await openHistoryStore({ path: db, readFreeBytes: async () => 10 * 1024 ** 3 });
  const rows = store.readResources('host', 'host', 'minute', -1, Infinity).length;
  store.close();
  rmSync(dir, { recursive: true, force: true });
  assert.equal(rows, 1);
});

test('a migration that fails leaves the file unmigrated and its data untouched', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hd-migrate-'));
  const path = join(dir, 'metrics.db');
  // A conflicting table makes migration 1 fail part-way.
  const seed = new DatabaseSync(path);
  seed.exec("CREATE TABLE ingest_bucket (keep TEXT); INSERT INTO ingest_bucket VALUES ('x')");
  seed.close();
  const opened = await openHistoryStore({ path }).then(
    () => 'opened',
    () => 'refused',
  );
  const check = new DatabaseSync(path, { readOnly: true });
  const state = {
    opened,
    migrations: check
      .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'traffic_bucket'")
      .get().n,
    kept: check.prepare('SELECT keep FROM ingest_bucket').get().keep,
  };
  check.close();
  rmSync(dir, { recursive: true, force: true });
  assert.deepEqual(state, { opened: 'refused', migrations: 0, kept: 'x' });
});
