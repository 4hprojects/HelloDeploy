import { timingSafeEqual } from 'node:crypto';
import {
  Project,
  ProjectMembership,
  ProjectInvitation,
  ApprovalRequest,
  User,
  Deployment,
  DeploymentEvent,
  EnvironmentSecret,
  RegistryCredential,
  Domain,
  Repository,
  Quota,
  ProjectTeardown,
  Notification,
  ProductEvent,
  mongoose,
} from '@hellodeploy/database';
import {
  ProjectRole,
  ProjectStatus,
  ApprovalStatus,
  QuotaScope,
  AuditOutcome,
  DomainStatus,
  JobType,
  normalizeSubdomainLabel,
  isReservedSubdomain,
  isValidSubdomainLabel,
  BuildStrategy,
  RuntimeType,
  getBuildStrategyRuntime,
  isContainerBuildStrategy,
  isPythonBuildStrategy,
  normalizeApplicationRoot,
} from '@hellodeploy/contracts';
import { logger, writeAuditEvent } from '@hellodeploy/observability';
import { enqueueJob } from '@hellodeploy/queue';
import { generateToken, hashToken } from '@hellodeploy/security';
import { env } from '../config/env.js';
import { getDeploymentQueue } from '../queue/client.js';
import { checkCanCreateProject, checkCanAddMember } from './quota.service.js';
import {
  assessAutoApprovalEligibility,
  assessInitialApprovalReadiness,
  isLowRiskRuntime,
} from './approval-readiness.service.js';
import { getRepositoryHistory } from './github.service.js';
import { notifyAdminsOfPendingReview } from './provisional-approval.service.js';
import { releaseCustomHostname } from './domain.service.js';
import { recordProductEvent } from './product-analytics.service.js';
import { sendProjectInviteEmail } from './email.service.js';
import { queueEmailNotification } from './notification.service.js';

const INVITATION_TTL_DAYS = 14;

export async function checkSlugAvailability(value) {
  const slug = normalizeSubdomainLabel(value);
  const valid = isValidSubdomainLabel(slug) && !isReservedSubdomain(slug);
  return { slug, available: valid && !(await Project.exists({ slug })) };
}

// ─── Project CRUD ──────────────────────────────────────────────────────────────

export async function createProject({
  name,
  slug: requestedSlug,
  ownerId,
  sourceIp,
  correlationId,
}) {
  const canCreate = await checkCanCreateProject(ownerId);
  if (!canCreate) {
    return { success: false, error: 'You have reached your project limit.' };
  }

  const slug = normalizeSubdomainLabel(requestedSlug ?? name);
  if (!isValidSubdomainLabel(slug) || isReservedSubdomain(slug)) {
    return {
      success: false,
      error: 'Choose a valid, non-reserved project address.',
      field: 'slug',
    };
  }
  if (await Project.exists({ slug })) {
    return { success: false, error: 'That project address is already in use.', field: 'slug' };
  }

  let project;
  try {
    project = await Project.create({
      name,
      slug,
      ownerId,
      status: ProjectStatus.DRAFT,
      platformSubdomain: slug,
    });
  } catch (error) {
    if (error?.code === 11000) {
      return { success: false, error: 'That project address is already in use.', field: 'slug' };
    }
    throw error;
  }

  await ProjectMembership.create({
    projectId: project._id,
    userId: ownerId,
    role: ProjectRole.OWNER,
    acceptedAt: new Date(),
  });

  await writeAuditEvent({
    action: 'project.created',
    outcome: AuditOutcome.SUCCESS,
    actorId: ownerId.toString(),
    targetType: 'project',
    targetId: project._id.toString(),
    sourceIp,
    correlationId,
    metadata: { name, slug },
  });
  await recordProductEvent({ name: 'project_created', userId: ownerId, projectId: project._id });

  return { success: true, project };
}

export async function getProjectBySlug(slug) {
  return Project.findOne({ slug }).lean();
}

export async function getProjectById(id) {
  return Project.findById(id).lean();
}

export async function getUserMembership(userId, projectId) {
  return ProjectMembership.findOne({ userId, projectId }).lean();
}

export async function updateProject({ projectId, name, actorId, sourceIp, correlationId }) {
  const project = await Project.findById(projectId);
  if (!project) {
    return { success: false, error: 'Project not found.' };
  }

  if (project.status === ProjectStatus.ARCHIVED) {
    return { success: false, error: 'Archived projects cannot be edited.' };
  }

  const trimmedName = name?.trim();
  if (!trimmedName || trimmedName === project.name) {
    return { success: true, project: project.toObject() };
  }

  project.name = trimmedName;
  project.configurationVersion += 1;
  await project.save();

  await writeAuditEvent({
    action: 'project.updated',
    outcome: AuditOutcome.SUCCESS,
    actorId,
    targetType: 'project',
    targetId: project._id.toString(),
    sourceIp,
    correlationId,
    metadata: { name: trimmedName },
  });

  return { success: true, project: project.toObject() };
}

