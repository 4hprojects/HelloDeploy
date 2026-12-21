import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';

process.env.NGINX_ENABLED = 'true';

import { LifecycleOperation, Project } from '@hellodeploy/database';
import {
  DesiredRuntimeState,
  LifecycleAction,
  LifecycleErrorCode,
  LifecycleOperationStatus,
  RuntimeState,
} from '@hellodeploy/contracts';
import { startTestDb, stopTestDb, clearTestDb } from '../helpers/worker-db.js';
import { acceptOperation, jobFor, seedRunningProject } from '../helpers/lifecycle-fixtures.js';

const { handleRestartApplication } = await import('../../apps/worker/src/lifecycle/restart.js');

function makeHost(overrides = {}) {
  const calls = { restarted: [] };
  const deps = {
    restartContainer: async (id) => calls.restarted.push(id),
    inspectContainer: async () => ({ running: true, restarting: false, restartCount: 0 }),
    httpHealthCheck: async () => ({ healthy: true, finalStatus: 200 }),
    startupDelayMs: 0,
    healthCheckAttempts: 1,
    healthCheckIntervalMs: 0,
    ...overrides,
  };
  return { deps, calls };
}

async function restartOnce(hostOverrides = {}, prepare = async () => {}) {
  const { project } = await seedRunningProject();
  const operation = await acceptOperation(project, LifecycleAction.RESTART);
  await prepare(project);
  const host = makeHost(hostOverrides);
  await handleRestartApplication(jobFor(operation), host.deps);
  return {
    calls: host.calls,
    project: await Project.findById(project._id).lean(),
    operation: await LifecycleOperation.findById(operation._id).lean(),
  };
}

describe('restart application', () => {
  before(async () => {
    await startTestDb();
  });
  after(async () => {
    await stopTestDb();
  });
  beforeEach(async () => {
    await clearTestDb();
  });

  it('restarts the live container in place', async () => {
    const { calls } = await restartOnce();
    assert.deepEqual(calls.restarted, ['container-live']);
  });

  it('reports RUNNING after a passing health check', async () => {
    const { project } = await restartOnce();
    assert.equal(project.lifecycle.observedState, RuntimeState.RUNNING);
  });

  it('reports UNHEALTHY after a failing health check', async () => {
    const { project } = await restartOnce({ httpHealthCheck: async () => ({ healthy: false }) });
    assert.equal(project.lifecycle.observedState, RuntimeState.UNHEALTHY);
  });

  it('refuses a project paused after the request', async () => {
    const { operation } = await restartOnce({}, (project) =>
      Project.updateOne(
        { _id: project._id },
        { $set: { 'lifecycle.desiredState': DesiredRuntimeState.PAUSED } },
      ),
    );
    assert.equal(operation.error.code, LifecycleErrorCode.PAUSED);
  });

  it('marks a docker restart failure START_FAILED', async () => {
    const { operation } = await restartOnce({
      restartContainer: async () => {
        throw new Error('no such container');
      },
    });
    assert.deepEqual(
      [operation.status, operation.error.code],
      [LifecycleOperationStatus.FAILED, LifecycleErrorCode.START_FAILED],
    );
  });
});
