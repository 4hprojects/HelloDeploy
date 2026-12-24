import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { describe, it } from 'node:test';

const validator = new URL('../../scripts/validate-config.js', import.meta.url).pathname;
const baseEnv = {
  ...process.env,
  NODE_ENV: 'production',
  REDIS_URL: '',
  NGINX_ENABLED: 'true',
  SESSION_SECRET: 's'.repeat(64),
  PLATFORM_DOMAIN: 'hellodeploy.example.test',
  DEPLOYMENT_DOMAIN: 'apps.hellodeploy.example.test',
  PLATFORM_SUBDOMAIN_SUFFIX: '.apps.hellodeploy.example.test',
  MONGODB_URI: 'mongodb://127.0.0.1:27017/hellodeploy-test',
  HELLODEPLOY_MASTER_KEY: Buffer.alloc(32, 7).toString('base64'),
  GITHUB_APP_ID: '',
  GITHUB_APP_NAME: '',
  GITHUB_APP_PRIVATE_KEY_PATH: '',
  GITHUB_APP_PRIVATE_KEY: '',
  GITHUB_WEBHOOK_SECRET: '',
  RESEND_API_KEY: '',
  EMAIL_FROM: '',
  RESEND_WEBHOOK_SECRET: '',
  TURNSTILE_SITE_KEY: '',
  TURNSTILE_SECRET_KEY: '',
  CLOUDFLARE_API_TOKEN: '',
  CLOUDFLARE_ZONE_ID: '',
  CUSTOM_HOSTNAME_TARGET: '',
};

function validateWorker(graceSeconds) {
  return spawnSync(process.execPath, [validator, '--component', 'worker', '--json'], {
    encoding: 'utf8',
    env: { ...baseEnv, CONTAINER_STOP_GRACE_SECONDS: graceSeconds },
  });
}

describe('CONTAINER_STOP_GRACE_SECONDS', () => {
  it('accepts a grace period inside the allowed range', () => {
    const result = validateWorker('60');
    assert.equal(result.status, 0, result.stdout || result.stderr);
  });

  it('refuses zero, which would kill apps without a chance to drain', () => {
    const result = validateWorker('0');
    assert.match(result.stdout, /CONTAINER_STOP_GRACE_SECONDS must be between 1 and 300/);
  });

  it('refuses a grace period longer than five minutes', () => {
    const result = validateWorker('301');
    assert.match(result.stdout, /CONTAINER_STOP_GRACE_SECONDS must be between 1 and 300/);
  });

  it('refuses a value that is not a whole number of seconds', () => {
    const result = validateWorker('30s');
    assert.match(result.stdout, /CONTAINER_STOP_GRACE_SECONDS must be an integer/);
  });
});