export async function updateBuildConfiguration({
  projectId,
  buildCommand,
  startCommand,
  outputDirectory,
  applicationPort,
  healthCheckPath,
  applicationRoot,
  applicationModule,
  dockerfilePath,
  imageReference,
  buildStrategy,
  actorId,
  sourceIp,
  correlationId,
}) {
  const project = await Project.findById(projectId);
  if (!project) {
    return { success: false, error: 'Project not found.' };
  }

  if (project.status === ProjectStatus.ARCHIVED) {
    return { success: false, error: 'Archived projects cannot be edited.' };
  }

  const selectedStrategy = buildStrategy?.trim() || BuildStrategy.LEGACY_GENERATED;
  const isOwnerImage = isContainerBuildStrategy(selectedStrategy);
  // Leaving an owner image restores the runtime detection last found.
  const runtimeType = isOwnerImage
    ? RuntimeType.CONTAINER
    : project.runtimeType === RuntimeType.CONTAINER
      ? project.detection?.detectedRuntimeType
      : project.runtimeType;
  if (!isOwnerImage && project.runtimeType === RuntimeType.CONTAINER && !runtimeType) {
    return {
      success: false,
      error: 'Run the app check again before switching back to a HelloDeploy build.',
    };
  }
  // Keeping the stored strategy is always allowed, so turning a pilot off does
  // not freeze the other build settings; the deploy guard explains the rest.
  const isUnchangedStrategy = selectedStrategy === project.buildStrategy;
  if (selectedStrategy !== BuildStrategy.LEGACY_GENERATED && !isUnchangedStrategy) {
    if (
      runtimeType !== getBuildStrategyRuntime(selectedStrategy) ||
      !env.isStrategyEnabledFor(selectedStrategy, project._id)
    ) {
      return { success: false, error: 'That build strategy is not enabled for this project.' };
    }
  }

  project.buildConfiguration = {
    buildCommand: buildCommand?.trim() || null,
    startCommand: startCommand?.trim() || null,
    outputDirectory: outputDirectory?.trim() || null,
    applicationPort: applicationPort?.trim() ? Number(applicationPort.trim()) : null,
    healthCheckPath: healthCheckPath?.trim() || '/',
    applicationRoot: normalizeApplicationRoot(applicationRoot),
    applicationModule: isPythonBuildStrategy(selectedStrategy)
      ? applicationModule?.trim() || null
      : null,
    dockerfilePath:
      selectedStrategy === BuildStrategy.DOCKERFILE_V1
        ? dockerfilePath?.trim() || 'Dockerfile'
        : null,
    imageReference:
      selectedStrategy === BuildStrategy.OCI_IMAGE_V1 ? imageReference?.trim() || null : null,
  };
  project.runtimeType = runtimeType;
  project.buildStrategy = selectedStrategy;
  project.configurationVersion += 1;
  await project.save();

  await writeAuditEvent({
    action: 'project.build_configuration_updated',
    outcome: AuditOutcome.SUCCESS,
    actorId,
    targetType: 'project',
    targetId: project._id.toString(),
    sourceIp,
    correlationId,
    metadata: {
      buildConfiguration: project.buildConfiguration.toObject(),
      buildStrategy: project.buildStrategy,
    },
  });

  return { success: true, project: project.toObject() };
}

export async function resetBuildConfigurationToDetected({
  projectId,
  actorId,
  sourceIp,
  correlationId,
}) {
  const project = await Project.findById(projectId);
  if (!project) {
    return { success: false, error: 'Project not found.' };
  }
  if (project.status === ProjectStatus.ARCHIVED) {
    return { success: false, error: 'Archived projects cannot be edited.' };
  }
  const detected = project.detection?.detectedConfiguration;
  if (!detected) {
    return { success: false, error: 'Run app setup detection before resetting.' };
  }

  if (project.runtimeType === RuntimeType.CONTAINER && !project.detection?.detectedRuntimeType) {
    return {
      success: false,
      error: 'Run the app check again before resetting to the detected settings.',
    };
  }
  project.buildConfiguration = detected.toObject?.() ?? { ...detected };
  if (project.detection?.detectedRuntimeType) {
    project.runtimeType = project.detection.detectedRuntimeType;
  }
  const recommendedStrategy =
    project.detection?.recommendedBuildStrategy ?? BuildStrategy.LEGACY_GENERATED;
  project.buildStrategy = env.isStrategyEnabledFor(recommendedStrategy, project._id)
    ? recommendedStrategy
    : BuildStrategy.LEGACY_GENERATED;
  project.configurationVersion += 1;
  await project.save();
  await writeAuditEvent({
    action: 'project.build_configuration_reset',
    outcome: AuditOutcome.SUCCESS,
    actorId,
    targetType: 'project',
    targetId: project._id.toString(),
    sourceIp,
    correlationId,
  });
  return { success: true, project: project.toObject() };
}

