import { test } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';

import { normalizeMonitoringPolicy } from '@hellodeploy/contracts';

import { createTrafficService } from '../../apps/worker/src/observability/traffic-service.js';
import { createRouteRegistry } from '../../apps/worker/src/observability/route-registry.js';
import { createFakeZsetRedis } from './fake-zset-redis.js';

const T0 = Date.UTC(2026, 11, 22, 10, 0, 0);
const logger = { info() {}, warn() {}, error() {} };

async function startService({ policy = normalizeMonitoringPolicy(null) } = {}) {
  let now = T0;
  const registry = createRouteRegistry({
    platformDomain: 'platform.test',
    deploymentDomain: 'apps.test',
    loadRoutes: async () => ({
      projects: [
        { _id: 'p1', platformSubdomain: 'alpha' },
        { _id: 'p2', platformSubdomain: 'beta' },
      ],
      domains: [],
    }),
  });
  const closed = [];
  const service = createTrafficService({
    redis: createFakeZsetRedis(),
    logger,
    port: 0,
    registry,
    getPolicy: async () => policy,
    onMinutesClosed: async (records) => closed.push(records),
    deps: { nowMs: () => now, readUdpErrors: async () => 0 },
  });
  await service.start();
  return { service, closed, advance: (ms) => (now += ms) };
}

function datagram(fields) {
  const record = {
    t: ((T0 + 2000) / 1000).toFixed(3),
    host: 'alpha.apps.test',
    status: '200',
    rt: '0.020',
    urt: '0.018',
    bin: '300',
    bout: '900',
    ip: '198.51.100.7',
    ua: 'Mozilla/5.0',
    ...fields,
  };
  return Buffer.from(`<190>Dec 22 10:00:02 hd: ${JSON.stringify(record)}`);
}

async function send(port, messages) {
  const socket = dgram.createSocket('udp4');
  for (const message of messages) {
    await new Promise((resolve, reject) =>
      socket.send(message, port, '127.0.0.1', (error) => (error ? reject(error) : resolve())),
    );
  }
  socket.close();
  // Let the receiving socket drain.
  await new Promise((resolve) => setTimeout(resolve, 100));
}

async function runScenario(messages, options) {
  const context = await startService(options);
  await send(context.service.boundPort, messages);
  context.advance(80_000);
  await context.service.tick();
  const summary = context.service.summarize();
  await context.service.stop();
  return { ...context, summary };
}

const scope = (summary, id) => summary.scopes.find((s) => s.scopeId === id);

test('datagrams over loopback UDP are attributed to their project', async () => {
  const { summary } = await runScenario([
    datagram(),
    datagram(),
    datagram({ host: 'beta.apps.test' }),
  ]);
  assert.deepEqual(
    [scope(summary, 'p1').lastMinute.requests, scope(summary, 'p2').lastMinute.requests],
    [2, 1],
  );
});

test('an unregistered server name lands in the unknown scope', async () => {
  const { summary } = await runScenario([datagram({ host: '_' })]);
  assert.equal(scope(summary, 'unknown').lastMinute.requests, 1);
});

test('two requests from one visitor count as one active visitor', async () => {
  const { summary } = await runScenario([datagram(), datagram()]);
  assert.equal(scope(summary, 'p1').visitors.visitors, 1);
});

test('bot requests count as requests but not as visitors', async () => {
  const { summary } = await runScenario([datagram({ ua: 'Googlebot/2.1' })]);
  assert.equal(scope(summary, 'p1').visitors.visitors, 0);
});

test('a malformed datagram is counted, not attributed', async () => {
  const { summary } = await runScenario([Buffer.from('<190>hd: not json')]);
  assert.equal(summary.coverage.malformed, 1);
});

test('an invalid record is counted by reason', async () => {
  const { summary } = await runScenario([datagram({ status: '42' })]);
  assert.equal(summary.coverage.rejected['bad-status'], 1);
});

test('a closed minute is handed on with its ingest coverage', async () => {
  const { closed } = await runScenario([datagram()]);
  assert.equal(closed[0].ingest[0].coveredSeconds, 60);
});

test('the snapshot section never contains the visitor address', async () => {
  const { summary } = await runScenario([datagram()]);
  assert.equal(JSON.stringify(summary).includes('198.51.100.7'), false);
});

test('traffic paused by policy drops records and leaves the minute uncovered', async () => {
  const policy = normalizeMonitoringPolicy({ collectors: { traffic: false } });
  const context = await startService({ policy });
  await context.service.tick();
  await send(context.service.boundPort, [datagram()]);
  context.advance(80_000);
  await context.service.tick();
  await context.service.stop();
  assert.equal(context.closed[0].ingest[0].quality, 'unavailable');
});

test('a registry read that never answers does not hold up minute closing', async () => {
  let now = T0;
  let calls = 0;
  const registry = createRouteRegistry({
    platformDomain: 'platform.test',
    deploymentDomain: 'apps.test',
    refreshMs: 1000,
    nowMs: () => now,
    loadRoutes: () => {
      calls += 1;
      return calls === 1
        ? Promise.resolve({ projects: [{ _id: 'p1', platformSubdomain: 'alpha' }], domains: [] })
        : new Promise(() => {});
    },
  });
  const closed = [];
  const service = createTrafficService({
    redis: createFakeZsetRedis(),
    logger,
    port: 0,
    registry,
    getPolicy: async () => normalizeMonitoringPolicy(null),
    onMinutesClosed: async (records) => closed.push(records),
    deps: { nowMs: () => now, readUdpErrors: async () => 0 },
  });
  await service.start();
  await send(service.boundPort, [datagram()]);
  now += 80_000;
  await service.tick();
  await service.stop();
  assert.equal(closed[0].buckets[0].scopeId, 'p1');
});
