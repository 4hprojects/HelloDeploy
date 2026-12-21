import {
  Project,
  Deployment,
  DeploymentEvent,
  Domain,
  LifecycleOperation,
  ProductEvent,
  readPlatformDeploymentFreeze,
} from '@hellodeploy/database';
import {
  APP_REPORT_PREFIX,
  DeploymentStatus,
  RuntimeType,
  AuditOutcome,
  DomainStatus,
  ProjectStatus,
  ADMIN_OPS_EVENT_CHANNEL,
  DesiredRuntimeState,
  LifecycleErrorCode,
  LifecycleOperationStatus,
  RuntimeState,
  getDeploymentRefusal,
} from '@hellodeploy/contracts';
import { logger, writeAuditEvent } from '@hellodeploy/observability';
import { reportDeploymentOutcome } from '../monitoring/registry.js';
import { getWorkerRedis } from '../queue/worker-redis.js';
import { redactLogLine } from './log-capture.js';
import { STATIC_PORT } from './dockerfile-generator.js';
import { containerName, networkName } from './container.js';
import { toRuntimeState } from './container-uptime-sweep.js';
import {
  classifyAppLine,
  collapseRepeatedLines,
  diagnoseAppOutput,
  scrubEnvValues,
  summarizeAppError,
} from './failure-diagnosis.js';
import {
  applyRoutes,
  buildAppRoutes,
  findRoutableCustomDomains,
  resolveProjectSubdomain,
} from '../nginx/project-routes.js';
import { withProjectRouteLock } from '../nginx/project-route-lock.js';
import { env } from '../config/env.js';
import { removableImageReference } from './build.js';

/**
 * Shared release pipeline for ACTIVATE_RELEASE and ROLLBACK_RELEASE:
 * port allocation → network → secrets → container start → startup/crash
 * check → health check → nginx route → old-container swap → HEALTHY.
 *
 * The two jobs differ only in the knobs exposed via `opts`.
 */

export const DEFAULT_MEMORY_MB = env.RUNTIME_MEMORY_MB;
export const DEFAULT_CPU_CORES = 0.25;
export const DEFAULT_PIDS_LIMIT = 100;

// Docker reads a 0 memory or CPU limit as "unlimited", so never pass less
// than these even if a stored quota is out of range.
const MIN_MEMORY_MB = 128;
const MIN_CPU_CORES = 0.05;

/**
 * Container resource limits for a project's resolved quota.
 *
 * @param {{ memoryMb: number, cpuCores: number }} quota
 */
export function toResourceLimits(quota) {
  return {
    memoryMb: Math.max(MIN_MEMORY_MB, quota.memoryMb),
    cpuCores: Math.max(MIN_CPU_CORES, quota.cpuCores),
    pidsLimit: DEFAULT_PIDS_LIMIT,
  };
}

// How long to wait after container start before health-checking (ms)
export const STARTUP_DELAY_MS = 3_000;

// Static runtimes always serve on STATIC_PORT — the generated nginx-unprivileged
// image listens there regardless of buildConfiguration.applicationPort.
const STATIC_RUNTIME_PORT = {
  [RuntimeType.STATIC]: STATIC_PORT,
  [RuntimeType.REACT]: STATIC_PORT,
  [RuntimeType.VUE]: STATIC_PORT,
};

export function resolveAppPort(project) {
  const runtimeType = project.runtimeType ?? RuntimeType.NODEJS;
  return STATIC_RUNTIME_PORT[runtimeType] ?? project.buildConfiguration?.applicationPort ?? 3000;
}

// Fire-and-forget live push for SSE viewers; the DB records remain the source
// of truth and the web side falls back to polling them.
function publishDeployEvent(deploymentId, payload) {
  const redis = getWorkerRedis();
  if (redis && redis.status === 'ready') {
    redis.publish(`deploy-logs:${deploymentId}`, JSON.stringify(payload)).catch(() => {});
  }
}

// Compact status change for the admin operations stream: ids and status only,
// never log text. Fire-and-forget like the log push above.
function publishAdminEvent(payload) {
  const redis = getWorkerRedis();
  if (redis && redis.status === 'ready') {
    redis.publish(ADMIN_OPS_EVENT_CHANNEL, JSON.stringify(payload)).catch(() => {});
  }
}

export async function logEvent(deploymentId, stage, level, message, correlationId) {
  const event = await DeploymentEvent.create({
    deploymentId,
    stage,
    level,
    messageRedacted: redactLogLine(message),
    correlationId,
  });

  publishDeployEvent(deploymentId, {
    type: 'log',
    id: event._id.toString(),
    stage,
    level,
    message: event.messageRedacted,
    timestamp: event.createdAt,
  });
}

