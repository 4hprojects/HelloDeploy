import { LifecycleOperation, Notification, Project, User, mongoose } from '@hellodeploy/database';
import {
  ADMIN_OPS_EVENT_CHANNEL,
  AuditOutcome,
  JobType,
  LifecycleAction,
  LifecycleErrorCode,
  LifecycleOperationStatus,
  NotificationStatus,
  PENDING_LIFECYCLE_OPERATION_STATUSES,
} from '@hellodeploy/contracts';
import { logger, writeAuditEvent } from '@hellodeploy/observability';
import { buildNotificationAad, encrypt } from '@hellodeploy/security';
import { enqueueJob } from '@hellodeploy/queue';

import { env } from '../config/env.js';
import { getNotificationQueue } from '../queue/notification-queue.js';
import { getWorkerRedis } from '../queue/worker-redis.js';

/**
 * Shared bookkeeping for lifecycle handlers: claiming an operation, fencing,
 * stage updates, and the single place an operation finishes (operation record,
 * project state, audit, admin event and failure notification).
 */

/** A lifecycle step failed with a safe, machine-readable code. */
export class LifecycleStepError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'LifecycleStepError';
    this.code = code;
  }
}

/** The operation's fencing version is no longer the project's current one. */
export class LifecycleSupersededError extends Error {
  constructor() {
    super('A newer lifecycle change replaced this operation.');
    this.name = 'LifecycleSupersededError';
    this.code = LifecycleErrorCode.SUPERSEDED;
  }
}

/**
 * Move an accepted (or crash-interrupted running) operation to RUNNING.
 * Returns null for an unknown or already finished operation, so a duplicate
 * queue delivery is a no-op.
 */
export async function claimOperation(operationId, now = new Date()) {
  if (!mongoose.isValidObjectId(operationId)) {
    return null;
  }
  const claimed = await LifecycleOperation.findOneAndUpdate(
    { _id: operationId, status: { $in: PENDING_LIFECYCLE_OPERATION_STATUSES } },
    { $set: { status: LifecycleOperationStatus.RUNNING, heartbeatAt: now }, $inc: { attempts: 1 } },
    { returnDocument: 'after' },
  ).lean();
  if (claimed && !claimed.startedAt) {
    await LifecycleOperation.updateOne(
      { _id: claimed._id, startedAt: null },
      { $set: { startedAt: now } },
    );
  }
  return claimed;
}

/** Throw unless the project still carries this operation's fencing version. */
export async function assertFence(operation) {
  const current = await Project.exists({
    _id: operation.projectId,
    'lifecycle.version': operation.fenceVersion,
  });
  if (!current) {
    throw new LifecycleSupersededError();
  }
}

export async function setStage(operation, stage) {
  await LifecycleOperation.updateOne(
    { _id: operation._id },
    { $set: { stage, heartbeatAt: new Date() } },
  );
}

const ACTION_LABELS = Object.freeze({
  [LifecycleAction.PAUSE]: { label: 'Pause', verb: 'pause' },
  [LifecycleAction.RESUME]: { label: 'Resume', verb: 'resume' },
  [LifecycleAction.RESTART]: { label: 'Restart', verb: 'restart' },
  [LifecycleAction.RESIZE]: { label: 'Resource change', verb: 'apply new resources to' },
  [LifecycleAction.RECONCILE]: { label: 'Reconcile', verb: 'reconcile' },
});

/**
 * Finish an operation. `projectSet` is applied only while the project still
 * carries this operation's fencing version and pending id, so a stale worker
 * can never overwrite a newer decision.
 *
 * @param {object} operation
 * @param {{ status: string, projectSet?: object, error?: { code: string, message: string } | null,
 *   summary?: string | null }} outcome
 */
export async function finishOperation(operation, outcome) {
  const { status, projectSet = {}, error = null, summary = null } = outcome;
  const now = new Date();
  await LifecycleOperation.updateOne(
    { _id: operation._id },
    {
      $set: {
        status,
        stage: status === LifecycleOperationStatus.SUCCEEDED ? 'DONE' : status,
        completedAt: now,
        heartbeatAt: now,
        error: error ? { code: error.code, message: String(error.message).slice(0, 500) } : null,
        resultSummary: summary ? summary.slice(0, 500) : null,
      },
    },
  );

  const projectResult = await Project.updateOne(
    {
      _id: operation.projectId,
      'lifecycle.version': operation.fenceVersion,
      'lifecycle.pendingOperationId': operation._id,
    },
    {
      $set: {
        ...projectSet,
        'lifecycle.pendingOperationId': null,
        'lifecycle.lastError': error
          ? { code: error.code, message: String(error.message).slice(0, 500), at: now }
          : null,
        'lifecycle.observedAt': now,
      },
    },
  );

  const isSuccess = status === LifecycleOperationStatus.SUCCEEDED;
  await writeAuditEvent({
    action: `project.lifecycle.${operation.action.toLowerCase()}.${isSuccess ? 'succeeded' : status.toLowerCase()}`,
    outcome: isSuccess ? AuditOutcome.SUCCESS : AuditOutcome.FAILURE,
    actorRole: 'system',
    targetType: 'project',
    targetId: operation.projectId.toString(),
    correlationId: operation.correlationId,
    metadata: {
      operationId: operation._id.toString(),
      source: operation.source,
      errorCode: error?.code ?? null,
      projectStateApplied: projectResult.modifiedCount > 0,
    },
  }).catch(() => {});

  publishLifecycleEvent(operation, status);

  if (
    status === LifecycleOperationStatus.FAILED &&
    operation.action !== LifecycleAction.RECONCILE
  ) {
    await notifyLifecycleFailure(operation, error).catch((notifyError) => {
      logger.warn('Lifecycle: failure notification not queued', {
        operationId: operation._id.toString(),
        errorType: notifyError?.name ?? 'Error',
      });
    });
  }
}

