import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';

import { Deployment, LifecycleOperation, Project } from '@hellodeploy/database';
import {
  DeploymentStatus,
  DesiredRuntimeState,
  JobType,
  LifecycleAction,
  LifecycleErrorCode,
  LifecycleOperationStatus,
  ProjectRole,
  ProjectStatus,
  RuntimeState,
} from '@hellodeploy/contracts';
import { startTestDb, stopTestDb, clearTestDb, objectId } from '../helpers/worker-db.js';
import { createProject, createDeployment } from '../helpers/worker-fixtures.js';

const { requestLifecycleOperation, setDeploymentFreeze, getLifecycleView } =
  await import('../../apps/web/src/services/lifecycle.service.js');
const { cancelDeployment } = await import('../../apps/web/src/services/deployment.service.js');

function makeDeps({ queue = {}, failEnqueue = false } = {}) {
  const jobs = [];
  return {
    jobs,
    deps: {
      getLifecycleQueue: () => queue,
      enqueueJob: async (_queue, jobType, payload, opts) => {
        if (failEnqueue) {
          throw new Error('redis down');
        }
        jobs.push({ jobType, payload, jobId: opts.jobId });
      },
      cancelDeployment,
      getPlatformDeploymentFreeze: async () => ({ enabled: false }),
      now: () => new Date('2026-12-21T10:00:00Z'),
    },
  };
}

const ownerActor = (id = objectId()) => ({ id: id.toString(), projectRole: ProjectRole.OWNER });

async function createLiveProject(overrides = {}) {
  const project = await createProject(overrides);
  const live = await createDeployment(project._id, {
    status: DeploymentStatus.HEALTHY,
    activeContainerId: 'container-live',
    imageTag: 'img-live',
  });
  await project.updateOne({ $set: { activeDeploymentId: live._id } });
  return { project: await Project.findById(project._id).lean(), live };
}

async function pausedProject() {
  const { project, live } = await createLiveProject();
  await Project.updateOne(
    { _id: project._id },
    {
      $set: {
        'lifecycle.desiredState': DesiredRuntimeState.PAUSED,
        'lifecycle.observedState': RuntimeState.PAUSED,
        'lifecycle.version': 3,
      },
    },
  );
  await Deployment.updateOne({ _id: live._id }, { $set: { activeContainerId: null } });
  return { project: await Project.findById(project._id).lean(), live };
}

function pause(project, deps, extra = {}) {
  return requestLifecycleOperation(
    { projectId: project._id, action: LifecycleAction.PAUSE, actor: ownerActor(), ...extra },
    deps,
  );
}

