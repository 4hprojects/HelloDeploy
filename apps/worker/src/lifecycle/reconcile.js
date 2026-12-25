import { Deployment, LifecycleOperation, Project } from '@hellodeploy/database';
import {
  AuditOutcome,
  DeploymentStatus,
  DesiredRuntimeState,
  JobType,
  LifecycleAction,
  LifecycleErrorCode,
  LifecycleOperationStatus,
  LifecycleSource,
  PENDING_LIFECYCLE_OPERATION_STATUSES,
  RuntimeState,
} from '@hellodeploy/contracts';
import { logger, writeAuditEvent } from '@hellodeploy/observability';
import { enqueueJob } from '@hellodeploy/queue';

import { listProjectContainers, stopAndRemoveContainer } from '../deployment/container.js';
import { getWorkerLifecycleQueue } from '../queue/worker-queue.js';
import { RESERVATION_TTL_MS } from './capacity.js';
import { finishOperation, supersedeOperation } from './operation.js';

/**
 * Lifecycle reconciliation, run at worker startup and every minute.
 *
 * It finishes what crashes, restarts and Redis outages leave behind, and it
 * enforces pauses against reality. It never starts a container: the most it
 * does is stop a container labelled for a project whose owner wants it
 * paused, re-dispatch an accepted operation, or retry an unfinished pause.
 * Work is bounded per pass so a host that comes back with many paused
 * projects does not stampede Docker.
 */

export const LIFECYCLE_RECONCILE_INTERVAL_MS = 60_000;
const ACCEPTED_DISPATCH_GRACE_MS = 60_000;
const RUNNING_STALE_MS = 10 * 60 * 1000;
const MAX_OPERATION_ATTEMPTS = 3;
const PAUSE_RETRY_AFTER_MS = 5 * 60 * 1000;
const MAX_SYSTEM_PAUSE_RETRIES_PER_HOUR = 3;
const MAX_PROJECTS_PER_PASS = 50;
const ENFORCEMENT_CONCURRENCY = 2;

const JOB_FOR_ACTION = Object.freeze({
  [LifecycleAction.PAUSE]: JobType.PAUSE_APPLICATION,
  [LifecycleAction.RESUME]: JobType.RESUME_APPLICATION,
  [LifecycleAction.RESTART]: JobType.RESTART_APPLICATION,
  [LifecycleAction.RESIZE]: JobType.RESIZE_APPLICATION,
});

const defaultDeps = {
  listProjectContainers,
  stopAndRemoveContainer,
  getQueue: getWorkerLifecycleQueue,
  enqueueJob,
};

/**
 * @returns {Promise<{ redispatched: number, failed: number, superseded: number,
 *   stoppedContainers: number, pauseRetries: number, reservationsCleared: number,
 *   freezesExpired: number }>}
 */
export async function reconcileLifecycleState({ deps = {}, now = new Date() } = {}) {
  const effectiveDeps = { ...defaultDeps, ...deps };
  const summary = {
    redispatched: 0,
    failed: 0,
    superseded: 0,
    stoppedContainers: 0,
    pauseRetries: 0,
    reservationsCleared: 0,
    freezesExpired: 0,
  };
  await recoverOperations(effectiveDeps, now, summary);
  await enforcePausedProjects(effectiveDeps, now, summary);
  await clearExpiredReservations(now, summary);
  await expireDeploymentFreezes(now, summary);
  return summary;
}

// ── Operations left behind ────────────────────────────────────────────────────

async function recoverOperations(deps, now, summary) {
  const stale = await LifecycleOperation.find({
    status: { $in: PENDING_LIFECYCLE_OPERATION_STATUSES },
    action: { $in: Object.keys(JOB_FOR_ACTION) },
    $or: [
      {
        status: LifecycleOperationStatus.ACCEPTED,
        createdAt: { $lte: new Date(now.getTime() - ACCEPTED_DISPATCH_GRACE_MS) },
      },
      {
        status: LifecycleOperationStatus.RUNNING,
        heartbeatAt: { $lte: new Date(now.getTime() - RUNNING_STALE_MS) },
      },
    ],
  })
    .sort({ createdAt: 1 })
    .limit(MAX_PROJECTS_PER_PASS)
    .lean();

  for (const operation of stale) {
    try {
      await recoverOperation(operation, deps, now, summary);
    } catch (error) {
      logger.error('Lifecycle reconcile: operation recovery failed', {
        operationId: operation._id.toString(),
        error: error.message,
      });
    }
  }
}

