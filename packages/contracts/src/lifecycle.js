/**
 * Deployment lifecycle contracts: runtime state, lifecycle operations and the
 * policy that decides which deployments and lifecycle actions are allowed.
 *
 * Pure functions only — the web admission path, the worker's defense-in-depth
 * checks and the UI all read the same answers from here.
 *
 * @module @hellodeploy/contracts/lifecycle
 */

import { ProjectRole, ProjectStatus } from './enums.js';

/** What the owner (or an administrator, or a schedule) wants the runtime to be. */
export const DesiredRuntimeState = Object.freeze({
  RUNNING: 'RUNNING',
  PAUSED: 'PAUSED',
});

/**
 * Runtime state shown to people. Transitional values are written by the worker
 * while it acts; the rest are derived from durable state by
 * `resolveProjectRuntimeState`.
 */
export const RuntimeState = Object.freeze({
  NOT_DEPLOYED: 'NOT_DEPLOYED',
  RUNNING: 'RUNNING',
  PAUSING: 'PAUSING',
  PAUSED: 'PAUSED',
  RESUMING: 'RESUMING',
  RESTARTING: 'RESTARTING',
  UNHEALTHY: 'UNHEALTHY',
  SUSPENDED: 'SUSPENDED',
  ARCHIVED: 'ARCHIVED',
});

/** Values the worker may store in `project.lifecycle.observedState`. */
export const ObservedRuntimeState = Object.freeze({
  RUNNING: RuntimeState.RUNNING,
  PAUSING: RuntimeState.PAUSING,
  PAUSED: RuntimeState.PAUSED,
  RESUMING: RuntimeState.RESUMING,
  RESTARTING: RuntimeState.RESTARTING,
  UNHEALTHY: RuntimeState.UNHEALTHY,
});

const TRANSITIONAL_STATES = new Set([
  RuntimeState.PAUSING,
  RuntimeState.RESUMING,
  RuntimeState.RESTARTING,
]);

export const LifecycleAction = Object.freeze({
  PAUSE: 'PAUSE',
  RESUME: 'RESUME',
  RESTART: 'RESTART',
  RECONCILE: 'RECONCILE',
  // Apply the project's current memory/CPU quota to the live container in place.
  RESIZE: 'RESIZE',
  FREEZE: 'FREEZE',
  UNFREEZE: 'UNFREEZE',
});

/** Actions that the worker carries out (the rest finish in the web request). */
export const RUNTIME_LIFECYCLE_ACTIONS = Object.freeze([
  LifecycleAction.PAUSE,
  LifecycleAction.RESUME,
  LifecycleAction.RESTART,
  LifecycleAction.RECONCILE,
  LifecycleAction.RESIZE,
]);

export const LifecycleOperationStatus = Object.freeze({
  ACCEPTED: 'ACCEPTED',
  RUNNING: 'RUNNING',
  SUCCEEDED: 'SUCCEEDED',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
  SUPERSEDED: 'SUPERSEDED',
});

export const PENDING_LIFECYCLE_OPERATION_STATUSES = Object.freeze([
  LifecycleOperationStatus.ACCEPTED,
  LifecycleOperationStatus.RUNNING,
]);

/** Who asked for a lifecycle change. */
export const LifecycleSource = Object.freeze({
  OWNER: 'OWNER',
  MAINTAINER: 'MAINTAINER',
  ADMIN: 'ADMIN',
  SCHEDULE: 'SCHEDULE',
  SYSTEM: 'SYSTEM',
});

/** Machine-readable refusal and failure codes. Safe to show and to return in JSON. */
export const LifecycleErrorCode = Object.freeze({
  FEATURE_DISABLED: 'FEATURE_DISABLED',
  PAUSED: 'PAUSED',
  FROZEN: 'FROZEN',
  PLATFORM_FROZEN: 'PLATFORM_FROZEN',
  ADMIN_SUSPENDED: 'ADMIN_SUSPENDED',
  ARCHIVED: 'ARCHIVED',
  NOT_DEPLOYED: 'NOT_DEPLOYED',
  INVALID_STATE: 'INVALID_STATE',
  FORBIDDEN: 'FORBIDDEN',
  OPERATION_CONFLICT: 'OPERATION_CONFLICT',
  CAPACITY_UNAVAILABLE: 'CAPACITY_UNAVAILABLE',
  RELEASE_MISSING: 'RELEASE_MISSING',
  RUNTIME_DISABLED: 'RUNTIME_DISABLED',
  ROUTE_FAILED: 'ROUTE_FAILED',
  STOP_FAILED: 'STOP_FAILED',
  START_FAILED: 'START_FAILED',
  HEALTH_CHECK_FAILED: 'HEALTH_CHECK_FAILED',
  SUPERSEDED: 'SUPERSEDED',
  QUEUE_UNAVAILABLE: 'QUEUE_UNAVAILABLE',
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
});

