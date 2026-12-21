import { Project, Deployment } from '@hellodeploy/database';
import { DeploymentStatus, isPauseRequested } from '@hellodeploy/contracts';
import { logger } from '@hellodeploy/observability';
import { stopAndRemoveContainer } from '../deployment/container.js';
import { activateRoute, activateRoutes } from '../nginx/helper-client.js';
import { withProjectRouteLock } from '../nginx/project-route-lock.js';
import {
  applyRoutes,
  buildMaintenanceRoutes,
  findRoutableCustomDomains,
  resolveProjectSubdomain,
} from '../nginx/project-routes.js';
import { env } from '../config/env.js';

const defaultDeps = {
  stopAndRemoveContainer,
  activateRoute,
  activateRoutes,
};

/**
 * STOP_PROJECT job handler.
 *
 * Called when an admin suspends a project or its owner archives it. Steps:
 *   1. Stop and remove the active container
 *   2. Mark the active deployment ROLLED_BACK (it is no longer serving)
 *   3. Answer every project hostname with a maintenance 503 block
 *
 * A project its owner had paused keeps its retained release: suspension sits
 * above the voluntary pause, and lifting it must leave the pause — and the
 * release a later resume needs — exactly as they were.
 */
export async function handleStopProject(job, deps = defaultDeps) {
  const { projectId } = job.data;

  const project = await Project.findById(projectId).lean();
  if (!project) {
    logger.warn('StopProject: project not found', { projectId });
    return;
  }

  await withProjectRouteLock(project._id, () => stopUnderLock(project._id, deps));
}

async function stopUnderLock(projectId, deps) {
  // Re-read under the lock: a release or pause may have finished meanwhile.
  const project = await Project.findById(projectId).lean();
  const keepRelease = isPauseRequested(project);

  // ── Stop active container ───────────────────────────────────────────────────
  if (project.activeDeploymentId) {
    const deployment = await Deployment.findById(project.activeDeploymentId).lean();
    if (deployment?.activeContainerId) {
      try {
        await deps.stopAndRemoveContainer(deployment.activeContainerId);
        logger.info('StopProject: stopped active container', {
          projectId: String(projectId),
          containerId: deployment.activeContainerId,
        });
      } catch (err) {
        logger.warn('StopProject: failed to stop container', {
          projectId: String(projectId),
          error: err.message,
        });
      }
    }
    if (deployment && (deployment.activeContainerId || !keepRelease)) {
      await Deployment.updateOne(
        { _id: deployment._id },
        {
          $set: keepRelease
            ? { activeContainerId: null, containerPort: null }
            : {
                status: DeploymentStatus.ROLLED_BACK,
                activeContainerId: null,
                completedAt: new Date(),
              },
        },
      );
    }
  }

  // ── Replace nginx with maintenance block ────────────────────────────────────
  if (env.NGINX_ENABLED) {
    const { subdomain, isUsable } = resolveProjectSubdomain(project);
    if (isUsable) {
      try {
        const customDomains = await findRoutableCustomDomains(project._id);
        await applyRoutes(buildMaintenanceRoutes({ subdomain, customDomains }), deps);
        logger.info('StopProject: nginx maintenance block activated', {
          projectId: String(projectId),
          subdomain,
        });
      } catch (err) {
        logger.error('StopProject: failed to activate maintenance block', {
          projectId: String(projectId),
          subdomain,
          error: err.message,
        });
      }
    }
  }

  if (!keepRelease) {
    await Project.updateOne({ _id: projectId }, { $set: { activeDeploymentId: null } });
  }

  logger.info('StopProject: project stopped', { projectId: String(projectId), keepRelease });
}