async function recoverOperation(operation, deps, now, summary) {
  const isCurrent = await Project.exists({
    _id: operation.projectId,
    'lifecycle.version': operation.fenceVersion,
  });
  if (!isCurrent) {
    await supersedeOperation(operation);
    summary.superseded += 1;
    return;
  }

  if (operation.viaDeploymentId) {
    await settleDeploymentResume(operation, summary);
    return;
  }

  if (operation.attempts >= MAX_OPERATION_ATTEMPTS) {
    await finishOperation(operation, {
      status: LifecycleOperationStatus.FAILED,
      projectSet: failureProjectState(operation.action),
      error: {
        code: LifecycleErrorCode.INTERNAL_ERROR,
        message: 'The operation did not complete after several attempts. An operator can retry it.',
      },
    });
    summary.failed += 1;
    return;
  }

  const queue = deps.getQueue();
  if (!queue) {
    return;
  }
  // A fresh job id per attempt: BullMQ keeps finished jobs, and reusing the
  // original id would silently drop the re-dispatch as a duplicate.
  await deps.enqueueJob(
    queue,
    JOB_FOR_ACTION[operation.action],
    {
      version: 1,
      correlationId: operation.correlationId ?? 'lifecycle-reconcile',
      actorId: 'system',
      actorRole: 'system',
      projectId: operation.projectId.toString(),
      operationId: operation._id.toString(),
    },
    { jobId: `lifecycle-${operation._id}-r${operation.attempts}-${now.getTime()}` },
  );
  await LifecycleOperation.updateOne(
    { _id: operation._id },
    { $set: { dispatchedAt: now, heartbeatAt: now } },
  );
  summary.redispatched += 1;
}

function failureProjectState(action) {
  if (action === LifecycleAction.RESUME) {
    return { 'lifecycle.observedState': RuntimeState.PAUSED, 'lifecycle.capacityReservedAt': null };
  }
  if (action === LifecycleAction.PAUSE) {
    return { 'lifecycle.observedState': RuntimeState.PAUSING };
  }
  if (action === LifecycleAction.RESIZE) {
    return {};
  }
  return { 'lifecycle.observedState': null };
}

/**
 * A "resume with a new deployment" finishes in the release pipeline when it
 * goes live. If its deployment ended any other way, the resume failed and the
 * app is still paused behind its paused route.
 */
async function settleDeploymentResume(operation, summary) {
  const deployment = await Deployment.findById(operation.viaDeploymentId)
    .select('status failureCode sequenceNumber')
    .lean();
  const isFinishedUnsuccessfully =
    !deployment ||
    [DeploymentStatus.FAILED, DeploymentStatus.CANCELLED, DeploymentStatus.ROLLED_BACK].includes(
      deployment.status,
    );
  if (!isFinishedUnsuccessfully) {
    return;
  }
  await finishOperation(operation, {
    status: LifecycleOperationStatus.FAILED,
    projectSet: { 'lifecycle.observedState': RuntimeState.PAUSED },
    error: {
      code: LifecycleErrorCode.START_FAILED,
      message: deployment
        ? `Deployment #${deployment.sequenceNumber} did not go live (${deployment.status.toLowerCase()}). The app stays paused.`
        : 'The resume deployment no longer exists. The app stays paused.',
    },
  });
  summary.failed += 1;
}

// ── Pause enforcement ─────────────────────────────────────────────────────────

async function enforcePausedProjects(deps, now, summary) {
  const projects = await Project.find({
    'lifecycle.desiredState': DesiredRuntimeState.PAUSED,
    'lifecycle.pendingOperationId': null,
  })
    .select('_id slug ownerId lifecycle activeDeploymentId')
    .limit(MAX_PROJECTS_PER_PASS)
    .lean();

  for (let index = 0; index < projects.length; index += ENFORCEMENT_CONCURRENCY) {
    const batch = projects.slice(index, index + ENFORCEMENT_CONCURRENCY);
    await Promise.all(
      batch.map((project) =>
        enforcePausedProject(project, deps, now, summary).catch((error) => {
          logger.error('Lifecycle reconcile: pause enforcement failed', {
            projectId: project._id.toString(),
            error: error.message,
          });
        }),
      ),
    );
  }
}

async function enforcePausedProject(project, deps, now, summary) {
  // Until a pause is verified the app may still be what visitors are routed
  // to. Stopping it first would turn a clean 503 into a proxy error, so an
  // unfinished pause is retried as a whole (route first, then stop) instead.
  if (project.lifecycle?.observedState !== RuntimeState.PAUSED) {
    await retryUnfinishedPause(project, deps, now, summary);
    return;
  }
  const containers = await deps.listProjectContainers(project._id.toString());
  for (const container of containers) {
    // Labels are platform-written metadata: only this project's own containers.
    const removed = await deps.stopAndRemoveContainer(container.id);
    if (removed !== false) {
      summary.stoppedContainers += 1;
      await writeAuditEvent({
        action: 'project.lifecycle.reconcile.container_stopped',
        outcome: AuditOutcome.SUCCESS,
        actorRole: 'system',
        targetType: 'project',
        targetId: project._id.toString(),
        metadata: { reason: 'paused project had a container', state: container.state },
      }).catch(() => {});
    }
  }
  if (containers.length > 0) {
    await Deployment.updateMany(
      { projectId: project._id, activeContainerId: { $ne: null } },
      { $set: { activeContainerId: null, containerPort: null, 'runtime.isRunning': false } },
    );
  }
}

