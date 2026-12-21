import { LifecycleAction, LifecycleErrorCode } from '@hellodeploy/contracts';

import { asyncHandler } from '../utils/async-handler.js';
import { env } from '../config/env.js';
import {
  createLifecycleSchedule,
  deleteLifecycleSchedule,
  getLifecycleView,
  listLifecycleOperations,
  requestLifecycleOperation,
  setDeploymentFreeze,
} from '../services/lifecycle.service.js';

const ACCEPTED_COPY = Object.freeze({
  [LifecycleAction.PAUSE]:
    'Pause requested. Visitors will see a paused page, then the app stops. This page updates when it finishes.',
  [LifecycleAction.RESUME]:
    'Resume requested. The app keeps showing the paused page until the release passes its health check.',
  [LifecycleAction.RESTART]:
    'Restart requested. The app may be briefly unavailable while it restarts and is health-checked.',
});

const RESUME_DEPLOYMENT_COPY =
  'Resume started as a new deployment. The app stays paused until that deployment is live.';

/** Lifecycle controls stay hidden until the operator turns the feature on. */
export function requireLifecycleControls(req, res, next) {
  if (env.LIFECYCLE_CONTROLS_ENABLED) {
    return next();
  }
  if (wantsJson(req)) {
    return res
      .status(404)
      .json({ error: { code: LifecycleErrorCode.FEATURE_DISABLED, message: 'Not found.' } });
  }
  return res.status(404).render('pages/error', {
    title: 'Not Found',
    layout: 'layouts/main',
    canRetry: false,
    message: 'Page not found.',
  });
}

function wantsJson(req) {
  return req.accepts(['html', 'json']) === 'json';
}

function actorFrom(req) {
  return { id: req.session.user.id, projectRole: req.membership.role };
}

function projectPath(project) {
  return `/projects/${project.slug}`;
}

function respondFailure(req, res, result) {
  if (wantsJson(req)) {
    return res.status(result.status).json({ error: { code: result.code, message: result.error } });
  }
  req.flash('error', result.error);
  return res.redirect(`${projectPath(req.project)}#application-lifecycle`);
}

function handleAction(action) {
  return asyncHandler(async (req, res) => {
    const result = await requestLifecycleOperation({
      projectId: req.project._id,
      action,
      actor: actorFrom(req),
      reason: typeof req.body.reason === 'string' ? req.body.reason : null,
      idempotencyKey: req.get('idempotency-key') ?? req.body.idempotencyKey,
      resumeMode: action === LifecycleAction.RESUME ? req.body.resumeMode || undefined : undefined,
      // Only a plain string can reach a query; an object here could carry
      // query operators.
      targetDeploymentId:
        typeof req.body.targetDeploymentId === 'string' ? req.body.targetDeploymentId : undefined,
      correlationId: req.correlationId,
      sourceIp: req.ip,
    });
    if (!result.success) {
      return respondFailure(req, res, result);
    }

    if (wantsJson(req)) {
      return res.status(result.duplicate ? 200 : 202).json({
        operation: toPublicOperation(result.operation),
        queued: result.queued,
      });
    }
    if (result.deployment) {
      req.flash('success', RESUME_DEPLOYMENT_COPY);
      return res.redirect(`${projectPath(req.project)}/deployments/${result.deployment._id}`);
    }
    req.flash(
      result.queued ? 'success' : 'info',
      result.queued
        ? ACCEPTED_COPY[action]
        : 'Request saved, but the job queue is unavailable. It will start automatically when the worker reconnects.',
    );
    return res.redirect(`${projectPath(req.project)}#application-lifecycle`);
  });
}

export const postPauseApplication = handleAction(LifecycleAction.PAUSE);
export const postResumeApplication = handleAction(LifecycleAction.RESUME);
export const postRestartApplication = handleAction(LifecycleAction.RESTART);

function handleFreeze(enabled) {
  return asyncHandler(async (req, res) => {
    const expectedVersion = Number.parseInt(req.body.expectedVersion, 10);
    const result = await setDeploymentFreeze({
      projectId: req.project._id,
      enabled,
      actor: actorFrom(req),
      reason: typeof req.body.reason === 'string' ? req.body.reason : null,
      expiresAt: enabled ? freezeExpiryFrom(req.body) : null,
      expectedVersion: Number.isInteger(expectedVersion) ? expectedVersion : undefined,
      correlationId: req.correlationId,
      sourceIp: req.ip,
    });
    if (!result.success) {
      return respondFailure(req, res, result);
    }
    if (wantsJson(req)) {
      return res.status(200).json({
        frozen: enabled,
        cancelledDeployments: result.cancelledDeployments ?? 0,
      });
    }
    const cancelled = result.cancelledDeployments ?? 0;
    const cancelledNote =
      cancelled > 0
        ? ` ${cancelled} deployment${cancelled === 1 ? '' : 's'} that had not gone live ${cancelled === 1 ? 'was' : 'were'} cancelled.`
        : '';
    req.flash(
      'success',
      enabled
        ? `Deployments frozen. The live app keeps running; new pushes are recorded but not deployed.${cancelledNote}`
        : 'Deployments unfrozen. Skipped pushes are not replayed; deploy the latest commit when ready.',
    );
    return res.redirect(`${projectPath(req.project)}#deployment-freeze`);
  });
}

