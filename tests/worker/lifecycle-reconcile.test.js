import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';

process.env.NGINX_ENABLED = 'true';

import { Deployment, LifecycleOperation, Project } from '@hellodeploy/database';
import {
  DeploymentStatus,
  JobType,
  LifecycleAction,
  LifecycleErrorCode,
  LifecycleOperationStatus,
  RuntimeState,
} from '@hellodeploy/contracts';
import { startTestDb, stopTestDb, clearTestDb } from '../helpers/worker-db.js';
import { createDeployment } from '../helpers/worker-fixtures.js';
import {
  acceptOperation,
  seedPausedProject,
  seedRunningProject,
} from '../helpers/lifecycle-fixtures.js';

const { reconcileLifecycleState } = await import('../../apps/worker/src/lifecycle/reconcile.js');

const NOW = new Date('2026-12-21T12:00:00Z');
const minutesAgo = (minutes) => new Date(NOW.getTime() - minutes * 60_000);

function makeHost({ containers = [], queue = {} } = {}) {
  const running = new Set(containers);
  const calls = { stopped: [], jobs: [] };
  const deps = {
    listProjectContainers: async () =>
      [...running].map((id) => ({ id, deploymentId: null, state: 'running' })),
    stopAndRemoveContainer: async (id) => {
      calls.stopped.push(id);
      running.delete(id);
      return true;
    },
    getQueue: () => queue,
    enqueueJob: async (_queue, jobType, payload) => calls.jobs.push([jobType, payload.operationId]),
  };
  return { deps, calls, running };
}