/**
 * Statuses a deployment never leaves. Cancelling is the one that matters here:
 * an owner may cancel while a job is mid-flight, and that job is past its entry
 * guard and will keep going.
 */
const TERMINAL_STATUSES = [
  DeploymentStatus.HEALTHY,
  DeploymentStatus.FAILED,
  DeploymentStatus.CANCELLED,
  DeploymentStatus.ROLLED_BACK,
];

/** The deployment's status when it is already terminal, otherwise null. */
async function getFinishedStatus(deploymentId) {
  const current = await Deployment.findById(deploymentId).select('status').lean();
  return current && TERMINAL_STATUSES.includes(current.status) ? current.status : null;
}

/**
 * Transition a deployment and run the terminal-status side effects:
 * image removal on FAILED (when `removeImageOnFailure`) and owner notification.
 *
 * A deployment already in a terminal state is left alone. Without that, a build
 * cancelled while running would finish, write DEPLOYING over CANCELLED, and pass
 * the activation job's entry guard — so a release the owner stopped would go
 * live. Retrying is unaffected: it creates a new deployment record rather than
 * reusing the cancelled one.
 *
 * @returns {Promise<boolean>} Whether the transition was applied.
 */
export async function updateStatus(deploymentId, toStatus, extra = {}, options = {}) {
  const { project = null, deps = null, removeImageOnFailure = false } = options;

  const result = await Deployment.updateOne(
    { _id: deploymentId, status: { $nin: TERMINAL_STATUSES } },
    { $set: { status: toStatus, currentStage: toStatus, ...extra } },
  );

  if (result.matchedCount === 0) {
    logger.info('Pipeline: status transition skipped, deployment already finished', {
      deploymentId: String(deploymentId),
      attemptedStatus: toStatus,
    });
    return false;
  }

  publishAdminEvent({
    type: 'deployment',
    deploymentId: String(deploymentId),
    status: toStatus,
    at: new Date().toISOString(),
  });

  if (toStatus !== DeploymentStatus.HEALTHY && toStatus !== DeploymentStatus.FAILED) {
    // Live stage change for SSE viewers; the web stream also catches it on its DB poll.
    publishDeployEvent(deploymentId, { type: 'progress', status: toStatus });
    return true;
  }

  // Instant terminal-status push for live SSE viewers.
  publishDeployEvent(deploymentId, { type: 'status', status: toStatus });

  const freshDeployment = await Deployment.findById(deploymentId).lean();
  if (freshDeployment?.projectId) {
    reportDeploymentOutcome({
      projectId: String(freshDeployment.projectId),
      slug: project?.slug ?? null,
      deploymentId: String(deploymentId),
      sequenceNumber: freshDeployment.sequenceNumber ?? null,
      status: toStatus,
      failureCode: freshDeployment.failureCode ?? null,
    });
  }
  if (
    freshDeployment?.sequenceNumber === 1 &&
    [DeploymentStatus.HEALTHY, DeploymentStatus.FAILED].includes(toStatus)
  ) {
    ProductEvent.create({
      name:
        toStatus === DeploymentStatus.HEALTHY ? 'first_deploy_succeeded' : 'first_deploy_failed',
      userId: project?.ownerId ?? null,
      projectId: project?._id ?? null,
      properties:
        toStatus === DeploymentStatus.FAILED
          ? { reason: freshDeployment.failureCode ?? 'unknown' }
          : null,
    }).catch(() => {});
  }

  // A failed activation leaves behind a freshly built image that will never
  // serve traffic. Tags are unique per deployment (slug-sha-seq), so removal by
  // tag cannot affect other releases; a bare image ID could. Fire-and-forget —
  // cleanup must not block.
  if (
    toStatus === DeploymentStatus.FAILED &&
    removeImageOnFailure &&
    deps?.removeDockerImage &&
    (freshDeployment?.imageRef || freshDeployment?.imageTag)
  ) {
    deps.removeDockerImage(removableImageReference(freshDeployment));
  }

  writeAuditEvent({
    action: `deployment.${toStatus.toLowerCase()}`,
    outcome: toStatus === DeploymentStatus.HEALTHY ? AuditOutcome.SUCCESS : AuditOutcome.FAILURE,
    // The pipeline reached this status on its own; whoever started it is on deployment.created.
    actorRole: 'system',
    targetType: 'deployment',
    targetId: deploymentId.toString(),
    metadata: {
      projectId: project?._id?.toString(),
      triggerType: freshDeployment?.triggerType,
      sequenceNumber: freshDeployment?.sequenceNumber,
      commitSha: freshDeployment?.commitSha?.slice(0, 7),
      failureCode: freshDeployment?.failureCode,
    },
  }).catch(() => {}); // audit failures must never affect the deployment pipeline

  if (project && deps?.notifyDeploymentResult) {
    try {
      await deps.notifyDeploymentResult({
        ownerId: project.ownerId.toString(),
        projectName: project.name,
        projectSlug: project.slug,
        sequenceNumber: freshDeployment?.sequenceNumber ?? '?',
        status: toStatus,
        commitSha: freshDeployment?.commitSha ?? '',
        failureCode: freshDeployment?.failureCode,
        failureSummary: freshDeployment?.failureSummary,
        platformDomain: env.DEPLOYMENT_DOMAIN,
        notificationPreference: project.notificationPreference,
        projectId: project._id.toString(),
        deploymentId: deploymentId.toString(),
        correlationId: freshDeployment?.correlationId ?? 'deployment',
      });
    } catch {
      // Notification failure must never change the terminal deployment result.
    }
  }

  return true;
}