/**
 * Generates a new deploy hook token for a project, replacing any existing one.
 * Only the hash is persisted — the raw token is returned once and must be
 * shown to the caller immediately; it cannot be recovered afterward.
 */
export async function generateDeployHookToken({ projectId, actorId, sourceIp, correlationId }) {
  const project = await Project.findById(projectId);
  if (!project) {
    return { success: false, error: 'Project not found.' };
  }

  const { raw, hash } = generateToken();
  project.deployHookTokenHash = hash;
  await project.save();

  await writeAuditEvent({
    action: 'project.deploy_hook_token_generated',
    outcome: AuditOutcome.SUCCESS,
    actorId,
    targetType: 'project',
    targetId: project._id.toString(),
    sourceIp,
    correlationId,
  });

  return { success: true, rawToken: raw };
}

export async function revokeDeployHookToken({ projectId, actorId, sourceIp, correlationId }) {
  const project = await Project.findById(projectId);
  if (!project) {
    return { success: false, error: 'Project not found.' };
  }

  project.deployHookTokenHash = null;
  await project.save();

  await writeAuditEvent({
    action: 'project.deploy_hook_token_revoked',
    outcome: AuditOutcome.SUCCESS,
    actorId,
    targetType: 'project',
    targetId: project._id.toString(),
    sourceIp,
    correlationId,
  });

  return { success: true };
}

/**
 * Verifies a raw deploy hook token against the project's stored hash.
 * Used by the unauthenticated /api/deploy-hooks route.
 */
export async function verifyDeployHookToken(projectId, rawToken) {
  if (!rawToken || !mongoose.isValidObjectId(projectId)) {
    return null;
  }

  const project = await Project.findById(projectId).lean();
  if (!project?.deployHookTokenHash) {
    return null;
  }

  const submitted = Buffer.from(hashToken(rawToken), 'hex');
  const stored = Buffer.from(project.deployHookTokenHash, 'hex');
  if (submitted.length !== stored.length || !timingSafeEqual(submitted, stored)) {
    return null;
  }

  return project;
}

export async function updateBuildFilters({
  projectId,
  includedPaths,
  ignoredPaths,
  actorId,
  sourceIp,
  correlationId,
}) {
  const project = await Project.findById(projectId);
  if (!project) {
    return { success: false, error: 'Project not found.' };
  }

  if (project.status === ProjectStatus.ARCHIVED) {
    return { success: false, error: 'Archived projects cannot be edited.' };
  }

  project.buildFilters = { includedPaths, ignoredPaths };
  await project.save();

  await writeAuditEvent({
    action: 'project.build_filters_updated',
    outcome: AuditOutcome.SUCCESS,
    actorId,
    targetType: 'project',
    targetId: project._id.toString(),
    sourceIp,
    correlationId,
    metadata: { includedPaths, ignoredPaths },
  });

  return { success: true, project: project.toObject() };
}

export async function enableProjectMaintenance({
  projectId,
  message,
  actorId,
  sourceIp,
  correlationId,
}) {
  const project = await Project.findById(projectId);
  if (!project) {
    return { success: false, error: 'Project not found.' };
  }

  project.maintenanceMode = {
    enabled: true,
    message: message?.trim() || null,
    enabledAt: new Date(),
  };
  await project.save();

  const queue = getDeploymentQueue();
  if (queue) {
    await enqueueJob(
      queue,
      JobType.SET_PROJECT_MAINTENANCE,
      {
        version: 1,
        correlationId,
        actorId: actorId.toString(),
        actorRole: 'OWNER',
        projectId: projectId.toString(),
        enabled: true,
        message: project.maintenanceMode.message,
      },
      { jobId: `maintenance-${projectId}-${Date.now()}` },
    );
  }

  await writeAuditEvent({
    action: 'project.maintenance_enabled',
    outcome: AuditOutcome.SUCCESS,
    actorId,
    targetType: 'project',
    targetId: project._id.toString(),
    sourceIp,
    correlationId,
  });

  return { success: true };
}

export async function disableProjectMaintenance({ projectId, actorId, sourceIp, correlationId }) {
  const project = await Project.findById(projectId);
  if (!project) {
    return { success: false, error: 'Project not found.' };
  }

  project.maintenanceMode = { enabled: false, message: null, enabledAt: null };
  await project.save();

  const queue = getDeploymentQueue();
  if (queue) {
    await enqueueJob(
      queue,
      JobType.SET_PROJECT_MAINTENANCE,
      {
        version: 1,
        correlationId,
        actorId: actorId.toString(),
        actorRole: 'OWNER',
        projectId: projectId.toString(),
        enabled: false,
      },
      { jobId: `maintenance-${projectId}-${Date.now()}` },
    );
  }

  await writeAuditEvent({
    action: 'project.maintenance_disabled',
    outcome: AuditOutcome.SUCCESS,
    actorId,
    targetType: 'project',
    targetId: project._id.toString(),
    sourceIp,
    correlationId,
  });

  return { success: true };
}

