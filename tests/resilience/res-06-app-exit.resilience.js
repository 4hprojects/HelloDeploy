// RES-06: a disposable app container exits and is started again. Expected:
// only that project turns Unhealthy, the other stays Healthy, and health
// returns after the configured successes. Containers are created and removed
// here, on the runner only.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { AppHealth, normalizeMonitoringPolicy } from '@hellodeploy/contracts';

import { createProbeTracker, deriveAppHealth } from '../../apps/worker/src/monitoring/probes.js';
import { assertDisposableEnvironment, recordResult, timeUntil } from './lib/harness.js';

assertDisposableEnvironment();

const docker = promisify(execFile).bind(null, 'docker');
const policy = normalizeMonitoringPolicy(null);
const APPS = [
  { projectId: 'res06-p1', name: 'res06-app-one', port: 18081 },
  { projectId: 'res06-p2', name: 'res06-app-two', port: 18082 },
];

before(async () => {
  for (const app of APPS) {
    await docker(['rm', '-f', app.name]).catch(() => {});
    await docker([
      'run',
      '-d',
      '--name',
      app.name,
      '-p',
      `127.0.0.1:${app.port}:80`,
      'nginx:alpine',
    ]);
  }
});

after(async () => {
  for (const app of APPS) {
    await docker(['rm', '-f', app.name]).catch(() => {});
  }
  const { stdout } = await docker([
    'ps',
    '-a',
    '--filter',
    'name=res06-',
    '--format',
    '{{.Names}}',
  ]);
  assert.equal(stdout.trim(), '', 'disposable containers left behind');
});

async function inspect(name) {
  const { stdout } = await docker(['inspect', '-f', '{{json .State}}', name]);
  const state = JSON.parse(stdout);
  return {
    running: state.Running,
    restarting: state.Restarting,
    status: state.Status,
    oomKilled: state.OOMKilled,
    startedAt: state.StartedAt,
  };
}

async function healthOf(tracker) {
  await tracker.run(APPS.map((a) => ({ projectId: a.projectId, port: a.port, path: '/' })));
  const result = {};
  for (const app of APPS) {
    result[app.projectId] = deriveAppHealth({
      project: { activeDeploymentId: 'd1', status: 'ACTIVE' },
      container: await inspect(app.name),
      probe: tracker.get(app.projectId),
      policy,
      probesEnabled: true,
      nowMs: Date.now() + 120_000,
    }).status;
  }
  return result;
}

test('RES-06: an exited app is Unhealthy alone and recovers after restart', async () => {
  try {
    const tracker = createProbeTracker();
    await timeUntil(async () => (await healthOf(tracker))['res06-p1'] === AppHealth.HEALTHY, {
      timeoutMs: 60_000,
    });
    await docker(['kill', APPS[0].name]);
    const down = await healthOf(tracker);
    assert.deepEqual(down, { 'res06-p1': AppHealth.UNHEALTHY, 'res06-p2': AppHealth.HEALTHY });
    await docker(['start', APPS[0].name]);
    const recoveryMs = await timeUntil(
      async () => (await healthOf(tracker))['res06-p1'] === AppHealth.HEALTHY,
    );
    await recordResult({
      id: 'RES-06',
      name: 'container exit and restart',
      fault: 'docker kill, then docker start',
      status: 'PASS',
      whileDown: down,
      recoveryMs,
      successesBeforeHealthy: policy.probes.successesBeforeHealthy,
    });
  } catch (error) {
    await recordResult({
      id: 'RES-06',
      name: 'container exit and restart',
      status: 'FAIL',
      error: error.message,
    });
    throw error;
  }
});
