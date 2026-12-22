import 'dotenv/config';
import {
  connectDatabase,
  disconnectDatabase,
  AuditEvent,
  configurePlanDefaults,
} from '@hellodeploy/database';
import {
  createRedisConnection,
  createDeploymentQueue,
  createDeploymentWorker,
  createNotificationQueue,
  createNotificationWorker,
  createBuilderControlWorker,
  createLifecycleQueue,
  createLifecycleWorker,
  classifyRedisError,
} from '@hellodeploy/queue';
import { BUILDER_STATUS_PUBLISH_MS, JobType, validateJobPayload } from '@hellodeploy/contracts';
import { logger, configureAuditService } from '@hellodeploy/observability';
import { env } from './config/env.js';
import { guardWorkerDatabase } from './config/database-guard.js';
import { setWorkerQueue, setWorkerLifecycleQueue } from './queue/worker-queue.js';
import { setWorkerRedis } from './queue/worker-redis.js';
import { validateNginxConfig } from './nginx/helper-client.js';
import { ensureBuildBuilder, verifyRemoteBuildBuilder } from './deployment/build.js';
import { verifyRegistryAccess } from './deployment/registry.js';
import { handleBuildDeployment } from './jobs/build-deployment.job.js';
import { handleActivateRelease } from './jobs/activate-release.job.js';
import { handleRollbackRelease } from './jobs/rollback-release.job.js';
import { handleVerifyDomain } from './jobs/verify-domain.job.js';
import { handleActivateDomain } from './jobs/activate-domain.job.js';
import { handleRemoveDomain } from './jobs/remove-domain.job.js';
import { handleStopProject } from './jobs/stop-project.job.js';
import { handleDeleteProject } from './jobs/delete-project.job.js';
import { handleSetProjectMaintenance } from './jobs/set-project-maintenance.job.js';
import { handleCleanupReleases } from './jobs/cleanup-releases.job.js';
import { createGracefulWorkerShutdown } from './lifecycle.js';
import { processLifecycleJob } from './lifecycle/index.js';
import { reconcileLifecycleState, LIFECYCLE_RECONCILE_INTERVAL_MS } from './lifecycle/reconcile.js';
import { runDueSchedules } from './lifecycle/scheduler.js';
import { handleSendNotification, sweepNotifications } from './jobs/send-notification.job.js';
import { archiveDeploymentsForStudy } from './jobs/archive-study.job.js';
import { archiveAuditEventsForStudy } from './jobs/archive-audit-study.job.js';
import {
  sweepContainerUptime,
  CONTAINER_UPTIME_SWEEP_MS,
} from './deployment/container-uptime-sweep.js';
import { setNotificationQueue } from './queue/notification-queue.js';
import { createBuilderRuntime } from './builder/builder-runtime.js';
import { setBuilderController } from './builder/builder-registry.js';
import { failInterruptedBuilderDeployments } from './builder/interrupted-builds.js';
import {
  createMonitoringCollector,
  startMonitoringLoop,
  toRawSample,
} from './monitoring/collector.js';
import { createAlertEngine } from './monitoring/alert-engine.js';
import { createHistoryWriter } from './monitoring/history.js';
import { setAlertReporter } from './monitoring/registry.js';
import { createHistoryService } from './observability/history-service.js';
import { openHistoryStore } from './observability/history-store.js';
import { createRouteRegistry } from './observability/route-registry.js';
import { createTrafficService } from './observability/traffic-service.js';

logger.info('Worker: starting HelloDeploy deployment worker', {
  nodeEnv: env.NODE_ENV,
  concurrency: env.WORKER_CONCURRENCY,
  redisMode: env.REDIS_MODE,
});

if (env.NGINX_ENABLED) {
  try {
    await validateNginxConfig();
  } catch (err) {
    // The fatal handler logs only the error type. Helper errors carry nginx -t
    // output and socket paths, never credentials, so log the reason here.
    logger.error('Worker: Nginx validation failed at startup', { error: err.message });
    throw err;
  }
  logger.info('Worker: Nginx helper connected and configuration valid');
}

