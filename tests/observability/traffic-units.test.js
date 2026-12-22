import { test } from 'node:test';
import assert from 'node:assert/strict';

import { classifyTraffic } from '../../apps/worker/src/observability/traffic-classify.js';
import { readUdpReceiveErrors } from '../../apps/worker/src/observability/udp-stats.js';
import { createVisitorTokenizer } from '../../apps/worker/src/observability/visitor-token.js';

const DAY = 86_400_000;
const visitor = { address: '203.0.113.9', userAgent: 'Mozilla/5.0' };

function tokenizer(start = 10 * DAY) {
  let now = start;
  let keyNumber = 0;
  const subject = createVisitorTokenizer({
    nowMs: () => now,
    generateKey: () => Buffer.alloc(32, ++keyNumber),
  });
  return { subject, advance: (ms) => (now += ms) };
}

test('the same visitor on the same day gets the same token', () => {
  const { subject, advance } = tokenizer();
  const first = subject.tokenFor(visitor);
  advance(3_600_000);
  assert.equal(subject.tokenFor(visitor), first);
});

test('the same visitor on the next UTC day gets a different token', () => {
  const { subject, advance } = tokenizer();
  const first = subject.tokenFor(visitor);
  advance(DAY);
  assert.notEqual(subject.tokenFor(visitor), first);
});

test('a different user agent from the same address is a different visitor', () => {
  const { subject } = tokenizer();
  assert.notEqual(
    subject.tokenFor(visitor),
    subject.tokenFor({ ...visitor, userAgent: 'Other/1.0' }),
  );
});

test('a request without an address gets no token', () => {
  const { subject } = tokenizer();
  assert.equal(subject.tokenFor({ address: '', userAgent: 'x' }), null);
});

test('the token does not contain the address', () => {
  const { subject } = tokenizer();
  assert.equal(subject.tokenFor(visitor).includes('203'), false);
});

test('a self-declared crawler is classed as a bot', () => {
  assert.equal(classifyTraffic('Googlebot/2.1'), 'bot');
});

test('a browser user agent is classed as human', () => {
  assert.equal(classifyTraffic('Mozilla/5.0 (X11; Linux x86_64)'), 'human');
});

test('an empty user agent is classed as unknown', () => {
  assert.equal(classifyTraffic(''), 'unknown');
});

test('UDP receive-buffer errors are read from /proc/net/snmp', async () => {
  const snmp = [
    'Udp: InDatagrams NoPorts InErrors OutDatagrams RcvbufErrors SndbufErrors',
    'Udp: 100 2 3 50 7 0',
  ].join('\n');
  assert.equal(await readUdpReceiveErrors(async () => snmp), 7);
});

test('a missing Udp section reads as null', async () => {
  assert.equal(await readUdpReceiveErrors(async () => 'Ip: 1\nIp: 2'), null);
});