/**
 * Run the shared activate/rollback release pipeline.
 *
 * @param {{
 *   project: object,               // Project document
 *   deploymentId: string,
 *   imageTag: string,              // image to run (fresh build or rollback source)
 *   correlationId: string,
 *   deps: object,                  // boundary deps (allocatePort, startContainer, ...)
 *   resourceLimits?: { memoryMb?: number, cpuCores?: number, pidsLimit?: number },
 *   opts: {
 *     removeImageOnFailure: boolean,   // activate: true (unique tag); rollback: false (shared image)
 *     failOnInvalidSubdomain: boolean, // activate: fail the deploy; rollback: skip nginx silently
 *     persistSubdomain: boolean,       // activate assigns platformSubdomain on first deploy
 *     markPreviousRolledBack: boolean, // rollback marks the replaced release ROLLED_BACK
 *     logLabel: string,                // 'Container' | 'Rollback container' — event log wording
 *   },
 * }} params
 * @returns {Promise<{ ok: boolean, containerId?: string }>}
 */
export async function runReleasePipeline({
  project,
  deploymentId,
  imageTag,
  correlationId,
  deps,
  resourceLimits,
  runtimeSpec,
  configurationSnapshot,
  opts,
}) {
  const projectId = project._id;
  const statusOptions = {
    project,
    deps,
    removeImageOnFailure: opts.removeImageOnFailure,
  };
  const fail = async (failureCode, failureSummary) => {
    await updateStatus(
      deploymentId,
      DeploymentStatus.FAILED,
      { failureCode, failureSummary: failureSummary.slice(0, 1000), completedAt: new Date() },
      statusOptions,
    );
    return { ok: false };
  };
  // Cancelling is allowed while a release is in flight. Nothing routes to the
  // candidate container until the routing step, so stopping before it is clean.
  const abandonRelease = async (status, { hasContainer }) => {
    await logEvent(
      deploymentId,
      'DEPLOY',
      'INFO',
      `Release stopped before routing: deployment is ${status}.`,
      correlationId,
    );
    if (hasContainer) {
      await deps.stopAndRemoveContainer(cName);
    }
    logger.info('Pipeline: release abandoned before routing', {
      deploymentId: String(deploymentId),
      status,
    });
    return { ok: false };
  };

  const runtimeType =
    configurationSnapshot?.runtimeType ?? project.runtimeType ?? RuntimeType.NODEJS;
  const snapshotProject = configurationSnapshot
    ? { runtimeType, buildConfiguration: configurationSnapshot.buildConfiguration }
    : project;
  const appPort = runtimeSpec?.appPort ?? resolveAppPort(snapshotProject);
  const netName = networkName(project.slug);
  const cName = containerName(project.slug, deploymentId);

  // ── Allocate port ───────────────────────────────────────────────────────────
  let hostPort;
  try {
    hostPort = await deps.allocatePort(deploymentId);
    await Deployment.updateOne(
      { _id: deploymentId },
      { $set: { containerName: cName, containerNetworkName: netName } },
    );
    await logEvent(deploymentId, 'DEPLOY', 'INFO', `Allocated port ${hostPort}.`, correlationId);
  } catch (err) {
    await logEvent(deploymentId, 'DEPLOY', 'ERROR', err.message, correlationId);
    return fail('PORT_ALLOCATION_FAILED', err.message);
  }

  // ── Ensure network ──────────────────────────────────────────────────────────
  try {
    await deps.ensureNetwork(netName);
  } catch (err) {
    await logEvent(
      deploymentId,
      'DEPLOY',
      'ERROR',
      `Network setup failed: ${err.message}`,
      correlationId,
    );
    return fail('NETWORK_SETUP_FAILED', err.message);
  }

  // ── Decrypt env vars ────────────────────────────────────────────────────────
  let envVars = {};
  try {
    envVars = await deps.getProjectEnvVars(projectId);
    await logEvent(
      deploymentId,
      'DEPLOY',
      'INFO',
      `Injecting ${Object.keys(envVars).length} environment secret(s).`,
      correlationId,
    );
    if (envVars.PORT !== undefined && envVars.PORT !== String(appPort)) {
      await logEvent(
        deploymentId,
        'DEPLOY',
        'WARN',
        `Your environment sets PORT=${envVars.PORT}, but HelloDeploy gives your app PORT=${appPort} (the application port in Settings). Change one so they match.`,
        correlationId,
      );
    }
  } catch {
    await logEvent(
      deploymentId,
      'DEPLOY',
      'ERROR',
      'Failed to decrypt environment secrets.',
      correlationId,
    );
    return fail('SECRET_DECRYPTION_FAILED', 'Could not decrypt environment secrets.');
  }

  // ── Start container ─────────────────────────────────────────────────────────
  // A retried job can leave a container from its previous attempt under the
  // same deterministic name — remove it so this attempt starts clean instead
  // of leaking it and failing on a name conflict.
  const staleContainer = await deps.inspectContainer(cName);
  if (staleContainer.status !== 'missing') {
    await logEvent(
      deploymentId,
      'DEPLOY',
      'INFO',
      `Removing container left by a previous attempt: ${cName}.`,
      correlationId,
    );
    await deps.stopAndRemoveContainer(cName);
  }

  // A release cancelled while it waited in the queue should not start a
  // container only to be stopped after its health check.
  const cancelledBeforeStart = await getFinishedStatus(deploymentId);
  if (cancelledBeforeStart) {
    return abandonRelease(cancelledBeforeStart, { hasContainer: false });
  }

  let containerId;
  try {
    containerId = await deps.startContainer({
      containerName: cName,
      imageTag,
      networkName: netName,
      hostPort,
      appPort,
      runtimeType,
      envVars, // plaintext secrets — passed directly to docker, NEVER logged
      memoryMb: resourceLimits?.memoryMb ?? DEFAULT_MEMORY_MB,
      cpuCores: resourceLimits?.cpuCores ?? DEFAULT_CPU_CORES,
      pidsLimit: resourceLimits?.pidsLimit ?? DEFAULT_PIDS_LIMIT,
      projectId: projectId.toString(),
      deploymentId: deploymentId.toString(),
      isStatic: runtimeSpec?.isStatic,
    });

    await Deployment.updateOne(
      { _id: deploymentId },
      {
        $set: { candidateContainerId: containerId },
      },
    );

    await logEvent(
      deploymentId,
      'DEPLOY',
      'INFO',
      `${opts.logLabel} started: ${cName}.`,
      correlationId,
    );
  } catch (err) {
    // The failed docker run carried every value as a --env argument.
    const startError = scrubEnvValues(err.message, envVars);
    await logEvent(
      deploymentId,
      'DEPLOY',
      'ERROR',
      `Failed to start container: ${startError}`,
      correlationId,
    );
    return fail('CONTAINER_START_FAILED', startError);
  }

  // ── Startup stabilization + crash-loop detection ────────────────────────────
  // Poll instead of one flat sleep: an immediately crashing container fails the
  // deployment as soon as the exit is visible instead of after the full window.
  const startupDeadline = Date.now() + deps.startupDelayMs;
  let state = await deps.inspectContainer(cName);
  while (!hasCrashed(state) && Date.now() < startupDeadline) {
    await new Promise((r) => setTimeout(r, Math.min(500, startupDeadline - Date.now())));
    state = await deps.inspectContainer(cName);
  }
  if (hasCrashed(state)) {
    const crashDetail = describeCrash(state, 'exited immediately');
    await logEvent(
      deploymentId,
      'DEPLOY',
      'ERROR',
      `${opts.logLabel} ${crashDetail}. Possible crash or missing start command.`,
      correlationId,
    );
    const { diagnosis, appReport } = await reportAppOutput(
      deps,
      cName,
      deploymentId,
      correlationId,
      {
        appPort,
        envVars,
      },
    );
    await deps.stopAndRemoveContainer(cName);
    return fail(
      diagnosis?.failureCode ?? 'CONTAINER_CRASHED_ON_STARTUP',
      diagnosis?.detail ?? appReport ?? `Container ${crashDetail} right after start.`,
    );
  }

  // ── HTTP health check ───────────────────────────────────────────────────────
  const rawHealthCheckPath =
    configurationSnapshot?.buildConfiguration?.healthCheckPath ||
    project.buildConfiguration?.healthCheckPath ||
    '/';
  const healthCheckPath = rawHealthCheckPath.startsWith('/')
    ? rawHealthCheckPath
    : `/${rawHealthCheckPath}`;
  const healthUrl = `http://127.0.0.1:${hostPort}${healthCheckPath}`;
  await logEvent(
    deploymentId,
    'DEPLOY',
    'INFO',
    `Running health check: ${healthUrl}`,
    correlationId,
  );

  const health = await deps.httpHealthCheck({
    url: healthUrl,
    attempts: 12,
    intervalMs: 5_000,
    shouldStop: async () => Boolean(await getFinishedStatus(deploymentId)),
  });

  if (health.stopped) {
    return abandonRelease(await getFinishedStatus(deploymentId), { hasContainer: true });
  }

  if (!health.healthy) {
    await logEvent(
      deploymentId,
      'DEPLOY',
      'ERROR',
      `Health check failed: ${health.error ?? 'timeout'}`,
      correlationId,
    );
    // An app that crashes after the startup window (say, once its database
    // answers) shows up here as "no response"; the restart count tells them apart.
    const stateAfterCheck = await deps.inspectContainer(cName);
    const crashed = hasCrashed(stateAfterCheck);
    if (crashed) {
      await logEvent(
        deploymentId,
        'DEPLOY',
        'ERROR',
        `${opts.logLabel} ${describeCrash(stateAfterCheck, 'stopped')} during the health check.`,
        correlationId,
      );
    }
    const { diagnosis, appReport } = await reportAppOutput(
      deps,
      cName,
      deploymentId,
      correlationId,
      {
        appPort,
        envVars,
      },
    );
    await deps.stopAndRemoveContainer(cName);
    return fail(
      diagnosis?.failureCode ?? (crashed ? 'CONTAINER_CRASHED_ON_STARTUP' : 'HEALTH_CHECK_FAILED'),
      diagnosis?.detail ??
        appReport ??
        (crashed
          ? `Container ${describeCrash(stateAfterCheck, 'stopped')} during the health check.`
          : `Health check did not pass: ${health.error ?? 'no response within timeout'}`),
    );
  }

  await logEvent(
    deploymentId,
    'DEPLOY',
    'INFO',
    `Health check passed (HTTP ${health.finalStatus}).`,
    correlationId,
  );

  // ── Route and persist under the project lock ───────────────────────────────
  // The pre-routing checks, the route switch and the active-release write run
  // inside one per-project critical section. A pause or maintenance change
  // waits for it and then sees the release this pipeline published, rather
  // than slipping between the route switch and the database write.
  const published = await withProjectRouteLock(projectId, () =>
    routeAndPersistRelease({
      project,
      projectId,
      deploymentId,
      containerId,
      cName,
      hostPort,
      runtimeSpec,
      correlationId,
      deps,
      opts,
      statusOptions,
      fail,
      abandonRelease,
    }),
  );
  if (!published.ok) {
    return { ok: false };
  }
  const { oldDeployment } = published;

  // Once the new release is durably active, previous-container cleanup is
  // best-effort. A cleanup failure must not undo or misreport the healthy release;
  // periodic retention can safely retry removal later.
  if (oldDeployment?.activeContainerId) {
    try {
      await logEvent(
        deploymentId,
        'DEPLOY',
        'INFO',
        `Stopping previous container: ${oldDeployment.activeContainerId.slice(0, 12)}.`,
        correlationId,
      );
      await deps.stopAndRemoveContainer(oldDeployment.activeContainerId);

      if (opts.markPreviousRolledBack) {
        await Deployment.updateOne(
          { _id: oldDeployment._id },
          {
            $set: {
              status: DeploymentStatus.ROLLED_BACK,
              activeContainerId: null,
              completedAt: new Date(),
            },
          },
        );
      }
    } catch (err) {
      logger.warn('ReleasePipeline: previous container cleanup deferred', {
        deploymentId: deploymentId.toString(),
        previousDeploymentId: oldDeployment._id.toString(),
        correlationId,
        error: err.message,
      });
    }
  }

  return { ok: true, containerId, hostPort, containerName: cName };
}

