import {
  User,
  Project,
  ProjectMembership,
  ApprovalRequest,
  ResourceRequest,
  EnvironmentSecret,
  Quota,
  Deployment,
  Domain,
  Repository,
  AuditEvent,
  Notification,
  ProductEvent,
  ProjectTeardown,
  mongoose,
  getPlanDefaults,
  getQuotaFieldsForScope,
  resolveProjectQuota,
  resolveUserQuota,
} from '@hellodeploy/database';
import {
  AccountTier,
  UserStatus,
  ProjectStatus,
  ApprovalStatus,
  ResourceRequestStatus,
  AuditOutcome,
  QuotaScope,
  JobType,
  DeploymentStatus,
  DomainStatus,
  PlatformRole,
  ProjectTeardownStatus,
  NotificationStatus,
} from '@hellodeploy/contracts';
import { logger, writeAuditEvent } from '@hellodeploy/observability';
import { enqueueJob } from '@hellodeploy/queue';
import { LEGAL_CONTACT_EMAIL } from '../config/legal-policies.js';
import { getDeploymentQueue } from '../queue/client.js';
import { isApprovalSnapshotCurrent } from './approval-readiness.service.js';
import { initiatePasswordReset, resendVerificationEmail } from './auth.service.js';
import { queueEmailNotification } from './notification.service.js';
import { deleteProject } from './project.service.js';
import { revokeUserSessions } from './session-revocation.service.js';
import { countDeploymentsThisMonth, countRunningApps } from './quota.service.js';

const ADMIN_SEARCH_MAX_LENGTH = 200;

export function normalizeAdminSearch(value) {
  if (typeof value !== 'string') {
    return '';
  }
  return value.trim().slice(0, ADMIN_SEARCH_MAX_LENGTH);
}

function allowlistedStatus(value, statuses) {
  return typeof value === 'string' && Object.values(statuses).includes(value) ? value : null;
}

export function escapedSearchRegex(value) {
  return new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
}

// ─── Overview ─────────────────────────────────────────────────────────────────

/** Review queues that wait on an administrator; shown on the overview and as sidebar counts. */
export async function getAdminPendingCounts() {
  const [pendingApprovals, pendingDomainApprovals, failedTeardowns, pendingResourceRequests] =
    await Promise.all([
      ApprovalRequest.countDocuments({ status: ApprovalStatus.PENDING }),
      Domain.countDocuments({ status: DomainStatus.PENDING_ADMIN_APPROVAL }),
      ProjectTeardown.countDocuments({ status: ProjectTeardownStatus.FAILED }),
      ResourceRequest.countDocuments({ status: ResourceRequestStatus.PENDING }),
    ]);
  return { pendingApprovals, pendingDomainApprovals, failedTeardowns, pendingResourceRequests };
}

export async function getAdminOverview() {
  const [
    totalUsers,
    activeUsers,
    totalProjects,
    { pendingApprovals, pendingDomainApprovals, pendingResourceRequests },
    recentActivity,
  ] = await Promise.all([
    User.countDocuments(),
    User.countDocuments({ status: UserStatus.ACTIVE }),
    Project.countDocuments({ status: { $ne: ProjectStatus.ARCHIVED } }),
    getAdminPendingCounts(),
    AuditEvent.find({ action: /^admin\./ })
      .select('action outcome targetType createdAt')
      .sort({ createdAt: -1 })
      .limit(8)
      .lean(),
  ]);
  return {
    totalUsers,
    activeUsers,
    totalProjects,
    pendingApprovals,
    pendingDomainApprovals,
    pendingResourceRequests,
    recentActivity,
  };
}

// ─── User management ──────────────────────────────────────────────────────────

export async function getUsers({ page = 1, limit = 20, status, role, search } = {}) {
  const query = {};
  const safeStatus = allowlistedStatus(status, UserStatus);
  if (safeStatus) {
    query.status = { $eq: safeStatus };
  }
  const safeRole = allowlistedStatus(role, PlatformRole);
  if (safeRole) {
    query.platformRole = { $eq: safeRole };
  }
  const safeSearch = normalizeAdminSearch(search);
  if (safeSearch) {
    const regex = escapedSearchRegex(safeSearch);
    query.$or = [{ firstName: regex }, { lastName: regex }, { email: regex }];
  }
  const skip = (page - 1) * limit;
  const [users, total] = await Promise.all([
    User.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    User.countDocuments(query),
  ]);
  return { users, total, page, limit };
}

// The account page promises deletion within 30 days of a closure request.
export const CLOSURE_DEADLINE_DAYS = 30;
const DAY_MS = 86_400_000;
const CLOSURE_QUEUE_LIMIT = 100;

/**
 * Open account closure requests, oldest first, each with the date the
 * 30-day deletion promise runs out and the whole days left until then
 * (zero or negative once it has passed).
 */
export async function getClosureQueue({ now = new Date() } = {}) {
  const users = await User.find({ closureRequestedAt: { $ne: null } })
    .select('firstName lastName email closureRequestedAt')
    .sort({ closureRequestedAt: 1 })
    .limit(CLOSURE_QUEUE_LIMIT)
    .lean();
  return users.map((user) => {
    const dueAt = new Date(user.closureRequestedAt.getTime() + CLOSURE_DEADLINE_DAYS * DAY_MS);
    return { ...user, dueAt, daysLeft: Math.ceil((dueAt.getTime() - now.getTime()) / DAY_MS) };
  });
}

export async function getUserDetail(userId) {
  const user = await User.findById(userId).select('+passwordHash').lean();
  if (!user) {
    return null;
  }
  const { passwordHash, ...profile } = user;

  const [ownedProjects, memberships, recentActivity] = await Promise.all([
    Project.find({ ownerId: userId })
      .select('name slug status createdAt')
      .sort({ createdAt: -1 })
      .lean(),
    ProjectMembership.find({ userId })
      .populate({ path: 'projectId', model: 'Project', select: 'name slug status ownerId' })
      .lean(),
    AuditEvent.find({
      $or: [{ targetType: 'user', targetId: userId.toString() }, { actorId: userId }],
    })
      .sort({ createdAt: -1 })
      .limit(20)
      .lean(),
  ]);

  const memberProjects = memberships
    .filter((m) => m.projectId && m.projectId.ownerId?.toString() !== userId.toString())
    .map((m) => ({ ...m.projectId, memberRole: m.role }));

  return {
    user: profile,
    hasPassword: Boolean(passwordHash),
    hasGoogle: Boolean(user.googleSubject),
    isLocked: Boolean(user.lockedUntil && user.lockedUntil > new Date()),
    ownedProjects,
    memberProjects,
    recentActivity,
  };
}

