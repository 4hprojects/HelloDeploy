import { ContainerRole } from '@hellodeploy/contracts';

const MINUTE_MS = 60_000;
const HOST_METRICS = Object.freeze([
  'host.cpu.utilization',
  'host.memory.usedPercent',
  'host.swap.usedPercent',
  'host.disk.root.usedPercent',
  'host.network.rx',
  'host.network.tx',
  'host.load.1m',
]);

/**
 * Turns collector snapshots into per-minute gauge summaries (count, sum, min,
 * max) for the host and each project. A reading the collector could not take
 * is skipped, never recorded as zero.
 *
 * Project network is derived from the active container's cumulative byte
 * counters; a counter that goes backwards or a container that changed (a new
 * release) starts a new baseline instead of producing a negative rate.
 */
export function createResourceSampler() {
  let minute = null;
  let gauges = new Map();
  const previousNet = new Map();

  function add(scope, scopeId, metric, value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return;
    }
    const key = `${scope}\u0000${scopeId}\u0000${metric}`;
    const gauge = gauges.get(key) ?? {
      scope,
      scopeId,
      metric,
      count: 0,
      sum: 0,
      min: value,
      max: value,
    };
    gauge.count += 1;
    gauge.sum += value;
    gauge.min = Math.min(gauge.min, value);
    gauge.max = Math.max(gauge.max, value);
    gauges.set(key, gauge);
  }

  function projectNetRates(snapshot, atMs) {
    for (const container of snapshot.containers ?? []) {
      if (container.role !== ContainerRole.ACTIVE || !container.projectId || !container.id) {
        continue;
      }
      const previous = previousNet.get(container.projectId);
      const current = {
        id: container.id,
        rx: container.netRxBytes,
        tx: container.netTxBytes,
        atMs,
      };
      previousNet.set(container.projectId, current);
      if (
        !previous ||
        previous.id !== current.id ||
        typeof current.rx !== 'number' ||
        typeof previous.rx !== 'number' ||
        current.rx < previous.rx ||
        current.tx < previous.tx
      ) {
        continue;
      }
      const seconds = (atMs - previous.atMs) / 1000;
      if (seconds <= 0) {
        continue;
      }
      add('project', container.projectId, 'net.rx', (current.rx - previous.rx) / seconds);
      add('project', container.projectId, 'net.tx', (current.tx - previous.tx) / seconds);
    }
  }

  return {
    /** Feed one snapshot; returns the previous minute's rows when a new minute starts. */
    record(snapshot) {
      const atMs = new Date(snapshot.collectedAt).getTime();
      const snapshotMinute = Math.floor(atMs / MINUTE_MS) * MINUTE_MS;
      let closed = [];
      if (minute !== null && snapshotMinute !== minute) {
        closed = [...gauges.values()].map((g) => ({ ...g, startMs: minute }));
        gauges = new Map();
      }
      minute = snapshotMinute;
      for (const key of HOST_METRICS) {
        add('host', 'host', key, snapshot.metrics?.find((m) => m.key === key)?.value);
      }
      for (const app of snapshot.apps ?? []) {
        add('project', app.projectId, 'cpu.percentOfHost', app.cpuPercentOfHost);
        add('project', app.projectId, 'memory.bytes', app.memoryBytes);
      }
      projectNetRates(snapshot, atMs);
      return closed;
    },
  };
}
