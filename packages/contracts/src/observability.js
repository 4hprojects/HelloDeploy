/**
 * Observability contract for per-project traffic: the telemetry record nginx
 * sends, Redis key names, the latency histogram, history retention and the
 * traffic alert thresholds. Shared by the worker (writer) and the web
 * process (reader). Pure: no I/O.
 *
 * Privacy: a telemetry record carries the visitor's address and user agent
 * only long enough for the worker to derive an ephemeral visitor token.
 * Neither value is part of any parsed event, stored record or report.
 */

export const OBSERVABILITY_SCHEMA_VERSION = 1;
export const OBS_KEY_PREFIX = 'obs:v1';
export const OBS_REPORTS_KEY = `${OBS_KEY_PREFIX}:reports`;
export const ACTIVE_WINDOW_SECONDS = 300;
// The visitor set outlives its window so a quiet project reads 0, not unknown,
// until traffic has been absent for twice the window.
export const VISITOR_KEY_TTL_SECONDS = 600;
export const DEFAULT_VISITOR_CAP = 20_000;
export const DEFAULT_TRAFFIC_PORT = 5514;
// Scope ids that are not projects. `unknown` collects requests whose server
// name no registered route claims; it is never attributed to a project.
export const UNKNOWN_SCOPE_ID = 'unknown';
export const PLATFORM_SCOPE_ID = 'platform';
export const MAX_TELEMETRY_BYTES = 2048;

export const TrafficClass = Object.freeze({
  HUMAN: 'human',
  BOT: 'bot',
  UNKNOWN: 'unknown',
});

export const MetricQuality = Object.freeze({
  COMPLETE: 'complete',
  PARTIAL: 'partial',
  APPROXIMATE: 'approximate',
  UNAVAILABLE: 'unavailable',
});

/**
 * Upper bounds (ms) of the request-duration histogram; one more bucket holds
 * everything slower. Frozen per schema version: changing it needs a new
 * OBSERVABILITY_SCHEMA_VERSION so stored histograms are never merged across
 * different bounds.
 */
export const LATENCY_BOUNDS_MS = Object.freeze([
  10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000,
]);

export function visitorKey(scopeId) {
  return `${OBS_KEY_PREFIX}:visitors:${scopeId}`;
}

export function chartKey(scope, scopeId, range) {
  return `${OBS_KEY_PREFIX}:chart:${scope}:${scopeId}:${range}`;
}

/** Chart ranges for traffic and per-project history, with the tier serving each. */
export const OBSERVABILITY_RANGES = Object.freeze({
  '1h': Object.freeze({ seconds: 3600, resolution: 'minute' }),
  '24h': Object.freeze({ seconds: 86_400, resolution: 'minute' }),
  '7d': Object.freeze({ seconds: 604_800, resolution: 'hour' }),
  '30d': Object.freeze({ seconds: 2_592_000, resolution: 'hour' }),
  '90d': Object.freeze({ seconds: 7_776_000, resolution: 'day' }),
  '365d': Object.freeze({ seconds: 31_536_000, resolution: 'day' }),
});

export const MAX_CHART_POINTS = 1000;

export const RESOLUTION_MS = Object.freeze({
  minute: 60_000,
  hour: 3_600_000,
  day: 86_400_000,
});

/** An all-zero histogram with one slot per bound plus the overflow slot. */
export function emptyHistogram() {
  return new Array(LATENCY_BOUNDS_MS.length + 1).fill(0);
}

/** Index of the histogram slot that counts a request of `durationMs`. */
export function histogramSlot(durationMs) {
  const index = LATENCY_BOUNDS_MS.findIndex((bound) => durationMs <= bound);
  return index === -1 ? LATENCY_BOUNDS_MS.length : index;
}

export function mergeHistograms(target, source) {
  for (let i = 0; i < target.length; i += 1) {
    target[i] += source?.[i] ?? 0;
  }
  return target;
}

/**
 * Quantile estimate from a histogram, interpolated linearly inside the slot
 * that holds it. Requests in the overflow slot are reported at the last bound,
 * so the value reads as "at least". Returns null for an empty histogram.
 */
