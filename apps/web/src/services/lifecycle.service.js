import mongoose from 'mongoose';
import {
  Deployment,
  LifecycleOperation,
  LifecycleSchedule,
  Project,
  resolveUserQuota,
} from '@hellodeploy/database';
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
  MAX_SCHEDULES_PER_PROJECT,
  RuntimeState,
  ScheduleKind,
  getLifecycleActionAvailability,
  nextScheduleRun,
  normalizeScheduleInput,
  isProjectFreezeActive,
  sanitizeLifecycleReason,
} from '@hellodeploy/contracts';
import { logger, writeAuditEvent } from '@hellodeploy/observability';
import { enqueueJob } from '@hellodeploy/queue';
import { getLifecycleQueue } from '../queue/client.js';
import { cancelDeployment, createDeployment, rollbackDeployment } from './deployment.service.js';
import { countRunningApps } from './quota.service.js';
import { getPlatformDeploymentFreeze } from './platform-settings.service.js';

/**
 * Deployment lifecycle requests: pause, resume, restart and deployment freeze.
 *
 * The web records intent and authorizes; it never touches Docker or nginx.
 * Every runtime change is written first as a LifecycleOperation and a fenced
 * project update, then queued. If Redis is down the intent is still durable,
 * deployments are already blocked for a pause, and the worker's reconciler
 * dispatches the operation when it can.
 */

// Deployments a pause or freeze stops before they reach routing. DEPLOYING is
// left to the pipeline's own pre-routing check: cancelling it here could land
// while its route switch is already under way.
const PRE_ACTIVATION_STATUSES = [
  DeploymentStatus.QUEUED,
  DeploymentStatus.VALIDATING,
  DeploymentStatus.BUILDING,
];

const MAX_FREEZE_DAYS = 90;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;

const ACTION_JOB = Object.freeze({
  [LifecycleAction.PAUSE]: JobType.PAUSE_APPLICATION,
  [LifecycleAction.RESUME]: JobType.RESUME_APPLICATION,
  [LifecycleAction.RESTART]: JobType.RESTART_APPLICATION,
  [LifecycleAction.RESIZE]: JobType.RESIZE_APPLICATION,
});

const AVAILABILITY_KEY = Object.freeze({
  [LifecycleAction.PAUSE]: 'pause',
  [LifecycleAction.RESUME]: 'resume',
  [LifecycleAction.RESTART]: 'restart',
  [LifecycleAction.RESIZE]: 'resize',
});

const ACTION_OBSERVED_STATE = Object.freeze({
  [LifecycleAction.PAUSE]: RuntimeState.PAUSING,
  [LifecycleAction.RESUME]: RuntimeState.RESUMING,
  [LifecycleAction.RESTART]: RuntimeState.RESTARTING,
});

const defaultDeps = {
  getLifecycleQueue,
  enqueueJob,
  cancelDeployment,
  createDeployment,
  rollbackDeployment,
  getPlatformDeploymentFreeze,
  now: () => new Date(),
};

/** Map a refusal code to the HTTP status the JSON API answers with. */
export function lifecycleErrorStatus(code) {
  switch (code) {
    case LifecycleErrorCode.FORBIDDEN:
      return 403;
    case LifecycleErrorCode.VALIDATION_FAILED:
      return 400;
    case LifecycleErrorCode.FEATURE_DISABLED:
      return 404;
    case LifecycleErrorCode.QUEUE_UNAVAILABLE:
      return 503;
    default:
      return 409;
  }
}

function failure(code, error) {
  return { success: false, code, error, status: lifecycleErrorStatus(code) };
}

/**
 * Who is acting, normalized for policy checks and audit.
 *
 * @param {{ id: string, projectRole?: string|null, platformRole?: string|null,
 *   isPlatformAdmin?: boolean, source?: string }} actor
 */
function toViewer(actor) {
  return { role: actor.projectRole ?? null, isPlatformAdmin: Boolean(actor.isPlatformAdmin) };
}

function sourceFor(actor) {
  if (actor.source) {
    return actor.source;
  }
  if (actor.isPlatformAdmin) {
    return LifecycleSource.ADMIN;
  }
  return actor.projectRole === 'MAINTAINER' ? LifecycleSource.MAINTAINER : LifecycleSource.OWNER;
}

function normalizeIdempotencyKey(value) {
  if (value === undefined || value === null || value === '') {
    return { key: null };
  }
  if (typeof value !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(value)) {
    return { error: 'Idempotency key must be 8-128 letters, digits, or . _ : -' };
  }
  return { key: value };
}

