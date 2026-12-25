/**
 * BullMQ job type names and payload schemas (JSDoc).
 * All worker jobs must conform to these contracts.
 *
 * Payload versioning: increment `version` when adding required fields.
 * Workers must handle current and previous version gracefully.
 *
 * @module @hellodeploy/contracts/jobs
 */

/** Job type identifiers — use these as BullMQ queue/job names */
export const JobType = Object.freeze({
  VALIDATE_PROJECT: 'VALIDATE_PROJECT',
  BUILD_DEPLOYMENT: 'BUILD_DEPLOYMENT',
  ACTIVATE_RELEASE: 'ACTIVATE_RELEASE',
  ROLLBACK_RELEASE: 'ROLLBACK_RELEASE',
  STOP_PROJECT: 'STOP_PROJECT',
  RESTART_PROJECT: 'RESTART_PROJECT',
  DELETE_PROJECT: 'DELETE_PROJECT',
  SET_PROJECT_MAINTENANCE: 'SET_PROJECT_MAINTENANCE',
  VERIFY_DOMAIN: 'VERIFY_DOMAIN',
  ACTIVATE_DOMAIN: 'ACTIVATE_DOMAIN',
  REMOVE_DOMAIN: 'REMOVE_DOMAIN',
  CLEANUP_RELEASES: 'CLEANUP_RELEASES',
  COLLECT_METRICS: 'COLLECT_METRICS',
  CHECK_INACTIVITY: 'CHECK_INACTIVITY',
  SEND_NOTIFICATION: 'SEND_NOTIFICATION',
  // Lifecycle operations run on their own queue so a long build never delays a pause.
  PAUSE_APPLICATION: 'PAUSE_APPLICATION',
  RESUME_APPLICATION: 'RESUME_APPLICATION',
  RESTART_APPLICATION: 'RESTART_APPLICATION',
  RESIZE_APPLICATION: 'RESIZE_APPLICATION',
  RECONCILE_APPLICATION_STATE: 'RECONCILE_APPLICATION_STATE',
});

/** Job names carried by the lifecycle queue. */
export const LIFECYCLE_JOB_TYPES = Object.freeze([
  JobType.PAUSE_APPLICATION,
  JobType.RESUME_APPLICATION,
  JobType.RESTART_APPLICATION,
  JobType.RESIZE_APPLICATION,
  JobType.RECONCILE_APPLICATION_STATE,
]);

/**
 * @typedef {BaseJobPayload & {
 *   projectId: string;
 *   operationId: string;
 * }} LifecycleOperationPayload
 *
 * The queue carries stable ids only; the LifecycleOperation record holds the
 * intent, fencing version and reason.
 */

/**
 * @typedef {Object} BaseJobPayload
 * @property {number} version        - Payload schema version
 * @property {string} correlationId  - Request trace ID (from web API)
 * @property {string} actorId        - User ID who triggered the job (or 'system')
 * @property {string} actorRole      - PlatformRole of actor
 */

/**
 * @typedef {BaseJobPayload & {
 *   projectId: string;
 *   repositoryId: string;
 *   branch: string;
 *   commitSha: string;
 * }} ValidateProjectPayload
 */

/**
 * @typedef {BaseJobPayload & {
 *   projectId: string;
 *   deploymentId: string;
 *   commitSha: string;
 *   repositoryId: string;
 *   runtimeType: string;
 *   buildArgs?: Record<string, string>;
 *   noCache?: boolean;
 * }} BuildDeploymentPayload
 *
 * Version 2 stores commit, repository, runtime, and build settings in the
 * Deployment configuration snapshot; the queue carries only stable IDs.
 */

/**
 * @typedef {BaseJobPayload & {
 *   projectId: string;
 *   deploymentId: string;
 *   imageId: string;
 *   targetPort: number;
 *   resourceLimits: {
 *     memoryMb: number;
 *     cpuCores: number;
 *     pidsLimit: number;
 *   };
 * }} ActivateReleasePayload
 */

/**
 * @typedef {BaseJobPayload & {
 *   projectId: string;
 *   targetDeploymentId: string;
 * }} RollbackReleasePayload
 */

/**
 * @typedef {BaseJobPayload & {
 *   projectId: string;
 *   reason: string;
 * }} StopProjectPayload
 */

