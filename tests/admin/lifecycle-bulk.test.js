import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

process.env.SESSION_SECRET = ['admin', 'lifecycle', 'bulk', 'test', 'session'].join('-');
process.env.PLATFORM_DOMAIN = 'example.test';
process.env.LIFECYCLE_CONTROLS_ENABLED = 'true';

const { startTestDb, stopTestDb } = await import('../helpers/worker-db.js');
const { Deployment, LifecycleOperation, PlatformSetting, Project, User } =
  await import('@hellodeploy/database');
const { LifecycleSource, PlatformRole, ProjectStatus, UserStatus } =
  await import('@hellodeploy/contracts');
const { configureAuditService } = await import('@hellodeploy/observability');
const { hashPassword } = await import('@hellodeploy/auth');
const { createApp } = await import('../../apps/web/src/app.js');
const { env } = await import('../../apps/web/src/config/env.js');
const { cancelDeployment } = await import('../../apps/web/src/services/deployment.service.js');
const { adminReactivateProject } = await import('../../apps/web/src/services/admin.service.js');
const { setPlatformDeploymentFreeze } =
  await import('../../apps/web/src/services/platform-settings.service.js');
const { requestBulkLifecycleOperation, getLifecycleCounts } =
  await import('../../apps/web/src/services/lifecycle.service.js');
const { seedRunningProject, seedPausedProject } = await import('../helpers/lifecycle-fixtures.js');

const SIGN_IN_PHRASE = ['correct', 'horse', 'battery', 'staple'].join('-');

const deps = {
  getLifecycleQueue: () => ({}),
  enqueueJob: async () => {},
  cancelDeployment,
  getPlatformDeploymentFreeze: async () => ({ enabled: false }),
  now: () => new Date(),
};

function bulk(projectIds, overrides = {}) {
  return requestBulkLifecycleOperation(
    {
      projectIds,
      action: 'PAUSE',
      actor: { id: '64b000000000000000000001' },
      reason: 'Host maintenance',
      ...overrides,
    },
    deps,
  );
}

