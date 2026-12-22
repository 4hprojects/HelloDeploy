#!/usr/bin/env node
/**
 * Back up or verify the observability SQLite history.
 *
 *   node scripts/observability/history-backup.js backup --db <metrics.db> --out <dir>
 *   node scripts/observability/history-backup.js verify --file <backup.db>
 *
 * `backup` takes a consistent online copy (SQLite backup API; the worker may
 * keep writing), then verifies the copy. `verify` opens a file read-only and
 * runs PRAGMA integrity_check plus row counts. Restore: stop the worker,
 * verify the backup, copy it over OBSERVABILITY_DB_PATH (removing the old
 * -wal and -shm files), restore owner hellodeploy-worker and mode 0600, start
 * the worker. Run as the worker user; never as the web user.
 */
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const [command, ...rest] = process.argv.slice(2);
const option = (name) => {
  const index = rest.indexOf(`--${name}`);
  return index >= 0 ? rest[index + 1] : null;
};

async function verify(file) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const integrity = db.prepare('PRAGMA integrity_check').get().integrity_check;
    const count = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
    return {
      file,
      integrity,
      schemaVersion: db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get().v,
      rows: {
        traffic: count('traffic_bucket'),
        ingest: count('ingest_bucket'),
        resource: count('resource_bucket'),
        reports: count('performance_report'),
      },
    };
  } finally {
    db.close();
  }
}

async function backupDatabase(dbPath, outDir) {
  const { DatabaseSync, backup } = await import('node:sqlite');
  mkdirSync(outDir, { recursive: true, mode: 0o750 });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = join(outDir, `metrics-${stamp}.db`);
  const source = new DatabaseSync(dbPath, { readOnly: true });
  try {
    await backup(source, target);
  } finally {
    source.close();
  }
  return verify(target);
}

try {
  let result;
  if (command === 'backup' && option('db') && option('out')) {
    result = await backupDatabase(resolve(option('db')), resolve(option('out')));
  } else if (command === 'verify' && option('file')) {
    result = await verify(resolve(option('file')));
  } else {
    process.stderr.write(
      'Usage: history-backup.js backup --db <metrics.db> --out <dir> | verify --file <backup.db>\n',
    );
    process.exit(2);
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exit(result.integrity === 'ok' ? 0 : 1);
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
}
