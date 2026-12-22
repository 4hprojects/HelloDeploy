import {
  OBSERVABILITY_RANGES,
  PLATFORM_SCOPE_ID,
  UNKNOWN_SCOPE_ID,
  chartKey,
} from '@hellodeploy/contracts';
import { Project } from '@hellodeploy/database';
import { logger } from '@hellodeploy/observability';

import { getRedisConnection } from '../../queue/client.js';
import { buildLineChart } from './charts.js';
import { getMonitoringSnapshot } from './snapshot.service.js';

const OBJECT_ID = /^[0-9a-f]{24}$/;
const SPECIAL_SCOPES = {
  [PLATFORM_SCOPE_ID]: 'HelloDeploy platform',
  [UNKNOWN_SCOPE_ID]: 'Unattributed traffic',
};

export class TrafficScopeError extends Error {
  constructor(message) {
    super(message);
    this.code = 'INVALID_TRAFFIC_SCOPE';
  }
}

/** Throws TrafficScopeError unless the scope is a project id or a known special scope. */
export function parseTrafficScope(scopeId, range) {
  if (!(OBJECT_ID.test(scopeId) || Object.hasOwn(SPECIAL_SCOPES, scopeId))) {
    throw new TrafficScopeError('Unknown traffic scope.');
  }
  if (!Object.hasOwn(OBSERVABILITY_RANGES, range)) {
    throw new TrafficScopeError('Choose one of the listed ranges.');
  }
  return { scopeId, range };
}

/**
 * History for one traffic scope, read from the chart series the worker
 * materializes into Redis. The web process never opens the SQLite file; a
 * series that is not there yet is reported as unavailable, not empty.
 */
export async function getTrafficHistory(
  { scopeId, range },
  {
    redis = getRedisConnection(),
    now = Date.now(),
    findProject = defaultFindProject,
    readSnapshot = getMonitoringSnapshot,
  } = {},
) {
  const spec = OBSERVABILITY_RANGES[range];
  const [traffic, resources, project] = await Promise.all([
    readSeries(redis, chartKey('traffic', scopeId, range)),
    OBJECT_ID.test(scopeId)
      ? readSeries(redis, chartKey('resource-project', scopeId, range))
      : Promise.resolve(null),
    OBJECT_ID.test(scopeId) ? findSlug(scopeId, readSnapshot, findProject) : Promise.resolve(null),
  ]);
  const label = SPECIAL_SCOPES[scopeId] ?? project ?? 'Archived or removed project';
  const end = now;
  const start = end - spec.seconds * 1000;
  const chart = (series, points, stepSeconds) =>
    points ? buildLineChart(points, { start, end, stepSeconds, series }) : null;
  const trafficPoints = traffic?.points ?? null;
  const stepSeconds = traffic?.pointSeconds ?? 60;
  const resourcePoints = (metric) =>
    resources?.metrics?.[metric]?.map((p) => ({ t: p.t, avg: p.avg, max: p.max })) ?? null;
  return {
    scopeId,
    label,
    range,
    ranges: Object.keys(OBSERVABILITY_RANGES),
    resolution: spec.resolution,
    generatedAt: traffic?.generatedAt ?? null,
    available: Boolean(traffic),
    reason: traffic
      ? null
      : 'No history yet for this range: long-term history is off, or the worker has not materialized it',
    gapCount: trafficPoints?.filter((p) => p.gap).length ?? 0,
    charts: traffic
      ? {
          rate: chart(
            [
              { key: 'rps', label: 'Requests/s', unit: 'req/s' },
              { key: 'peakRps', label: 'Peak second', unit: 'req/s' },
            ],
            trafficPoints,
            stepSeconds,
          ),
          latency: chart(
            [
              { key: 'p95Ms', label: 'p95', unit: 'ms' },
              { key: 'avgMs', label: 'Average', unit: 'ms' },
            ],
            trafficPoints,
            stepSeconds,
          ),
          errors: chart(
            [
              { key: 'error5xxPercent', label: '5xx', unit: '%' },
              { key: 'error4xxPercent', label: '4xx', unit: '%' },
            ],
            trafficPoints,
            stepSeconds,
          ),
          visitors: chart(
            [{ key: 'visitorsPeak', label: 'Active visitors (peak of 5-min window)', unit: '' }],
            trafficPoints,
            stepSeconds,
          ),
          bandwidth: chart(
            [{ key: 'bytesOutPerSecond', label: 'Out', unit: 'bytes/s' }],
            trafficPoints,
            stepSeconds,
          ),
        }
      : null,
    resourceCharts: resources
      ? {
          cpu: chart(
            [
              { key: 'avg', label: 'Average', unit: '%' },
              { key: 'max', label: 'Peak', unit: '%' },
            ],
            resourcePoints('cpu.percentOfHost'),
            resources.pointSeconds,
          ),
          memory: chart(
            [
              { key: 'avg', label: 'Average', unit: 'bytes' },
              { key: 'max', label: 'Peak', unit: 'bytes' },
            ],
            resourcePoints('memory.bytes'),
            resources.pointSeconds,
          ),
        }
      : null,
  };
}

async function readSeries(redis, key) {
  if (!redis || redis.status !== 'ready') {
    return null;
  }
  try {
    const raw = await redis.get(key);
    return raw ? JSON.parse(raw) : null;
  } catch (error) {
    logger.warn('Overview: traffic history read failed', { error: error.message });
    return null;
  }
}

/** Slug from the shared snapshot when the project is live, else from the database. */
async function findSlug(id, readSnapshot, findProject) {
  const state = await readSnapshot().catch(() => null);
  const live = state?.snapshot?.apps?.find((app) => app.projectId === id);
  if (live) {
    return live.slug;
  }
  return (await findProject(id).catch(() => null))?.slug ?? null;
}

function defaultFindProject(id) {
  return Project.findById(id).select('slug').lean();
}