/**
 * Which accounts an admin may act on. Returns an error message, or null when allowed.
 *
 * Admins moderate users; only a Super Admin moderates admins. Super Admin
 * accounts are untouchable except for a role change by another Super Admin,
 * so an account must be demoted before it can be suspended or deleted. Acting
 * on yourself is refused outright; with that rule a Super Admin can never
 * demote the last Super Admin, because the actor always remains one.
 */
function manageUserError({ adminId, adminRole, target, isRoleChange = false }) {
  if (target._id.toString() === adminId?.toString()) {
    return 'You cannot perform this action on your own account.';
  }
  if (target.platformRole === PlatformRole.SUPER_ADMIN) {
    if (isRoleChange && adminRole === PlatformRole.SUPER_ADMIN) {
      return null;
    }
    return 'Super Admin accounts must be demoted before they can be managed.';
  }
  if (target.platformRole === PlatformRole.ADMIN && adminRole !== PlatformRole.SUPER_ADMIN) {
    return 'Only a Super Admin can manage administrator accounts.';
  }
  return null;
}

async function findManageableUser({ userId, adminId, adminRole, isRoleChange, select }) {
  const query = User.findById(userId);
  if (select) {
    query.select(select);
  }
  const user = await query;
  if (!user) {
    return { error: 'User not found.' };
  }
  const error = manageUserError({ adminId, adminRole, target: user, isRoleChange });
  return error ? { error } : { user };
}

function auditUserAction(
  action,
  { userId, adminId, adminRole, sourceIp, correlationId },
  metadata,
) {
  return writeAuditEvent({
    action,
    outcome: AuditOutcome.SUCCESS,
    actorId: adminId,
    actorRole: adminRole,
    targetType: 'user',
    targetId: userId.toString(),
    sourceIp,
    correlationId,
    metadata,
  });
}

const SUSPENDABLE_STATUSES = [UserStatus.ACTIVE, UserStatus.PENDING_VERIFICATION];

export async function suspendUser(
  { userId, adminId, adminRole, reason, sourceIp, correlationId },
  {
    queueNotification = queueEmailNotification,
    getDeploymentQueue: getQueue = getDeploymentQueue,
    enqueueJob: addJob = enqueueJob,
  } = {},
) {
  const { user, error } = await findManageableUser({ userId, adminId, adminRole });
  if (error) {
    return { success: false, error };
  }
  if (user.status === UserStatus.SUSPENDED) {
    return { success: false, error: 'User is already suspended.' };
  }
  if (!SUSPENDABLE_STATUSES.includes(user.status)) {
    return { success: false, error: 'Only active or pending accounts can be suspended.' };
  }

  user.status = UserStatus.SUSPENDED;
  user.suspendedAt = new Date();
  user.suspensionReason = reason?.trim() || null;
  user.configVersion += 1;
  // NOTE: accounts from before signup required a name fail full validation, and admin
  // actions are how those records get cleaned up, so every admin save here validates
  // only the fields it changes.
  await user.save({ validateModifiedOnly: true });

  const revokedSessions = await revokeUserSessions(userId);
  const { stoppedApps, unstoppedApps } = await stopOwnedApps(
    { userId, adminId, adminRole, correlationId },
    { getQueue, addJob },
  );

  await auditUserAction(
    'admin.user_suspended',
    { userId, adminId, adminRole, sourceIp, correlationId },
    { reason: reason?.trim() || null, revokedSessions, stoppedApps, unstoppedApps },
  );

  // The suspension already stands; a mail outage must not undo or hide it.
  await queueNotification({
    userId: user._id,
    kind: 'account-suspended',
    payload: {
      firstName: user.firstName,
      contactEmail: LEGAL_CONTACT_EMAIL,
      reason: reason?.trim() || null,
    },
    correlationId,
  }).catch((error) => {
    logger.warn('Suspension email could not be queued', {
      error: error.message,
      userId: user._id.toString(),
      correlationId,
    });
  });

  return { success: true, user, stoppedApps, unstoppedApps };
}

// The suspension stands even when a stop cannot be queued: deploys are already
// refused for the owner, and the caller reports what is still running.
async function stopOwnedApps({ userId, adminId, adminRole, correlationId }, { getQueue, addJob }) {
  const projects = await Project.find({ ownerId: userId, activeDeploymentId: { $ne: null } })
    .select('_id')
    .lean();
  const queue = projects.length > 0 ? getQueue() : null;
  let stoppedApps = 0;
  for (const project of projects) {
    if (!queue) {
      break;
    }
    try {
      await addJob(
        queue,
        JobType.STOP_PROJECT,
        {
          version: 1,
          correlationId,
          actorId: adminId,
          actorRole: adminRole,
          projectId: project._id.toString(),
          reason: 'Owner account suspended.',
        },
        { jobId: stopJobId(project._id) },
      );
      stoppedApps += 1;
    } catch (error) {
      logger.error('Owner suspension could not queue an app stop', {
        error: error.message,
        projectId: project._id.toString(),
        correlationId,
      });
    }
  }
  return { stoppedApps, unstoppedApps: projects.length - stoppedApps };
}

// BullMQ keeps completed jobs, so a fixed id would turn a second suspension
// of the same project into a silent duplicate of the first.
function stopJobId(projectId) {
  return `stop-${projectId}-${Date.now()}`;
}

export async function reactivateUser({ userId, adminId, adminRole, sourceIp, correlationId }) {
  const { user, error } = await findManageableUser({ userId, adminId, adminRole });
  if (error) {
    return { success: false, error };
  }
  if (user.status !== UserStatus.SUSPENDED) {
    return { success: false, error: 'User is not currently suspended.' };
  }

  // A user suspended before verifying their email goes back to pending, not
  // active, so reactivation cannot be used to skip verification.
  user.status = user.emailVerifiedAt ? UserStatus.ACTIVE : UserStatus.PENDING_VERIFICATION;
  user.suspendedAt = null;
  user.suspensionReason = null;
  user.configVersion += 1;
  await user.save({ validateModifiedOnly: true });

  await auditUserAction('admin.user_reactivated', {
    userId,
    adminId,
    adminRole,
    sourceIp,
    correlationId,
  });

  return { success: true, user };
}