/** Mark an operation replaced by a newer lifecycle change. Project state is untouched. */
export async function supersedeOperation(operation) {
  await LifecycleOperation.updateOne(
    { _id: operation._id, status: { $in: PENDING_LIFECYCLE_OPERATION_STATUSES } },
    {
      $set: {
        status: LifecycleOperationStatus.SUPERSEDED,
        stage: 'SUPERSEDED',
        completedAt: new Date(),
        resultSummary: 'A newer lifecycle change replaced this one.',
      },
    },
  );
  // Clear the pending marker only if it still points here (a crash left it).
  await Project.updateOne(
    { _id: operation.projectId, 'lifecycle.pendingOperationId': operation._id },
    { $set: { 'lifecycle.pendingOperationId': null } },
  );
  publishLifecycleEvent(operation, LifecycleOperationStatus.SUPERSEDED);
}

function publishLifecycleEvent(operation, status) {
  const redis = getWorkerRedis();
  if (redis && redis.status === 'ready') {
    redis
      .publish(
        ADMIN_OPS_EVENT_CHANNEL,
        JSON.stringify({
          type: 'lifecycle',
          projectId: operation.projectId.toString(),
          operationId: operation._id.toString(),
          action: operation.action,
          status,
          at: new Date().toISOString(),
        }),
      )
      .catch(() => {});
  }
}

const FAILURE_STATE_NOTES = Object.freeze({
  [LifecycleAction.PAUSE]:
    'Pausing was not completed. New deployments stay blocked; open the project to retry the pause or resume.',
  [LifecycleAction.RESUME]:
    'The app stays paused and visitors keep seeing the paused page. Nothing unhealthy was published.',
  [LifecycleAction.RESIZE]:
    'The app keeps running with its previous memory and CPU. The new size applies on the next deployment.',
  [LifecycleAction.RESTART]:
    'The release that was live is still routed. Open the project to check its health.',
});

/**
 * Email the project owner about a failed pause, resume or restart, through the
 * existing notification queue and preference. Routine successes send nothing.
 */
async function notifyLifecycleFailure(operation, error) {
  const project = await Project.findById(operation.projectId)
    .select('name slug ownerId notificationPreference')
    .lean();
  if (!project || project.notificationPreference === 'NONE') {
    return;
  }
  const owner = await User.findById(project.ownerId).select('firstName email').lean();
  if (!owner?.email) {
    return;
  }
  const labels = ACTION_LABELS[operation.action];
  const _id = new mongoose.Types.ObjectId();
  const payload = {
    firstName: owner.firstName || 'there',
    projectName: project.name,
    actionLabel: labels.label,
    actionVerb: labels.verb,
    failureMessage: error?.message ?? null,
    stateNote: FAILURE_STATE_NOTES[operation.action] ?? null,
    projectUrl: `https://${env.PLATFORM_DOMAIN ?? env.DEPLOYMENT_DOMAIN}/projects/${project.slug}`,
  };
  const encrypted = encrypt(JSON.stringify(payload), buildNotificationAad(_id));
  const notification = await Notification.create({
    _id,
    userId: project.ownerId,
    kind: 'lifecycle-failed',
    status: NotificationStatus.PENDING,
    correlationId: operation.correlationId || 'lifecycle',
    projectId: project._id,
    ciphertext: encrypted.ciphertext,
    iv: encrypted.iv,
    authTag: encrypted.authTag,
    encryptionVersion: encrypted.version,
    aadBound: encrypted.aadBound,
    nextAttemptAt: new Date(),
  });
  const queue = getNotificationQueue();
  if (queue) {
    await enqueueJob(
      queue,
      JobType.SEND_NOTIFICATION,
      { version: 1, notificationId: _id.toString(), correlationId: notification.correlationId },
      { jobId: `notification-${_id}` },
    );
  }
}