describe('admin lifecycle bulk actions', () => {
  let server;
  let baseUrl;
  const sessions = {};

  async function signIn(email) {
    const page = await fetch(`${baseUrl}/auth/sign-in`);
    const cookie = page.headers.get('set-cookie').split(';')[0];
    const csrf = /<meta name="csrf-token" content="([^"]+)"/.exec(await page.text())[1];
    const res = await fetch(`${baseUrl}/auth/sign-in`, {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: csrf, email, password: SIGN_IN_PHRASE }),
    });
    const sessionCookie = (res.headers.get('set-cookie') ?? cookie).split(';')[0];
    const home = await fetch(`${baseUrl}/projects`, { headers: { cookie: sessionCookie } });
    return {
      cookie: sessionCookie,
      csrf: /<meta name="csrf-token" content="([^"]+)"/.exec(await home.text())?.[1] ?? csrf,
    };
  }

  function post(who, path, fields) {
    const body = new URLSearchParams(fields);
    body.set('_csrf', who.csrf);
    return fetch(`${baseUrl}${path}`, {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie: who.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body,
    });
  }

  before(async () => {
    await startTestDb();
    const { AuditEvent } = await import('@hellodeploy/database');
    configureAuditService(AuditEvent);
    const passwordHash = await hashPassword(SIGN_IN_PHRASE);
    const base = {
      lastName: 'Tester',
      passwordHash,
      status: UserStatus.ACTIVE,
      emailVerifiedAt: new Date(),
    };
    await User.create([
      {
        ...base,
        firstName: 'Admin',
        email: 'admin@example.test',
        platformRole: PlatformRole.ADMIN,
      },
      { ...base, firstName: 'User', email: 'user@example.test', platformRole: PlatformRole.USER },
      {
        ...base,
        firstName: 'Super',
        email: 'super@example.test',
        platformRole: PlatformRole.SUPER_ADMIN,
      },
    ]);
    const app = createApp({ readinessCheck: async () => ({ ready: true }) });
    server = app.listen(0);
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    server.appRef = app;
    sessions.admin = await signIn('admin@example.test');
    sessions.user = await signIn('user@example.test');
    sessions.superAdmin = await signIn('super@example.test');
  });

  after(async () => {
    server.close();
    await server.appRef.locals.drainSessionWrites?.();
    await stopTestDb();
  });

  beforeEach(async () => {
    env.LIFECYCLE_CONTROLS_ENABLED = true;
    await Promise.all([
      Project.deleteMany({}),
      Deployment.deleteMany({}),
      LifecycleOperation.deleteMany({}),
      PlatformSetting.deleteMany({ key: 'deploymentFreeze' }),
    ]);
  });

  describe('service', () => {
    it('reports one result per selected project', async () => {
      const a = (await seedRunningProject()).project;
      const b = (await seedRunningProject()).project;
      const { results } = await bulk([a._id.toString(), b._id.toString()]);
      assert.deepEqual(
        results.map((r) => r.success),
        [true, true],
      );
    });

    it('refuses an archived project without stopping the rest', async () => {
      const live = (await seedRunningProject()).project;
      const archived = (await seedRunningProject({ status: ProjectStatus.ARCHIVED })).project;
      const { results } = await bulk([archived._id.toString(), live._id.toString()]);
      assert.deepEqual(
        results.map((r) => [r.success, r.code]),
        [
          [false, 'ARCHIVED'],
          [true, null],
        ],
      );
    });

    it('records the pause as an administrator action', async () => {
      const { project } = await seedRunningProject();
      await bulk([project._id.toString()]);
      const operation = await LifecycleOperation.findOne({ projectId: project._id }).lean();
      assert.equal(operation.source, LifecycleSource.ADMIN);
    });

    it('refuses more than 50 projects', async () => {
      const ids = Array.from({ length: 51 }, (_, index) =>
        (0x64b000000000000000000100n + BigInt(index)).toString(16),
      );
      assert.equal((await bulk(ids)).code, 'VALIDATION_FAILED');
    });

    it('requires a reason', async () => {
      const { project } = await seedRunningProject();
      assert.equal(
        (await bulk([project._id.toString()], { reason: '' })).code,
        'VALIDATION_FAILED',
      );
    });

    it('refuses restart as a bulk action', async () => {
      const { project } = await seedRunningProject();
      const result = await bulk([project._id.toString()], { action: 'RESTART' });
      assert.equal(result.code, 'VALIDATION_FAILED');
    });

    it('reports a project that does not exist', async () => {
      const { results } = await bulk(['64b0000000000000000000ff']);
      assert.equal(results[0].message, 'Project not found.');
    });

    it('counts paused projects', async () => {
      await seedRunningProject();
      await seedPausedProject();
      assert.equal((await getLifecycleCounts()).paused, 1);
    });

    it('counts a paused project as not live', async () => {
      await seedRunningProject();
      await seedPausedProject();
      assert.equal((await getLifecycleCounts()).running, 1);
    });
  });

  describe('admin suspension and a voluntary pause (LC-09)', () => {
    it("keeps the owner's pause when an administrator reactivates the project", async () => {
      const { project } = await seedPausedProject({ status: ProjectStatus.SUSPENDED });
      await adminReactivateProject({
        projectId: project._id,
        adminId: '64b000000000000000000001',
        adminRole: 'ADMIN',
      });
      const fresh = await Project.findById(project._id).lean();
      assert.deepEqual(
        [fresh.status, fresh.lifecycle.desiredState],
        [ProjectStatus.ACTIVE, 'PAUSED'],
      );
    });

    it('refuses an administrator resume while the project is suspended', async () => {
      const { project } = await seedPausedProject({ status: ProjectStatus.SUSPENDED });
      const { results } = await bulk([project._id.toString()], { action: 'RESUME' });
      assert.equal(results[0].code, 'ADMIN_SUSPENDED');
    });
  });

  describe('platform and project freezes (LC-22)', () => {
    it('leaves a project freeze in place after a platform freeze is lifted', async () => {
      const { project } = await seedRunningProject();
      await Project.updateOne({ _id: project._id }, { $set: { 'deploymentFreeze.enabled': true } });
      const admin = { adminId: '64b000000000000000000001', adminRole: 'SUPER_ADMIN' };
      await setPlatformDeploymentFreeze({ enabled: true, reason: 'Incident', ...admin });
      await setPlatformDeploymentFreeze({ enabled: false, ...admin });
      const fresh = await Project.findById(project._id).lean();
      assert.equal(fresh.deploymentFreeze.enabled, true);
    });
  });

  describe('routes', () => {
    it('refuses a bulk action to a non-administrator', async () => {
      const { project } = await seedRunningProject();
      const res = await post(sessions.user, '/admin/projects/lifecycle/bulk', {
        action: 'pause',
        projectIds: project._id.toString(),
        reason: 'x',
        confirm: 'yes',
      });
      assert.equal(res.status, 403);
    });

    it('answers 404 while the flag is off', async () => {
      env.LIFECYCLE_CONTROLS_ENABLED = false;
      const { project } = await seedRunningProject();
      const res = await post(sessions.admin, `/admin/projects/${project._id}/lifecycle/pause`, {});
      assert.equal(res.status, 404);
    });

    it('runs nothing without the confirmation box', async () => {
      const { project } = await seedRunningProject();
      await post(sessions.admin, '/admin/projects/lifecycle/bulk', {
        action: 'pause',
        projectIds: project._id.toString(),
        reason: 'Host maintenance',
      });
      assert.equal(await LifecycleOperation.countDocuments(), 0);
    });

    it('renders a result row for each selected project', async () => {
      const a = (await seedRunningProject({ name: 'Alpha App' })).project;
      const b = (await seedRunningProject({ name: 'Beta App' })).project;
      const body = new URLSearchParams({
        action: 'pause',
        reason: 'Host maintenance',
        confirm: 'yes',
        _csrf: sessions.admin.csrf,
      });
      body.append('projectIds', a._id.toString());
      body.append('projectIds', b._id.toString());
      const res = await fetch(`${baseUrl}/admin/projects/lifecycle/bulk`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          cookie: sessions.admin.cookie,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body,
      });
      const html = await res.text();
      assert.deepEqual([html.includes('Alpha App'), html.includes('Beta App')], [true, true]);
    });

    it('lets an administrator pause a single project', async () => {
      const { project } = await seedRunningProject();
      await post(sessions.admin, `/admin/projects/${project._id}/lifecycle/pause`, {
        reason: 'Abuse report',
      });
      const fresh = await Project.findById(project._id).lean();
      assert.equal(fresh.lifecycle.desiredState, 'PAUSED');
    });

    it('shows the lifecycle counts on the projects page', async () => {
      await seedPausedProject();
      const res = await fetch(`${baseUrl}/admin/projects`, {
        headers: { cookie: sessions.admin.cookie },
      });
      assert.match(await res.text(), /Operations in progress/);
    });

    it('filters the projects page to paused projects', async () => {
      await seedRunningProject({ name: 'Running One' });
      await seedPausedProject({ name: 'Paused One' });
      const res = await fetch(`${baseUrl}/admin/projects?lifecycle=PAUSED`, {
        headers: { cookie: sessions.admin.cookie },
      });
      assert.equal((await res.text()).includes('Running One'), false);
    });
  });
  describe('platform deployment freeze', () => {
    it('lets a Super Admin freeze every deployment', async () => {
      await post(sessions.superAdmin, '/admin/server/deployments/freeze', { reason: 'Incident' });
      const setting = await PlatformSetting.findOne({ key: 'deploymentFreeze' }).lean();
      assert.equal(setting.value.enabled, true);
    });

    it('refuses a platform freeze from a plain administrator', async () => {
      const res = await post(sessions.admin, '/admin/server/deployments/freeze', {});
      assert.equal(res.status, 403);
    });

    it('shows the freeze state on the server page', async () => {
      const res = await fetch(`${baseUrl}/admin/server`, {
        headers: { cookie: sessions.superAdmin.cookie },
      });
      assert.match(await res.text(), /Platform Deployment Freeze/);
    });
  });
});