export const LIFECYCLE_REASON_MAX_LENGTH = 300;

/** True when the project's own deployment freeze is in force at `now`. */
export function isProjectFreezeActive(project, now = new Date()) {
  const freeze = project?.deploymentFreeze;
  if (!freeze?.enabled) {
    return false;
  }
  return !freeze.expiresAt || new Date(freeze.expiresAt) > now;
}

/** True when the owner, an admin or a schedule wants the app stopped. */
export function isPauseRequested(project) {
  return project?.lifecycle?.desiredState === DesiredRuntimeState.PAUSED;
}

/**
 * The runtime state to display, by precedence:
 * archived > admin suspension > voluntary pause > worker-reported state > release presence.
 * Maintenance is a routing overlay shown separately, never a runtime state.
 */
export function resolveProjectRuntimeState(project) {
  if (project.status === ProjectStatus.ARCHIVED) {
    return RuntimeState.ARCHIVED;
  }
  if (project.status === ProjectStatus.SUSPENDED) {
    return RuntimeState.SUSPENDED;
  }
  const observed = project.lifecycle?.observedState ?? null;
  if (TRANSITIONAL_STATES.has(observed)) {
    return observed;
  }
  if (isPauseRequested(project)) {
    return observed === RuntimeState.PAUSED ? RuntimeState.PAUSED : RuntimeState.PAUSING;
  }
  if (!project.activeDeploymentId) {
    return RuntimeState.NOT_DEPLOYED;
  }
  return observed === RuntimeState.UNHEALTHY ? RuntimeState.UNHEALTHY : RuntimeState.RUNNING;
}

/**
 * Refusal for a new deployment attempt caused by lifecycle policy, or null.
 * Approval, quota, owner and project-status checks stay where they already are;
 * this covers only voluntary pause, project freeze and platform freeze.
 *
 * `allowPaused` is set only for the explicit "resume with a new deployment"
 * paths, which keep the pause in force until their release goes live.
 *
 * @param {object} project
 * `allowProjectFreeze` is set only for an audited emergency rollback the
 * owner explicitly requested with a reason. It never lifts a pause or a
 * platform freeze.
 *
 * @param {{ platformFreeze?: { enabled?: boolean } | null, allowPaused?: boolean,
 *   allowProjectFreeze?: boolean, now?: Date }} [opts]
 * @returns {{ code: string, message: string } | null}
 */
export function getDeploymentRefusal(project, opts = {}) {
  const {
    platformFreeze = null,
    allowPaused = false,
    allowProjectFreeze = false,
    now = new Date(),
  } = opts;
  if (isPauseRequested(project) && !allowPaused) {
    return {
      code: LifecycleErrorCode.PAUSED,
      message: 'The application is paused, so new deployments are blocked. Resume it first.',
    };
  }
  if (isProjectFreezeActive(project, now) && !allowProjectFreeze) {
    return {
      code: LifecycleErrorCode.FROZEN,
      message: 'Deployments are frozen for this project. Unfreeze deployments to deploy again.',
    };
  }
  if (platformFreeze?.enabled) {
    return {
      code: LifecycleErrorCode.PLATFORM_FROZEN,
      message: 'An administrator has frozen deployments across the platform. Try again later.',
    };
  }
  return null;
}

function refuse(code, reason) {
  return { allowed: false, code, reason };
}

const ALLOWED = Object.freeze({ allowed: true, code: null, reason: null });

/**
 * Which lifecycle actions the viewer may take now, each with a plain-language
 * reason when it is unavailable. Used by the UI (disabled controls explain
 * themselves) and by the service layer (the same answer is enforced).
 *
 * @param {object} project
 * @param {{ role?: string | null, isPlatformAdmin?: boolean }} viewer
 */
