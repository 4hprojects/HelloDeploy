import { spawn } from 'node:child_process';
import { constants as fsConstants, promises as fs } from 'node:fs';
import { join, basename } from 'node:path';
import { logger, writeAuditEvent } from '@hellodeploy/observability';
import { AuditOutcome } from '@hellodeploy/contracts';
import { isValidSubdomainLabel } from './reserved-subdomains.js';

// ─── Internal helpers ─────────────────────────────────────────────────────────

function runCommand(binary, args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    proc.stdout.on('data', (d) => out.push(d));
    proc.stderr.on('data', (d) => err.push(d));
    proc.on('close', (code) => {
      const stdout = Buffer.concat(out).toString('utf8').trim();
      const stderr = Buffer.concat(err).toString('utf8').trim();
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(`${binary} ${args[0]} failed (exit ${code}): ${stderr.slice(0, 500)}`));
      }
    });
    proc.on('error', (e) => reject(new Error(`Failed to spawn ${binary}: ${e.message}`)));
  });
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Guard against path traversal in slug-derived filenames.
 * Slug must be a valid subdomain label — no slashes, dots, or other metacharacters.
 *
 * @param {string} slug
 * @throws {Error} if slug is not safe to use as a filename component
 */
function assertSafeSlug(slug) {
  if (!isValidSubdomainLabel(slug)) {
    throw new Error(`Unsafe slug for nginx config filename: "${slug}"`);
  }
  // Extra safety: ensure no path separator characters snuck through
  if (slug !== basename(slug)) {
    throw new Error(`Slug contains path separator characters: "${slug}"`);
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Atomically write a new Nginx route for a project subdomain.
 *
 * Steps:
 *   1. Validate slug (path traversal guard)
 *   2. Backup existing config (if any) to {slug}.conf.bak
 *   3. Write new config to {slug}.conf.tmp
 *   4. Rename .tmp → .conf  (atomic on same filesystem)
 *   5. Run nginx -t to validate entire config
 *   6. On failure: restore backup and re-throw
 *   7. Run nginx -s reload
 *   8. On success: remove backup
 *
 * SECURITY: slug is validated before use as a filename component.
 * All nginx invocations use command arrays — no shell interpolation.
 *
 * @param {{
 *   configDir: string,    - directory for hellodeploy nginx configs
 *   slug: string,         - project slug (used as filename basis)
 *   configContent: string, - full nginx server block to write
 *   nginxBinary?: string, - path to nginx binary (default 'nginx')
 * }} opts
 * @returns {Promise<void>}
 * @throws {Error} if nginx -t validation fails or reload fails
 */
export async function activateRoute({
  configDir,
  slug,
  configContent,
  nginxBinary = 'nginx',
  commandRunner = runCommand,
}) {
  assertSafeSlug(slug);

  const confPath = join(configDir, `${slug}.conf`);
  const tmpPath = join(configDir, `${slug}.conf.tmp`);
  const bakPath = join(configDir, `${slug}.conf.bak`);

  const hadExisting = await fileExists(confPath);

  if (hadExisting) {
    await fs.copyFile(confPath, bakPath);
    logger.info('NginxRoute: backed up existing config', { slug, bakPath });
  }

  try {
    // Write to temp first, then rename atomically
    await fs.writeFile(tmpPath, configContent, { encoding: 'utf8', mode: 0o640 });
    await fs.rename(tmpPath, confPath);
    logger.info('NginxRoute: wrote new config', { slug, confPath });

    // Validate the full nginx config (includes our new file)
    await commandRunner(nginxBinary, ['-t']);
    logger.info('NginxRoute: nginx -t passed', { slug });

    // Reload nginx to activate the new route
    await commandRunner(nginxBinary, ['-s', 'reload']);
    logger.info('NginxRoute: nginx reloaded', { slug });

    // Clean up backup on success
    if (hadExisting) {
      await fs.unlink(bakPath).catch(() => {});
    }
  } catch (err) {
    logger.error('NginxRoute: activation failed, restoring backup', { slug, error: err.message });

    // Restore previous state
    if (hadExisting) {
      await fs.rename(bakPath, confPath).catch((restoreErr) => {
        logger.error('NginxRoute: CRITICAL — failed to restore backup', {
          slug,
          error: restoreErr.message,
        });
        writeAuditEvent({
          action: 'nginx.route_restore_failed',
          outcome: AuditOutcome.FAILURE,
          targetType: 'nginx_route',
          targetId: slug,
          metadata: { activationError: err.message, restoreError: restoreErr.message },
        }).catch(() => {});
      });
    } else {
      await fs.unlink(confPath).catch(() => {});
    }

    // Clean up temp if it still exists
    await fs.unlink(tmpPath).catch(() => {});

    throw err;
  }
}

/**
 * Replace multiple route files as one validated Nginx transaction.
 * Every prior file is restored if validation or reload fails.
 */
export async function activateRoutes({
  configDir,
  routes,
  nginxBinary = 'nginx',
  commandRunner = runCommand,
}) {
  if (!Array.isArray(routes) || routes.length === 0) {
    throw new Error('At least one Nginx route is required.');
  }

  const seen = new Set();
  const snapshots = [];
  for (const route of routes) {
    assertSafeSlug(route.slug);
    if (seen.has(route.slug)) {
      throw new Error(`Duplicate Nginx route slug: "${route.slug}"`);
    }
    if (typeof route.configContent !== 'string' || route.configContent.length === 0) {
      throw new Error(`Nginx route "${route.slug}" has no config content.`);
    }
    seen.add(route.slug);
    const confPath = join(configDir, `${route.slug}.conf`);
    snapshots.push({
      ...route,
      confPath,
      tmpPath: join(configDir, `${route.slug}.conf.batch.tmp`),
      previousContent: (await fileExists(confPath)) ? await fs.readFile(confPath, 'utf8') : null,
    });
  }

  try {
    for (const route of snapshots) {
      await fs.writeFile(route.tmpPath, route.configContent, { encoding: 'utf8', mode: 0o640 });
      await fs.rename(route.tmpPath, route.confPath);
    }
    await commandRunner(nginxBinary, ['-t']);
    await commandRunner(nginxBinary, ['-s', 'reload']);
    logger.info('NginxRoute: route batch activated', { routeCount: snapshots.length });
  } catch (err) {
    logger.error('NginxRoute: batch activation failed, restoring routes', {
      routeCount: snapshots.length,
      error: err.message,
    });
    const restoreErrors = [];
    for (const route of snapshots) {
      try {
        if (route.previousContent === null) {
          await fs.unlink(route.confPath).catch(() => {});
        } else {
          await fs.writeFile(route.tmpPath, route.previousContent, {
            encoding: 'utf8',
            mode: 0o640,
          });
          await fs.rename(route.tmpPath, route.confPath);
        }
      } catch (restoreErr) {
        restoreErrors.push(`${route.slug}: ${restoreErr.message}`);
      }
      await fs.unlink(route.tmpPath).catch(() => {});
    }

    if (restoreErrors.length > 0) {
      writeAuditEvent({
        action: 'nginx.route_batch_restore_failed',
        outcome: AuditOutcome.FAILURE,
        targetType: 'nginx_route_batch',
        targetId: snapshots.map((route) => route.slug).join(','),
        metadata: { activationError: err.message, restoreErrors },
      }).catch(() => {});
    } else {
      try {
        await commandRunner(nginxBinary, ['-t']);
        await commandRunner(nginxBinary, ['-s', 'reload']);
      } catch (reloadErr) {
        writeAuditEvent({
          action: 'nginx.route_batch_restore_reload_failed',
          outcome: AuditOutcome.FAILURE,
          targetType: 'nginx_route_batch',
          targetId: snapshots.map((route) => route.slug).join(','),
          metadata: { activationError: err.message, restoreError: reloadErr.message },
        }).catch(() => {});
      }
    }
    throw err;
  } finally {
    await Promise.all(snapshots.map((route) => fs.unlink(route.tmpPath).catch(() => {})));
  }
}

/**
 * Remove a project's Nginx route file and reload.
 * Non-fatal if the file doesn't exist.
 *
 * @param {{
 *   configDir: string,
 *   slug: string,
 *   nginxBinary?: string,
 * }} opts
 */
export async function removeRoute({
  configDir,
  slug,
  nginxBinary = 'nginx',
  commandRunner = runCommand,
}) {
  assertSafeSlug(slug);

  const confPath = join(configDir, `${slug}.conf`);

  const exists = await fileExists(confPath);
  if (!exists) {
    logger.info('NginxRoute: no config to remove', { slug });
    return;
  }

  const bakPath = join(configDir, `${slug}.conf.bak`);
  // A successful backup is a precondition for deletion. If this fails, leave
  // the live route untouched rather than entering a state we cannot roll back.
  await fs.copyFile(confPath, bakPath);
  await fs.unlink(confPath);

  try {
    await commandRunner(nginxBinary, ['-t']);
    await commandRunner(nginxBinary, ['-s', 'reload']);
    logger.info('NginxRoute: removed route and reloaded', { slug });
    await fs.unlink(bakPath).catch(() => {});
  } catch (err) {
    // Restore on failure (unlikely but safe)
    logger.error('NginxRoute: reload after removal failed, restoring', {
      slug,
      error: err.message,
    });
    await fs.rename(bakPath, confPath).catch(() => {});
    throw err;
  }
}

/**
 * Read the current config content for a slug, if it exists.
 *
 * @param {{ configDir: string, slug: string }} opts
 * @returns {Promise<string | null>}
 */
export async function readRouteConfig({ configDir, slug }) {
  assertSafeSlug(slug);
  const confPath = join(configDir, `${slug}.conf`);
  try {
    return await fs.readFile(confPath, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Run nginx -t without making any changes.
 * Useful for pre-flight validation checks.
 *
 * @param {string} nginxBinary
 * @returns {Promise<void>}
 */
export async function validateNginxConfig(nginxBinary = 'nginx', commandRunner = runCommand) {
  await commandRunner(nginxBinary, ['-t']);
}

/**
 * Fail when the Nginx PID file is not writable from this process.
 *
 * `nginx -t` opens the PID file for writing. The helper's systemd sandbox
 * grants that file through ReadWritePaths, which systemd binds only if the
 * file exists when the helper starts. On 2026-11-21 an unattended nginx
 * upgrade restarted the helper before nginx re-created the file, so every
 * `nginx -t` failed with EROFS until a manual restart two days later.
 *
 * @param {string} pidPath
 * @returns {Promise<void>}
 */
export async function assertNginxPidWritable(pidPath) {
  try {
    await fs.access(pidPath, fsConstants.W_OK);
  } catch (err) {
    throw new Error(
      `Nginx PID file ${pidPath} is not writable (${err.code}); nginx -t would fail.`,
      { cause: err },
    );
  }
}