// A resize changes limits in place, so the app keeps showing as running meanwhile.
const ACTIONS_KEEPING_OBSERVED_STATE = new Set([LifecycleAction.RESIZE]);

// Legacy projects have no stored lifecycle subdocument; version 0 must match them too.
function versionFilter(version) {
  return version === 0
    ? { $or: [{ 'lifecycle.version': 0 }, { 'lifecycle.version': { $exists: false } }] }
    : { 'lifecycle.version': version };
}

/**
 * Accept a pause, resume or restart request and queue it for the worker.
 *
 * @param {{ projectId: unknown, action: string, actor: object, reason?: string,
 *   idempotencyKey?: string, correlationId?: string, sourceIp?: string, scheduleId?: unknown }} params
 * @returns {Promise<{ success: true, operation: object, duplicate?: boolean, queued: boolean }
 *   | { success: false, code: string, error: string, status: number }>}
 */
export async function requestLifecycleOperation(params, deps = defaultDeps) {
  const { projectId, action, actor, correlationId = null, sourceIp, scheduleId = null } = params;
  const jobType = ACTION_JOB[action];
  if (!jobType) {
    return failure(LifecycleErrorCode.VALIDATION_FAILED, 'Unknown lifecycle action.');
  }
  const { key: idempotencyKey, error: keyError } = normalizeIdempotencyKey(params.idempotencyKey);
  if (keyError) {
    return failure(LifecycleErrorCode.VALIDATION_FAILED, keyError);
  }
  const reason = sanitizeLifecycleReason(params.reason);

  if (idempotencyKey) {
    const existing = await LifecycleOperation.findOne({ projectId, idempotencyKey }).lean();
    if (existing) {
      return existing.action === action
        ? { success: true, operation: existing, duplicate: true, queued: true }
        : failure(
            LifecycleErrorCode.VALIDATION_FAILED,
            'That idempotency key was already used for a different action.',
          );
    }
  }

  const project = await Project.findById(projectId).lean();
  if (!project) {
    return failure(LifecycleErrorCode.INVALID_STATE, 'Project not found.');
  }

  const availability = getLifecycleActionAvailability(project, toViewer(actor));
  const resumeMode = action === LifecycleAction.RESUME ? (params.resumeMode ?? 'RETAINED') : null;
  if (resumeMode && !RESUME_MODES.has(resumeMode)) {
    return failure(LifecycleErrorCode.VALIDATION_FAILED, 'Unknown resume option.');
  }
  const decision = availability[AVAILABILITY_KEY[action]];
  // Without a retained release only a new deployment can bring the app back.
  const isRecoverableMissingRelease =
    decision.code === LifecycleErrorCode.RELEASE_MISSING &&
    (resumeMode === 'LATEST_COMMIT' || resumeMode === 'REBUILD');
  if (!decision.allowed && !isRecoverableMissingRelease) {
    await auditRefusal({ project, action, actor, code: decision.code, correlationId, sourceIp });
    return failure(decision.code, decision.reason);
  }

  if (action === LifecycleAction.RESUME) {
    const capacityRefusal = await checkResumeCapacity(project);
    if (capacityRefusal) {
      await auditRefusal({
        project,
        action,
        actor,
        code: LifecycleErrorCode.CAPACITY_UNAVAILABLE,
        correlationId,
        sourceIp,
      });
      return failure(LifecycleErrorCode.CAPACITY_UNAVAILABLE, capacityRefusal);
    }
  }

  const currentVersion = project.lifecycle?.version ?? 0;
  const fenceVersion = currentVersion + 1;
  const now = deps.now();
  const source = sourceFor(actor);

  let operation;
  try {
    operation = await LifecycleOperation.create({
      projectId: project._id,
      action,
      source,
      actorId: actor.id && mongoose.isValidObjectId(actor.id) ? actor.id : null,
      actorRole: actor.platformRole ?? actor.projectRole ?? null,
      reason,
      fenceVersion,
      idempotencyKey,
      correlationId,
      scheduleId,
      deploymentId: action === LifecycleAction.RESUME ? project.activeDeploymentId : null,
      resumeMode,
    });
  } catch (error) {
    if (error?.code === 11000 && idempotencyKey) {
      // Two requests with one key raced; the other one won.
      const existing = await LifecycleOperation.findOne({ projectId, idempotencyKey }).lean();
      return { success: true, operation: existing, duplicate: true, queued: true };
    }
    throw error;
  }

  const set = {
    'lifecycle.version': fenceVersion,
    'lifecycle.pendingOperationId': operation._id,
    'lifecycle.lastOperationId': operation._id,
    'lifecycle.lastError': null,
    'lifecycle.observedAt': now,
  };
  if (!ACTIONS_KEEPING_OBSERVED_STATE.has(action)) {
    set['lifecycle.observedState'] = ACTION_OBSERVED_STATE[action];
  }
  if (action === LifecycleAction.PAUSE) {
    Object.assign(set, {
      'lifecycle.desiredState': DesiredRuntimeState.PAUSED,
      'lifecycle.pausedAt': now,
      'lifecycle.pausedBy': operation.actorId,
      'lifecycle.pauseReason': reason,
      'lifecycle.pauseSource': source,
    });
  }

  const claimed = await Project.updateOne(
    {
      _id: project._id,
      ...versionFilter(currentVersion),
      // Matches null and a missing field alike.
      'lifecycle.pendingOperationId': null,
    },
    { $set: set },
  );
  if (claimed.matchedCount === 0) {
    await LifecycleOperation.updateOne(
      { _id: operation._id },
      {
        $set: {
          status: LifecycleOperationStatus.CANCELLED,
          stage: 'CONFLICT',
          completedAt: now,
          error: {
            code: LifecycleErrorCode.OPERATION_CONFLICT,
            message: 'Another lifecycle change was accepted first.',
          },
        },
      },
    );
    return failure(
      LifecycleErrorCode.OPERATION_CONFLICT,
      'Another lifecycle change was accepted first. Refresh and try again.',
    );
  }

  if (action === LifecycleAction.PAUSE) {
    await cancelPreActivationDeployments(project._id, actor, { correlationId, sourceIp }, deps);
  }

  await writeAuditEvent({
    action: `project.lifecycle.${action.toLowerCase()}.requested`,
    outcome: AuditOutcome.SUCCESS,
    actorId: operation.actorId,
    actorRole: operation.actorRole,
    targetType: 'project',
    targetId: project._id.toString(),
    sourceIp,
    correlationId,
    metadata: {
      operationId: operation._id.toString(),
      source,
      reason,
      fenceVersion,
    },
  });

  // A person acting by hand overrides any one-time plan they made earlier.
  if (
    source !== LifecycleSource.SCHEDULE &&
    action !== LifecycleAction.RESTART &&
    action !== LifecycleAction.RESIZE
  ) {
    await LifecycleSchedule.updateMany(
      { projectId: project._id, kind: ScheduleKind.ONE_TIME, enabled: true },
      { $set: { enabled: false, nextRunAt: null } },
    );
  }

  if (resumeMode && resumeMode !== 'RETAINED') {
    return startDeploymentResume({ project, operation, resumeMode, params, deps });
  }

  const queued = await dispatchOperation(operation, deps);
  return { success: true, operation: operation.toObject(), queued };
}

