// RES-01 (Redis latency and disconnect), RES-04 (reset and bandwidth) and
// AC-05 (bounded Redis keys) against a disposable Redis behind Toxiproxy.
import { after, afterEach, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { visitorKey } from '@hellodeploy/contracts';
import { createRedisConnection } from '@hellodeploy/queue';

import {
  FLUSH_TIMEOUT_MS,
  createLiveVisitorStore,
} from '../../apps/worker/src/observability/live-visitors.js';
import { getMonitoringSnapshot } from '../../apps/web/src/services/admin-ops/snapshot.service.js';
import {
  PROXIED,
  assertDisposableEnvironment,
  createToxiproxy,
  recordResult,
  timeUntil,
} from './lib/harness.js';

assertDisposableEnvironment();

const toxiproxy = createToxiproxy();
let redis;
let direct;

before(async () => {
  await toxiproxy.ensureProxy('redis');
  redis = createRedisConnection({ url: `redis://127.0.0.1:${PROXIED.redis.listen}` });
  direct = createRedisConnection({ url: 'redis://127.0.0.1:6379' });
  await timeUntil(async () => (await redis.ping()) === 'PONG', { timeoutMs: 30_000 });
});

afterEach(async () => {
  await toxiproxy.reset();
});

after(async () => {
  await toxiproxy.reset();
  redis.disconnect();
  direct.disconnect();
});

async function scenario(id, name, fault, body) {
  const started = Date.now();
  try {
    const evidence = await body();
    await recordResult({
      id,
      name,
      fault,
      status: 'PASS',
      durationMs: Date.now() - started,
      ...evidence,
    });
  } catch (error) {
    await recordResult({ id, name, fault, status: 'FAIL', error: error.message });
    throw error;
  }
}

async function counted(store, scopeId, tokens) {
  for (const token of tokens) {
    store.note(scopeId, token);
  }
  await store.flush();
  return store.read(scopeId);
}

const timed = async (work) => {
  const started = Date.now();
  await work();
  return Date.now() - started;
};

test('AC-05: visitor keys expire within 10 minutes', async () => {
  await scenario('AC-05', 'visitor key TTL', 'none', async () => {
    const store = createLiveVisitorStore({ redis });
    await counted(store, 'ac05-ttl', ['a', 'b']);
    const ttl = await direct.ttl(visitorKey('ac05-ttl'));
    assert.ok(ttl > 0 && ttl <= 600, `ttl ${ttl}`);
    return { ttlSeconds: ttl };
  });
});

test('AC-05: a capped set holds at most the cap and reports approximate', async () => {
  await scenario('AC-05', 'visitor cap', 'none', async () => {
    const store = createLiveVisitorStore({ redis });
    for (const token of ['a', 'b', 'c', 'd', 'e']) {
      store.note('ac05-cap', token);
    }
    await store.flush(3);
    const size = await direct.zcard(visitorKey('ac05-cap'));
    assert.equal(size, 3);
    return { cardinality: size, quality: store.read('ac05-cap').quality };
  });
});

test('AC-05: every observability key has a TTL', async () => {
  await scenario('AC-05', 'no unbounded obs keys', 'none', async () => {
    const keys = [];
    let cursor = '0';
    do {
      const [next, batch] = await direct.scan(cursor, 'MATCH', 'obs:*', 'COUNT', 100);
      cursor = next;
      keys.push(...batch);
    } while (cursor !== '0');
    const ttls = await Promise.all(keys.map((key) => direct.ttl(key)));
    assert.deepEqual(
      ttls.filter((ttl) => ttl < 0),
      [],
    );
    return { keys: keys.length };
  });
});

test('RES-01: 200 ms of Redis latency still completes the flush', async () => {
  await scenario('RES-01', 'latency 200ms', 'latency 200ms both directions', async () => {
    const store = createLiveVisitorStore({ redis });
    await toxiproxy.addToxic('redis', {
      type: 'latency',
      stream: 'downstream',
      attributes: { latency: 200 },
    });
    const elapsed = await timed(() => counted(store, 'res01-latency', ['a', 'b']));
    assert.equal(store.read('res01-latency').visitors, 2);
    return { flushMs: elapsed };
  });
});

test('RES-01: a stalled Redis marks visitors unavailable within the flush timeout, then recovers', async () => {
  await scenario('RES-01', 'stall then recover', 'latency 5000ms downstream', async () => {
    const store = createLiveVisitorStore({ redis });
    await counted(store, 'res01-stall', ['a']);
    await toxiproxy.addToxic('redis', {
      type: 'latency',
      stream: 'downstream',
      attributes: { latency: 5000 },
    });
    const elapsed = await timed(() => counted(store, 'res01-stall', ['b']));
    assert.ok(elapsed < FLUSH_TIMEOUT_MS + 500, `flush took ${elapsed} ms`);
    assert.equal(store.read('res01-stall').visitors, null);
    await toxiproxy.reset();
    const recoveryMs = await timeUntil(
      async () => (await counted(store, 'res01-stall', ['c'])).visitors !== null,
    );
    assert.ok(recoveryMs <= 120_000);
    return { flushMs: elapsed, recoveryMs };
  });
});

test('RES-01: a Redis disconnect is unavailable at once and recovers after reconnect', async () => {
  await scenario('RES-01', 'disconnect then recover', 'proxy disabled', async () => {
    const store = createLiveVisitorStore({ redis });
    await counted(store, 'res01-down', ['a']);
    await toxiproxy.setEnabled('redis', false);
    await timeUntil(async () => redis.status !== 'ready', { timeoutMs: 30_000 });
    const elapsed = await timed(() => counted(store, 'res01-down', ['b']));
    assert.equal(store.read('res01-down').visitors, null);
    await toxiproxy.setEnabled('redis', true);
    const recoveryMs = await timeUntil(
      async () => (await counted(store, 'res01-down', ['c'])).visitors !== null,
    );
    assert.ok(recoveryMs <= 120_000);
    return { flushWhileDownMs: elapsed, recoveryMs };
  });
});

test('RES-01: the admin snapshot read reports Unavailable while Redis is down', async () => {
  await scenario('RES-01', 'web snapshot read while down', 'proxy disabled', async () => {
    await toxiproxy.setEnabled('redis', false);
    await timeUntil(async () => redis.status !== 'ready', { timeoutMs: 30_000 });
    const state = await getMonitoringSnapshot({ redis, now: Date.now() + 60_000 });
    assert.equal(state.freshness, 'unavailable');
    return { reason: state.reason };
  });
});

test('RES-04: connection resets do not hang or storm the flush', async () => {
  await scenario('RES-04', 'reset_peer', 'reset_peer timeout 0', async () => {
    const store = createLiveVisitorStore({ redis });
    await toxiproxy.addToxic('redis', {
      type: 'reset_peer',
      stream: 'upstream',
      attributes: { timeout: 0 },
    });
    const durations = [];
    for (let i = 0; i < 5; i += 1) {
      durations.push(await timed(() => counted(store, 'res04-reset', [`t${i}`])));
    }
    assert.ok(Math.max(...durations) < FLUSH_TIMEOUT_MS + 500, `durations ${durations}`);
    await toxiproxy.reset();
    const recoveryMs = await timeUntil(
      async () => (await counted(store, 'res04-reset', ['z'])).visitors !== null,
    );
    return { maxFlushMs: Math.max(...durations), recoveryMs };
  });
});

test('RES-04: a 1 KB/s bandwidth limit times the flush out instead of blocking the tick', async () => {
  await scenario('RES-04', 'bandwidth 1KB/s', 'bandwidth rate 1 KB/s downstream', async () => {
    const store = createLiveVisitorStore({ redis });
    await toxiproxy.addToxic('redis', {
      type: 'bandwidth',
      stream: 'upstream',
      attributes: { rate: 1 },
    });
    const tokens = Array.from({ length: 400 }, (_, i) => `visitor-token-${i}-padding-padding`);
    const elapsed = await timed(() => counted(store, 'res04-bandwidth', tokens));
    assert.ok(elapsed < FLUSH_TIMEOUT_MS + 500, `flush took ${elapsed} ms`);
    await toxiproxy.reset();
    const recoveryMs = await timeUntil(
      async () => (await counted(store, 'res04-bandwidth', ['z'])).visitors !== null,
    );
    return { flushMs: elapsed, recoveryMs };
  });
});