export function getLifecycleActionAvailability(project, viewer = {}) {
  const { role = null, isPlatformAdmin = false } = viewer;
  const state = resolveProjectRuntimeState(project);
  const isOwner = role === ProjectRole.OWNER || isPlatformAdmin;
  const canRestartByRole = isOwner || role === ProjectRole.MAINTAINER;
  const hasPendingOperation = Boolean(project.lifecycle?.pendingOperationId);
  const isFrozen = isProjectFreezeActive(project);

  const roleRefusal = refuse(
    LifecycleErrorCode.FORBIDDEN,
    'Only the project owner or a platform administrator can do this.',
  );
  const blockedByStatus = () => {
    if (state === RuntimeState.ARCHIVED) {
      return refuse(LifecycleErrorCode.ARCHIVED, 'Archived projects are read-only.');
    }
    if (state === RuntimeState.SUSPENDED) {
      return refuse(
        LifecycleErrorCode.ADMIN_SUSPENDED,
        'An administrator suspended this project. Only an administrator can lift it.',
      );
    }
    if (hasPendingOperation) {
      return refuse(
        LifecycleErrorCode.OPERATION_CONFLICT,
        'Another lifecycle operation is still running. Wait for it to finish.',
      );
    }
    return null;
  };

  const pause = (() => {
    if (!isOwner) {
      return roleRefusal;
    }
    const statusRefusal = blockedByStatus();
    if (statusRefusal) {
      return statusRefusal;
    }
    // A pause that did not finish (route or stop failure) may be retried.
    if (state === RuntimeState.PAUSED) {
      return refuse(LifecycleErrorCode.INVALID_STATE, 'The application is already paused.');
    }
    if (state === RuntimeState.NOT_DEPLOYED) {
      return refuse(LifecycleErrorCode.NOT_DEPLOYED, 'Deploy the project before pausing it.');
    }
    return ALLOWED;
  })();

  const resume = (() => {
    if (!isOwner) {
      return roleRefusal;
    }
    const statusRefusal = blockedByStatus();
    if (statusRefusal) {
      return statusRefusal;
    }
    if (!isPauseRequested(project)) {
      return refuse(LifecycleErrorCode.INVALID_STATE, 'The application is not paused.');
    }
    if (!project.activeDeploymentId) {
      return refuse(
        LifecycleErrorCode.RELEASE_MISSING,
        'No retained release to resume. Deploy a commit to bring the app back.',
      );
    }
    return ALLOWED;
  })();

  const restart = (() => {
    if (!canRestartByRole) {
      return refuse(
        LifecycleErrorCode.FORBIDDEN,
        'Only owners and maintainers can restart the application.',
      );
    }
    const statusRefusal = blockedByStatus();
    if (statusRefusal) {
      return statusRefusal;
    }
    if (isPauseRequested(project)) {
      return refuse(LifecycleErrorCode.PAUSED, 'Resume the application instead of restarting it.');
    }
    if (state === RuntimeState.NOT_DEPLOYED) {
      return refuse(LifecycleErrorCode.NOT_DEPLOYED, 'There is no running release to restart.');
    }
    return ALLOWED;
  })();

  // A resize only has a container to change while the app runs; otherwise the
  // new quota simply applies when the app next starts.
  const resize = (() => {
    if (!isPlatformAdmin) {
      return refuse(
        LifecycleErrorCode.FORBIDDEN,
        'Only a platform administrator can change resources.',
      );
    }
    const statusRefusal = blockedByStatus();
    if (statusRefusal) {
      return statusRefusal;
    }
    if (isPauseRequested(project)) {
      return refuse(
        LifecycleErrorCode.PAUSED,
        'The app is paused. The new size applies when it resumes.',
      );
    }
    if (state === RuntimeState.NOT_DEPLOYED) {
      return refuse(
        LifecycleErrorCode.NOT_DEPLOYED,
        'There is no running release. The new size applies on the next deployment.',
      );
    }
    return ALLOWED;
  })();

  const freezeChange = (wantFrozen) => {
    if (!isOwner) {
      return roleRefusal;
    }
    if (state === RuntimeState.ARCHIVED) {
      return refuse(LifecycleErrorCode.ARCHIVED, 'Archived projects are read-only.');
    }
    if (wantFrozen && isFrozen) {
      return refuse(LifecycleErrorCode.INVALID_STATE, 'Deployments are already frozen.');
    }
    if (!wantFrozen && !isFrozen) {
      return refuse(LifecycleErrorCode.INVALID_STATE, 'Deployments are not frozen.');
    }
    return ALLOWED;
  };

  return {
    state,
    pause,
    resume,
    restart,
    resize,
    freeze: freezeChange(true),
    unfreeze: freezeChange(false),
  };
}

/**
 * Trim, strip control characters and cap a free-text reason. Returns null for
 * empty input. Reasons are shown to project members and admins, never on the
 * public unavailable page.
 */
export function sanitizeLifecycleReason(value) {
  if (typeof value !== 'string') {
    return null;
  }
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, LIFECYCLE_REASON_MAX_LENGTH) : null;
}
