import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { openHistoryStore } from '../../apps/worker/src/observability/history-store.js';

const run = promisify(execFile);
const RUNNER = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted' };
let dir;
let server;
let baseUrl;
let fakeK6;

// A stand-in for k6: sends no traffic, writes the summary the real script's
// handleSummary would write, and exits with the code in an "exit-code" file
// beside it (the runner passes k6 no environment beyond PATH and HOME).
const FAKE_K6 = `#!/usr/bin/env node
const args = process.argv.slice(2);
const env = Object.fromEntries(
  args.flatMap((a, i) => (args[i - 1] === '-e' ? [a.split(/=(.*)/s).slice(0, 2)] : [])),
);
require('node:fs').writeFileSync(env.HD_SUMMARY_PATH, JSON.stringify({
  durationSeconds: 60, vusMax: 2, requests: 300, rps: 5, p50Ms: 12, p95Ms: 31, p99Ms: 44,
  errorRate: 0, checksPassRate: 1,
  thresholds: [{ name: 'http_req_duration:p(95)<500', ok: true }],
}));
const control = require('node:path').join(__dirname, 'exit-code');
process.exit(require('node:fs').existsSync(control) ? Number(require('node:fs').readFileSync(control, 'utf8')) : 0);
`;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'perf-cli-'));
  fakeK6 = join(dir, 'fake-k6.cjs');
  await writeFile(fakeK6, FAKE_K6);
  await chmod(fakeK6, 0o755);
  server = createServer((_req, res) => {
    res.setHeader('X-HelloDeploy-Test-Environment', 'ci-smoke');
    res.end('{"status":"ok"}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.close();
  await rm(dir, { recursive: true, force: true });
});

function runner(extraArgs, env = {}) {
  return run(
    process.execPath,
    [
      'scripts/perf/run-k6.js',
      '--profile',
      'smoke',
      '--marker',
      'ci-smoke',
      '--environment',
      'ci disposable',
      '--k6-binary',
      fakeK6,
      ...extraArgs,
    ],
    { env: { PATH: process.env.PATH, ...env } },
  ).then(
    (out) => ({ code: 0, ...out }),
    (error) => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }),
  );
}

test('a platform domain is refused before any request, with exit 2', async () => {
  const result = await runner(['--base-url', 'https://hellodeploy.online', '--reports-dir', dir]);
  assert.equal(result.code, 2);
});

test('loopback outside a GitHub-hosted runner is refused with exit 2', async () => {
  const result = await runner(['--base-url', baseUrl, '--reports-dir', dir]);
  assert.match(result.stderr, /LOCAL_TARGET/);
});

test('a dry run on the runner passes every check and sends no load', async () => {
  const result = await runner(['--base-url', baseUrl, '--reports-dir', dir, '--dry-run'], RUNNER);
  assert.match(result.stdout, /dry run: all checks passed/);
});

test('a smoke run writes a co-located PASS report', async () => {
  const reportsDir = join(dir, 'smoke');
  await runner(['--base-url', baseUrl, '--reports-dir', reportsDir], RUNNER);
  const [jsonName] = (await readdir(reportsDir)).filter((n) => n.endsWith('.json'));
  const report = JSON.parse(await readFile(join(reportsDir, jsonName), 'utf8'));
  assert.deepEqual([report.result, report.summary.colocated], ['PASS', true]);
});

test('a k6 threshold failure is reported as FAIL with exit 1', async () => {
  const reportsDir = join(dir, 'fail');
  await writeFile(join(dir, 'exit-code'), '99');
  const result = await runner(['--base-url', baseUrl, '--reports-dir', reportsDir], RUNNER);
  await rm(join(dir, 'exit-code'));
  assert.equal(result.code, 1);
});

test('the 250 VU stage is refused when only a smoke run exists', async () => {
  const reportsDir = join(dir, 'smoke');
  const result = await run(
    process.execPath,
    [
      'scripts/perf/run-k6.js',
      '--profile',
      'scale250',
      '--marker',
      'ci-smoke',
      '--environment',
      'ci disposable',
      '--base-url',
      baseUrl,
      '--reports-dir',
      reportsDir,
      '--k6-binary',
      fakeK6,
    ],
    { env: { PATH: process.env.PATH, ...RUNNER } },
  ).catch((error) => error);
  assert.match(result.stderr, /GATE_CLOSED/);
});

test('an imported report lands in the history store', async () => {
  const reportsDir = join(dir, 'smoke');
  const [jsonName] = (await readdir(reportsDir)).filter((n) => n.endsWith('.json'));
  const db = join(dir, 'metrics.db');
  await run(process.execPath, [
    'scripts/perf/import-report.js',
    '--file',
    join(reportsDir, jsonName),
    '--db',
    db,
  ]);
  const store = await openHistoryStore({ path: db });
  const reports = store.listReports();
  store.close();
  assert.equal(reports[0].reportId, jsonName.replace('.json', ''));
});

test('a tampered report is refused by the importer', async () => {
  const file = join(dir, 'tampered.json');
  await writeFile(
    file,
    JSON.stringify({
      reportId: 'smoke-tampered-000',
      profile: 'smoke',
      environment: 'host 10.0.0.1',
      result: 'PASS',
    }),
  );
  const result = await run(process.execPath, [
    'scripts/perf/import-report.js',
    '--file',
    file,
    '--db',
    join(dir, 'metrics.db'),
  ]).catch((error) => error);
  assert.equal(result.code, 1);
});