describe('lifecycle service', () => {
  before(async () => {
    await startTestDb();
  });
  after(async () => {
    await stopTestDb();
  });
  beforeEach(async () => {
    await clearTestDb();
  });

  describe('pause request', () => {
    it('records PAUSED as the desired state before the worker acts', async () => {
      const { project } = await createLiveProject();
      await pause(project, makeDeps().deps);
      const fresh = await Project.findById(project._id).lean();
      assert.equal(fresh.lifecycle.desiredState, DesiredRuntimeState.PAUSED);
    });

    it('queues one PAUSE_APPLICATION job keyed by the operation id', async () => {
      const { project } = await createLiveProject();
      const { jobs, deps } = makeDeps();
      const result = await pause(project, deps);
      assert.deepEqual(
        jobs.map((job) => [job.jobType, job.jobId]),
        [[JobType.PAUSE_APPLICATION, `lifecycle-${result.operation._id}`]],
      );
    });

    it('bumps the fencing version on a legacy project with no lifecycle fields', async () => {
      const { project } = await createLiveProject();
      await Project.collection.updateOne(
        { _id: project._id },
        { $unset: { lifecycle: '', deploymentFreeze: '' } },
      );
      await pause(project, makeDeps().deps);
      const fresh = await Project.findById(project._id).lean();
      assert.equal(fresh.lifecycle.version, 1);
    });

    it('keeps the intent when the queue is unavailable', async () => {
      const { project } = await createLiveProject();
      const result = await pause(project, makeDeps({ queue: null }).deps);
      const operation = await LifecycleOperation.findById(result.operation._id).lean();
      assert.deepEqual(
        [result.queued, operation.status],
        [false, LifecycleOperationStatus.ACCEPTED],
      );
    });

    it('keeps the intent when enqueueing throws', async () => {
      const { project } = await createLiveProject();
      const result = await pause(project, makeDeps({ failEnqueue: true }).deps);
      const fresh = await Project.findById(project._id).lean();
      assert.deepEqual(
        [result.success, fresh.lifecycle.desiredState],
        [true, DesiredRuntimeState.PAUSED],
      );
    });

    it('cancels a queued deployment', async () => {
      const { project } = await createLiveProject();
      const queued = await createDeployment(project._id, {
        sequenceNumber: 2,
        status: DeploymentStatus.BUILDING,
      });
      await pause(project, makeDeps().deps);
      const fresh = await Deployment.findById(queued._id).lean();
      assert.equal(fresh.status, DeploymentStatus.CANCELLED);
    });

    it('leaves a DEPLOYING release to the pipeline pre-routing check', async () => {
      const { project } = await createLiveProject();
      const deploying = await createDeployment(project._id, {
        sequenceNumber: 2,
        status: DeploymentStatus.DEPLOYING,
      });
      await pause(project, makeDeps().deps);
      const fresh = await Deployment.findById(deploying._id).lean();
      assert.equal(fresh.status, DeploymentStatus.DEPLOYING);
    });

    it('returns the first operation for a repeated idempotency key', async () => {
      const { project } = await createLiveProject();
      const { deps } = makeDeps();
      const first = await pause(project, deps, { idempotencyKey: 'pause-key-0001' });
      const second = await pause(project, deps, { idempotencyKey: 'pause-key-0001' });
      assert.equal(second.operation._id.toString(), first.operation._id.toString());
    });

    it('creates one operation for a repeated idempotency key', async () => {
      const { project } = await createLiveProject();
      const { deps } = makeDeps();
      await pause(project, deps, { idempotencyKey: 'pause-key-0002' });
      await pause(project, deps, { idempotencyKey: 'pause-key-0002' });
      assert.equal(await LifecycleOperation.countDocuments({ projectId: project._id }), 1);
    });

    it('rejects a malformed idempotency key', async () => {
      const { project } = await createLiveProject();
      const result = await pause(project, makeDeps().deps, { idempotencyKey: 'bad key!' });
      assert.equal(result.status, 400);
    });

    it('lets only one of two concurrent pauses win', async () => {
      const { project } = await createLiveProject();
      const { deps } = makeDeps();
      const results = await Promise.all([pause(project, deps), pause(project, deps)]);
      assert.equal(results.filter((result) => result.success).length, 1);
    });

    it('refuses a viewer with 403', async () => {
      const { project } = await createLiveProject();
      const result = await requestLifecycleOperation(
        {
          projectId: project._id,
          action: LifecycleAction.PAUSE,
          actor: { id: objectId().toString(), projectRole: ProjectRole.VIEWER },
        },
        makeDeps().deps,
      );
      assert.equal(result.status, 403);
    });

    it('refuses an owner pausing a suspended project', async () => {
      const { project } = await createLiveProject({ status: ProjectStatus.SUSPENDED });
      const result = await pause(project, makeDeps().deps);
      assert.equal(result.code, LifecycleErrorCode.ADMIN_SUSPENDED);
    });

    it('stores a sanitized reason', async () => {
      const { project } = await createLiveProject();
      await pause(project, makeDeps().deps, { reason: ' quiet\nperiod ' });
      const fresh = await Project.findById(project._id).lean();
      assert.equal(fresh.lifecycle.pauseReason, 'quiet period');
    });
  });

  describe('resume request', () => {
    it('keeps the desired state PAUSED until the worker activates', async () => {
      const { project } = await pausedProject();
      await requestLifecycleOperation(
        { projectId: project._id, action: LifecycleAction.RESUME, actor: ownerActor() },
        makeDeps().deps,
      );
      const fresh = await Project.findById(project._id).lean();
      assert.equal(fresh.lifecycle.desiredState, DesiredRuntimeState.PAUSED);
    });

    it('names the retained release on the operation', async () => {
      const { project, live } = await pausedProject();
      const result = await requestLifecycleOperation(
        { projectId: project._id, action: LifecycleAction.RESUME, actor: ownerActor() },
        makeDeps().deps,
      );
      assert.equal(result.operation.deploymentId.toString(), live._id.toString());
    });

    it('refuses with CAPACITY_UNAVAILABLE when the owner is at the running-app limit', async () => {
      const { project } = await pausedProject();
      for (let index = 0; index < 3; index += 1) {
        const other = await createProject({ ownerId: project.ownerId });
        const otherLive = await createDeployment(other._id, {
          status: DeploymentStatus.HEALTHY,
          activeContainerId: `container-${index}`,
        });
        await other.updateOne({ $set: { activeDeploymentId: otherLive._id } });
      }
      const result = await requestLifecycleOperation(
        { projectId: project._id, action: LifecycleAction.RESUME, actor: ownerActor() },
        makeDeps().deps,
      );
      assert.equal(result.code, LifecycleErrorCode.CAPACITY_UNAVAILABLE);
    });
  });

  describe('resume through a new deployment', () => {
    function resumeDeps(result) {
      const calls = [];
      const { deps } = makeDeps();
      const record =
        (kind) =>
        async (...args) => {
          calls.push({ kind, args });
          return typeof result === 'function' ? result() : result;
        };
      return {
        calls,
        deps: {
          ...deps,
          createDeployment: record('create'),
          rollbackDeployment: record('rollback'),
        },
      };
    }

    function resume(project, deps, extra) {
      return requestLifecycleOperation(
        {
          projectId: project._id,
          action: LifecycleAction.RESUME,
          actor: ownerActor(project.ownerId),
          ...extra,
        },
        deps,
      );
    }

    it('passes the operation fence to the latest-commit deployment', async () => {
      const { project } = await pausedProject();
      const { calls, deps } = resumeDeps({ success: true, deployment: { _id: objectId() } });
      const result = await resume(project, deps, { resumeMode: 'LATEST_COMMIT' });
      assert.deepEqual(calls[0].args[0].lifecycleIntent, {
        operationId: result.operation._id,
        fenceVersion: 4,
      });
    });

    it('rebuilds the exact commit of the retained release', async () => {
      const { project, live } = await pausedProject();
      const { calls, deps } = resumeDeps({ success: true, deployment: { _id: objectId() } });
      await resume(project, deps, { resumeMode: 'REBUILD' });
      assert.equal(calls[0].args[0].commitSha, live.commitSha);
    });

    it('rolls back to the chosen retained release', async () => {
      const { project } = await pausedProject();
      const targetId = objectId();
      const { calls, deps } = resumeDeps({ success: true, deployment: { _id: objectId() } });
      await resume(project, deps, {
        resumeMode: 'RELEASE',
        targetDeploymentId: targetId.toString(),
      });
      assert.equal(calls[0].args[1], targetId.toString());
    });

    it('records the deployment that carries the resume', async () => {
      const { project } = await pausedProject();
      const deploymentId = objectId();
      const { deps } = resumeDeps({ success: true, deployment: { _id: deploymentId } });
      const result = await resume(project, deps, { resumeMode: 'LATEST_COMMIT' });
      const operation = await LifecycleOperation.findById(result.operation._id).lean();
      assert.equal(operation.viaDeploymentId.toString(), deploymentId.toString());
    });

    it('queues no lifecycle job for a deployment-based resume', async () => {
      const { project } = await pausedProject();
      const { deps } = resumeDeps({ success: true, deployment: { _id: objectId() } });
      const jobs = [];
      deps.enqueueJob = async (...args) => jobs.push(args);
      await resume(project, deps, { resumeMode: 'LATEST_COMMIT' });
      assert.equal(jobs.length, 0);
    });

    it('keeps the app paused when the deployment is refused', async () => {
      const { project } = await pausedProject();
      const { deps } = resumeDeps({ success: false, code: 'FROZEN', error: 'Frozen.' });
      await resume(project, deps, { resumeMode: 'LATEST_COMMIT' });
      const fresh = await Project.findById(project._id).lean();
      assert.deepEqual(
        [fresh.lifecycle.observedState, fresh.lifecycle.pendingOperationId],
        [RuntimeState.PAUSED, null],
      );
    });

    it('fails the operation when the deployment is refused', async () => {
      const { project } = await pausedProject();
      const { deps } = resumeDeps({ success: false, code: 'FROZEN', error: 'Frozen.' });
      await resume(project, deps, { resumeMode: 'LATEST_COMMIT' });
      const operation = await LifecycleOperation.findOne({ projectId: project._id }).lean();
      assert.equal(operation.status, LifecycleOperationStatus.FAILED);
    });

    it('offers a rebuild when the retained release image is gone', async () => {
      const { project, live } = await pausedProject();
      await Deployment.updateOne({ _id: live._id }, { $set: { imageTag: null, imageRef: null } });
      const { deps } = resumeDeps({ success: true, deployment: { _id: objectId() } });
      const result = await resume(project, deps, { resumeMode: 'REBUILD' });
      assert.equal(result.success, true);
    });

    it('refuses a release target that is not a plain id string', async () => {
      const { project } = await pausedProject();
      const { deps } = resumeDeps({ success: true, deployment: { _id: objectId() } });
      const result = await resume(project, deps, {
        resumeMode: 'RELEASE',
        targetDeploymentId: { $ne: null },
      });
      assert.equal(result.code, LifecycleErrorCode.VALIDATION_FAILED);
    });

    it('rejects an unknown resume option', async () => {
      const { project } = await pausedProject();
      const { deps } = resumeDeps({ success: true, deployment: { _id: objectId() } });
      const result = await resume(project, deps, { resumeMode: 'WAKE' });
      assert.equal(result.code, LifecycleErrorCode.VALIDATION_FAILED);
    });
  });

  describe('deployment freeze', () => {
    it('freezes without touching the runtime state', async () => {
      const { project } = await createLiveProject();
      await setDeploymentFreeze(
        { projectId: project._id, enabled: true, actor: ownerActor() },
        makeDeps().deps,
      );
      const fresh = await Project.findById(project._id).lean();
      assert.deepEqual(
        [fresh.deploymentFreeze.enabled, fresh.lifecycle.desiredState],
        [true, DesiredRuntimeState.RUNNING],
      );
    });

    it('cancels a building deployment when freezing', async () => {
      const { project } = await createLiveProject();
      const building = await createDeployment(project._id, {
        sequenceNumber: 2,
        status: DeploymentStatus.BUILDING,
      });
      await setDeploymentFreeze(
        { projectId: project._id, enabled: true, actor: ownerActor() },
        makeDeps().deps,
      );
      const fresh = await Deployment.findById(building._id).lean();
      assert.equal(fresh.status, DeploymentStatus.CANCELLED);
    });

    it('rejects an expiry in the past', async () => {
      const { project } = await createLiveProject();
      const result = await setDeploymentFreeze(
        {
          projectId: project._id,
          enabled: true,
          actor: ownerActor(),
          expiresAt: '2026-12-20T00:00:00Z',
        },
        makeDeps().deps,
      );
      assert.equal(result.code, LifecycleErrorCode.VALIDATION_FAILED);
    });

    it('keeps the skipped commit after unfreezing', async () => {
      const { project } = await createLiveProject();
      const { deps } = makeDeps();
      await setDeploymentFreeze(
        { projectId: project._id, enabled: true, actor: ownerActor() },
        deps,
      );
      await Project.updateOne(
        { _id: project._id },
        {
          $set: {
            'deploymentFreeze.lastSkipped': {
              commitSha: 'b'.repeat(40),
              at: new Date(),
              blockedBy: 'FROZEN',
            },
          },
        },
      );
      await setDeploymentFreeze(
        { projectId: project._id, enabled: false, actor: ownerActor() },
        deps,
      );
      const fresh = await Project.findById(project._id).lean();
      assert.equal(fresh.deploymentFreeze.lastSkipped.commitSha, 'b'.repeat(40));
    });

    it('refuses a stale expected version', async () => {
      const { project } = await createLiveProject();
      const result = await setDeploymentFreeze(
        { projectId: project._id, enabled: true, actor: ownerActor(), expectedVersion: 7 },
        makeDeps().deps,
      );
      assert.equal(result.code, LifecycleErrorCode.OPERATION_CONFLICT);
    });
  });

  describe('resize request', () => {
    const adminActor = () => ({ id: objectId().toString(), isPlatformAdmin: true });

    function resize(project, deps) {
      return requestLifecycleOperation(
        { projectId: project._id, action: LifecycleAction.RESIZE, actor: adminActor() },
        deps,
      );
    }

    it('queues a RESIZE_APPLICATION job', async () => {
      const { project } = await createLiveProject();
      const { deps, jobs } = makeDeps();
      await resize(project, deps);
      assert.deepEqual(
        jobs.map((job) => job.jobType),
        [JobType.RESIZE_APPLICATION],
      );
    });

    it('keeps the observed runtime state while resizing', async () => {
      const { project } = await createLiveProject();
      await Project.updateOne(
        { _id: project._id },
        { $set: { 'lifecycle.observedState': RuntimeState.RUNNING } },
      );
      await resize(project, makeDeps().deps);
      const stored = await Project.findById(project._id).lean();
      assert.equal(stored.lifecycle.observedState, RuntimeState.RUNNING);
    });

    it('refuses an owner who is not a platform admin', async () => {
      const { project } = await createLiveProject();
      const result = await requestLifecycleOperation(
        { projectId: project._id, action: LifecycleAction.RESIZE, actor: ownerActor() },
        makeDeps().deps,
      );
      assert.equal(result.code, LifecycleErrorCode.FORBIDDEN);
    });
  });

  describe('lifecycle view', () => {
    it('hides a skipped commit that is already the running release', async () => {
      const { project } = await createLiveProject();
      await Project.updateOne(
        { _id: project._id },
        {
          $set: {
            'deploymentFreeze.lastSkipped': {
              commitSha: 'a'.repeat(40),
              at: new Date(),
              blockedBy: 'PAUSED',
            },
          },
        },
      );
      const fresh = await Project.findById(project._id).lean();
      const view = await getLifecycleView(
        fresh,
        { projectRole: ProjectRole.OWNER },
        makeDeps().deps,
      );
      assert.equal(view.skippedCommit, null);
    });
  });
});
