import {
  ACTIVE_WINDOW_SECONDS,
  DEFAULT_VISITOR_CAP,
  MetricQuality,
  VISITOR_KEY_TTL_SECONDS,
  visitorKey,
} from '@hellodeploy/contracts';

/**
 * Five-minute active visitor estimates in Redis. Tokens seen since the last
 * flush are written in one pipeline per flush: add with the server clock,
 * trim everything at or before now-300s, count, refresh the TTL. Each set is
 * capped; a capped scope reports its count as approximate.
 *
 * Redis is shared with the deployment queue, so every key expires and nothing
 * here scans the keyspace: the scopes to flush are the ones seen in memory.
 *
 * The shared connection queues commands while Redis is away (BullMQ needs
 * `maxRetriesPerRequest: null`), so a flush is skipped unless the connection
 * is ready and is given up after FLUSH_TIMEOUT_MS. Otherwise a Redis outage
 * would stall the traffic tick (and with it minute closing and history) and
 * keep reporting the last count as current.
 */
export const FLUSH_TIMEOUT_MS = 2000;

export class FlushTimeoutError extends Error {
  constructor() {
    super(`Visitor flush did not complete within ${FLUSH_TIMEOUT_MS} ms`);
    this.code = 'VISITOR_FLUSH_TIMEOUT';
  }
}

export function createLiveVisitorStore({ redis, logger = null, nowMs = () => Date.now() }) {
  const pending = new Map();
  const counts = new Map();
  // Requests with and without an identity, over the current and previous
  // window, so "identity unavailable" reflects recent traffic only.
  let identity = new Map();
  let previousIdentity = new Map();
  let identityPeriodStartMs = nowMs();
  let lastFlushOk = null;
  let lastFlushAtMs = null;

  return {
    /** Note one eligible request for `scopeId`; a null token means identity was unavailable. */
    note(scopeId, token) {
      const seen = identity.get(scopeId) ?? { withToken: 0, without: 0 };
      if (token) {
        seen.withToken += 1;
        let tokens = pending.get(scopeId);
        if (!tokens) {
          tokens = new Set();
          pending.set(scopeId, tokens);
        }
        tokens.add(token);
      } else {
        seen.without += 1;
      }
      identity.set(scopeId, seen);
    },

    /** Write pending tokens and refresh counts for every scope seen. */
    async flush(cap = DEFAULT_VISITOR_CAP) {
      const scopes = [...new Set([...pending.keys(), ...counts.keys()])];
      if (scopes.length === 0) {
        return;
      }
      const now = nowMs();
      if (now - identityPeriodStartMs >= ACTIVE_WINDOW_SECONDS * 1000) {
        previousIdentity = identity;
        identity = new Map();
        identityPeriodStartMs = now;
      }
      const nowSeconds = Math.floor(now / 1000);
      const batch = new Map(pending);
      pending.clear();
      if (redis.status !== undefined && redis.status !== 'ready') {
        // Dropped, not queued: tokens from an outage would land late with old
        // scores, and holding them would grow without bound.
        lastFlushOk = false;
        lastFlushAtMs = now;
        return;
      }
      const pipeline = redis.pipeline();
      for (const scopeId of scopes) {
        const key = visitorKey(scopeId);
        const tokens = batch.get(scopeId);
        if (tokens?.size) {
          pipeline.zadd(key, ...[...tokens].flatMap((token) => [nowSeconds, token]));
        }
        pipeline.zremrangebyscore(key, '-inf', nowSeconds - ACTIVE_WINDOW_SECONDS);
        pipeline.zcard(key);
        pipeline.expire(key, VISITOR_KEY_TTL_SECONDS);
      }
      try {
        const results = await withTimeout(pipeline.exec());
        let index = 0;
        const trims = [];
        for (const scopeId of scopes) {
          if (batch.get(scopeId)?.size) {
            index += 1;
          }
          index += 1;
          const [error, card] = results[index];
          index += 2;
          if (error) {
            throw error;
          }
          const isCapped = card > cap;
          if (isCapped) {
            trims.push([visitorKey(scopeId), card - cap]);
          }
          counts.set(scopeId, {
            visitors: isCapped ? cap : card,
            quality: isCapped ? MetricQuality.APPROXIMATE : MetricQuality.COMPLETE,
            countedAtMs: now,
          });
          if (card === 0 && !batch.get(scopeId)?.size) {
            counts.delete(scopeId);
          }
        }
        if (trims.length > 0) {
          const trim = redis.pipeline();
          for (const [key, excess] of trims) {
            // Oldest entries first: the set keeps the most recently active tokens.
            trim.zremrangebyrank(key, 0, excess - 1);
          }
          await withTimeout(trim.exec());
        }
        lastFlushOk = true;
      } catch (error) {
        lastFlushOk = false;
        logger?.warn('Observability: visitor flush failed', { error: error.message });
      }
      lastFlushAtMs = now;
    },

    /**
     * Visitor estimate for a scope. Null with a reason when Redis could not
     * be reached or no request carried an identity.
     */
    read(scopeId) {
      const current = identity.get(scopeId);
      const previous = previousIdentity.get(scopeId);
      const seen =
        current || previous
          ? {
              withToken: (current?.withToken ?? 0) + (previous?.withToken ?? 0),
              without: (current?.without ?? 0) + (previous?.without ?? 0),
            }
          : null;
      if (lastFlushOk === false) {
        return {
          visitors: null,
          quality: MetricQuality.UNAVAILABLE,
          reason: 'Live store unreachable',
        };
      }
      if (seen && seen.withToken === 0 && seen.without > 0) {
        return {
          visitors: null,
          quality: MetricQuality.UNAVAILABLE,
          reason: 'No visitor identity in requests',
        };
      }
      const count = counts.get(scopeId);
      if (!count) {
        return { visitors: 0, quality: MetricQuality.COMPLETE };
      }
      return { visitors: count.visitors, quality: count.quality };
    },

    get status() {
      return { lastFlushOk, lastFlushAtMs, scopes: counts.size };
    },
  };
}

function withTimeout(promise) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new FlushTimeoutError()), FLUSH_TIMEOUT_MS);
  });
  // A late result from the abandoned pipeline is ignored, never unhandled.
  promise.catch(() => {});
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