export async function forceSignOutUser({ userId, adminId, adminRole, sourceIp, correlationId }) {
  const { user, error } = await findManageableUser({ userId, adminId, adminRole });
  if (error) {
    return { success: false, error };
  }

  const revokedSessions = await revokeUserSessions(userId);

  await auditUserAction(
    'admin.user_signed_out',
    { userId, adminId, adminRole, sourceIp, correlationId },
    { revokedSessions },
  );

  return { success: true, user, revokedSessions };
}

export async function unlockUser({ userId, adminId, adminRole, sourceIp, correlationId }) {
  const { user, error } = await findManageableUser({ userId, adminId, adminRole });
  if (error) {
    return { success: false, error };
  }

  user.failedLoginAttempts = 0;
  user.lockedUntil = null;
  await user.save({ validateModifiedOnly: true });

  await auditUserAction('admin.user_unlocked', {
    userId,
    adminId,
    adminRole,
    sourceIp,
    correlationId,
  });

  return { success: true, user };
}

export async function updateUserApprovalTrust({
  userId,
  accountTier,
  isTrusted,
  adminId,
  adminRole,
  sourceIp,
  correlationId,
}) {
  const tier = allowlistedStatus(accountTier, AccountTier);
  if (!tier) {
    return { success: false, error: 'Invalid account tier.' };
  }
  const { user, error } = await findManageableUser({ userId, adminId, adminRole });
  if (error) {
    return { success: false, error };
  }

  const previous = {
    accountTier: user.accountTier,
    isTrustedForAutoApproval: user.isTrustedForAutoApproval,
  };
  user.accountTier = tier;
  user.isTrustedForAutoApproval = isTrusted === true;
  await user.save({ validateModifiedOnly: true });

  await auditUserAction(
    'admin.user_approval_trust_changed',
    { userId, adminId, adminRole, sourceIp, correlationId },
    {
      from: previous,
      to: { accountTier: tier, isTrustedForAutoApproval: user.isTrustedForAutoApproval },
    },
  );

  return { success: true, user };
}

export async function markEmailVerified({ userId, adminId, adminRole, sourceIp, correlationId }) {
  const { user, error } = await findManageableUser({ userId, adminId, adminRole });
  if (error) {
    return { success: false, error };
  }
  if (user.status !== UserStatus.PENDING_VERIFICATION) {
    return { success: false, error: 'This account is not awaiting email verification.' };
  }

  user.status = UserStatus.ACTIVE;
  user.emailVerifiedAt = new Date();
  user.emailVerificationTokenHash = null;
  user.emailVerificationExpiresAt = null;
  await user.save({ validateModifiedOnly: true });

  await auditUserAction('admin.user_email_verified', {
    userId,
    adminId,
    adminRole,
    sourceIp,
    correlationId,
  });

  return { success: true, user };
}

export async function resendUserVerification(
  { userId, adminId, adminRole, sourceIp, correlationId },
  deps = {},
) {
  const resend = deps.resendVerificationEmail ?? resendVerificationEmail;
  const { user, error } = await findManageableUser({ userId, adminId, adminRole });
  if (error) {
    return { success: false, error };
  }
  if (user.status !== UserStatus.PENDING_VERIFICATION) {
    return { success: false, error: 'This account is not awaiting email verification.' };
  }

  await resend({ email: user.email, sourceIp, correlationId });

  await auditUserAction('admin.user_verification_resent', {
    userId,
    adminId,
    adminRole,
    sourceIp,
    correlationId,
  });

  return { success: true, user };
}

export async function sendUserPasswordReset(
  { userId, adminId, adminRole, sourceIp, correlationId },
  deps = {},
) {
  const initiate = deps.initiatePasswordReset ?? initiatePasswordReset;
  const { user, error } = await findManageableUser({
    userId,
    adminId,
    adminRole,
    select: '+passwordHash',
  });
  if (error) {
    return { success: false, error };
  }
  // initiatePasswordReset is deliberately silent for ineligible accounts, so
  // the admin would see "sent" for an email that never goes out.
  if (!user.passwordHash) {
    return { success: false, error: 'This account signs in with Google and has no password.' };
  }
  if (user.status !== UserStatus.ACTIVE) {
    return { success: false, error: 'Password resets can only be sent to active accounts.' };
  }

  const delivery = await initiate({ email: user.email, sourceIp, correlationId });
  if (!delivery?.delivered) {
    return {
      success: false,
      error: 'The password reset email could not be sent. Try again later.',
    };
  }

  await auditUserAction('admin.user_password_reset_sent', {
    userId,
    adminId,
    adminRole,
    sourceIp,
    correlationId,
  });

  return { success: true, user };
}

export async function changeUserRole({
  userId,
  newRole,
  adminId,
  adminRole,
  sourceIp,
  correlationId,
}) {
  if (adminRole !== PlatformRole.SUPER_ADMIN) {
    return { success: false, error: 'Only a Super Admin can change platform roles.' };
  }
  const role = allowlistedStatus(newRole, PlatformRole);
  if (!role) {
    return { success: false, error: 'Invalid role.' };
  }
  const { user, error } = await findManageableUser({
    userId,
    adminId,
    adminRole,
    isRoleChange: true,
  });
  if (error) {
    return { success: false, error };
  }
  const previousRole = user.platformRole;
  if (previousRole === role) {
    return { success: false, error: `User already has the ${role} role.` };
  }

  user.platformRole = role;
  user.configVersion += 1;
  await user.save({ validateModifiedOnly: true });

  // The session carries its own copy of the role, so without this a demoted
  // admin keeps admin access until they sign out.
  const revokedSessions = await revokeUserSessions(userId);

  await auditUserAction(
    'admin.user_role_changed',
    { userId, adminId, adminRole, sourceIp, correlationId },
    { from: previousRole, to: role, revokedSessions },
  );

  return { success: true, user };
}