const RESUME_MODES = new Set(['RETAINED', 'LATEST_COMMIT', 'RELEASE', 'REBUILD']);

/**
 * Resume through a normal gated deployment: the latest commit, another
 * retained release, or a rebuild of the paused release's exact commit when
 * its image is gone. Approval, quota, builder and freeze checks all apply.
 * The deployment carries the operation's fencing version; the pipeline makes
 * the app RUNNING only when that release goes live, so the paused page stays
 * up until then and any failure leaves the app paused.
 */
async function startDeploymentResume({ project, operation, resumeMode, params, deps }) {
  const lifecycleIntent = { operationId: operation._id, fenceVersion: operation.fenceVersion };
  const common = {
    actorId: params.actor.id,
    sourceIp: params.sourceIp,
    correlationId: params.correlationId ?? null,
  };
  let result;
  if (resumeMode === 'RELEASE') {
    const targetId = params.targetDeploymentId;
    if (typeof targetId !== 'string' || !mongoose.isValidObjectId(targetId)) {
      await finishAcceptedOperation(operation, {
        status: LifecycleOperationStatus.FAILED,
        error: { code: LifecycleErrorCode.VALIDATION_FAILED, message: 'Choose a release.' },
      });
      return failure(LifecycleErrorCode.VALIDATION_FAILED, 'Choose a release.');
    }
    result = await deps.rollbackDeployment(project._id, targetId, params.actor.id, {
      ...common,
      lifecycleIntent,
    });
  } else {
    let commitSha = null;
    if (resumeMode === 'REBUILD') {
      const retained = project.activeDeploymentId
        ? await Deployment.findById(project.activeDeploymentId).select('commitSha').lean()
        : null;
      commitSha = retained?.commitSha ?? null;
      if (!commitSha) {
        result = { success: false, error: 'There is no retained release commit to rebuild.' };
      }
    }
    result ??= await deps.createDeployment({
      projectId: project._id,
      ...common,
      commitSha,
      lifecycleIntent,
    });
  }

  if (!result.success) {
    const code = result.code ?? LifecycleErrorCode.INVALID_STATE;
    await finishAcceptedOperation(operation, {
      status: LifecycleOperationStatus.FAILED,
      error: { code, message: String(result.error).slice(0, 500) },
    });
    return failure(code, result.error);
  }

  await LifecycleOperation.updateOne(
    { _id: operation._id },
    {
      $set: {
        viaDeploymentId: result.deployment._id,
        status: LifecycleOperationStatus.RUNNING,
        stage: 'DEPLOYING',
        startedAt: deps.now(),
        heartbeatAt: deps.now(),
      },
    },
  );
  return {
    success: true,
    operation: { ...operation.toObject(), viaDeploymentId: result.deployment._id },
    deployment: result.deployment,
    queued: true,
  };
}

