import { Deployment, Project, resolveUserQuota } from '@hellodeploy/database';
import {
  DeploymentStatus,
  MONITORING_POLICY_DEFAULTS,
  MONITORING_SNAPSHOT_KEY,
  MONITORING_SNAPSHOT_SCHEMA,
  ProjectStatus,
} from '@hellodeploy/contracts';
import { logger } from '@hellodeploy/observability';

import { getWorkerRedis } from '../queue/worker-redis.js';

// A reservation older than this belongs to a resume that crashed; the
// reconciler clears it, and capacity counting ignores it meanwhile.
export const RESERVATION_TTL_MS = 15 * 60 * 1000;

// A snapshot older than this says nothing about the host right now.
const SNAPSHOT_MAX_AGE_MS = 2 * 60 * 1000;

/**
 * Claim one of the owner's running-app slots for a resume.
 *
 * Claim-then-verify, like the port allocator: write the reservation, then
 * count running apps plus live reservations. When two resumes race for the
 * last slot, the project with the lower id keeps it and the other backs out,
 * so both cannot start and neither retries forever.
 *
 * @returns {Promise<{ ok: true } | { ok: false, message: string }>}
 */
export async function reserveRunningAppSlot(project, now = new Date()) {
  await Project.updateOne({ _id: project._id }, { $set: { 'lifecycle.capacityReservedAt': now } });

  const [quota, ownedProjects] = await Promise.all([
    resolveUserQuota(project.ownerId),
    Project.find({ ownerId: project.ownerId, status: { $ne: ProjectStatus.ARCHIVED } })
      .select('_id lifecycle.capacityReservedAt')
      .lean(),
  ]);
  const ownedIds = ownedProjects.map((owned) => owned._id);
  const runningIds = new Set(
    (
      await Deployment.distinct('projectId', {
        projectId: { $in: ownedIds },
        status: DeploymentStatus.HEALTHY,
        activeContainerId: { $ne: null },
      })
    ).map(String),
  );
  const freshAfter = now.getTime() - RESERVATION_TTL_MS;
  const reservedIds = ownedProjects
    .filter(
      (owned) =>
        !runningIds.has(String(owned._id)) &&
        owned.lifecycle?.capacityReservedAt &&
        new Date(owned.lifecycle.capacityReservedAt).getTime() >= freshAfter,
    )
    .map((owned) => String(owned._id))
    .sort();

  const rank = reservedIds.indexOf(String(project._id)) + 1;
  if (rank > 0 && runningIds.size + rank <= quota.maxRunningApps) {
    return { ok: true };
  }

  await releaseRunningAppSlot(project._id);
  return {
    ok: false,
    message: `The project owner already has ${runningIds.size} of ${quota.maxRunningApps} running apps. Pause or delete another app, then resume again.`,
  };
}

export async function releaseRunningAppSlot(projectId) {
  await Project.updateOne({ _id: projectId }, { $set: { 'lifecycle.capacityReservedAt': null } });
}

/**
 * Whether the host has memory for one more container of `memoryMb` without
 * eating into the platform reserve. Uses the collector's latest snapshot.
 * No snapshot (collector off, stale, Redis down) answers "unknown", which
 * allows the resume with a warning: the per-owner quota still applies, and
 * refusing every resume whenever monitoring is off would strand paused apps.
 *
 * @returns {Promise<{ ok: boolean, known: boolean, message?: string }>}
 */
export async function checkHostMemoryHeadroom(memoryMb, deps = {}) {
  const redis = (deps.getRedis ?? getWorkerRedis)();
  const now = deps.now?.() ?? Date.now();
  if (!redis || redis.status !== 'ready') {
    return { ok: true, known: false };
  }
  let snapshot;
  try {
    const raw = await redis.get(MONITORING_SNAPSHOT_KEY);
    snapshot = raw ? JSON.parse(raw) : null;
  } catch (error) {
    logger.warn('Lifecycle capacity: snapshot unreadable', { error: error.message });
    return { ok: true, known: false };
  }
  if (
    snapshot?.schema !== MONITORING_SNAPSHOT_SCHEMA ||
    !snapshot.collectedAt ||
    now - new Date(snapshot.collectedAt).getTime() > SNAPSHOT_MAX_AGE_MS
  ) {
    return { ok: true, known: false };
  }
  const value = (key) => snapshot.metrics?.find((metric) => metric.key === key)?.value ?? null;
  const total = value('host.memory.total');
  const available = value('host.memory.available');
  if (total === null || available === null) {
    return { ok: true, known: false };
  }
  const reserveBytes = Math.round(
    (total * MONITORING_POLICY_DEFAULTS.capacity.memoryReservePercent) / 100,
  );
  const neededBytes = memoryMb * 1024 * 1024;
  if (available - reserveBytes >= neededBytes) {
    return { ok: true, known: true };
  }
  return {
    ok: false,
    known: true,
    message:
      'The host does not have enough free memory to start this app right now. It stays paused; try again later.',
  };
}
