import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildReport,
  checkGate,
  checkTargetIdentity,
  parseEnvironmentLabel,
  planRun,
  resultFromRun,
  validateTarget,
  writeReport,
} from '../../scripts/perf/lib/guard.js';

const CONFIG = JSON.parse(readFileSync('tests/performance/k6/profiles.json', 'utf8'));
const RUNNER = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted' };
const resolvesTo =
  (...addresses) =>
  async () =>
    addresses.map((address) => ({ address }));
const target = (url, options = {}) =>
  validateTarget(url, {
    env: {},
    allowlist: ['staging.example.test'],
    resolveHost: resolvesTo('203.0.113.10'),
    localAddresses: () => ['192.0.2.5'],
    ...options,
  });
const refusal = async (promise) => {
  try {
    await promise;
    return null;
  } catch (error) {
    return error.code;
  }
};

test('a platform domain is refused', async () => {
  assert.equal(await refusal(target('https://hellodeploy.online')), 'PLATFORM_TARGET');
});

test('a subdomain of a product domain is refused', async () => {
  assert.equal(await refusal(target('https://app.hellotasks.example')), 'PLATFORM_TARGET');
});

test('a host under the configured deployment domain is refused', async () => {
  const env = { DEPLOYMENT_DOMAIN: 'apps.example.test' };
  assert.equal(await refusal(target('https://x.apps.example.test', { env })), 'PLATFORM_TARGET');
});

test('a trailing dot does not escape the configured domain check', async () => {
  const env = { DEPLOYMENT_DOMAIN: 'apps.example.test' };
  assert.equal(await refusal(target('https://x.apps.example.test.', { env })), 'PLATFORM_TARGET');
});

test('an IPv4-mapped loopback address counts as loopback', async () => {
  const options = { resolveHost: resolvesTo('::ffff:7f00:1') };
  assert.equal(await refusal(target('https://staging.example.test', options)), 'LOCAL_TARGET');
});

test('the unspecified address counts as this machine', async () => {
  const options = { resolveHost: resolvesTo('0.0.0.0') };
  assert.equal(await refusal(target('https://staging.example.test', options)), 'LOCAL_TARGET');
});

test('an accepted target returns the checked addresses for pinning', async () => {
  assert.deepEqual((await target('https://staging.example.test')).addresses, ['203.0.113.10']);
});

test('a base URL with a path is refused', async () => {
  assert.equal(await refusal(target('https://staging.example.test/admin')), 'BAD_URL');
});

test('a base URL with credentials is refused', async () => {
  assert.equal(await refusal(target('https://u:p@staging.example.test')), 'BAD_URL');
});

test('a non-http scheme is refused', async () => {
  assert.equal(await refusal(target('file:///etc/passwd')), 'BAD_URL');
});

test('loopback is refused outside a GitHub-hosted runner', async () => {
  const options = { resolveHost: resolvesTo('127.0.0.1') };
  assert.equal(await refusal(target('http://127.0.0.1:4173', options)), 'LOCAL_TARGET');
});

test('loopback on a GitHub-hosted runner is accepted as co-located', async () => {
  const options = { env: RUNNER, resolveHost: resolvesTo('127.0.0.1') };
  assert.equal((await target('http://127.0.0.1:4173', options)).isLoopback, true);
});

test('a name that resolves to an address of this machine is refused', async () => {
  const options = { resolveHost: resolvesTo('192.0.2.5') };
  assert.equal(await refusal(target('https://staging.example.test', options)), 'LOCAL_TARGET');
});

test('a name resolving to loopback and a public address is refused', async () => {
  const options = { env: RUNNER, resolveHost: resolvesTo('127.0.0.1', '203.0.113.10') };
  assert.equal(await refusal(target('https://staging.example.test', options)), 'MIXED_TARGET');
});

test('a host outside the allowlist is refused', async () => {
  assert.equal(await refusal(target('https://other.example.test')), 'NOT_ALLOWLISTED');
});

test('an allowlisted isolated host is accepted', async () => {
  assert.equal((await target('https://staging.example.test')).hostname, 'staging.example.test');
});

const response = (status, headers = {}) => ({ status, headers: new Headers(headers) });

test('a redirecting target is refused', async () => {
  const fetchImpl = async () => response(301, { location: 'https://hellodeploy.online/' });
  assert.equal(
    await refusal(checkTargetIdentity(new URL('https://s.example.test'), 'stage-1', fetchImpl)),
    'REDIRECT',
  );
});

test('a target that does not echo the marker is refused', async () => {
  const fetchImpl = async () => response(200);
  assert.equal(
    await refusal(checkTargetIdentity(new URL('https://s.example.test'), 'stage-1', fetchImpl)),
    'MARKER_MISMATCH',
  );
});

test('a target that echoes the marker is accepted', async () => {
  const fetchImpl = async () => response(200, { 'x-hellodeploy-test-environment': 'stage-1' });
  assert.equal(
    await refusal(checkTargetIdentity(new URL('https://s.example.test'), 'stage-1', fetchImpl)),
    null,
  );
});

test('the identity check never follows redirects', async () => {
  let seen;
  const fetchImpl = async (_url, init) => {
    seen = init.redirect;
    return response(200, { 'x-hellodeploy-test-environment': 'stage-1' });
  };
  await checkTargetIdentity(new URL('https://s.example.test'), 'stage-1', fetchImpl);
  assert.equal(seen, 'manual');
});

test('VUs above the hard cap are refused', () => {
  assert.throws(() => planRun('stress', { maxVus: 600 }, CONFIG), { code: 'OVER_CAP' });
});

