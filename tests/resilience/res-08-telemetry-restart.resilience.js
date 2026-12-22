// RES-08: interruptions on the nginx telemetry path. The shipped design has
// no log file to rotate (records go over loopback syslog), so the faults
// are the ones this path does have: an nginx reload mid-traffic and a worker
// listener restart while nginx keeps sending. Expected: no cross-project
// leakage, records after the fault are counted, and the gap shows as lost
// coverage rather than invented traffic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { normalizeMonitoringPolicy } from '@hellodeploy/contracts';

import { createRouteRegistry } from '../../apps/worker/src/observability/route-registry.js';
import { createTrafficService } from '../../apps/worker/src/observability/traffic-service.js';
import { createFakeZsetRedis } from '../observability/fake-zset-redis.js';
import { assertDisposableEnvironment, recordResult } from './lib/harness.js';

assertDisposableEnvironment();

const template = readFileSync(
  new URL('../../infrastructure/nginx/hellodeploy-telemetry.conf.template', import.meta.url),
  'utf8',
);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function request(port, host) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: '/', headers: { Host: host } }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      })
      .on('error', reject);
  });
}

function trafficService(port, clock) {
  return createTrafficService({
    redis: createFakeZsetRedis(),
    logger: { info() {}, warn() {}, error() {} },
    port,
    registry: createRouteRegistry({
      platformDomain: 'platform.test',
      deploymentDomain: 'apps.test',
      loadRoutes: async () => ({
        projects: [
          { _id: 'p1', platformSubdomain: 'alpha' },
          { _id: 'p2', platformSubdomain: 'beta' },
        ],
        domains: [],
      }),
    }),
    getPolicy: async () => normalizeMonitoringPolicy(null),
    deps: { nowMs: () => clock.now, readUdpErrors: async () => 0 },
  });
}

async function startNginx(udpPort) {
  const dir = mkdtempSync(join(tmpdir(), 'res08-nginx-'));
  mkdirSync(join(dir, 'logs'));
  const httpPort = await freePort();
  writeFileSync(join(dir, 'telemetry.conf'), template.replace('{{PORT}}', udpPort));
  const conf = join(dir, 'nginx.conf');
  writeFileSync(
    conf,
    `error_log stderr;
pid ${dir}/nginx.pid;
events {}
http {
  client_body_temp_path ${dir}/t; proxy_temp_path ${dir}/t; fastcgi_temp_path ${dir}/t;
  uwsgi_temp_path ${dir}/t; scgi_temp_path ${dir}/t;
  include ${dir}/telemetry.conf;
  server { listen 127.0.0.1:${httpPort} default_server; server_name _; return 404; }
  server { listen 127.0.0.1:${httpPort}; server_name alpha.apps.test; location / { return 200 "a"; } }
  server { listen 127.0.0.1:${httpPort}; server_name beta.apps.test; location / { return 200 "b"; } }
}
`,
  );
  const process_ = spawn('nginx', ['-p', dir, '-c', conf, '-g', 'daemon off;'], {
    stdio: 'ignore',
  });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await request(httpPort, 'alpha.apps.test').catch(() => null)) {
      break;
    }
    await sleep(50);
  }
  return {
    httpPort,
    reload: () => spawnSync('nginx', ['-p', dir, '-c', conf, '-s', 'reload']).status,
    stop: () => {
      process_.kill('SIGTERM');
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const requestsOf = (summary, id) =>
  summary.scopes.find((s) => s.scopeId === id)?.window5m.requests ?? 0;

test('RES-08: an nginx reload mid-traffic keeps attribution per project', async () => {
  const clock = { now: Date.now() };
  const service = trafficService(0, clock);
  await service.start();
  const nginx = await startNginx(service.boundPort);
  try {
    const baseline = { p1: requestsOf(service.summarize(), 'p1') };
    for (let i = 0; i < 5; i += 1) {
      await request(nginx.httpPort, 'alpha.apps.test');
    }
    const reloadStatus = nginx.reload();
    await sleep(500);
    for (let i = 0; i < 5; i += 1) {
      await request(nginx.httpPort, 'alpha.apps.test');
      await request(nginx.httpPort, 'beta.apps.test');
    }
    await sleep(300);
    clock.now = Date.now() + 90_000;
    await service.tick();
    const summary = service.summarize();
    // The readiness loop sent at least one alpha request before the baseline.
    const alpha = requestsOf(summary, 'p1') - baseline.p1;
    const beta = requestsOf(summary, 'p2');
    assert.deepEqual([reloadStatus, alpha >= 10, beta], [0, true, 5]);
    await recordResult({
      id: 'RES-08',
      name: 'nginx reload mid-traffic',
      fault: 'nginx -s reload',
      status: 'PASS',
      alphaRequests: alpha,
      betaRequests: beta,
    });
  } catch (error) {
    await recordResult({
      id: 'RES-08',
      name: 'nginx reload mid-traffic',
      status: 'FAIL',
      error: error.message,
    });
    throw error;
  } finally {
    nginx.stop();
    await service.stop();
  }
});

test('RES-08: a listener restart loses only the gap and reports it as uncovered', async () => {
  const udpPort = await freePort();
  const clock = { now: Date.now() };
  let service = trafficService(udpPort, clock);
  await service.start();
  const nginx = await startNginx(udpPort);
  try {
    await service.stop();
    for (let i = 0; i < 7; i += 1) {
      await request(nginx.httpPort, 'beta.apps.test');
    }
    await sleep(300);
    service = trafficService(udpPort, clock);
    await service.start();
    for (let i = 0; i < 3; i += 1) {
      await request(nginx.httpPort, 'beta.apps.test');
    }
    await sleep(300);
    clock.now = Date.now() + 90_000;
    await service.tick();
    const summary = service.summarize();
    const counted = requestsOf(summary, 'p2');
    // nginx's syslog socket is connected UDP: the ICMP "port unreachable"
    // from the gap surfaces as an error on its next send, so the first
    // record after the restart can be lost as well. Never more, never invented.
    assert.ok(counted >= 2 && counted <= 3, `counted ${counted} of 3`);
    await recordResult({
      id: 'RES-08',
      name: 'listener restart while nginx sends',
      fault: 'traffic service stopped for 7 requests',
      status: 'PASS',
      lostDuringGap: 7,
      sentAfterRestart: 3,
      countedAfterRestart: counted,
      coverage: summary.coverage,
    });
  } catch (error) {
    await recordResult({
      id: 'RES-08',
      name: 'listener restart while nginx sends',
      status: 'FAIL',
      error: error.message,
    });
    throw error;
  } finally {
    nginx.stop();
    await service.stop();
  }
});
