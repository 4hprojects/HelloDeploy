import { Deployment, Project, resolveProjectQuota } from '@hellodeploy/database';
import {
  DeploymentStatus,
  DesiredRuntimeState,
  LifecycleErrorCode,
  LifecycleOperationStatus,
  ProjectStatus,
  RuntimeState,
} from '@hellodeploy/contracts';
import { logger } from '@hellodeploy/observability';

import { env } from '../config/env.js';
import {
  ensureNetwork,
  imageExists,
  inspectContainer,
  listProjectContainers,
  startContainer,
  stopAndRemoveContainer,
  containerName,
  networkName,
} from '../deployment/container.js';
import { allocatePort } from '../deployment/port-allocator.js';
import { httpHealthCheck } from '../deployment/health-check.js';
import { getProjectEnvVars } from '../deployment/secrets.js';
import { resolveRuntimeSpec } from '../deployment/build-strategy.js';
import { pullReleaseImage } from '../deployment/release-image.js';
import {
  resolveAppPort,
  toResourceLimits,
  STARTUP_DELAY_MS,
  DEFAULT_PIDS_LIMIT,
} from '../deployment/pipeline.js';
import { toRuntimeState } from '../deployment/container-uptime-sweep.js';
import { activateRoute, activateRoutes } from '../nginx/helper-client.js';
import { withProjectRouteLock } from '../nginx/project-route-lock.js';
import {
  applyRoutes,
  buildAppRoutes,
  buildMaintenanceRoutes,
  buildPausedRoutes,
  findRoutableCustomDomains,
  resolveProjectSubdomain,
} from '../nginx/project-routes.js';
import {
  checkHostMemoryHeadroom,
  releaseRunningAppSlot,
  reserveRunningAppSlot,
} from './capacity.js';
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
  allocatePort,
  ensureNetwork,
  imageExists,
  inspectContainer,
  listProjectContainers,
  startContainer,
  stopAndRemoveContainer,
  httpHealthCheck,
  getProjectEnvVars,
  pullReleaseImage,
  activateRoute,
  activateRoutes,
  reserveRunningAppSlot,
  releaseRunningAppSlot,
  checkHostMemoryHeadroom,
  startupDelayMs: STARTUP_DELAY_MS,
  healthCheckAttempts: 12,
  healthCheckIntervalMs: 5_000,
};

/**
 * RESUME_APPLICATION: bring back the exact retained release without a rebuild.
 *
 * Capacity is reserved first, then the release's own image is verified and
 * started under the same quotas and isolation as any release, health-checked,
 * and only then routed. Any failure stops the candidate, frees what it held,
 * puts the paused page back, and leaves the app paused: nothing unhealthy is
 * ever routed. This is not a new deployment, so it runs while deployments are
 * frozen. It uses the project's current environment variables, the same as
 * an activation would.
 *
 * @param {{ data: { operationId: string } }} job
 */
export async function handleResumeApplication(job, deps = defaultDeps) {
  const operation = await claimOperation(job.data.operationId);
  if (!operation) {
    logger.info('Lifecycle resume: operation already finished or unknown', {
      operationId: job.data.operationId,
    });
    return;
  }
  const effectiveDeps = { ...defaultDeps, ...deps };
  const state = {
    candidateName: null,
    startedCandidate: false,
    reserved: false,
    deploymentId: null,
  };
  try {
    await assertFence(operation);
    await withProjectRouteLock(operation.projectId, () =>
      resumeUnderLock(operation, effectiveDeps, state),
    );
  } catch (error) {
    await handleResumeFailure(operation, error, effectiveDeps, state);
  }
}