if (env.BUILD_BUILDER_NAME) {
  // A builder failure must not stop the worker: activations and rollbacks still
  // need it, and each build then fails with Docker's own explanation.
  try {
    if (env.BUILD_EXECUTOR === 'remote-buildkit') {
      await verifyRemoteBuildBuilder(env.BUILD_BUILDER_NAME);
      await verifyRegistryAccess(env.USER_IMAGE_REGISTRY);
      logger.info('Worker: remote BuildKit builder ready', {
        builder: env.BUILD_BUILDER_NAME,
        registry: env.USER_IMAGE_REGISTRY,
      });
    } else {
      const { created } = await ensureBuildBuilder({
        name: env.BUILD_BUILDER_NAME,
        memoryMb: env.BUILD_MEMORY_MB,
        dnsServers: env.BUILD_DNS_SERVERS,
      });
      logger.info('Worker: memory-limited build builder ready', {
        builder: env.BUILD_BUILDER_NAME,
        memoryMb: env.BUILD_MEMORY_MB,
        dnsServers: env.BUILD_DNS_SERVERS,
        created,
      });
    }
  } catch (err) {
    logger.error('Worker: build builder unavailable; builds will fail until it is fixed', {
      builder: env.BUILD_BUILDER_NAME,
      executor: env.BUILD_EXECUTOR,
      error: err.message,
    });
  }
} else {
  logger.warn(
    'Worker: BUILD_BUILDER_NAME is unset; BuildKit ignores the per-build memory limit, so BUILD_MEMORY_MB is not enforced',
  );
}

// ── Database connection ────────────────────────────────────────────────────────

await connectDatabase(env.MONGODB_URI);
logger.info('Worker: database connected');
await guardWorkerDatabase({
  isProduction: env.NODE_ENV === 'production',
  nonproductionEnvironmentId: env.HELLODEPLOY_NONPRODUCTION_ENVIRONMENT_ID,
});

configureAuditService(AuditEvent);
configurePlanDefaults({
  memoryMb: env.RUNTIME_MEMORY_MB,
  buildTimeoutSeconds: Math.floor(env.BUILD_TIMEOUT_MS / 1000),
});

// ── Redis + BullMQ worker ──────────────────────────────────────────────────────

const redis = createRedisConnection(env.REDIS_CONNECTION);

redis.on('error', (err) => {
  logger.error('Worker: Redis connection error', { error: classifyRedisError(err) });
});

// Expose queue to job handlers that need to enqueue follow-on jobs
const queue = createDeploymentQueue(redis);
const notificationQueue = createNotificationQueue(redis);
const lifecycleQueue = createLifecycleQueue(redis);
setWorkerQueue(queue);
setWorkerLifecycleQueue(lifecycleQueue);
setNotificationQueue(notificationQueue);
// Expose the connection for fire-and-forget publishes (live deploy logs)
setWorkerRedis(redis);

/**
 * Main job processor — dispatches to the correct handler by job name.
 *
 * @param {import('bullmq').Job} job
 */
async function processJob(job) {
  logger.info('Worker: processing job', {
    jobId: job.id,
    jobType: job.name,
    attemptsMade: job.attemptsMade,
  });

  validateJobPayload(job.name, job.data);

  switch (job.name) {
    case JobType.BUILD_DEPLOYMENT:
      await handleBuildDeployment(job);
      break;
    case JobType.ACTIVATE_RELEASE:
      await handleActivateRelease(job);
      break;
    case JobType.ROLLBACK_RELEASE:
      await handleRollbackRelease(job);
      break;
    case JobType.VERIFY_DOMAIN:
      await handleVerifyDomain(job);
      break;
    case JobType.ACTIVATE_DOMAIN:
      await handleActivateDomain(job);
      break;
    case JobType.REMOVE_DOMAIN:
      await handleRemoveDomain(job);
      break;
    case JobType.STOP_PROJECT:
      await handleStopProject(job);
      break;
    case JobType.DELETE_PROJECT:
      await handleDeleteProject(job);
      break;
    case JobType.SET_PROJECT_MAINTENANCE:
      await handleSetProjectMaintenance(job);
      break;
    case JobType.CLEANUP_RELEASES:
      await handleCleanupReleases(job);
      break;
    default:
      // Throwing marks the job failed in BullMQ; completing it silently would
      // hide a contract mismatch between the web enqueuer and this worker.
      throw new Error(`Unknown job type: ${job.name}`);
  }
}

// ── On-demand builder (off unless BUILDER_CONTROL_ENABLED) ─────────────────────
// Its control queue has its own consumer, so Start, Stop and Emergency Stop are
// handled while the deployment worker is busy with a build.
let builderControlWorker = null;
let builderTickInterval = null;
if (env.BUILDER_CONTROL_ENABLED) {
  const builderController = createBuilderRuntime({ redis, logger });
  setBuilderController(builderController);
  // Counted before this worker connects: any worker found now may own a build.
  if ((await queue.getWorkersCount()) === 0) {
    const interrupted = await failInterruptedBuilderDeployments();
    if (interrupted > 0) {
      logger.warn('Worker: failed builds interrupted by a restart', { interrupted });
    }
  }
  await builderController.reconcile();
  builderTickInterval = setInterval(
    () =>
      builderController
        .tick()
        .catch((err) => logger.error('Worker: builder status tick failed', { error: err.message })),
    BUILDER_STATUS_PUBLISH_MS,
  );
  builderTickInterval.unref();
  builderControlWorker = createBuilderControlWorker(redis, async (job) => {
    const result = await builderController.handleControlJob(job.data);
    logger.info('Worker: builder control request handled', {
      action: job.data?.action,
      ok: result.ok,
    });
    return result;
  });
  logger.info('Worker: builder control enabled', { unit: env.BUILDER_CONTROL_UNIT });
}

