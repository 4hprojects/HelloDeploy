import mongoose from 'mongoose';
import {
  Deployment,
  Project,
  ResourceRequest,
  User,
  resolveProjectQuota,
} from '@hellodeploy/database';
import {
  AuditOutcome,
  DeploymentStatus,
  LifecycleAction,
  LifecycleErrorCode,
  LifecycleSource,
  PlatformRole,
  ProjectStatus,
  QuotaScope,
  RESOURCE_PRESETS,
  RESOURCE_REQUEST_REASON_MAX_LENGTH,
  ResourceRequestStatus,
  UserStatus,
  getRequestableResourcePresets,
} from '@hellodeploy/contracts';
import { logger, writeAuditEvent } from '@hellodeploy/observability';

import { env } from '../config/env.js';
import { setQuotaOverride } from './admin.service.js';
import { requestLifecycleOperation } from './lifecycle.service.js';
import { queueEmailNotification } from './notification.service.js';

/**
 * Owner requests for a larger runtime size, the admin decision, and applying
 * memory/CPU quota changes to running apps in place.
 */

const RESOURCE_FIELDS = Object.freeze(['memoryMb', 'cpuCores']);

// Refusals that only mean "no running container to change": the stored quota
// is used when the app next starts, so these are not failures.
const APPLIES_LATER_CODES = new Set([
  LifecycleErrorCode.NOT_DEPLOYED,
  LifecycleErrorCode.PAUSED,
  LifecycleErrorCode.ARCHIVED,
  LifecycleErrorCode.ADMIN_SUSPENDED,
]);

const defaultDeps = {
  queueEmailNotification,
  requestLifecycleOperation,
  setQuotaOverride,
};

export function formatResourceSize({ memoryMb, cpuCores }) {
  return `${memoryMb} MB memory, ${cpuCores} CPU`;
}

function getQuotaCeiling() {
  return { memoryMb: env.QUOTA_MAX_MEMORY_MB, cpuCores: env.QUOTA_MAX_CPU_CORES };
}

/** What the project settings page shows: current size, open request, options. */
export async function getResourceRequestPanel(project) {
  const [quota, pending, lastDecided] = await Promise.all([
    resolveProjectQuota(project._id, project.ownerId),
    ResourceRequest.findOne({
      projectId: project._id,
      status: ResourceRequestStatus.PENDING,
    }).lean(),
    ResourceRequest.findOne({
      projectId: project._id,
      status: { $in: [ResourceRequestStatus.APPROVED, ResourceRequestStatus.REJECTED] },
    })
      .sort({ reviewedAt: -1 })
      .lean(),
  ]);
  const current = { memoryMb: quota.memoryMb, cpuCores: quota.cpuCores };
  return {
    current,
    pending,
    lastDecided,
    presets: getRequestableResourcePresets(current, getQuotaCeiling()),
    reasonMaxLength: RESOURCE_REQUEST_REASON_MAX_LENGTH,
  };
}

/**
 * @param {{ project: object, actorId: string, presetKey: unknown, reason: unknown,
 *   sourceIp?: string, correlationId?: string }} params
 */
