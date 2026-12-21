import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

const pipeline = await readFile(
  new URL('../../apps/worker/src/deployment/pipeline.js', import.meta.url),
  'utf8',
);
const maintenanceJob = await readFile(
  new URL('../../apps/worker/src/jobs/set-project-maintenance.job.js', import.meta.url),
  'utf8',
);
const stopJob = await readFile(
  new URL('../../apps/worker/src/jobs/stop-project.job.js', import.meta.url),
  'utf8',
);
const projectRoutes = await readFile(
  new URL('../../apps/worker/src/nginx/project-routes.js', import.meta.url),
  'utf8',
);
const workerConfig = await readFile(
  new URL('../../apps/worker/src/config/env.js', import.meta.url),
  'utf8',
);

describe('application routing domain', () => {
  // Maintenance, stop and pause build their hostnames through the shared
  // project-routes helper, so the domain check lives there.
  it('routes deployment lifecycle operations through DEPLOYMENT_DOMAIN', () => {
    for (const source of [pipeline, projectRoutes]) {
      assert.match(source, /env\.DEPLOYMENT_DOMAIN/);
    }
  });

  it('never routes an application through PLATFORM_DOMAIN', () => {
    for (const source of [pipeline, maintenanceJob, stopJob, projectRoutes]) {
      assert.doesNotMatch(source, /env\.PLATFORM_DOMAIN/);
    }
  });

  it('retains PLATFORM_DOMAIN as the backward-compatible worker fallback', () => {
    assert.match(workerConfig, /'DEPLOYMENT_DOMAIN'/);
    assert.match(
      workerConfig,
      /deploymentDomainRaw = optional\('DEPLOYMENT_DOMAIN', platformDomainRaw\)/,
    );
  });
});
