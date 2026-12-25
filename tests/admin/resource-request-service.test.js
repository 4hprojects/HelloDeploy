import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';

// Live resize is what is under test; dotenv never overrides values set here.
process.env.LIFECYCLE_CONTROLS_ENABLED = 'true';
process.env.QUOTA_MAX_MEMORY_MB = '2048';
process.env.QUOTA_MAX_CPU_CORES = '2';

import { Quota, ResourceRequest, User } from '@hellodeploy/database';
import {
  DeploymentStatus,
  LifecycleAction,
  LifecycleErrorCode,
  PlatformRole,
  QuotaScope,
  ResourceRequestStatus,
  UserStatus,
} from '@hellodeploy/contracts';
import { startTestDb, stopTestDb, clearTestDb, objectId } from '../helpers/worker-db.js';
import { createDeployment, createProject } from '../helpers/worker-fixtures.js';

const {
  applyResourcesToRunningApps,
  approveResourceRequest,
  cancelResourceRequest,
  createResourceRequest,
  findProjectsForQuotaScope,
  hasRuntimeResourceChange,
  rejectResourceRequest,
} = await import('../../apps/web/src/services/resource-request.service.js');
const { setQuotaOverride } = await import('../../apps/web/src/services/admin.service.js');

const admin = { id: objectId().toString(), platformRole: PlatformRole.SUPER_ADMIN };

function makeDeps({ lifecycleResult = { success: true } } = {}) {
  const emails = [];
  const lifecycleRequests = [];
  return {
    emails,
    lifecycleRequests,
    deps: {
      queueEmailNotification: async (input) => emails.push(input),
      requestLifecycleOperation: async (params) => {
        lifecycleRequests.push(params);
        return lifecycleResult;
      },
      setQuotaOverride,
    },
  };
}

async function createUser(overrides = {}) {
  return User.create({
    firstName: 'Ada',
    lastName: 'User',
    email: `user-${objectId()}@example.test`,
    passwordHash: 'x',
    status: UserStatus.ACTIVE,
    ...overrides,
  });
}

async function requestLarge(deps, overrides = {}) {
  const owner = await createUser();
  const project = await createProject({ ownerId: owner._id });
  const result = await createResourceRequest(
    {
      project: project.toObject(),
      actorId: owner._id,
      presetKey: 'LARGE',
      reason: 'Image processing needs more memory',
      ...overrides,
    },
    deps,
  );
  return { owner, project, result };
}

