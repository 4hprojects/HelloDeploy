import { Router } from 'express';
import { requireAuth } from '../../middleware/require-auth.js';
import { requireAdmin } from '../../middleware/require-auth.js';
import { requireSuperAdmin } from '../../middleware/require-auth.js';
import {
  loadAdminPendingCounts,
  getAdminUsers,
  getAdminUserDetail,
  postSuspendUser,
  postReactivateUser,
  postForceSignOut,
  postUnlockUser,
  postMarkEmailVerified,
  postResendVerification,
  postSendPasswordReset,
  postChangeUserRole,
  postReviewProvisionalApproval,
  postUpdateUserApprovalTrust,
  postDeleteUser,
  getAdminProjects,
  postAdminSuspendProject,
  postAdminReactivateProject,
  postAdminProjectLifecycle,
  postAdminBulkLifecycle,
  getApprovalRequestsList,
  postReviewApprovalRequest,
  getAdminServer,
  postRetryProjectTeardown,
  postPauseQueue,
  postResumeQueue,
  postEnableMaintenance,
  postDisableMaintenance,
  postPlatformFreezeDeployments,
  postPlatformUnfreezeDeployments,
  getAdminAuditEvents,
  getAdminAuditExport,
  getAdminQuota,
  postAdminSetQuota,
  getAdminUxMetrics,
} from '../../controllers/admin.controller.js';
import {
  getAdminDomains,
  postApproveDomain,
  postRejectDomain,
  postSetDomainTunnel,
} from '../../controllers/domain.controller.js';
import {
  getAdminBuilder,
  getAdminBuilderStatus,
  postBuilderCheckRegistry,
  postBuilderEmergencyStop,
  postBuilderSettings,
  postBuilderStart,
  postBuilderStop,
  requireBuilderControl,
} from '../../controllers/builder-control.controller.js';
import {
  getAdminLearningHub,
  postAdminCommentAction,
  postAdminCommentSettings,
} from '../../controllers/learning-hub-admin.controller.js';
import {
  getAdminIndex,
  getOverviewEvents,
  getOverviewLive,
  getOverviewSnapshot,
  getOverviewSettings,
  getTrafficDetail,
  loadAdminShell,
  postAcknowledgeIncident,
  postPersonalReset,
  postPersonalSettings,
  postPlatformReset,
  postPlatformSettings,
  postSidebarPreference,
} from '../../controllers/admin-ops.controller.js';
import {
  getAdminResourceRequests,
  postApproveResourceRequest,
  postRejectResourceRequest,
} from '../../controllers/resource-request-admin.controller.js';
import { validateObjectId } from '../../middleware/validate-object-id.js';
import { requireLifecycleControls } from '../../controllers/lifecycle.controller.js';

const router = Router();

router.use(requireAuth, requireAdmin);
// Sidebar queue counts, for rendered pages only: form posts redirect, and the
// builder status poll and CSV export never render the sidebar.
router.get(
  [
    '/',
    '/users',
    '/users/:userId',
    '/projects',
    '/approval-requests',
    '/resource-requests',
    '/domains',
    '/server',
    '/ux-metrics',
    '/builder',
    '/learning-hub',
    '/audit-events',
    '/quotas/:scopeType/:scopeId',
    '/overview/settings',
    '/overview/traffic/:trafficScope',
  ],
  loadAdminPendingCounts,
  loadAdminShell,
);

for (const param of [
  'userId',
  'projectId',
  'requestId',
  'domainId',
  'scopeId',
  'commentId',
  'incidentId',
]) {
  router.param(param, validateObjectId);
}

router.get('/', getAdminIndex);
// Operations overview. Reading and personal preferences are open to every
// administrator; the platform-wide monitoring policy changes what the server
// collects and alerts on for everyone, so it sits with the Super Admin levers.
router.get('/overview/live', getOverviewLive);
router.get('/overview/snapshot', getOverviewSnapshot);
router.get('/overview/events', getOverviewEvents);
router.get('/overview/settings', getOverviewSettings);
router.get('/overview/traffic/:trafficScope', getTrafficDetail);
router.post('/overview/settings/personal', postPersonalSettings);
router.post('/overview/settings/personal/reset', postPersonalReset);
router.post('/overview/settings/platform', requireSuperAdmin, postPlatformSettings);
router.post('/overview/settings/platform/reset', requireSuperAdmin, postPlatformReset);
router.post('/overview/incidents/:incidentId/acknowledge', postAcknowledgeIncident);
router.post('/preferences/sidebar', postSidebarPreference);