async function resumeUnderLock(operation, deps, state) {
  await assertFence(operation);
  const project = await Project.findById(operation.projectId).lean();
  if (project.status === ProjectStatus.SUSPENDED) {
    throw new LifecycleStepError(
      LifecycleErrorCode.ADMIN_SUSPENDED,
      'An administrator suspended this project, so it cannot be resumed.',
    );
  }
  if (project.status === ProjectStatus.ARCHIVED) {
    throw new LifecycleStepError(LifecycleErrorCode.ARCHIVED, 'Archived projects cannot resume.');
  }
  if (
    !project.activeDeploymentId ||
    String(project.activeDeploymentId) !== String(operation.deploymentId)
  ) {
    throw new LifecycleStepError(
      LifecycleErrorCode.RELEASE_MISSING,
      'The retained release changed after resume was requested. Try resuming again.',
    );
  }

  const deployment = await Deployment.findById(project.activeDeploymentId).lean();
  state.deploymentId = deployment?._id ?? null;
  if (!deployment || deployment.status !== DeploymentStatus.HEALTHY) {
    throw new LifecycleStepError(
      LifecycleErrorCode.RELEASE_MISSING,
      'The retained release is no longer available. Deploy its commit to bring the app back.',
    );
  }
  const snapshot = deployment.configurationSnapshot ?? null;
  if (snapshot && !env.isStrategyEnabledFor(snapshot.buildStrategy, project._id)) {
    throw new LifecycleStepError(
      LifecycleErrorCode.RUNTIME_DISABLED,
      `The ${snapshot.buildStrategy} runtime is turned off for this project, so its release cannot start.`,
    );
  }

  const quota = await resolveProjectQuota(project._id, project.ownerId);
  const limits = toResourceLimits(quota);

  // ── Capacity ────────────────────────────────────────────────────────────────
  await setStage(operation, 'CAPACITY');
  const existing = await findRunningReleaseContainer(project, deployment, deps);
  if (!existing) {
    const slot = await deps.reserveRunningAppSlot(project);
    if (!slot.ok) {
      throw new LifecycleStepError(LifecycleErrorCode.CAPACITY_UNAVAILABLE, slot.message);
    }
    state.reserved = true;
    const headroom = await deps.checkHostMemoryHeadroom(limits.memoryMb);
    if (!headroom.ok) {
      throw new LifecycleStepError(LifecycleErrorCode.CAPACITY_UNAVAILABLE, headroom.message);
    }
    if (!headroom.known) {
      logger.warn('Lifecycle resume: host memory headroom unknown, relying on quota', {
        projectId: project._id.toString(),
      });
    }
  }

  // ── Exact image ─────────────────────────────────────────────────────────────
  const imageRef = await verifyReleaseImage(project, deployment, snapshot, deps, existing);

  // ── Start + health ──────────────────────────────────────────────────────────
  const runtimeSpec = snapshot ? resolveRuntimeSpec(snapshot) : undefined;
  const runtime = existing
    ? existing
    : await startRelease({
        operation,
        project,
        deployment,
        snapshot,
        runtimeSpec,
        imageRef,
        limits,
        deps,
        state,
      });

  // ── Route ───────────────────────────────────────────────────────────────────
  await setStage(operation, 'ROUTING');
  await assertFence(operation);
  const fresh = await Project.findById(project._id).select('status maintenanceMode').lean();
  if (fresh.status !== ProjectStatus.ACTIVE) {
    throw new LifecycleStepError(
      LifecycleErrorCode.ADMIN_SUSPENDED,
      'The project was suspended while resuming. It stays stopped.',
    );
  }
  await routeResumedRelease(project, fresh, deployment, runtime.hostPort, runtimeSpec, deps);

  // ── Finalize ────────────────────────────────────────────────────────────────
  await assertFence(operation);
  const liveState = await deps.inspectContainer(runtime.containerName);
  const now = new Date();
  await Deployment.updateOne(
    { _id: deployment._id },
    {
      $set: {
        activeContainerId: runtime.containerId,
        candidateContainerId: null,
        containerPort: runtime.hostPort,
        runtime: toRuntimeState(liveState, now),
      },
    },
  );
  state.startedCandidate = false;
  await finishOperation(operation, {
    status: LifecycleOperationStatus.SUCCEEDED,
    projectSet: {
      'lifecycle.desiredState': DesiredRuntimeState.RUNNING,
      'lifecycle.observedState': RuntimeState.RUNNING,
      'lifecycle.pausedAt': null,
      'lifecycle.pausedBy': null,
      'lifecycle.pauseReason': null,
      'lifecycle.pauseSource': null,
      'lifecycle.capacityReservedAt': null,
    },
    summary: `Resumed release #${deployment.sequenceNumber} (${deployment.commitSha.slice(0, 7)}) without a rebuild.`,
  });
  state.reserved = false;
}

/**
 * A pause that failed to route leaves the release container running. Resume
 * then only needs to confirm it is healthy and route it back.
 */
