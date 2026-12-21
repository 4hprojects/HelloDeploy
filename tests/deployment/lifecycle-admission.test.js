import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';

import {
  Deployment,
  PlatformSetting,
  Project,
  Repository,
  User,
  PLATFORM_DEPLOYMENT_FREEZE_KEY,
} from '@hellodeploy/database';
import {
  DeploymentMode,
  DeploymentStatus,
  DesiredRuntimeState,
  LifecycleErrorCode,
  RuntimeState,
} from '@hellodeploy/contracts';
import { startTestDb, stopTestDb, clearTestDb, objectId } from '../helpers/worker-db.js';
import { createDeployment, createRepository } from '../helpers/worker-fixtures.js';
import { seedRunningProject } from '../helpers/lifecycle-fixtures.js';

const deploymentService = await import('../../apps/web/src/services/deployment.service.js');
const { resetPlatformDeploymentFreezeCache } =
  await import('../../apps/web/src/services/platform-settings.service.js');
const { handlePushEvent } = await import('../../apps/web/src/controllers/webhook.controller.js');
const { postRollback } = await import('../../apps/web/src/controllers/deployment.controller.js');
const { getWorkerDeploymentRefusal } = await import('../../apps/worker/src/lifecycle/admission.js');

const PUSHED_SHA = 'c'.repeat(40);

async function deployableProject(lifecycle = {}, freeze = {}) {
  const { project } = await seedRunningProject({
    productionBranch: 'main',
    deploymentMode: DeploymentMode.AUTOMATIC,
  });
  const repo = await createRepository(project._id, { lastCommitSha: 'b'.repeat(40) });
  await Project.updateOne(
    { _id: project._id },
    {
      $set: {
        repositoryId: repo._id,
        ...Object.fromEntries(Object.entries(lifecycle).map(([k, v]) => [`lifecycle.${k}`, v])),
        ...Object.fromEntries(Object.entries(freeze).map(([k, v]) => [`deploymentFreeze.${k}`, v])),
      },
    },
  );
  return Project.findById(project._id).lean();
}

const paused = { desiredState: DesiredRuntimeState.PAUSED, observedState: RuntimeState.PAUSED };
const frozen = { enabled: true };

function deploy(project, extra = {}) {
  return deploymentService.createDeployment({
    projectId: project._id,
    actorId: project.ownerId,
    ...extra,
  });
}

function push(deliveryId = 'delivery-1') {
  return handlePushEvent(
    {
      installation: { id: 12345 },
      repository: { full_name: 'owner/repo' },
      ref: 'refs/heads/main',
      after: PUSHED_SHA,
      head_commit: { message: 'change' },
      commits: [{ added: [], modified: ['src/app.js'], removed: [] }],
    },
    'corr-push',
    {
      Repository,
      Project,
      User,
      createDeployment: deploymentService.createDeployment,
      sendProjectPausedEmail: async () => {},
    },
    { deliveryId },
  );
}