describe('lifecycle reconciliation', () => {
  before(async () => {
    await startTestDb();
  });
  after(async () => {
    await stopTestDb();
  });
  beforeEach(async () => {
    await clearTestDb();
  });

  it('stops a container that came back for a paused project (LC-04, LC-21)', async () => {
    await seedPausedProject();
    const host = makeHost({ containers: ['revived'] });
    await reconcileLifecycleState({ deps: host.deps, now: NOW });
    assert.deepEqual(host.calls.stopped, ['revived']);
  });

  it('never starts or stops anything for a running project', async () => {
    await seedRunningProject();
    const host = makeHost({ containers: ['container-live'] });
    await reconcileLifecycleState({ deps: host.deps, now: NOW });
    assert.deepEqual(host.calls.stopped, []);
  });

  it('re-dispatches an accepted operation a Redis outage stranded (LC-21)', async () => {
    const { project } = await seedRunningProject();
    const operation = await acceptOperation(project, LifecycleAction.PAUSE);
    await LifecycleOperation.collection.updateOne(
      { _id: operation._id },
      { $set: { createdAt: minutesAgo(5) } },
    );
    const host = makeHost();
    await reconcileLifecycleState({ deps: host.deps, now: NOW });
    assert.deepEqual(host.calls.jobs, [[JobType.PAUSE_APPLICATION, operation._id.toString()]]);
  });

  it('leaves a just-accepted operation to its own queue job', async () => {
    const { project } = await seedRunningProject();
    await acceptOperation(project, LifecycleAction.PAUSE);
    const host = makeHost();
    await reconcileLifecycleState({ deps: host.deps, now: new Date() });
    assert.deepEqual(host.calls.jobs, []);
  });

  it('fails an operation that ran out of attempts', async () => {
    const { project } = await seedRunningProject();
    const operation = await acceptOperation(project, LifecycleAction.RESTART);
    await LifecycleOperation.collection.updateOne(
      { _id: operation._id },
      { $set: { status: 'RUNNING', attempts: 3, heartbeatAt: minutesAgo(30) } },
    );
    await reconcileLifecycleState({ deps: makeHost().deps, now: NOW });
    const fresh = await LifecycleOperation.findById(operation._id).lean();
    assert.equal(fresh.status, LifecycleOperationStatus.FAILED);
  });

  it('supersedes a stranded operation whose fencing version moved on', async () => {
    const { project } = await seedRunningProject();
    const operation = await acceptOperation(project, LifecycleAction.PAUSE);
    await LifecycleOperation.collection.updateOne(
      { _id: operation._id },
      { $set: { createdAt: minutesAgo(5) } },
    );
    await Project.updateOne({ _id: project._id }, { $inc: { 'lifecycle.version': 1 } });
    await reconcileLifecycleState({ deps: makeHost().deps, now: NOW });
    const fresh = await LifecycleOperation.findById(operation._id).lean();
    assert.equal(fresh.status, LifecycleOperationStatus.SUPERSEDED);
  });

  it('retries an unfinished pause by routing first, without stopping the app itself', async () => {
    const { project } = await seedRunningProject();
    await Project.updateOne(
      { _id: project._id },
      {
        $set: {
          'lifecycle.desiredState': 'PAUSED',
          'lifecycle.observedState': RuntimeState.RUNNING,
          'lifecycle.lastError': {
            code: LifecycleErrorCode.ROUTE_FAILED,
            message: 'x',
            at: minutesAgo(10),
          },
        },
      },
    );
    const host = makeHost({ containers: ['container-live'] });
    await reconcileLifecycleState({ deps: host.deps, now: NOW });
    assert.deepEqual(
      [host.calls.stopped, host.calls.jobs.map(([jobType]) => jobType)],
      [[], [JobType.PAUSE_APPLICATION]],
    );
  });

  it('fails a resume-by-deployment whose deployment failed, keeping the app paused', async () => {
    const { project } = await seedPausedProject();
    const failed = await createDeployment(project._id, {
      sequenceNumber: 2,
      status: DeploymentStatus.FAILED,
    });
    const operation = await acceptOperation(project, LifecycleAction.RESUME, {
      viaDeploymentId: failed._id,
      resumeMode: 'LATEST_COMMIT',
    });
    await LifecycleOperation.collection.updateOne(
      { _id: operation._id },
      { $set: { createdAt: minutesAgo(5) } },
    );
    await reconcileLifecycleState({ deps: makeHost().deps, now: NOW });
    const fresh = await Project.findById(project._id).lean();
    assert.deepEqual(
      [fresh.lifecycle.observedState, fresh.lifecycle.pendingOperationId],
      [RuntimeState.PAUSED, null],
    );
  });

  it('expires a freeze whose time passed', async () => {
    const { project } = await seedRunningProject();
    await Project.updateOne(
      { _id: project._id },
      {
        $set: {
          'deploymentFreeze.enabled': true,
          'deploymentFreeze.expiresAt': minutesAgo(1),
          'deploymentFreeze.version': 4,
        },
      },
    );
    await reconcileLifecycleState({ deps: makeHost().deps, now: NOW });
    const fresh = await Project.findById(project._id).lean();
    assert.equal(fresh.deploymentFreeze.enabled, false);
  });

  it('leaves a newer freeze without expiry in place', async () => {
    const { project } = await seedRunningProject();
    await Project.updateOne(
      { _id: project._id },
      { $set: { 'deploymentFreeze.enabled': true, 'deploymentFreeze.expiresAt': null } },
    );
    await reconcileLifecycleState({ deps: makeHost().deps, now: NOW });
    const fresh = await Project.findById(project._id).lean();
    assert.equal(fresh.deploymentFreeze.enabled, true);
  });

  it('clears a capacity reservation a crashed resume left', async () => {
    const { project } = await seedPausedProject();
    await Project.updateOne(
      { _id: project._id },
      { $set: { 'lifecycle.capacityReservedAt': minutesAgo(30) } },
    );
    await reconcileLifecycleState({ deps: makeHost().deps, now: NOW });
    const fresh = await Project.findById(project._id).lean();
    assert.equal(fresh.lifecycle.capacityReservedAt, null);
  });

  it('releases the slot recorded on a revived paused container', async () => {
    const { project, deployment } = await seedPausedProject();
    await Deployment.updateOne({ _id: deployment._id }, { $set: { activeContainerId: 'revived' } });
    await reconcileLifecycleState({
      deps: makeHost({ containers: ['revived'] }).deps,
      now: NOW,
    });
    const fresh = await Deployment.findOne({ projectId: project._id }).lean();
    assert.equal(fresh.activeContainerId, null);
  });
});