export async function createResourceRequest(params, deps = defaultDeps) {
  const { project, actorId, presetKey, sourceIp, correlationId } = params;
  if (project.status !== ProjectStatus.ACTIVE) {
    return { success: false, error: 'Only active projects can ask for more resources.' };
  }
  const reason = typeof params.reason === 'string' ? params.reason.trim() : '';
  if (!reason) {
    return { success: false, error: 'Tell us what the extra resources are for.' };
  }
  if (reason.length > RESOURCE_REQUEST_REASON_MAX_LENGTH) {
    return {
      success: false,
      error: `Keep the reason under ${RESOURCE_REQUEST_REASON_MAX_LENGTH} characters.`,
    };
  }

  const quota = await resolveProjectQuota(project._id, project.ownerId);
  const current = { memoryMb: quota.memoryMb, cpuCores: quota.cpuCores };
  const preset = getRequestableResourcePresets(current, getQuotaCeiling()).find(
    (candidate) => candidate.key === presetKey,
  );
  if (!preset) {
    return { success: false, error: 'Choose one of the larger sizes offered.' };
  }

  let request;
  try {
    request = await ResourceRequest.create({
      projectId: project._id,
      requestedBy: actorId,
      presetKey: preset.key,
      memoryMb: preset.memoryMb,
      cpuCores: preset.cpuCores,
      previousMemoryMb: current.memoryMb,
      previousCpuCores: current.cpuCores,
      reason,
    });
  } catch (error) {
    if (error?.code === 11000) {
      return { success: false, error: 'This project already has a request waiting for review.' };
    }
    throw error;
  }

  await writeAuditEvent({
    action: 'project.resource_request.created',
    outcome: AuditOutcome.SUCCESS,
    actorId,
    targetType: 'project',
    targetId: project._id.toString(),
    sourceIp,
    correlationId,
    metadata: { requestId: request._id.toString(), presetKey: preset.key, from: current },
  });

  await notifySuperAdmins({ project, request, correlationId }, deps);
  return { success: true, request: request.toObject() };
}

export async function cancelResourceRequest({
  project,
  requestId,
  actorId,
  sourceIp,
  correlationId,
}) {
  if (!mongoose.isValidObjectId(requestId)) {
    return { success: false, error: 'Request not found.' };
  }
  const result = await ResourceRequest.updateOne(
    { _id: requestId, projectId: project._id, status: ResourceRequestStatus.PENDING },
    { $set: { status: ResourceRequestStatus.CANCELLED } },
  );
  if (result.modifiedCount === 0) {
    return { success: false, error: 'There is no open request to cancel.' };
  }
  await writeAuditEvent({
    action: 'project.resource_request.cancelled',
    outcome: AuditOutcome.SUCCESS,
    actorId,
    targetType: 'project',
    targetId: project._id.toString(),
    sourceIp,
    correlationId,
    metadata: { requestId: requestId.toString() },
  });
  return { success: true };
}

/** Open requests, oldest first, with project and owner names. */
export async function listPendingResourceRequests() {
  const requests = await ResourceRequest.find({ status: ResourceRequestStatus.PENDING })
    .sort({ createdAt: 1 })
    .populate({ path: 'projectId', select: 'name slug ownerId status activeDeploymentId' })
    .populate({ path: 'requestedBy', select: 'firstName lastName email' })
    .lean();
  return requests.map((request) => ({
    ...request,
    project: request.projectId,
    requester: request.requestedBy,
    preset: RESOURCE_PRESETS.find((preset) => preset.key === request.presetKey) ?? null,
  }));
}

export function countPendingResourceRequests() {
  return ResourceRequest.countDocuments({ status: ResourceRequestStatus.PENDING });
}

/**
 * Approve: store the size as a PROJECT quota override (audited there), then
 * apply it to the running app.
 *
 * @returns {Promise<{ success: true, applied: object } | { success: false, error: string }>}
 */
