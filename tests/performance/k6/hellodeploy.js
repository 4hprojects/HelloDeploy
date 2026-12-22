/* global open, __ENV */
// k6 workload for an isolated HelloDeploy test target. Never run it directly:
// scripts/perf/run-k6.js validates the target, the environment marker, the
// stage gate and the load caps, then starts k6 with the variables read here.
import http from 'k6/http';
import { check, group, sleep } from 'k6';

const config = JSON.parse(open('./profiles.json'));
const PROFILE = __ENV.HD_PROFILE;
const BASE_URL = __ENV.HD_BASE_URL;
const MARKER = __ENV.HD_MARKER;
const MAX_VUS = Number(__ENV.HD_MAX_VUS || 0);
const MAX_RATE = Number(__ENV.HD_MAX_RATE || 0);
const SUMMARY_PATH = __ENV.HD_SUMMARY_PATH;

const profile = config.profiles[PROFILE];
if (!profile || !BASE_URL || !MARKER || !SUMMARY_PATH) {
  throw new Error('Start this script through scripts/perf/run-k6.js');
}

// Read-only public routes; grouped by a fixed, low-cardinality name.
const ROUTES = [
  { name: 'landing', path: '/', body: 'HelloDeploy' },
  { name: 'features', path: '/features', body: 'HelloDeploy' },
  { name: 'how_it_works', path: '/how-it-works', body: 'HelloDeploy' },
  { name: 'docs', path: '/docs', body: 'HelloDeploy' },
  { name: 'health', path: '/health', body: '"status":"ok"' },
];

const s = (seconds) => `${seconds}s`;

function scenario() {
  switch (profile.kind) {
    case 'constant':
      return { executor: 'constant-vus', vus: profile.vus, duration: s(profile.durationSeconds) };
    case 'ramp':
      return {
        executor: 'ramping-vus',
        startVUs: 0,
        stages: [
          { duration: s(profile.rampSeconds), target: profile.vus },
          { duration: s(profile.holdSeconds), target: profile.vus },
          { duration: s(profile.downSeconds), target: 0 },
        ],
      };
    case 'steps':
      return {
        executor: 'ramping-vus',
        startVUs: 0,
        stages: profile.stepFractions.flatMap((f) => [
          { duration: '30s', target: Math.round(MAX_VUS * f) },
          { duration: s(profile.stepSeconds), target: Math.round(MAX_VUS * f) },
        ]),
      };
    case 'spike':
      return {
        executor: 'ramping-vus',
        startVUs: profile.baseVus,
        stages: [
          { duration: '60s', target: profile.baseVus },
          { duration: '10s', target: MAX_VUS },
          { duration: s(profile.spikeSeconds), target: MAX_VUS },
          { duration: '10s', target: profile.baseVus },
          { duration: s(profile.recoverySeconds), target: profile.baseVus },
        ],
      };
    case 'arrival':
      return {
        executor: 'ramping-arrival-rate',
        startRate: profile.startRate,
        timeUnit: '1s',
        preAllocatedVUs: Math.min(MAX_VUS || 100, 100),
        maxVUs: MAX_VUS || 100,
        stages: [{ duration: s(profile.rampSeconds), target: MAX_RATE }],
      };
    default:
      throw new Error(`Unknown profile kind ${profile.kind}`);
  }
}

const thresholds = { ...config.thresholds };
// Hard stops: sustained errors or latency end the run early even when the
// pass thresholds above would only mark it failed at the end.
thresholds['http_req_failed'] = [
  ...thresholds['http_req_failed'],
  {
    threshold: `rate<${config.abort.errorRate}`,
    abortOnFail: true,
    delayAbortEval: s(config.abort.delaySeconds),
  },
];
thresholds['http_req_duration'] = [
  ...thresholds['http_req_duration'],
  {
    threshold: `p(95)<${config.abort.p95Ms}`,
    abortOnFail: true,
    delayAbortEval: s(config.abort.delaySeconds),
  },
];

export const options = {
  scenarios: { [PROFILE]: scenario() },
  thresholds,
  maxRedirects: 0,
  noConnectionReuse: false,
  userAgent: 'k6 hellodeploy-perf',
  summaryTrendStats: ['avg', 'min', 'med', 'p(95)', 'p(99)', 'max'],
};

const params = (name) => ({
  headers: { 'X-HelloDeploy-Test-Environment': MARKER },
  tags: { group: name },
  timeout: '30s',
});

export default function run() {
  for (const route of ROUTES) {
    group(route.name, () => {
      const res = http.get(`${BASE_URL}${route.path}`, params(route.name));
      check(res, {
        'status is 200': (r) => r.status === 200,
        'marker echoed': (r) => r.headers['X-Hellodeploy-Test-Environment'] === MARKER,
        'expected body': (r) => typeof r.body === 'string' && r.body.includes(route.body),
      });
    });
    sleep(Math.random() * 1.5 + 0.5);
  }
}

// Figures only: the runner turns this into the sanitized report.
export function handleSummary(data) {
  const m = data.metrics;
  const value = (metric, key) => (m[metric] && m[metric].values ? m[metric].values[key] : null);
  const thresholdResults = [];
  for (const [metric, entry] of Object.entries(m)) {
    for (const [name, result] of Object.entries(entry.thresholds || {})) {
      thresholdResults.push({ name: `${metric}:${name}`, ok: result.ok });
    }
  }
  const summary = {
    durationSeconds: Math.round(data.state.testRunDurationMs / 1000),
    vusMax: value('vus_max', 'max'),
    requests: value('http_reqs', 'count'),
    rps: value('http_reqs', 'rate'),
    p50Ms: value('http_req_duration', 'med'),
    p95Ms: value('http_req_duration', 'p(95)'),
    p99Ms: value('http_req_duration', 'p(99)'),
    errorRate: value('http_req_failed', 'rate'),
    checksPassRate: value('checks', 'rate'),
    droppedIterations: value('dropped_iterations', 'count'),
    thresholds: thresholdResults,
  };
  return { [SUMMARY_PATH]: JSON.stringify(summary) };
}
