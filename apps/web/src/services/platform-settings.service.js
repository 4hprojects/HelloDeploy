import {
  PlatformSetting,
  PLATFORM_DEPLOYMENT_FREEZE_KEY,
  readPlatformDeploymentFreeze,
} from '@hellodeploy/database';
import { AuditOutcome, sanitizeLifecycleReason } from '@hellodeploy/contracts';
import { writeAuditEvent } from '@hellodeploy/observability';

export const MAINTENANCE_MODE_KEY = 'maintenanceMode';

// Read on every request via middleware — cache briefly so a burst of traffic
// doesn't hit Mongo per-request. setMaintenanceMode() updates the cache
// immediately so an admin's own toggle is never delayed by it.
const MAINTENANCE_CACHE_TTL_MS = 5_000;
let cachedMaintenance = null;
let cachedAt = 0;

export async function getMaintenanceMode() {
  if (cachedMaintenance && Date.now() - cachedAt < MAINTENANCE_CACHE_TTL_MS) {
    return cachedMaintenance;
  }

  const setting = await PlatformSetting.findOne({ key: MAINTENANCE_MODE_KEY }).lean();
  cachedMaintenance = {
    enabled: Boolean(setting?.value?.enabled),
    message: setting?.value?.message ?? null,
    updatedAt: setting?.updatedAt ?? null,
    updatedBy: setting?.updatedBy ?? null,
  };
  cachedAt = Date.now();
  return cachedMaintenance;
}

export async function setMaintenanceMode({
  enabled,
  message,
  adminId,
  adminRole,
  sourceIp,
  correlationId,
}) {
  const cleanMessage = message?.trim().slice(0, 300) || null;
  const setting = await PlatformSetting.findOneAndUpdate(
    { key: MAINTENANCE_MODE_KEY },
    {
      $set: {
        value: {
          enabled: Boolean(enabled),
          message: cleanMessage,
        },
        updatedBy: adminId,
      },
    },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  ).lean();

  await writeAuditEvent({
    action: enabled ? 'admin.maintenance_enabled' : 'admin.maintenance_disabled',
    outcome: AuditOutcome.SUCCESS,
    actorId: adminId,
    actorRole: adminRole,
    targetType: 'platform_setting',
    targetId: MAINTENANCE_MODE_KEY,
    sourceIp,
    correlationId,
    metadata: { enabled: Boolean(enabled), hasMessage: Boolean(cleanMessage) },
  });

  cachedMaintenance = {
    enabled: Boolean(setting.value?.enabled),
    message: setting.value?.message ?? null,
    updatedAt: setting.updatedAt,
    updatedBy: setting.updatedBy,
  };
  cachedAt = Date.now();

  return {
    success: true,
    maintenance: cachedMaintenance,
  };
}

// ─── Platform deployment freeze ───────────────────────────────────────────────
// Blocks new hosted-project deployments platform-wide. Project freezes, pauses
// and running apps are untouched; the control plane's own releases are not
// deployed through HelloDeploy, so they are out of its reach by construction.

const FREEZE_CACHE_TTL_MS = 5_000;
let cachedFreeze = null;
let cachedFreezeAt = 0;

export async function getPlatformDeploymentFreeze() {
  if (cachedFreeze && Date.now() - cachedFreezeAt < FREEZE_CACHE_TTL_MS) {
    return cachedFreeze;
  }
  cachedFreeze = await readPlatformDeploymentFreeze();
  cachedFreezeAt = Date.now();
  return cachedFreeze;
}

export async function setPlatformDeploymentFreeze({
  enabled,
  reason,
  adminId,
  adminRole,
  sourceIp,
  correlationId,
}) {
  const cleanReason = enabled ? sanitizeLifecycleReason(reason) : null;
  const before = await readPlatformDeploymentFreeze();
  if (before.enabled === Boolean(enabled)) {
    return {
      success: false,
      error: enabled
        ? 'Platform deployments are already frozen.'
        : 'Platform deployments are not frozen.',
    };
  }
  await PlatformSetting.findOneAndUpdate(
    { key: PLATFORM_DEPLOYMENT_FREEZE_KEY },
    {
      $set: {
        value: { enabled: Boolean(enabled), reason: cleanReason, at: new Date() },
        updatedBy: adminId,
      },
    },
    { upsert: true, setDefaultsOnInsert: true },
  );
  cachedFreeze = null;

  await writeAuditEvent({
    action: enabled ? 'admin.platform_deployments_frozen' : 'admin.platform_deployments_unfrozen',
    outcome: AuditOutcome.SUCCESS,
    actorId: adminId,
    actorRole: adminRole,
    targetType: 'platform_setting',
    targetId: PLATFORM_DEPLOYMENT_FREEZE_KEY,
    sourceIp,
    correlationId,
    metadata: { enabled: Boolean(enabled), reason: cleanReason },
  });

  return { success: true, freeze: await getPlatformDeploymentFreeze() };
}

/** Test seam: forget the cached freeze so the next read hits the database. */
export function resetPlatformDeploymentFreezeCache() {
  cachedFreeze = null;
  cachedFreezeAt = 0;
}