router.get('/users', getAdminUsers);
router.post('/users/:userId/suspend', postSuspendUser);
router.post('/users/:userId/reactivate', postReactivateUser);
router.get('/users/:userId', getAdminUserDetail);
router.post('/users/:userId/sign-out', postForceSignOut);
router.post('/users/:userId/unlock', postUnlockUser);
router.post('/users/:userId/verify-email', postMarkEmailVerified);
router.post('/users/:userId/resend-verification', postResendVerification);
router.post('/users/:userId/password-reset', postSendPasswordReset);
router.post('/users/:userId/auto-approval', postUpdateUserApprovalTrust);
// Role changes and permanent deletion reshape who can administer the platform
// and destroy data irreversibly, so they sit with the other Super Admin levers.
router.post('/users/:userId/role', requireSuperAdmin, postChangeUserRole);
router.post('/users/:userId/delete', requireSuperAdmin, postDeleteUser);

router.get('/projects', getAdminProjects);
router.post('/projects/:projectId/suspend', postAdminSuspendProject);
router.post('/projects/:projectId/reactivate', postAdminReactivateProject);
router.post('/projects/lifecycle/bulk', requireLifecycleControls, postAdminBulkLifecycle);
router.post(
  '/projects/:projectId/lifecycle/:action',
  requireLifecycleControls,
  postAdminProjectLifecycle,
);

router.get('/approval-requests', getApprovalRequestsList);
router.post('/approval-requests/:requestId/review', postReviewApprovalRequest);
router.post('/approval-requests/:requestId/provisional', postReviewProvisionalApproval);

router.get('/domains', getAdminDomains);
router.post('/domains/:domainId/approve', postApproveDomain);
router.post('/domains/:domainId/reject', postRejectDomain);
router.post('/domains/:domainId/tunnel', postSetDomainTunnel);

router.get('/server', getAdminServer);
router.post('/server/teardowns/:teardownId/retry', postRetryProjectTeardown);
router.get('/ux-metrics', getAdminUxMetrics);
// Queue pause/resume is a platform-wide operational lever (stalls every
// project's deploys), same class of impact as maintenance mode below.
router.post('/server/queue/pause', requireSuperAdmin, postPauseQueue);
router.post('/server/queue/resume', requireSuperAdmin, postResumeQueue);
router.post('/server/maintenance/enable', requireSuperAdmin, postEnableMaintenance);
router.post('/server/maintenance/disable', requireSuperAdmin, postDisableMaintenance);
// A platform-wide deployment freeze blocks every project's deploys, the same
// class of impact as pausing the queue, so it is a Super Admin lever.
router.post(
  '/server/deployments/freeze',
  requireSuperAdmin,
  requireLifecycleControls,
  postPlatformFreezeDeployments,
);
router.post(
  '/server/deployments/unfreeze',
  requireSuperAdmin,
  requireLifecycleControls,
  postPlatformUnfreezeDeployments,
);

// The on-demand build service. Viewing and the registry check are open to
// administrators; anything that starts, stops or reconfigures it needs a super
// administrator, and the worker checks the role again before acting.
router.get('/builder', requireBuilderControl, getAdminBuilder);
router.get('/builder/status', requireBuilderControl, getAdminBuilderStatus);
router.post('/builder/check-registry', requireBuilderControl, postBuilderCheckRegistry);
router.post('/builder/start', requireBuilderControl, requireSuperAdmin, postBuilderStart);
router.post('/builder/stop', requireBuilderControl, requireSuperAdmin, postBuilderStop);
router.post(
  '/builder/emergency-stop',
  requireBuilderControl,
  requireSuperAdmin,
  postBuilderEmergencyStop,
);
router.post('/builder/settings', requireBuilderControl, requireSuperAdmin, postBuilderSettings);

// Learning Hub moderation. Any administrator can hide, remove, or restore a
// comment and pause submissions: abuse response must not wait for a super admin.
router.get('/learning-hub', getAdminLearningHub);
router.post('/learning-hub/settings', postAdminCommentSettings);
// Express 5 routes take no inline regex, so any other action falls through to 404 here.
const COMMENT_ACTIONS = new Set(['hide', 'remove', 'restore']);
router.post(
  '/learning-hub/comments/:commentId/:action',
  (req, res, next) => (COMMENT_ACTIONS.has(req.params.action) ? next() : next('route')),
  postAdminCommentAction,
);

router.get('/audit-events', getAdminAuditEvents);
router.get('/audit-events/export', getAdminAuditExport);

router.get('/quotas/:scopeType/:scopeId', getAdminQuota);
// Quota overrides are a resource/billing policy lever, not routine moderation.
router.post('/quotas/:scopeType/:scopeId', requireSuperAdmin, postAdminSetQuota);

// Approving writes a quota override, so deciding needs the same Super Admin role.
router.get('/resource-requests', getAdminResourceRequests);
router.post('/resource-requests/:requestId/approve', requireSuperAdmin, postApproveResourceRequest);
router.post('/resource-requests/:requestId/reject', requireSuperAdmin, postRejectResourceRequest);

export default router;
