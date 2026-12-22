import { createChartCache } from './chart-cache.js';
import { createResourceSampler } from './resource-sampler.js';

const MAINTENANCE_MS = 60_000;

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
      lastMaintenance = { at: new Date(lastMaintenanceMs).toISOString(), rolled, purged, charted };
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
