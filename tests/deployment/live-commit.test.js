import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';

import { DeploymentStatus } from '@hellodeploy/contracts';
import { startTestDb, stopTestDb, clearTestDb } from '../helpers/worker-db.js';
import { createProject, createDeployment } from '../helpers/worker-fixtures.js';

const { getLiveCommitSha } = await import('../../apps/web/src/services/deployment.service.js');

const LIVE_SHA = '1'.repeat(40);
const NEWER_SHA = '2'.repeat(40);

describe('live commit lookup for redeploys', () => {
  before(startTestDb);
  after(stopTestDb);
  beforeEach(clearTestDb);

  it('returns the commit of the live release, not a newer deployment', async () => {
    const project = await createProject();
    const live = await createDeployment(project._id, {
      status: DeploymentStatus.HEALTHY,
      commitSha: LIVE_SHA,
    });
    await createDeployment(project._id, {
      status: DeploymentStatus.FAILED,
      commitSha: NEWER_SHA,
      sequenceNumber: 2,
    });
    project.activeDeploymentId = live._id;

    assert.equal(await getLiveCommitSha(project), LIVE_SHA);
  });

  it('returns null when nothing is live', async () => {
    const project = await createProject();

    assert.equal(await getLiveCommitSha(project), null);
  });

  it('ignores an active deployment id that belongs to another project', async () => {
    const other = await createProject();
    const foreign = await createDeployment(other._id, {
      status: DeploymentStatus.HEALTHY,
      commitSha: LIVE_SHA,
    });
    const project = await createProject({ activeDeploymentId: foreign._id });

    assert.equal(await getLiveCommitSha(project), null);
  });
});
