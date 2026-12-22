import { createHash, randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { networkInterfaces } from 'node:os';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

import { PerformanceResult, sanitizePerformanceReport } from '@hellodeploy/contracts';

/**
 * Safety checks for performance runs (spec 09). Every check fails closed:
 * a target is accepted only when it is allowlisted, not a platform domain,
 * not this machine (which is also the production host), answers without a
 * redirect and echoes the operator's environment marker.
 */

export class PerfGuardError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const PLATFORM_NAMES = /(hellodeploy|hellorun|hellotasks|hellopera|hellouniversity)/i;
const MARKER = /^[a-z0-9][a-z0-9-]{2,39}$/;
const ENVIRONMENT_LABEL = /^[a-z0-9][a-z0-9 -]{1,39}$/;
// k6 exit codes: 0 all thresholds passed, 99 thresholds failed at the end.
const K6_THRESHOLDS_FAILED = 99;

/** True only on a GitHub-hosted runner, the one place loopback is a disposable target. */
export function isDisposableRunner(env = process.env) {
  return env.GITHUB_ACTIONS === 'true' && env.RUNNER_ENVIRONMENT === 'github-hosted';
}

export function parseMarker(value) {
  if (typeof value !== 'string' || !MARKER.test(value)) {
    throw new PerfGuardError(
      'BAD_MARKER',
      'The environment marker must be 3-40 of a-z, 0-9 and -.',
    );
  }
  return value;
}

export function parseEnvironmentLabel(value) {
  if (typeof value !== 'string' || !ENVIRONMENT_LABEL.test(value) || PLATFORM_NAMES.test(value)) {
    throw new PerfGuardError(
      'BAD_ENVIRONMENT',
      'The environment label must be 2-40 of a-z, 0-9, space and - and must not name a platform domain.',
    );
  }
  return value;
}

/**
 * Validates the base URL and where it resolves. Returns
 * `{ url, hostname, isLoopback }` or throws PerfGuardError.
 */
export async function validateTarget(
  baseUrl,
  {
    allowlist = [],
    env = process.env,
    resolveHost = (host) => lookup(host, { all: true }),
    localAddresses = listLocalAddresses,
  } = {},
) {
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new PerfGuardError('BAD_URL', 'The base URL is not a valid URL.');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new PerfGuardError('BAD_URL', 'The base URL must use http or https.');
  }
  if (url.username || url.password || url.search || url.hash || !['', '/'].includes(url.pathname)) {
    throw new PerfGuardError(
      'BAD_URL',
      'The base URL must be an origin only: no credentials, path, query or fragment.',
    );
  }
  const hostname = normalizeHost(url.hostname);
  if (PLATFORM_NAMES.test(hostname)) {
    throw new PerfGuardError('PLATFORM_TARGET', 'Refused: the target is a platform domain.');
  }
  for (const domain of [env.PLATFORM_DOMAIN, env.DEPLOYMENT_DOMAIN].filter(Boolean)) {
    const bare = normalizeHost(domain.replace(/:\d+$/, ''));
    if (bare && (hostname === bare || hostname.endsWith(`.${bare}`))) {
      throw new PerfGuardError(
        'PLATFORM_TARGET',
        'Refused: the target is under a configured platform domain.',
      );
    }
  }

  const addresses = (await resolveHost(hostname)).map((entry) => normalizeAddress(entry.address));
  if (addresses.length === 0) {
    throw new PerfGuardError('UNRESOLVED', 'The target host did not resolve.');
  }
  const isLoopback = addresses.every(isLoopbackAddress);
  if (addresses.some(isLoopbackAddress) && !isLoopback) {
    throw new PerfGuardError(
      'MIXED_TARGET',
      'Refused: the target resolves to loopback and non-loopback addresses.',
    );
  }
  if (isLoopback) {
    if (!isDisposableRunner(env)) {
      throw new PerfGuardError(
        'LOCAL_TARGET',
        'Refused: loopback targets are allowed only on a GitHub-hosted runner (this machine may host production).',
      );
    }
    return { url, hostname, addresses, isLoopback: true };
  }

  const local = new Set(localAddresses().map(normalizeAddress));
  if (addresses.some((address) => local.has(address))) {
    throw new PerfGuardError(
      'LOCAL_TARGET',
      'Refused: the target resolves to an address of this machine.',
    );
  }
  if (!allowlist.map(normalizeHost).includes(hostname)) {
    throw new PerfGuardError(
      'NOT_ALLOWLISTED',
      'Refused: the target host is not in PERF_TARGET_ALLOWLIST.',
    );
  }
  return { url, hostname, addresses, isLoopback: false };
}

/**
 * Confirms the target is the isolated environment the operator named: it
 * must answer /health directly (no redirect) and echo the marker header.
 */
