import { Project, Deployment } from '@hellodeploy/database';
import { isPauseRequested } from '@hellodeploy/contracts';
import { logger } from '@hellodeploy/observability';
import { activateRoute, activateRoutes } from '../nginx/helper-client.js';
import { isStreamingDeployment } from '../deployment/build-strategy.js';
import { withProjectRouteLock } from '../nginx/project-route-lock.js';
import {
  applyRoutes,
  buildAppRoutes,
  buildMaintenanceRoutes,
  findRoutableCustomDomains,
  resolveProjectSubdomain,
} from '../nginx/project-routes.js';
import { env } from '../config/env.js';

const defaultDeps = { activateRoute, activateRoutes };

/**
 * SET_PROJECT_MAINTENANCE job handler.
 *
 * Toggles per-project maintenance mode. Unlike STOP_PROJECT, this never stops
 * the running container — it only swaps the Nginx route between the app and a
 * static maintenance response, so re-enabling traffic is an instant route swap
 * back to the already-running container rather than a redeploy.
 *
 * Every project hostname (platform subdomain and verified custom domains)
 * changes together. A paused app keeps its paused page either way: pause sits
 * above maintenance, and resume applies whichever maintenance setting is
 * current when the app comes back.
 *
 * Payload: { projectId, enabled, message }
 */
export async function handleSetProjectMaintenance(job, deps = defaultDeps) {
  const { projectId, enabled, message } = job.data;

  if (!env.NGINX_ENABLED) {
    logger.info('SetProjectMaintenance: nginx disabled, nothing to do', { projectId });
    return;
  }

  const project = await Project.findById(projectId).lean();
  if (!project) {
    logger.warn('SetProjectMaintenance: project not found', { projectId });
    return;
  }

  await withProjectRouteLock(project._id, async () => {
    const current = await Project.findById(projectId).lean();
    if (isPauseRequested(current)) {
      logger.info('SetProjectMaintenance: app is paused, paused route kept', { projectId });
      return;
    }

    const { subdomain, isUsable } = resolveProjectSubdomain(current);
    if (!isUsable) {
      logger.warn('SetProjectMaintenance: invalid subdomain, skipping', { projectId, subdomain });
      return;
    }
    const customDomains = await findRoutableCustomDomains(current._id);

    if (enabled) {
      await applyRoutes(buildMaintenanceRoutes({ subdomain, customDomains, message }), deps);
      logger.info('SetProjectMaintenance: maintenance enabled', { projectId, subdomain });
      return;
    }

    // Disabling — restore the route to the currently active container, if any.
    if (!current.activeDeploymentId) {
      logger.info('SetProjectMaintenance: no active deployment to restore, route left as-is', {
        projectId,
      });
      return;
    }

    const activeDeployment = await Deployment.findById(current.activeDeploymentId).lean();
    if (!activeDeployment?.activeContainerId || !activeDeployment?.containerPort) {
      logger.warn('SetProjectMaintenance: active deployment has no running container to restore', {
        projectId,
        deploymentId: current.activeDeploymentId?.toString(),
      });
      return;
    }

    await applyRoutes(
      buildAppRoutes({
        subdomain,
        customDomains,
        port: activeDeployment.containerPort,
        deploymentId: activeDeployment._id.toString(),
        isStreaming: isStreamingDeployment(activeDeployment),
      }),
      deps,
    );

    logger.info('SetProjectMaintenance: maintenance disabled, route restored', {
      projectId,
      subdomain,
      port: activeDeployment.containerPort,
    });
  });
}
