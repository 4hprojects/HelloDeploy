import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';

process.env.NGINX_ENABLED = 'true';

import { Deployment, LifecycleOperation, Project, resolveUserQuota } from '@hellodeploy/database';
import {
  DeploymentStatus,
  DesiredRuntimeState,
  LifecycleAction,
  LifecycleErrorCode,
  LifecycleOperationStatus,
  ProjectStatus,
  RuntimeState,
} from '@hellodeploy/contracts';
import { startTestDb, stopTestDb, clearTestDb, objectId } from '../helpers/worker-db.js';
import { createDeployment, createProject } from '../helpers/worker-fixtures.js';
import { acceptOperation, jobFor, seedPausedProject } from '../helpers/lifecycle-fixtures.js';

const { handleResumeApplication } = await import('../../apps/worker/src/lifecycle/resume.js');
const { reserveRunningAppSlot } = await import('../../apps/worker/src/lifecycle/capacity.js');

const FIXTURE_ENV_VALUE = 'hello-fixture-value';

function makeHost(overrides = {}) {
  const calls = { started: [], stopped: [], routes: [] };
  let isStarted = false;
  const deps = {
    allocatePort: async (deploymentId) => {
      await Deployment.updateOne({ _id: deploymentId }, { $set: { containerPort: 10050 } });
      return 10050;
    },
    ensureNetwork: async () => {},
    imageExists: async () => true,
    inspectContainer: async () =>
      isStarted
        ? {
            status: 'running',
            running: true,
            restarting: false,
            restartCount: 0,
            startedAt: new Date(),
          }
        : { status: 'missing', running: false, restarting: false, restartCount: 0 },
    startContainer: async (opts) => {
      calls.started.push(opts);
      isStarted = true;
      return 'container-resumed';
    },
    stopAndRemoveContainer: async (id) => {
      calls.stopped.push(id);
      return true;
    },
    httpHealthCheck: async () => ({ healthy: true, finalStatus: 200 }),
    getProjectEnvVars: async () => ({ GREETING: FIXTURE_ENV_VALUE }),
    pullReleaseImage: async () => {},
    activateRoutes: async ({ routes }) => calls.routes.push(routes),
    checkHostMemoryHeadroom: async () => ({ ok: true, known: true }),
    startupDelayMs: 0,
    healthCheckAttempts: 1,
    healthCheckIntervalMs: 0,
    ...overrides,
  };
  return { deps, calls };
}

async function resumeOnce(hostOverrides = {}, seedOverrides = {}) {
  const { project, deployment } = await seedPausedProject(seedOverrides);
  const operation = await acceptOperation(project, LifecycleAction.RESUME);
  const host = makeHost(hostOverrides);
  await handleResumeApplication(jobFor(operation), host.deps);
  return {
    calls: host.calls,
    project: await Project.findById(project._id).lean(),
    deployment: await Deployment.findById(deployment._id).lean(),
    operation: await LifecycleOperation.findById(operation._id).lean(),
  };
}

async function fillRunningSlots(ownerId, count) {
  for (let index = 0; index < count; index += 1) {
    const other = await createProject({ ownerId });
    const live = await createDeployment(other._id, {
      status: DeploymentStatus.HEALTHY,
      activeContainerId: `other-${index}`,
    });
    await other.updateOne({ $set: { activeDeploymentId: live._id } });
  }
}