/**
 * Permanently delete a user, every project they own, and their memberships.
 *
 * Project teardown runs through deleteProject, which needs the worker queue, so
 * the account is suspended and signed out first. If a project fails to delete
 * part-way, the account is left suspended rather than half-deleted, and a retry
 * picks up the projects that remain. Audit events are kept as history.
 */
export async function deleteUserPermanently(
  { userId, confirmEmail, adminId, adminRole, sourceIp, correlationId },
  deps = {},
) {
  const removeProject = deps.deleteProject ?? deleteProject;
  const getQueue = deps.getDeploymentQueue ?? getDeploymentQueue;

  if (adminRole !== PlatformRole.SUPER_ADMIN) {
    return { success: false, error: 'Only a Super Admin can delete accounts.' };
  }
  const { user, error } = await findManageableUser({ userId, adminId, adminRole });
  if (error) {
    return { success: false, error };
  }
  if (typeof confirmEmail !== 'string' || confirmEmail.trim().toLowerCase() !== user.email) {
    return { success: false, error: 'The confirmation email did not match. Nothing was deleted.' };
  }

  const ownedProjects = await Project.find({ ownerId: userId }).select('_id slug').lean();
  if (ownedProjects.length > 0 && !getQueue()) {
    return {
      success: false,
      error:
        'Account deletion is temporarily unavailable because the deployment worker queue is offline.',
    };
  }

  if (user.status !== UserStatus.SUSPENDED) {
    user.status = UserStatus.SUSPENDED;
    user.suspendedAt = new Date();
    user.suspensionReason = 'Account deletion in progress.';
    user.configVersion += 1;
    await user.save({ validateModifiedOnly: true });
  }
  await revokeUserSessions(userId);

  const deletedProjects = [];
  for (const project of ownedProjects) {
    const result = await removeProject(
      { projectId: project._id, actorId: adminId, sourceIp, correlationId },
      { getDeploymentQueue: getQueue, enqueueJob: deps.enqueueJob ?? enqueueJob },
    );
    if (!result.success) {
      return {
        success: false,
        error: `Could not delete project "${project.slug}": ${result.error} The account is suspended; retry to finish.`,
        deletedProjects,
      };
    }
    deletedProjects.push(project.slug);
  }

  await Promise.all([
    ProjectMembership.deleteMany({ userId }),
    Notification.deleteMany({ userId }),
    Quota.deleteMany({ scopeType: QuotaScope.USER, scopeId: userId }),
    ProductEvent.updateMany({ userId }, { $set: { userId: null } }),
  ]);
  await User.deleteOne({ _id: userId });

  // The user record is gone, so the audit row is the only place their identity survives.
  await auditUserAction(
    'admin.user_deleted',
    { userId, adminId, adminRole, sourceIp, correlationId },
    {
      email: user.email,
      name: [user.firstName, user.lastName].filter(Boolean).join(' ') || null,
      deletedProjects,
    },
  );

  return { success: true, user, deletedProjects };
}

// ─── Project management ───────────────────────────────────────────────────────

export async function getProjects({ page = 1, limit = 20, status, search, lifecycle } = {}) {
  const query = {};
  const safeStatus = allowlistedStatus(status, ProjectStatus);
  if (safeStatus) {
    query.status = { $eq: safeStatus };
  }
  if (lifecycle === 'PAUSED') {
    query['lifecycle.desiredState'] = { $eq: 'PAUSED' };
  } else if (lifecycle === 'FROZEN') {
    query['deploymentFreeze.enabled'] = { $eq: true };
  }
  const safeSearch = normalizeAdminSearch(search);
  if (safeSearch) {
    const regex = escapedSearchRegex(safeSearch);
    query.$or = [{ name: regex }, { slug: regex }];
  }
  const skip = (page - 1) * limit;
  const [projects, total] = await Promise.all([
    Project.find(query)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .populate('ownerId', 'firstName lastName email')
      .lean(),
    Project.countDocuments(query),
  ]);
  return { projects, total, page, limit };
}

export async function adminSuspendProject({
  projectId,
  adminId,
  adminRole,
  reason,
  sourceIp,
  correlationId,
}) {
  const project = await Project.findById(projectId);
  if (!project) {
    return { success: false, error: 'Project not found.' };
  }
  if (project.status === ProjectStatus.SUSPENDED) {
    return { success: false, error: 'Project is already suspended.' };
  }
  if (project.status === ProjectStatus.ARCHIVED) {
    return { success: false, error: 'Cannot suspend an archived project.' };
  }

  project.status = ProjectStatus.SUSPENDED;
  await project.save();

  await writeAuditEvent({
    action: 'admin.project_suspended',
    outcome: AuditOutcome.SUCCESS,
    actorId: adminId,
    actorRole: adminRole,
    targetType: 'project',
    targetId: projectId.toString(),
    sourceIp,
    correlationId,
    metadata: { reason: reason?.trim() || null },
  });

  return { success: true };
}

export async function adminReactivateProject({
  projectId,
  adminId,
  adminRole,
  sourceIp,
  correlationId,
}) {
  const project = await Project.findById(projectId);
  if (!project) {
    return { success: false, error: 'Project not found.' };
  }
  if (project.status !== ProjectStatus.SUSPENDED) {
    return { success: false, error: 'Project is not currently suspended.' };
  }

  project.status = ProjectStatus.ACTIVE;
  project.suspendedAt = null;
  project.suspensionReason = null;
  await project.save();

  await writeAuditEvent({
    action: 'admin.project_reactivated',
    outcome: AuditOutcome.SUCCESS,
    actorId: adminId,
    actorRole: adminRole,
    targetType: 'project',
    targetId: projectId.toString(),
    sourceIp,
    correlationId,
  });

  return { success: true, project };
}

// ─── Queue management ─────────────────────────────────────────────────────────

export async function pauseQueue(adminId, adminRole, opts = {}) {
  const queue = getDeploymentQueue();
  if (!queue) {
    return { success: false, error: 'Queue unavailable.' };
  }
  await queue.pause();
  await writeAuditEvent({
    action: 'admin.queue_paused',
    outcome: AuditOutcome.SUCCESS,
    actorId: adminId,
    actorRole: adminRole,
    sourceIp: opts.sourceIp,
    correlationId: opts.correlationId,
  });
  return { success: true };
}

