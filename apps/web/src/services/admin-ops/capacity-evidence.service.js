import {
  CAPACITY_PLANNING_RESERVE_PERCENT,
  CAPACITY_STAGES,
  OBS_REPORTS_KEY,
  PerformanceProfile,
  PerformanceResult,
  sanitizePerformanceReport,
} from '@hellodeploy/contracts';
import { logger } from '@hellodeploy/observability';

import { getRedisConnection } from '../../queue/client.js';

// A linear estimate past this multiple of the measured rate is not shown:
// saturation is nonlinear, so the next measured stage has to decide.
const MAX_EXTRAPOLATION = 2;
const RECENT_REPORTS = 10;

/**
 * Performance reports the worker published from its history store. Each one
 * is sanitized again on read, so a malformed or tampered entry is dropped
 * rather than rendered.
 */
export async function getPerformanceReports({ redis = getRedisConnection() } = {}) {
  if (!redis || redis.status !== 'ready') {
    return { available: false, reason: 'Redis is not reachable from the web process', reports: [] };
  }
  try {
    const raw = await redis.get(OBS_REPORTS_KEY);
    if (!raw) {
      return {
        available: false,
        reason: 'No report list published (history off or warming up)',
        reports: [],
      };
    }
    const parsed = JSON.parse(raw);
    const reports = (Array.isArray(parsed?.reports) ? parsed.reports : [])
      .map((entry) =>
        sanitizePerformanceReport({ ...entry, createdMs: Date.parse(entry?.createdAt) }),
      )
      .filter((result) => result.ok)
      .map((result) => result.report);
    return {
      available: true,
      publishedAt: parsed.publishedAt ?? null,
      reports,
      diskForecast: toDiskForecast(parsed.diskForecast),
    };
  } catch (error) {
    logger.warn('Overview: performance report read failed', { error: error.message });
    return { available: false, reason: 'The report list could not be read', reports: [] };
  }
}

/**
 * Capacity evidence from test reports, kept apart from live capacity.
 * A stage counts as verified only from a real (not synthetic, not
 * co-located) PASS whose lower stages also passed before it; nothing is
 * extrapolated into a verified figure. Virtual users are simulated clients,
 * never a count of real visitors.
 */
export function buildCapacityEvidence(reportState) {
  const reports = [...(reportState?.reports ?? [])].sort((a, b) => b.createdMs - a.createdMs);
  const isEvidence = (r) => !r.summary.synthetic && !r.summary.colocated;

  let gateMs = 0;
  let verified = null;
  let isBelowVerified = true;
  const stages = CAPACITY_STAGES.map((stage) => {
    const latest = reports.find((r) => r.profile === stage.profile) ?? null;
    const latestEvidence =
      reports.find((r) => r.profile === stage.profile && isEvidence(r)) ?? null;
    // Gate: the pass must come after the pass of the stage below it.
    const gated =
      latestEvidence?.result === PerformanceResult.PASS &&
      latestEvidence.createdMs >= gateMs &&
      isBelowVerified;
    if (gated) {
      verified = { ...stage, report: latestEvidence };
      gateMs = latestEvidence.createdMs;
    }
    isBelowVerified = gated;
    return {
      ...stage,
      result: latestEvidence?.result ?? PerformanceResult.NOT_RUN,
      verified: gated,
      latest,
      outOfOrder: latestEvidence?.result === PerformanceResult.PASS && !gated,
    };
  });

  return {
    available: reportState?.available ?? false,
    reason: reportState?.reason ?? null,
    publishedAt: reportState?.publishedAt ?? null,
    stages,
    verified,
    nextTest: nextTest(stages),
    estimate: verified ? illustrativeEstimate(verified.report) : null,
    regression: regressionDelta(reports.filter(isEvidence)),
    recent: reports.slice(0, RECENT_REPORTS),
    syntheticCount: reports.filter((r) => r.summary.synthetic).length,
    diskForecast: reportState?.diskForecast ?? null,
  };
}