/**
 * Pre-routing checks, route switch and active-release write for one release.
 * Runs inside the project's route lock (see runReleasePipeline).
 *
 * @returns {Promise<{ ok: boolean, oldDeployment?: object|null }>}
 */
async function routeAndPersistRelease({
  project,
  projectId,
  deploymentId,
  containerId,
  cName,
  hostPort,
  runtimeSpec,
  correlationId,
  deps,
  opts,
  statusOptions,
  fail,
  abandonRelease,
}) {
  // ── Last check before traffic moves ─────────────────────────────────────────
  // Cancelling is allowed while a release is in flight, and this job is long past
  // its entry guard. Routing is the point of no return: after it, visitors are
  // being served by a release someone asked to stop. The container is healthy but
  // nothing points at it yet, so stopping here is clean.
  const finishedStatus = await getFinishedStatus(deploymentId);
  if (finishedStatus) {
    return abandonRelease(finishedStatus, { hasContainer: true });
  }

  // Suspending a project already stops new deployments being created. One that
  // was in flight when the suspension landed should not slip past that, so it is
  // checked here too. Failing rather than returning quietly matters: a release
  // left mid-flight would satisfy the one-active-deployment check forever and
  // block the project even after it is reactivated.
  const currentProject = await Project.findById(projectId)
    .select('status activeDeploymentId lifecycle deploymentFreeze')
    .lean();
  if (currentProject && currentProject.status !== ProjectStatus.ACTIVE) {
    await logEvent(
      deploymentId,
      'DEPLOY',
      'ERROR',
      `Release stopped before routing: project is ${currentProject.status}.`,
      correlationId,
    );
    await deps.stopAndRemoveContainer(cName);
    return fail(
      'PROJECT_NOT_ACTIVE',
      `Project is ${currentProject.status}; the release was not published.`,
    );
  }

  // Pause and freeze are rechecked here as well as at admission: either may be
  // set while this release was building. The only release allowed through a
  // pause is an explicit "resume with a new deployment" whose fencing version
  // is still current.
  const lifecycleIntent = await getLifecycleIntent(deploymentId);
  const isResumeHandoff = isCurrentLifecycleIntent(currentProject, lifecycleIntent);
  let platformFreeze;
  try {
    platformFreeze = await (deps.readPlatformDeploymentFreeze ?? readPlatformDeploymentFreeze)();
  } catch (err) {
    // Fail closed: without the platform policy, do not publish.
    await logEvent(
      deploymentId,
      'DEPLOY',
      'ERROR',
      'Could not read the platform deployment policy, so the release was not published.',
      correlationId,
    );
    logger.error('Pipeline: platform freeze read failed', { error: err.message });
    await deps.stopAndRemoveContainer(cName);
    return fail('LIFECYCLE_POLICY_UNAVAILABLE', 'Deployment policy could not be read.');
  }
  const lifecycleRefusal = currentProject
    ? getDeploymentRefusal(currentProject, { platformFreeze, allowPaused: isResumeHandoff })
    : null;
  if (lifecycleRefusal) {
    await logEvent(
      deploymentId,
      'DEPLOY',
      'ERROR',
      `Release stopped before routing: ${lifecycleRefusal.message}`,
      correlationId,
    );
    await deps.stopAndRemoveContainer(cName);
    return fail(LIFECYCLE_FAILURE_CODES[lifecycleRefusal.code], lifecycleRefusal.message);
  }

  // ── Nginx route activation ──────────────────────────────────────────────────
  if (env.NGINX_ENABLED) {
    const { subdomain, isUsable: subdomainUsable } = resolveProjectSubdomain(project);

    if (!subdomainUsable && opts.failOnInvalidSubdomain) {
      await logEvent(
        deploymentId,
        'DEPLOY',
        'ERROR',
        `Subdomain "${subdomain}" is invalid or reserved.`,
        correlationId,
      );
      await deps.stopAndRemoveContainer(cName);
      return fail('SUBDOMAIN_INVALID', `Subdomain "${subdomain}" cannot be used.`);
    }

    if (subdomainUsable) {
      try {
        const customDomains = await findRoutableCustomDomains(projectId);
        const routes = buildAppRoutes({
          subdomain,
          customDomains,
          port: hostPort,
          deploymentId: deploymentId.toString(),
          isStreaming: runtimeSpec?.isStreaming === true,
        });
        await applyRoutes(routes, deps);

        const newlyActiveIds = customDomains
          .filter((domain) => domain.status !== DomainStatus.ACTIVE)
          .map((domain) => domain._id);
        if (newlyActiveIds.length > 0) {
          try {
            for (const domain of customDomains.filter(
              (candidate) => candidate.status !== DomainStatus.ACTIVE,
            )) {
              const transitioned = await Domain.updateOne(
                { _id: domain._id, status: domain.status },
                {
                  $set: {
                    status: DomainStatus.ACTIVE,
                    activatedAt: new Date(),
                    operationError: null,
                    operationCompletedAt: new Date(),
                  },
                },
              );
              if (transitioned.modifiedCount > 0) {
                await writeAuditEvent({
                  action: 'domain.activated',
                  outcome: AuditOutcome.SUCCESS,
                  actorId: null,
                  targetType: 'domain',
                  targetId: domain._id.toString(),
                  correlationId,
                  metadata: {
                    projectId: projectId.toString(),
                    hostname: domain.hostnameNormalized,
                    activatedByDeployment: deploymentId.toString(),
                  },
                });
              }
            }
          } catch (err) {
            logger.warn('ReleasePipeline: custom-domain state reconciliation deferred', {
              deploymentId: deploymentId.toString(),
              projectId: projectId.toString(),
              error: err.message,
            });
          }
        }
        await logEvent(
          deploymentId,
          'DEPLOY',
          'INFO',
          `Nginx routes active for the platform hostname and verified custom domains.`,
          correlationId,
        );
      } catch (err) {
        await logEvent(
          deploymentId,
          'DEPLOY',
          'ERROR',
          `Nginx route activation failed: ${err.message}`,
          correlationId,
        );
        await deps.stopAndRemoveContainer(cName);
        return fail('NGINX_ROUTE_FAILED', `Nginx configuration failed: ${err.message}`);
      }

      // Persist subdomain assignment on first-time deployment
      if (opts.persistSubdomain && !project.platformSubdomain) {
        await Project.updateOne({ _id: projectId }, { $set: { platformSubdomain: subdomain } });
      }
    }
  } else if (env.ALLOW_UNROUTED_RELEASES) {
    await logEvent(
      deploymentId,
      'DEPLOY',
      'WARN',
      'Nginx routing disabled (NGINX_ENABLED=false) — the app will not be reachable via its platform subdomain.',
      correlationId,
    );
  } else {
    // Going live here would retire the serving release for one nobody can reach.
    await logEvent(
      deploymentId,
      'DEPLOY',
      'ERROR',
      'This worker has Nginx routing disabled (NGINX_ENABLED=false), so the release could not be connected to its address. The previous release keeps serving.',
      correlationId,
    );
    await deps.stopAndRemoveContainer(cName);
    return fail('ROUTE_NOT_CONNECTED', 'Release not routed: this worker has Nginx disabled.');
  }

  // ── Persist active state, then retire the previous container ────────────────
  // The candidate is already live and routed. Persist the project pointer first,
  // then HEALTHY state, before touching the previous container. If either write
  // fails, throw so BullMQ can retry this idempotent pipeline; never report success
  // while the database disagrees with the live route. On retry the deterministic
  // candidate name is replaced and the pointer write is safe to repeat.
  let oldDeployment = null;
  try {
    // Read under the lock: a resume or another release may have changed it
    // since this job loaded the project.
    const previousActiveId = currentProject?.activeDeploymentId ?? project.activeDeploymentId;
    if (previousActiveId) {
      oldDeployment = await Deployment.findById(previousActiveId).lean();
    }

    await Project.updateOne(
      { _id: projectId },
      {
        $set: {
          activeDeploymentId: deploymentId,
          ...(isResumeHandoff ? resumedLifecycleFields(lifecycleIntent) : {}),
        },
      },
    );

    // Seed uptime now so the overview shows it before the first periodic sweep.
    const liveState = await deps.inspectContainer(cName);
    const completedAt = new Date();
    await updateStatus(
      deploymentId,
      DeploymentStatus.HEALTHY,
      {
        activeContainerId: containerId,
        completedAt,
        runtime: toRuntimeState(liveState, completedAt),
      },
      statusOptions,
    );
    if (isResumeHandoff) {
      await completeResumeHandoff(lifecycleIntent, deploymentId, correlationId);
    }
  } catch (err) {
    logger.error('ReleasePipeline: CRITICAL — post-activation state update failed', {
      deploymentId: deploymentId.toString(),
      projectId: projectId.toString(),
      correlationId,
      error: err.message,
    });
    throw err;
  }

  return { ok: true, oldDeployment };
}