async function findRunningReleaseContainer(project, deployment, deps) {
  if (!deployment.activeContainerId || !deployment.containerPort) {
    return null;
  }
  const state = await deps.inspectContainer(deployment.activeContainerId);
  if (!state.running || state.restarting) {
    return null;
  }
  return {
    containerId: deployment.activeContainerId,
    containerName: deployment.activeContainerId,
    hostPort: deployment.containerPort,
  };
}

async function verifyReleaseImage(project, deployment, snapshot, deps, existing) {
  const isRegistryImage = Boolean(
    deployment.imageDigest && deployment.imageRef?.includes('@sha256:'),
  );
  const imageRef = isRegistryImage
    ? deployment.imageRef
    : (deployment.imageTag ?? deployment.imageRef);
  if (existing) {
    return imageRef;
  }
  if (!imageRef) {
    throw new LifecycleStepError(
      LifecycleErrorCode.RELEASE_MISSING,
      'The retained release has no image recorded. Deploy its commit to bring the app back.',
    );
  }
  if (isRegistryImage) {
    try {
      await deps.pullReleaseImage(imageRef, {
        buildStrategy: snapshot?.buildStrategy,
        projectId: project._id,
      });
    } catch {
      throw new LifecycleStepError(
        LifecycleErrorCode.RELEASE_MISSING,
        'The retained release image could not be pulled. Deploy its commit to rebuild it.',
      );
    }
  } else if (!(await deps.imageExists(imageRef))) {
    throw new LifecycleStepError(
      LifecycleErrorCode.RELEASE_MISSING,
      'The retained release image is no longer on the host. Deploy its commit to rebuild it.',
    );
  }
  return imageRef;
}

async function startRelease({
  operation,
  project,
  deployment,
  snapshot,
  runtimeSpec,
  imageRef,
  limits,
  deps,
  state,
}) {
  await setStage(operation, 'STARTING');
  const snapshotProject = snapshot
    ? { runtimeType: snapshot.runtimeType, buildConfiguration: snapshot.buildConfiguration }
    : project;
  const appPort = runtimeSpec?.appPort ?? resolveAppPort(snapshotProject);
  const netName = networkName(project.slug);
  const cName = containerName(project.slug, deployment._id);

  let hostPort;
  try {
    hostPort = await deps.allocatePort(deployment._id);
  } catch {
    throw new LifecycleStepError(
      LifecycleErrorCode.CAPACITY_UNAVAILABLE,
      'No container port is free right now. The app stays paused; try again later.',
    );
  }
  let envVars;
  try {
    await deps.ensureNetwork(netName);
    envVars = await deps.getProjectEnvVars(project._id);
  } catch {
    throw new LifecycleStepError(
      LifecycleErrorCode.START_FAILED,
      'The app environment could not be prepared. The app stays paused.',
    );
  }

  const stale = await deps.inspectContainer(cName);
  if (stale.status !== 'missing') {
    await deps.stopAndRemoveContainer(cName);
  }

  await assertFence(operation);
  let containerId;
  try {
    state.candidateName = cName;
    containerId = await deps.startContainer({
      containerName: cName,
      imageTag: imageRef,
      networkName: netName,
      hostPort,
      appPort,
      runtimeType: snapshot?.runtimeType ?? project.runtimeType,
      envVars, // plaintext secrets — passed directly to docker, NEVER logged
      memoryMb: limits.memoryMb,
      cpuCores: limits.cpuCores,
      pidsLimit: limits.pidsLimit ?? DEFAULT_PIDS_LIMIT,
      projectId: project._id.toString(),
      deploymentId: deployment._id.toString(),
      isStatic: runtimeSpec?.isStatic,
    });
    state.startedCandidate = true;
  } catch {
    state.startedCandidate = true; // a half-created container may exist under the name
    throw new LifecycleStepError(
      LifecycleErrorCode.START_FAILED,
      'The retained release could not be started. The app stays paused.',
    );
  }

  await setStage(operation, 'HEALTH_CHECK');
  const deadline = Date.now() + deps.startupDelayMs;
  let runState = await deps.inspectContainer(cName);
  while (!hasCrashed(runState) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(500, deadline - Date.now())));
    runState = await deps.inspectContainer(cName);
  }
  if (hasCrashed(runState)) {
    throw new LifecycleStepError(
      LifecycleErrorCode.HEALTH_CHECK_FAILED,
      'The app crashed on start. It stays paused; check its environment variables and logs.',
    );
  }

  const rawPath =
    snapshot?.buildConfiguration?.healthCheckPath ||
    project.buildConfiguration?.healthCheckPath ||
    '/';
  const healthPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  const health = await deps.httpHealthCheck({
    url: `http://127.0.0.1:${hostPort}${healthPath}`,
    attempts: deps.healthCheckAttempts,
    intervalMs: deps.healthCheckIntervalMs,
    // Stop early when a newer lifecycle change replaces this resume.
    shouldStop: async () =>
      !(await Project.exists({
        _id: project._id,
        'lifecycle.version': operation.fenceVersion,
      })),
  });
  if (health.stopped) {
    throw new LifecycleSupersededError();
  }
  if (!health.healthy) {
    throw new LifecycleStepError(
      LifecycleErrorCode.HEALTH_CHECK_FAILED,
      'The app did not pass its health check. It stays paused and nothing was published.',
    );
  }
  return { containerId, containerName: cName, hostPort };
}

