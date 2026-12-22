import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { isDisposableRunner } from '../../../scripts/perf/lib/guard.js';

/**
 * Shared guard and helpers for the resilience scenarios (ORF spec 10).
 * They run only in the resilience workflow on a GitHub-hosted runner, with
 * disposable services; anywhere else the guard throws before any fault.
 */

const PRODUCTION_SECRETS = [
  'HELLODEPLOY_MASTER_KEY',
  'GITHUB_WEBHOOK_SECRET',
  'GITHUB_APP_PRIVATE_KEY',
  'CLOUDFLARE_API_TOKEN',
  'SMTP_PASSWORD',
  'TURNSTILE_SECRET_KEY',
];

export const TOXIPROXY_API = 'http://127.0.0.1:8474';
export const PROXIED = Object.freeze({
  redis: { listen: 26379, upstream: 'redis:6379' },
  mongo: { listen: 27018, upstream: 'mongo:27017' },
});

export class UnsafeEnvironmentError extends Error {
  constructor(reason) {
    super(`Resilience tests refused: ${reason}`);
    this.code = 'UNSAFE_RESILIENCE_ENVIRONMENT';
  }
}

/** Throws unless this is the disposable CI environment the scenarios were written for. */
export function assertDisposableEnvironment(env = process.env) {
  if (env.RESILIENCE_ENVIRONMENT !== 'disposable-ci') {
    throw new UnsafeEnvironmentError('RESILIENCE_ENVIRONMENT is not disposable-ci');
  }
  if (!isDisposableRunner(env)) {
    throw new UnsafeEnvironmentError('not a GitHub-hosted runner');
  }
  const present = PRODUCTION_SECRETS.filter((name) => env[name]);
  if (present.length > 0) {
    throw new UnsafeEnvironmentError(`production credentials are set (${present.join(', ')})`);
  }
  if (/mongodb\+srv|mongodb\.net/i.test(env.MONGODB_URI ?? '')) {
    throw new UnsafeEnvironmentError('MONGODB_URI points at a hosted cluster');
  }
}

/** Minimal Toxiproxy HTTP client, bound to the runner's loopback. */
export function createToxiproxy(api = TOXIPROXY_API) {
  const call = async (method, path, body) => {
    const res = await fetch(`${api}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok && res.status !== 404) {
      throw new Error(`toxiproxy ${method} ${path}: ${res.status} ${await res.text()}`);
    }
    return res.status === 204 ? null : res.json().catch(() => null);
  };
  return {
    async ensureProxy(name) {
      const spec = PROXIED[name];
      await call('DELETE', `/proxies/${name}`);
      return call('POST', '/proxies', {
        name,
        listen: `0.0.0.0:${spec.listen}`,
        upstream: spec.upstream,
        enabled: true,
      });
    },
    addToxic(proxy, toxic) {
      return call('POST', `/proxies/${proxy}/toxics`, toxic);
    },
    setEnabled(proxy, enabled) {
      return call('POST', `/proxies/${proxy}`, { enabled });
    },
    /** Removes every toxic and re-enables every proxy. */
    reset() {
      return call('POST', '/reset');
    },
    async toxicCount(proxy) {
      return ((await call('GET', `/proxies/${proxy}/toxics`)) ?? []).length;
    },
  };
}

/** Milliseconds until `probe` resolves truthy, polling; throws past `timeoutMs`. */
export async function timeUntil(probe, { timeoutMs = 120_000, intervalMs = 250 } = {}) {
  const started = Date.now();
  for (;;) {
    if (await probe().catch(() => false)) {
      return Date.now() - started;
    }
    if (Date.now() - started > timeoutMs) {
      throw new Error(`not recovered within ${timeoutMs} ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/** Appends one scenario result to the run's JSON-lines evidence file. */
export async function recordResult(result) {
  const dir = process.env.RESILIENCE_REPORT_DIR ?? 'resilience-report';
  await mkdir(dir, { recursive: true });
  const line = {
    ...result,
    commit: process.env.GITHUB_SHA ?? null,
    at: new Date().toISOString(),
  };
  await appendFile(join(dir, 'results.jsonl'), `${JSON.stringify(line)}\n`);
}
