// Child process for the telemetry overhead benchmark: the worker's traffic
// service alone (listener, aggregator, visitor store on a real Redis), so its
// CPU and memory can be read from /proc without the rest of the worker.
import { normalizeMonitoringPolicy } from '@hellodeploy/contracts';
import { createRedisConnection } from '@hellodeploy/queue';

import { createRouteRegistry } from '../../../apps/worker/src/observability/route-registry.js';
import { createTrafficService } from '../../../apps/worker/src/observability/traffic-service.js';

const redis = createRedisConnection({ url: process.env.REDIS_URL });
const policy = normalizeMonitoringPolicy(null);
const service = createTrafficService({
  redis,
  logger: { info() {}, warn() {}, error() {} },
  port: 0,
  registry: createRouteRegistry({
    platformDomain: 'platform.test',
    deploymentDomain: 'apps.test',
    loadRoutes: async () => ({
      projects: [{ _id: 'bench', platformSubdomain: 'bench' }],
      domains: [],
    }),
  }),
  getPolicy: async () => policy,
});
await service.start();
process.stdout.write(`${JSON.stringify({ port: service.boundPort })}\n`);
process.on('SIGTERM', async () => {
  const summary = service.summarize();
  await service.stop();
  redis.disconnect();
  process.stdout.write(`${JSON.stringify({ coverage: summary.coverage })}\n`);
  process.exit(0);
});