// Deployment failure codes for a lifecycle refusal caught before routing.
const LIFECYCLE_FAILURE_CODES = Object.freeze({
  [LifecycleErrorCode.PAUSED]: 'PROJECT_PAUSED',
  [LifecycleErrorCode.FROZEN]: 'DEPLOYMENTS_FROZEN',
  [LifecycleErrorCode.PLATFORM_FROZEN]: 'PLATFORM_DEPLOYMENTS_FROZEN',
});

async function getLifecycleIntent(deploymentId) {
  const deployment = await Deployment.findById(deploymentId).select('lifecycleIntent').lean();
  return deployment?.lifecycleIntent?.operationId ? deployment.lifecycleIntent : null;
}

/**
 * True when this release is the explicit "resume with a new deployment" the
 * project is still waiting for: same operation, same fencing version. A later
 * pause, resume or schedule bumps the version and this release stays out.
 */
export function isCurrentLifecycleIntent(project, intent) {
  return Boolean(
    intent &&
    project?.lifecycle?.version === intent.fenceVersion &&
    String(project.lifecycle.pendingOperationId ?? '') === String(intent.operationId),
  );
}

function resumedLifecycleFields() {
  return {
    'lifecycle.desiredState': DesiredRuntimeState.RUNNING,
    'lifecycle.observedState': RuntimeState.RUNNING,
    'lifecycle.pendingOperationId': null,
    'lifecycle.pausedAt': null,
    'lifecycle.pausedBy': null,
    'lifecycle.pauseReason': null,
    'lifecycle.pauseSource': null,
    'lifecycle.lastError': null,
    'lifecycle.capacityReservedAt': null,
    'lifecycle.observedAt': new Date(),
  };
}

