import { Deployment, Project } from '@hellodeploy/database';
import {
  LifecycleErrorCode,
  LifecycleOperationStatus,
  ProjectStatus,
  RuntimeState,
  isPauseRequested,
} from '@hellodeploy/contracts';
import { logger } from '@hellodeploy/observability';

import { inspectContainer, restartContainer } from '../deployment/container.js';
import { httpHealthCheck } from '../deployment/health-check.js';
import { STARTUP_DELAY_MS } from '../deployment/pipeline.js';
import { toRuntimeState } from '../deployment/container-uptime-sweep.js';
import { withProjectRouteLock } from '../nginx/project-route-lock.js';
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
  inspectContainer,
  restartContainer,
  httpHealthCheck,
  startupDelayMs: STARTUP_DELAY_MS,
  healthCheckAttempts: 12,
  healthCheckIntervalMs: 5_000,
};

/**
 * RESTART_APPLICATION: restart the live release's container in place — same
 * image, limits and environment, no rebuild — then run the release health
 * check. The route is never changed, so visitors see a brief interruption
 * while the process restarts. A failed health check marks the app unhealthy
 * and tells the owner; it does not roll anything back.
 *
 * @param {{ data: { operationId: string } }} job
 */
export async function handleRestartApplication(job, deps = defaultDeps) {
  const operation = await claimOperation(job.data.operationId);
  if (!operation) {
    logger.info('Lifecycle restart: operation already finished or unknown', {
      operationId: job.data.operationId,
    });
    return;
  }
  const effectiveDeps = { ...defaultDeps, ...deps };
  try {
    await assertFence(operation);
    await withProjectRouteLock(operation.projectId, () =>
      restartUnderLock(operation, effectiveDeps),
    );
  } catch (error) {
    if (error instanceof LifecycleSupersededError) {
      await supersedeOperation(operation);
      return;
    }
    const isStepError = error instanceof LifecycleStepError;
    if (!isStepError) {
      logger.error('Lifecycle restart: unexpected failure', {
        operationId: operation._id.toString(),
        error: error.message,
      });
    }
    await finishOperation(operation, {
      status: LifecycleOperationStatus.FAILED,
      projectSet: {
        'lifecycle.observedState':
          isStepError && error.code === LifecycleErrorCode.HEALTH_CHECK_FAILED
            ? RuntimeState.UNHEALTHY
            : null,
      },
      error: {
        code: isStepError ? error.code : LifecycleErrorCode.INTERNAL_ERROR,
        message: isStepError ? error.message : 'Restarting stopped unexpectedly.',
      },
    });
  }
}

async function restartUnderLock(operation, deps) {
  await assertFence(operation);
  const project = await Project.findById(operation.projectId).lean();
  if (project.status !== ProjectStatus.ACTIVE) {
    throw new LifecycleStepError(
      LifecycleErrorCode.ADMIN_SUSPENDED,
      'The project is not active, so its app cannot be restarted.',
    );
  }
  if (isPauseRequested(project)) {
    throw new LifecycleStepError(
      LifecycleErrorCode.PAUSED,
      'The app is paused. Resume it instead of restarting.',
    );
  }
  const deployment = project.activeDeploymentId
    ? await Deployment.findById(project.activeDeploymentId).lean()
    : null;
  if (!deployment?.activeContainerId || !deployment.containerPort) {
    throw new LifecycleStepError(
      LifecycleErrorCode.NOT_DEPLOYED,
      'There is no running release to restart.',
    );
  }

  await setStage(operation, 'RESTARTING');
  try {
    await deps.restartContainer(deployment.activeContainerId);
  } catch {
    throw new LifecycleStepError(
      LifecycleErrorCode.START_FAILED,
      'Docker could not restart the app container.',
    );
  }

  await setStage(operation, 'HEALTH_CHECK');
  const deadline = Date.now() + deps.startupDelayMs;
  let state = await deps.inspectContainer(deployment.activeContainerId);
  while (state.running && !state.restarting && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(500, deadline - Date.now())));
    state = await deps.inspectContainer(deployment.activeContainerId);
  }
  if (!state.running || state.restarting) {
    throw new LifecycleStepError(
      LifecycleErrorCode.HEALTH_CHECK_FAILED,
      'The app crashed after restarting. Check its logs and environment variables.',
    );
  }
  const rawPath =
    deployment.configurationSnapshot?.buildConfiguration?.healthCheckPath ||
    project.buildConfiguration?.healthCheckPath ||
    '/';
  const healthPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  const health = await deps.httpHealthCheck({
    url: `http://127.0.0.1:${deployment.containerPort}${healthPath}`,
    attempts: deps.healthCheckAttempts,
    intervalMs: deps.healthCheckIntervalMs,
  });
  if (!health.healthy) {
    throw new LifecycleStepError(
      LifecycleErrorCode.HEALTH_CHECK_FAILED,
      'The app restarted but did not pass its health check.',
    );
  }

  const now = new Date();
  await Deployment.updateOne(
    { _id: deployment._id, activeContainerId: deployment.activeContainerId },
    { $set: { runtime: toRuntimeState(state, now) } },
  );
  await finishOperation(operation, {
    status: LifecycleOperationStatus.SUCCEEDED,
    projectSet: { 'lifecycle.observedState': RuntimeState.RUNNING },
    summary: `Restarted release #${deployment.sequenceNumber} and passed its health check.`,
  });
}
