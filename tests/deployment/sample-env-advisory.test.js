import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';

import { Deployment, Project } from '@hellodeploy/database';
import { DeploymentMode } from '@hellodeploy/contracts';
import { startTestDb, stopTestDb, clearTestDb } from '../helpers/worker-db.js';
import { createRepository } from '../helpers/worker-fixtures.js';
import { seedRunningProject } from '../helpers/lifecycle-fixtures.js';

const { createDeployment } = await import('../../apps/web/src/services/deployment.service.js');
const { resetPlatformDeploymentFreezeCache } =
  await import('../../apps/web/src/services/platform-settings.service.js');

describe('deploying with unset names from the environment sample file', () => {
  before(startTestDb);
  after(stopTestDb);
  beforeEach(async () => {
    await clearTestDb();
    resetPlatformDeploymentFreezeCache();
  });

  // Sample files list optional tunables too, so unset names must not block a deploy.
  it('queues the deployment anyway', async () => {
    const { project } = await seedRunningProject({
      productionBranch: 'main',
      deploymentMode: DeploymentMode.MANUAL,
    });
    const repo = await createRepository(project._id, { lastCommitSha: 'b'.repeat(40) });
    await Project.updateOne(
      { _id: project._id },
      {
        $set: {
          repositoryId: repo._id,
          'detection.requiredEnvironmentVariables': ['OCR_JOB_LEASE_MS', 'REDIS_URL'],
        },
      },
    );

    await createDeployment({ projectId: project._id, actorId: project.ownerId });

    assert.equal(await Deployment.countDocuments({ projectId: project._id }), 2);
  });
});
