import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = new URL('../../infrastructure/nginx/install-telemetry.sh', import.meta.url).pathname;

// Runs the installer against a temp conf path with stub nginx and systemctl
// binaries, so nothing on the host is read or reloaded.
function run({ args = [], env = '', nginxExit = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hd-telemetry-install-'));
  const nginx = join(dir, 'nginx');
  const systemctl = join(dir, 'systemctl');
  const reloads = join(dir, 'reloads');
  writeFileSync(nginx, `#!/bin/sh\nexit ${nginxExit}\n`);
  writeFileSync(systemctl, `#!/bin/sh\necho "$@" >> ${reloads}\n`);
  chmodSync(nginx, 0o755);
  chmodSync(systemctl, 0o755);
  const envFile = join(dir, 'env');
  writeFileSync(envFile, env);
  const conf = join(dir, 'telemetry.conf');
  const result = spawnSync('bash', [SCRIPT, ...(args.length ? args : [envFile])], {
    env: {
      ...process.env,
      NGINX_BINARY: nginx,
      SYSTEMCTL_BINARY: systemctl,
      HELLODEPLOY_TELEMETRY_CONF: conf,
    },
    encoding: 'utf8',
  });
  const output = {
    status: result.status,
    conf: existsSync(conf) ? readFileSync(conf, 'utf8') : null,
    reloaded: existsSync(reloads),
  };
  rmSync(dir, { recursive: true, force: true });
  return output;
}

test('the installed conf uses the port from the env file', () => {
  const { conf } = run({ env: 'OBSERVABILITY_TRAFFIC_PORT=6001\n' });
  assert.match(conf, /syslog:server=127\.0\.0\.1:6001,/);
});

test('an invalid port is refused before anything is written', () => {
  const { status, conf } = run({ env: 'OBSERVABILITY_TRAFFIC_PORT=80\n' });
  assert.deepEqual([status, conf], [1, null]);
});

test('a conf that fails nginx -t is removed and nginx is not reloaded', () => {
  const { status, conf, reloaded } = run({ nginxExit: 1 });
  assert.deepEqual([status, conf, reloaded], [1, null, false]);
});

test('the installed conf logs no request path, query or referrer', () => {
  const { conf } = run();
  assert.equal(
    /\$request_uri|\$uri|\$args|\$query_string|\$http_referer|\$http_cookie/.test(conf),
    false,
  );
});