const worker = createDeploymentWorker(redis, processJob, env.WORKER_CONCURRENCY);
// Pause, resume and restart have their own consumer so they never wait behind a build.
const lifecycleWorker = createLifecycleWorker(redis, processLifecycleJob);
lifecycleWorker.on('failed', (job, err) => {
  logger.error('Worker: lifecycle job failed', {
    jobId: job?.id,
    jobType: job?.name,
    error: err.message,
  });
});
lifecycleWorker.on('error', (err) => {
  logger.error('Worker: lifecycle worker error', { error: classifyRedisError(err) });
});

// Paused projects stay stopped across reboots and Docker restarts, and
// operations a crash or Redis outage stranded are finished. Runs regardless of
// LIFECYCLE_CONTROLS_ENABLED: enforcement must outlive the feature flag.
const runLifecycleReconcile = () =>
  reconcileLifecycleState()
    .then((result) => {
      const acted = Object.values(result).some((count) => count > 0);
      if (acted) {
        logger.info('Worker: lifecycle reconciliation acted', result);
      }
    })
    .catch((err) =>
      logger.error('Worker: lifecycle reconciliation failed', { error: err.message }),
    );
// Schedules are a user feature, so unlike enforcement they only run while the
// flag is on; switching it off stops new scheduled runs.
const runLifecycleTick = async () => {
  await runLifecycleReconcile();
  if (!env.LIFECYCLE_CONTROLS_ENABLED) {
    return;
  }
  await runDueSchedules()
    .then((result) => {
      if (result.ran + result.refused > 0) {
        logger.info('Worker: lifecycle schedules ran', result);
      }
    })
    .catch((err) => logger.error('Worker: lifecycle schedules failed', { error: err.message }));
};
await runLifecycleTick();
const lifecycleReconcileInterval = setInterval(runLifecycleTick, LIFECYCLE_RECONCILE_INTERVAL_MS);
lifecycleReconcileInterval.unref();
const notificationWorker = createNotificationWorker(
  redis,
  async (job) => {
    validateJobPayload(job.name, job.data);
    await handleSendNotification(job);
  },
  env.NOTIFICATION_WORKER_CONCURRENCY,
);

await sweepNotifications({ queue: notificationQueue });
const notificationSweepInterval = setInterval(
  () => sweepNotifications({ queue: notificationQueue }).catch(() => {}),
  60_000,
);
notificationSweepInterval.unref();

// Raw deployment logs expire after 30 days and audit events after 90; copy
// both into the anonymized study archive well before that.
const runStudyArchive = () =>
  Promise.all([
    archiveDeploymentsForStudy()
      .then((archived) => {
        if (archived > 0) {
          logger.info('Worker: archived deployments for study', { archived });
        }
      })
      .catch((err) => logger.error('Worker: study archive sweep failed', { error: err.message })),
    archiveAuditEventsForStudy()
      .then((archived) => {
        if (archived > 0) {
          logger.info('Worker: archived audit events for study', { archived });
        }
      })
      .catch((err) =>
        logger.error('Worker: audit study archive sweep failed', { error: err.message }),
      ),
  ]);
runStudyArchive();
const studyArchiveInterval = setInterval(runStudyArchive, 60 * 60 * 1000);
studyArchiveInterval.unref();

// Feeds the "Running for" line on project overviews; the web has no Docker access.
const runContainerUptimeSweep = () =>
  sweepContainerUptime().catch((err) =>
    logger.error('Worker: container uptime sweep failed', { error: err.message }),
  );
runContainerUptimeSweep();
const containerUptimeInterval = setInterval(runContainerUptimeSweep, CONTAINER_UPTIME_SWEEP_MS);
containerUptimeInterval.unref();

// Shared host and container sampling for the admin operations overview.
// Runs whether or not anyone has the dashboard open; failures stay inside
// the collector and never reach the deployment queue.
let stopMonitoring = () => {};
let trafficService = null;
let historyService = null;
let historyStore = null;
const monitoringCollector = env.MONITORING_COLLECTOR_ENABLED
  ? createMonitoringCollector({
      redis,
      logger,
      workspacePath: env.BUILD_WORKSPACE_ROOT,
      publicDomain: env.PLATFORM_DOMAIN,
      buildExecutor: env.BUILD_EXECUTOR,
      buildMemoryMb: env.BUILD_MEMORY_MB,
      validateNginx: env.NGINX_ENABLED ? validateNginxConfig : null,
      deps: {
        readQueue: async () => {
          const counts = await queue.getJobCounts('waiting', 'active', 'delayed');
          return { ...counts, paused: await queue.isPaused() };
        },
        readTraffic: () =>
          trafficService?.summarize() ?? {
            enabled: false,
            reason: 'Traffic telemetry is off (OBSERVABILITY_TRAFFIC_ENABLED)',
          },
        readHistory: () =>
          historyService?.status() ?? {
            enabled: false,
            reason: 'Long-term history is off (OBSERVABILITY_HISTORY_ENABLED)',
          },
      },
    })
  : null;
