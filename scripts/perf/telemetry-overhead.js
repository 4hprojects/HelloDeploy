#!/usr/bin/env node
/**
 * Telemetry overhead benchmark (AC-16), for a disposable GitHub-hosted
 * runner only: it sends local load, so it refuses to run anywhere else
 * (this project's own host is also its production host).
 *
 * 1. A private nginx serves a fixed 200 response at a fixed arrival rate,
 *    once without and once with the shipped telemetry include.
 * 2. With telemetry on, the worker's traffic service runs in its own process
 *    and its CPU time and resident memory are read from /proc.
 *
 * Results are co-located on one runner: they compare the two nginx
 * configurations and size the ingest process, nothing more. Output: one
 * JSON document on stdout. Requires nginx, Redis (REDIS_URL), Linux /proc.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

import { isDisposableRunner } from './lib/guard.js';

const RATE = Number(process.env.OVERHEAD_RATE ?? 200);
const SECONDS = Number(process.env.OVERHEAD_SECONDS ?? 60);
const TICKS_PER_SECOND = Number(spawnSync('getconf', ['CLK_TCK']).stdout) || 100;

if (!isDisposableRunner() || !process.env.REDIS_URL) {
  console.error('[overhead] refused: runs only on a GitHub-hosted runner with REDIS_URL set');
  process.exit(2);
}

const template = readFileSync(
  new URL('../../infrastructure/nginx/hellodeploy-telemetry.conf.template', import.meta.url),
  'utf8',
);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const results = { rate: RATE, seconds: SECONDS, colocated: true };
results.withoutTelemetry = await runNginx(null);
const ingest = await startIngest();
results.ingestIdle = await sampleProcess(ingest.child.pid, 10);
results.withTelemetry = await runNginx(ingest.port, ingest.child.pid);
results.ingestAfter = await sampleProcess(ingest.child.pid, 1);
ingest.child.kill('SIGTERM');
results.ingestCoverage = await ingest.final;
results.delta = {
  p95Ms: round(results.withTelemetry.p95Ms - results.withoutTelemetry.p95Ms),
  p50Ms: round(results.withTelemetry.p50Ms - results.withoutTelemetry.p50Ms),
  ingestRssIncreaseMiB: round(
    (results.withTelemetry.ingest.maxRssBytes - results.ingestIdle.maxRssBytes) / 1048576,
  ),
  ingestCpuPercentOfOneCore: results.withTelemetry.ingest.cpuPercentOfOneCore,
};
results.budget = {
  rssIncreaseMiB: 64,
  cpuPercentOfOneCore: 5,
  withinBudget:
    results.delta.ingestRssIncreaseMiB <= 64 && results.delta.ingestCpuPercentOfOneCore <= 5,
};
// Without this the "with telemetry" run could silently measure nothing.
const received = results.ingestCoverage?.received ?? 0;
results.valid = received >= results.withTelemetry.requests * 0.95;
results.telemetryReceived = received;
console.log(JSON.stringify(results, null, 2));
if (!results.valid) {
  console.error(
    `[overhead] invalid: ingest received ${received} of ${results.withTelemetry.requests}`,
  );
  process.exitCode = 1;
}

async function runNginx(udpPort, ingestPid = null) {
  const dir = mkdtempSync(join(tmpdir(), 'overhead-nginx-'));
  mkdirSync(join(dir, 'logs'));
  const port = await freePort();
  const include = udpPort ? `include ${dir}/telemetry.conf;` : '';
  if (udpPort) {
    writeFileSync(join(dir, 'telemetry.conf'), template.replace('{{PORT}}', udpPort));
  }
  writeFileSync(
    join(dir, 'nginx.conf'),
    `error_log stderr;
pid ${dir}/nginx.pid;
worker_processes 1;
events {}
http {
  access_log ${dir}/logs/access.log;
  client_body_temp_path ${dir}/t; proxy_temp_path ${dir}/t; fastcgi_temp_path ${dir}/t;
  uwsgi_temp_path ${dir}/t; scgi_temp_path ${dir}/t;
  ${include}
  server { listen 127.0.0.1:${port}; server_name bench.apps.test; location / { return 200 "ok"; } }
}
`,
  );
  const nginx = spawn('nginx', ['-p', dir, '-c', join(dir, 'nginx.conf'), '-g', 'daemon off;'], {
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  try {
    let isReady = false;
    for (let i = 0; i < 100 && !isReady; i += 1) {
      isReady = await get(port).then(
        () => true,
        () => false,
      );
      if (!isReady) {
        await sleep(50);
      }
    }
    if (!isReady) {
      throw new Error('private nginx did not start');
    }
    const before = ingestPid ? readProc(ingestPid) : null;
    const latencies = await drive(port);
    const after = ingestPid ? readProc(ingestPid) : null;
    const sorted = latencies.sort((a, b) => a - b);
    const pick = (q) => round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]);
    const run = {
      requests: sorted.length,
      errors: latencies.errors,
      p50Ms: pick(0.5),
      p95Ms: pick(0.95),
      p99Ms: pick(0.99),
    };
    if (before && after) {
      const cpuSeconds = (after.ticks - before.ticks) / TICKS_PER_SECOND;
      run.ingest = {
        cpuPercentOfOneCore: round((cpuSeconds / SECONDS) * 100),
        maxRssBytes: Math.max(before.rssBytes, after.rssBytes, ...latencies.rssSamples),
      };
    }
    return run;
  } finally {
    nginx.kill('SIGTERM');
    rmSync(dir, { recursive: true, force: true });
  }

  // Fixed arrival rate: one request every 1000/RATE ms, independent of replies.
  async function drive(targetPort) {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
    const samples = [];
    samples.rssSamples = [];
    const pending = [];
    let errors = 0;
    const total = RATE * SECONDS;
    const started = performance.now();
    for (let i = 0; i < total; i += 1) {
      const due = started + (i * 1000) / RATE;
      const wait = due - performance.now();
      if (wait > 0) {
        await sleep(wait);
      }
      const sent = performance.now();
      pending.push(
        get(targetPort, agent).then(
          () => samples.push(performance.now() - sent),
          () => {
            errors += 1;
          },
        ),
      );
      if (ingestPid && i % RATE === 0) {
        samples.rssSamples.push(readProc(ingestPid).rssBytes);
      }
    }
    await Promise.allSettled(pending);
    agent.destroy();
    samples.errors = errors;
    return samples;
  }
}

function get(port, agent) {
  return new Promise((resolve, reject) => {
    http
      .get(
        {
          host: '127.0.0.1',
          port,
          path: '/',
          agent,
          headers: {
            Host: 'bench.apps.test',
            'CF-Connecting-IP': `198.51.100.${Math.floor(Math.random() * 200)}`,
            'User-Agent': 'Mozilla/5.0 bench',
          },
        },
        (res) => {
          res.resume();
          res.on('end', resolve);
        },
      )
      .on('error', reject);
  });
}

async function startIngest() {
  const child = spawn(
    process.execPath,
    [new URL('./lib/ingest-child.js', import.meta.url).pathname],
    {
      env: { PATH: process.env.PATH, REDIS_URL: process.env.REDIS_URL, NODE_ENV: 'production' },
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  );
  const lines = createInterface({ input: child.stdout });
  const iterator = lines[Symbol.asyncIterator]();
  const { port } = JSON.parse((await iterator.next()).value);
  const final = iterator.next().then((line) => JSON.parse(line.value ?? '{}').coverage ?? null);
  return { child, port, final };
}

async function sampleProcess(pid, seconds) {
  const before = readProc(pid);
  await sleep(seconds * 1000);
  const after = readProc(pid);
  return {
    cpuPercentOfOneCore: round(((after.ticks - before.ticks) / TICKS_PER_SECOND / seconds) * 100),
    maxRssBytes: Math.max(before.rssBytes, after.rssBytes),
  };
}

function readProc(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const status = readFileSync(`/proc/${pid}/status`, 'utf8');
  const rssKb = Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0);
  return { ticks: Number(fields[11]) + Number(fields[12]), rssBytes: rssKb * 1024 };
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function round(value) {
  return Math.round(value * 100) / 100;
}
