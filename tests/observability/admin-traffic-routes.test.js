import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

process.env.SESSION_SECRET = ['observability', 'route', 'test', 'session'].join('-');
process.env.PLATFORM_DOMAIN = 'example.test';

const { startTestDb, stopTestDb } = await import('../helpers/worker-db.js');
const { AuditEvent, PlatformSetting, User } = await import('@hellodeploy/database');
const { MONITORING_POLICY_DEFAULTS, PlatformRole, UserStatus } =
  await import('@hellodeploy/contracts');
const { configureAuditService } = await import('@hellodeploy/observability');
const { hashPassword } = await import('@hellodeploy/auth');
const { createApp } = await import('../../apps/web/src/app.js');
const { clearMonitoringPolicyCache } =
  await import('../../apps/web/src/services/admin-ops/monitoring-policy.service.js');

const PASSWORD = 'correct-horse-battery-staple';
const P1 = '64b000000000000000000001';
const figures = (overrides = {}) => ({
  requests: 120,
  rps: 2,
  peakRps: 7,
  error4xxPercent: 1,
  error5xxPercent: 0.5,
  p95Ms: 180,
  bytesOutPerSecond: 5000,
  quality: 'complete',
  ...overrides,
});

function snapshotWith(traffic) {
  return async () => ({
    snapshot: {
      schema: 1,
      collectedAt: new Date().toISOString(),
      intervals: { resourceSeconds: 15 },
      metrics: [],
      apps: [{ projectId: P1, slug: 'alpha-shop', health: 'healthy', cpuPercentOfHost: 1.5 }],
      traffic,
    },
    freshness: 'fresh',
    ageSeconds: 0,
    reason: null,
  });
}

const liveTraffic = {
  enabled: true,
  paused: false,
  listening: true,
  latestMinute: { startedAt: new Date().toISOString(), coveredSeconds: 60, quality: 'complete' },
  coverage: { malformed: 0, rejected: {}, hostUdpReceiveErrors: 0, liveStore: true },
  scopes: [
    {
      scopeId: P1,
      lastMinute: figures(),
      window5m: figures({ requests: 600 }),
      visitors: { visitors: 42, quality: 'complete' },
    },
  ],
};

const chartPayload = JSON.stringify({
  kind: 'traffic',
  pointSeconds: 60,
  generatedAt: new Date().toISOString(),
  points: [
    { t: new Date(Date.now() - 120_000).toISOString(), rps: 1, peakRps: 2, p95Ms: 90 },
    { t: new Date(Date.now() - 60_000).toISOString(), gap: true },
  ],
});

function policyForm(revision, fields = {}) {
  const d = MONITORING_POLICY_DEFAULTS;
  const form = new URLSearchParams({
    revision: String(revision),
    memoryPressureCritical: String(d.memoryPressureCritical),
    'probes.failuresBeforeUnhealthy': '3',
    'probes.successesBeforeHealthy': '2',
  });
  for (const [key, value] of Object.entries(d.intervals)) {
    form.set(`intervals.${key}`, String(value));
  }
  for (const [rule, values] of Object.entries(d.thresholds)) {
    for (const [part, value] of Object.entries(values)) {
      form.set(`thresholds.${rule}.${part}`, String(value));
    }
  }
  for (const [key, value] of Object.entries(d.retention)) {
    form.set(`retention.${key}`, String(value));
  }
  for (const [key, value] of Object.entries(d.capacity)) {
    form.set(`capacity.${key}`, String(value));
  }
  for (const [key, value] of Object.entries(d.collectors)) {
    form.set(`collectors.${key}`, String(value));
  }
  const o = {
    'observability.retention.minuteDays': '7',
    'observability.retention.hourDays': '90',
    'observability.retention.dayDays': '365',
    'observability.retention.reportDays': '365',
    'observability.thresholds.errorRate.warning': '1',
    'observability.thresholds.errorRate.critical': '5',
    'observability.thresholds.errorRate.clear': '0.5',
    'observability.thresholds.errorRate.sustainSeconds': '300',
    'observability.thresholds.latencyP95.warning': '500',
    'observability.thresholds.latencyP95.critical': '1000',
    'observability.thresholds.latencyP95.clear': '400',
    'observability.thresholds.latencyP95.sustainSeconds': '300',
    'observability.thresholds.minRequests': '100',
    'observability.visitorCap': '20000',
    ...fields,
  };
  for (const [key, value] of Object.entries(o)) {
    form.set(key, value);
  }
  return form;
}

