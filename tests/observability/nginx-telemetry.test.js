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
import { createFakeZsetRedis } from './fake-zset-redis.js';

// A private, unprivileged nginx in a temp directory, using the shipped
// telemetry template unchanged; the system nginx is never touched.
const hasNginx = spawnSync('nginx', ['-v']).status === 0;
const template = readFileSync(
  new URL('../../infrastructure/nginx/hellodeploy-telemetry.conf.template', import.meta.url),
  'utf8',
);

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function request(port, { host, path = '/', headers = {} }) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path, headers: { Host: host, ...headers } }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      })
      .on('error', reject);
  });
}

async function runThroughNginx(requests) {
  let now = Date.now();
  const registry = createRouteRegistry({
    platformDomain: 'platform.test',
    deploymentDomain: 'apps.test',
    loadRoutes: async () => ({
      projects: [{ _id: 'p1', platformSubdomain: 'alpha' }],
      domains: [],
    }),
  });
  const service = createTrafficService({
    redis: createFakeZsetRedis(),
    logger: { info() {}, warn() {}, error() {} },
    port: 0,
    registry,
    getPolicy: async () => normalizeMonitoringPolicy(null),
    deps: { nowMs: () => now, readUdpErrors: async () => 0 },
  });
  await service.start();
  const dir = mkdtempSync(join(tmpdir(), 'hd-nginx-'));
  mkdirSync(join(dir, 'logs'));
  const httpPort = await freePort();
  writeFileSync(join(dir, 'telemetry.conf'), template.replace('{{PORT}}', service.boundPort));
  writeFileSync(
    join(dir, 'nginx.conf'),
    `error_log stderr;
pid ${dir}/nginx.pid;
events {}
http {
  client_body_temp_path ${dir}/t; proxy_temp_path ${dir}/t; fastcgi_temp_path ${dir}/t;
  uwsgi_temp_path ${dir}/t; scgi_temp_path ${dir}/t;
  include ${dir}/telemetry.conf;
  server { listen 127.0.0.1:${httpPort} default_server; server_name _; return 404; }
  server { listen 127.0.0.1:${httpPort}; server_name alpha.apps.test; location / { return 200 "ok"; } }
}
`,
  );
  const nginx = spawn('nginx', ['-p', dir, '-c', join(dir, 'nginx.conf'), '-g', 'daemon off;'], {
    stdio: 'ignore',
  });
  try {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const ready = await request(httpPort, { host: 'probe.invalid' }).catch(() => null);
      if (ready) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    for (const spec of requests) {
      await request(httpPort, spec);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
    now += 90_000;
    await service.tick();
    return service.summarize();
  } finally {
    nginx.kill('SIGTERM');
    await service.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

const visitorHeaders = { 'CF-Connecting-IP': '192.0.2.44', 'User-Agent': 'Mozilla/5.0' };

test(
  'nginx telemetry reaches the worker and is attributed by server name',
  { skip: !hasNginx && 'nginx is not installed' },
  async () => {
    const summary = await runThroughNginx([
      { host: 'alpha.apps.test', headers: visitorHeaders },
      { host: 'alpha.apps.test', path: '/secret?token=abc', headers: visitorHeaders },
      { host: 'spoofed.example', headers: visitorHeaders },
    ]);
    const p1 = summary.scopes.find((s) => s.scopeId === 'p1');
    const unknown = summary.scopes.find((s) => s.scopeId === 'unknown');
    // probe requests from the readiness loop also land in unknown
    assert.deepEqual(
      [p1.window5m.requests, p1.visitors.visitors, unknown.window5m.requests >= 1],
      [2, 1, true],
    );
  },
);

test(
  'nothing from the request path or query reaches the telemetry summary',
  { skip: !hasNginx && 'nginx is not installed' },
  async () => {
    const summary = await runThroughNginx([
      { host: 'alpha.apps.test', path: '/secret?token=abc', headers: visitorHeaders },
    ]);
    const text = JSON.stringify(summary);
    assert.equal(text.includes('secret') || text.includes('token=abc'), false);
  },
);