// A pause whose routing or stop failed is retried as a system pause, a few
// times an hour at most, so the paused page eventually replaces the app.
async function retryUnfinishedPause(project, deps, now, summary) {
  const lastErrorAt = project.lifecycle?.lastError?.at
    ? new Date(project.lifecycle.lastError.at).getTime()
    : 0;
  if (now.getTime() - lastErrorAt < PAUSE_RETRY_AFTER_MS) {
    return;
  }
  const recentRetries = await LifecycleOperation.countDocuments({
    projectId: project._id,
    action: LifecycleAction.PAUSE,
    source: LifecycleSource.SYSTEM,
    createdAt: { $gte: new Date(now.getTime() - 60 * 60 * 1000) },
  });
  if (recentRetries >= MAX_SYSTEM_PAUSE_RETRIES_PER_HOUR) {
    return;
  }
  const queue = deps.getQueue();
  if (!queue) {
    return;
  }
  const currentVersion = project.lifecycle?.version ?? 0;
  const operation = await LifecycleOperation.create({
    projectId: project._id,
    action: LifecycleAction.PAUSE,
    source: LifecycleSource.SYSTEM,
    fenceVersion: currentVersion + 1,
    reason: 'Retrying an unfinished pause.',
    correlationId: 'lifecycle-reconcile',
  });
  const claimed = await Project.updateOne(
    {
      _id: project._id,
      'lifecycle.version': currentVersion,
      'lifecycle.pendingOperationId': null,
      'lifecycle.desiredState': DesiredRuntimeState.PAUSED,
    },
    {
      $set: {
        'lifecycle.version': currentVersion + 1,
        'lifecycle.pendingOperationId': operation._id,
        'lifecycle.lastOperationId': operation._id,
        'lifecycle.observedState': RuntimeState.PAUSING,
      },
    },
  );
  if (claimed.matchedCount === 0) {
    await LifecycleOperation.updateOne(
      { _id: operation._id },
      { $set: { status: LifecycleOperationStatus.CANCELLED, completedAt: now } },
    );
    return;
  }
  await deps.enqueueJob(
    queue,
    JobType.PAUSE_APPLICATION,
    {
      version: 1,
      correlationId: 'lifecycle-reconcile',
      actorId: 'system',
      actorRole: 'system',
      projectId: project._id.toString(),
      operationId: operation._id.toString(),
    },
    { jobId: `lifecycle-${operation._id}` },
  );
  await LifecycleOperation.updateOne({ _id: operation._id }, { $set: { dispatchedAt: now } });
  summary.pauseRetries += 1;
}

// ── Reservations and freezes ──────────────────────────────────────────────────

async function clearExpiredReservations(now, summary) {
  const result = await Project.updateMany(
    {
      'lifecycle.capacityReservedAt': { $lte: new Date(now.getTime() - RESERVATION_TTL_MS) },
      'lifecycle.pendingOperationId': null,
    },
    { $set: { 'lifecycle.capacityReservedAt': null } },
  );
  summary.reservationsCleared += result.modifiedCount;
}

/**
 * Lift project freezes whose expiry passed. Each update matches the freeze
 * version it read, so an expiry never clears a freeze set again since.
 */
async function expireDeploymentFreezes(now, summary) {
  const expired = await Project.find({
    'deploymentFreeze.enabled': true,
    'deploymentFreeze.expiresAt': { $ne: null, $lte: now },
  })
    .select('_id deploymentFreeze')
    .limit(MAX_PROJECTS_PER_PASS)
    .lean();
  for (const project of expired) {
    const version = project.deploymentFreeze.version ?? 0;
    const result = await Project.updateOne(
      {
        _id: project._id,
        'deploymentFreeze.enabled': true,
        'deploymentFreeze.version': version,
      },
      {
        $set: {
          'deploymentFreeze.enabled': false,
          'deploymentFreeze.expiresAt': null,
          'deploymentFreeze.at': now,
          'deploymentFreeze.actorId': null,
          'deploymentFreeze.reason': null,
          'deploymentFreeze.version': version + 1,
        },
      },
    );
    if (result.modifiedCount === 0) {
      continue;
    }
    summary.freezesExpired += 1;
    await LifecycleOperation.create({
      projectId: project._id,
      action: LifecycleAction.UNFREEZE,
      source: LifecycleSource.SCHEDULE,
      fenceVersion: version + 1,
      status: LifecycleOperationStatus.SUCCEEDED,
      stage: 'DONE',
      startedAt: now,
      completedAt: now,
      resultSummary: 'Deployment freeze expired. Missed pushes were not deployed.',
    });
    await writeAuditEvent({
      action: 'project.deployments.unfrozen',
      outcome: AuditOutcome.SUCCESS,
      actorRole: 'system',
      targetType: 'project',
      targetId: project._id.toString(),
      metadata: { reason: 'expired', freezeVersion: version + 1 },
    }).catch(() => {});
  }
}
