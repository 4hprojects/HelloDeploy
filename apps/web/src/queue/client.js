import {
  classifyRedisError,
  createRedisConnection,
  createDeploymentQueue,
  createNotificationQueue,
  createBuilderControlQueue,
  createLifecycleQueue,
} from '@hellodeploy/queue';
import { env } from '../config/env.js';
import { logger } from '@hellodeploy/observability';

let _redis = null;
let _queue = null;
let _notificationQueue = null;
let _builderControlQueue = null;
let _lifecycleQueue = null;

/**
 * Returns the shared web Redis connection, creating it lazily on first call.
 * Returns null if Redis is not reachable (callers degrade gracefully).
 */
export function getRedisConnection() {
  // Browser and service tests intentionally run without infrastructure Redis.
  // Returning no queue preserves the application's documented degraded mode
  // and avoids ioredis background retries keeping test processes alive.
  if (env.NODE_ENV === 'test') {
    return null;
  }
  if (_redis) {
    return _redis;
  }

  try {
    _redis = createRedisConnection(env.REDIS_CONNECTION);

    _redis.on('error', (err) => {
      logger.warn('Redis connection error', { error: classifyRedisError(err) });
    });

    return _redis;
  } catch (err) {
    logger.warn('Could not connect to Redis', { error: classifyRedisError(err) });
    return null;
  }
}

/**
 * Returns the shared deployment queue, creating it lazily on first call.
 * Returns null if Redis is not reachable (deployment features degrade gracefully).
 */
export function getDeploymentQueue() {
  if (_queue) {
    return _queue;
  }

  const redis = getRedisConnection();
  if (!redis) {
    return null;
  }

  try {
    _queue = createDeploymentQueue(redis);
    return _queue;
  } catch (err) {
    logger.warn('Could not initialize deployment queue', { error: classifyRedisError(err) });
    return null;
  }
}

export function getNotificationQueue() {
  if (_notificationQueue) {
    return _notificationQueue;
  }
  const redis = getRedisConnection();
  if (!redis) {
    return null;
  }
  try {
    _notificationQueue = createNotificationQueue(redis);
    return _notificationQueue;
  } catch (err) {
    logger.warn('Could not initialize notification queue', {
      error: classifyRedisError(err),
    });
    return null;
  }
}

/** The builder-control queue, or null without Redis or with builder control off. */
export function getBuilderControlQueue() {
  if (_builderControlQueue) {
    return _builderControlQueue;
  }
  const redis = env.BUILDER_CONTROL_ENABLED ? getRedisConnection() : null;
  if (!redis) {
    return null;
  }
  try {
    _builderControlQueue = createBuilderControlQueue(redis);
    return _builderControlQueue;
  } catch (err) {
    logger.warn('Could not initialize builder control queue', { error: classifyRedisError(err) });
    return null;
  }
}

/** The lifecycle queue, or null without Redis. */
export function getLifecycleQueue() {
  if (_lifecycleQueue) {
    return _lifecycleQueue;
  }
  const redis = getRedisConnection();
  if (!redis) {
    return null;
  }
  try {
    _lifecycleQueue = createLifecycleQueue(redis);
    return _lifecycleQueue;
  } catch (err) {
    logger.warn('Could not initialize lifecycle queue', { error: classifyRedisError(err) });
    return null;
  }
}

/**
 * Gracefully close the queue and Redis connection on shutdown.
 */
export async function closeDeploymentQueue() {
  if (_lifecycleQueue) {
    await _lifecycleQueue.close();
    _lifecycleQueue = null;
  }
  if (_builderControlQueue) {
    await _builderControlQueue.close();
    _builderControlQueue = null;
  }
  if (_notificationQueue) {
    await _notificationQueue.close();
    _notificationQueue = null;
  }
  if (_queue) {
    await _queue.close();
    _queue = null;
  }
  if (_redis) {
    await _redis.quit();
    _redis = null;
  }
}
