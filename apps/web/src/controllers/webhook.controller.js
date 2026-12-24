import { Repository, Project, User } from '@hellodeploy/database';
import {
  DeploymentMode,
  ProjectStatus,
  DeploymentTrigger,
  LifecycleErrorCode,
} from '@hellodeploy/contracts';
import { logger } from '@hellodeploy/observability';
import { verifyWebhookSignature } from '../services/github.service.js';
import { recordWebhookOutcome } from '../services/webhook-health.service.js';
import { createDeployment } from '../services/deployment.service.js';
import { sendProjectPausedEmail } from '../services/email.service.js';
import { getRedisConnection } from '../queue/client.js';
import { env } from '../config/env.js';

function baseUrl() {
  return env.isProduction() ? `https://${env.PLATFORM_DOMAIN}` : `http://localhost:${env.PORT}`;
}

// ─── Delivery deduplication (Redis-backed, 1-hour window) ─────────────────────

const DELIVERY_TTL_SECONDS = 60 * 60; // 1 hour (matches GitHub retry window)
const DELIVERY_TTL_MS = DELIVERY_TTL_SECONDS * 1000;
const MAX_TRACKED_DELIVERIES = 2000;

// In-memory fallback for when Redis is unavailable (per-process only).
const recentDeliveries = new Map(); // deliveryId → expiresAt timestamp

function isDuplicateInMemory(deliveryId) {
  const expires = recentDeliveries.get(deliveryId);
  if (expires && Date.now() <= expires) {
    return true;
  }
  if (recentDeliveries.size >= MAX_TRACKED_DELIVERIES) {
    // Evict the oldest entry
    const oldest = recentDeliveries.keys().next().value;
    recentDeliveries.delete(oldest);
  }
  recentDeliveries.set(deliveryId, Date.now() + DELIVERY_TTL_MS);
  return false;
}

/**
 * Atomically records the delivery ID and reports whether it was already seen.
 * Fails open to per-process memory: dropping webhooks on a Redis outage would
 * lose real deployments, and dedup is best-effort idempotency, not auth.
 */
async function isDuplicateDelivery(deliveryId, redisClient) {
  // Memory is always consulted, not just as a fallback: deliveries handled
  // while the Redis client was still connecting exist only in memory, so
  // trusting Redis alone would let their replays through.
  const isMemoryDuplicate = isDuplicateInMemory(deliveryId);

  // status guard: with maxRetriesPerRequest:null, commands on a disconnected
  // client queue forever instead of rejecting — never await one.
  if (redisClient && redisClient.status === 'ready') {
    try {
      const reply = await redisClient.set(
        `webhook:delivery:${deliveryId}`,
        '1',
        'EX',
        DELIVERY_TTL_SECONDS,
        'NX',
      );
      return reply === null || isMemoryDuplicate;
    } catch (err) {
      const log = env.isProduction() ? logger.error : logger.warn;
      log('Webhook dedup Redis error, falling back to in-memory tracking', {
        error: err.message,
      });
    }
  }
  return isMemoryDuplicate;
}

// ─── High-risk file patterns ───────────────────────────────────────────────────

const HIGH_RISK_PATTERNS = [
  /^Dockerfile/i,
  /^docker-compose/i,
  /^\.dockerignore$/i,
  /^nginx\./i,
  /^\.github\/workflows\//,
  /^infrastructure\//,
  /^deploy\//,
  /^\.platform\//,
];

/**
 * A value safe to put in a query as a string.
 *
 * Returns null for anything that is not already a string, rather than calling
 * String() on it: String({ $ne: null }) is "[object Object]", which turns an
 * injection attempt into a silent no-match instead of a rejected one.
 */
function toPlainString(value) {
  return typeof value === 'string' ? value : null;
}

