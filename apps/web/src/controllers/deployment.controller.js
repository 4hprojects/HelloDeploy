import { asyncHandler } from '../utils/async-handler.js';
import {
  DeploymentStatus,
  DeploymentTrigger,
  getAppReport,
  getFailureCopy,
  getStatusPresentation,
} from '@hellodeploy/contracts';
import { isTerminal } from '@hellodeploy/deployment-core';
import { ProjectRole } from '@hellodeploy/contracts';
import { Deployment, DeploymentEvent } from '@hellodeploy/database';
import { env } from '../config/env.js';
import { acquireStreamSlot, releaseStreamSlot } from '../services/sse-limiter.js';
import { createProgressSender, subscribeDeployLogs } from '../services/deploy-log-stream.js';
import {
  createDeployment,
  parseNoCacheFlag,
  cancelDeployment,
  retryDeployment,
  rollbackDeployment,
  getDeploymentsPaginated,
  getRollbackTargets,
  getDeployment,
  getLiveCommitSha,
  getDeploymentEvents,
} from '../services/deployment.service.js';
import { buildApplicationUrl } from '../services/project-overview.service.js';

const DEPLOYMENTS_PER_PAGE = 20;

async function renderDeploymentList(req, res, extras = {}) {
  const project = req.project;
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);

  const { deployments, total, totalPages } = await getDeploymentsPaginated(project._id, {
    page,
    limit: DEPLOYMENTS_PER_PAGE,
    result: req.query.result,
    branch: req.query.branch,
  });

  // Identify HEALTHY deployments eligible for rollback outside the paginated list.
  const rollbackTargets = await getRollbackTargets(project._id, project.activeDeploymentId);

  res.render('pages/projects/deployments', {
    title: `Deployments – ${project.name}`,
    project,
    membership: req.membership,
    deployments,
    rollbackTargets,
    page,
    totalPages,
    total,
    filters: {
      result: typeof req.query.result === 'string' ? req.query.result : '',
      branch: typeof req.query.branch === 'string' ? req.query.branch.slice(0, 255) : '',
    },
    ...extras,
  });
}

export const getDeploymentList = asyncHandler((req, res) => renderDeploymentList(req, res));

export const getDeploymentDetail = asyncHandler(async (req, res) => {
  const { deploymentId } = req.params;
  const project = req.project;

  const deployment = await getDeployment(deploymentId);
  if (!deployment || deployment.projectId.toString() !== project._id.toString()) {
    return res.status(404).render('pages/404', { title: 'Not Found' });
  }

  const events = await getDeploymentEvents(deploymentId);
  const rollbackSource = deployment.sourceDeploymentId
    ? await Deployment.findById(deployment.sourceDeploymentId).lean()
    : null;
  const replacedDeployment = deployment.replacedDeploymentId
    ? await Deployment.findById(deployment.replacedDeploymentId).lean()
    : null;
  const failureCopy = deployment.failureCode ? getFailureCopy(deployment.failureCode) : null;
  const isCurrentRelease = project.activeDeploymentId?.toString() === deployment._id.toString();
  const appUrl =
    isCurrentRelease && deployment.status === DeploymentStatus.HEALTHY
      ? buildApplicationUrl({
          subdomain: project.platformSubdomain ?? project.slug,
          deploymentDomain: env.DEPLOYMENT_DOMAIN,
        })
      : null;

  res.render('pages/projects/deployment-detail', {
    title: `Deployment #${deployment.sequenceNumber} – ${project.name}`,
    project,
    membership: req.membership,
    deployment,
    events,
    failureCopy,
    appReport: getAppReport(deployment.failureSummary),
    rollbackSource,
    replacedDeployment,
    isCurrentRelease,
    appUrl,
    // Timeline, console and log styles are only used here.
    pageStyles: ['css/deployment-detail.css'],
  });
});

export const postCreateDeployment = asyncHandler(async (req, res) => {
  const project = req.project;
  const { noCache, commitSha, source } = req.body;

  let requestedCommitSha = commitSha?.trim() ? commitSha.trim() : null;
  // Resolved here, not sent by the browser, so the page cannot be stale.
  if (source === 'live') {
    requestedCommitSha = await getLiveCommitSha(project);
    if (!requestedCommitSha) {
      req.flash('error', 'Nothing is live yet. Deploy the latest commit first.');
      return res.redirect(`/projects/${project.slug}/deployments`);
    }
  }

  const result = await createDeployment({
    projectId: project._id,
    actorId: req.session.user.id,
    triggerType: DeploymentTrigger.MANUAL,
    noCache: parseNoCacheFlag(noCache),
    commitSha: requestedCommitSha,
    sourceIp: req.ip,
    correlationId: req.correlationId,
  });

  if (!result.success) {
    if (result.errorField === 'commitSha') {
      return renderDeploymentList(req, res, {
        commitShaError: result.error,
        commitShaValue: commitSha ?? '',
      });
    }
    req.flash('error', result.error);
    if (result.offerPremium) {
      req.flash('upgradeOffer', true);
    }
    return res.redirect(`/projects/${project.slug}`);
  }

  req.flash('success', `Deployment #${result.deployment.sequenceNumber} queued.`);
  res.redirect(`/projects/${project.slug}/deployments/${result.deployment._id}`);
});