/**
 * @typedef {BaseJobPayload & {
 *   projectId: string;
 * }} RestartProjectPayload
 */

/**
 * @typedef {BaseJobPayload & {
 *   projectId: string;
 *   projectSlug: string;
 *   containerIds: string[];
 *   imageTags: string[];
 *   registryImageRefs?: string[];
 * }} DeleteProjectPayload
 */

/**
 * @typedef {BaseJobPayload & {
 *   projectId: string;
 *   enabled: boolean;
 *   message?: string;
 * }} SetProjectMaintenancePayload
 */

/**
 * @typedef {BaseJobPayload & {
 *   domainId: string;
 *   projectId: string;
 *   hostname: string;
 * }} VerifyDomainPayload
 */

/**
 * @typedef {BaseJobPayload & {
 *   version: 2;
 *   domainId: string;
 *   projectId: string;
 *   hostname: string;
 *   lifecycleVersion: number;
 *   operationId: string;
 * }} DomainOperationPayload
 */

/**
 * @typedef {BaseJobPayload & {
 *   projectId?: string;
 *   olderThanMs?: number;
 * }} CleanupReleasesPayload
 */

/**
 * @typedef {BaseJobPayload & {
 *   projectId?: string;
 * }} CollectMetricsPayload
 */

/**
 * @typedef {BaseJobPayload & {
 *   inactivityThresholdDays: number;
 *   suspensionThresholdDays: number;
 * }} CheckInactivityPayload
 */

/** Default retry policies per job type */
export const JobRetryPolicy = Object.freeze({
  [JobType.VALIDATE_PROJECT]: { attempts: 3, backoff: { type: 'exponential', delay: 2000 } },
  [JobType.BUILD_DEPLOYMENT]: { attempts: 1, backoff: { type: 'fixed', delay: 0 } },
  [JobType.ACTIVATE_RELEASE]: { attempts: 2, backoff: { type: 'exponential', delay: 3000 } },
  [JobType.ROLLBACK_RELEASE]: { attempts: 2, backoff: { type: 'exponential', delay: 3000 } },
  [JobType.STOP_PROJECT]: { attempts: 3, backoff: { type: 'exponential', delay: 2000 } },
  [JobType.RESTART_PROJECT]: { attempts: 2, backoff: { type: 'exponential', delay: 3000 } },
  [JobType.DELETE_PROJECT]: { attempts: 3, backoff: { type: 'exponential', delay: 2000 } },
  [JobType.SET_PROJECT_MAINTENANCE]: { attempts: 3, backoff: { type: 'exponential', delay: 2000 } },
  [JobType.VERIFY_DOMAIN]: { attempts: 3, backoff: { type: 'exponential', delay: 5000 } },
  [JobType.ACTIVATE_DOMAIN]: { attempts: 3, backoff: { type: 'exponential', delay: 5000 } },
  [JobType.REMOVE_DOMAIN]: { attempts: 3, backoff: { type: 'exponential', delay: 5000 } },
  [JobType.CLEANUP_RELEASES]: { attempts: 3, backoff: { type: 'exponential', delay: 5000 } },
  [JobType.COLLECT_METRICS]: { attempts: 2, backoff: { type: 'fixed', delay: 1000 } },
  [JobType.CHECK_INACTIVITY]: { attempts: 2, backoff: { type: 'fixed', delay: 5000 } },
  [JobType.SEND_NOTIFICATION]: {
    attempts: 5,
    backoff: { type: 'exponential', delay: 5000 },
  },
  // Lifecycle handlers are idempotent and fenced; the reconciler re-dispatches
  // anything a crash leaves behind, so BullMQ retries stay short.
  [JobType.PAUSE_APPLICATION]: { attempts: 3, backoff: { type: 'exponential', delay: 2000 } },
  [JobType.RESUME_APPLICATION]: { attempts: 1, backoff: { type: 'fixed', delay: 0 } },
  [JobType.RESTART_APPLICATION]: { attempts: 1, backoff: { type: 'fixed', delay: 0 } },
  [JobType.RESIZE_APPLICATION]: { attempts: 1, backoff: { type: 'fixed', delay: 0 } },
  [JobType.RECONCILE_APPLICATION_STATE]: {
    attempts: 2,
    backoff: { type: 'exponential', delay: 5000 },
  },
});
