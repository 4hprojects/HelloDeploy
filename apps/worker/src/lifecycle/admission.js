import { readPlatformDeploymentFreeze } from '@hellodeploy/database';
import { LifecycleErrorCode, getDeploymentRefusal } from '@hellodeploy/contracts';
import { logger } from '@hellodeploy/observability';

/**
 * Worker-side deployment admission: the same pause and freeze policy the web
 * applies, rechecked at dequeue, before activation and before routing, since
 * either may be set while a deployment waits or builds.
 */

// Deployment failure codes (with owner-facing copy in contracts) per refusal.
export const LIFECYCLE_FAILURE_CODES = Object.freeze({
  [LifecycleErrorCode.PAUSED]: 'PROJECT_PAUSED',
  [LifecycleErrorCode.FROZEN]: 'DEPLOYMENTS_FROZEN',
  [LifecycleErrorCode.PLATFORM_FROZEN]: 'PLATFORM_DEPLOYMENTS_FROZEN',
});

/**
 * True when this deployment is the explicit "resume with a new deployment" the
 * project is still waiting for: same operation, same fencing version. A later
 * pause, resume or schedule bumps the version and this release stays out.
 */
export function isCurrentLifecycleIntent(project, intent) {
  return Boolean(
    intent?.operationId &&
    project?.lifecycle?.version === intent.fenceVersion &&
    String(project.lifecycle.pendingOperationId ?? '') === String(intent.operationId),
  );
}

/**
 * Refusal for continuing `deployment`, or null. A platform policy that cannot
 * be read refuses: publishing without knowing the policy is not safe.
 *
 * @returns {Promise<{ failureCode: string, message: string } | null>}
 */
export async function getWorkerDeploymentRefusal(project, deployment, deps = {}) {
  let platformFreeze;
  try {
    platformFreeze = await (deps.readPlatformDeploymentFreeze ?? readPlatformDeploymentFreeze)();
  } catch (error) {
    logger.error('Lifecycle admission: platform freeze unreadable', { error: error.message });
    return {
      failureCode: 'LIFECYCLE_POLICY_UNAVAILABLE',
      message: 'Deployment policy could not be read, so the release was not published.',
    };
  }
  const refusal = getDeploymentRefusal(project, {
    platformFreeze,
    allowPaused: isCurrentLifecycleIntent(project, deployment?.lifecycleIntent),
    allowProjectFreeze: Boolean(deployment?.freezeOverride?.reason),
  });
  return refusal
    ? { failureCode: LIFECYCLE_FAILURE_CODES[refusal.code], message: refusal.message }
    : null;
}