export function histogramQuantile(histogram, q) {
  const total = histogram.reduce((sum, count) => sum + count, 0);
  if (total === 0) {
    return null;
  }
  const rank = q * total;
  let seen = 0;
  for (let i = 0; i < histogram.length; i += 1) {
    if (histogram[i] === 0) {
      continue;
    }
    if (seen + histogram[i] >= rank) {
      if (i === LATENCY_BOUNDS_MS.length) {
        return LATENCY_BOUNDS_MS[i - 1];
      }
      const lower = i === 0 ? 0 : LATENCY_BOUNDS_MS[i - 1];
      const upper = LATENCY_BOUNDS_MS[i];
      return Math.round(lower + ((rank - seen) / histogram[i]) * (upper - lower));
    }
    seen += histogram[i];
  }
  return LATENCY_BOUNDS_MS[LATENCY_BOUNDS_MS.length - 1];
}

const HOSTNAME_PATTERN =
  /^(?=.{1,253}$)[a-z0-9_]([a-z0-9_-]{0,62})(\.[a-z0-9_]([a-z0-9-]{0,62}))*$/;
const NGINX_DECIMAL = /^\d{1,7}(\.\d{1,6})?$/;
const NGINX_INTEGER = /^\d{1,13}$/;
const NGINX_EPOCH = /^\d{9,11}\.\d{3}$/;
// nginx tries at most a handful of upstreams; anything longer is not a real record.
const MAX_UPSTREAM_CHARS = 128;

function readSeconds(raw) {
  if (typeof raw !== 'string' || !NGINX_DECIMAL.test(raw)) {
    return null;
  }
  return Number(raw);
}

/**
 * Upstream time as nginx logs it: "-" when no upstream answered, or a
 * comma/colon separated list when nginx tried several. The sum is the time
 * spent waiting on upstreams.
 */
function readUpstreamSeconds(raw) {
  if (typeof raw !== 'string' || raw === '' || raw === '-' || raw.length > MAX_UPSTREAM_CHARS) {
    return null;
  }
  const parts = raw.split(/[,:]/).map((part) => part.trim());
  let total = 0;
  for (const part of parts) {
    const value = readSeconds(part);
    if (value === null) {
      return null;
    }
    total += value;
  }
  return total;
}

function readCount(raw) {
  if (typeof raw !== 'string' || !NGINX_INTEGER.test(raw)) {
    return null;
  }
  return Number(raw);
}

/**
 * Validate one telemetry record (already JSON-decoded) from the nginx
 * `hd_telemetry` log format. Returns `{ ok: true, event, identity }` or
 * `{ ok: false, reason }`. `identity` holds the raw address and user agent
 * for the caller to hash and drop at once; it is deliberately kept out of
 * `event`.
 */
export function parseTelemetryRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return { ok: false, reason: 'not-an-object' };
  }
  const observedSeconds =
    typeof record.t === 'string' && NGINX_EPOCH.test(record.t) ? Number(record.t) : null;
  if (observedSeconds === null) {
    return { ok: false, reason: 'bad-time' };
  }
  const host = typeof record.host === 'string' ? record.host.toLowerCase() : '';
  if (!HOSTNAME_PATTERN.test(host)) {
    return { ok: false, reason: 'bad-host' };
  }
  const status = Number(record.status);
  if (!Number.isInteger(status) || status < 100 || status > 599) {
    return { ok: false, reason: 'bad-status' };
  }
  const requestSeconds = readSeconds(record.rt);
  if (requestSeconds === null || requestSeconds > 3600) {
    return { ok: false, reason: 'bad-duration' };
  }
  const bytesIn = readCount(record.bin);
  const bytesOut = readCount(record.bout);
  if (bytesIn === null || bytesOut === null) {
    return { ok: false, reason: 'bad-bytes' };
  }
  const address = typeof record.ip === 'string' && record.ip.length <= 64 ? record.ip : '';
  const userAgent = typeof record.ua === 'string' ? record.ua.slice(0, 512) : '';
  const upstreamSeconds = readUpstreamSeconds(record.urt);
  return {
    ok: true,
    event: {
      observedAtMs: Math.round(observedSeconds * 1000),
      host,
      status,
      durationMs: Math.round(requestSeconds * 1000),
      upstreamMs: upstreamSeconds === null ? null : Math.round(upstreamSeconds * 1000),
      bytesIn,
      bytesOut,
    },
    identity: { address, userAgent },
  };
}

