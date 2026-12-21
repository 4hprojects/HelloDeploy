import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';

process.env.NGINX_ENABLED = 'true';

import { Deployment, LifecycleOperation, Project } from '@hellodeploy/database';
import {
  DesiredRuntimeState,
  LifecycleAction,
  LifecycleErrorCode,
  LifecycleOperationStatus,
  RuntimeState,
} from '@hellodeploy/contracts';
import { startTestDb, stopTestDb, clearTestDb } from '../helpers/worker-db.js';
import { acceptOperation, jobFor, seedRunningProject } from '../helpers/lifecycle-fixtures.js';

const { handlePauseApplication } = await import('../../apps/worker/src/lifecycle/pause.js');

/** A fake Docker host holding the given containers, plus a recording nginx. */
function makeHost({ containers = ['container-live'], failRoute = false, stuck = [] } = {}) {
  const running = new Set(containers);
  const events = [];
  const deps = {
    listProjectContainers: async () =>
      [...running].map((id) => ({ id, deploymentId: null, state: 'running' })),
    stopAndRemoveContainer: async (id) => {
      events.push(`stop:${id}`);
      if (stuck.includes(id)) {
        return false;
      }
      running.delete(id);
      return true;
    },
    activateRoutes: async ({ routes }) => {
      if (failRoute) {
        throw new Error('nginx -t failed');
      }
      events.push(`route:${routes.length}`);
      events.routes = routes;
    },
  };
  return { deps, events, running };
}

async function pauseOnce(hostOptions, seedOptions) {
  const { project, deployment } = await seedRunningProject(seedOptions);
  const operation = await acceptOperation(project, LifecycleAction.PAUSE);
  const host = makeHost(hostOptions);
  await handlePauseApplication(jobFor(operation), host.deps);
  return {
    host,
    project: await Project.findById(project._id).lean(),
    deployment: await Deployment.findById(deployment._id).lean(),
    operation: await LifecycleOperation.findById(operation._id).lean(),
  };
}

describe('pause application', () => {
  before(async () => {
    await startTestDb();
  });
  after(async () => {
    await stopTestDb();
  });
  beforeEach(async () => {
    await clearTestDb();
  });

  it('reports PAUSED only after stopping (LC-01)', async () => {
    const { project } = await pauseOnce();
    assert.equal(project.lifecycle.observedState, RuntimeState.PAUSED);
  });

  it('routes the paused page before stopping the container', async () => {
    const { host } = await pauseOnce();
    assert.deepEqual(host.events.slice(0, 2), ['route:1', 'stop:container-live']);
  });

  it('leaves no project container running (LC-02)', async () => {
    const { host } = await pauseOnce();
    assert.equal(host.running.size, 0);
  });

  it('routes custom domains to the paused page as well (LC-10)', async () => {
    const { host } = await pauseOnce({}, { withCustomDomain: true });
    assert.equal(host.events.routes.length, 2);
  });

  it('serves the paused page with no-store', async () => {
    const { host } = await pauseOnce();
    assert.match(host.events.routes[0].configContent, /Cache-Control "no-store"/);
  });

  it('keeps the retained release as the active deployment (LC-03, LC-16)', async () => {
    const { project, deployment } = await pauseOnce();
    assert.equal(project.activeDeploymentId.toString(), deployment._id.toString());
  });

  it('releases the running slot and port only after verification (LC-12)', async () => {
    const { deployment } = await pauseOnce();
    assert.deepEqual([deployment.activeContainerId, deployment.containerPort], [null, null]);
  });

  it('marks the operation SUCCEEDED and clears the pending marker', async () => {
    const { operation, project } = await pauseOnce();
    assert.deepEqual(
      [operation.status, project.lifecycle.pendingOperationId],
      [LifecycleOperationStatus.SUCCEEDED, null],
    );
  });

  it('stops a stray candidate container labelled for the project', async () => {
    const { host } = await pauseOnce({ containers: ['container-live', 'candidate-2'] });
    assert.ok(host.events.includes('stop:candidate-2'));
  });

  describe('route failure', () => {
    it('leaves the app container running', async () => {
      const { host } = await pauseOnce({ failRoute: true });
      assert.equal(host.running.has('container-live'), true);
    });

    it('records ROUTE_FAILED and keeps the pause intent', async () => {
      const { project } = await pauseOnce({ failRoute: true });
      assert.deepEqual(
        [project.lifecycle.lastError.code, project.lifecycle.desiredState],
        [LifecycleErrorCode.ROUTE_FAILED, DesiredRuntimeState.PAUSED],
      );
    });

    it('reports the runtime as still RUNNING', async () => {
      const { project } = await pauseOnce({ failRoute: true });
      assert.equal(project.lifecycle.observedState, RuntimeState.RUNNING);
    });
  });

  describe('stop failure', () => {
    it('keeps the running slot reserved', async () => {
      const { deployment } = await pauseOnce({ stuck: ['container-live'] });
      assert.equal(deployment.activeContainerId, 'container-live');
    });

    it('does not report PAUSED', async () => {
      const { project } = await pauseOnce({ stuck: ['container-live'] });
      assert.equal(project.lifecycle.observedState, RuntimeState.PAUSING);
    });
  });

  it('ignores a duplicate delivery of a finished operation', async () => {
    const { project } = await seedRunningProject();
    const operation = await acceptOperation(project, LifecycleAction.PAUSE);
    const host = makeHost();
    await handlePauseApplication(jobFor(operation), host.deps);
    host.events.length = 0;
    await handlePauseApplication(jobFor(operation), host.deps);
    assert.deepEqual([...host.events], []);
  });

  it('supersedes an operation whose fencing version is stale (LC-14)', async () => {
    const { project } = await seedRunningProject();
    const stale = await acceptOperation(project, LifecycleAction.PAUSE);
    await Project.updateOne(
      { _id: project._id },
      { $set: { 'lifecycle.version': stale.fenceVersion + 1 } },
    );
    const host = makeHost();
    await handlePauseApplication(jobFor(stale), host.deps);
    const operation = await LifecycleOperation.findById(stale._id).lean();
    assert.equal(operation.status, LifecycleOperationStatus.SUPERSEDED);
  });

  it('does not stop anything for a superseded operation', async () => {
    const { project } = await seedRunningProject();
    const stale = await acceptOperation(project, LifecycleAction.PAUSE);
    await Project.updateOne(
      { _id: project._id },
      { $set: { 'lifecycle.version': stale.fenceVersion + 1 } },
    );
    const host = makeHost();
    await handlePauseApplication(jobFor(stale), host.deps);
    assert.equal(host.running.has('container-live'), true);
  });
});