/** An installation id safe to put in a query. The field is a Number. */
function toInstallationId(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function collectChangedPaths(commits) {
  const paths = new Set();
  for (const commit of commits ?? []) {
    for (const f of [
      ...(commit.added ?? []),
      ...(commit.modified ?? []),
      ...(commit.removed ?? []),
    ]) {
      paths.add(f);
    }
  }
  return [...paths];
}

function hasHighRiskChanges(commits) {
  return collectChangedPaths(commits).some((f) => HIGH_RISK_PATTERNS.some((p) => p.test(f)));
}

// ─── Build filters (included/ignored paths) ────────────────────────────────────

/** Minimal glob matcher: `**` matches across path segments, `*` matches within one. */
function globToRegExp(glob) {
  const DOUBLE_STAR_MARKER = '\u0000';
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const pattern = escaped
    .replace(/\*\*/g, DOUBLE_STAR_MARKER)
    .replace(/\*/g, '[^/]*')
    .split(DOUBLE_STAR_MARKER)
    .join('.*');
  return new RegExp(`^${pattern}$`);
}

function matchesAnyGlob(path, globs) {
  return globs.some((glob) => globToRegExp(glob).test(path));
}

/**
 * Determines whether a build should be skipped because none of the changed
 * paths are relevant, per the project's included/ignored path filters.
 * `includedPaths` (if non-empty) is an allowlist; `ignoredPaths` is a denylist
 * applied on top of it. If every changed path is filtered out, the build is skipped.
 */
function shouldSkipBuild(changedPaths, buildFilters) {
  const includedPaths = buildFilters?.includedPaths ?? [];
  const ignoredPaths = buildFilters?.ignoredPaths ?? [];

  if (changedPaths.length === 0 || (includedPaths.length === 0 && ignoredPaths.length === 0)) {
    return false;
  }

  const relevantPaths = changedPaths.filter((path) => {
    if (includedPaths.length > 0 && !matchesAnyGlob(path, includedPaths)) {
      return false;
    }
    if (ignoredPaths.length > 0 && matchesAnyGlob(path, ignoredPaths)) {
      return false;
    }
    return true;
  });

  return relevantPaths.length === 0;
}

// Lets an author land a change (a README fix, a comment) without shipping it.
// Searched in the whole message, as CI skip markers are, not only the subject.
const DEPLOY_SKIP_MARKER = /\[(skip deploy|deploy skip)\]/i;

function hasDeploySkipMarker(commitMessage) {
  return typeof commitMessage === 'string' && DEPLOY_SKIP_MARKER.test(commitMessage);
}

// ─── Event handlers ───────────────────────────────────────────────────────────

const defaultPushDeps = {
  Repository,
  Project,
  User,
  createDeployment,
  sendProjectPausedEmail,
};

// Lifecycle refusals are expected while an owner has paused or frozen
// deployments: they record the skipped push instead of a trigger failure.
const LIFECYCLE_SKIP_CODES = new Set([
  LifecycleErrorCode.PAUSED,
  LifecycleErrorCode.FROZEN,
  LifecycleErrorCode.PLATFORM_FROZEN,
]);

export async function handlePushEvent(
  payload,
  correlationId,
  deps = defaultPushDeps,
  { deliveryId = null } = {},
) {
  const { repository, ref, after: newSha, head_commit, commits, installation } = payload;
  // Coerced before they reach a query. Mongoose casts an operator's operand but
  // not the operator itself, so `{ $ne: null }` arriving here would match records
  // this push has nothing to do with. The signature check upstream is what makes
  // that unreachable today; this makes it harmless if it ever is not.
  const installationId = toInstallationId(installation?.id);
  const repoFullName = toPlainString(repository?.full_name);
  const branch = ref?.replace('refs/heads/', '');

  if (!installationId || !repoFullName || !newSha || newSha === '0'.repeat(40)) {
    return; // Branch deletion push — ignore
  }

  const repoRecord = await deps.Repository.findOne({
    installationId,
    fullName: repoFullName,
    accessStatus: 'ACTIVE',
  });

  if (!repoRecord) {
    return;
  } // Not a tracked repository

  // Always update the latest commit info
  const commitMessage = head_commit?.message?.split('\n')[0]?.slice(0, 200) ?? null;
  repoRecord.lastCommitSha = newSha;
  repoRecord.lastCommitMessage = commitMessage;
  repoRecord.lastCommitAt = new Date();
  await repoRecord.save();

  const project = await deps.Project.findById(repoRecord.projectId);
  if (!project || project.status !== ProjectStatus.ACTIVE) {
    return;
  }

  // Only the production branch triggers deployment logic
  if (project.productionBranch !== branch) {
    return;
  }

  // Check for high-risk file changes — pause auto-deploy
  if (hasHighRiskChanges(commits)) {
    logger.info('Webhook: high-risk file change detected, auto-deploy paused', {
      projectId: project._id.toString(),
      repoFullName,
      branch,
    });

    await deps.Project.updateOne(
      { _id: project._id },
      {
        $set: {
          reviewFlag: { active: true, reason: 'HIGH_RISK_FILE_CHANGE', flaggedAt: new Date() },
        },
      },
    );

    try {
      const owner = await deps.User.findById(project.ownerId);
      if (owner?.email) {
        await deps.sendProjectPausedEmail({
          userId: owner._id,
          projectId: project._id,
          to: owner.email,
          firstName: owner.firstName,
          projectName: project.name,
          projectUrl: `${baseUrl()}/projects/${project.slug}`,
          correlationId,
        });
      }
    } catch (err) {
      logger.warn('Webhook: failed to notify owner of paused auto-deploy', {
        projectId: project._id.toString(),
        error: err.message,
      });
    }

    return;
  }

  // After the high-risk check on purpose: a marker never clears a review flag.
  if (hasDeploySkipMarker(head_commit?.message)) {
    logger.info('Webhook: build skipped — commit message has a skip-deploy marker', {
      projectId: project._id.toString(),
      repoFullName,
      branch,
      commitSha: newSha.slice(0, 7),
    });
    return;
  }

  // Build filters — skip the build entirely if no changed path is relevant
  const changedPaths = collectChangedPaths(commits);
  if (shouldSkipBuild(changedPaths, project.buildFilters)) {
    logger.info('Webhook: build skipped — no changed paths match build filters', {
      projectId: project._id.toString(),
      repoFullName,
      branch,
      changedPaths,
    });
    return;
  }

  if (project.deploymentMode === DeploymentMode.AUTOMATIC) {
    let result;
    try {
      result = await deps.createDeployment({
        projectId: project._id,
        actorId: project.ownerId,
        triggerType: DeploymentTrigger.AUTOMATIC,
        correlationId,
      });
    } catch (err) {
      logger.error('Webhook: automatic deployment could not be started', {
        projectId: project._id.toString(),
        commitSha: newSha.slice(0, 7),
        error: err.message,
      });
      result = {
        success: false,
        error: 'HelloDeploy could not start the deployment. Deploy it from the Deployments page.',
      };
    }

    if (!result.success && LIFECYCLE_SKIP_CODES.has(result.code)) {
      // Only the latest push is kept, and a redelivery of the one already
      // recorded is not recorded again. Nothing is replayed later: the owner
      // deploys the skipped commit explicitly once they unfreeze or resume.
      await deps.Project.updateOne(
        {
          _id: project._id,
          'deploymentFreeze.lastSkipped.deliveryId': { $ne: deliveryId ?? '__none__' },
        },
        {
          $set: {
            'deploymentFreeze.lastSkipped': {
              commitSha: newSha,
              branch,
              at: new Date(),
              deliveryId: deliveryId ? String(deliveryId).slice(0, 100) : null,
              blockedBy: result.code,
            },
          },
        },
      );
      logger.info('Webhook: automatic deployment skipped by lifecycle policy', {
        projectId: project._id.toString(),
        commitSha: newSha.slice(0, 7),
        code: result.code,
      });
      return;
    }

    if (!result.success) {
      logger.warn('Webhook: automatic deployment was not queued', {
        projectId: project._id.toString(),
        commitSha: newSha.slice(0, 7),
        error: result.error,
      });
      await deps.Project.updateOne(
        { _id: project._id },
        {
          $set: {
            lastTriggerFailure: {
              at: new Date(),
              commitSha: newSha,
              reason: String(result.error).slice(0, 500),
            },
          },
        },
      );
      return;
    }

    logger.info('Webhook: automatic deployment queued', {
      projectId: project._id.toString(),
      commitSha: newSha.slice(0, 7),
      deploymentId: result.deployment?._id?.toString(),
    });
    if (project.lastTriggerFailure) {
      await deps.Project.updateOne({ _id: project._id }, { $set: { lastTriggerFailure: null } });
    }
  }
  // MANUAL mode: commit indicator already updated via repoRecord.lastCommitSha
}

async function handleInstallationEvent(payload) {
  const { action, installation } = payload;
  const installationId = toInstallationId(installation?.id);

  if (action === 'deleted') {
    const result = await Repository.updateMany(
      { installationId, accessStatus: { $in: ['ACTIVE', 'SUSPENDED'] } },
      { $set: { accessStatus: 'REVOKED', revokedAt: new Date() } },
    );
    logger.info('Webhook: installation revoked', {
      installationId,
      reposRevoked: result.modifiedCount,
    });
  } else if (action === 'suspend') {
    // Kept apart from REVOKED so that unsuspending restores exactly these.
    const result = await Repository.updateMany(
      { installationId, accessStatus: 'ACTIVE' },
      { $set: { accessStatus: 'SUSPENDED' } },
    );
    logger.info('Webhook: installation suspended', {
      installationId,
      reposSuspended: result.modifiedCount,
    });
  } else if (action === 'unsuspend') {
    const result = await Repository.updateMany(
      { installationId, accessStatus: 'SUSPENDED' },
      { $set: { accessStatus: 'ACTIVE' } },
    );
    logger.info('Webhook: installation unsuspended', {
      installationId,
      reposRestored: result.modifiedCount,
    });
  }
}

async function handleInstallationRepositoriesEvent(payload) {
  const { action, installation, repositories_removed } = payload;
  const installationId = toInstallationId(installation?.id);

  if (action === 'removed' && repositories_removed?.length) {
    const removedNames = repositories_removed
      .map((r) => toPlainString(r?.full_name))
      .filter(Boolean);
    await Repository.updateMany(
      { installationId, fullName: { $in: removedNames } },
      { $set: { accessStatus: 'REVOKED', revokedAt: new Date() } },
    );

    logger.info('Webhook: repositories removed from installation', {
      installationId,
      removed: removedNames,
    });
  }
}

// ─── Main webhook handler ──────────────────────────────────────────────────────

const defaultWebhookDeps = {
  getRedisConnection,
};

export async function handleGithubWebhook(req, res, deps = defaultWebhookDeps) {
  const signature = req.headers['x-hub-signature-256'];
  const deliveryId = req.headers['x-github-delivery'];
  const event = req.headers['x-github-event'];
  const correlationId = req.correlationId;

  // Raw bytes from express.raw(); Express 5 leaves req.body undefined for other content types.
  const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (!verifyWebhookSignature(rawBody, signature)) {
    // Real GitHub deliveries failing here mean the server's GITHUB_WEBHOOK_SECRET
    // differs from the GitHub App's; nothing else surfaces it.
    logger.error('Webhook: invalid signature rejected', {
      correlationId,
      event,
      fromGithub: String(req.headers['user-agent'] ?? '').startsWith('GitHub-Hookshot/'),
      hint: 'If GitHub sent this, rotate the webhook secret (OPERATIONS_RUNBOOKS.md).',
    });
    await recordWebhookOutcome(deps.getRedisConnection(), 'rejected');
    return res.status(401).json({ error: 'Invalid signature' });
  }
  await recordWebhookOutcome(deps.getRedisConnection(), 'accepted');

  // Replay prevention
  if (deliveryId && (await isDuplicateDelivery(deliveryId, deps.getRedisConnection()))) {
    return res.status(200).json({ ok: true, note: 'duplicate delivery' });
  }

  let payload;
  try {
    payload = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return res.status(400).json({ error: 'Invalid JSON payload' });
  }

  // Respond immediately — GitHub expects a fast response
  res.status(200).json({ ok: true });

  // Process asynchronously so we don't hold the response
  try {
    if (event === 'push') {
      await handlePushEvent(payload, correlationId, undefined, { deliveryId });
    } else if (event === 'installation') {
      await handleInstallationEvent(payload);
    } else if (event === 'installation_repositories') {
      await handleInstallationRepositoriesEvent(payload);
    }
  } catch (err) {
    logger.error('Webhook: unhandled error during event processing', {
      event,
      deliveryId,
      error: err.message,
    });
  }
}
