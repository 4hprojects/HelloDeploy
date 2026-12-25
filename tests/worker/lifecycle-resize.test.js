import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';

process.env.NGINX_ENABLED = 'true';
// The failure email payload is encrypted at rest; tests must not depend on a local key.
process.env.HELLODEPLOY_MASTER_KEY = Buffer.alloc(32).toString('base64');

import { Deployment, LifecycleOperation, Project, Quota } from '@hellodeploy/database';
import {
  DesiredRuntimeState,
  LifecycleAction,
  LifecycleErrorCode,
  LifecycleOperationStatus,
  QuotaScope,
} from '@hellodeploy/contracts';
import { startTestDb, stopTestDb, clearTestDb } from '../helpers/worker-db.js';
import { acceptOperation, jobFor, seedRunningProject } from '../helpers/lifecycle-fixtures.js';

const { handleResizeApplication } = await import('../../apps/worker/src/lifecycle/resize.js');

function makeHost(overrides = {}) {
  const calls = { updated: [], headroomAsked: [] };
  const deps = {
    getContainerResourceLimits: async () => ({ memoryMb: 256, cpuCores: 0.25 }),
    updateContainerResources: async (id, limits) => calls.updated.push({ id, ...limits }),
    checkHostMemoryHeadroom: async (memoryMb) => {
      calls.headroomAsked.push(memoryMb);
      return { ok: true, known: true };
    },
    ...overrides,
  };
  return { deps, calls };
}

async function resizeOnce(hostOverrides = {}, prepare = async () => {}) {
  const { project } = await seedRunningProject();
  await Quota.create({
    scopeType: QuotaScope.PROJECT,
    scopeId: project._id,
    memoryMb: 1024,
    cpuCores: 1,
  });
  const operation = await acceptOperation(project, LifecycleAction.RESIZE);
  await prepare(project);
  const host = makeHost(hostOverrides);
  await handleResizeApplication(jobFor(operation), host.deps);
  return {
    calls: host.calls,
    operation: await LifecycleOperation.findById(operation._id).lean(),
  };
}

describe('resize application', () => {
  before(async () => {
    await startTestDb();
  });
  after(async () => {
    await stopTestDb();
  });
  beforeEach(async () => {
    await clearTestDb();
  });

  it('applies the project quota to the live container', async () => {
    const { calls } = await resizeOnce();
    assert.deepEqual(calls.updated, [
      { id: 'container-live', memoryMb: 1024, cpuCores: 1, pidsLimit: 100 },
    ]);
  });

  it('checks host headroom for only the extra memory', async () => {
    const { calls } = await resizeOnce();
    assert.deepEqual(calls.headroomAsked, [768]);
  });

  it('succeeds after the update', async () => {
    const { operation } = await resizeOnce();
    assert.equal(operation.status, LifecycleOperationStatus.SUCCEEDED);
  });

  it('skips the headroom check when memory shrinks', async () => {
    const { calls } = await resizeOnce({
      getContainerResourceLimits: async () => ({ memoryMb: 2048, cpuCores: 2 }),
    });
    assert.deepEqual(calls.headroomAsked, []);
  });

  it('refuses an increase the host has no memory for', async () => {
    const { operation } = await resizeOnce({
      checkHostMemoryHeadroom: async () => ({ ok: false, known: true }),
    });
    assert.deepEqual(
      [operation.status, operation.error.code],
      [LifecycleOperationStatus.FAILED, LifecycleErrorCode.CAPACITY_UNAVAILABLE],
    );
  });

  it('marks a docker update refusal START_FAILED', async () => {
    const { operation } = await resizeOnce({
      updateContainerResources: async () => {
        throw new Error('docker update failed (exit 1): Minimum memory limit');
      },
    });
    assert.deepEqual(
      [operation.status, operation.error.code],
      [LifecycleOperationStatus.FAILED, LifecycleErrorCode.START_FAILED],
    );
  });

  it('keeps docker output out of the stored error message', async () => {
    const { operation } = await resizeOnce({
      updateContainerResources: async () => {
        throw new Error('docker update failed (exit 1): secret-internal-detail');
      },
    });
    assert.doesNotMatch(operation.error.message, /secret-internal-detail/);
  });

  it('refuses a project paused after the request', async () => {
    const { operation } = await resizeOnce({}, (project) =>
      Project.updateOne(
        { _id: project._id },
        { $set: { 'lifecycle.desiredState': DesiredRuntimeState.PAUSED } },
      ),
    );
    assert.equal(operation.error.code, LifecycleErrorCode.PAUSED);
  });

  it('refuses when the live container is gone', async () => {
    const { calls } = await resizeOnce({}, (project) =>
      Deployment.updateOne(
        { _id: project.activeDeploymentId },
        { $set: { activeContainerId: null } },
      ),
    );
    assert.deepEqual(calls.updated, []);
  });
});