export async function resumeQueue(adminId, adminRole, opts = {}) {
  const queue = getDeploymentQueue();
  if (!queue) {
    return { success: false, error: 'Queue unavailable.' };
  }
  await queue.resume();
  await writeAuditEvent({
    action: 'admin.queue_resumed',
    outcome: AuditOutcome.SUCCESS,
    actorId: adminId,
    actorRole: adminRole,
    sourceIp: opts.sourceIp,
    correlationId: opts.correlationId,
  });
  return { success: true };
}

// ─── Quota management ─────────────────────────────────────────────────────────

export async function setQuotaOverride({
  scopeType,
  scopeId,
  limits,
  cleared = [],
  adminId,
  adminRole,
  reason,
  sourceIp,
  correlationId,
}) {
  const fields = getQuotaFieldsForScope(scopeType);
  if (fields.length === 0) {
    return { success: false, error: 'Invalid quota scope type.' };
  }
  const targetExists =
    scopeType === QuotaScope.USER
      ? await User.exists({ _id: scopeId })
      : await Project.exists({ _id: scopeId });
  if (!targetExists) {
    return { success: false, error: `No matching ${scopeType.toLowerCase()} found.` };
  }

  const toSet = {};
  const toUnset = {};
  for (const { key } of fields) {
    if (limits[key] !== undefined) {
      if (!Number.isFinite(limits[key]) || limits[key] < 0) {
        return { success: false, error: `Invalid quota value for ${key}.` };
      }
      toSet[key] = limits[key];
    } else if (cleared.includes(key)) {
      toUnset[key] = '';
    }
  }

  const existing = await Quota.findOne({ scopeType, scopeId }).lean();
  const changes = {};
  for (const { key } of fields) {
    const from = existing?.[key] ?? null;
    const to = key in toSet ? toSet[key] : key in toUnset ? null : from;
    if (from !== to) {
      changes[key] = { from, to };
    }
  }

  const hasRemainingOverride = fields.some(
    ({ key }) => key in toSet || (!(key in toUnset) && (existing?.[key] ?? null) !== null),
  );

  let quota = null;
  if (hasRemainingOverride) {
    quota = await Quota.findOneAndUpdate(
      { scopeType, scopeId },
      {
        $set: { ...toSet, updatedBy: adminId, reason: reason?.trim() || null },
        ...(Object.keys(toUnset).length > 0 && { $unset: toUnset }),
        $setOnInsert: { createdBy: adminId },
      },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
    ).lean();
  } else if (existing) {
    // Nothing left to override — drop the document so platform defaults apply.
    await Quota.deleteOne({ _id: existing._id });
  }

  await writeAuditEvent({
    action: hasRemainingOverride ? 'admin.quota_updated' : 'admin.quota_cleared',
    outcome: AuditOutcome.SUCCESS,
    actorId: adminId,
    actorRole: adminRole,
    targetType: scopeType.toLowerCase(),
    targetId: scopeId?.toString(),
    sourceIp,
    correlationId,
    metadata: { scopeType, changes, reason: reason?.trim() || null },
  });

  return { success: true, quota, changes };
}

export async function getQuotaOverride(scopeType, scopeId) {
  return Quota.findOne({ scopeType, scopeId }).lean();
}

/**
 * Everything the admin quota page needs for one scope, or null when the scope
 * type is not editable or the target record does not exist. For a project,
 * `inherited` is the owner's USER override, which sits between the project
 * override and the plan defaults.
 */
export async function getQuotaPageData(scopeType, scopeId) {
  const fields = getQuotaFieldsForScope(scopeType);
  if (fields.length === 0) {
    return null;
  }

  let ownerId = null;
  if (scopeType === QuotaScope.PROJECT) {
    const project = await Project.findById(scopeId).select('ownerId').lean();
    if (!project) {
      return null;
    }
    ownerId = project.ownerId;
  } else if (!(await User.exists({ _id: scopeId }))) {
    return null;
  }

  const [override, inherited, effective, consumption, scopeName] = await Promise.all([
    getQuotaOverride(scopeType, scopeId),
    ownerId ? getQuotaOverride(QuotaScope.USER, ownerId) : null,
    ownerId ? resolveProjectQuota(scopeId, ownerId) : resolveUserQuota(scopeId),
    getQuotaConsumption(scopeType, scopeId),
    getQuotaScopeName(scopeType, scopeId),
  ]);

  // Usage only where the count is measured against the same limit.
  const usage =
    scopeType === QuotaScope.USER
      ? { maxOwnedProjects: consumption.ownedProjects, maxRunningApps: consumption.runningApps }
      : {
          maxProjectMembers: consumption.projectMembers,
          maxCustomDomains: consumption.customDomains,
          deploymentsPerMonth: consumption.deploymentsThisMonth,
        };

  return {
    fields,
    defaults: getPlanDefaults(),
    override,
    inherited,
    effective,
    usage,
    scopeName,
    ownerId,
  };
}

/**
 * Resolve a quota scope to a human-readable label for display.
 * Falls back to null when the scope type is unrecognized or the underlying
 * record no longer exists — callers should show the raw ID in that case.
 */
export async function getQuotaScopeName(scopeType, scopeId) {
  if (scopeType === QuotaScope.USER) {
    const user = await User.findById(scopeId).select('firstName lastName email').lean();
    if (!user) {
      return null;
    }
    const name = [user.firstName, user.lastName].filter(Boolean).join(' ');
    return name ? `${name} (${user.email})` : user.email;
  }
  if (scopeType === QuotaScope.PROJECT) {
    const project = await Project.findById(scopeId).select('name slug').lean();
    return project ? `${project.name} (${project.slug})` : null;
  }
  return null;
}