/** Close an operation the web accepted but could not start; the app stays paused. */
async function finishAcceptedOperation(operation, { status, error }) {
  const now = new Date();
  await LifecycleOperation.updateOne(
    { _id: operation._id },
    { $set: { status, stage: status, completedAt: now, error } },
  );
  await Project.updateOne(
    {
      _id: operation.projectId,
      'lifecycle.version': operation.fenceVersion,
      'lifecycle.pendingOperationId': operation._id,
    },
    {
      $set: {
        'lifecycle.pendingOperationId': null,
        'lifecycle.observedState': RuntimeState.PAUSED,
        'lifecycle.lastError': { ...error, at: now },
      },
    },
  );
}

/**
 * Queue an accepted operation. Failure is not fatal: the operation stays
 * ACCEPTED and the worker reconciler dispatches it once Redis is back.
 */
export async function dispatchOperation(operation, deps = defaultDeps) {
  const queue = deps.getLifecycleQueue();
  if (!queue) {
    logger.warn('Lifecycle: queue unavailable, operation left for reconciliation', {
      operationId: operation._id.toString(),
    });
    return false;
  }
  try {
    await deps.enqueueJob(
      queue,
      ACTION_JOB[operation.action],
      {
        version: 1,
        correlationId: operation.correlationId ?? 'lifecycle',
        actorId: operation.actorId?.toString() ?? 'system',
        actorRole: operation.actorRole ?? 'system',
        projectId: operation.projectId.toString(),
        operationId: operation._id.toString(),
      },
      { jobId: `lifecycle-${operation._id.toString()}` },
    );
  } catch (error) {
    logger.warn('Lifecycle: enqueue failed, operation left for reconciliation', {
      operationId: operation._id.toString(),
      error: error.message,
    });
    return false;
  }
  await LifecycleOperation.updateOne(
    { _id: operation._id },
    { $set: { dispatchedAt: deps.now() } },
  );
  return true;
}

async function cancelPreActivationDeployments(projectId, actor, opts, deps) {
  const inFlight = await Deployment.find({
    projectId,
    status: { $in: PRE_ACTIVATION_STATUSES },
  })
    .select('_id')
    .lean();
  for (const deployment of inFlight) {
    try {
      await deps.cancelDeployment(deployment._id, projectId, actor.id ?? null, opts);
    } catch (error) {
      // The worker's admission recheck still stops it before routing.
      logger.warn('Lifecycle: could not cancel in-flight deployment', {
        deploymentId: deployment._id.toString(),
        error: error.message,
      });
    }
  }
  return inFlight.length;
}

/**
 * Early capacity refusal for resume. The worker repeats the check with a
 * reservation, so two resumes racing past this one cannot both start.
 */
async function checkResumeCapacity(project) {
  const [running, quota] = await Promise.all([
    countRunningApps(project.ownerId),
    resolveUserQuota(project.ownerId),
  ]);
  if (running >= quota.maxRunningApps) {
    return `The project owner already has ${running} of ${quota.maxRunningApps} running apps. Pause or delete another app before resuming this one.`;
  }
  return null;
}

