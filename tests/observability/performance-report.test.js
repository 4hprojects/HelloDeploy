import { test } from 'node:test';
import assert from 'node:assert/strict';

import { sanitizePerformanceReport } from '@hellodeploy/contracts';

const T0 = Date.UTC(2026, 11, 22, 10, 0, 0);

function valid(overrides = {}, summary = {}) {
  return {
    reportId: 'load100-20261222-1a2b3c',
    profile: 'load100',
    environment: 'staging',
    result: 'PASS',
    createdMs: T0,
    commitSha: 'f937ea99',
    ...overrides,
    summary: {
      synthetic: false,
      colocated: false,
      hardware: '4 vCPU 8 GiB',
      generator: 'separate runner',
      workload: { vus: 100, durationSeconds: 600 },
      metrics: { requests: 60000, rps: 100, p95Ms: 240, errorRate: 0.001 },
      thresholds: [{ name: 'http_req_duration:p(95)<500', ok: true }],
      resources: { baselineCpuPercent: 8, peakCpuPercent: 41 },
      ...summary,
    },
  };
}

test('a complete report passes and keeps its figures', () => {
  assert.equal(sanitizePerformanceReport(valid()).report.summary.metrics.p95Ms, 240);
});

test('fields outside the allowlist are dropped', () => {
  const { report } = sanitizePerformanceReport(valid({ targetUrl: 'https://example.test' }));
  assert.equal('targetUrl' in report, false);
});

test('raw k6 output nested in the summary is dropped', () => {
  const { report } = sanitizePerformanceReport(valid({}, { root_group: { checks: [] } }));
  assert.equal('root_group' in report.summary, false);
});

test('an environment label that names a host is refused', () => {
  assert.equal(sanitizePerformanceReport(valid({ environment: 'staging.example.com' })).ok, false);
});

test('an environment label that holds an address is refused', () => {
  assert.equal(sanitizePerformanceReport(valid({ environment: 'box 10.1.2.3' })).ok, false);
});

test('a label with a URL scheme is refused', () => {
  assert.equal(sanitizePerformanceReport(valid({}, { bottleneck: 'see http://x' })).ok, false);
});

test('an unknown result is refused', () => {
  assert.equal(sanitizePerformanceReport(valid({ result: 'GREEN' })).ok, false);
});

test('an error rate above 1 is refused', () => {
  assert.equal(
    sanitizePerformanceReport(
      valid({}, { metrics: { requests: 1, rps: 1, p95Ms: 1, errorRate: 3 } }),
    ).ok,
    false,
  );
});

test('a missing p95 is reported by name', () => {
  const result = sanitizePerformanceReport(
    valid({}, { metrics: { requests: 1, rps: 1, errorRate: 0 } }),
  );
  assert.deepEqual(result.errors, ['metrics.p95Ms is required']);
});

test('more than twenty thresholds are refused', () => {
  const thresholds = Array.from({ length: 21 }, () => ({ name: 'checks', ok: true }));
  assert.equal(sanitizePerformanceReport(valid({}, { thresholds })).ok, false);
});

test('synthetic defaults to false when omitted', () => {
  const input = valid();
  delete input.summary.synthetic;
  assert.equal(sanitizePerformanceReport(input).report.summary.synthetic, false);
});