describe('lifecycle deployment admission', () => {
  before(async () => {
    await startTestDb();
  });
  after(async () => {
    await stopTestDb();
  });
  beforeEach(async () => {
    await clearTestDb();
    resetPlatformDeploymentFreezeCache();
  });

  describe('manual and hook deployments (LC-06, LC-07)', () => {
    it('refuses a paused project with PAUSED', async () => {
      const project = await deployableProject(paused);
      assert.equal((await deploy(project)).code, LifecycleErrorCode.PAUSED);
    });

    it('creates no deployment record for a paused project', async () => {
      const project = await deployableProject(paused);
      await deploy(project);
      assert.equal(await Deployment.countDocuments({ projectId: project._id }), 1);
    });

    it('refuses a frozen project with FROZEN', async () => {
      const project = await deployableProject({}, frozen);
      assert.equal((await deploy(project)).code, LifecycleErrorCode.FROZEN);
    });

    it('refuses under a platform freeze with PLATFORM_FROZEN', async () => {
      const project = await deployableProject();
      await PlatformSetting.create({
        key: PLATFORM_DEPLOYMENT_FREEZE_KEY,
        value: { enabled: true },
      });
      assert.equal((await deploy(project)).code, LifecycleErrorCode.PLATFORM_FROZEN);
    });

    it('admits a deployment again after unfreezing (LC-23)', async () => {
      const project = await deployableProject({}, { enabled: false, version: 2 });
      await deploy(project);
      assert.equal(await Deployment.countDocuments({ projectId: project._id }), 2);
    });
  });

  describe('retry (LC-07)', () => {
    it('refuses to retry a failed deployment while frozen', async () => {
      const project = await deployableProject({}, frozen);
      const failed = await createDeployment(project._id, {
        sequenceNumber: 2,
        status: DeploymentStatus.FAILED,
      });
      const result = await deploymentService.retryDeployment(
        failed._id,
        project._id,
        project.ownerId,
      );
      assert.equal(result.code, LifecycleErrorCode.FROZEN);
    });
  });

  describe('rollback (LC-07, LC-08)', () => {
    function withRollbackTarget(project) {
      return createDeployment(project._id, {
        sequenceNumber: 2,
        status: DeploymentStatus.HEALTHY,
        imageTag: 'img-old',
      });
    }

    it('refuses a rollback while paused', async () => {
      const project = await deployableProject(paused);
      const target = await withRollbackTarget(project);
      const result = await deploymentService.rollbackDeployment(
        project._id,
        target._id,
        project.ownerId,
      );
      assert.equal(result.code, LifecycleErrorCode.PAUSED);
    });

    it('refuses a rollback while frozen without an override reason', async () => {
      const project = await deployableProject({}, frozen);
      const target = await withRollbackTarget(project);
      const result = await deploymentService.rollbackDeployment(
        project._id,
        target._id,
        project.ownerId,
      );
      assert.equal(result.code, LifecycleErrorCode.FROZEN);
    });

    it('lets an emergency rollback with a reason through a project freeze', async () => {
      const project = await deployableProject({}, frozen);
      const target = await withRollbackTarget(project);
      await deploymentService.rollbackDeployment(project._id, target._id, project.ownerId, {
        freezeOverride: { reason: 'Bad release in production' },
      });
      const created = await Deployment.findOne({
        projectId: project._id,
        triggerType: 'ROLLBACK',
      }).lean();
      assert.equal(created.freezeOverride.reason, 'Bad release in production');
    });

    it('never lets an override through a pause', async () => {
      const project = await deployableProject(paused, frozen);
      const target = await withRollbackTarget(project);
      const result = await deploymentService.rollbackDeployment(
        project._id,
        target._id,
        project.ownerId,
        { freezeOverride: { reason: 'Bad release in production' } },
      );
      assert.equal(result.code, LifecycleErrorCode.PAUSED);
    });
  });

  describe('rollback controller freeze override', () => {
    async function rollbackAs(role) {
      const project = await deployableProject({}, frozen);
      const target = await createDeployment(project._id, {
        sequenceNumber: 2,
        status: DeploymentStatus.HEALTHY,
        imageTag: 'img-old',
      });
      await new Promise((resolve, reject) => {
        postRollback(
          {
            project,
            membership: { role },
            body: { targetDeploymentId: target._id.toString(), freezeOverrideReason: 'Outage' },
            session: { user: { id: project.ownerId.toString() } },
            ip: '127.0.0.1',
            flash: () => {},
          },
          { redirect: resolve },
          reject,
        );
      });
      return Deployment.countDocuments({ projectId: project._id, triggerType: 'ROLLBACK' });
    }

    it('lets the owner override their own freeze', async () => {
      assert.equal(await rollbackAs('OWNER'), 1);
    });

    it('ignores an override reason sent by a maintainer', async () => {
      assert.equal(await rollbackAs('MAINTAINER'), 0);
    });
  });

  describe('GitHub push (LC-06, LC-23)', () => {
    it('records the skipped commit while paused', async () => {
      const project = await deployableProject(paused);
      await push();
      const fresh = await Project.findById(project._id).lean();
      assert.equal(fresh.deploymentFreeze.lastSkipped.commitSha, PUSHED_SHA);
    });

    it('does not record a trigger failure for a deliberate block', async () => {
      const project = await deployableProject({}, frozen);
      await push();
      const fresh = await Project.findById(project._id).lean();
      assert.equal(fresh.lastTriggerFailure, null);
    });

    it('queues nothing for a push while frozen', async () => {
      const project = await deployableProject({}, frozen);
      await push();
      assert.equal(await Deployment.countDocuments({ projectId: project._id }), 1);
    });

    it('keeps the automatic deployment preference untouched', async () => {
      const project = await deployableProject(paused);
      await push();
      const fresh = await Project.findById(project._id).lean();
      assert.equal(fresh.deploymentMode, DeploymentMode.AUTOMATIC);
    });

    it('ignores a redelivery of the push already recorded', async () => {
      const project = await deployableProject(paused);
      await push('delivery-7');
      const first = (await Project.findById(project._id).lean()).deploymentFreeze.lastSkipped.at;
      await push('delivery-7');
      const second = (await Project.findById(project._id).lean()).deploymentFreeze.lastSkipped.at;
      assert.equal(second.getTime(), first.getTime());
    });
  });

  describe('worker dequeue and activation checks', () => {
    it('refuses a deployment queued before the pause', async () => {
      const project = await deployableProject(paused);
      const refusal = await getWorkerDeploymentRefusal(project, { lifecycleIntent: null });
      assert.equal(refusal.failureCode, 'PROJECT_PAUSED');
    });

    it('admits the explicit resume deployment carrying the current fence', async () => {
      const operationId = objectId();
      const project = await deployableProject({
        ...paused,
        version: 5,
        pendingOperationId: operationId,
      });
      const refusal = await getWorkerDeploymentRefusal(project, {
        lifecycleIntent: { operationId, fenceVersion: 5 },
      });
      assert.equal(refusal, null);
    });

    it('refuses a resume deployment whose fence is stale (LC-14)', async () => {
      const operationId = objectId();
      const project = await deployableProject({
        ...paused,
        version: 6,
        pendingOperationId: operationId,
      });
      const refusal = await getWorkerDeploymentRefusal(project, {
        lifecycleIntent: { operationId, fenceVersion: 5 },
      });
      assert.equal(refusal.failureCode, 'PROJECT_PAUSED');
    });

    it('fails closed when the platform policy cannot be read', async () => {
      const project = await deployableProject();
      const refusal = await getWorkerDeploymentRefusal(
        project,
        {},
        {
          readPlatformDeploymentFreeze: async () => {
            throw new Error('mongo down');
          },
        },
      );
      assert.equal(refusal.failureCode, 'LIFECYCLE_POLICY_UNAVAILABLE');
    });
  });
});