async function auditRefusal({ project, action, actor, code, correlationId, sourceIp }) {
  await writeAuditEvent({
    action: `project.lifecycle.${action.toLowerCase()}.requested`,
    outcome: AuditOutcome.DENIED,
    actorId: actor.id && mongoose.isValidObjectId(actor.id) ? actor.id : null,
    actorRole: actor.platformRole ?? actor.projectRole ?? null,
    targetType: 'project',
    targetId: project._id.toString(),
    sourceIp,
    correlationId,
    metadata: { code },
  }).catch(() => {});
}

/**
 * Freeze or unfreeze deployments for one project. Completes in the request:
 * nothing about the running app changes. Freezing cancels deployments that
 * have not reached activation; the pipeline's pre-routing check stops any
 * that are already deploying.
 *
 * @param {{ projectId: unknown, enabled: boolean, actor: object, reason?: string,
 *   expiresAt?: string|Date|null, correlationId?: string, sourceIp?: string,
 *   expectedVersion?: number }} params
 */
export async function setDeploymentFreeze(params, deps = defaultDeps) {
  const { projectId, enabled, actor, correlationId = null, sourceIp } = params;
  const project = await Project.findById(projectId).lean();
  if (!project) {
    return failure(LifecycleErrorCode.INVALID_STATE, 'Project not found.');
  }
  const availability = getLifecycleActionAvailability(project, toViewer(actor));
  const decision = enabled ? availability.freeze : availability.unfreeze;
  if (!decision.allowed) {
    return failure(decision.code, decision.reason);
  }

  const now = deps.now();
  let expiresAt = null;
  if (enabled && params.expiresAt) {
    expiresAt = new Date(params.expiresAt);
    const maxExpiry = now.getTime() + MAX_FREEZE_DAYS * 24 * 60 * 60 * 1000;
    if (Number.isNaN(expiresAt.getTime()) || expiresAt <= now || expiresAt.getTime() > maxExpiry) {
      return failure(
        LifecycleErrorCode.VALIDATION_FAILED,
        `Freeze expiry must be in the future and within ${MAX_FREEZE_DAYS} days.`,
      );
    }
  }
  const reason = enabled ? sanitizeLifecycleReason(params.reason) : null;
  const currentVersion = project.deploymentFreeze?.version ?? 0;
  if (params.expectedVersion !== undefined && params.expectedVersion !== currentVersion) {
    return failure(
      LifecycleErrorCode.OPERATION_CONFLICT,
      'The freeze changed since you loaded the page. Refresh and try again.',
    );
  }
  const nextVersion = currentVersion + 1;
  const actorId = actor.id && mongoose.isValidObjectId(actor.id) ? actor.id : null;

  const updated = await Project.updateOne(
    {
      _id: project._id,
      ...(currentVersion === 0
        ? {
            $or: [
              { 'deploymentFreeze.version': 0 },
              { 'deploymentFreeze.version': { $exists: false } },
            ],
          }
        : { 'deploymentFreeze.version': currentVersion }),
    },
    {
      $set: {
        'deploymentFreeze.enabled': Boolean(enabled),
        'deploymentFreeze.actorId': actorId,
        'deploymentFreeze.reason': reason,
        'deploymentFreeze.at': now,
        'deploymentFreeze.expiresAt': expiresAt,
        'deploymentFreeze.version': nextVersion,
      },
    },
  );
  if (updated.matchedCount === 0) {
    return failure(
      LifecycleErrorCode.OPERATION_CONFLICT,
      'The freeze changed while saving. Refresh and try again.',
    );
  }

  const action = enabled ? LifecycleAction.FREEZE : LifecycleAction.UNFREEZE;
  const operation = await LifecycleOperation.create({
    projectId: project._id,
    action,
    source: sourceFor(actor),
    actorId,
    actorRole: actor.platformRole ?? actor.projectRole ?? null,
    reason,
    fenceVersion: nextVersion,
    correlationId,
    status: LifecycleOperationStatus.SUCCEEDED,
    stage: 'DONE',
    startedAt: now,
    completedAt: now,
    resultSummary: enabled
      ? expiresAt
        ? `Deployments frozen until ${expiresAt.toISOString()}.`
        : 'Deployments frozen.'
      : 'Deployments unfrozen. Missed pushes were not deployed.',
  });

  const cancelled = enabled
    ? await cancelPreActivationDeployments(project._id, actor, { correlationId, sourceIp }, deps)
    : 0;

  await writeAuditEvent({
    action: enabled ? 'project.deployments.frozen' : 'project.deployments.unfrozen',
    outcome: AuditOutcome.SUCCESS,
    actorId,
    actorRole: operation.actorRole,
    targetType: 'project',
    targetId: project._id.toString(),
    sourceIp,
    correlationId,
    metadata: {
      operationId: operation._id.toString(),
      reason,
      expiresAt: expiresAt?.toISOString() ?? null,
      cancelledDeployments: cancelled,
      freezeVersion: nextVersion,
    },
  });

  return { success: true, operation: operation.toObject(), cancelledDeployments: cancelled };
}