export async function getQuotaConsumption(scopeType, scopeId) {
  if (scopeType === QuotaScope.USER) {
    const projects = await Project.find({
      ownerId: scopeId,
      status: { $ne: ProjectStatus.ARCHIVED },
    })
      .select('_id')
      .lean();
    const projectIds = projects.map((project) => project._id);
    const [ownedProjects, runningApps, customDomains] = await Promise.all([
      Project.countDocuments({ ownerId: scopeId, status: { $ne: ProjectStatus.ARCHIVED } }),
      countRunningApps(scopeId),
      Domain.countDocuments({
        projectId: { $in: projectIds },
        status: { $ne: DomainStatus.REMOVED },
      }),
    ]);
    return { ownedProjects, runningApps, customDomains };
  }

  if (scopeType === QuotaScope.PROJECT) {
    const [runningApps, projectMembers, customDomains, deploymentsThisMonth] = await Promise.all([
      Deployment.countDocuments({
        projectId: scopeId,
        status: DeploymentStatus.HEALTHY,
        activeContainerId: { $ne: null },
      }),
      ProjectMembership.countDocuments({ projectId: scopeId }),
      Domain.countDocuments({ projectId: scopeId, status: { $ne: DomainStatus.REMOVED } }),
      countDeploymentsThisMonth(scopeId),
    ]);
    return { runningApps, projectMembers, customDomains, deploymentsThisMonth };
  }

  return {};
}

// ─── Suspend project with nginx maintenance ────────────────────────────────────

const STOP_QUEUE_UNAVAILABLE_COPY =
  'Deployment queue is unavailable, so the app cannot be stopped. Check Redis and the worker, then try again.';

/**
 * Suspend a project AND enqueue a STOP_PROJECT job to shut down its container
 * and replace nginx with a maintenance block.
 */
export async function adminSuspendProjectWithStop(
  { projectId, adminId, adminRole, reason, sourceIp, correlationId },
  deps = {},
) {
  const getQueue = deps.getDeploymentQueue ?? getDeploymentQueue;
  const addJob = deps.enqueueJob ?? enqueueJob;
  const project = await Project.findById(projectId);
  if (!project) {
    return { success: false, error: 'Project not found.' };
  }
  if (project.status === ProjectStatus.SUSPENDED) {
    return { success: false, error: 'Already suspended.' };
  }
  if (project.status === ProjectStatus.ARCHIVED) {
    return { success: false, error: 'Cannot suspend an archived project.' };
  }

  // Queue the stop first: a project marked suspended must not be left running
  // because the queue was down.
  const queue = getQueue();
  if (!queue) {
    return { success: false, error: STOP_QUEUE_UNAVAILABLE_COPY };
  }
  try {
    await addJob(
      queue,
      JobType.STOP_PROJECT,
      {
        version: 1,
        correlationId,
        actorId: adminId,
        actorRole: adminRole,
        projectId: projectId.toString(),
        reason: reason?.trim() || 'Suspended by administrator.',
      },
      { jobId: stopJobId(projectId) },
    );
  } catch (error) {
    logger.error('Project suspension could not queue the app stop', {
      error: error.message,
      projectId: projectId.toString(),
      correlationId,
    });
    return { success: false, error: STOP_QUEUE_UNAVAILABLE_COPY };
  }

  project.status = ProjectStatus.SUSPENDED;
  project.suspendedAt = new Date();
  project.suspensionReason = reason?.trim() || null;
  await project.save();

  await writeAuditEvent({
    action: 'admin.project_suspended',
    outcome: AuditOutcome.SUCCESS,
    actorId: adminId,
    actorRole: adminRole,
    targetType: 'project',
    targetId: projectId.toString(),
    sourceIp,
    correlationId,
    metadata: { reason: reason?.trim() || null },
  });

  return { success: true, project };
}

// ─── Failed project teardowns ─────────────────────────────────────────────────

const TEARDOWN_QUEUE_UNAVAILABLE_COPY =
  'Deployment queue is unavailable, so the cleanup could not be retried. Check Redis and the worker, then try again.';

export function getFailedTeardowns() {
  return ProjectTeardown.find({ status: ProjectTeardownStatus.FAILED })
    .sort({ updatedAt: -1 })
    .limit(50)
    .lean();
}

const EMAIL_REPORT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const EMAIL_PROBLEM_STATUSES = [
  NotificationStatus.FAILED,
  NotificationStatus.BOUNCED,
  NotificationStatus.SUPPRESSED,
  NotificationStatus.DELAYED,
];

/**
 * Email delivery over the last seven days, for the admin Server page: a count
 * per status and the latest emails that did not arrive. Never loads content.
 */
export async function getEmailDeliveryReport({ now = new Date() } = {}) {
  const since = new Date(now.getTime() - EMAIL_REPORT_WINDOW_MS);
  const [counts, problems] = await Promise.all([
    Notification.aggregate([
      { $match: { createdAt: { $gte: since } } },
      { $group: { _id: '$status', count: { $sum: 1 } } },
    ]),
    Notification.find({ status: { $in: EMAIL_PROBLEM_STATUSES }, updatedAt: { $gte: since } })
      .select('kind status lastErrorType attemptCount userId updatedAt')
      .populate('userId', 'email')
      .sort({ updatedAt: -1 })
      .limit(20)
      .lean(),
  ]);
  return {
    countsByStatus: Object.fromEntries(counts.map(({ _id, count }) => [_id, count])),
    problems,
  };
}

/** Re-queue a deleted project's cleanup for only what the worker could not remove. */
export async function retryProjectTeardown(
  { teardownId, adminId, adminRole, sourceIp, correlationId },
  deps = {},
) {
  const getQueue = deps.getDeploymentQueue ?? getDeploymentQueue;
  const addJob = deps.enqueueJob ?? enqueueJob;
  if (!mongoose.isValidObjectId(teardownId)) {
    return { success: false, error: 'Cleanup not found.' };
  }
  const queue = getQueue();
  if (!queue) {
    return { success: false, error: TEARDOWN_QUEUE_UNAVAILABLE_COPY };
  }
  const teardown = await ProjectTeardown.findOneAndUpdate(
    { _id: teardownId, status: ProjectTeardownStatus.FAILED },
    { $set: { status: ProjectTeardownStatus.PENDING } },
    { returnDocument: 'after' },
  ).lean();
  if (!teardown) {
    return { success: false, error: 'This cleanup is no longer waiting for a retry.' };
  }

  const projectId = teardown.projectId.toString();
  try {
    await addJob(
      queue,
      JobType.DELETE_PROJECT,
      {
        version: 2,
        correlationId,
        actorId: adminId,
        actorRole: adminRole,
        projectId,
        teardownId: teardown._id.toString(),
        projectSlug: teardown.projectSlug,
        ...teardown.remaining,
      },
      // BullMQ keeps failed jobs, so the original delete-<projectId> id is taken.
      { jobId: `delete-${projectId}-${Date.now()}` },
    );
  } catch (error) {
    logger.error('Project cleanup retry could not be queued', {
      error: error.message,
      teardownId: teardown._id.toString(),
      correlationId,
    });
    await ProjectTeardown.updateOne(
      { _id: teardown._id, status: ProjectTeardownStatus.PENDING },
      { $set: { status: ProjectTeardownStatus.FAILED } },
    );
    return { success: false, error: TEARDOWN_QUEUE_UNAVAILABLE_COPY };
  }

  await writeAuditEvent({
    action: 'admin.project_teardown_retried',
    outcome: AuditOutcome.SUCCESS,
    actorId: adminId,
    actorRole: adminRole,
    targetType: 'project',
    targetId: projectId,
    sourceIp,
    correlationId,
    metadata: { projectSlug: teardown.projectSlug, failures: teardown.failures },
  });

  return { success: true, teardown };
}

