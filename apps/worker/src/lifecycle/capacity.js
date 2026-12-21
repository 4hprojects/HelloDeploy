import {
  Deployment,
  PlatformSetting,
  Project,
  mongoose,
  resolveUserQuota,
} from '@hellodeploy/database';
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

// Counting and reserving must not interleave between two resumes of the same
// owner, or both can see a free slot. A short per-owner lock serializes them;
// it expires on its own if a worker dies while holding it.
const CAPACITY_LOCK_PREFIX = 'lifecycle-capacity-lock:';
const CAPACITY_LOCK_TTL_MS = 30 * 1000;
const CAPACITY_LOCK_ATTEMPTS = 40;
const CAPACITY_LOCK_RETRY_MS = 50;

/**
 * Claim one of the owner's running-app slots for a resume. The count of
 * running apps and other live reservations, and this project's reservation,
 * happen under the owner's capacity lock, so of two resumes racing for the
 * last slot exactly one gets it.
 *
 * @returns {Promise<{ ok: true } | { ok: false, message: string }>}
 */
export async function reserveRunningAppSlot(project, now = new Date()) {
  const decision = await withOwnerCapacityLock(project.ownerId, () =>
    claimSlotLocked(project, now),
  );
  return (
    decision ?? {
      ok: false,
      message: 'Another resume for this owner is being checked. Try again in a moment.',
    }
  );
}

async function claimSlotLocked(project, now) {
  const [quota, ownedProjects] = await Promise.all([
    resolveUserQuota(project.ownerId),
    Project.find({
      ownerId: project.ownerId,
      status: { $ne: ProjectStatus.ARCHIVED },
      _id: { $ne: project._id },
    })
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
  const otherReservations = ownedProjects.filter(
    (owned) =>
      !runningIds.has(String(owned._id)) &&
      owned.lifecycle?.capacityReservedAt &&
      new Date(owned.lifecycle.capacityReservedAt).getTime() >= freshAfter,
  ).length;

  if (runningIds.size + otherReservations + 1 > quota.maxRunningApps) {
    return {
      ok: false,
      message: `The project owner already has ${runningIds.size} of ${quota.maxRunningApps} running apps. Pause or delete another app, then resume again.`,
    };
  }
  await Project.updateOne({ _id: project._id }, { $set: { 'lifecycle.capacityReservedAt': now } });
  return { ok: true };
}

/** Run `fn` holding the owner's capacity lock; null when it stays busy. */
async function withOwnerCapacityLock(ownerId, fn) {
  const key = `${CAPACITY_LOCK_PREFIX}${ownerId}`;
  const token = new mongoose.Types.ObjectId().toString();
  let acquired = false;
  for (let attempt = 0; attempt < CAPACITY_LOCK_ATTEMPTS && !acquired; attempt += 1) {
    const nowMs = Date.now();
    try {
      // Matches a free or expired lock; when it is held, the upsert collides
      // on the unique key and this attempt waits.
      const lock = await PlatformSetting.findOneAndUpdate(
        { key, $or: [{ value: null }, { 'value.expiresAt': { $lt: new Date(nowMs) } }] },
        { $set: { value: { token, expiresAt: new Date(nowMs + CAPACITY_LOCK_TTL_MS) } } },
        { upsert: true, returnDocument: 'after' },
      ).lean();
      acquired = lock?.value?.token === token;
    } catch (error) {
      if (error?.code !== 11000) {
        throw error;
      }
    }
    if (!acquired) {
      await new Promise((resolve) => setTimeout(resolve, CAPACITY_LOCK_RETRY_MS));
    }
  }
  if (!acquired) {
    return null;
  }
  try {
    return await fn();
  } finally {
    await PlatformSetting.deleteOne({ key, 'value.token': token }).catch((error) =>
      logger.warn('Lifecycle capacity: lock release failed; it expires on its own', {
        error: error.message,
      }),
    );
  }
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
