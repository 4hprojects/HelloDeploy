import { Deployment, Project, resolveProjectQuota } from '@hellodeploy/database';
import {
  LifecycleErrorCode,
  LifecycleOperationStatus,
  ProjectStatus,
  isPauseRequested,
} from '@hellodeploy/contracts';
import { logger } from '@hellodeploy/observability';

import { getContainerResourceLimits, updateContainerResources } from '../deployment/container.js';
import { toResourceLimits } from '../deployment/pipeline.js';
import { withProjectRouteLock } from '../nginx/project-route-lock.js';
import { checkHostMemoryHeadroom } from './capacity.js';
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
  resolveProjectQuota,
  getContainerResourceLimits,
  updateContainerResources,
  checkHostMemoryHeadroom,
};

/**
 * RESIZE_APPLICATION: apply the project's resolved memory/CPU quota to the
 * live container with `docker update` — no restart, no rebuild, route
 * untouched. A failure leaves the old limits in place; the quota itself is
 * already stored, so the next deployment or resume uses it either way.
 *
 * @param {{ data: { operationId: string } }} job
 */
export async function handleResizeApplication(job, deps = defaultDeps) {
  const operation = await claimOperation(job.data.operationId);
  if (!operation) {
    logger.info('Lifecycle resize: operation already finished or unknown', {
      operationId: job.data.operationId,
    });
    return;
  }
  const effectiveDeps = { ...defaultDeps, ...deps };
  try {
    await assertFence(operation);
    await withProjectRouteLock(operation.projectId, () =>
      resizeUnderLock(operation, effectiveDeps),
    );
  } catch (error) {
    if (error instanceof LifecycleSupersededError) {
      await supersedeOperation(operation);
      return;
    }
    const isStepError = error instanceof LifecycleStepError;
    if (!isStepError) {
      logger.error('Lifecycle resize: unexpected failure', {
        operationId: operation._id.toString(),
        correlationId: operation.correlationId,
        error: error.message,
      });
    }
    await finishOperation(operation, {
      status: LifecycleOperationStatus.FAILED,
      error: {
        code: isStepError ? error.code : LifecycleErrorCode.INTERNAL_ERROR,
        message: isStepError ? error.message : 'Changing resources stopped unexpectedly.',
      },
    });
  }
}

async function resizeUnderLock(operation, deps) {
  await assertFence(operation);
  const project = await Project.findById(operation.projectId).lean();
  if (project.status !== ProjectStatus.ACTIVE) {
    throw new LifecycleStepError(
      LifecycleErrorCode.ADMIN_SUSPENDED,
      'The project is not active, so its app cannot be resized.',
    );
  }
  if (isPauseRequested(project)) {
    throw new LifecycleStepError(
      LifecycleErrorCode.PAUSED,
      'The app is paused. The new size applies when it resumes.',
    );
  }
  const deployment = project.activeDeploymentId
    ? await Deployment.findById(project.activeDeploymentId)
        .select('activeContainerId sequenceNumber')
        .lean()
    : null;
  if (!deployment?.activeContainerId) {
    throw new LifecycleStepError(
      LifecycleErrorCode.NOT_DEPLOYED,
      'There is no running release. The new size applies on the next deployment.',
    );
  }

  const quota = await deps.resolveProjectQuota(project._id, project.ownerId);
  const target = toResourceLimits(quota);

  await setStage(operation, 'CAPACITY');
  let current;
  try {
    current = await deps.getContainerResourceLimits(deployment.activeContainerId);
  } catch (error) {
    logger.warn('Lifecycle resize: container inspect failed', {
      operationId: operation._id.toString(),
      correlationId: operation.correlationId,
      error: error.message,
    });
    throw new LifecycleStepError(
      LifecycleErrorCode.NOT_DEPLOYED,
      'The app container could not be found. The new size applies on the next deployment.',
    );
  }
  const extraMemoryMb = target.memoryMb - current.memoryMb;
  if (extraMemoryMb > 0) {
    const headroom = await deps.checkHostMemoryHeadroom(extraMemoryMb);
    if (!headroom.ok) {
      throw new LifecycleStepError(
        LifecycleErrorCode.CAPACITY_UNAVAILABLE,
        `The host does not have ${extraMemoryMb} MB of free memory for this increase right now.`,
      );
    }
    if (!headroom.known) {
      logger.warn('Lifecycle resize: host memory headroom unknown, relying on quota ceilings', {
        projectId: project._id.toString(),
        correlationId: operation.correlationId,
      });
    }
  }

  await setStage(operation, 'RESIZING');
  try {
    await deps.updateContainerResources(deployment.activeContainerId, target);
  } catch (error) {
    logger.warn('Lifecycle resize: docker update failed', {
      operationId: operation._id.toString(),
      correlationId: operation.correlationId,
      error: error.message,
    });
    // NOTE: the usual cause is a memory limit below what the app already uses.
    throw new LifecycleStepError(
      LifecycleErrorCode.START_FAILED,
      'Docker refused the new limits. A lower memory limit than the app currently uses is the usual cause.',
    );
  }

  await finishOperation(operation, {
    status: LifecycleOperationStatus.SUCCEEDED,
    summary: `Release #${deployment.sequenceNumber} now runs with ${target.memoryMb} MB memory and ${target.cpuCores} CPU (was ${current.memoryMb} MB and ${current.cpuCores} CPU).`,
  });
}