describe('admin traffic views', () => {
  const servers = [];
  const sessions = {};

  async function start(deps) {
    const app = createApp({ readinessCheck: async () => ({ ready: true }), adminOps: { deps } });
    const server = app.listen(0);
    servers.push({ server, app });
    return `http://127.0.0.1:${server.address().port}`;
  }

  async function signIn(baseUrl, email) {
    const page = await fetch(`${baseUrl}/auth/sign-in`);
    const cookie = page.headers.get('set-cookie').split(';')[0];
    const csrf = /<meta name="csrf-token" content="([^"]+)"/.exec(await page.text())[1];
    const res = await fetch(`${baseUrl}/auth/sign-in`, {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: csrf, email, password: PASSWORD }),
    });
    const sessionCookie = (res.headers.get('set-cookie') ?? cookie).split(';')[0];
    const settings = await fetch(`${baseUrl}/admin/overview/settings`, {
      headers: { cookie: sessionCookie },
    });
    const html = await settings.text();
    return {
      cookie: sessionCookie,
      csrf: /<meta name="csrf-token" content="([^"]+)"/.exec(html)?.[1] ?? csrf,
    };
  }

  const fakeRedis = (values) => ({ status: 'ready', get: async (key) => values[key] ?? null });
  const overviewDeps = {
    getAdminOverview: async () => ({ recentActivity: [] }),
    collectServerStats: async () => null,
    getRawSamples: async () => [],
    getDeploymentActivity: async () => ({ active: [], recent: [], unresolvedFailures: [] }),
    listOpenIncidents: async () => [],
    listRecentlyResolved: async () => [],
    getHistory: async () => null,
    getPendingClosures: async () => [],
    builderControlEnabled: false,
  };

  let live;
  let off;

  before(async () => {
    await startTestDb();
    configureAuditService(AuditEvent);
    const base = {
      lastName: 'Admin',
      passwordHash: await hashPassword(PASSWORD),
      status: UserStatus.ACTIVE,
      emailVerifiedAt: new Date(),
    };
    await User.create([
      {
        ...base,
        firstName: 'S',
        email: 'super@example.test',
        platformRole: PlatformRole.SUPER_ADMIN,
      },
      { ...base, firstName: 'U', email: 'user@example.test', platformRole: PlatformRole.USER },
    ]);
    live = await start({
      ...overviewDeps,
      getMonitoringSnapshot: snapshotWith(liveTraffic),
      trafficHistory: {
        redis: fakeRedis({ [`obs:v1:chart:traffic:${P1}:24h`]: chartPayload }),
        findProject: async () => ({ slug: 'alpha-shop' }),
      },
    });
    off = await start({
      ...overviewDeps,
      getMonitoringSnapshot: snapshotWith({ enabled: false, reason: 'Traffic telemetry is off' }),
      trafficHistory: { redis: fakeRedis({}), findProject: async () => null },
    });
    sessions.superAdmin = await signIn(live, 'super@example.test');
    sessions.user = await signIn(live, 'user@example.test');
  });

  after(async () => {
    for (const { server, app } of servers) {
      server.close();
      await app.locals.drainSessionWrites?.();
    }
    await stopTestDb();
  });

  const get = (baseUrl, path, who = sessions.superAdmin) =>
    fetch(`${baseUrl}${path}`, { headers: { cookie: who.cookie }, redirect: 'manual' });

  it('refuses the traffic detail to a non-administrator', async () => {
    const res = await get(live, `/admin/overview/traffic/${P1}`, sessions.user);
    assert.equal(res.status, 403);
  });

  it('rejects a traffic scope that is neither a project id nor a known scope', async () => {
    const res = await get(live, '/admin/overview/traffic/..%2F..%2Fetc');
    assert.equal(res.status, 400);
  });

  it('rejects an inherited object key as a traffic scope', async () => {
    const res = await get(live, '/admin/overview/traffic/constructor');
    assert.equal(res.status, 400);
  });

  it('rejects a range outside the allowlist', async () => {
    const res = await get(live, `/admin/overview/traffic/${P1}?range=10y`);
    assert.equal(res.status, 400);
  });

  it('renders project history charts from the materialized series', async () => {
    const html = await (await get(live, `/admin/overview/traffic/${P1}`)).text();
    assert.equal(
      html.includes('Request rate') && html.includes('without telemetry coverage'),
      true,
    );
  });

  it('says history is not available instead of drawing empty charts', async () => {
    const html = await (
      await get(off, `/admin/overview/traffic/${P1}`, await signIn(off, 'super@example.test'))
    ).text();
    assert.match(html, /No history yet for this range/);
  });

  it('shows per-project traffic in the live panel', async () => {
    const body = await (await get(live, '/admin/overview/live?panels=traffic')).json();
    assert.equal(
      body.panels.traffic.includes('alpha-shop') && body.panels.traffic.includes('>42<'),
      true,
    );
  });

  it('labels traffic unavailable when telemetry is off', async () => {
    const who = await signIn(off, 'super@example.test');
    const body = await (await get(off, '/admin/overview/live?panels=traffic', who)).json();
    assert.match(body.panels.traffic, /Traffic is Unavailable: Traffic telemetry is off/);
  });

  async function savePolicy(fields) {
    await PlatformSetting.deleteMany({ key: 'monitoringPolicy' });
    clearMonitoringPolicyCache();
    const form = policyForm(0, fields);
    form.set('_csrf', sessions.superAdmin.csrf);
    return fetch(`${live}/admin/overview/settings/platform`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        cookie: sessions.superAdmin.cookie,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: form,
    });
  }

  it('refuses a shorter traffic retention without confirmation', async () => {
    const res = await savePolicy({ 'observability.retention.dayDays': '180' });
    assert.deepEqual(
      [res.status, await PlatformSetting.countDocuments({ key: 'monitoringPolicy' })],
      [422, 0],
    );
  });

  it('saves and audits a confirmed shorter traffic retention', async () => {
    await savePolicy({
      'observability.retention.dayDays': '180',
      'observability.confirmShorterRetention': 'on',
    });
    const event = await AuditEvent.findOne({
      action: 'admin.monitoring_policy_updated',
      outcome: 'SUCCESS',
    })
      .sort({ createdAt: -1 })
      .lean();
    assert.deepEqual(event.metadata.changes['observability.retention.dayDays'], {
      from: 365,
      to: 180,
    });
  });

  it('refuses a policy post without a CSRF token', async () => {
    const form = policyForm(0);
    const res = await fetch(`${live}/admin/overview/settings/platform`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        cookie: sessions.superAdmin.cookie,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: form,
    });
    assert.equal(res.status, 403);
  });
});
