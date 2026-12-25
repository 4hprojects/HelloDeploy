/**
 * Runtime size presets an owner can request for a project, and the request
 * lifecycle. An approved request becomes a PROJECT quota override.
 *
 * @module @hellodeploy/contracts/resources
 */

export const RESOURCE_PRESETS = Object.freeze([
  Object.freeze({ key: 'SMALL', label: 'Small', memoryMb: 256, cpuCores: 0.25 }),
  Object.freeze({ key: 'MEDIUM', label: 'Medium', memoryMb: 512, cpuCores: 0.5 }),
  Object.freeze({ key: 'LARGE', label: 'Large', memoryMb: 1024, cpuCores: 1 }),
  Object.freeze({ key: 'XL', label: 'Extra large', memoryMb: 2048, cpuCores: 2 }),
]);

export const ResourceRequestStatus = Object.freeze({
  PENDING: 'PENDING',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  CANCELLED: 'CANCELLED',
});

export const RESOURCE_REQUEST_REASON_MAX_LENGTH = 500;

/**
 * Presets an owner may request: larger than the current size in memory or
 * CPU, never smaller in either, and within the operator's quota ceilings.
 *
 * @param {{ memoryMb: number, cpuCores: number }} current
 * @param {{ memoryMb: number, cpuCores: number }} ceiling
 */
export function getRequestableResourcePresets(current, ceiling) {
  return RESOURCE_PRESETS.filter(
    (preset) =>
      preset.memoryMb <= ceiling.memoryMb &&
      preset.cpuCores <= ceiling.cpuCores &&
      preset.memoryMb >= current.memoryMb &&
      preset.cpuCores >= current.cpuCores &&
      (preset.memoryMb > current.memoryMb || preset.cpuCores > current.cpuCores),
  );
}