export async function checkTargetIdentity(url, marker, fetchImpl = fetch) {
  let response;
  try {
    response = await fetchImpl(new URL('/health', url), {
      redirect: 'manual',
      headers: { 'X-HelloDeploy-Test-Environment': marker },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    throw new PerfGuardError('UNREACHABLE', `The target did not answer /health (${error.name}).`);
  }
  if (response.status >= 300 && response.status < 400) {
    throw new PerfGuardError(
      'REDIRECT',
      'Refused: the target redirects; give the final origin of the test environment.',
    );
  }
  if (response.status !== 200) {
    throw new PerfGuardError('UNHEALTHY', `The target /health answered ${response.status}.`);
  }
  if (response.headers.get('x-hellodeploy-test-environment') !== marker) {
    throw new PerfGuardError(
      'MARKER_MISMATCH',
      'Refused: the target does not echo the environment marker (PERF_TEST_ENVIRONMENT_MARKER unset or different).',
    );
  }
}

/**
 * Load limits for one profile: refuses unknown profiles, profiles that need
 * an explicit maximum, and any value above the hard caps.
 */
export function planRun(profileName, { maxVus = null, maxRate = null } = {}, config) {
  const profile = config.profiles[profileName];
  if (!profile) {
    throw new PerfGuardError(
      'BAD_PROFILE',
      `Unknown profile. Choose one of: ${Object.keys(config.profiles).join(', ')}.`,
    );
  }
  const caps = config.hardCaps;
  if (profile.needsMaxVus && !(maxVus > 0)) {
    throw new PerfGuardError(
      'NEEDS_MAX',
      `The ${profileName} profile needs --max-vus (the preauthorized maximum).`,
    );
  }
  if (profile.needsMaxRate && !(maxRate > 0)) {
    throw new PerfGuardError(
      'NEEDS_MAX',
      `The ${profileName} profile needs --max-rate (requests per second).`,
    );
  }
  const vus = profile.needsMaxVus || profile.kind === 'arrival' ? (maxVus ?? 100) : profile.vus;
  if (vus > caps.vus) {
    throw new PerfGuardError(
      'OVER_CAP',
      `Refused: ${vus} VUs is above the hard cap of ${caps.vus}.`,
    );
  }
  if (maxRate !== null && maxRate > caps.arrivalRate) {
    throw new PerfGuardError(
      'OVER_CAP',
      `Refused: ${maxRate} req/s is above the hard cap of ${caps.arrivalRate}.`,
    );
  }
  const durationSeconds = plannedDuration(profile);
  if (durationSeconds > caps.durationSeconds) {
    throw new PerfGuardError(
      'OVER_CAP',
      `Refused: ${durationSeconds}s is above the hard cap of ${caps.durationSeconds}s.`,
    );
  }
  return { profile, vus, maxRate, durationSeconds };
}

function plannedDuration(profile) {
  switch (profile.kind) {
    case 'constant':
      return profile.durationSeconds;
    case 'ramp':
      return profile.rampSeconds + profile.holdSeconds + profile.downSeconds;
    case 'steps':
      return profile.stepFractions.length * (profile.stepSeconds + 30);
    case 'spike':
      return 80 + profile.spikeSeconds + profile.recoverySeconds;
    case 'arrival':
      return profile.rampSeconds;
    default:
      return Infinity;
  }
}

/**
 * Stage gate: a profile runs only after a real PASS of the profile it
 * requires, for the same environment label. Synthetic and co-located
 * reports never open a gate beyond smoke.
 */
export function checkGate(profileName, environment, reports, config) {
  const required = config.profiles[profileName]?.requires;
  if (!required) {
    return null;
  }
  const passed = reports.find(
    (r) =>
      r.profile === required &&
      r.environment === environment &&
      r.result === PerformanceResult.PASS &&
      !r.summary.synthetic &&
      (required === 'smoke' || !r.summary.colocated),
  );
  if (!passed) {
    throw new PerfGuardError(
      'GATE_CLOSED',
      `Refused: ${profileName} needs a PASS report of ${required} for environment "${environment}" first.`,
    );
  }
  return passed.reportId;
}

/** Sanitized reports in the reports directory, newest first. Unreadable files are skipped. */
export async function readReports(dir) {
  let names;
  try {
    names = await readdir(dir);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return [];
    }
    throw error;
  }
  const reports = [];
  for (const name of names.filter((n) => n.endsWith('.json'))) {
    try {
      const result = sanitizePerformanceReport(JSON.parse(await readFile(join(dir, name), 'utf8')));
      if (result.ok) {
        reports.push(result.report);
      }
    } catch {
      // A corrupt file opens no gate; it is simply not evidence.
    }
  }
  return reports.sort((a, b) => b.createdMs - a.createdMs);
}

/** PASS only when k6 exited cleanly and every threshold held. */
export function resultFromRun(exitCode, summary) {
  if (exitCode === 0 && summary && summary.thresholds.every((t) => t.ok)) {
    return PerformanceResult.PASS;
  }
  if (exitCode === K6_THRESHOLDS_FAILED && summary) {
    return PerformanceResult.FAIL;
  }
  return PerformanceResult.ABORTED;
}

export function newReportId(profileName, nowMs) {
  const stamp = new Date(nowMs).toISOString().replace(/[-:T]/g, '').slice(0, 12);
  return `${profileName}-${stamp}-${randomBytes(3).toString('hex')}`;
}

/** Builds and sanitizes the report; throws if the result would not pass the schema. */
export function buildReport({
  reportId,
  profileName,
  environment,
  result,
  createdMs,
  commitSha,
  plan,
  summary,
  colocated,
  hardware = null,
  generator = null,
  resources = {},
  bottleneck = null,
}) {
  const checked = sanitizePerformanceReport({
    reportId,
    profile: profileName,
    environment,
    result,
    createdMs,
    commitSha,
    summary: {
      synthetic: false,
      colocated,
      hardware,
      generator,
      workload: {
        vus: summary?.vusMax ?? plan.vus,
        durationSeconds: summary?.durationSeconds ?? 0,
        arrivalRate: plan.maxRate,
        dataset: 'public read routes',
      },
      metrics: {
        requests: summary?.requests ?? 0,
        rps: summary?.rps ?? 0,
        p50Ms: summary?.p50Ms ?? null,
        p95Ms: summary?.p95Ms ?? 0,
        p99Ms: summary?.p99Ms ?? null,
        errorRate: summary?.errorRate ?? 1,
        checksPassRate: summary?.checksPassRate ?? null,
      },
      thresholds: (summary?.thresholds ?? []).slice(0, 20),
      resources,
      bottleneck,
    },
  });
  if (!checked.ok) {
    throw new PerfGuardError(
      'BAD_REPORT',
      `The report failed sanitization: ${checked.errors.join('; ')}`,
    );
  }
  return checked.report;
}

/** Writes `<reportId>.json` and `.md` inside `dir`; refuses any path that escapes it. */
export async function writeReport(dir, report) {
  const root = resolve(dir);
  const base = resolve(root, report.reportId);
  if (!base.startsWith(root + sep)) {
    throw new PerfGuardError('BAD_PATH', 'Refused: the report path escapes the reports directory.');
  }
  await mkdir(root, { recursive: true, mode: 0o750 });
  const json = `${JSON.stringify(report, null, 2)}\n`;
  const checksum = createHash('sha256').update(json).digest('hex');
  await writeFile(`${base}.json`, json, { mode: 0o640 });
  await writeFile(`${base}.md`, toMarkdown(report, checksum), { mode: 0o640 });
  return { json: `${base}.json`, markdown: `${base}.md`, checksum };
}

function toMarkdown(report, checksum) {
  const s = report.summary;
  const m = s.metrics;
  const fmt = (v, digits = 1) => (typeof v === 'number' ? v.toFixed(digits) : 'n/a');
  const lines = [
    `# Performance report ${report.reportId}`,
    '',
    `- Profile: ${report.profile}`,
    `- Result: **${report.result}**`,
    `- Environment: ${report.environment}${s.colocated ? ' (generator co-located with the target: not capacity evidence)' : ''}`,
    `- Commit: ${report.commitSha ?? 'n/a'}`,
    `- When (UTC): ${new Date(report.createdMs).toISOString()}`,
    `- Workload: up to ${s.workload.vus} VUs for ${s.workload.durationSeconds}s on ${s.workload.dataset}`,
    '',
    '| Metric | Value |',
    '| --- | --- |',
    `| Requests | ${m.requests} |`,
    `| Requests/s | ${fmt(m.rps)} |`,
    `| p50 / p95 / p99 (ms) | ${fmt(m.p50Ms)} / ${fmt(m.p95Ms)} / ${fmt(m.p99Ms)} |`,
    `| Failed requests | ${fmt(m.errorRate * 100, 2)}% |`,
    `| Checks passed | ${m.checksPassRate === null ? 'n/a' : `${fmt(m.checksPassRate * 100, 2)}%`} |`,
    '',
    '## Thresholds',
    '',
    ...s.thresholds.map((t) => `- ${t.ok ? 'held' : 'BREACHED'}: \`${t.name}\``),
    '',
    'Virtual users are simulated clients, not real visitors. A pass holds only for this commit, workload and environment.',
    '',
    `JSON checksum (sha256): ${checksum}`,
    '',
  ];
  return lines.join('\n');
}

/** Lower case, no brackets, no trailing dot: one spelling per host. */
export function normalizeHost(host) {
  return String(host)
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
}

/** IPv4-mapped IPv6 (both spellings) becomes plain IPv4 before any comparison. */
export function normalizeAddress(address) {
  const value = String(address).toLowerCase();
  const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(value);
  if (dotted) {
    return dotted[1];
  }
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(value);
  if (hex) {
    const high = parseInt(hex[1], 16);
    const low = parseInt(hex[2], 16);
    return [high >> 8, high & 255, low >> 8, low & 255].join('.');
  }
  return value;
}

// Loopback plus the unspecified addresses, which also reach this machine.
function isLoopbackAddress(address) {
  return (
    address === '::1' || address === '::' || address.startsWith('127.') || address.startsWith('0.')
  );
}

function listLocalAddresses() {
  return Object.values(networkInterfaces())
    .flat()
    .map((entry) => entry.address);
}
