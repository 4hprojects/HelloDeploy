import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

process.env.SESSION_SECRET = ['perf', 'marker', 'off', 'session', 'secret'].join('-');
process.env.PLATFORM_DOMAIN = 'example.test';
delete process.env.PERF_TEST_ENVIRONMENT_MARKER;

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

// Production never sets the marker, so the k6 runner's identity check fails there.
test('without the variable no marker header is sent', async () => {
  const res = await fetch(`${baseUrl}/health`);
  assert.equal(res.headers.get('x-hellodeploy-test-environment'), null);
});