const ARCHIVE_STOP_UNAVAILABLE_COPY =
  'The app could not be stopped because the deployment queue is unavailable, so the project was not archived. Try again shortly.';

export async function archiveProject({ projectId, actorId, sourceIp, correlationId }, deps = {}) {
  const getQueue = deps.getDeploymentQueue ?? getDeploymentQueue;
  const addJob = deps.enqueueJob ?? enqueueJob;
  const project = await Project.findById(projectId);
  if (!project) {
    return { success: false, error: 'Project not found.' };
  }

  if (project.status === ProjectStatus.ARCHIVED) {
    return { success: false, error: 'Project is already archived.' };
  }

  // Queue the stop before saving, so an archived project is never left serving.
  if (project.activeDeploymentId) {
    const queue = getQueue();
    if (!queue) {
      return { success: false, error: ARCHIVE_STOP_UNAVAILABLE_COPY };
    }
    try {
      await addJob(
        queue,
        JobType.STOP_PROJECT,
        {
          version: 1,
          correlationId,
          actorId: actorId.toString(),
          actorRole: 'OWNER',
          projectId: projectId.toString(),
          reason: 'Project archived by its owner.',
        },
        // Unique per archive: BullMQ keeps completed jobs, and a stop id left
        // by an earlier suspension would turn this one into a silent duplicate.
        { jobId: `stop-${projectId}-${Date.now()}` },
      );
    } catch (error) {
      logger.error('Project archive could not queue the app stop', {
        error: error.message,
        projectId: projectId.toString(),
        correlationId,
      });
      return { success: false, error: ARCHIVE_STOP_UNAVAILABLE_COPY };
    }
  }

  project.status = ProjectStatus.ARCHIVED;
  project.archivedAt = new Date();
  await project.save();

  await writeAuditEvent({
    action: 'project.archived',
    outcome: AuditOutcome.SUCCESS,
    actorId,
    targetType: 'project',
    targetId: project._id.toString(),
    sourceIp,
    correlationId,
  });

  return { success: true };
}

/**
 * Permanently deletes a project: tears down its running container/nginx route
 * (via a worker job, since only the worker can reach docker/nginx) and
 * cascade-deletes all associated database records. Unlike archiveProject,
 * this is irreversible.
 */
export async function deleteProject({ projectId, actorId, sourceIp, correlationId }, deps = {}) {
  const getQueue = deps.getDeploymentQueue ?? getDeploymentQueue;
  const addJob = deps.enqueueJob ?? enqueueJob;
  const project = await Project.findById(projectId).lean();
  if (!project) {
    return { success: false, error: 'Project not found.' };
  }

  // Capture the complete infrastructure inventory before deleting deployment
  // records. The worker cannot reconstruct retained containers/images later.
  const deployments = await Deployment.find(
    { projectId },
    '_id activeContainerId imageTag imageRef imageDigest',
  ).lean();
  const deploymentIds = deployments.map((deployment) => deployment._id);
  const containerIds = [
    ...new Set(deployments.map((deployment) => deployment.activeContainerId).filter(Boolean)),
  ];
  const imageTags = [
    ...new Set(deployments.map((deployment) => deployment.imageTag).filter(Boolean)),
  ];
  const registryImageRefs = [
    ...new Map(
      deployments
        .filter((deployment) => deployment.imageRef && deployment.imageDigest)
        .map((deployment) => [deployment.imageDigest, deployment.imageRef]),
    ).values(),
  ];

  // Removed domains already had their route and Cloudflare hostname released.
  const domains = await Domain.find(
    { projectId, status: { $ne: DomainStatus.REMOVED } },
    'hostnameNormalized cfCustomHostnameId',
  ).lean();

  const queue = getQueue();
  if (!queue) {
    return {
      success: false,
      error:
        'Project deletion is temporarily unavailable because the deployment worker queue is offline.',
    };
  }

  const subdomain = project.platformSubdomain ?? project.slug;
  const customDomainHostnames = domains.map((domain) => domain.hostnameNormalized);
  const teardown = await ProjectTeardown.create({
    projectId,
    projectSlug: project.slug,
    projectName: project.name,
    ownerId: project.ownerId,
    remaining: { containerIds, imageTags, registryImageRefs, subdomain, customDomainHostnames },
  });

  try {
    await addJob(
      queue,
      JobType.DELETE_PROJECT,
      {
        version: 2,
        correlationId,
        actorId: actorId.toString(),
        actorRole: 'OWNER',
        projectId: projectId.toString(),
        teardownId: teardown._id.toString(),
        subdomain,
        containerIds,
        imageTags,
        registryImageRefs,
        customDomainHostnames,
        projectSlug: project.slug,
      },
      { jobId: `delete-${projectId}` },
    );
  } catch {
    await ProjectTeardown.deleteOne({ _id: teardown._id });
    return {
      success: false,
      error: 'Could not schedule infrastructure teardown. The project was not deleted.',
    };
  }

  // The Domain records hold the only copy of each Cloudflare hostname id, so
  // release them before those records go.
  const unreleasedHostnames = [];
  for (const domain of domains) {
    if (!(await releaseCustomHostname(domain, deps))) {
      unreleasedHostnames.push({
        hostname: domain.hostnameNormalized,
        customHostnameId: domain.cfCustomHostnameId,
      });
    }
  }

  await Promise.all([
    ProjectMembership.deleteMany({ projectId }),
    ProjectInvitation.deleteMany({ projectId }),
    Repository.deleteMany({ projectId }),
    Notification.deleteMany({ projectId }),
    // Product events feed platform-wide funnel counts, so keep them but drop the link.
    ProductEvent.updateMany({ projectId }, { $set: { projectId: null } }),
    ApprovalRequest.deleteMany({ projectId }),
    EnvironmentSecret.deleteMany({ projectId }),
    RegistryCredential.deleteMany({ projectId }),
    Domain.deleteMany({ projectId }),
    DeploymentEvent.deleteMany({ deploymentId: { $in: deploymentIds } }),
    Deployment.deleteMany({ projectId }),
    Quota.deleteMany({ scopeType: QuotaScope.PROJECT, scopeId: projectId }),
  ]);

  await Project.deleteOne({ _id: projectId });

  await writeAuditEvent({
    action: 'project.deleted',
    outcome: AuditOutcome.SUCCESS,
    actorId,
    targetType: 'project',
    targetId: projectId.toString(),
    sourceIp,
    correlationId,
    metadata: { name: project.name, slug: project.slug, unreleasedHostnames },
  });

  return { success: true };
}

