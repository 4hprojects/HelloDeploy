import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

process.env.SESSION_SECRET = ['lifecycle', 'route', 'test', 'session', 'value'].join('-');
process.env.PLATFORM_DOMAIN = 'example.test';
process.env.LIFECYCLE_CONTROLS_ENABLED = 'true';

const { startTestDb, stopTestDb } = await import('../helpers/worker-db.js');
const { LifecycleOperation, LifecycleSchedule, Project, ProjectMembership, User } =
  await import('@hellodeploy/database');
const { PlatformRole, ProjectRole, UserStatus, DesiredRuntimeState } =
  await import('@hellodeploy/contracts');
const { configureAuditService } = await import('@hellodeploy/observability');
const { hashPassword } = await import('@hellodeploy/auth');
const { createApp } = await import('../../apps/web/src/app.js');
const { env } = await import('../../apps/web/src/config/env.js');
const { seedRunningProject } = await import('../helpers/lifecycle-fixtures.js');

const SIGN_IN_PHRASE = ['correct', 'horse', 'battery', 'staple'].join('-');

describe('project lifecycle routes', () => {
  let server;
  let baseUrl;
  let project;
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
    const html = await home.text();
    return {
      cookie: sessionCookie,
      csrf: /<meta name="csrf-token" content="([^"]+)"/.exec(html)?.[1] ?? csrf,
    };
  }

  function post(who, path, fields = {}, { json = true, csrf = true } = {}) {
    const body = new URLSearchParams(fields);
    if (csrf) {
      body.set('_csrf', who.csrf);
    }
    return fetch(`${baseUrl}${path}`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        cookie: who.cookie,
        'content-type': 'application/x-www-form-urlencoded',
        ...(json ? { accept: 'application/json' } : {}),
      },
      body,
    });
  }

  function get(who, path, { json = true } = {}) {
    return fetch(`${baseUrl}${path}`, {
      redirect: 'manual',
      headers: { cookie: who.cookie, ...(json ? { accept: 'application/json' } : {}) },
    });
  }

  async function pageHtml(who) {
    return (await get(who, '/projects/lifecycle-app', { json: false })).text();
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
      platformRole: PlatformRole.USER,
    };
    const [owner, maintainer, viewer] = await User.create([
      { ...base, firstName: 'Owner', email: 'owner@example.test' },
      { ...base, firstName: 'Maint', email: 'maintainer@example.test' },
      { ...base, firstName: 'View', email: 'viewer@example.test' },
      { ...base, firstName: 'Out', email: 'outsider@example.test' },
    ]);
    ({ project } = await seedRunningProject({ ownerId: owner._id, slug: 'lifecycle-app' }));
    await ProjectMembership.create([
      { projectId: project._id, userId: owner._id, role: ProjectRole.OWNER },
      { projectId: project._id, userId: maintainer._id, role: ProjectRole.MAINTAINER },
      { projectId: project._id, userId: viewer._id, role: ProjectRole.VIEWER },
    ]);
    const app = createApp({ readinessCheck: async () => ({ ready: true }) });
    server = app.listen(0);
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    server.appRef = app;
    for (const name of ['owner', 'maintainer', 'viewer', 'outsider']) {
      sessions[name] = await signIn(`${name}@example.test`);
    }
  });

  after(async () => {
    server.close();
    await server.appRef.locals.drainSessionWrites?.();
    await stopTestDb();
  });

  beforeEach(async () => {
    env.LIFECYCLE_CONTROLS_ENABLED = true;
    await LifecycleOperation.deleteMany({});
    await LifecycleSchedule.deleteMany({});
    await Project.updateOne(
      { _id: project._id },
      {
        $set: {
          'lifecycle.desiredState': DesiredRuntimeState.RUNNING,
          'lifecycle.observedState': null,
          'lifecycle.pendingOperationId': null,
          'lifecycle.version': 0,
          'deploymentFreeze.enabled': false,
        },
      },
    );
  });

  describe('feature flag', () => {
    it('answers 404 for a lifecycle endpoint while the flag is off', async () => {
      env.LIFECYCLE_CONTROLS_ENABLED = false;
      const res = await post(sessions.owner, '/projects/lifecycle-app/lifecycle/pause');
      assert.equal(res.status, 404);
    });

    it('creates no operation while the flag is off', async () => {
      env.LIFECYCLE_CONTROLS_ENABLED = false;
      await post(sessions.owner, '/projects/lifecycle-app/lifecycle/pause');
      assert.equal(await LifecycleOperation.countDocuments(), 0);
    });

    it('leaves the Application card off the project page while the flag is off', async () => {
      env.LIFECYCLE_CONTROLS_ENABLED = false;
      assert.equal((await pageHtml(sessions.owner)).includes('id="application-lifecycle"'), false);
    });
  });

  describe('pause', () => {
    it('accepts an owner pause with 202', async () => {
      const res = await post(sessions.owner, '/projects/lifecycle-app/lifecycle/pause');
      assert.equal(res.status, 202);
    });

    it('returns the accepted operation without internal fields', async () => {
      const res = await post(sessions.owner, '/projects/lifecycle-app/lifecycle/pause');
      const body = await res.json();
      assert.deepEqual(
        [body.operation.action, 'idempotencyKey' in body.operation, 'actorId' in body.operation],
        ['PAUSE', false, false],
      );
    });

    it('refuses a maintainer pause', async () => {
      const res = await post(sessions.maintainer, '/projects/lifecycle-app/lifecycle/pause');
      assert.equal(res.status, 403);
    });

    it('refuses a viewer pause', async () => {
      const res = await post(sessions.viewer, '/projects/lifecycle-app/lifecycle/pause');
      assert.equal(res.status, 403);
    });

    it('refuses a user from outside the project', async () => {
      const res = await post(sessions.outsider, '/projects/lifecycle-app/lifecycle/pause');
      assert.equal(res.status, 403);
    });

    it('refuses a pause without a CSRF token', async () => {
      await post(sessions.owner, '/projects/lifecycle-app/lifecycle/pause', {}, { csrf: false });
      assert.equal(await LifecycleOperation.countDocuments(), 0);
    });

    it('answers a second pause with a 409 conflict code', async () => {
      await post(sessions.owner, '/projects/lifecycle-app/lifecycle/pause');
      const res = await post(sessions.owner, '/projects/lifecycle-app/lifecycle/pause');
      assert.deepEqual([res.status, (await res.json()).error.code], [409, 'OPERATION_CONFLICT']);
    });

    it('redirects a form pause back to the Application card', async () => {
      const res = await post(
        sessions.owner,
        '/projects/lifecycle-app/lifecycle/pause',
        {},
        { json: false },
      );
      assert.equal(res.headers.get('location'), '/projects/lifecycle-app#application-lifecycle');
    });
  });

  describe('restart', () => {
    it('lets a maintainer restart', async () => {
      const res = await post(sessions.maintainer, '/projects/lifecycle-app/lifecycle/restart');
      assert.equal(res.status, 202);
    });

    it('refuses a viewer restart', async () => {
      const res = await post(sessions.viewer, '/projects/lifecycle-app/lifecycle/restart');
      assert.equal(res.status, 403);
    });
  });

  describe('resume', () => {
    it('refuses to resume a running app with an INVALID_STATE code', async () => {
      const res = await post(sessions.owner, '/projects/lifecycle-app/lifecycle/resume');
      assert.equal((await res.json()).error.code, 'INVALID_STATE');
    });
  });

  describe('deployment freeze', () => {
    it('freezes deployments for the owner', async () => {
      await post(sessions.owner, '/projects/lifecycle-app/deployments/freeze', {
        reason: 'Launch week',
      });
      const fresh = await Project.findById(project._id).lean();
      assert.equal(fresh.deploymentFreeze.enabled, true);
    });

    it('sets the expiry from the chosen duration', async () => {
      const startedAt = Date.now();
      await post(sessions.owner, '/projects/lifecycle-app/deployments/freeze', {
        expiresInHours: '24',
      });
      const fresh = await Project.findById(project._id).lean();
      const hours = (fresh.deploymentFreeze.expiresAt.getTime() - startedAt) / 3_600_000;
      assert.equal(Math.round(hours), 24);
    });

    it('refuses a maintainer freeze', async () => {
      const res = await post(sessions.maintainer, '/projects/lifecycle-app/deployments/freeze');
      assert.equal(res.status, 403);
    });
  });

  describe('status and history', () => {
    it('serves the status to a viewer as uncached JSON', async () => {
      const res = await get(sessions.viewer, '/projects/lifecycle-app/lifecycle');
      assert.deepEqual([res.status, res.headers.get('cache-control')], [200, 'no-store']);
    });

    it('tells a viewer that pause is unavailable', async () => {
      const body = await (await get(sessions.viewer, '/projects/lifecycle-app/lifecycle')).json();
      assert.equal(body.actions.pause.allowed, false);
    });

    it('refuses the status to a user from outside the project', async () => {
      const res = await get(sessions.outsider, '/projects/lifecycle-app/lifecycle');
      assert.equal(res.status, 403);
    });

    it('lists the history newest first', async () => {
      await post(sessions.owner, '/projects/lifecycle-app/lifecycle/restart');
      await post(sessions.owner, '/projects/lifecycle-app/deployments/freeze');
      const res = await get(sessions.viewer, '/projects/lifecycle-app/lifecycle/history');
      const body = await res.json();
      assert.deepEqual(
        body.operations.map((op) => op.action),
        ['FREEZE', 'RESTART'],
      );
    });

    it('renders the history page', async () => {
      const res = await get(sessions.viewer, '/projects/lifecycle-app/lifecycle/history', {
        json: false,
      });
      assert.match(await res.text(), /Application history/);
    });

    it('shows the Application card on the project page', async () => {
      assert.equal((await pageHtml(sessions.owner)).includes('id="application-lifecycle"'), true);
    });

    it('offers the owner a resume form while paused', async () => {
      await Project.updateOne(
        { _id: project._id },
        {
          $set: {
            'lifecycle.desiredState': DesiredRuntimeState.PAUSED,
            'lifecycle.observedState': 'PAUSED',
            'lifecycle.pausedAt': new Date(),
          },
        },
      );
      assert.equal((await pageHtml(sessions.owner)).includes('/lifecycle/resume'), true);
    });

    it('marks the card as pending while an operation runs', async () => {
      await post(sessions.owner, '/projects/lifecycle-app/lifecycle/pause');
      assert.match(await pageHtml(sessions.owner), /data-lifecycle-pending="true"/);
    });

    it('records a skipped push on the freeze section', async () => {
      await Project.updateOne(
        { _id: project._id },
        {
          $set: {
            'deploymentFreeze.enabled': true,
            'deploymentFreeze.lastSkipped': {
              commitSha: 'd'.repeat(40),
              branch: 'main',
              at: new Date(),
            },
          },
        },
      );
      assert.match(await pageHtml(sessions.owner), /<code>ddddddd<\/code>/);
    });

    it('shows a viewer no pause button', async () => {
      assert.equal((await pageHtml(sessions.viewer)).includes('/lifecycle/pause'), false);
    });
  });
  describe('schedules', () => {
    const weekly = { action: 'PAUSE', kind: 'RECURRING', timezone: 'UTC', localTime: '22:00' };

    it('saves an owner schedule with 201', async () => {
      const res = await post(sessions.owner, '/projects/lifecycle-app/lifecycle/schedules', {
        ...weekly,
        daysOfWeek: '5',
      });
      assert.equal(res.status, 201);
    });

    it('works out the next run when saving', async () => {
      const res = await post(sessions.owner, '/projects/lifecycle-app/lifecycle/schedules', {
        ...weekly,
        daysOfWeek: '5',
      });
      const { schedule } = await res.json();
      assert.equal(new Date(schedule.nextRunAt).getUTCDay(), 5);
    });

    it('refuses a maintainer schedule', async () => {
      const res = await post(sessions.maintainer, '/projects/lifecycle-app/lifecycle/schedules', {
        ...weekly,
        daysOfWeek: '5',
      });
      assert.equal(res.status, 403);
    });

    it('answers 400 for an invalid timezone', async () => {
      const res = await post(sessions.owner, '/projects/lifecycle-app/lifecycle/schedules', {
        ...weekly,
        timezone: 'Nowhere/Land',
        daysOfWeek: '5',
      });
      assert.equal(res.status, 400);
    });

    it('cancels a one-time schedule when the owner pauses by hand', async () => {
      const created = await post(sessions.owner, '/projects/lifecycle-app/lifecycle/schedules', {
        action: 'PAUSE',
        kind: 'ONE_TIME',
        timezone: 'UTC',
        localTime: '08:00',
        localDate: new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10),
      });
      const { schedule } = await created.json();
      await post(sessions.owner, '/projects/lifecycle-app/lifecycle/pause');
      const fresh = await LifecycleSchedule.findById(schedule.id).lean();
      assert.equal(fresh.enabled, false);
    });

    it('keeps a recurring schedule when the owner pauses by hand', async () => {
      const created = await post(sessions.owner, '/projects/lifecycle-app/lifecycle/schedules', {
        ...weekly,
        daysOfWeek: '5',
      });
      const { schedule } = await created.json();
      await post(sessions.owner, '/projects/lifecycle-app/lifecycle/pause');
      const fresh = await LifecycleSchedule.findById(schedule.id).lean();
      assert.equal(fresh.enabled, true);
    });

    it('removes a schedule', async () => {
      const created = await post(sessions.owner, '/projects/lifecycle-app/lifecycle/schedules', {
        ...weekly,
        daysOfWeek: '5',
      });
      const { schedule } = await created.json();
      await post(
        sessions.owner,
        `/projects/lifecycle-app/lifecycle/schedules/${schedule.id}/delete`,
      );
      assert.equal(await LifecycleSchedule.countDocuments(), 0);
    });

    it("will not remove another project's schedule", async () => {
      const other = await LifecycleSchedule.create({
        projectId: '64b0000000000000000000aa',
        action: 'PAUSE',
        kind: 'RECURRING',
        timezone: 'UTC',
        localTime: '09:00',
        daysOfWeek: [1],
        createdBy: '64b0000000000000000000bb',
      });
      await post(sessions.owner, `/projects/lifecycle-app/lifecycle/schedules/${other._id}/delete`);
      assert.equal(await LifecycleSchedule.countDocuments({ _id: other._id }), 1);
    });

    it('shows the schedule section on the project page', async () => {
      assert.match(await pageHtml(sessions.owner), /id="lifecycle-schedules"/);
    });
  });
});
