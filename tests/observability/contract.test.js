import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  emptyHistogram,
  histogramQuantile,
  histogramSlot,
  normalizeMonitoringPolicy,
  normalizeObservabilityPolicy,
  parseTelemetryRecord,
  validateMonitoringPolicyInput,
  validateObservabilityPolicyInput,
} from '@hellodeploy/contracts';

const record = (overrides = {}) => ({
  t: '1766361600.250',
  host: 'alpha.apps.test',
  status: '200',
  rt: '0.045',
  urt: '0.040',
  bin: '512',
  bout: '1024',
  ip: '203.0.113.9',
  ua: 'Mozilla/5.0',
  ...overrides,
});

test('a valid telemetry record parses to an event in milliseconds', () => {
  const parsed = parseTelemetryRecord(record());
  assert.deepEqual(parsed.event, {
    observedAtMs: 1766361600250,
    host: 'alpha.apps.test',
    status: 200,
    durationMs: 45,
    upstreamMs: 40,
    bytesIn: 512,
    bytesOut: 1024,
  });
});

test('the parsed event carries no address or user agent', () => {
  const parsed = parseTelemetryRecord(record());
  assert.equal(JSON.stringify(parsed.event).includes('203.0.113.9'), false);
});

test('identity is returned separately for hashing', () => {
  const parsed = parseTelemetryRecord(record());
  assert.deepEqual(parsed.identity, { address: '203.0.113.9', userAgent: 'Mozilla/5.0' });
});

test('a missing upstream time reads as null, not zero', () => {
  assert.equal(parseTelemetryRecord(record({ urt: '-' })).event.upstreamMs, null);
});

test('several upstream attempts are summed', () => {
  assert.equal(parseTelemetryRecord(record({ urt: '0.010, 0.020' })).event.upstreamMs, 30);
});

test('upstream attempts separated by a colon are summed', () => {
  assert.equal(parseTelemetryRecord(record({ urt: '0.010 : 0.020' })).event.upstreamMs, 30);
});

test('an implausibly long upstream list is not parsed', () => {
  const padded = `0.010${' '.repeat(2000)},0.020`;
  assert.equal(parseTelemetryRecord(record({ urt: padded })).event?.upstreamMs ?? null, null);
});

test('an out-of-range status is rejected', () => {
  assert.equal(parseTelemetryRecord(record({ status: '999' })).reason, 'bad-status');
});

test('a host with path characters is rejected', () => {
  assert.equal(parseTelemetryRecord(record({ host: 'a.test/../x' })).reason, 'bad-host');
});

test('a negative byte count is rejected', () => {
  assert.equal(parseTelemetryRecord(record({ bin: '-1' })).reason, 'bad-bytes');
});

test('a non-object record is rejected', () => {
  assert.equal(parseTelemetryRecord(['x']).reason, 'not-an-object');
});

test('a duration on a bound lands in that bound slot', () => {
  assert.equal(histogramSlot(10), 0);
});

test('a duration past the last bound lands in the overflow slot', () => {
  assert.equal(histogramSlot(10_001), 10);
});

test('an empty histogram has no quantile', () => {
  assert.equal(histogramQuantile(emptyHistogram(), 0.95), null);
});

test('the p95 of uniform 100-250 ms requests interpolates inside that slot', () => {
  const histogram = emptyHistogram();
  histogram[histogramSlot(200)] = 100;
  assert.equal(histogramQuantile(histogram, 0.95), 243);
});

test('overflow requests report the last bound as a floor', () => {
  const histogram = emptyHistogram();
  histogram[10] = 5;
  assert.equal(histogramQuantile(histogram, 0.5), 10_000);
});

test('default observability retention is 7/90/365 days and 365-day reports', () => {
  assert.deepEqual(normalizeObservabilityPolicy(null).retention, {
    minuteDays: 7,
    hourDays: 90,
    dayDays: 365,
    reportDays: 365,
  });
});

test('an inverted stored retention falls back to defaults', () => {
  const policy = normalizeObservabilityPolicy({
    retention: { minuteDays: 14, hourDays: 7, dayDays: 365, reportDays: 365 },
  });
  assert.equal(policy.retention.hourDays, 90);
});

test('the monitoring policy carries the observability section', () => {
  assert.equal(normalizeMonitoringPolicy(null).observability.thresholds.minRequests, 100);
});

test('traffic collection is on by default in the policy', () => {
  assert.equal(normalizeMonitoringPolicy(null).collectors.traffic, true);
});

const observabilityForm = (overrides = {}) => ({
  'observability.retention.minuteDays': '7',
  'observability.retention.hourDays': '90',
  'observability.retention.dayDays': '365',
  'observability.retention.reportDays': '365',
  'observability.thresholds.errorRate.warning': '1',
  'observability.thresholds.errorRate.critical': '5',
  'observability.thresholds.errorRate.clear': '0.5',
  'observability.thresholds.errorRate.sustainSeconds': '300',
  'observability.thresholds.latencyP95.warning': '500',
  'observability.thresholds.latencyP95.critical': '1000',
  'observability.thresholds.latencyP95.clear': '400',
  'observability.thresholds.latencyP95.sustainSeconds': '300',
  'observability.thresholds.minRequests': '100',
  'observability.visitorCap': '20000',
  ...overrides,
});

test('a form without the observability section keeps the current values', () => {
  const current = normalizeObservabilityPolicy({ visitorCap: 500 });
  assert.equal(validateObservabilityPolicyInput({}, current).value.visitorCap, 500);
});

test('a valid observability form is accepted', () => {
  assert.equal(validateObservabilityPolicyInput(observabilityForm(), null).ok, true);
});

test('shortening retention without confirmation is refused', () => {
  const result = validateObservabilityPolicyInput(
    observabilityForm({ 'observability.retention.dayDays': '180' }),
    null,
  );
  assert.ok(result.errors['observability.confirmShorterRetention']);
});

test('shortening retention with confirmation is accepted', () => {
  const result = validateObservabilityPolicyInput(
    observabilityForm({
      'observability.retention.dayDays': '180',
      'observability.confirmShorterRetention': 'on',
    }),
    null,
  );
  assert.equal(result.value.retention.dayDays, 180);
});

test('retention above the limit is refused', () => {
  const result = validateObservabilityPolicyInput(
    observabilityForm({ 'observability.retention.dayDays': '731' }),
    null,
  );
  assert.ok(result.errors['observability.retention.dayDays']);
});

test('a recovery level at or above warning is refused', () => {
  const result = validateObservabilityPolicyInput(
    observabilityForm({ 'observability.thresholds.errorRate.clear': '1' }),
    null,
  );
  assert.ok(result.errors['observability.thresholds.errorRate.clear']);
});

test('observability errors surface through the monitoring policy validator', () => {
  const result = validateMonitoringPolicyInput(
    observabilityForm({ 'observability.visitorCap': '5' }),
  );
  assert.ok(result.errors['observability.visitorCap']);
});