if (monitoringCollector) {
  const history = createHistoryWriter({ logger });
  const alerts = createAlertEngine({ redis, logger });
  setAlertReporter(async (outcome) =>
    alerts.recordDeployment(outcome, await monitoringCollector.getPolicy()),
  );
  stopMonitoring = startMonitoringLoop({
    collector: monitoringCollector,
    logger,
    onSnapshot: async (snapshot) => {
      const policy = await monitoringCollector.getPolicy();
      await history.record(toRawSample(snapshot), policy);
      await alerts.evaluate(snapshot, policy);
      await historyService?.recordSnapshot(snapshot, policy).catch((error) => {
        logger.warn('Observability: history snapshot failed', { error: error.message });
      });
    },
  });
  logger.info('Worker: monitoring collector started');
}

// Long-term SQLite history. Off by default; if the database cannot be opened
// (no node:sqlite, bad path, permissions) the worker runs without it.
if (monitoringCollector && env.OBSERVABILITY_HISTORY_ENABLED) {
  openHistoryStore({
    path: env.OBSERVABILITY_DB_PATH,
    logger,
    minFreeBytes: env.OBSERVABILITY_HISTORY_MIN_FREE_MB * 1024 * 1024,
  })
    .then((store) => {
      historyStore = store;
      historyService = createHistoryService({ store, redis, logger });
      logger.info('Observability: history store opened');
    })
    .catch((error) => {
      logger.error('Observability: history store did not open', { error: error.message });
    });
}

// Per-project traffic from the nginx telemetry feed. Off by default; a
// failure to start (port taken, bad config) is logged and leaves every other
// part of the worker running.
if (monitoringCollector && env.OBSERVABILITY_TRAFFIC_ENABLED) {
  const service = createTrafficService({
    redis,
    logger,
    port: env.OBSERVABILITY_TRAFFIC_PORT,
    registry: createRouteRegistry({
      platformDomain: env.PLATFORM_DOMAIN,
      deploymentDomain: env.DEPLOYMENT_DOMAIN,
      logger,
    }),
    getPolicy: () => monitoringCollector.getPolicy(),
    onMinutesClosed: async (closed, visitorsAt) =>
      historyService?.recordTrafficMinutes(closed, visitorsAt),
  });
  service
    .start()
    .then(() => {
      trafficService = service;
    })
    .catch((error) => {
      logger.error('Observability: traffic listener did not start', { error: error.message });
    });
}

worker.on('completed', (job) => {
  monitoringCollector?.recordJobOutcome('completed');
  logger.info('Worker: job completed', { jobId: job.id, jobType: job.name });
});

worker.on('failed', (job, err) => {
  monitoringCollector?.recordJobOutcome('failed');
  logger.error('Worker: job failed', {
    jobId: job?.id,
    jobType: job?.name,
    error: err.message,
    attemptsMade: job?.attemptsMade,
  });
});

worker.on('error', (err) => {
  logger.error('Worker: worker error', { error: classifyRedisError(err) });
});

logger.info('Worker: ready — listening for jobs');

// ── Graceful shutdown ──────────────────────────────────────────────────────────

const shutdown = createGracefulWorkerShutdown({
  workers: [
    worker,
    lifecycleWorker,
    notificationWorker,
    ...(builderControlWorker ? [builderControlWorker] : []),
  ],
  closeRedis: async () => {
    clearInterval(builderTickInterval);
    clearInterval(notificationSweepInterval);
    clearInterval(studyArchiveInterval);
    clearInterval(containerUptimeInterval);
    clearInterval(lifecycleReconcileInterval);
    stopMonitoring();
    await trafficService?.stop();
    historyStore?.close();
    await Promise.all([queue.close(), lifecycleQueue.close(), notificationQueue.close()]);
    await redis.quit();
  },
  closeDatabase: disconnectDatabase,
  logger,
});

async function handleSignal(signal) {
  const result = await shutdown(signal);
  if (!result.ok) {
    process.exitCode = 1;
  }
}

process.once('SIGTERM', () => void handleSignal('SIGTERM'));
process.once('SIGINT', () => void handleSignal('SIGINT'));