export async function approveResourceRequest(params, deps = defaultDeps) {
  const { requestId, admin, adminNote, sourceIp, correlationId } = params;
  const request = await claimPendingRequest(requestId, {
    status: ResourceRequestStatus.APPROVED,
    admin,
    adminNote,
  });
  if (!request) {
    return { success: false, error: 'This request was already decided or cancelled.' };
  }

  const quotaResult = await deps.setQuotaOverride({
    scopeType: QuotaScope.PROJECT,
    scopeId: request.projectId,
    limits: { memoryMb: request.memoryMb, cpuCores: request.cpuCores },
    adminId: admin.id,
    adminRole: admin.platformRole,
    reason: `Resource request ${request._id}`,
    sourceIp,
    correlationId,
  });
  if (!quotaResult.success) {
    // Reopen so the request is not lost behind a decision that never took effect.
    await ResourceRequest.updateOne(
      { _id: request._id },
      { $set: { status: ResourceRequestStatus.PENDING, reviewedBy: null, reviewedAt: null } },
    );
    return { success: false, error: quotaResult.error };
  }

  await writeAuditEvent({
    action: 'admin.resource_request.approved',
    outcome: AuditOutcome.SUCCESS,
    actorId: admin.id,
    actorRole: admin.platformRole,
    targetType: 'project',
    targetId: request.projectId.toString(),
    sourceIp,
    correlationId,
    metadata: { requestId: request._id.toString(), presetKey: request.presetKey },
  });

  const applied = await applyResourcesToRunningApps(
    { projectIds: [request.projectId], admin, sourceIp, correlationId },
    deps,
  );
  await notifyOwnerOfDecision({ request, correlationId }, deps);
  return { success: true, applied };
}

export async function rejectResourceRequest(params, deps = defaultDeps) {
  const { requestId, admin, sourceIp, correlationId } = params;
  const adminNote = typeof params.adminNote === 'string' ? params.adminNote.trim() : '';
  if (!adminNote) {
    return { success: false, error: 'Add a note so the owner knows why.' };
  }
  const request = await claimPendingRequest(requestId, {
    status: ResourceRequestStatus.REJECTED,
    admin,
    adminNote,
  });
  if (!request) {
    return { success: false, error: 'This request was already decided or cancelled.' };
  }
  await writeAuditEvent({
    action: 'admin.resource_request.rejected',
    outcome: AuditOutcome.SUCCESS,
    actorId: admin.id,
    actorRole: admin.platformRole,
    targetType: 'project',
    targetId: request.projectId.toString(),
    sourceIp,
    correlationId,
    metadata: { requestId: request._id.toString(), presetKey: request.presetKey },
  });
  await notifyOwnerOfDecision({ request, correlationId }, deps);
  return { success: true };
}

/** True when a quota change touched the limits a running container enforces. */
export function hasRuntimeResourceChange(changes) {
  return RESOURCE_FIELDS.some((key) => key in (changes ?? {}));
}

/**
 * Projects whose running container a quota change on this scope affects: the
 * project itself, or every running project of the user.
 */
export async function findProjectsForQuotaScope(scopeType, scopeId) {
  if (scopeType === QuotaScope.PROJECT) {
    return [scopeId];
  }
  const projectIds = await Project.find({
    ownerId: scopeId,
    status: ProjectStatus.ACTIVE,
  }).distinct('_id');
  return Deployment.distinct('projectId', {
    projectId: { $in: projectIds },
    status: DeploymentStatus.HEALTHY,
    activeContainerId: { $ne: null },
  });
}

/**
 * Queue an in-place resize for each project. Without lifecycle controls, or
 * with no running container, the stored quota applies when the app next
 * starts.
 *
 * @returns {Promise<{ queued: number, later: number, failed: Array<{ projectId: string, error: string }>,
 *   isLiveApplyEnabled: boolean }>}
 */
export async function applyResourcesToRunningApps(params, deps = defaultDeps) {
  const { projectIds, admin, sourceIp, correlationId } = params;
  const summary = { queued: 0, later: 0, failed: [], isLiveApplyEnabled: true };
  if (!env.LIFECYCLE_CONTROLS_ENABLED) {
    summary.isLiveApplyEnabled = false;
    summary.later = projectIds.length;
    return summary;
  }
  for (const projectId of projectIds) {
    const result = await deps.requestLifecycleOperation({
      projectId,
      action: LifecycleAction.RESIZE,
      actor: { id: admin.id, isPlatformAdmin: true, source: LifecycleSource.ADMIN },
      reason: 'Memory or CPU quota changed',
      correlationId,
      sourceIp,
    });
    if (result.success) {
      summary.queued += 1;
    } else if (APPLIES_LATER_CODES.has(result.code)) {
      summary.later += 1;
    } else {
      summary.failed.push({ projectId: projectId.toString(), error: result.error });
    }
  }
  return summary;
}

