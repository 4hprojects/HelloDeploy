import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  FLUSH_TIMEOUT_MS,
  createLiveVisitorStore,
} from '../../apps/worker/src/observability/live-visitors.js';
import { createFakeZsetRedis } from './fake-zset-redis.js';

const T0 = Date.UTC(2026, 11, 22, 10, 0, 0);

function store() {
  const redis = createFakeZsetRedis();
  let now = T0;
  const subject = createLiveVisitorStore({ redis, nowMs: () => now });
  return { subject, redis, advance: (ms) => (now += ms) };
}

test('a repeated token counts once', async () => {
  const { subject } = store();
  subject.note('p1', 'a');
  subject.note('p1', 'a');
  subject.note('p1', 'b');
  await subject.flush();
  assert.equal(subject.read('p1').visitors, 2);
});

test('projects do not share visitors', async () => {
  const { subject } = store();
  subject.note('p1', 'a');
  subject.note('p2', 'a');
  subject.note('p2', 'b');
  await subject.flush();
  assert.equal(subject.read('p1').visitors, 1);
});

test('a visitor still counts at 299 seconds', async () => {
  const { subject, advance } = store();
  subject.note('p1', 'a');
  await subject.flush();
  advance(299_000);
  await subject.flush();
  assert.equal(subject.read('p1').visitors, 1);
});

test('a visitor expires at exactly five minutes', async () => {
  const { subject, advance } = store();
  subject.note('p1', 'a');
  await subject.flush();
  advance(300_000);
  await subject.flush();
  assert.equal(subject.read('p1').visitors, 0);
});

test('every visitor set gets a TTL', async () => {
  const { subject, redis } = store();
  subject.note('p1', 'a');
  await subject.flush();
  assert.equal(redis.ttls.get('obs:v1:visitors:p1'), 600);
});

test('a capped project reports an approximate count at the cap', async () => {
  const { subject } = store();
  for (const token of ['a', 'b', 'c']) {
    subject.note('p1', token);
  }
  await subject.flush(2);
  assert.deepEqual(subject.read('p1'), { visitors: 2, quality: 'approximate' });
});

test('the cap trims the stored set', async () => {
  const { subject, redis } = store();
  for (const token of ['a', 'b', 'c']) {
    subject.note('p1', token);
  }
  await subject.flush(2);
  assert.equal(redis.sets.get('obs:v1:visitors:p1').size, 2);
});

test('requests without identity make the estimate unavailable', async () => {
  const { subject } = store();
  subject.note('p1', null);
  await subject.flush();
  assert.equal(subject.read('p1').visitors, null);
});

test('an unreachable live store makes the estimate unavailable, not zero', async () => {
  const { subject, redis } = store();
  subject.note('p1', 'a');
  redis.state.fail = true;
  await subject.flush();
  assert.equal(subject.read('p1').quality, 'unavailable');
});

test('while Redis is reconnecting the estimate is unavailable, not the last count', async () => {
  const { subject, redis } = store();
  subject.note('p1', 'a');
  await subject.flush();
  redis.status = 'reconnecting';
  subject.note('p1', 'b');
  await subject.flush();
  assert.equal(subject.read('p1').visitors, null);
});

test('a flush that Redis never answers gives up after the timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const redis = createFakeZsetRedis();
  redis.pipeline = () => ({
    zadd() {},
    zremrangebyscore() {},
    zcard() {},
    expire() {},
    exec: () => new Promise(() => {}),
  });
  const subject = createLiveVisitorStore({ redis, nowMs: () => T0 });
  subject.note('p1', 'a');
  const flushing = subject.flush();
  t.mock.timers.tick(FLUSH_TIMEOUT_MS);
  await flushing;
  assert.equal(subject.read('p1').reason, 'Live store unreachable');
});

test('the estimate recovers on the first flush after Redis returns', async () => {
  const { subject, redis } = store();
  redis.status = 'reconnecting';
  subject.note('p1', 'a');
  await subject.flush();
  redis.status = 'ready';
  subject.note('p1', 'b');
  await subject.flush();
  assert.equal(subject.read('p1').visitors, 1);
});
