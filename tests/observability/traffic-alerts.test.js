import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { MonitoringIncident } from '@hellodeploy/database';
import { normalizeMonitoringPolicy } from '@hellodeploy/contracts';

import { clearTestDb, startTestDb, stopTestDb } from '../helpers/worker-db.js';
import {
  createAlertEngine,
  isTrafficFeedHealthy,
  observeTraffic,
} from '../../apps/worker/src/monitoring/alert-engine.js';

const T0 = Date.UTC(2026, 11, 22, 10, 0, 0);
const policy = normalizeMonitoringPolicy(null);
const P1 = '64b000000000000000000001';

function window(overrides = {}) {
  return { requests: 500, error5xxPercent: 0, p95Ms: 120, ...overrides };
}

function snapshot(atMs, { scopes, listening = true, latestMinuteMs = atMs - 80_000 } = {}) {
  return {
    collectedAt: new Date(atMs).toISOString(),
    intervals: { resourceSeconds: 15 },
    metrics: [],
    apps: [{ projectId: P1, slug: 'alpha', health: 'healthy' }],
    traffic: {
      enabled: true,
      paused: false,
      listening,
      since: new Date(T0 - 3_600_000).toISOString(),
      latestMinute:
        latestMinuteMs === null ? null : { startedAt: new Date(latestMinuteMs).toISOString() },
      scopes: scopes ?? [{ scopeId: P1, window5m: window() }],
    },
  };
}

const find = (observations, fingerprint) => observations.find((o) => o.fingerprint === fingerprint);

test('a 6% server error rate over enough requests is critical', () => {
  const observed = observeTraffic(
    snapshot(T0, { scopes: [{ scopeId: P1, window5m: window({ error5xxPercent: 6 }) }] }),
    policy,
  );
  assert.equal(find(observed, `project:errors:${P1}`).level, 'critical');
});

test('an error rate below the minimum request volume is not judged', () => {
  const observed = observeTraffic(
    snapshot(T0, {
      scopes: [{ scopeId: P1, window5m: window({ requests: 99, error5xxPercent: 50 }) }],
    }),
    policy,
  );
  assert.equal(find(observed, `project:errors:${P1}`).unknown, true);
});

test('a p95 of 600 ms is a latency warning', () => {
  const observed = observeTraffic(
    snapshot(T0, { scopes: [{ scopeId: P1, window5m: window({ p95Ms: 600 }) }] }),
    policy,
  );
  assert.equal(find(observed, `project:latency:${P1}`).level, 'warning');
});

test('a stale feed opens a coverage warning and judges no project', () => {
  const observed = observeTraffic(snapshot(T0, { latestMinuteMs: T0 - 10 * 60_000 }), policy);
  assert.deepEqual(
    [find(observed, 'monitoring:traffic').level, find(observed, `project:errors:${P1}`)],
    ['warning', undefined],
  );
});

test('a feed whose last minute closed recently is healthy', () => {
  assert.equal(isTrafficFeedHealthy(snapshot(T0)), true);
});

test('unattributed traffic is never judged as a project', () => {
  const observed = observeTraffic(
    snapshot(T0, { scopes: [{ scopeId: 'unknown', window5m: window({ error5xxPercent: 90 }) }] }),
    policy,
  );
  assert.equal(find(observed, 'project:errors:unknown'), undefined);
});

test('a disabled feed produces no traffic observations', () => {
  const observed = observeTraffic({ ...snapshot(T0), traffic: { enabled: false } }, policy);
  assert.deepEqual(observed, []);
});

before(startTestDb);
after(stopTestDb);
beforeEach(clearTestDb);

async function runEngine(sequence) {
  const clock = { now: T0 };
  const engine = createAlertEngine({ now: () => new Date(clock.now) });
  for (const [offsetMs, snap] of sequence) {
    clock.now = T0 + offsetMs;
    await engine.evaluate(snap(clock.now), policy);
  }
  return MonitoringIncident.find({ rule: 'project.errors' }).lean();
}

const failing = (at) =>
  snapshot(at, { scopes: [{ scopeId: P1, window5m: window({ error5xxPercent: 6 }) }] });

test('a sustained error rate opens one incident, not one per evaluation', async () => {
  const incidents = await runEngine([
    [0, failing],
    [150_000, failing],
    [300_000, failing],
    [315_000, failing],
  ]);
  assert.deepEqual(
    incidents.map((i) => [i.state, i.severity]),
    [['active', 'critical']],
  );
});

test('an error spike shorter than the sustain window opens nothing', async () => {
  const incidents = await runEngine([
    [0, failing],
    [60_000, (at) => snapshot(at)],
  ]);
  assert.equal(incidents.length, 0);
});

test('a stale feed leaves an open error incident open', async () => {
  const incidents = await runEngine([
    [0, failing],
    [300_000, failing],
    [400_000, (at) => snapshot(at, { scopes: [], latestMinuteMs: at - 10 * 60_000 })],
  ]);
  assert.equal(incidents[0].state, 'active');
});

test('recovery below the clear level resolves the incident', async () => {
  const incidents = await runEngine([
    [0, failing],
    [300_000, failing],
    [320_000, (at) => snapshot(at)],
    [390_000, (at) => snapshot(at)],
  ]);
  assert.deepEqual([incidents[0].state, incidents[0].resolution], ['resolved', 'recovered']);
});
