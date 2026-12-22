#!/usr/bin/env node
/**
 * Guarded k6 runner for isolated HelloDeploy test targets (ORF spec 09).
 *
 *   PERF_TARGET_ALLOWLIST=staging-box.example \
 *   node scripts/perf/run-k6.js --profile smoke --base-url https://staging-box.example \
 *     --marker staging-1 --environment "staging"
 *
 * Refuses: platform domains, this machine (also the production host),
 * loopback outside a GitHub-hosted runner, hosts not in
 * PERF_TARGET_ALLOWLIST, redirects, targets that do not echo the marker
 * (PERF_TEST_ENVIRONMENT_MARKER on the target), loads above the hard caps,
 * and any stage whose preceding stage has no PASS report for the same
 * environment. Writes a sanitized JSON and Markdown report to --reports-dir.
 *
 * Exit: 0 PASS (or a dry run), 1 FAIL/ABORTED, 2 refused before any load.
 */
import { spawn, execFileSync } from 'node:child_process';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import {
  PerfGuardError,
  buildReport,
  checkGate,
  checkTargetIdentity,
  newReportId,
  parseEnvironmentLabel,
  parseMarker,
  planRun,
  readReports,
  resultFromRun,
  validateTarget,
  writeReport,
} from './lib/guard.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const K6_DIR = resolve(HERE, '..', '..', 'tests', 'performance', 'k6');
const KILL_GRACE_SECONDS = 120;

const { values: args } = parseArgs({
  options: {
    profile: { type: 'string' },
    'base-url': { type: 'string' },
    marker: { type: 'string', default: process.env.PERF_TEST_MARKER },
    environment: { type: 'string' },
    'max-vus': { type: 'string' },
    'max-rate': { type: 'string' },
    'reports-dir': { type: 'string', default: 'perf-reports' },
    commit: { type: 'string' },
    hardware: { type: 'string' },
    generator: { type: 'string' },
    resources: { type: 'string' },
    bottleneck: { type: 'string' },
    'k6-binary': { type: 'string', default: process.env.K6_BINARY || 'k6' },
    'dry-run': { type: 'boolean', default: false },
  },
});

try {
  process.exitCode = await main();
} catch (error) {
  if (error instanceof PerfGuardError) {
    console.error(`[perf] ${error.code}: ${error.message}`);
    process.exitCode = 2;
  } else {
    console.error(`[perf] unexpected failure: ${error.message}`);
    process.exitCode = 1;
  }
}

async function main() {
  const config = JSON.parse(await readFile(join(K6_DIR, 'profiles.json'), 'utf8'));
  const marker = parseMarker(args.marker);
  const environment = parseEnvironmentLabel(args.environment);
  const plan = planRun(
    args.profile,
    {
      maxVus: args['max-vus'] ? Number(args['max-vus']) : null,
      maxRate: args['max-rate'] ? Number(args['max-rate']) : null,
    },
    config,
  );
  const target = await validateTarget(args['base-url'], {
    allowlist: (process.env.PERF_TARGET_ALLOWLIST ?? '').split(',').filter(Boolean),
  });
  const reports = await readReports(args['reports-dir']);
  const gateReport = checkGate(args.profile, environment, reports, config);
  await checkTargetIdentity(target.url, marker);

  console.log(
    `[perf] ${args.profile}: up to ${plan.vus} VUs, about ${plan.durationSeconds}s, environment "${environment}"` +
      (gateReport ? `, gate opened by ${gateReport}` : '') +
      (target.isLoopback ? ' (co-located: not capacity evidence)' : ''),
  );
  if (args['dry-run']) {
    console.log('[perf] dry run: all checks passed, no load sent');
    return 0;
  }

  const createdMs = Date.now();
  const reportId = newReportId(args.profile, createdMs);
  await mkdir(args['reports-dir'], { recursive: true, mode: 0o750 });
  const summaryPath = resolve(args['reports-dir'], `.summary-${reportId}.json`);
  const exitCode = await runK6({
    binary: args['k6-binary'],
    env: {
      HD_PROFILE: args.profile,
      HD_BASE_URL: target.url.origin,
      HD_MARKER: marker,
      HD_MAX_VUS: String(plan.vus),
      HD_MAX_RATE: String(plan.maxRate ?? 0),
      HD_SUMMARY_PATH: summaryPath,
      // k6 connects to the addresses checked above, never a fresh lookup.
      HD_HOST_PIN: `${target.hostname}=${pinnedAddress(target.addresses[0])}`,
    },
    timeoutSeconds: plan.durationSeconds + KILL_GRACE_SECONDS,
  });
  const summary = await readFile(summaryPath, 'utf8')
    .then(JSON.parse)
    .catch(() => null);
  await rm(summaryPath, { force: true });

  const result = resultFromRun(exitCode, summary);
  const report = buildReport({
    reportId,
    profileName: args.profile,
    environment,
    result,
    createdMs,
    commitSha: args.commit ?? currentCommit(),
    plan,
    summary,
    colocated: target.isLoopback,
    hardware: args.hardware ?? null,
    generator: args.generator ?? null,
    resources: args.resources ? JSON.parse(await readFile(args.resources, 'utf8')) : {},
    bottleneck: args.bottleneck ?? null,
  });
  const written = await writeReport(args['reports-dir'], report);
  console.log(`[perf] ${result}: ${written.json}`);
  console.log(`[perf] ${result}: ${written.markdown}`);
  return result === 'PASS' ? 0 : 1;
}

function runK6({ binary, env, timeoutSeconds }) {
  const flags = Object.entries(env).flatMap(([key, value]) => ['-e', `${key}=${value}`]);
  return new Promise((resolvePromise, reject) => {
    const child = spawn(binary, ['run', '--quiet', ...flags, join(K6_DIR, 'hellodeploy.js')], {
      stdio: 'inherit',
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
    });
    // Hard stop even if k6 or the target stops reporting.
    const timer = setTimeout(() => {
      console.error('[perf] wall-clock cap reached; stopping k6');
      child.kill('SIGINT');
      setTimeout(() => child.kill('SIGKILL'), 15_000).unref();
    }, timeoutSeconds * 1000);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new PerfGuardError('K6_MISSING', `Could not start k6 (${error.code}).`));
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolvePromise(signal ? -1 : code);
    });
  });
}

function currentCommit() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

function pinnedAddress(address) {
  return address.includes(':') ? `[${address}]` : address;
}
