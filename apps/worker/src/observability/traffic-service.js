import { MetricQuality, TrafficClass, parseTelemetryRecord } from '@hellodeploy/contracts';

import { createLiveVisitorStore } from './live-visitors.js';
import { classifyTraffic } from './traffic-classify.js';
import { createTrafficAggregator } from './traffic-aggregator.js';
import { createTrafficListener } from './traffic-listener.js';
import { readUdpReceiveErrors } from './udp-stats.js';
import { createVisitorTokenizer } from './visitor-token.js';

const TICK_MS = 1000;
const MINUTE_MS = 60_000;

/**
 * Per-project traffic from the nginx telemetry feed: listener, attribution,
 * minute aggregation and live visitor estimates. Nothing here is on the
 * request path: nginx sends datagrams and moves on, so a stopped or slow
 * service loses telemetry, never traffic.
 */
export function createTrafficService({
  redis,
  logger,
  port,
  registry,
  getPolicy,
  onMinutesClosed = async () => {},
  deps = {},
}) {
  const nowMs = deps.nowMs ?? (() => Date.now());
  const readUdpErrors = deps.readUdpErrors ?? readUdpReceiveErrors;
  const tokenizer = deps.tokenizer ?? createVisitorTokenizer({ nowMs });
  const visitors = deps.visitorStore ?? createLiveVisitorStore({ redis, logger, nowMs });
  const startedAtMs = nowMs();
  const aggregator = createTrafficAggregator({ startMs: startedAtMs });
  const rejected = {};
  const listening = [];
  let dropsSinceClose = 0;
  let isPaused = false;
  let lastUdpErrors = null;
  let udpErrorsSinceStart = 0;
  let timer = null;
  let isTicking = false;

  const listener = createTrafficListener({
    port,
    logger,
    nowMs,
    createSocket: deps.createSocket,
    onRecord: handleRecord,
  });

  function handleRecord(record) {
    if (isPaused) {
      return;
    }
    const parsed = parseTelemetryRecord(record);
    if (!parsed.ok) {
      rejected[parsed.reason] = (rejected[parsed.reason] ?? 0) + 1;
      dropsSinceClose += 1;
      return;
    }
    const scopeId = registry.resolve(parsed.event.host);
    const trafficClass = classifyTraffic(parsed.identity.userAgent);
    if (!aggregator.record(parsed.event, scopeId, trafficClass, nowMs())) {
      dropsSinceClose += 1;
      return;
    }
    // Bots are counted as requests but not as visitors.
    if (trafficClass !== TrafficClass.BOT) {
      visitors.note(scopeId, tokenizer.tokenFor(parsed.identity));
    }
  }

  function coveredSecondsIn(minuteStartMs) {
    const end = minuteStartMs + MINUTE_MS;
    let covered = 0;
    for (const interval of listening) {
      const from = Math.max(interval.fromMs, minuteStartMs);
      const to = Math.min(interval.toMs ?? nowMs(), end);
      covered += Math.max(0, to - from);
    }
    return Math.round(covered / 1000);
  }

  async function tick() {
    if (isTicking) {
      return;
    }
    isTicking = true;
    try {
      const policy = await getPolicy();
      setPaused(!policy.collectors.traffic);
      // Not awaited: a slow registry read must not hold up minute closing.
      registry.refreshIfDue();
      await visitors.flush(policy.observability.visitorCap);
      const udpErrors = await readUdpErrors().catch(() => null);
      const udpDelta =
        udpErrors !== null && lastUdpErrors !== null ? Math.max(0, udpErrors - lastUdpErrors) : 0;
      if (udpErrors !== null) {
        lastUdpErrors = udpErrors;
      }
      udpErrorsSinceStart += udpDelta;
      const hadDrops = dropsSinceClose > 0 || udpDelta > 0;
      const closed = aggregator.closeDue(nowMs(), (minute) => {
        const coveredSeconds = coveredSecondsIn(minute);
        let quality = MetricQuality.COMPLETE;
        if (coveredSeconds === 0) {
          quality = MetricQuality.UNAVAILABLE;
        } else if (coveredSeconds < 60 || hadDrops) {
          quality = MetricQuality.PARTIAL;
        }
        return { coveredSeconds, quality };
      });
      if (closed.ingest.length > 0) {
        dropsSinceClose = 0;
        pruneListening();
        await onMinutesClosed(closed, (scopeId) => visitors.read(scopeId).visitors);
      }
    } catch (error) {
      logger.warn('Observability: traffic tick failed', { error: error.message });
    } finally {
      isTicking = false;
    }
  }

  function setPaused(paused) {
    if (paused === isPaused) {
      return;
    }
    isPaused = paused;
    if (paused) {
      closeListeningInterval();
    } else {
      listening.push({ fromMs: nowMs(), toMs: null });
    }
  }

  // Intervals that ended before every minute still open can no longer matter.
  function pruneListening() {
    const horizon = nowMs() - 10 * MINUTE_MS;
    while (listening.length > 1 && listening[0].toMs !== null && listening[0].toMs < horizon) {
      listening.shift();
    }
  }

  function closeListeningInterval() {
    const last = listening.at(-1);
    if (last && last.toMs === null) {
      last.toMs = nowMs();
    }
  }

  return {
    async start() {
      await registry.refresh();
      await listener.start();
      listening.push({ fromMs: nowMs(), toMs: null });
      lastUdpErrors = await readUdpErrors().catch(() => null);
      timer = setInterval(tick, TICK_MS);
      timer.unref?.();
      logger.info('Observability: traffic listener started', { port });
    },

    async stop() {
      clearInterval(timer);
      timer = null;
      closeListeningInterval();
      await listener.stop();
    },

    tick,
    get boundPort() {
      return listener.boundPort;
    },

    /** Compact traffic section for the monitoring snapshot. */
    summarize() {
      const { latestMinute, scopes } = aggregator.summarize();
      return {
        enabled: true,
        paused: isPaused,
        listening: !isPaused && listening.at(-1)?.toMs === null,
        since: new Date(startedAtMs).toISOString(),
        latestMinute: latestMinute
          ? {
              startedAt: new Date(latestMinute.startMs).toISOString(),
              coveredSeconds: latestMinute.coveredSeconds,
              quality: latestMinute.quality,
            }
          : null,
        coverage: {
          ...listener.counters,
          rejected: { ...rejected },
          late: aggregator.counters.late,
          future: aggregator.counters.future,
          hostUdpReceiveErrors: udpErrorsSinceStart,
          routes: registry.size,
          liveStore: visitors.status.lastFlushOk,
        },
        scopes: scopes.map((scope) => ({ ...scope, visitors: visitors.read(scope.scopeId) })),
      };
    },
  };
}