// Fixed durations avoid guessing the browser's timezone for a datetime-local
// value; the JSON API may send an absolute ISO time instead.
const FREEZE_DURATION_HOURS = new Set([1, 4, 24, 72, 168]);

function freezeExpiryFrom(body) {
  const hours = Number.parseInt(body.expiresInHours, 10);
  if (FREEZE_DURATION_HOURS.has(hours)) {
    return new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
  }
  return typeof body.expiresAt === 'string' && body.expiresAt ? body.expiresAt : null;
}

export const postFreezeDeployments = handleFreeze(true);
export const postUnfreezeDeployments = handleFreeze(false);

export const postCreateSchedule = asyncHandler(async (req, res) => {
  const result = await createLifecycleSchedule({
    projectId: req.project._id,
    actor: actorFrom(req),
    input: {
      action: req.body.action,
      kind: req.body.kind,
      timezone: req.body.timezone,
      localTime: req.body.localTime,
      localDate: req.body.localDate,
      daysOfWeek: req.body.daysOfWeek,
    },
    correlationId: req.correlationId,
    sourceIp: req.ip,
  });
  if (!result.success) {
    if (wantsJson(req)) {
      return res
        .status(result.status)
        .json({ error: { code: result.code, message: result.error } });
    }
    req.flash('error', result.error);
    return res.redirect(`${projectPath(req.project)}#lifecycle-schedules`);
  }
  if (wantsJson(req)) {
    return res.status(201).json({ schedule: toPublicSchedule(result.schedule) });
  }
  req.flash('success', 'Schedule saved. It is checked again when it runs.');
  return res.redirect(`${projectPath(req.project)}#lifecycle-schedules`);
});

export const postDeleteSchedule = asyncHandler(async (req, res) => {
  const result = await deleteLifecycleSchedule({
    projectId: req.project._id,
    scheduleId: req.params.scheduleId,
    actor: actorFrom(req),
    correlationId: req.correlationId,
    sourceIp: req.ip,
  });
  if (wantsJson(req)) {
    return result.success
      ? res.status(204).end()
      : res.status(result.status).json({ error: { code: result.code, message: result.error } });
  }
  req.flash(
    result.success ? 'success' : 'error',
    result.success ? 'Schedule removed.' : result.error,
  );
  return res.redirect(`${projectPath(req.project)}#lifecycle-schedules`);
});

function toPublicSchedule(schedule) {
  return {
    id: schedule._id.toString(),
    action: schedule.action,
    kind: schedule.kind,
    timezone: schedule.timezone,
    localTime: schedule.localTime,
    localDate: schedule.localDate,
    daysOfWeek: schedule.daysOfWeek,
    nextRunAt: schedule.nextRunAt,
    enabled: schedule.enabled,
    lastResult: schedule.lastResult ?? null,
  };
}

/** JSON state for the project page's live status line. */
export const getLifecycleStatus = asyncHandler(async (req, res) => {
  const view = await getLifecycleView(req.project, { projectRole: req.membership.role });
  res.set('Cache-Control', 'no-store');
  res.json({
    state: view.state,
    isFrozen: view.isFrozen,
    pendingOperation: view.pendingOperation ? toPublicOperation(view.pendingOperation) : null,
    lastFailedOperation: view.lastFailedOperation
      ? toPublicOperation(view.lastFailedOperation)
      : null,
    actions: Object.fromEntries(
      ['pause', 'resume', 'restart', 'freeze', 'unfreeze'].map((key) => [
        key,
        { allowed: view.availability[key].allowed, reason: view.availability[key].reason },
      ]),
    ),
  });
});

export const getLifecycleHistory = asyncHandler(async (req, res) => {
  const history = await listLifecycleOperations(req.project._id, {
    page: req.query.page,
    limit: req.query.limit,
  });
  if (wantsJson(req)) {
    return res.json({ ...history, operations: history.operations.map(toPublicOperation) });
  }
  return res.render('pages/projects/lifecycle-history', {
    title: `${req.project.name} — application history`,
    project: req.project,
    membership: req.membership,
    ...history,
  });
});

// Only fields that are safe for every project member to see.
function toPublicOperation(operation) {
  return {
    id: operation._id.toString(),
    action: operation.action,
    status: operation.status,
    stage: operation.stage ?? null,
    source: operation.source,
    reason: operation.reason ?? null,
    error: operation.error?.message
      ? { code: operation.error.code ?? null, message: operation.error.message }
      : null,
    viaDeploymentId: operation.viaDeploymentId?.toString() ?? null,
    createdAt: operation.createdAt ?? null,
    completedAt: operation.completedAt ?? null,
  };
}
