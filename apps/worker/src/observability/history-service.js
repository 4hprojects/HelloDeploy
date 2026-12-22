import { MAX_PUBLISHED_REPORTS, OBS_REPORTS_KEY } from '@hellodeploy/contracts';

import { createChartCache } from './chart-cache.js';
import { createResourceSampler } from './resource-sampler.js';

const MAINTENANCE_MS = 60_000;
const REPORTS_TTL_SECONDS = 7200;
const DAY_MS = 86_400_000;
const FORECAST_WINDOW_DAYS = 30;
const FORECAST_MIN_DAYS = 7;
const DISK_METRIC = 'host.disk.root.usedPercent';

/**
 * Feeds the SQLite history from the two collection paths (closed traffic
 * minutes and collector snapshots) and runs rollup, retention purge and chart
 * materialization at most once a minute. Every step fails on its own and is
 * reported in `status()`; none can reach a request or a deployment.
 */
export function createHistoryService({ store, redis, logger, nowMs = () => Date.now() }) {
  const sampler = createResourceSampler();
  const charts = createChartCache({ store, redis, logger, nowMs });
  let lastMaintenanceMs = 0;
  let lastMaintenance = null;

  // The web process never opens the SQLite file (D17): report summaries
  // reach the capacity panel through this bounded Redis copy.
  async function publishReports() {
    if (redis.status !== undefined && redis.status !== 'ready') {
      return null;
    }
    try {
      const reports = store.listReports(MAX_PUBLISHED_REPORTS);
      const now = nowMs();
      const days = store
        .readResources('host', 'host', 'day', now - FORECAST_WINDOW_DAYS * DAY_MS, now)
        .filter((row) => row.metric === DISK_METRIC && row.avg !== null);
      const payload = {
        publishedAt: new Date(now).toISOString(),
        reports,
        diskForecast: forecastDisk(days),
      };
      await redis.set(OBS_REPORTS_KEY, JSON.stringify(payload), 'EX', REPORTS_TTL_SECONDS);
      return reports.length;
    } catch (error) {
      logger?.warn('Observability: report publish failed', { error: error.message });
      return null;
    }
  }

  return {
    async recordTrafficMinutes(closed, visitorsAt) {
      await store.writeTrafficMinutes(closed, visitorsAt);
    },

    async recordSnapshot(snapshot, policy) {
      const rows = sampler.record(snapshot);
      if (rows.length > 0) {
        await store.writeResourceMinutes(rows);
      }
      if (nowMs() - lastMaintenanceMs < MAINTENANCE_MS) {
        return;
      }
      lastMaintenanceMs = nowMs();
      const rolled = store.rollup();
      const purged = store.purge(policy.observability.retention);
      const charted = await charts.refresh();
      const reports = await publishReports();
      lastMaintenance = {
        at: new Date(lastMaintenanceMs).toISOString(),
        rolled,
        purged,
        charted,
        reports,
      };
    },

    status() {
      const { lastWriteMs, lastError, isDiskGuarded, skippedWrites } = store.status;
      return {
        enabled: true,
        sizeBytes: store.sizeBytes(),
        lastWriteAt: lastWriteMs ? new Date(lastWriteMs).toISOString() : null,
        lastError,
        diskGuarded: isDiskGuarded,
        skippedWrites,
        lastMaintenance,
      };
    },
  };
}

/**
 * Root disk growth from daily averages (least squares). A forecast is given
 * only with at least a week of days and a positive trend; otherwise the
 * reason is returned instead of a number.
 */
export function forecastDisk(days) {
  if (days.length < FORECAST_MIN_DAYS) {
    return {
      available: false,
      reason: `Needs ${FORECAST_MIN_DAYS} days of history (${days.length} so far)`,
    };
  }
  const xs = days.map((d) => d.startMs / DAY_MS);
  const ys = days.map((d) => d.avg);
  const meanX = xs.reduce((a, b) => a + b, 0) / xs.length;
  const meanY = ys.reduce((a, b) => a + b, 0) / ys.length;
  let num = 0;
  let den = 0;
  xs.forEach((x, i) => {
    num += (x - meanX) * (ys[i] - meanY);
    den += (x - meanX) ** 2;
  });
  const growthPercentPerDay = den > 0 ? num / den : 0;
  const latest = ys.at(-1);
  if (growthPercentPerDay <= 0) {
    return { available: false, reason: 'Disk use is not growing', days: days.length, latest };
  }
  return {
    available: true,
    days: days.length,
    latest,
    growthPercentPerDay: Math.round(growthPercentPerDay * 1000) / 1000,
    daysUntilFull: Math.floor((100 - latest) / growthPercentPerDay),
  };
}