export const postCancelDeployment = asyncHandler(async (req, res) => {
  const { deploymentId } = req.params;
  const project = req.project;

  const result = await cancelDeployment(deploymentId, project._id, req.session.user.id, {
    sourceIp: req.ip,
    correlationId: req.correlationId,
  });

  if (!result.success) {
    req.flash('error', result.error);
  } else {
    req.flash('success', 'Deployment cancelled.');
  }

  res.redirect(`/projects/${project.slug}/deployments`);
});

export const postRetryDeployment = asyncHandler(async (req, res) => {
  const { deploymentId } = req.params;
  const project = req.project;

  const result = await retryDeployment(deploymentId, project._id, req.session.user.id, {
    source: req.body.source,
    sourceIp: req.ip,
    correlationId: req.correlationId,
  });

  if (!result.success) {
    req.flash('error', result.error);
    return res.redirect(`/projects/${project.slug}/deployments`);
  }

  req.flash(
    'success',
    `${req.body.source === 'latest' ? 'Latest-commit retry' : 'Same-commit retry'} #${result.deployment.sequenceNumber} queued.`,
  );
  res.redirect(`/projects/${project.slug}/deployments/${result.deployment._id}`);
});

function deploymentStatusPayload(deployment) {
  const terminal = isTerminal(deployment.status);
  const presentation = getStatusPresentation('deployment', deployment.status);
  return {
    id: deployment._id.toString(),
    status: deployment.status,
    stage: deployment.currentStage,
    terminal,
    presentation: {
      label: presentation.label,
      tone: presentation.tone,
      hint: presentation.hint,
    },
    startedAt: deployment.startedAt,
    completedAt: deployment.completedAt,
    durationMs: deployment.startedAt
      ? new Date(deployment.completedAt ?? Date.now()) - new Date(deployment.startedAt)
      : null,
    failureCode: terminal ? deployment.failureCode : null,
    failureSummary: terminal ? deployment.failureSummary : null,
  };
}

export const getDeploymentStatuses = asyncHandler(async (req, res) => {
  const ids =
    typeof req.query.ids === 'string'
      ? [...new Set(req.query.ids.split(',').filter((id) => /^[0-9a-f]{24}$/i.test(id)))].slice(
          0,
          20,
        )
      : [];
  const deployments = await Promise.all(ids.map((id) => getDeployment(id)));
  const authorized = deployments.filter(
    (deployment) => deployment?.projectId.toString() === req.project._id.toString(),
  );
  res.setHeader('Cache-Control', 'no-store');
  res.json({ deployments: authorized.map(deploymentStatusPayload) });
});

export const getDeploymentStatus = asyncHandler(async (req, res) => {
  const deployment = await getDeployment(req.params.deploymentId);
  if (!deployment || deployment.projectId.toString() !== req.project._id.toString()) {
    return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Deployment not found.' } });
  }
  res.setHeader('Cache-Control', 'no-store');
  res.json(deploymentStatusPayload(deployment));
});

export const downloadDeploymentLogs = asyncHandler(async (req, res) => {
  const deployment = await getDeployment(req.params.deploymentId);
  if (!deployment || deployment.projectId.toString() !== req.project._id.toString()) {
    return res.status(404).render('pages/404', { title: 'Page Not Found' });
  }
  const events = await getDeploymentEvents(deployment._id, { limit: 1_000 });
  const body = events
    .map(
      (event) =>
        `${new Date(event.createdAt).toISOString()} [${event.stage}] [${event.level}] ${event.messageRedacted}`,
    )
    .join('\n');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${req.project.slug}-deployment-${deployment.sequenceNumber}.log"`,
  );
  res.type('text/plain').send(`${body}\n`);
});

export const postRollback = asyncHandler(async (req, res) => {
  const { targetDeploymentId } = req.body;
  const project = req.project;

  if (!targetDeploymentId) {
    req.flash('error', 'No target deployment selected.');
    return res.redirect(`/projects/${project.slug}/deployments`);
  }

  // Only the owner may push an emergency rollback through their own freeze;
  // a maintainer's rollback stays subject to it.
  const freezeOverrideReason =
    req.membership?.role === ProjectRole.OWNER ? req.body.freezeOverrideReason : null;
  const result = await rollbackDeployment(project._id, targetDeploymentId, req.session.user.id, {
    sourceIp: req.ip,
    correlationId: req.correlationId,
    freezeOverride:
      typeof freezeOverrideReason === 'string' && freezeOverrideReason.trim()
        ? { reason: freezeOverrideReason }
        : null,
  });

  if (!result.success) {
    req.flash('error', result.error);
    return res.redirect(`/projects/${project.slug}/deployments`);
  }

  req.flash('success', 'Rollback initiated.');
  res.redirect(`/projects/${project.slug}/deployments/${result.deployment._id}`);
});

// ─── SSE: live deployment log stream ─────────────────────────────────────────