describe('resume application', () => {
  before(async () => {
    await startTestDb();
  });
  after(async () => {
    await stopTestDb();
  });
  beforeEach(async () => {
    await clearTestDb();
  });

  it('starts the exact retained image without a rebuild (LC-05)', async () => {
    const { calls } = await resumeOnce();
    assert.equal(calls.started[0].imageTag, 'img-live');
  });

  it('routes nothing when the health check fails (LC-05)', async () => {
    const { calls } = await resumeOnce({ httpHealthCheck: async () => ({ healthy: false }) });
    const routedApp = calls.routes.some((routes) => routes[0].configContent.includes('proxy_pass'));
    assert.equal(routedApp, false);
  });

  it('marks the app RUNNING once routed', async () => {
    const { project } = await resumeOnce();
    assert.deepEqual(
      [project.lifecycle.desiredState, project.lifecycle.observedState],
      [DesiredRuntimeState.RUNNING, RuntimeState.RUNNING],
    );
  });

  it('records the new container on the retained release', async () => {
    const { deployment } = await resumeOnce();
    assert.equal(deployment.activeContainerId, 'container-resumed');
  });

  it('keeps the same deployment record (resume is not a new deployment)', async () => {
    const { project } = await resumeOnce();
    assert.equal(await Deployment.countDocuments({ projectId: project._id }), 1);
  });

  it('routes the maintenance page when maintenance was left on', async () => {
    const { calls } = await resumeOnce({}, { maintenanceMode: { enabled: true, message: 'Soon' } });
    assert.match(calls.routes[0][0].configContent, /hellodeploy-maintenance/);
  });

  describe('health check failure (LC-11)', () => {
    const failing = { httpHealthCheck: async () => ({ healthy: false, error: 'timeout' }) };

    it('stops the candidate container', async () => {
      const { calls } = await resumeOnce(failing);
      assert.ok(calls.stopped.includes(calls.started[0].containerName));
    });

    it('keeps the app paused', async () => {
      const { project } = await resumeOnce(failing);
      assert.deepEqual(
        [project.lifecycle.desiredState, project.lifecycle.observedState],
        [DesiredRuntimeState.PAUSED, RuntimeState.PAUSED],
      );
    });

    it('reapplies the paused route', async () => {
      const { calls } = await resumeOnce(failing);
      assert.match(calls.routes.at(-1)[0].configContent, /hellodeploy-paused/);
    });

    it('releases the port and the capacity reservation (LC-12)', async () => {
      const { project, deployment } = await resumeOnce(failing);
      assert.deepEqual(
        [deployment.containerPort, project.lifecycle.capacityReservedAt],
        [null, null],
      );
    });

    it('records HEALTH_CHECK_FAILED', async () => {
      const { operation } = await resumeOnce(failing);
      assert.equal(operation.error.code, LifecycleErrorCode.HEALTH_CHECK_FAILED);
    });

    it('keeps environment values out of the operation record (LC-15)', async () => {
      const { operation } = await resumeOnce(failing);
      assert.doesNotMatch(JSON.stringify(operation), new RegExp(FIXTURE_ENV_VALUE));
    });
  });

  it('refuses with RELEASE_MISSING when the image is gone (LC-11)', async () => {
    const { operation } = await resumeOnce({ imageExists: async () => false });
    assert.equal(operation.error.code, LifecycleErrorCode.RELEASE_MISSING);
  });

  it('never starts a substitute image when the release image is gone', async () => {
    const { calls } = await resumeOnce({ imageExists: async () => false });
    assert.equal(calls.started.length, 0);
  });

  it('refuses with CAPACITY_UNAVAILABLE when the host lacks memory (LC-11)', async () => {
    const { operation } = await resumeOnce({
      checkHostMemoryHeadroom: async () => ({ ok: false, known: true, message: 'low memory' }),
    });
    assert.equal(operation.error.code, LifecycleErrorCode.CAPACITY_UNAVAILABLE);
  });

  it('refuses with CAPACITY_UNAVAILABLE at the running-app limit (LC-12)', async () => {
    const { project } = await seedPausedProject();
    await fillRunningSlots(project.ownerId, 3);
    const operation = await acceptOperation(project, LifecycleAction.RESUME);
    await handleResumeApplication(jobFor(operation), makeHost().deps);
    const fresh = await LifecycleOperation.findById(operation._id).lean();
    assert.equal(fresh.error.code, LifecycleErrorCode.CAPACITY_UNAVAILABLE);
  });

  it('lets only one of two racing resumes take the last running slot (LC-12)', async () => {
    const ownerId = objectId();
    const first = await seedPausedProject({ ownerId });
    const second = await seedPausedProject({ ownerId });
    const { maxRunningApps } = await resolveUserQuota(ownerId);
    await fillRunningSlots(ownerId, maxRunningApps - 1);
    const operations = await Promise.all([
      acceptOperation(first.project, LifecycleAction.RESUME),
      acceptOperation(second.project, LifecycleAction.RESUME),
    ]);
    await Promise.all(
      operations.map((operation) => handleResumeApplication(jobFor(operation), makeHost().deps)),
    );
    const results = await LifecycleOperation.find({
      _id: { $in: operations.map((operation) => operation._id) },
    }).lean();
    assert.equal(
      results.filter((result) => result.status === LifecycleOperationStatus.SUCCEEDED).length,
      1,
    );
  });

  it('never hands the last slot to a second project while another resume holds it (LC-12)', async () => {
    const ownerId = objectId();
    const first = await seedPausedProject({ ownerId });
    const second = await seedPausedProject({ ownerId });
    const { maxRunningApps } = await resolveUserQuota(ownerId);
    await fillRunningSlots(ownerId, maxRunningApps - 1);
    // Whichever project has the higher id reserves first; the lower id must
    // not win a tie-break against a reservation it can already see.
    const [lower, higher] = [first.project, second.project].sort((a, b) =>
      String(a._id).localeCompare(String(b._id)),
    );
    await reserveRunningAppSlot(higher);
    assert.equal((await reserveRunningAppSlot(lower)).ok, false);
  });

  it('refuses a project suspended after the request (LC-09)', async () => {
    const { project } = await seedPausedProject();
    const operation = await acceptOperation(project, LifecycleAction.RESUME);
    await Project.updateOne({ _id: project._id }, { $set: { status: ProjectStatus.SUSPENDED } });
    const host = makeHost();
    await handleResumeApplication(jobFor(operation), host.deps);
    assert.equal(host.calls.started.length, 0);
  });

  it('abandons a resume superseded mid-health-check without routing (LC-14)', async () => {
    const { project } = await seedPausedProject();
    const operation = await acceptOperation(project, LifecycleAction.RESUME);
    const host = makeHost({
      httpHealthCheck: async ({ shouldStop }) => {
        await Project.updateOne(
          { _id: project._id },
          { $set: { 'lifecycle.version': operation.fenceVersion + 1 } },
        );
        return (await shouldStop()) ? { healthy: false, stopped: true } : { healthy: true };
      },
    });
    await handleResumeApplication(jobFor(operation), host.deps);
    const routedApp = host.calls.routes.some((routes) =>
      routes[0].configContent.includes('proxy_pass'),
    );
    assert.equal(routedApp, false);
  });
});
