import { asyncHandler } from '../utils/async-handler.js';
import { env } from '../config/env.js';
import { buildCapacity } from '../services/admin-ops/capacity.js';
import { getMonitoringPolicy } from '../services/admin-ops/monitoring-policy.service.js';
import { getMonitoringSnapshot } from '../services/admin-ops/snapshot.service.js';
import {
  approveResourceRequest,
  describeResourceApply,
  listPendingResourceRequests,
  rejectResourceRequest,
} from '../services/resource-request.service.js';

function toAdmin(req) {
  return { id: req.session.user.id, platformRole: req.session.user.platformRole };
}

// Capacity is context for the decision, so a monitoring outage never blocks the page.
async function loadCapacity() {
  try {
    const [snapshotState, policy] = await Promise.all([
      getMonitoringSnapshot(),
      getMonitoringPolicy(),
    ]);
    return buildCapacity(snapshotState, policy);
  } catch (error) {
    return { available: false, reason: `Capacity reading failed: ${error.message}` };
  }
}

export const getAdminResourceRequests = asyncHandler(async (req, res) => {
  const [requests, capacity] = await Promise.all([listPendingResourceRequests(), loadCapacity()]);
  res.render('pages/admin/resource-requests', {
    title: 'Resource Requests',
    requests,
    capacity,
    ceiling: { memoryMb: env.QUOTA_MAX_MEMORY_MB, cpuCores: env.QUOTA_MAX_CPU_CORES },
  });
});

export const postApproveResourceRequest = asyncHandler(async (req, res) => {
  const result = await approveResourceRequest({
    requestId: req.params.requestId,
    admin: toAdmin(req),
    sourceIp: req.ip,
    correlationId: req.correlationId,
  });
  if (result.success) {
    req.flash('success', `Request approved. ${describeResourceApply(result.applied)}`.trim());
  } else {
    req.flash('error', result.error);
  }
  res.redirect('/admin/resource-requests');
});

export const postRejectResourceRequest = asyncHandler(async (req, res) => {
  const result = await rejectResourceRequest({
    requestId: req.params.requestId,
    admin: toAdmin(req),
    adminNote: req.body.reason,
    sourceIp: req.ip,
    correlationId: req.correlationId,
  });
  req.flash(
    result.success ? 'success' : 'error',
    result.success ? 'Request declined.' : result.error,
  );
  res.redirect('/admin/resource-requests');
});
