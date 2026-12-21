import { LifecycleOperation, LifecycleSchedule, Project } from '@hellodeploy/database';
import {
  AuditOutcome,
  DesiredRuntimeState,
  JobType,
  LifecycleAction,
  LifecycleOperationStatus,
  LifecycleSource,
  RuntimeState,
  ScheduleKind,
  getLifecycleActionAvailability,
  latestDueRun,
  nextScheduleRun,
} from '@hellodeploy/contracts';
import { logger, writeAuditEvent } from '@hellodeploy/observability';
import { enqueueJob } from '@hellodeploy/queue';

import { getWorkerLifecycleQueue } from '../queue/worker-queue.js';

/**
 * Runs due lifecycle schedules. Each due schedule is claimed by moving its
 * `nextRunAt` forward with a conditional update, so a run happens at most
 * once even with two workers. After downtime only the latest missed run
 * happens; older ones are counted as skipped and never replayed. A run goes
 * through the same policy as the owner's own request (archived, suspended,
 * already paused, pending operation) and records why when it is refused.
 */

const MAX_SCHEDULES_PER_PASS = 50;

const JOB_FOR_ACTION = Object.freeze({
  [LifecycleAction.PAUSE]: JobType.PAUSE_APPLICATION,
  [LifecycleAction.RESUME]: JobType.RESUME_APPLICATION,
});

const OBSERVED_FOR_ACTION = Object.freeze({
  [LifecycleAction.PAUSE]: RuntimeState.PAUSING,
  [LifecycleAction.RESUME]: RuntimeState.RESUMING,
});

const defaultDeps = { getQueue: getWorkerLifecycleQueue, enqueueJob };

/** @returns {Promise<{ ran: number, refused: number, skippedOccurrences: number }>} */
export async function runDueSchedules({ deps = {}, now = new Date() } = {}) {
  const resolved = { ...defaultDeps, ...deps };
  const summary = { ran: 0, refused: 0, skippedOccurrences: 0 };
  const due = await LifecycleSchedule.find({ enabled: true, nextRunAt: { $lte: now } })
    .sort({ nextRunAt: 1 })
    .limit(MAX_SCHEDULES_PER_PASS)
    .lean();
  for (const schedule of due) {
    try {
      await runSchedule(schedule, resolved, now, summary);
    } catch (error) {
      logger.error('Lifecycle scheduler: run failed', {
        scheduleId: schedule._id.toString(),
        projectId: schedule.projectId.toString(),
        error: error.message,
      });
    }
  }
  return summary;
}

async function runSchedule(schedule, deps, now, summary) {
  const occurrence = latestDueRun(schedule, now.getTime());
  if (!occurrence) {
    return;
  }
  const following =
    schedule.kind === ScheduleKind.ONE_TIME ? null : nextScheduleRun(schedule, now.getTime());
  const occurrenceKey = `schedule:${schedule._id}:${occurrence.runAt.getTime()}`;
  const claimed = await LifecycleSchedule.updateOne(
    { _id: schedule._id, enabled: true, nextRunAt: schedule.nextRunAt },
    {
      $set: {
        nextRunAt: following,
        enabled: Boolean(following),
        lastOccurrenceKey: occurrenceKey,
        lastRunAt: now,
      },
    },
  );
  if (claimed.modifiedCount === 0) {
    return;
  }
  summary.skippedOccurrences += occurrence.skipped;

  const action = schedule.action;
  const outcome = await requestScheduledOperation({
    schedule,
    action,
    occurrenceKey,
    deps,
    now,
  });
  await LifecycleSchedule.updateOne(
    { _id: schedule._id },
    {
      $set: {
        lastResult: {
          status: outcome.ok ? 'REQUESTED' : 'REFUSED',
          code: outcome.code ?? null,
          message: outcome.message ?? null,
          skippedOccurrences: occurrence.skipped,
        },
      },
    },
  );
  if (outcome.ok) {
    summary.ran += 1;
  } else {
    summary.refused += 1;
  }
  await writeAuditEvent({
    action: `project.lifecycle.${action.toLowerCase()}.requested`,
    outcome: outcome.ok ? AuditOutcome.SUCCESS : AuditOutcome.DENIED,
    actorId: null,
    actorRole: 'schedule',
    targetType: 'project',
    targetId: schedule.projectId.toString(),
    correlationId: occurrenceKey,
    metadata: {
      scheduleId: schedule._id.toString(),
      scheduledFor: occurrence.runAt.toISOString(),
      skippedOccurrences: occurrence.skipped,
      operationId: outcome.operationId ?? null,
      refusalCode: outcome.code ?? null,
    },
  });
}

