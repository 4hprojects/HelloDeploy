import rateLimit from 'express-rate-limit';
import { RedisStore } from 'rate-limit-redis';
import { classifyRedisError, createRedisConnection } from '@hellodeploy/queue';
import { logger } from '@hellodeploy/observability';
import { env } from '../config/env.js';
import { isSafeReturnPath } from '../utils/safe-redirect.js';

const RATE_LIMIT_REDIS_REQUIRED_MESSAGE = 'Redis-backed rate limiting is required in production.';

// One shared Redis client for all rate limit stores.
// Development/test may fall back to in-memory; production must not silently degrade.
let _redisClient = null;

function getRedisClient() {
  // Test processes use an isolated in-memory store. Attempting to create an
  // ioredis client here does not fail synchronously when Redis is absent; it
  // instead retries forever and can starve browser fixtures in CI.
  if (env.NODE_ENV === 'test') {
    return null;
  }
  if (_redisClient) {
    return _redisClient;
  }
  try {
    _redisClient = createRedisConnection(env.REDIS_CONNECTION);
    _redisClient.on('error', (err) => {
      const log = env.isProduction() ? logger.error : logger.warn;
      log('[web] Rate limit Redis error', { error: classifyRedisError(err) });
    });
    return _redisClient;
  } catch (err) {
    if (env.isProduction()) {
      logger.error(`[web] ${RATE_LIMIT_REDIS_REQUIRED_MESSAGE}`, {
        error: classifyRedisError(err),
      });
      throw new Error(RATE_LIMIT_REDIS_REQUIRED_MESSAGE, { cause: err });
    }

    logger.warn(
      '[web] Could not connect to Redis for rate limiting, falling back to memory store',
      {
        error: classifyRedisError(err),
      },
    );
    return null;
  }
}

function makeStore(prefix) {
  const client = getRedisClient();
  if (!client) {
    if (env.isProduction()) {
      throw new Error(RATE_LIMIT_REDIS_REQUIRED_MESSAGE);
    }

    return undefined;
  } // express-rate-limit falls back to memory store outside production.
  return new RedisStore({
    sendCommand: (...args) => client.call(...args),
    prefix: `rl:${prefix}:`,
  });
}

const onLimitReached = (req, res, _options) => {
  // Serve a friendly modal for browser requests, JSON for API clients.
  if (req.accepts('html')) {
    const retryHref = isSafeReturnPath(req.originalUrl) ? req.originalUrl : '/';
    res.status(429).render('pages/error', {
      title: 'Too Many Requests',
      layout: 'layouts/main',
      message: 'Too many requests. Please wait a moment and try again.',
      modal: true,
      eyebrow: 'Request limit reached',
      retryHref,
    });
  } else {
    res.status(429).json({
      error: { code: 'RATE_LIMITED', message: 'Too many requests. Please try again later.' },
    });
  }
};

// Keeps the user on the verify-email page instead of the generic full-page
// error — they're mid-flow waiting for an email, not somewhere to bounce from.
const onResendVerificationLimitReached = (req, res, _options) => {
  if (req.accepts('html')) {
    res.redirect('/auth/verify-email?rateLimited=1');
  } else {
    res.status(429).json({
      error: { code: 'RATE_LIMITED', message: 'Too many requests. Please try again later.' },
    });
  }
};

/** General pages / static assets */
export const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 300,
  standardHeaders: true,
  legacyHeaders: false,
  passOnStoreError: false,
  store: makeStore('general'),
  handler: onLimitReached,
});

/** Registration — strict to deter spam accounts */
export const registrationLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  passOnStoreError: false,
  store: makeStore('register'),
  handler: onLimitReached,
});

/** Sign-in attempts */
export const signInLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  passOnStoreError: false,
  store: makeStore('signin'),
  handler: onLimitReached,
});

/** Verification email resend */
export const resendVerificationLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  limit: 3,
  standardHeaders: true,
  legacyHeaders: false,
  passOnStoreError: false,
  store: makeStore('resend-verify'),
  handler: onResendVerificationLimitReached,
});

/** Password reset initiation */
export const passwordResetLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  passOnStoreError: false,
  store: makeStore('pwd-reset'),
  handler: onLimitReached,
});

/** Reset-code and new-password steps; the per-code attempt cap alone does not bound new codes. */
export const passwordResetStepLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  passOnStoreError: false,
  store: makeStore('pwd-reset-step'),
  handler: onLimitReached,
});

/** Deploy hook triggers — token-authenticated external callers (CI systems) */
export const deployHookLimiter = rateLimit({
  windowMs: 5 * 60 * 1000, // 5 minutes
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  passOnStoreError: false,
  store: makeStore('deploy-hook'),
  handler: onLimitReached,
});

/**
 * Deploy hook triggers per project, whatever the source address, so a leaked
 * hook URL used from many addresses still queues a bounded number of builds.
 * Rejected requests (wrong token) are not counted: a stranger guessing tokens
 * must not use up the project's budget.
 */
export const deployHookProjectLimiter = rateLimit({
  windowMs: 5 * 60 * 1000, // 5 minutes
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  passOnStoreError: false,
  skipFailedRequests: true,
  keyGenerator: (req) => String(req.params.projectId).slice(0, 64),
  store: makeStore('deploy-hook-project'),
  handler: onLimitReached,
});

/** Resend delivery events, per source address. Resend retries a rejected delivery. */
export const resendWebhookLimiter = rateLimit({
  windowMs: 5 * 60 * 1000, // 5 minutes
  limit: 300,
  standardHeaders: true,
  legacyHeaders: false,
  passOnStoreError: false,
  store: makeStore('resend-webhook'),
  handler: onLimitReached,
});

/**
 * GitHub webhook deliveries, per source address. Generous: GitHub does not retry a
 * rejected delivery, so a dropped push is a missed deploy. Fails open on a store
 * error for the same reason; every delivery is still signature-checked.
 */
export const githubWebhookLimiter = rateLimit({
  windowMs: 5 * 60 * 1000, // 5 minutes
  limit: 600,
  standardHeaders: true,
  legacyHeaders: false,
  passOnStoreError: true,
  store: makeStore('github-webhook'),
});

/** Dashboard deploy/rollback triggers — each enqueues a resource-heavy build job */
export const deployActionLimiter = rateLimit({
  windowMs: 5 * 60 * 1000, // 5 minutes
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  passOnStoreError: false,
  store: makeStore('deploy-action'),
  handler: onLimitReached,
});

/** Public repository metadata checks — bounded external provider traffic. */
export const repositoryInspectLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  passOnStoreError: false,
  store: makeStore('repository-inspect'),
  handler: onLimitReached,
});

/** Learning Hub view beacons; one per article page load, deduplicated separately. */
export const articleViewLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  passOnStoreError: false,
  store: makeStore('article-view'),
  handler: onLimitReached,
});

/** Learning Hub share-button click beacons. */
export const articleShareLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  passOnStoreError: false,
  store: makeStore('article-share'),
  handler: onLimitReached,
});

/** Guest comment submissions: a short burst limit and an hourly ceiling. */
export const commentBurstLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 3,
  standardHeaders: true,
  legacyHeaders: false,
  passOnStoreError: false,
  store: makeStore('comment-burst'),
  handler: onLimitReached,
});

export const commentHourlyLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  passOnStoreError: false,
  store: makeStore('comment-hourly'),
  handler: onLimitReached,
});

/** Comment reports. */
export const commentReportLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  passOnStoreError: false,
  store: makeStore('comment-report'),
  handler: onLimitReached,
});