async function routeResumedRelease(project, fresh, deployment, hostPort, runtimeSpec, deps) {
  if (!env.NGINX_ENABLED) {
    if (env.ALLOW_UNROUTED_RELEASES) {
      return;
    }
    throw new LifecycleStepError(
      LifecycleErrorCode.ROUTE_FAILED,
      'This worker has nginx routing disabled, so the app could not be connected to its address.',
    );
  }
  const { subdomain, isUsable } = resolveProjectSubdomain(project);
  if (!isUsable) {
    return;
  }
  const customDomains = await findRoutableCustomDomains(project._id);
  // Maintenance survives a pause: if it was on, visitors keep seeing it.
  const routes = fresh.maintenanceMode?.enabled
    ? buildMaintenanceRoutes({ subdomain, customDomains, message: fresh.maintenanceMode.message })
    : buildAppRoutes({
        subdomain,
        customDomains,
        port: hostPort,
        deploymentId: deployment._id.toString(),
        isStreaming: runtimeSpec?.isStreaming === true,
      });
  try {
    await applyRoutes(routes, deps);
  } catch (error) {
    logger.error('Lifecycle resume: route not applied', {
      projectId: project._id.toString(),
      error: error.message,
    });
    throw new LifecycleStepError(
      LifecycleErrorCode.ROUTE_FAILED,
      'The app started but could not be routed. It stays paused.',
    );
  }
}

function hasCrashed(state) {
  return !state.running || state.restarting || state.restartCount > 0;
}

async function handleResumeFailure(operation, error, deps, state) {
  if (state.startedCandidate && state.candidateName) {
    await deps.stopAndRemoveContainer(state.candidateName);
  }
  if (state.deploymentId) {
    // Only the port this attempt claimed: the release keeps no live container.
    await Deployment.updateOne(
      { _id: state.deploymentId, activeContainerId: null },
      { $set: { containerPort: null, candidateContainerId: null } },
    );
  }
  if (state.reserved) {
    await deps.releaseRunningAppSlot(operation.projectId);
  }
  await restorePausedRoute(operation.projectId, deps);

  if (error instanceof LifecycleSupersededError) {
    await supersedeOperation(operation);
    return;
  }
  const isStepError = error instanceof LifecycleStepError;
  if (!isStepError) {
    logger.error('Lifecycle resume: unexpected failure', {
      operationId: operation._id.toString(),
      error: error.message,
    });
  }
  await finishOperation(operation, {
    status: LifecycleOperationStatus.FAILED,
    projectSet: {
      'lifecycle.observedState': RuntimeState.PAUSED,
      'lifecycle.capacityReservedAt': null,
    },
    error: {
      code: isStepError ? error.code : LifecycleErrorCode.INTERNAL_ERROR,
      message: isStepError ? error.message : 'Resuming stopped unexpectedly. The app stays paused.',
    },
  });
}

// Resume never routes before success, so the paused route is normally still in
// place; reapplying it covers a route step that failed half-way.
async function restorePausedRoute(projectId, deps) {
  if (!env.NGINX_ENABLED) {
    return;
  }
  try {
    const project = await Project.findById(projectId).lean();
    const { subdomain, isUsable } = resolveProjectSubdomain(project);
    if (!isUsable) {
      return;
    }
    const customDomains = await findRoutableCustomDomains(project._id);
    await applyRoutes(buildPausedRoutes({ subdomain, customDomains }), deps);
  } catch (error) {
    logger.error('Lifecycle resume: paused route could not be restored', {
      projectId: String(projectId),
      error: error.message,
    });
  }
}