// ─── Policy (stored inside the platform monitoring policy) ───────────────────

export const OBSERVABILITY_POLICY_LIMITS = Object.freeze({
  retention: Object.freeze({
    minuteDays: Object.freeze({ min: 1, max: 14 }),
    hourDays: Object.freeze({ min: 7, max: 180 }),
    dayDays: Object.freeze({ min: 30, max: 730 }),
    reportDays: Object.freeze({ min: 30, max: 730 }),
  }),
  errorPercent: Object.freeze({ min: 0.1, max: 100 }),
  latencyMs: Object.freeze({ min: 10, max: 60_000 }),
  minRequests: Object.freeze({ min: 1, max: 100_000 }),
  sustainSeconds: Object.freeze({ min: 0, max: 3600 }),
  visitorCap: Object.freeze({ min: 100, max: 200_000 }),
});

export const OBSERVABILITY_POLICY_DEFAULTS = Object.freeze({
  retention: Object.freeze({ minuteDays: 7, hourDays: 90, dayDays: 365, reportDays: 365 }),
  thresholds: Object.freeze({
    // Server errors as a percentage of the project's requests.
    errorRate: Object.freeze({ warning: 1, critical: 5, clear: 0.5, sustainSeconds: 300 }),
    // p95 request time at nginx, milliseconds.
    latencyP95: Object.freeze({ warning: 500, critical: 1000, clear: 400, sustainSeconds: 300 }),
    // Below this many requests in the evaluation window, rates are not judged.
    minRequests: 100,
  }),
  visitorCap: DEFAULT_VISITOR_CAP,
});

export const OBSERVABILITY_RETENTION_LABELS = Object.freeze({
  minuteDays: 'Per-minute traffic history (days)',
  hourDays: 'Hourly traffic history (days)',
  dayDays: 'Daily traffic history (days)',
  reportDays: 'Performance test reports (days)',
});

function clampNumber(value, { min, max }, fallback, { integer = true } = {}) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || (integer && !Number.isInteger(parsed))) {
    return fallback;
  }
  return parsed < min || parsed > max ? fallback : parsed;
}

function normalizeRule(stored, defaults, limit, integer) {
  const candidate = {
    warning: clampNumber(stored?.warning, limit, defaults.warning, { integer }),
    critical: clampNumber(stored?.critical, limit, defaults.critical, { integer }),
    clear: clampNumber(stored?.clear, limit, defaults.clear, { integer }),
    sustainSeconds: clampNumber(
      stored?.sustainSeconds,
      OBSERVABILITY_POLICY_LIMITS.sustainSeconds,
      defaults.sustainSeconds,
    ),
  };
  return candidate.clear < candidate.warning && candidate.warning < candidate.critical
    ? candidate
    : { ...defaults };
}

/** Stored observability policy → complete policy; invalid fields fall back to defaults. */
export function normalizeObservabilityPolicy(stored) {
  const source = stored && typeof stored === 'object' ? stored : {};
  const d = OBSERVABILITY_POLICY_DEFAULTS;
  const L = OBSERVABILITY_POLICY_LIMITS;
  const retention = {};
  for (const [key, limit] of Object.entries(L.retention)) {
    retention[key] = clampNumber(source.retention?.[key], limit, d.retention[key]);
  }
  if (!(retention.minuteDays <= retention.hourDays && retention.hourDays <= retention.dayDays)) {
    Object.assign(retention, d.retention);
  }
  return {
    retention,
    thresholds: {
      errorRate: normalizeRule(
        source.thresholds?.errorRate,
        d.thresholds.errorRate,
        L.errorPercent,
        false,
      ),
      latencyP95: normalizeRule(
        source.thresholds?.latencyP95,
        d.thresholds.latencyP95,
        L.latencyMs,
        true,
      ),
      minRequests: clampNumber(
        source.thresholds?.minRequests,
        L.minRequests,
        d.thresholds.minRequests,
      ),
    },
    visitorCap: clampNumber(source.visitorCap, L.visitorCap, d.visitorCap),
  };
}

