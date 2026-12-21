import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';

process.env.NGINX_ENABLED = 'true';

import { Project } from '@hellodeploy/database';
import { DesiredRuntimeState } from '@hellodeploy/contracts';
import { startTestDb, stopTestDb, clearTestDb } from '../helpers/worker-db.js';
import { seedRunningProject } from '../helpers/lifecycle-fixtures.js';

const { generatePausedBlock } = await import('../../apps/worker/src/nginx/template.js');
const { buildPausedRoutes } = await import('../../apps/worker/src/nginx/project-routes.js');
const { handleSetProjectMaintenance } =
  await import('../../apps/worker/src/jobs/set-project-maintenance.job.js');

const block = generatePausedBlock({ serverName: 'demo.hellodeploy.online' });

describe('paused nginx block', () => {
  it('answers 503', () => {
    assert.match(block, /return 503 "/);
  });

  it('forbids caching', () => {
    assert.match(block, /add_header Cache-Control "no-store" always;/);
  });

  it('sends no Retry-After for an open-ended pause', () => {
    assert.doesNotMatch(block, /Retry-After/);
  });

  it('loads no script', () => {
    assert.doesNotMatch(block, /<script/i);
  });

  it('keeps the page free of characters that would break the nginx string', () => {
    const page = block.slice(block.indexOf('return 503 "') + 12, block.lastIndexOf('";'));
    assert.doesNotMatch(page, /["$]/);
  });

  it('builds one paused route per hostname', () => {
    const routes = buildPausedRoutes({
      subdomain: 'demo',
      customDomains: [{ hostnameNormalized: 'www.example.com' }],
    });
    assert.deepEqual(
      routes.map((route) => route.configContent.match(/server_name (.+);/)[1]),
      ['demo.hellodeploy.online', 'www.example.com'],
    );
  });
});

describe('maintenance toggles while paused', () => {
  before(async () => {
    await startTestDb();
  });
  after(async () => {
    await stopTestDb();
  });
  beforeEach(async () => {
    await clearTestDb();
  });

  it('keeps the paused route when maintenance is disabled', async () => {
    const { project } = await seedRunningProject();
    await Project.updateOne(
      { _id: project._id },
      { $set: { 'lifecycle.desiredState': DesiredRuntimeState.PAUSED } },
    );
    const routes = [];
    await handleSetProjectMaintenance(
      { data: { projectId: project._id.toString(), enabled: false } },
      { activateRoutes: async (opts) => routes.push(opts) },
    );
    assert.equal(routes.length, 0);
  });

  it('routes custom domains with the platform hostname when enabling maintenance', async () => {
    const { project } = await seedRunningProject({ withCustomDomain: true });
    const batches = [];
    await handleSetProjectMaintenance(
      { data: { projectId: project._id.toString(), enabled: true, message: 'Soon' } },
      { activateRoutes: async ({ routes }) => batches.push(routes) },
    );
    assert.equal(batches[0].length, 2);
  });
});