/**
 * Everything the project page needs to render lifecycle controls.
 *
 * @param {object} project - lean project
 * @param {{ projectRole?: string|null, isPlatformAdmin?: boolean }} viewer
 */
export async function getLifecycleView(project, viewer, deps = defaultDeps) {
  const availability = getLifecycleActionAvailability(project, {
    role: viewer.projectRole ?? null,
    isPlatformAdmin: Boolean(viewer.isPlatformAdmin),
  });
  const [pendingOperation, recentOperations, activeDeployment, platformFreeze, schedules] =
    await Promise.all([
      project.lifecycle?.pendingOperationId
        ? LifecycleOperation.findById(project.lifecycle.pendingOperationId).lean()
        : null,
      LifecycleOperation.find({ projectId: project._id }).sort({ createdAt: -1 }).limit(5).lean(),
      project.activeDeploymentId
        ? Deployment.findById(project.activeDeploymentId)
            .select('sequenceNumber commitSha status activeContainerId completedAt')
            .lean()
        : null,
      deps.getPlatformDeploymentFreeze().catch(() => null),
      listLifecycleSchedules(project._id),
    ]);
  const skipped = project.deploymentFreeze?.lastSkipped ?? null;
  // A skipped push already running (deployed explicitly since) is not news.
  const skippedCommit =
    skipped && skipped.commitSha !== activeDeployment?.commitSha ? skipped : null;
  const lastOperation = recentOperations[0] ?? null;
  return {
    state: availability.state,
    availability,
    pendingOperation,
    lastFailedOperation:
      lastOperation?.status === LifecycleOperationStatus.FAILED ? lastOperation : null,
    recentOperations,
    activeDeployment,
    isFrozen: isProjectFreezeActive(project),
    freeze: project.deploymentFreeze ?? null,
    pause: {
      at: project.lifecycle?.pausedAt ?? null,
      reason: project.lifecycle?.pauseReason ?? null,
      source: project.lifecycle?.pauseSource ?? null,
    },
    lastError: project.lifecycle?.lastError ?? null,
    skippedCommit,
    platformFreeze,
    // Unknown is shown as unknown, never as "not frozen".
    platformFreezeKnown: platformFreeze !== null,
    schedules,
  };
}

/** Lifecycle history for one project, newest first. */
export async function listLifecycleOperations(projectId, { page = 1, limit = 20 } = {}) {
  const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 20, 1), 100);
  const safePage = Math.max(Number.parseInt(page, 10) || 1, 1);
  const [operations, total] = await Promise.all([
    LifecycleOperation.find({ projectId })
      .sort({ createdAt: -1 })
      .skip((safePage - 1) * safeLimit)
      .limit(safeLimit)
      .select('-idempotencyKey -correlationId')
      .lean(),
    LifecycleOperation.countDocuments({ projectId }),
  ]);
  return { operations, total, page: safePage, limit: safeLimit };
}

/** Operations a crash or Redis outage may have stranded; used by admin views. */
export function countPendingOperations() {
  return LifecycleOperation.countDocuments({
    status: { $in: PENDING_LIFECYCLE_OPERATION_STATUSES },
  });
}

const BULK_ACTIONS = new Set([LifecycleAction.PAUSE, LifecycleAction.RESUME]);
export const BULK_LIFECYCLE_LIMIT = 50;
const BULK_CONCURRENCY = 4;