async function completeResumeHandoff(intent, deploymentId, correlationId) {
  await LifecycleOperation.updateOne(
    {
      _id: intent.operationId,
      status: { $in: [LifecycleOperationStatus.ACCEPTED, LifecycleOperationStatus.RUNNING] },
    },
    {
      $set: {
        status: LifecycleOperationStatus.SUCCEEDED,
        stage: 'DONE',
        completedAt: new Date(),
        resultSummary: 'Resumed with a new deployment.',
      },
    },
  );
  writeAuditEvent({
    action: 'project.lifecycle.resume.succeeded',
    outcome: AuditOutcome.SUCCESS,
    actorRole: 'system',
    targetType: 'deployment',
    targetId: deploymentId.toString(),
    correlationId,
    metadata: { operationId: String(intent.operationId), viaDeployment: true },
  }).catch(() => {});
}

function hasCrashed(state) {
  return !state.running || state.restarting || state.restartCount > 0;
}

// NOTE: Docker resets ExitCode while it restarts a container, so once a
// restart has happened the code no longer describes the crash.
function describeCrash(state, exitedVerb) {
  return state.running || state.restartCount > 0
    ? `kept crashing (restarted ${state.restartCount} time${state.restartCount === 1 ? '' : 's'})`
    : `${exitedVerb} (code ${state.exitCode})`;
}