// ─── Approval ─────────────────────────────────────────────────────────────────

export async function getLatestApprovalRequest(projectId) {
  return ApprovalRequest.findOne({ projectId }).sort({ createdAt: -1 }).lean();
}

export async function submitForReview(
  { projectId, actorId, purpose, sourceIp, correlationId },
  deps = {},
) {
  const isAutoApprovalEnabled = deps.isAutoApprovalEnabled ?? env.AUTO_APPROVAL_ENABLED;
  const project = await Project.findById(projectId);
  if (!project) {
    return { success: false, error: 'Project not found.' };
  }

  if (project.status !== ProjectStatus.DRAFT) {
    return { success: false, error: 'Only draft projects can be submitted for review.' };
  }

  const normalizedPurpose = purpose?.trim() ?? '';
  if (normalizedPurpose.length < 10 || normalizedPurpose.length > 500) {
    return {
      success: false,
      error: 'Describe what your application does in 10 to 500 characters.',
      field: 'purpose',
    };
  }

  const existing = await ApprovalRequest.findOne({
    projectId,
    status: ApprovalStatus.PENDING,
  });
  if (existing) {
    return { success: false, error: 'A review request is already pending for this project.' };
  }

  const [repository, secretRecords] = await Promise.all([
    project.repositoryId ? Repository.findById(project.repositoryId) : null,
    EnvironmentSecret.find({ projectId }).select('name').lean(),
  ]);
  const readiness = assessInitialApprovalReadiness({
    project,
    repository,
    configuredEnvironmentVariables: secretRecords.map(({ name }) => name),
  });
  if (!readiness.isReady) {
    await recordProductEvent({
      name: 'readiness_blocked',
      userId: actorId,
      projectId,
      properties: { reason: readiness.findings.find((item) => item.status === 'BLOCKING')?.code },
    });
    return {
      success: false,
      error: 'Complete the required items before submitting your project.',
      readiness,
    };
  }

  const snapshot = {
    projectId,
    requestedBy: actorId,
    requestType: 'INITIAL_DEPLOYMENT',
    purpose: normalizedPurpose,
    snapshotConfigurationVersion: project.configurationVersion,
    snapshotCommitSha: readiness.currentCommitSha,
    validationFindings: readiness.findings,
  };

  let queuedFields = {};
  if (isAutoApprovalEnabled) {
    const { request: autoApproval, ...decision } = await tryAutoApprove({
      project,
      repository,
      readiness,
      snapshot,
      readHistory: deps.getRepositoryHistory ?? getRepositoryHistory,
      correlationId,
    });
    queuedFields = decision;
    if (autoApproval) {
      await writeAuditEvent({
        action: 'project.auto_approved',
        outcome: AuditOutcome.SUCCESS,
        actorId,
        targetType: 'project',
        targetId: project._id.toString(),
        sourceIp,
        correlationId,
        metadata: {
          approvalRequestId: autoApproval._id.toString(),
          configurationVersion: project.configurationVersion,
          commitSha: readiness.currentCommitSha,
          reasons: autoApproval.autoApprovalReasons,
        },
      });
      await recordProductEvent({ name: 'approval_submitted', userId: actorId, projectId });
      return { success: true, request: autoApproval, isAutoApproved: true };
    }
  }

  let request;
  try {
    request = await ApprovalRequest.create({ ...snapshot, ...queuedFields });
  } catch (err) {
    if (err?.code === 11000) {
      return { success: false, error: 'A review request is already pending for this project.' };
    }
    throw err;
  }

  await writeAuditEvent({
    action: 'project.review_requested',
    outcome: AuditOutcome.SUCCESS,
    actorId,
    targetType: 'project',
    targetId: project._id.toString(),
    sourceIp,
    correlationId,
    metadata: {
      approvalRequestId: request._id.toString(),
      configurationVersion: project.configurationVersion,
      commitSha: readiness.currentCommitSha,
    },
  });
  await recordProductEvent({ name: 'approval_submitted', userId: actorId, projectId });
  await notifyAdminsOfPendingReview({ project, correlationId }).catch((err) =>
    logger.warn('Approval: could not notify admins of a pending review', {
      projectId: project._id.toString(),
      error: err.message,
      correlationId,
    }),
  );

  return { success: true, request, isAutoApproved: false };
}

