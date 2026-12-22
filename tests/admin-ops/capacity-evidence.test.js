import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildCapacityEvidence,
  getPerformanceReports,
} from '../../apps/web/src/services/admin-ops/capacity-evidence.service.js';

const T0 = Date.UTC(2026, 11, 22, 10, 0, 0);
const HOUR = 3_600_000;
const GiB = 1024 ** 3;

function report(
  profile,
  result,
  { at = T0, vus = 100, summary = {}, metrics = {}, resources = {} } = {},
) {
  return {
    reportId: `${profile}-${at}`,
    profile,
    environment: 'staging',
    result,
    createdMs: at,
    commitSha: 'f937ea99',
    summary: {
      synthetic: false,
      colocated: false,
      hardware: '4 vCPU 8 GiB',
      workload: { vus, durationSeconds: 600 },
      metrics: { requests: 60000, rps: 100, p95Ms: 200, errorRate: 0.001, ...metrics },
      thresholds: [],
      resources,
      bottleneck: null,
      ...summary,
    },
  };
}

const evidence = (...reports) => buildCapacityEvidence({ available: true, reports });

test('with no reports the capacity is untested', () => {
  assert.equal(evidence().verified, null);
});

test('with no reports the next test is the 100 VU stage', () => {
  assert.equal(evidence().nextTest, 'Run the 100 VU stage on the isolated staging target.');
});

test('a real 100 VU pass is the verified stage', () => {
  assert.equal(evidence(report('load100', 'PASS')).verified.vus, 100);
});

test('a synthetic pass is never verified', () => {
  assert.equal(
    evidence(report('load100', 'PASS', { summary: { synthetic: true } })).verified,
    null,
  );
});

test('a co-located pass is never verified', () => {
  assert.equal(
    evidence(report('load100', 'PASS', { summary: { colocated: true } })).verified,
    null,
  );
});

test('a 250 VU pass without a 100 VU pass is out of order', () => {
  assert.equal(evidence(report('scale250', 'PASS', { vus: 250 })).stages[1].outOfOrder, true);
});

test('a 250 VU pass dated before the 100 VU pass does not verify 250', () => {
  const result = evidence(
    report('scale250', 'PASS', { at: T0, vus: 250 }),
    report('load100', 'PASS', { at: T0 + HOUR }),
  );
  assert.equal(result.verified.vus, 100);
});

test('a 500 VU pass does not count while the 250 VU stage last failed', () => {
  const result = evidence(
    report('load100', 'PASS', { at: T0 }),
    report('scale250', 'FAIL', { at: T0 + HOUR, vus: 250 }),
    report('scale500', 'PASS', { at: T0 + 2 * HOUR, vus: 500 }),
  );
  assert.equal(result.verified.vus, 100);
});

test('a failed stage asks for the bottleneck fix and a repeat of that stage', () => {
  const result = evidence(
    report('load100', 'PASS', { at: T0 }),
    report('scale250', 'FAIL', { at: T0 + HOUR, vus: 250 }),
  );
  assert.equal(result.nextTest, 'Find and fix the bottleneck, then repeat the 250 VU stage.');
});

test('all three stages passing in order verifies 500 VUs', () => {
  const result = evidence(
    report('load100', 'PASS', { at: T0 }),
    report('scale250', 'PASS', { at: T0 + HOUR, vus: 250 }),
    report('scale500', 'PASS', { at: T0 + 2 * HOUR, vus: 500 }),
  );
  assert.equal(result.verified.vus, 500);
});

test('the CPU estimate uses the measured increment and the 25% reserve', () => {
  // (75 - 10) / ((50 - 10) / 100) = 162.5 req/s
  const result = evidence(
    report('load100', 'PASS', { resources: { baselineCpuPercent: 10, peakCpuPercent: 50 } }),
  );
  assert.deepEqual([result.estimate.rps, result.estimate.bindingResource], [162, 'CPU']);
});

test('memory binds when it runs out before CPU', () => {
  // usable 6 GiB - 2 GiB baseline over 2 GiB per 100 req/s = 200 req/s
  const result = evidence(
    report('load100', 'PASS', {
      resources: {
        baselineCpuPercent: 5,
        peakCpuPercent: 20,
        memoryTotalBytes: 8 * GiB,
        baselineMemoryBytes: 2 * GiB,
        peakMemoryBytes: 4 * GiB,
      },
    }),
  );
  assert.equal(result.estimate.bindingResource, 'memory');
});

test('an estimate beyond twice the measured rate is refused', () => {
  const result = evidence(
    report('load100', 'PASS', { resources: { baselineCpuPercent: 5, peakCpuPercent: 15 } }),
  );
  assert.equal(result.estimate.available, false);
});

test('an estimate is refused when the measured load already used the planning budget', () => {
  const result = evidence(
    report('load100', 'PASS', { resources: { baselineCpuPercent: 10, peakCpuPercent: 80 } }),
  );
  assert.match(result.estimate.reason, /already used the planning budget/);
});

test('no estimate without baseline and peak figures', () => {
  assert.equal(evidence(report('load100', 'PASS')).estimate.available, false);
});

test('regression compares against the previous comparable pass', () => {
  const result = evidence(
    report('regression', 'PASS', { at: T0, metrics: { p95Ms: 200 } }),
    report('regression', 'PASS', { at: T0 + HOUR, metrics: { p95Ms: 250 } }),
  );
  assert.equal(result.regression.p95DeltaPercent, 25);
});

test('regression has no baseline when the workload differs', () => {
  const result = evidence(
    report('regression', 'PASS', { at: T0, vus: 50 }),
    report('regression', 'PASS', { at: T0 + HOUR, vus: 100 }),
  );
  assert.equal(result.regression.baseline, null);
});

function fakeRedis(value) {
  return { status: 'ready', get: async () => value };
}

test('published reports that fail sanitization are dropped on read', async () => {
  const good = { ...report('smoke', 'PASS'), createdAt: new Date(T0).toISOString() };
  const tampered = { ...good, reportId: 'smoke-tampered', environment: 'host 10.0.0.1' };
  const result = await getPerformanceReports({
    redis: fakeRedis(JSON.stringify({ publishedAt: null, reports: [good, tampered] })),
  });
  assert.deepEqual(
    result.reports.map((r) => r.reportId),
    [good.reportId],
  );
});

test('reports are unavailable while Redis is not ready', async () => {
  const result = await getPerformanceReports({ redis: { status: 'connecting' } });
  assert.equal(result.available, false);
});

test('a published disk forecast keeps only its numeric fields', async () => {
  const result = await getPerformanceReports({
    redis: fakeRedis(
      JSON.stringify({
        reports: [],
        diskForecast: {
          available: true,
          growthPercentPerDay: 0.5,
          daysUntilFull: 120,
          days: 30,
          note: '<b>',
        },
      }),
    ),
  });
  assert.deepEqual(result.diskForecast, {
    available: true,
    growthPercentPerDay: 0.5,
    daysUntilFull: 120,
    days: 30,
  });
});
