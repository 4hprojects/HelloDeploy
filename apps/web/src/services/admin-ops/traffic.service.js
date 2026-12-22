import { MetricFreshness, PLATFORM_SCOPE_ID, UNKNOWN_SCOPE_ID } from '@hellodeploy/contracts';

const SCOPE_LABEL = {
  [PLATFORM_SCOPE_ID]: 'HelloDeploy platform',
  [UNKNOWN_SCOPE_ID]: 'Unattributed (no registered route)',
};

/**
 * Traffic panel view model from the snapshot's `traffic` section. Requests are
 * counted at nginx, so Cloudflare cache hits are not included; visitor counts
 * are five-minute estimates, not logged-in users or concurrent requests.
 * Distinct visitors are never summed across projects.
 */
export function buildTraffic(snapshotState, preferences) {
  const snapshot = snapshotState.snapshot;
  const traffic = snapshot?.traffic;
  if (!traffic) {
    return {
      available: false,
      reason: snapshotState.reason ?? 'The collector has not reported traffic',
    };
  }
  if (!traffic.enabled) {
    return { available: false, reason: traffic.reason ?? 'Traffic telemetry is off' };
  }
  const stale = snapshotState.freshness === MetricFreshness.STALE;
  const names = new Map((snapshot.apps ?? []).map((app) => [app.projectId, app.slug]));
  const resources = new Map((snapshot.apps ?? []).map((app) => [app.projectId, app]));
  const rows = (traffic.scopes ?? [])
    .map((scope) => {
      const app = resources.get(scope.scopeId);
      const last = scope.lastMinute;
      const window = scope.window5m;
      return {
        scopeId: scope.scopeId,
        label:
          names.get(scope.scopeId) ?? SCOPE_LABEL[scope.scopeId] ?? 'Archived or removed project',
        isProject: !SCOPE_LABEL[scope.scopeId],
        href: `/admin/overview/traffic/${encodeURIComponent(scope.scopeId)}`,
        rps: last.rps,
        peakRps: last.peakRps,
        requests5m: window.requests,
        visitors: scope.visitors?.visitors ?? null,
        visitorsQuality: scope.visitors?.quality ?? 'unavailable',
        visitorsReason: scope.visitors?.reason ?? null,
        p95Ms: window.p95Ms,
        error5xxPercent: window.error5xxPercent,
        error4xxPercent: window.error4xxPercent,
        bytesOutPerSecond: last.bytesOutPerSecond,
        cpuPercentOfHost: app?.cpuPercentOfHost ?? null,
        memoryBytes: app?.memoryBytes ?? null,
        quality: last.quality,
      };
    })
    .sort((a, b) => b.requests5m - a.requests5m || a.label.localeCompare(b.label));
  const totalRequests5m = rows.reduce((sum, row) => sum + row.requests5m, 0);
  const coverage = traffic.coverage ?? {};
  const dropped =
    (coverage.malformed ?? 0) +
    (coverage.oversize ?? 0) +
    (coverage.rateLimited ?? 0) +
    (coverage.foreign ?? 0) +
    Object.values(coverage.rejected ?? {}).reduce((sum, n) => sum + n, 0);
  return {
    available: true,
    stale,
    listening: traffic.listening,
    paused: traffic.paused,
    latestMinute: traffic.latestMinute,
    totalRequests5m,
    totalRps: traffic.latestMinute?.coveredSeconds
      ? Math.round(rows.reduce((sum, row) => sum + (row.rps ?? 0), 0) * 1000) / 1000
      : null,
    dropped,
    hostUdpReceiveErrors: coverage.hostUdpReceiveErrors ?? 0,
    late: coverage.late ?? 0,
    liveStoreOk: coverage.liveStore !== false,
    total: rows.length,
    rows: rows.slice(0, preferences?.tableRows ?? 25),
  };
}