/** One flash sentence describing what happened to running apps. */
export function describeResourceApply(applied) {
  if (!applied.isLiveApplyEnabled) {
    return 'Running apps get the new size on their next deployment.';
  }
  const parts = [];
  if (applied.queued > 0) {
    parts.push(
      `${applied.queued} running ${applied.queued === 1 ? 'app is' : 'apps are'} being resized in place`,
    );
  }
  if (applied.later > 0) {
    parts.push(
      `${applied.later} ${applied.later === 1 ? 'app gets' : 'apps get'} it when next started`,
    );
  }
  if (applied.failed.length > 0) {
    parts.push(
      `${applied.failed.length} could not be resized now (${applied.failed[0].error}); it applies on the next deployment`,
    );
  }
  return parts.length > 0 ? `${parts.join('; ')}.` : '';
}

async function claimPendingRequest(requestId, { status, admin, adminNote }) {
  if (!mongoose.isValidObjectId(requestId)) {
    return null;
  }
  const note = typeof adminNote === 'string' ? adminNote.trim().slice(0, 1000) : '';
  return ResourceRequest.findOneAndUpdate(
    { _id: requestId, status: ResourceRequestStatus.PENDING },
    {
      $set: {
        status,
        reviewedBy: admin.id,
        reviewedAt: new Date(),
        adminNote: note || null,
      },
    },
    { returnDocument: 'after' },
  ).lean();
}

function baseUrl() {
  return env.isProduction() ? `https://${env.PLATFORM_DOMAIN}` : `http://localhost:${env.PORT}`;
}

// Best-effort: a mail outage must never fail the owner's request.
async function notifySuperAdmins({ project, request, correlationId }, deps) {
  const admins = await User.find({
    platformRole: PlatformRole.SUPER_ADMIN,
    status: UserStatus.ACTIVE,
  })
    .select('firstName')
    .lean();
  const results = await Promise.allSettled(
    admins.map((admin) =>
      deps.queueEmailNotification({
        userId: admin._id,
        kind: 'resource-request-submitted',
        payload: {
          firstName: admin.firstName,
          projectName: project.name,
          currentSize: formatResourceSize({
            memoryMb: request.previousMemoryMb,
            cpuCores: request.previousCpuCores,
          }),
          requestedSize: formatResourceSize(request),
          reviewUrl: `${baseUrl()}/admin/resource-requests`,
        },
        correlationId,
        projectId: project._id,
      }),
    ),
  );
  logRejected(results, 'Resource request: could not queue admin emails', {
    projectId: project._id.toString(),
    correlationId,
  });
}

async function notifyOwnerOfDecision({ request, correlationId }, deps) {
  const project = await Project.findById(request.projectId).select('name slug ownerId').lean();
  const owner = project
    ? await User.findById(project.ownerId).select('firstName status').lean()
    : null;
  if (!owner || owner.status !== UserStatus.ACTIVE) {
    return;
  }
  const results = await Promise.allSettled([
    deps.queueEmailNotification({
      userId: owner._id,
      kind: 'resource-request-decided',
      payload: {
        firstName: owner.firstName || 'there',
        projectName: project.name,
        decision: request.status,
        requestedSize: formatResourceSize(request),
        adminNote: request.adminNote,
        projectUrl: `${baseUrl()}/projects/${project.slug}/settings`,
      },
      correlationId,
      projectId: project._id,
    }),
  ]);
  logRejected(results, 'Resource request: could not queue owner email', {
    projectId: project._id.toString(),
    correlationId,
  });
}

function logRejected(results, message, context) {
  const failed = results.filter((result) => result.status === 'rejected');
  if (failed.length > 0) {
    logger.warn(message, { ...context, failed: failed.length, error: failed[0].reason?.message });
  }
}
