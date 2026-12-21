import { Deployment, Project } from '@hellodeploy/database';
import {
  DesiredRuntimeState,
  LifecycleErrorCode,
  LifecycleOperationStatus,
  RuntimeState,
} from '@hellodeploy/contracts';
import { logger } from '@hellodeploy/observability';

import { env } from '../config/env.js';
import { listProjectContainers, stopAndRemoveContainer } from '../deployment/container.js';
import { activateRoute, activateRoutes } from '../nginx/helper-client.js';
import { withProjectRouteLock } from '../nginx/project-route-lock.js';
import {
  applyRoutes,
  buildPausedRoutes,
  findRoutableCustomDomains,
  resolveProjectSubdomain,
} from '../nginx/project-routes.js';
import {
  LifecycleStepError,
  LifecycleSupersededError,
  assertFence,
  claimOperation,
  finishOperation,
  setStage,
  supersedeOperation,
} from './operation.js';

const defaultDeps = {
  listProjectContainers,
  stopAndRemoveContainer,
  activateRoute,
  activateRoutes,
};

/**
 * PAUSE_APPLICATION: stop a project's runtime and answer its hostnames with
 * the paused page, without losing the release.
 *
 * Order matters. Routing goes first, so visitors get a clean 503 rather than a
 * proxy error, and if nginx refuses the change the app keeps running and
 * serving. Containers are stopped only after the route is in place, and the
 * release's running slot and port are released only once Docker confirms no
 * project container remains. The release itself (image, metadata,
 * activeDeploymentId) is kept for resume, which also keeps retention from
 * pruning it.
 *
 * @param {{ data: { operationId: string } }} job
 */
export async function handlePauseApplication(job, deps = defaultDeps) {
  const operation = await claimOperation(job.data.operationId);
  if (!operation) {
    logger.info('Lifecycle pause: operation already finished or unknown', {
      operationId: job.data.operationId,
    });
    return;
  }

  try {
    await assertFence(operation);
    await withProjectRouteLock(operation.projectId, () => pauseUnderLock(operation, deps));
  } catch (error) {
    await handlePauseFailure(operation, error);
  }
}

async function pauseUnderLock(operation, deps) {
  // Re-read under the lock: a release that was mid-route when the pause was
  // accepted has now finished and may be the active one.
  await assertFence(operation);
  const project = await Project.findById(operation.projectId).lean();

  await setStage(operation, 'ROUTING');
  if (env.NGINX_ENABLED) {
    const { subdomain, isUsable } = resolveProjectSubdomain(project);
    if (isUsable) {
      const customDomains = await findRoutableCustomDomains(project._id);
      try {
        await applyRoutes(buildPausedRoutes({ subdomain, customDomains }), deps);
      } catch (error) {
        logger.error('Lifecycle pause: paused route not applied', {
          projectId: project._id.toString(),
          error: error.message,
        });
        throw new LifecycleStepError(
          LifecycleErrorCode.ROUTE_FAILED,
          'The paused page could not be routed, so the app was left running and serving.',
        );
      }
    }
  }

  await setStage(operation, 'STOPPING');
  await assertFence(operation);
  const stopped = await stopProjectRuntime(project, deps);

  await setStage(operation, 'VERIFYING');
  const remaining = await deps.listProjectContainers(project._id.toString());
  if (remaining.length > 0) {
    throw new LifecycleStepError(
      LifecycleErrorCode.STOP_FAILED,
      'Some app containers did not stop. Their capacity stays reserved until they do.',
    );
  }

  // Docker confirms nothing runs: release the running slot and the port.
  await Deployment.updateMany(
    { projectId: project._id, activeContainerId: { $ne: null } },
    {
      $set: {
        activeContainerId: null,
        containerPort: null,
        'runtime.isRunning': false,
        'runtime.checkedAt': new Date(),
      },
    },
  );
  if (project.activeDeploymentId) {
    await Deployment.updateOne(
      { _id: project.activeDeploymentId },
      { $set: { containerPort: null } },
    );
  }

  await finishOperation(operation, {
    status: LifecycleOperationStatus.SUCCEEDED,
    projectSet: {
      'lifecycle.desiredState': DesiredRuntimeState.PAUSED,
      'lifecycle.observedState': RuntimeState.PAUSED,
      'lifecycle.capacityReservedAt': null,
    },
    summary:
      stopped > 0
        ? `Paused. Stopped ${stopped} container${stopped === 1 ? '' : 's'}.`
        : 'Paused. No container was running.',
  });
}

/**
 * Stop every container HelloDeploy labelled for this project, plus the
 * recorded active container in case its labels predate labelling. Nothing
 * else is touched: no prune, no shared services, no volumes.
 */
async function stopProjectRuntime(project, deps) {
  const labelled = await deps.listProjectContainers(project._id.toString());
  const targets = new Set(labelled.map((container) => container.id));
  if (project.activeDeploymentId) {
    const active = await Deployment.findById(project.activeDeploymentId)
      .select('activeContainerId')
      .lean();
    if (active?.activeContainerId) {
      targets.add(active.activeContainerId);
    }
  }
  let stopped = 0;
  for (const containerId of targets) {
    const removed = await deps.stopAndRemoveContainer(containerId);
    if (removed === false) {
      throw new LifecycleStepError(
        LifecycleErrorCode.STOP_FAILED,
        'An app container could not be stopped. Its capacity stays reserved until it is.',
      );
    }
    stopped += 1;
  }
  return stopped;
}

async function handlePauseFailure(operation, error) {
  if (error instanceof LifecycleSupersededError) {
    await supersedeOperation(operation);
    return;
  }
  const isStepError = error instanceof LifecycleStepError;
  if (!isStepError) {
    logger.error('Lifecycle pause: unexpected failure', {
      operationId: operation._id.toString(),
      error: error.message,
    });
  }
  // The pause intent stays (deployments remain blocked). Observed state says
  // what is actually true: still running if routing failed, unknown otherwise,
  // which the reconciler keeps trying to finish.
  const isRouteFailure = isStepError && error.code === LifecycleErrorCode.ROUTE_FAILED;
  await finishOperation(operation, {
    status: LifecycleOperationStatus.FAILED,
    projectSet: {
      'lifecycle.observedState': isRouteFailure ? RuntimeState.RUNNING : RuntimeState.PAUSING,
    },
    error: {
      code: isStepError ? error.code : LifecycleErrorCode.INTERNAL_ERROR,
      message: isStepError ? error.message : 'Pausing stopped unexpectedly. It will be retried.',
    },
  });
}