// The container is removed right after a failed start, taking the app's own
// error output with it; copy the tail into the deployment log first so the
// owner can see why it failed, and name the cause when it is a known one.
// Optional dep: test doubles may omit it.
async function reportAppOutput(deps, cName, deploymentId, correlationId, { appPort, envVars }) {
  if (!deps.getContainerLogs) {
    return { diagnosis: null, appReport: null };
  }
  const lines = await deps.getContainerLogs(cName);
  const { lines: distinctLines, repeats } = collapseRepeatedLines(lines);
  // Pattern redaction alone misses a secret the app prints as a bare value.
  for (const line of distinctLines) {
    await logEvent(
      deploymentId,
      'DEPLOY',
      classifyAppLine(line),
      `[app] ${scrubEnvValues(line, envVars)}`,
      correlationId,
    );
  }
  if (repeats > 1) {
    await logEvent(
      deploymentId,
      'DEPLOY',
      'INFO',
      `[app] (The output above repeated ${repeats} times as your app was restarted.)`,
      correlationId,
    );
  }
  const diagnosis = diagnoseAppOutput(lines, { appPort });
  if (diagnosis) {
    await logEvent(deploymentId, 'DEPLOY', 'ERROR', diagnosis.detail, correlationId);
  }
  // The summary is shown on the deployment page, so it gets the log redaction too.
  const appError = summarizeAppError(lines, envVars);
  const appReport = appError ? redactLogLine(`${APP_REPORT_PREFIX}${appError}`) : null;
  return { diagnosis, appReport };
}