async function requestScheduledOperation({ schedule, action, occurrenceKey, deps, now }) {
  const project = await Project.findById(schedule.projectId).lean();
  if (!project) {
    return { ok: false, code: 'INVALID_STATE', message: 'Project not found.' };
  }
  const availability = getLifecycleActionAvailability(project, { role: 'OWNER' });
  const decision = action === LifecycleAction.PAUSE ? availability.pause : availability.resume;
  if (!decision.allowed) {
    return { ok: false, code: decision.code, message: decision.reason };
  }

  const currentVersion = project.lifecycle?.version ?? 0;
  let operation;
  try {
    operation = await LifecycleOperation.create({
      projectId: project._id,
      action,
      source: LifecycleSource.SCHEDULE,
      fenceVersion: currentVersion + 1,
      idempotencyKey: occurrenceKey,
      correlationId: occurrenceKey,
      scheduleId: schedule._id,
      reason: action === LifecycleAction.PAUSE ? 'Scheduled pause.' : 'Scheduled resume.',
      deploymentId: action === LifecycleAction.RESUME ? project.activeDeploymentId : null,
      resumeMode: action === LifecycleAction.RESUME ? 'RETAINED' : null,
    });
  } catch (error) {
    if (error?.code === 11000) {
      return { ok: false, code: 'DUPLICATE', message: 'This run was already requested.' };
    }
    throw error;
  }

  const set = {
    'lifecycle.version': currentVersion + 1,
    'lifecycle.observedState': OBSERVED_FOR_ACTION[action],
    'lifecycle.pendingOperationId': operation._id,
    'lifecycle.lastOperationId': operation._id,
    'lifecycle.lastError': null,
    'lifecycle.observedAt': now,
  };
  if (action === LifecycleAction.PAUSE) {
    Object.assign(set, {
      'lifecycle.desiredState': DesiredRuntimeState.PAUSED,
      'lifecycle.pausedAt': now,
      'lifecycle.pausedBy': null,
      'lifecycle.pauseReason': 'Scheduled pause.',
      'lifecycle.pauseSource': LifecycleSource.SCHEDULE,
    });
  }
  const versionMatch =
    currentVersion === 0
      ? { $or: [{ 'lifecycle.version': 0 }, { 'lifecycle.version': { $exists: false } }] }
      : { 'lifecycle.version': currentVersion };
  const claimed = await Project.updateOne(
    { _id: project._id, ...versionMatch, 'lifecycle.pendingOperationId': null },
    { $set: set },
  );
  if (claimed.matchedCount === 0) {
    await LifecycleOperation.updateOne(
      { _id: operation._id },
      { $set: { status: LifecycleOperationStatus.CANCELLED, stage: 'CONFLICT', completedAt: now } },
    );
    return {
      ok: false,
      code: 'OPERATION_CONFLICT',
      message: 'Another lifecycle change was accepted first.',
    };
  }

  // The intent is durable now; if Redis is down the reconciler dispatches it.
  const queue = deps.getQueue();
  if (queue) {
    await deps.enqueueJob(
      queue,
      JOB_FOR_ACTION[action],
      {
        version: 1,
        correlationId: occurrenceKey,
        actorId: 'schedule',
        actorRole: 'schedule',
        projectId: project._id.toString(),
        operationId: operation._id.toString(),
      },
      { jobId: `lifecycle-${operation._id}` },
    );
    await LifecycleOperation.updateOne({ _id: operation._id }, { $set: { dispatchedAt: now } });
  }
  return { ok: true, operationId: operation._id.toString() };
}