test('stress needs an explicit preauthorized maximum', () => {
  assert.throws(() => planRun('stress', {}, CONFIG), { code: 'NEEDS_MAX' });
});

test('breakpoint needs an explicit arrival-rate maximum', () => {
  assert.throws(() => planRun('breakpoint', { maxVus: 100 }, CONFIG), { code: 'NEEDS_MAX' });
});

test('an unknown profile is refused', () => {
  assert.throws(() => planRun('ddos', {}, CONFIG), { code: 'BAD_PROFILE' });
});

test('the 100 VU stage plans 100 VUs for 13 minutes', () => {
  const plan = planRun('load100', {}, CONFIG);
  assert.deepEqual([plan.vus, plan.durationSeconds], [100, 780]);
});

test('an environment label naming a platform is refused', () => {
  assert.throws(() => parseEnvironmentLabel('hellodeploy prod'), { code: 'BAD_ENVIRONMENT' });
});

const T0 = Date.UTC(2026, 11, 22, 10);
const report = (profile, result, summary = {}, environment = 'staging') => ({
  reportId: `${profile}-x`,
  profile,
  environment,
  result,
  createdMs: T0,
  summary: { synthetic: false, colocated: false, ...summary },
});

test('the 250 VU stage is refused without a 100 VU pass', () => {
  assert.throws(() => checkGate('scale250', 'staging', [report('smoke', 'PASS')], CONFIG), {
    code: 'GATE_CLOSED',
  });
});

test('a failed 100 VU stage keeps the 250 VU gate closed', () => {
  assert.throws(() => checkGate('scale250', 'staging', [report('load100', 'FAIL')], CONFIG), {
    code: 'GATE_CLOSED',
  });
});

test('a synthetic 100 VU pass does not open the 250 VU gate', () => {
  const reports = [report('load100', 'PASS', { synthetic: true })];
  assert.throws(() => checkGate('scale250', 'staging', reports, CONFIG), { code: 'GATE_CLOSED' });
});

test('a co-located 100 VU pass does not open the 250 VU gate', () => {
  const reports = [report('load100', 'PASS', { colocated: true })];
  assert.throws(() => checkGate('scale250', 'staging', reports, CONFIG), { code: 'GATE_CLOSED' });
});

test('a pass in another environment does not open the gate', () => {
  const reports = [report('load100', 'PASS', {}, 'ci disposable')];
  assert.throws(() => checkGate('scale250', 'staging', reports, CONFIG), { code: 'GATE_CLOSED' });
});

test('a real 100 VU pass opens the 250 VU gate', () => {
  assert.equal(checkGate('scale250', 'staging', [report('load100', 'PASS')], CONFIG), 'load100-x');
});

test('smoke needs no gate', () => {
  assert.equal(checkGate('smoke', 'staging', [], CONFIG), null);
});

const SUMMARY = { thresholds: [{ name: 'checks:rate>0.99', ok: true }] };

test('a clean exit with every threshold held is a pass', () => {
  assert.equal(resultFromRun(0, SUMMARY), 'PASS');
});

test('a clean exit with a breached threshold is not a pass', () => {
  assert.notEqual(resultFromRun(0, { thresholds: [{ name: 'checks', ok: false }] }), 'PASS');
});

test('the k6 thresholds exit code is a failure', () => {
  assert.equal(resultFromRun(99, SUMMARY), 'FAIL');
});

test('a killed run is aborted', () => {
  assert.equal(resultFromRun(-1, null), 'ABORTED');
});

const PLAN = { vus: 2, maxRate: null };

test('a report with a host name in a label is refused', () => {
  assert.throws(
    () =>
      buildReport({
        reportId: 'smoke-202612221000-abcdef',
        profileName: 'smoke',
        environment: 'staging',
        result: 'PASS',
        createdMs: T0,
        commitSha: null,
        plan: PLAN,
        summary: null,
        colocated: true,
        bottleneck: 'db.internal.example',
      }),
    { code: 'BAD_REPORT' },
  );
});

test('a missing k6 summary records a 100% error rate, never a clean run', () => {
  const built = buildReport({
    reportId: 'smoke-202612221000-abcdef',
    profileName: 'smoke',
    environment: 'staging',
    result: 'ABORTED',
    createdMs: T0,
    commitSha: null,
    plan: PLAN,
    summary: null,
    colocated: true,
  });
  assert.equal(built.summary.metrics.errorRate, 1);
});

test('a report id that escapes the reports directory is refused', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'perf-reports-'));
  const outcome = await refusal(writeReport(dir, { reportId: '../escape', summary: {} }));
  await rm(dir, { recursive: true, force: true });
  assert.equal(outcome, 'BAD_PATH');
});

test('a written report has JSON and Markdown copies', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'perf-reports-'));
  const built = buildReport({
    reportId: 'smoke-202612221000-abcdef',
    profileName: 'smoke',
    environment: 'staging',
    result: 'PASS',
    createdMs: T0,
    commitSha: 'f937ea99',
    plan: PLAN,
    summary: {
      durationSeconds: 60,
      vusMax: 2,
      requests: 300,
      rps: 5,
      p95Ms: 30,
      errorRate: 0,
      thresholds: [],
    },
    colocated: true,
  });
  await writeReport(dir, built);
  const files = (await readdir(dir)).sort();
  await rm(dir, { recursive: true, force: true });
  assert.deepEqual(files, ['smoke-202612221000-abcdef.json', 'smoke-202612221000-abcdef.md']);
});
