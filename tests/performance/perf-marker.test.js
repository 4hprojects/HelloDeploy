import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

process.env.SESSION_SECRET = ['perf', 'marker', 'test', 'session', 'secret'].join('-');
process.env.PLATFORM_DOMAIN = 'example.test';
process.env.PERF_TEST_ENVIRONMENT_MARKER = 'stage-marker-1';

const { startTestDb, stopTestDb } = await import('../helpers/worker-db.js');
const { createApp } = await import('../../apps/web/src/app.js');

let server;
let baseUrl;

before(async () => {
  await startTestDb();
  const app = createApp({ readinessCheck: async () => ({ ready: true }) });
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.close();
  await stopTestDb();
});

test('a test target echoes its environment marker on /health', async () => {
  const res = await fetch(`${baseUrl}/health`);
  assert.equal(res.headers.get('x-hellodeploy-test-environment'), 'stage-marker-1');
});

test('a test target echoes its environment marker on public pages', async () => {
  const res = await fetch(`${baseUrl}/features`);
  assert.equal(res.headers.get('x-hellodeploy-test-environment'), 'stage-marker-1');
});