const SSE_MAX_DURATION_MS = 6 * 60 * 1000; // 6 minutes
// Fast cadence when polling is the only source; slow completeness sweep when
// live events arrive over Redis pub/sub.
const SSE_POLL_INTERVAL_MS = 1_500;
const SSE_SWEEP_INTERVAL_MS = 10_000;
const SSE_MAX_STREAMS_PER_USER = 3;
const SSE_MAX_STREAMS_PER_IP = 6;

export const sseDeploymentLogs = asyncHandler(async (req, res) => {
  const { deploymentId } = req.params;
  const project = req.project;

  const deployment = await getDeployment(deploymentId);
  if (!deployment || deployment.projectId.toString() !== project._id.toString()) {
    return res.status(404).end();
  }

  const userStreamKey = `sse:user:${req.session.user.id}`;
  const ipStreamKey = `sse:ip:${req.ip || 'unknown'}`;
  if (!(await acquireStreamSlot(userStreamKey, SSE_MAX_STREAMS_PER_USER))) {
    res.setHeader('Retry-After', '30');
    return res.status(429).end('Too many live log streams. Close another tab and try again.');
  }
  if (!(await acquireStreamSlot(ipStreamKey, SSE_MAX_STREAMS_PER_IP))) {
    await releaseStreamSlot(userStreamKey);
    res.setHeader('Retry-After', '30');
    return res.status(429).end('Too many live log streams from this network.');
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); // disable nginx buffering
  res.flushHeaders();

  let lastId = null;
  let closed = false;
  let poll = null;
  let unsubscribe = null;
  const sentEventIds = new Set(); // pub/sub + poll sweep may both deliver an event

  const closeStream = () => {
    if (closed) {
      return;
    }
    closed = true;
    if (poll) {
      clearInterval(poll);
    }
    if (unsubscribe) {
      unsubscribe();
    }
    releaseStreamSlot(userStreamKey).catch(() => {});
    releaseStreamSlot(ipStreamKey).catch(() => {});
  };

  req.on('close', closeStream);

  const sendEvent = (eventType, data) => {
    if (closed) {
      return;
    }
    res.write(`event: ${eventType}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  const sendProgress = createProgressSender(sendEvent);

  const sendLogEvent = (payload) => {
    if (sentEventIds.has(payload.id)) {
      return;
    }
    sentEventIds.add(payload.id);
    sendEvent('log', payload);
    // ObjectId hex strings order lexicographically by creation time.
    if (!lastId || payload.id > String(lastId)) {
      lastId = payload.id;
    }
  };

  // Send existing events first
  try {
    const existing = await getDeploymentEvents(deploymentId);
    for (const ev of existing) {
      sendLogEvent({
        id: ev._id.toString(),
        stage: ev.stage,
        level: ev.level,
        message: ev.messageRedacted,
        timestamp: ev.createdAt,
      });
    }

    // If already terminal, send status and close
    const currentDeployment = await getDeployment(deploymentId);
    if (isTerminal(currentDeployment?.status)) {
      sendEvent('status', { status: currentDeployment.status });
      closeStream();
      res.end();
      return;
    }
    // The page may have rendered an earlier stage than the one running now.
    sendProgress(currentDeployment?.status);
  } catch (err) {
    closeStream();
    throw err;
  }

  // Live push over Redis pub/sub when available; the DB poll below becomes a
  // slow completeness sweep (and stays the sole source when Redis is down).
  unsubscribe = subscribeDeployLogs(deploymentId, (payload) => {
    if (payload.type === 'status') {
      sendEvent('status', { status: payload.status });
      closeStream();
      res.end();
      return;
    }
    if (payload.type === 'progress') {
      sendProgress(payload.status);
      return;
    }
    if (payload.type === 'log') {
      const { id, stage, level, message, timestamp } = payload;
      sendLogEvent({ id, stage, level, message, timestamp });
    }
  });

  const deadline = Date.now() + SSE_MAX_DURATION_MS;
  const pollIntervalMs = unsubscribe ? SSE_SWEEP_INTERVAL_MS : SSE_POLL_INTERVAL_MS;

  poll = setInterval(async () => {
    if (closed || Date.now() > deadline) {
      clearInterval(poll);
      if (!closed) {
        sendEvent('timeout', { message: 'Log stream timed out.' });
        closeStream();
        res.end();
      }
      return;
    }

    try {
      const newEvents = await DeploymentEvent.find({
        deploymentId,
        ...(lastId ? { _id: { $gt: lastId } } : {}),
      })
        .sort({ _id: 1 })
        .limit(100)
        .lean();

      for (const ev of newEvents) {
        sendLogEvent({
          id: ev._id.toString(),
          stage: ev.stage,
          level: ev.level,
          message: ev.messageRedacted,
          timestamp: ev.createdAt,
        });
      }

      // Check if deployment reached terminal state
      const dep = await getDeployment(deploymentId);
      if (isTerminal(dep?.status)) {
        sendEvent('status', { status: dep.status });
        closeStream();
        res.end();
      } else {
        sendProgress(dep?.status);
      }
    } catch {
      // Non-fatal — keep polling
    }
  }, pollIntervalMs);
});