/** Keeps only the numeric forecast fields, so nothing else from Redis reaches the page. */
function toDiskForecast(raw) {
  const isNumber = (v) => typeof v === 'number' && Number.isFinite(v);
  if (raw?.available === true && isNumber(raw.growthPercentPerDay) && isNumber(raw.daysUntilFull)) {
    return {
      available: true,
      growthPercentPerDay: raw.growthPercentPerDay,
      daysUntilFull: raw.daysUntilFull,
      days: isNumber(raw.days) ? raw.days : null,
    };
  }
  return {
    available: false,
    reason:
      typeof raw?.reason === 'string' ? raw.reason.slice(0, 120) : 'No disk history published',
  };
}

function nextTest(stages) {
  const failed = stages.find((s) =>
    [PerformanceResult.FAIL, PerformanceResult.ABORTED].includes(s.result),
  );
  if (failed && !failed.verified) {
    return `Find and fix the bottleneck, then repeat the ${failed.vus} VU stage.`;
  }
  const pending = stages.find((s) => !s.verified);
  if (pending) {
    return `Run the ${pending.vus} VU stage on the isolated staging target.`;
  }
  return 'Run the regression profile against the 500 VU baseline after each significant change.';
}

/**
 * Throughput the tested environment could carry before the planning
 * reserve, from measured per-request increments over the idle baseline.
 * Illustrative only: it applies to the tested hardware, not production.
 */
function illustrativeEstimate(report) {
  const { rps } = report.summary.metrics;
  const r = report.summary.resources;
  const budget = 100 - CAPACITY_PLANNING_RESERVE_PERCENT;
  const inputs = {
    reservePercent: CAPACITY_PLANNING_RESERVE_PERCENT,
    measuredRps: rps,
    environment: report.environment,
    hardware: report.summary.hardware,
  };
  const limits = [];

  if (typeof r.baselineCpuPercent === 'number' && typeof r.peakCpuPercent === 'number') {
    const perRps = (r.peakCpuPercent - r.baselineCpuPercent) / rps;
    if (perRps > 0) {
      limits.push({ resource: 'CPU', rps: (budget - r.baselineCpuPercent) / perRps });
    }
  }
  if (
    r.memoryTotalBytes > 0 &&
    typeof r.baselineMemoryBytes === 'number' &&
    typeof r.peakMemoryBytes === 'number'
  ) {
    const perRps = (r.peakMemoryBytes - r.baselineMemoryBytes) / rps;
    if (perRps > 0) {
      const usable = (r.memoryTotalBytes * budget) / 100 - r.baselineMemoryBytes;
      limits.push({ resource: 'memory', rps: usable / perRps });
    }
  }
  if (!(rps > 0) || limits.length === 0) {
    return {
      available: false,
      reason: 'The report has no baseline and peak resource figures',
      inputs,
    };
  }
  const binding = limits.reduce((low, next) => (next.rps < low.rps ? next : low));
  if (binding.rps <= rps) {
    return {
      available: false,
      reason: `The measured load already used the planning budget (${binding.resource})`,
      inputs,
    };
  }
  if (binding.rps > rps * MAX_EXTRAPOLATION) {
    return {
      available: false,
      reason: `A linear estimate would exceed ${MAX_EXTRAPOLATION}× the measured rate; measure the next stage instead`,
      inputs,
    };
  }
  return {
    available: true,
    rps: Math.floor(binding.rps),
    bindingResource: binding.resource,
    inputs,
  };
}

/** Latest regression run against the previous comparable one (same environment and workload). */
function regressionDelta(evidence) {
  const runs = evidence.filter((r) => r.profile === PerformanceProfile.REGRESSION);
  const [latest] = runs;
  if (!latest) {
    return null;
  }
  const baseline = runs.find(
    (r) =>
      r !== latest &&
      r.result === PerformanceResult.PASS &&
      r.environment === latest.environment &&
      r.summary.workload.vus === latest.summary.workload.vus &&
      r.summary.workload.durationSeconds === latest.summary.workload.durationSeconds,
  );
  if (!baseline) {
    return { latest, baseline: null };
  }
  const m = latest.summary.metrics;
  const b = baseline.summary.metrics;
  return {
    latest,
    baseline,
    p95DeltaPercent: b.p95Ms > 0 ? Math.round(((m.p95Ms - b.p95Ms) / b.p95Ms) * 1000) / 10 : null,
    rpsDeltaPercent: b.rps > 0 ? Math.round(((m.rps - b.rps) / b.rps) * 1000) / 10 : null,
    errorRateDelta: Math.round((m.errorRate - b.errorRate) * 10000) / 10000,
  };
}