/**
 * Pause or resume an explicit list of projects as a platform administrator.
 * Each project goes through the same request path as a single action, so
 * archived, suspended or already-paused projects are refused per project and
 * reported, never skipped silently. A failure on one project never stops the
 * rest.
 *
 * @param {{ projectIds: unknown, action: string, actor: { id: string },
 *   reason?: string, correlationId?: string, sourceIp?: string }} params
 * @returns {Promise<{ success: true, results: Array<{ projectId: string, name: string|null,
 *   success: boolean, code: string|null, message: string }> }
 *   | { success: false, code: string, error: string, status: number }>}
 */
export async function requestBulkLifecycleOperation(params, deps = defaultDeps) {
  const { action, actor, correlationId = null, sourceIp } = params;
  if (!BULK_ACTIONS.has(action)) {
    return failure(LifecycleErrorCode.VALIDATION_FAILED, 'Bulk actions are pause and resume.');
  }
  const rawIds = Array.isArray(params.projectIds) ? params.projectIds : [params.projectIds];
  const projectIds = [
    ...new Set(rawIds.filter((id) => typeof id === 'string' && mongoose.isValidObjectId(id))),
  ];
  if (projectIds.length === 0) {
    return failure(LifecycleErrorCode.VALIDATION_FAILED, 'Select at least one project.');
  }
  if (projectIds.length > BULK_LIFECYCLE_LIMIT) {
    return failure(
      LifecycleErrorCode.VALIDATION_FAILED,
      `Select at most ${BULK_LIFECYCLE_LIMIT} projects at a time.`,
    );
  }
  const reason = sanitizeLifecycleReason(params.reason);
  if (!reason) {
    return failure(
      LifecycleErrorCode.VALIDATION_FAILED,
      'Give a reason; owners see it in their history.',
    );
  }

  const names = new Map(
    (
      await Project.find({ _id: { $in: projectIds } })
        .select('name')
        .lean()
    ).map((p) => [p._id.toString(), p.name]),
  );
  const adminActor = { id: actor.id, isPlatformAdmin: true, source: LifecycleSource.ADMIN };
  const results = new Array(projectIds.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(BULK_CONCURRENCY, projectIds.length) },
    async () => {
      while (next < projectIds.length) {
        const index = next;
        next += 1;
        const projectId = projectIds[index];
        const name = names.get(projectId) ?? null;
        if (!name) {
          results[index] = {
            projectId,
            name,
            success: false,
            code: LifecycleErrorCode.INVALID_STATE,
            message: 'Project not found.',
          };
          continue;
        }
        try {
          const result = await requestLifecycleOperation(
            { projectId, action, actor: adminActor, reason, correlationId, sourceIp },
            deps,
          );
          results[index] = result.success
            ? {
                projectId,
                name,
                success: true,
                code: null,
                message: result.queued
                  ? 'Requested.'
                  : 'Saved; it starts when the worker reconnects.',
              }
            : { projectId, name, success: false, code: result.code, message: result.error };
        } catch (error) {
          logger.error('Bulk lifecycle request failed for a project', {
            projectId,
            action,
            correlationId,
            error: error.message,
          });
          results[index] = {
            projectId,
            name,
            success: false,
            code: LifecycleErrorCode.INVALID_STATE,
            message: 'The request could not be recorded. Try this project again.',
          };
        }
      }
    },
  );
  await Promise.all(workers);

  await writeAuditEvent({
    action: `admin.projects.lifecycle.bulk_${action.toLowerCase()}`,
    outcome: results.every((r) => r.success) ? AuditOutcome.SUCCESS : AuditOutcome.FAILURE,
    actorId: actor.id,
    targetType: 'project',
    targetId: null,
    sourceIp,
    correlationId,
    metadata: {
      reason,
      requested: results.length,
      succeeded: results.filter((r) => r.success).length,
      projectIds,
    },
  });
  return { success: true, results };
}

/**
 * Platform-wide lifecycle counts for the admin projects page. Each count is a
 * cheap indexed query; a failed one shows as unknown instead of zero.
 */
