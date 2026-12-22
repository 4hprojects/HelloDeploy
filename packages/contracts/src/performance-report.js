/**
 * Performance test report schema, shared by the k6 report importer (writer)
 * and the admin capacity panel (reader). A report is a bounded, allowlisted
 * summary: figures, labels and threshold outcomes. It never carries a URL,
 * host name, address, header, token or raw k6 output.
 */

export const PerformanceProfile = Object.freeze({
  SMOKE: 'smoke',
  LOAD_100: 'load100',
  SCALE_250: 'scale250',
  SCALE_500: 'scale500',
  STRESS: 'stress',
  SPIKE: 'spike',
  BREAKPOINT: 'breakpoint',
  SOAK: 'soak',
  REGRESSION: 'regression',
});

export const PerformanceResult = Object.freeze({
  PASS: 'PASS',
  FAIL: 'FAIL',
  ABORTED: 'ABORTED',
  NOT_RUN: 'NOT_RUN',
});

/** Capacity milestones, in the only order they may be verified. */
export const CAPACITY_STAGES = Object.freeze([
  Object.freeze({ profile: PerformanceProfile.LOAD_100, vus: 100 }),
  Object.freeze({ profile: PerformanceProfile.SCALE_250, vus: 250 }),
  Object.freeze({ profile: PerformanceProfile.SCALE_500, vus: 500 }),
]);

export const MAX_PUBLISHED_REPORTS = 50;

const REPORT_ID = /^[a-z0-9][a-z0-9-]{5,63}$/;
const COMMIT_SHA = /^[0-9a-f]{7,40}$/;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9 ._()+-]{0,79}$/;
const THRESHOLD_NAME = /^[a-z_][a-z0-9_]{0,40}(\{[a-z_:0-9 ]{1,40}\})?(:[a-z0-9_()<>=. ]{1,40})?$/;
// Labels are free text from the operator: refuse anything that looks like a
// network identity so a report cannot smuggle one into the dashboard.
const IDENTITY_LIKE = [/\d{1,3}(\.\d{1,3}){3}/, /[a-z0-9-]\.[a-z]{2,}/i, /localhost/i];
const MAX_THRESHOLDS = 20;

/**
 * Validates and reduces a report to the allowlisted shape. Unknown fields
 * are dropped; a field that is present but invalid is an error, never
 * silently repaired, so a bad report is refused rather than half-imported.
 * Returns `{ ok: true, report }` or `{ ok: false, errors }`.
 */
export function sanitizePerformanceReport(input) {
  const errors = [];
  const raw = input && typeof input === 'object' ? input : {};
  const summary = raw.summary && typeof raw.summary === 'object' ? raw.summary : {};

  const pick = (name, value, test, required = true) => {
    if (value === undefined || value === null || value === '') {
      if (required) {
        errors.push(`${name} is required`);
      }
      return null;
    }
    if (!test(value)) {
      errors.push(`${name} is invalid`);
      return null;
    }
    return value;
  };
  const label = (name, value, required = false) =>
    pick(
      name,
      value,
      (v) => typeof v === 'string' && LABEL.test(v) && !IDENTITY_LIKE.some((re) => re.test(v)),
      required,
    );
  const number = (name, value, max, required = false) =>
    pick(
      name,
      value,
      (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max,
      required,
    );
  const flag = (name, value) => pick(name, value, (v) => typeof v === 'boolean', false);

  const report = {
    reportId: pick('reportId', raw.reportId, (v) => typeof v === 'string' && REPORT_ID.test(v)),
    profile: pick('profile', raw.profile, (v) => Object.values(PerformanceProfile).includes(v)),
    environment: label('environment', raw.environment, true),
    result: pick('result', raw.result, (v) => Object.values(PerformanceResult).includes(v)),
    createdMs: number('createdMs', raw.createdMs, 8.64e15, true),
    commitSha: pick(
      'commitSha',
      raw.commitSha,
      (v) => typeof v === 'string' && COMMIT_SHA.test(v),
      false,
    ),
  };

  const workload = summary.workload ?? {};
  const metrics = summary.metrics ?? {};
  const resources = summary.resources ?? {};
  const thresholds = Array.isArray(summary.thresholds) ? summary.thresholds : [];
  if (thresholds.length > MAX_THRESHOLDS) {
    errors.push(`thresholds: at most ${MAX_THRESHOLDS}`);
  }

  report.summary = {
    // Synthetic: a fixture or a dry run, never evidence. Co-located: the
    // generator shared the target's host, so the figures are not capacity.
    synthetic: flag('summary.synthetic', summary.synthetic) ?? false,
    colocated: flag('summary.colocated', summary.colocated) ?? false,
    hardware: label('summary.hardware', summary.hardware),
    generator: label('summary.generator', summary.generator),
    workload: {
      vus: number('workload.vus', workload.vus, 100_000, true),
      durationSeconds: number(
        'workload.durationSeconds',
        workload.durationSeconds,
        7 * 86_400,
        true,
      ),
      arrivalRate: number('workload.arrivalRate', workload.arrivalRate, 1e6),
      dataset: label('workload.dataset', workload.dataset),
    },
    metrics: {
      requests: number('metrics.requests', metrics.requests, 1e12, true),
      rps: number('metrics.rps', metrics.rps, 1e7, true),
      p50Ms: number('metrics.p50Ms', metrics.p50Ms, 3.6e6),
      p95Ms: number('metrics.p95Ms', metrics.p95Ms, 3.6e6, true),
      p99Ms: number('metrics.p99Ms', metrics.p99Ms, 3.6e6),
      errorRate: number('metrics.errorRate', metrics.errorRate, 1, true),
      checksPassRate: number('metrics.checksPassRate', metrics.checksPassRate, 1),
    },
    thresholds: thresholds.slice(0, MAX_THRESHOLDS).map((t, i) => ({
      name: pick(
        `thresholds[${i}].name`,
        t?.name,
        (v) => typeof v === 'string' && THRESHOLD_NAME.test(v),
      ),
      ok: pick(`thresholds[${i}].ok`, t?.ok, (v) => typeof v === 'boolean'),
    })),
    resources: {
      cpuCores: number('resources.cpuCores', resources.cpuCores, 1024),
      memoryTotalBytes: number('resources.memoryTotalBytes', resources.memoryTotalBytes, 2 ** 50),
      baselineCpuPercent: number('resources.baselineCpuPercent', resources.baselineCpuPercent, 100),
      peakCpuPercent: number('resources.peakCpuPercent', resources.peakCpuPercent, 100),
      baselineMemoryBytes: number(
        'resources.baselineMemoryBytes',
        resources.baselineMemoryBytes,
        2 ** 50,
      ),
      peakMemoryBytes: number('resources.peakMemoryBytes', resources.peakMemoryBytes, 2 ** 50),
    },
    recoverySeconds: number('summary.recoverySeconds', summary.recoverySeconds, 86_400),
    bottleneck: label('summary.bottleneck', summary.bottleneck),
  };

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, report };
}

/** Planning reserve for illustrative estimates (spec 08); not a host limit. */
export const CAPACITY_PLANNING_RESERVE_PERCENT = 25;
