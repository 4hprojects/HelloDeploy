import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createRouteRegistry } from '../../apps/worker/src/observability/route-registry.js';

const routes = {
  projects: [
    { _id: 'p1', platformSubdomain: 'alpha' },
    { _id: 'p2', platformSubdomain: 'beta' },
  ],
  domains: [{ projectId: 'p2', hostnameNormalized: 'www.example.test' }],
};

function registry(loadRoutes = async () => routes) {
  return createRouteRegistry({
    platformDomain: 'platform.test',
    deploymentDomain: 'apps.test',
    loadRoutes,
  });
}

test('a platform subdomain resolves to its project', async () => {
  const subject = registry();
  await subject.refresh();
  assert.equal(subject.resolve('alpha.apps.test'), 'p1');
});

test('an active custom domain resolves to its project', async () => {
  const subject = registry();
  await subject.refresh();
  assert.equal(subject.resolve('WWW.Example.test'), 'p2');
});

test('the platform domain resolves to the platform scope', async () => {
  const subject = registry();
  await subject.refresh();
  assert.equal(subject.resolve('platform.test'), 'platform');
});

test('an unclaimed server name resolves to unknown', async () => {
  const subject = registry();
  await subject.refresh();
  assert.equal(subject.resolve('_'), 'unknown');
});

test('a failed refresh keeps the last good routes', async () => {
  let fail = false;
  const subject = registry(async () => {
    if (fail) {
      throw new Error('db down');
    }
    return routes;
  });
  await subject.refresh();
  fail = true;
  await subject.refresh();
  assert.equal(subject.resolve('beta.apps.test'), 'p2');
});

test('nothing resolves to a project before the first load', () => {
  const subject = registry();
  assert.equal(subject.resolve('alpha.apps.test'), 'unknown');
});