/**
 * Approve a ready submission without an admin when the owner and runtime qualify.
 * Returns the approved request (null when the project must go to the queue),
 * plus the blockers and repository history to keep on a queued request.
 */
async function tryAutoApprove({
  project,
  repository,
  readiness,
  snapshot,
  readHistory,
  correlationId,
}) {
  const ownedProjectIds = await Project.find({
    ownerId: project.ownerId,
    _id: { $ne: project._id },
  }).distinct('_id');
  const [owner, hasPriorApproval, repositoryHistory] = await Promise.all([
    User.findById(project.ownerId).select('accountTier isTrustedForAutoApproval').lean(),
    ApprovalRequest.exists({
      projectId: { $in: ownedProjectIds },
      status: ApprovalStatus.APPROVED,
    }),
    // Only static-site approval depends on it; skip GitHub calls for server apps.
    isLowRiskRuntime(project.runtimeType)
      ? readRepositoryHistory({ project, repository, readHistory, correlationId })
      : null,
  ]);
  const eligibility = assessAutoApprovalEligibility({
    project,
    readiness,
    owner,
    hasPriorApproval: Boolean(hasPriorApproval),
    repositoryHistory,
  });
  if (!eligibility.isEligible) {
    return { request: null, autoApprovalBlockers: eligibility.reasons, repositoryHistory };
  }

  const session = await mongoose.startSession();
  let request = null;
  try {
    await session.withTransaction(async () => {
      request = null;
      const activated = await Project.updateOne(
        { _id: project._id, status: ProjectStatus.DRAFT },
        { $set: { status: ProjectStatus.ACTIVE } },
        { session },
      );
      // Someone else moved the project out of DRAFT; let the normal path report it.
      if (activated.modifiedCount !== 1) {
        return;
      }
      [request] = await ApprovalRequest.create(
        [
          {
            ...snapshot,
            status: ApprovalStatus.APPROVED,
            reviewedAt: new Date(),
            isAutoApproved: true,
            autoApprovalReasons: eligibility.reasons,
            repositoryHistory,
          },
        ],
        { session },
      );
    });
  } finally {
    await session.endSession();
  }
  return { request, autoApprovalBlockers: [], repositoryHistory };
}

// A GitHub outage must not fail the submission; the request just goes to an admin.
async function readRepositoryHistory({ project, repository, readHistory, correlationId }) {
  if (!repository) {
    return null;
  }
  try {
    const history = await readHistory(repository, project.productionBranch);
    return { ...history, checkedAt: new Date() };
  } catch (err) {
    logger.warn('Approval: could not read repository history', {
      projectId: project._id.toString(),
      error: err.message,
      correlationId,
    });
    return null;
  }
}

// ─── Membership ────────────────────────────────────────────────────────────────

export async function getProjectMembers(projectId) {
  return ProjectMembership.find({ projectId })
    .populate('userId', 'firstName lastName email')
    .lean();
}