export async function getLifecycleCounts() {
  const notArchived = { status: { $ne: 'ARCHIVED' } };
  const paused = { 'lifecycle.desiredState': DesiredRuntimeState.PAUSED };
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const queries = {
    running: () =>
      Project.countDocuments({
        status: 'ACTIVE',
        activeDeploymentId: { $ne: null },
        'lifecycle.desiredState': { $ne: DesiredRuntimeState.PAUSED },
      }),
    paused: () => Project.countDocuments({ ...notArchived, ...paused }),
    suspended: () => Project.countDocuments({ status: 'SUSPENDED' }),
    notDeployed: () => Project.countDocuments({ ...notArchived, activeDeploymentId: null }),
    frozen: () => Project.countDocuments({ ...notArchived, 'deploymentFreeze.enabled': true }),
    pendingOperations: () => countPendingOperations(),
    failedOperations: () =>
      LifecycleOperation.countDocuments({
        status: LifecycleOperationStatus.FAILED,
        completedAt: { $gte: since },
      }),
  };
  const entries = await Promise.all(
    Object.entries(queries).map(async ([key, run]) => {
      try {
        return [key, await run()];
      } catch (error) {
        logger.warn('Lifecycle count unavailable', { key, error: error.message });
        return [key, null];
      }
    }),
  );
  return Object.fromEntries(entries);
}

/** A project's schedules, newest first. */
export function listLifecycleSchedules(projectId) {
  return LifecycleSchedule.find({ projectId }).sort({ createdAt: -1 }).lean();
}

/**
 * Plan a pause or resume. Owners and platform administrators only, the same
 * as the actions themselves; the run is checked against policy again when it
 * fires.
 */
export async function createLifecycleSchedule(params, deps = defaultDeps) {
  const { projectId, actor, input, correlationId = null, sourceIp } = params;
  const project = await Project.findById(projectId).lean();
  if (!project) {
    return failure(LifecycleErrorCode.INVALID_STATE, 'Project not found.');
  }
  const isOwner = actor.projectRole === 'OWNER' || actor.isPlatformAdmin;
  if (!isOwner) {
    return failure(
      LifecycleErrorCode.FORBIDDEN,
      'Only the project owner or a platform administrator can do this.',
    );
  }
  if (project.status === 'ARCHIVED') {
    return failure(LifecycleErrorCode.ARCHIVED, 'Archived projects are read-only.');
  }
  const now = deps.now();
  const { value, error } = normalizeScheduleInput(input, { now });
  if (error) {
    return failure(LifecycleErrorCode.VALIDATION_FAILED, error);
  }
  const count = await LifecycleSchedule.countDocuments({ projectId: project._id, enabled: true });
  if (count >= MAX_SCHEDULES_PER_PROJECT) {
    return failure(
      LifecycleErrorCode.VALIDATION_FAILED,
      `A project can have at most ${MAX_SCHEDULES_PER_PROJECT} active schedules.`,
    );
  }
  const nextRunAt = nextScheduleRun(value, now.getTime());
  const schedule = await LifecycleSchedule.create({
    projectId: project._id,
    ...value,
    nextRunAt,
    enabled: Boolean(nextRunAt),
    createdBy: actor.id,
  });
  await writeAuditEvent({
    action: 'project.lifecycle.schedule_created',
    outcome: AuditOutcome.SUCCESS,
    actorId: actor.id,
    targetType: 'project',
    targetId: project._id.toString(),
    sourceIp,
    correlationId,
    metadata: {
      scheduleId: schedule._id.toString(),
      scheduleAction: value.action,
      kind: value.kind,
      timezone: value.timezone,
      localTime: value.localTime,
      daysOfWeek: value.daysOfWeek,
      nextRunAt: nextRunAt?.toISOString() ?? null,
    },
  });
  return { success: true, schedule: schedule.toObject() };
}

export async function deleteLifecycleSchedule(params) {
  const { projectId, scheduleId, actor, correlationId = null, sourceIp } = params;
  if (actor.projectRole !== 'OWNER' && !actor.isPlatformAdmin) {
    return failure(
      LifecycleErrorCode.FORBIDDEN,
      'Only the project owner or a platform administrator can do this.',
    );
  }
  if (!mongoose.isValidObjectId(scheduleId)) {
    return failure(LifecycleErrorCode.VALIDATION_FAILED, 'Schedule not found.');
  }
  // Scoped to the project from the route, so another project's schedule id
  // matches nothing.
  const deleted = await LifecycleSchedule.findOneAndDelete({ _id: scheduleId, projectId }).lean();
  if (!deleted) {
    return failure(LifecycleErrorCode.VALIDATION_FAILED, 'Schedule not found.');
  }
  await writeAuditEvent({
    action: 'project.lifecycle.schedule_deleted',
    outcome: AuditOutcome.SUCCESS,
    actorId: actor.id,
    targetType: 'project',
    targetId: projectId.toString(),
    sourceIp,
    correlationId,
    metadata: { scheduleId: deleted._id.toString(), scheduleAction: deleted.action },
  });
  return { success: true };
}