// ─── Approval requests ────────────────────────────────────────────────────────

export const ApprovalQueueView = Object.freeze({
  OPEN: 'open',
  PENDING: 'pending',
  PROVISIONAL: 'provisional',
  DECIDED: 'decided',
});

const DECIDED_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function approvalQueueQuery(view, now) {
  const pending = { status: ApprovalStatus.PENDING };
  // Provisional approvals are already live, so they stay open until an admin decides.
  const provisional = { status: ApprovalStatus.APPROVED, isProvisional: true };
  if (view === ApprovalQueueView.PENDING) {
    return pending;
  }
  if (view === ApprovalQueueView.PROVISIONAL) {
    return provisional;
  }
  if (view === ApprovalQueueView.DECIDED) {
    return {
      status: { $ne: ApprovalStatus.PENDING },
      isProvisional: { $ne: true },
      reviewedAt: { $gte: new Date(now.getTime() - DECIDED_WINDOW_MS) },
    };
  }
  return { $or: [pending, provisional] };
}

export async function getApprovalRequests({
  page = 1,
  limit = 20,
  view = ApprovalQueueView.OPEN,
  now = new Date(),
} = {}) {
  const query = approvalQueueQuery(view, now);
  const sort =
    view === ApprovalQueueView.DECIDED ? { reviewedAt: -1 } : { isProvisional: -1, createdAt: 1 };
  const skip = (page - 1) * limit;
  const [requests, total, counts] = await Promise.all([
    ApprovalRequest.find(query)
      .sort(sort)
      .skip(skip)
      .limit(limit)
      .populate({
        path: 'projectId',
        select:
          'name slug status ownerId repositoryId productionBranch runtimeType deploymentMode buildConfiguration configurationVersion detection',
        populate: [
          {
            path: 'ownerId',
            select: 'firstName lastName email accountTier isTrustedForAutoApproval createdAt',
          },
          { path: 'repositoryId', select: 'fullName accessStatus lastCommitSha sourceType' },
        ],
      })
      .populate('requestedBy', 'firstName lastName email')
      .populate('reviewedBy', 'firstName lastName')
      .lean(),
    ApprovalRequest.countDocuments(query),
    countApprovalQueueViews(now),
  ]);

  const [liveProjectsByOwner, secretNamesByProject] = await Promise.all([
    countLiveProjectsByOwner(
      requests.map((request) => request.projectId?.ownerId?._id).filter(Boolean),
    ),
    getSecretNamesByProject(requests.map((request) => request.projectId?._id).filter(Boolean)),
  ]);

  return {
    requests: requests.map((request) => {
      const project = request.projectId;
      const repository = project?.repositoryId ?? null;
      const snapshot = project
        ? isApprovalSnapshotCurrent({
            request,
            project,
            repository,
            configuredEnvironmentVariables: secretNamesByProject.get(project._id.toString()) ?? [],
          })
        : {
            isCurrent: false,
            hasSnapshot: false,
            readiness: { isReady: false, findings: [] },
          };
      const ownerLiveProjects = liveProjectsByOwner.get(project?.ownerId?._id?.toString()) ?? 0;
      return {
        ...request,
        snapshotState: {
          isCurrent: snapshot.isCurrent,
          hasSnapshot: snapshot.hasSnapshot,
        },
        currentFindings: snapshot.readiness.findings,
        otherLiveProjects: ownerLiveProjects - (project?.status === ProjectStatus.ACTIVE ? 1 : 0),
      };
    }),
    total,
    counts,
    page,
    limit,
  };
}

async function countApprovalQueueViews(now) {
  const views = Object.values(ApprovalQueueView);
  const totals = await Promise.all(
    views.map((view) => ApprovalRequest.countDocuments(approvalQueueQuery(view, now))),
  );
  return Object.fromEntries(views.map((view, index) => [view, totals[index]]));
}

async function getSecretNamesByProject(projectIds) {
  const secrets = await EnvironmentSecret.find({ projectId: { $in: projectIds } })
    .select('projectId name')
    .lean();
  const namesByProject = new Map();
  for (const { projectId, name } of secrets) {
    const key = projectId.toString();
    namesByProject.set(key, [...(namesByProject.get(key) ?? []), name]);
  }
  return namesByProject;
}

async function countLiveProjectsByOwner(ownerIds) {
  if (ownerIds.length === 0) {
    return new Map();
  }
  const rows = await Project.aggregate([
    { $match: { ownerId: { $in: ownerIds }, status: ProjectStatus.ACTIVE } },
    { $group: { _id: '$ownerId', count: { $sum: 1 } } },
  ]);
  return new Map(rows.map((row) => [row._id.toString(), row.count]));
}

export const ProvisionalDecision = Object.freeze({ CONFIRM: 'CONFIRM', SUSPEND: 'SUSPEND' });

/**
 * Settle a provisional approval: confirm lifts the provisional limits, suspend
 * takes the project offline and closes the request.
 */