describe('resource requests', () => {
  before(async () => {
    await startTestDb();
    await ResourceRequest.syncIndexes();
  });
  after(async () => {
    await stopTestDb();
  });
  beforeEach(async () => {
    await clearTestDb();
  });

  describe('create', () => {
    it('stores the preset size with the size it replaces', async () => {
      const { result } = await requestLarge(makeDeps().deps);
      const { memoryMb, cpuCores, previousMemoryMb, previousCpuCores } = result.request;
      assert.deepEqual(
        { memoryMb, cpuCores, previousMemoryMb, previousCpuCores },
        { memoryMb: 1024, cpuCores: 1, previousMemoryMb: 256, previousCpuCores: 0.25 },
      );
    });

    it('refuses a second open request for the same project', async () => {
      const { deps } = makeDeps();
      const { owner, project } = await requestLarge(deps);
      const second = await createResourceRequest(
        { project: project.toObject(), actorId: owner._id, presetKey: 'XL', reason: 'More' },
        deps,
      );
      assert.equal(second.success, false);
    });

    it('refuses a preset that is not larger than the current size', async () => {
      const { result } = await requestLarge(makeDeps().deps, { presetKey: 'SMALL' });
      assert.equal(result.success, false);
    });

    it('refuses an empty reason', async () => {
      const { result } = await requestLarge(makeDeps().deps, { reason: '   ' });
      assert.equal(result.success, false);
    });

    it('emails every active super admin', async () => {
      const superAdmin = await createUser({ platformRole: PlatformRole.SUPER_ADMIN });
      await createUser({ platformRole: PlatformRole.ADMIN });
      const { deps, emails } = makeDeps();
      await requestLarge(deps);
      assert.deepEqual(
        emails.map((email) => [email.kind, email.userId.toString()]),
        [['resource-request-submitted', superAdmin._id.toString()]],
      );
    });
  });

  it('cancel closes the open request', async () => {
    const { owner, project, result } = await requestLarge(makeDeps().deps);
    await cancelResourceRequest({
      project: project.toObject(),
      requestId: result.request._id.toString(),
      actorId: owner._id,
    });
    const stored = await ResourceRequest.findById(result.request._id).lean();
    assert.equal(stored.status, ResourceRequestStatus.CANCELLED);
  });

  describe('approve', () => {
    async function approveLarge(depsOptions) {
      const setup = makeDeps(depsOptions);
      const { project, result } = await requestLarge(setup.deps);
      const approval = await approveResourceRequest(
        { requestId: result.request._id.toString(), admin },
        setup.deps,
      );
      return { ...setup, project, request: result.request, approval };
    }

    it('writes the size as a project quota override', async () => {
      const { project } = await approveLarge();
      const quota = await Quota.findOne({
        scopeType: QuotaScope.PROJECT,
        scopeId: project._id,
      }).lean();
      assert.deepEqual([quota.memoryMb, quota.cpuCores], [1024, 1]);
    });

    it('queues an in-place resize of the project', async () => {
      const { project, lifecycleRequests } = await approveLarge();
      assert.deepEqual(
        lifecycleRequests.map((params) => [params.action, params.projectId.toString()]),
        [[LifecycleAction.RESIZE, project._id.toString()]],
      );
    });

    it('emails the owner the approval', async () => {
      const { emails } = await approveLarge();
      const decided = emails.find((email) => email.kind === 'resource-request-decided');
      assert.equal(decided.payload.decision, ResourceRequestStatus.APPROVED);
    });

    it('refuses to decide the same request twice', async () => {
      const { deps, request } = await approveLarge();
      const again = await approveResourceRequest(
        { requestId: request._id.toString(), admin },
        deps,
      );
      assert.equal(again.success, false);
    });
  });

  describe('reject', () => {
    it('requires a note for the owner', async () => {
      const { deps } = makeDeps();
      const { result } = await requestLarge(deps);
      const rejection = await rejectResourceRequest(
        { requestId: result.request._id.toString(), admin, adminNote: '' },
        deps,
      );
      assert.equal(rejection.success, false);
    });

    it('emails the owner the note', async () => {
      const { deps, emails } = makeDeps();
      const { result } = await requestLarge(deps);
      await rejectResourceRequest(
        { requestId: result.request._id.toString(), admin, adminNote: 'Server is full' },
        deps,
      );
      const decided = emails.find((email) => email.kind === 'resource-request-decided');
      assert.equal(decided.payload.adminNote, 'Server is full');
    });
  });

  describe('applying to running apps', () => {
    it('counts an app with no running container as applying later', async () => {
      const { deps } = makeDeps({
        lifecycleResult: { success: false, code: LifecycleErrorCode.NOT_DEPLOYED, error: 'x' },
      });
      const applied = await applyResourcesToRunningApps({ projectIds: [objectId()], admin }, deps);
      assert.deepEqual([applied.queued, applied.later, applied.failed.length], [0, 1, 0]);
    });

    it('finds only running projects for a user-wide change', async () => {
      const ownerId = objectId();
      const running = await createProject({ ownerId });
      await createDeployment(running._id, {
        status: DeploymentStatus.HEALTHY,
        activeContainerId: 'container-live',
      });
      await createProject({ ownerId });
      const projectIds = await findProjectsForQuotaScope(QuotaScope.USER, ownerId);
      assert.deepEqual(
        projectIds.map((id) => id.toString()),
        [running._id.toString()],
      );
    });

    it('ignores quota changes that do not touch memory or CPU', () => {
      assert.equal(hasRuntimeResourceChange({ deploymentsPerMonth: { from: 10, to: 20 } }), false);
    });
  });
});