export async function inviteMember(
  {
    projectId,
    ownerId,
    inviteeEmail,
    role,
    projectName,
    projectSlug,
    inviterName,
    actorId,
    sourceIp,
    correlationId,
  },
  deps = {},
) {
  const email = inviteeEmail.toLowerCase();
  const invitee = await User.findOne({ email });
  if (!invitee) {
    return invitePendingMember(
      {
        projectId,
        ownerId,
        email,
        role,
        projectName,
        inviterName,
        actorId,
        sourceIp,
        correlationId,
      },
      deps,
    );
  }

  const existing = await ProjectMembership.findOne({ projectId, userId: invitee._id });
  if (existing) {
    return { success: false, error: 'This user is already a member of the project.' };
  }

  const canAdd = await checkCanAddMember(projectId, ownerId);
  if (!canAdd) {
    return { success: false, error: 'This project has reached its member limit.' };
  }

  await ProjectMembership.create({
    projectId,
    userId: invitee._id,
    role,
    invitedBy: actorId,
    acceptedAt: new Date(),
  });

  await writeAuditEvent({
    action: 'project.member_added',
    outcome: AuditOutcome.SUCCESS,
    actorId,
    targetType: 'project',
    targetId: projectId.toString(),
    sourceIp,
    correlationId,
    metadata: { inviteeId: invitee._id.toString(), role },
  });

  const queueEmail = deps.queueEmailNotification ?? queueEmailNotification;
  try {
    await queueEmail({
      userId: invitee._id,
      kind: 'project-member-added',
      payload: {
        firstName: invitee.firstName,
        inviterName,
        projectName,
        role,
        projectUrl: `${baseUrl()}/projects/${projectSlug}`,
      },
      correlationId,
      projectId,
    });
  } catch (error) {
    // The membership is already in place; a missed notice must not undo it.
    logger.warn('[members] Member-added email could not be queued', {
      projectId: projectId.toString(),
      correlationId,
      errorType: error?.name ?? 'error',
    });
  }

  return { success: true, pending: false };
}

/**
 * Add every unexpired invitation for a newly verified email as a membership.
 * Never throws: a failed claim must not block sign-up.
 */
export async function claimPendingInvitations({ user, sourceIp, correlationId }) {
  try {
    const invitations = await ProjectInvitation.find({
      email: user.email.toLowerCase(),
      expiresAt: { $gt: new Date() },
    }).lean();
    for (const invitation of invitations) {
      await claimInvitation(invitation, user, { sourceIp, correlationId });
    }
    return invitations.length;
  } catch (error) {
    logger.error('[members] Pending invitations could not be claimed', {
      userId: user._id.toString(),
      correlationId,
      errorType: error?.name ?? 'error',
    });
    return 0;
  }
}

export async function getPendingInvitations(projectId) {
  return ProjectInvitation.find({ projectId, expiresAt: { $gt: new Date() } })
    .sort({ createdAt: 1 })
    .lean();
}

export async function revokeInvitation({
  projectId,
  invitationId,
  actorId,
  sourceIp,
  correlationId,
}) {
  if (!mongoose.isValidObjectId(invitationId)) {
    return { success: false, error: 'Invitation not found.' };
  }
  const invitation = await ProjectInvitation.findOneAndDelete({ _id: invitationId, projectId });
  if (!invitation) {
    return { success: false, error: 'Invitation not found.' };
  }

  await writeAuditEvent({
    action: 'project.invitation_revoked',
    outcome: AuditOutcome.SUCCESS,
    actorId,
    targetType: 'project',
    targetId: projectId.toString(),
    sourceIp,
    correlationId,
    metadata: { invitationId: invitation._id.toString(), role: invitation.role },
  });

  return { success: true };
}

async function invitePendingMember(
  { projectId, ownerId, email, role, projectName, inviterName, actorId, sourceIp, correlationId },
  deps,
) {
  const now = new Date();
  const pending = await ProjectInvitation.findOne({ projectId, email, expiresAt: { $gt: now } });
  if (pending) {
    return { success: false, error: 'This email has already been invited.' };
  }

  const canAdd = await checkCanAddMember(projectId, ownerId);
  if (!canAdd) {
    return { success: false, error: 'This project has reached its member limit.' };
  }

  // Upsert so an expired invite for the same address is refreshed in place.
  const invitation = await ProjectInvitation.findOneAndUpdate(
    { projectId, email },
    {
      $set: {
        role,
        invitedBy: actorId,
        expiresAt: new Date(now.getTime() + INVITATION_TTL_DAYS * 24 * 60 * 60 * 1000),
      },
    },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  );

  await writeAuditEvent({
    action: 'project.member_invited',
    outcome: AuditOutcome.SUCCESS,
    actorId,
    targetType: 'project',
    targetId: projectId.toString(),
    sourceIp,
    correlationId,
    metadata: { invitationId: invitation._id.toString(), role },
  });

  const sendInviteEmail = deps.sendInviteEmail ?? sendProjectInviteEmail;
  let emailStatus = 'failed';
  try {
    const result = await sendInviteEmail({
      to: email,
      inviterName,
      projectName,
      role,
      signupUrl: `${baseUrl()}/create-account`,
      expiresInDays: INVITATION_TTL_DAYS,
      correlationId,
    });
    emailStatus = result.status;
  } catch (error) {
    // The invite stays valid; the owner is told to pass the link on themselves.
    logger.warn('[members] Invitation email could not be sent', {
      projectId: projectId.toString(),
      correlationId,
      errorType: error?.name ?? 'error',
    });
  }

  return { success: true, pending: true, emailStatus };
}