export async function reviewProvisionalApproval(
  { requestId, decision, note, adminId, adminRole, sourceIp, correlationId },
  deps = {},
) {
  if (!Object.values(ProvisionalDecision).includes(decision)) {
    return { success: false, error: 'Invalid decision.' };
  }
  const normalizedNote = note?.trim() ?? '';
  if (normalizedNote.length > 1000) {
    return { success: false, error: 'The note must be 1000 characters or fewer.' };
  }
  if (decision === ProvisionalDecision.SUSPEND && !normalizedNote) {
    return { success: false, error: 'Explain why the project is being suspended.' };
  }

  const request = await ApprovalRequest.findOne({
    _id: requestId,
    status: ApprovalStatus.APPROVED,
    isProvisional: true,
  });
  if (!request) {
    return { success: false, error: 'This provisional approval is no longer open.' };
  }

  if (decision === ProvisionalDecision.SUSPEND) {
    const suspended = await adminSuspendProjectWithStop(
      {
        projectId: request.projectId,
        adminId,
        adminRole,
        reason: normalizedNote,
        sourceIp,
        correlationId,
      },
      deps,
    );
    if (!suspended.success) {
      return suspended;
    }
  }

  const settled = await ApprovalRequest.updateOne(
    { _id: request._id, isProvisional: true },
    {
      $set: {
        isProvisional: false,
        reviewedBy: adminId,
        reviewedAt: new Date(),
        adminNote: normalizedNote || null,
        ...(decision === ProvisionalDecision.SUSPEND ? { status: ApprovalStatus.REJECTED } : {}),
      },
    },
  );
  if (settled.modifiedCount !== 1) {
    return { success: false, error: 'This provisional approval is no longer open.' };
  }

  if (decision === ProvisionalDecision.CONFIRM && request.provisionalQuotaId) {
    await Quota.deleteOne({ _id: request.provisionalQuotaId });
  }

  await writeAuditEvent({
    action: `admin.approval_request.${decision === ProvisionalDecision.CONFIRM ? 'confirmed' : 'rejected'}`,
    outcome: AuditOutcome.SUCCESS,
    actorId: adminId,
    actorRole: adminRole,
    targetType: 'approval_request',
    targetId: request._id.toString(),
    sourceIp,
    correlationId,
    metadata: { projectId: request.projectId.toString(), decision, provisional: true },
  });

  return { success: true };
}

export async function reviewApprovalRequest({
  requestId,
  decision,
  note,
  adminId,
  adminRole,
  sourceIp,
  correlationId,
}) {
  const allowed = [ApprovalStatus.APPROVED, ApprovalStatus.CHANGES_REQUESTED];
  if (!allowed.includes(decision)) {
    return { success: false, error: 'Invalid decision.' };
  }

  const normalizedNote = note?.trim() ?? '';
  if (normalizedNote.length > 1000) {
    return { success: false, error: 'The note must be 1000 characters or fewer.' };
  }
  if (decision === ApprovalStatus.CHANGES_REQUESTED && !normalizedNote) {
    return { success: false, error: 'Explain what the project owner needs to change.' };
  }

  const session = await mongoose.startSession();
  let result = { success: false, error: 'This request could not be reviewed.' };
  let reviewedProjectId = null;
  try {
    await session.withTransaction(async () => {
      const request = await ApprovalRequest.findOne({
        _id: requestId,
        status: ApprovalStatus.PENDING,
      }).session(session);
      if (!request) {
        const exists = await ApprovalRequest.exists({ _id: requestId }).session(session);
        result = {
          success: false,
          error: exists ? 'This request is no longer pending.' : 'Request not found.',
        };
        return;
      }
      reviewedProjectId = request.projectId.toString();

      if (decision === ApprovalStatus.APPROVED) {
        const project = await Project.findById(request.projectId).session(session);
        if (!project) {
          result = {
            success: false,
            error: 'The project no longer exists. Request changes to close this request.',
          };
          return;
        }
        if (project.status !== ProjectStatus.DRAFT) {
          result = { success: false, error: 'Only draft projects can be approved.' };
          return;
        }
        const [repository, secrets] = await Promise.all([
          project.repositoryId ? Repository.findById(project.repositoryId).session(session) : null,
          EnvironmentSecret.find({ projectId: project._id }).select('name').session(session).lean(),
        ]);
        const snapshot = isApprovalSnapshotCurrent({
          request,
          project,
          repository,
          configuredEnvironmentVariables: secrets.map(({ name }) => name),
        });
        if (!snapshot.hasSnapshot) {
          result = {
            success: false,
            error: 'This legacy request must be returned and resubmitted before approval.',
          };
          return;
        }
        if (!snapshot.isCurrent) {
          result = {
            success: false,
            error:
              'The repository, application check, or project settings changed after submission. Request changes so the owner can check and resubmit.',
          };
          return;
        }

        const activated = await Project.updateOne(
          { _id: project._id, status: ProjectStatus.DRAFT },
          { $set: { status: ProjectStatus.ACTIVE } },
          { session },
        );
        if (activated.modifiedCount !== 1) {
          result = { success: false, error: 'The project changed while it was being reviewed.' };
          return;
        }
      }

      const reviewed = await ApprovalRequest.updateOne(
        { _id: request._id, status: ApprovalStatus.PENDING },
        {
          $set: {
            status: decision,
            reviewedBy: adminId,
            reviewedAt: new Date(),
            adminNote: normalizedNote || null,
          },
        },
        { session },
      );
      result =
        reviewed.modifiedCount === 1
          ? { success: true }
          : { success: false, error: 'This request is no longer pending.' };
      if (!result.success) {
        const conflict = new Error(result.error);
        conflict.code = 'APPROVAL_DECISION_CONFLICT';
        throw conflict;
      }
    });
  } catch (err) {
    if (err.code !== 'APPROVAL_DECISION_CONFLICT') {
      throw err;
    }
  } finally {
    await session.endSession();
  }

  if (!result.success) {
    return result;
  }
  await writeAuditEvent({
    action: `admin.approval_request.${decision.toLowerCase()}`,
    outcome: AuditOutcome.SUCCESS,
    actorId: adminId,
    actorRole: adminRole,
    targetType: 'approval_request',
    targetId: requestId.toString(),
    sourceIp,
    correlationId,
    metadata: { projectId: reviewedProjectId, decision },
  });

  return result;
}
