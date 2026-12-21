import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';

import { LifecycleOperation, LifecycleSchedule, Project } from '@hellodeploy/database';
import {
  DesiredRuntimeState,
  LifecycleSource,
  ProjectStatus,
  ScheduleKind,
} from '@hellodeploy/contracts';
import { startTestDb, stopTestDb, clearTestDb, objectId } from '../helpers/worker-db.js';
import { seedPausedProject, seedRunningProject } from '../helpers/lifecycle-fixtures.js';

const { runDueSchedules } = await import('../../apps/worker/src/lifecycle/scheduler.js');

const NOW = new Date('2026-01-05T09:00:30Z');
const DAILY = [0, 1, 2, 3, 4, 5, 6];

function makeDeps() {
  const jobs = [];
  return {
    jobs,
    deps: {
      getQueue: () => ({}),
      enqueueJob: async (_queue, jobType, payload, opts) => jobs.push({ jobType, payload, opts }),
    },
  };
}

function dailySchedule(project, overrides = {}) {
  return LifecycleSchedule.create({
    projectId: project._id,
    action: 'PAUSE',
    kind: ScheduleKind.RECURRING,
    timezone: 'UTC',
    localTime: '09:00',
    daysOfWeek: DAILY,
    nextRunAt: new Date('2026-01-05T09:00:00Z'),
    createdBy: project.ownerId,
    ...overrides,
  });
}

describe('lifecycle scheduler', () => {
  before(async () => {
    await startTestDb();
  });
  after(async () => {
    await stopTestDb();
  });
  beforeEach(async () => {
    await clearTestDb();
  });

  it('pauses a running app when a pause is due', async () => {
    const { project } = await seedRunningProject();
    await dailySchedule(project);
    await runDueSchedules({ deps: makeDeps().deps, now: NOW });
    const fresh = await Project.findById(project._id).lean();
    assert.equal(fresh.lifecycle.desiredState, DesiredRuntimeState.PAUSED);
  });

  it('records the operation as coming from the schedule', async () => {
    const { project } = await seedRunningProject();
    await dailySchedule(project);
    await runDueSchedules({ deps: makeDeps().deps, now: NOW });
    const operation = await LifecycleOperation.findOne({ projectId: project._id }).lean();
    assert.equal(operation.source, LifecycleSource.SCHEDULE);
  });

  it('queues the pause job for the worker', async () => {
    const { project } = await seedRunningProject();
    await dailySchedule(project);
    const { jobs, deps } = makeDeps();
    await runDueSchedules({ deps, now: NOW });
    assert.equal(jobs[0].jobType, 'PAUSE_APPLICATION');
  });

  it('moves a recurring schedule to its next run', async () => {
    const { project } = await seedRunningProject();
    const schedule = await dailySchedule(project);
    await runDueSchedules({ deps: makeDeps().deps, now: NOW });
    const fresh = await LifecycleSchedule.findById(schedule._id).lean();
    assert.equal(fresh.nextRunAt.toISOString(), '2026-01-06T09:00:00.000Z');
  });

  it('runs one occurrence once even when two workers race', async () => {
    const { project } = await seedRunningProject();
    await dailySchedule(project);
    await Promise.all([
      runDueSchedules({ deps: makeDeps().deps, now: NOW }),
      runDueSchedules({ deps: makeDeps().deps, now: NOW }),
    ]);
    assert.equal(await LifecycleOperation.countDocuments({ projectId: project._id }), 1);
  });

  it('runs only the latest missed occurrence after downtime', async () => {
    const { project } = await seedRunningProject();
    await dailySchedule(project, { nextRunAt: new Date('2026-01-01T09:00:00Z') });
    const summary = await runDueSchedules({ deps: makeDeps().deps, now: NOW });
    assert.deepEqual([summary.ran, summary.skippedOccurrences], [1, 4]);
  });

  it('records why a run was refused when the app is already paused', async () => {
    const { project } = await seedPausedProject();
    const schedule = await dailySchedule(project);
    await runDueSchedules({ deps: makeDeps().deps, now: NOW });
    const fresh = await LifecycleSchedule.findById(schedule._id).lean();
    assert.deepEqual(
      [fresh.lastResult.status, fresh.lastResult.code],
      ['REFUSED', 'INVALID_STATE'],
    );
  });

  it('never acts on a suspended project', async () => {
    const { project } = await seedRunningProject({ status: ProjectStatus.SUSPENDED });
    await dailySchedule(project);
    await runDueSchedules({ deps: makeDeps().deps, now: NOW });
    assert.equal(await LifecycleOperation.countDocuments({ projectId: project._id }), 0);
  });

  it('resumes a paused app on a due resume', async () => {
    const { project } = await seedPausedProject();
    await dailySchedule(project, { action: 'RESUME' });
    const { jobs, deps } = makeDeps();
    await runDueSchedules({ deps, now: NOW });
    assert.equal(jobs[0].jobType, 'RESUME_APPLICATION');
  });

  it('turns a one-time schedule off after it runs', async () => {
    const { project } = await seedRunningProject();
    const schedule = await dailySchedule(project, {
      kind: ScheduleKind.ONE_TIME,
      daysOfWeek: [],
      localDate: '2026-01-05',
      runAt: new Date('2026-01-05T09:00:00Z'),
    });
    await runDueSchedules({ deps: makeDeps().deps, now: NOW });
    const fresh = await LifecycleSchedule.findById(schedule._id).lean();
    assert.equal(fresh.enabled, false);
  });

  it('leaves a schedule that is not yet due alone', async () => {
    const { project } = await seedRunningProject();
    await dailySchedule(project, { nextRunAt: new Date('2026-01-05T10:00:00Z') });
    await runDueSchedules({ deps: makeDeps().deps, now: NOW });
    assert.equal(await LifecycleOperation.countDocuments({ projectId: project._id }), 0);
  });

  it('keeps the intent when the queue is down', async () => {
    const { project } = await seedRunningProject();
    await dailySchedule(project);
    await runDueSchedules({ deps: { getQueue: () => null, enqueueJob: async () => {} }, now: NOW });
    const operation = await LifecycleOperation.findOne({ projectId: project._id }).lean();
    assert.equal(operation.status, 'ACCEPTED');
  });

  it('ignores a schedule whose project is gone', async () => {
    await LifecycleSchedule.create({
      projectId: objectId(),
      action: 'PAUSE',
      kind: ScheduleKind.RECURRING,
      timezone: 'UTC',
      localTime: '09:00',
      daysOfWeek: DAILY,
      nextRunAt: new Date('2026-01-05T09:00:00Z'),
      createdBy: objectId(),
    });
    const summary = await runDueSchedules({ deps: makeDeps().deps, now: NOW });
    assert.equal(summary.refused, 1);
  });
});
