import { PlatformSetting } from './models/platform-setting.model.js';

/** PlatformSetting key for the platform-wide freeze on hosted-project deployments. */
export const PLATFORM_DEPLOYMENT_FREEZE_KEY = 'deploymentFreeze';

/**
 * The platform deployment freeze as stored. A read failure throws: callers on
 * the admission path must fail closed rather than treat "unknown" as unfrozen.
 *
 * @returns {Promise<{ enabled: boolean, reason: string|null, at: Date|null, updatedBy: unknown }>}
 */
export async function readPlatformDeploymentFreeze() {
  const setting = await PlatformSetting.findOne({ key: PLATFORM_DEPLOYMENT_FREEZE_KEY }).lean();
  return {
    enabled: Boolean(setting?.value?.enabled),
    reason: setting?.value?.reason ?? null,
    at: setting?.value?.at ? new Date(setting.value.at) : null,
    updatedBy: setting?.updatedBy ?? null,
  };
}
