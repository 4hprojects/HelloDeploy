import { asyncHandler } from '../utils/async-handler.js';
import {
  generateDeployHookToken,
  revokeDeployHookToken,
  verifyDeployHookToken,
} from '../services/project.service.js';
import { createDeployment } from '../services/deployment.service.js';
import { ApiError, DeploymentTrigger, LifecycleErrorCode } from '@hellodeploy/contracts';

export const getDeployHookSettings = asyncHandler(async (req, res) => {
  res.render('pages/projects/deploy-hook', {
    title: `Deploy Hook – ${req.project.name}`,
    // Mask the stored hash — the view only needs to know whether a hook exists
    project: {
      ...req.project,
      deployHookTokenHash: req.project.deployHookTokenHash ? 'configured' : null,
    },
    membership: req.membership,
    revealedUrl: null,
  });
});

export const postGenerateDeployHook = asyncHandler(async (req, res) => {
  const project = req.project;
  const result = await generateDeployHookToken({
    projectId: project._id,
    actorId: req.session.user.id,
    sourceIp: req.ip,
    correlationId: req.correlationId,
  });

  if (!result.success) {
    req.flash('error', result.error);
    return res.redirect(`/projects/${project.slug}/deploy-hook`);
  }

  const revealedUrl = `${req.protocol}://${req.get('host')}/api/deploy-hooks/${project._id}/${result.rawToken}`;

  res.render('pages/projects/deploy-hook', {
    title: `Deploy Hook – ${project.name}`,
    project: { ...project, deployHookTokenHash: 'configured' },
    membership: req.membership,
    revealedUrl,
  });
});

export const postRevokeDeployHook = asyncHandler(async (req, res) => {
  const project = req.project;
  const result = await revokeDeployHookToken({
    projectId: project._id,
    actorId: req.session.user.id,
    sourceIp: req.ip,
    correlationId: req.correlationId,
  });

  if (!result.success) {
    req.flash('error', result.error);
  } else {
    req.flash('success', 'Deploy hook revoked. The previous URL will no longer trigger deploys.');
  }

  res.redirect(`/projects/${project.slug}/deploy-hook`);
});

// ─── Public trigger (unauthenticated, token-gated) ──────────────────────────────

const LIFECYCLE_HOOK_REFUSALS = new Set([
  LifecycleErrorCode.PAUSED,
  LifecycleErrorCode.FROZEN,
  LifecycleErrorCode.PLATFORM_FROZEN,
  'LIFECYCLE_POLICY_UNAVAILABLE',
]);

export const postTriggerDeployHook = asyncHandler(async (req, res) => {
  const { projectId, token } = req.params;

  const project = await verifyDeployHookToken(projectId, token);
  if (!project) {
    return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Invalid deploy hook.' } });
  }

  const result = await createDeployment({
    projectId: project._id,
    actorId: project.ownerId.toString(),
    triggerType: DeploymentTrigger.SYSTEM,
    correlationId: req.correlationId,
  });

  if (!result.success && LIFECYCLE_HOOK_REFUSALS.has(result.code)) {
    // Blocked on purpose; no reason, actor or project detail leaves the platform.
    return res.status(409).json({
      error: {
        code: result.code,
        message: 'Deployments are currently blocked for this project. Nothing was queued.',
      },
    });
  }

  if (!result.success) {
    const isQuotaExceeded = result.code === ApiError.QUOTA_EXCEEDED;
    return res.status(isQuotaExceeded ? 429 : 422).json({
      error: { code: isQuotaExceeded ? result.code : 'DEPLOY_FAILED', message: result.error },
    });
  }

  res.status(202).json({
    deploymentId: result.deployment._id.toString(),
    sequenceNumber: result.deployment.sequenceNumber,
    status: result.deployment.status,
  });
});