async function claimInvitation(invitation, user, { sourceIp, correlationId }) {
  try {
    await ProjectMembership.create({
      projectId: invitation.projectId,
      userId: user._id,
      role: invitation.role,
      invitedBy: invitation.invitedBy,
      acceptedAt: new Date(),
    });
  } catch (error) {
    if (error?.code !== 11000) {
      throw error;
    }
  }
  await ProjectInvitation.deleteOne({ _id: invitation._id });

  await writeAuditEvent({
    action: 'project.member_added',
    outcome: AuditOutcome.SUCCESS,
    actorId: user._id.toString(),
    targetType: 'project',
    targetId: invitation.projectId.toString(),
    sourceIp,
    correlationId,
    metadata: { inviteeId: user._id.toString(), role: invitation.role, viaInvitation: true },
  });
}

function baseUrl() {
  return env.isProduction() ? `https://${env.PLATFORM_DOMAIN}` : `http://localhost:${env.PORT}`;
}

export async function removeMember({ projectId, userId, actorId, sourceIp, correlationId }) {
  const membership = await ProjectMembership.findOne({ projectId, userId });
  if (!membership) {
    return { success: false, error: 'Member not found.' };
  }

  if (membership.role === ProjectRole.OWNER) {
    return {
      success: false,
      error: 'Cannot remove the project owner. Transfer ownership first.',
    };
  }

  await ProjectMembership.deleteOne({ projectId, userId });

  await writeAuditEvent({
    action: 'project.member_removed',
    outcome: AuditOutcome.SUCCESS,
    actorId,
    targetType: 'project',
    targetId: projectId.toString(),
    sourceIp,
    correlationId,
    metadata: { removedUserId: userId.toString() },
  });

  return { success: true };
}

export async function updateMemberRole({
  projectId,
  userId,
  role,
  actorId,
  sourceIp,
  correlationId,
}) {
  const membership = await ProjectMembership.findOne({ projectId, userId });
  if (!membership) {
    return { success: false, error: 'Member not found.' };
  }

  if (membership.role === ProjectRole.OWNER) {
    return { success: false, error: "Cannot change the owner's role. Use ownership transfer." };
  }

  if (role === ProjectRole.OWNER) {
    return { success: false, error: 'Use ownership transfer to assign ownership.' };
  }

  membership.role = role;
  await membership.save();

  await writeAuditEvent({
    action: 'project.member_role_updated',
    outcome: AuditOutcome.SUCCESS,
    actorId,
    targetType: 'project',
    targetId: projectId.toString(),
    sourceIp,
    correlationId,
    metadata: { updatedUserId: userId.toString(), newRole: role },
  });

  return { success: true };
}

export async function transferOwnership({
  projectId,
  newOwnerId,
  actorId,
  sourceIp,
  correlationId,
}) {
  // `newOwnerId` arrives from the request body. Mongoose casts an operator's
  // operand but not the operator itself, so `{ $ne: null }` would reach the
  // query and match whichever membership happens to come first — handing the
  // project to someone the owner did not choose.
  if (!mongoose.isValidObjectId(newOwnerId)) {
    return { success: false, error: 'Choose a member to transfer ownership to.' };
  }

  const [currentMembership, newMembership] = await Promise.all([
    ProjectMembership.findOne({ projectId, userId: actorId }),
    ProjectMembership.findOne({ projectId, userId: newOwnerId }),
  ]);

  if (!currentMembership || currentMembership.role !== ProjectRole.OWNER) {
    return { success: false, error: 'Only the project owner can transfer ownership.' };
  }

  if (!newMembership) {
    return { success: false, error: 'New owner must be an existing project member.' };
  }

  if (newOwnerId.toString() === actorId.toString()) {
    return { success: false, error: 'You are already the owner.' };
  }

  await Promise.all([
    ProjectMembership.updateOne(
      { projectId, userId: actorId },
      { $set: { role: ProjectRole.MAINTAINER } },
    ),
    ProjectMembership.updateOne(
      { projectId, userId: newOwnerId },
      { $set: { role: ProjectRole.OWNER } },
    ),
    Project.updateOne({ _id: projectId }, { $set: { ownerId: newOwnerId } }),
  ]);

  await writeAuditEvent({
    action: 'project.ownership_transferred',
    outcome: AuditOutcome.SUCCESS,
    actorId,
    targetType: 'project',
    targetId: projectId.toString(),
    sourceIp,
    correlationId,
    metadata: { previousOwnerId: actorId.toString(), newOwnerId: newOwnerId.toString() },
  });

  return { success: true };
}