function readField(errors, field, raw, limit, label, { integer = true } = {}) {
  const text = String(raw ?? '').trim();
  const value = Number(text);
  if (text === '' || !Number.isFinite(value) || (integer && !Number.isInteger(value))) {
    errors[field] = integer ? `${label} must be a whole number.` : `${label} must be a number.`;
    return null;
  }
  if (value < limit.min || value > limit.max) {
    errors[field] = `${label} must be between ${limit.min} and ${limit.max}.`;
    return null;
  }
  return value;
}

/**
 * Validate the observability part of the platform policy form. Fields use
 * flat names (`observability.retention.minuteDays`). A form that omits the
 * whole section keeps the current values. Shortening any retention needs
 * `observability.confirmShorterRetention`, because the purge that follows
 * deletes history.
 */
export function validateObservabilityPolicyInput(body, current) {
  const existing = normalizeObservabilityPolicy(current);
  const prefix = 'observability.';
  const hasSection = Object.keys(body ?? {}).some((key) => key.startsWith(prefix));
  if (!hasSection) {
    return { ok: true, value: existing };
  }
  const L = OBSERVABILITY_POLICY_LIMITS;
  const errors = {};
  const retention = {};
  for (const [key, limit] of Object.entries(L.retention)) {
    retention[key] = readField(
      errors,
      `${prefix}retention.${key}`,
      body[`${prefix}retention.${key}`],
      limit,
      OBSERVABILITY_RETENTION_LABELS[key],
    );
  }
  if (
    retention.minuteDays !== null &&
    retention.hourDays !== null &&
    retention.dayDays !== null &&
    !(retention.minuteDays <= retention.hourDays && retention.hourDays <= retention.dayDays)
  ) {
    errors[`${prefix}retention.hourDays`] =
      'Coarser traffic history must be kept at least as long as finer history.';
  }
  const shortened = Object.keys(L.retention).filter(
    (key) => retention[key] !== null && retention[key] < existing.retention[key],
  );
  const confirm = body[`${prefix}confirmShorterRetention`];
  if (shortened.length > 0 && !(confirm === 'on' || confirm === 'true' || confirm === true)) {
    errors[`${prefix}confirmShorterRetention`] =
      'Shorter retention deletes stored history. Tick the confirmation to apply it.';
  }

  const rule = (name, limit, label, integer) => {
    const field = (part) => `${prefix}thresholds.${name}.${part}`;
    const warning = readField(
      errors,
      field('warning'),
      body[field('warning')],
      limit,
      `${label} warning`,
      { integer },
    );
    const critical = readField(
      errors,
      field('critical'),
      body[field('critical')],
      limit,
      `${label} critical`,
      { integer },
    );
    const clear = readField(
      errors,
      field('clear'),
      body[field('clear')],
      limit,
      `${label} recovery`,
      { integer },
    );
    const sustainSeconds = readField(
      errors,
      field('sustainSeconds'),
      body[field('sustainSeconds')],
      L.sustainSeconds,
      `${label} duration`,
    );
    if (warning !== null && critical !== null && warning >= critical) {
      errors[field('warning')] = `${label} warning must be lower than critical.`;
    }
    if (clear !== null && warning !== null && clear >= warning) {
      errors[field('clear')] =
        `${label} recovery must be lower than warning, so an alert cannot flap.`;
    }
    return { warning, critical, clear, sustainSeconds };
  };
  const errorRate = rule('errorRate', L.errorPercent, 'Server error rate', false);
  const latencyP95 = rule('latencyP95', L.latencyMs, 'p95 response time', true);
  const minRequests = readField(
    errors,
    `${prefix}thresholds.minRequests`,
    body[`${prefix}thresholds.minRequests`],
    L.minRequests,
    'Minimum requests',
  );
  const visitorCap = readField(
    errors,
    `${prefix}visitorCap`,
    body[`${prefix}visitorCap`],
    L.visitorCap,
    'Visitor cap per project',
  );

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    value: { retention, thresholds: { errorRate, latencyP95, minRequests }, visitorCap },
  };
}
