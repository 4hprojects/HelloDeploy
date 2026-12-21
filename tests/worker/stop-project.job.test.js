import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';

process.env.NGINX_ENABLED = 'true';

import { Deployment, Domain, Project } from '@hellodeploy/database';
import { DeploymentStatus, DesiredRuntimeState, DomainStatus } from '@hellodeploy/contracts';
import { startTestDb, stopTestDb, clearTestDb } from '../helpers/worker-db.js';
import { createProject, createDeployment } from '../helpers/worker-fixtures.js';

const { handleStopProject } = await import('../../apps/worker/src/jobs/stop-project.job.js');

function makeDeps(overrides = {}) {
  const calls = { stoppedContainers: [], activatedRoutes: [] };
  const deps = {
    stopAndRemoveContainer: async (id) => calls.stoppedContainers.push(id),
    activateRoute: async (opts) => calls.activatedRoutes.push(opts),
    ...overrides,
  };
  return { deps, calls };
}

function makeJob(project) {
  return { data: { projectId: project._id.toString() } };
}

describe('stop-project job', () => {
  before(async () => {
    await startTestDb();
  });
  after(async () => {
    await stopTestDb();
  });
  beforeEach(async () => {
    await clearTestDb();
  });

  it('stops the active container', async () => {
    const project = await createProject();
    const deployment = await createDeployment(project._id, {
      status: DeploymentStatus.HEALTHY,
      activeContainerId: 'container-live',
    });
    await Project.updateOne({ _id: project._id }, { $set: { activeDeploymentId: deployment._id } });
    const { deps, calls } = makeDeps();

    await handleStopProject(makeJob(project), deps);

    assert.deepEqual(calls.stoppedContainers, ['container-live']);
  });

  it('marks the previously active deployment ROLLED_BACK', async () => {
    const project = await createProject();
    const deployment = await createDeployment(project._id, {
      status: DeploymentStatus.HEALTHY,
      activeContainerId: 'container-live',
    });
    await Project.updateOne({ _id: project._id }, { $set: { activeDeploymentId: deployment._id } });
    const { deps } = makeDeps();

    await handleStopProject(makeJob(project), deps);

    const fresh = await Deployment.findById(deployment._id).lean();
    assert.equal(fresh.status, DeploymentStatus.ROLLED_BACK);
  });

  it('activates an nginx maintenance route for the project subdomain', async () => {
    const project = await createProject({ platformSubdomain: 'my-app' });
    const { deps, calls } = makeDeps();

    await handleStopProject(makeJob(project), deps);

    assert.equal(calls.activatedRoutes[0]?.slug, 'my-app');
  });

  it('clears the project active deployment reference', async () => {
    const project = await createProject();
    const deployment = await createDeployment(project._id, {
      status: DeploymentStatus.HEALTHY,
      activeContainerId: 'container-live',
    });
    await Project.updateOne({ _id: project._id }, { $set: { activeDeploymentId: deployment._id } });
    const { deps } = makeDeps();

    await handleStopProject(makeJob(project), deps);

    const freshProject = await Project.findById(project._id).lean();
    assert.equal(freshProject.activeDeploymentId, null);
  });

  it('does nothing when the project has no active deployment', async () => {
    const project = await createProject();
    const { deps, calls } = makeDeps();

    await handleStopProject(makeJob(project), deps);

    assert.deepEqual(calls.stoppedContainers, []);
  });

  it('returns without throwing when the project no longer exists', async () => {
    const { deps } = makeDeps();

    await assert.doesNotReject(() =>
      handleStopProject({ data: { projectId: '507f1f77bcf86cd799439011' } }, deps),
    );
  });

  describe('suspending a paused project', () => {
    async function pausedProject() {
      const project = await createProject({ platformSubdomain: 'paused-app' });
      const deployment = await createDeployment(project._id, {
        status: DeploymentStatus.HEALTHY,
        activeContainerId: null,
      });
      await Project.updateOne(
        { _id: project._id },
        {
          $set: {
            activeDeploymentId: deployment._id,
            'lifecycle.desiredState': DesiredRuntimeState.PAUSED,
          },
        },
      );
      return { project, deployment };
    }

    it('keeps the retained release for a later resume', async () => {
      const { project, deployment } = await pausedProject();
      await handleStopProject(makeJob(project), makeDeps().deps);
      const fresh = await Project.findById(project._id).lean();
      assert.equal(fresh.activeDeploymentId.toString(), deployment._id.toString());
    });

    it('leaves the retained release HEALTHY', async () => {
      const { project, deployment } = await pausedProject();
      await handleStopProject(makeJob(project), makeDeps().deps);
      const fresh = await Deployment.findById(deployment._id).lean();
      assert.equal(fresh.status, DeploymentStatus.HEALTHY);
    });

    it('keeps the voluntary pause', async () => {
      const { project } = await pausedProject();
      await handleStopProject(makeJob(project), makeDeps().deps);
      const fresh = await Project.findById(project._id).lean();
      assert.equal(fresh.lifecycle.desiredState, DesiredRuntimeState.PAUSED);
    });
  });

  it('routes verified custom domains to the maintenance block too', async () => {
    const project = await createProject({ platformSubdomain: 'with-domain' });
    await Domain.create({
      projectId: project._id,
      hostname: 'www.example.com',
      hostnameNormalized: 'www.example.com',
      status: DomainStatus.ACTIVE,
      verificationToken: 'token',
      addedBy: project.ownerId,
    });
    const { deps, calls } = makeDeps();
    await handleStopProject(makeJob(project), deps);
    assert.equal(calls.activatedRoutes.length, 2);
  });
});
