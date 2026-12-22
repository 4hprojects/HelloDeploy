// RES-03 (MongoDB latency and outage) and RES-10 (alert evaluator under
// concurrency and a database failure) against a disposable MongoDB behind
// Toxiproxy, with the production connection settings.
import { after, afterEach, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { normalizeMonitoringPolicy } from '@hellodeploy/contracts';
import {
  MonitoringIncident,
  Project,
  connectDatabase,
  disconnectDatabase,
  mongoose,
} from '@hellodeploy/database';

import { createRouteRegistry } from '../../apps/worker/src/observability/route-registry.js';
import { createAlertEngine } from '../../apps/worker/src/monitoring/alert-engine.js';
import {
  PROXIED,
  assertDisposableEnvironment,
  createToxiproxy,
  recordResult,
  timeUntil,
} from './lib/harness.js';

assertDisposableEnvironment();

const toxiproxy = createToxiproxy();
const policy = normalizeMonitoringPolicy(null);
const P1 = '64b000000000000000000001';

before(async () => {
  await toxiproxy.ensureProxy('mongo');
  await connectDatabase(`mongodb://127.0.0.1:${PROXIED.mongo.listen}/res03?directConnection=true`);
  await Promise.all(Object.values(mongoose.models).map((model) => model.init()));
});

afterEach(async () => {
  await toxiproxy.reset();
});

after(async () => {
  await toxiproxy.reset();
  await disconnectDatabase();
});

async function scenario(id, name, fault, body) {
  try {
    const evidence = await body();
    await recordResult({ id, name, fault, status: 'PASS', ...evidence });
  } catch (error) {
    await recordResult({ id, name, fault, status: 'FAIL', error: error.message });
    throw error;
  }
}

const registry = () =>
  createRouteRegistry({ platformDomain: 'platform.test', deploymentDomain: 'apps.test' });

const timed = async (work) => {
  const started = Date.now();
  await work();
  return Date.now() - started;
};

test('RES-03: during a MongoDB outage the registry keeps its last good routes', async () => {
  await scenario('RES-03', 'outage keeps routes', 'proxy disabled', async () => {
    const { insertedId } = await Project.collection.insertOne({
      platformSubdomain: 'res03-alpha',
      slug: 'res03-alpha',
      status: 'active',
    });
    const subject = registry();
    await subject.refresh();
    await toxiproxy.setEnabled('mongo', false);
    const refreshMs = await timed(() => subject.refresh());
    const resolved = subject.resolve('res03-alpha.apps.test');
    await toxiproxy.setEnabled('mongo', true);
    assert.equal(resolved, String(insertedId));
    // Bounded by serverSelectionTimeoutMS (10 s) plus slack.
    assert.ok(refreshMs < 15_000, `refresh took ${refreshMs} ms`);
    return { refreshWhileDownMs: refreshMs };
  });
});

test('RES-03: the registry picks up new routes once MongoDB returns', async () => {
  await scenario('RES-03', 'recovery', 'proxy disabled then enabled', async () => {
    const subject = registry();
    await toxiproxy.setEnabled('mongo', false);
    await subject.refresh();
    await toxiproxy.setEnabled('mongo', true);
    const name = `res03-beta-${Date.now()}`;
    const recoveryMs = await timeUntil(async () => {
      if ((await Project.collection.countDocuments({ platformSubdomain: name })) === 0) {
        await Project.collection.insertOne({
          platformSubdomain: name,
          slug: name,
          status: 'active',
        });
      }
      await subject.refresh();
      return subject.resolve(`${name}.apps.test`) !== 'unknown';
    });
    assert.ok(recoveryMs <= 120_000);
    return { recoveryMs };
  });
});

test('RES-03: 3 s of MongoDB latency slows the refresh but it still completes', async () => {
  await scenario('RES-03', 'latency 3000ms', 'latency 3000ms downstream', async () => {
    await Project.collection.insertOne({
      platformSubdomain: 'res03-slow',
      slug: 'res03-slow',
      status: 'active',
    });
    const subject = registry();
    await toxiproxy.addToxic('mongo', {
      type: 'latency',
      stream: 'downstream',
      attributes: { latency: 3000 },
    });
    const refreshMs = await timed(() => subject.refresh());
    assert.notEqual(subject.resolve('res03-slow.apps.test'), 'unknown');
    return { refreshMs };
  });
});

function failing(atMs) {
  return {
    collectedAt: new Date(atMs).toISOString(),
    intervals: { resourceSeconds: 15 },
    metrics: [],
    apps: [{ projectId: P1, slug: 'alpha', health: 'healthy' }],
    traffic: {
      enabled: true,
      paused: false,
      listening: true,
      since: new Date(atMs - 3_600_000).toISOString(),
      latestMinute: { startedAt: new Date(atMs - 80_000).toISOString() },
      scopes: [{ scopeId: P1, window5m: { requests: 500, error5xxPercent: 6, p95Ms: 100 } }],
    },
  };
}

test('RES-10: two evaluators racing on one breach open a single incident', async () => {
  await scenario(
    'RES-10',
    'concurrent evaluators',
    'two engines evaluate concurrently',
    async () => {
      await MonitoringIncident.deleteMany({});
      const start = Date.now();
      const clock = { now: start };
      const engines = [1, 2].map(() => createAlertEngine({ now: () => new Date(clock.now) }));
      for (const offset of [0, 310_000, 320_000]) {
        clock.now = start + offset;
        await Promise.all(engines.map((engine) => engine.evaluate(failing(clock.now), policy)));
      }
      const active = await MonitoringIncident.countDocuments({
        fingerprint: `project:errors:${P1}`,
        state: { $ne: 'resolved' },
      });
      assert.equal(active, 1);
      return { activeIncidents: active };
    },
  );
});

test('RES-10: an evaluation during a MongoDB outage fails bounded and leaves no duplicate', async () => {
  await scenario('RES-10', 'evaluate during outage', 'proxy disabled during evaluate', async () => {
    await MonitoringIncident.deleteMany({});
    const clock = { now: Date.now() };
    const engine = createAlertEngine({ now: () => new Date(clock.now) });
    await engine.evaluate(failing(clock.now), policy);
    clock.now += 310_000;
    await engine.evaluate(failing(clock.now), policy);
    await toxiproxy.setEnabled('mongo', false);
    // Past the once-a-minute lastSeen write, so this evaluation must write.
    clock.now += 90_000;
    const started = Date.now();
    const outcome = await engine.evaluate(failing(clock.now), policy).then(
      () => 'resolved',
      (error) => `rejected: ${error.name}`,
    );
    const evaluateMs = Date.now() - started;
    await toxiproxy.setEnabled('mongo', true);
    await timeUntil(async () => mongoose.connection.readyState === 1);
    clock.now += 30_000;
    await engine.evaluate(failing(clock.now), policy);
    const active = await MonitoringIncident.countDocuments({
      fingerprint: `project:errors:${P1}`,
      state: { $ne: 'resolved' },
    });
    assert.equal(active, 1);
    assert.ok(evaluateMs < 60_000, `evaluate took ${evaluateMs} ms`);
    // The fault must have been exercised: a write failed or waited for server selection.
    assert.ok(outcome !== 'resolved' || evaluateMs >= 5_000, `${outcome} in ${evaluateMs} ms`);
    return { outcome, evaluateMs, activeIncidents: active };
  });
});
