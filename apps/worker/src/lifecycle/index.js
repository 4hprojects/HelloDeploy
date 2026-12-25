import { JobType, validateJobPayload } from '@hellodeploy/contracts';

import { handlePauseApplication } from './pause.js';
import { handleResumeApplication } from './resume.js';
import { handleRestartApplication } from './restart.js';
import { handleResizeApplication } from './resize.js';
import { reconcileLifecycleState } from './reconcile.js';

/**
 * Lifecycle queue processor. A contract mismatch throws so BullMQ marks the
 * job failed instead of completing it silently.
 *
 * @param {import('bullmq').Job} job
 */
export async function processLifecycleJob(job) {
  validateJobPayload(job.name, job.data);
  switch (job.name) {
    case JobType.PAUSE_APPLICATION:
      return handlePauseApplication(job);
    case JobType.RESUME_APPLICATION:
      return handleResumeApplication(job);
    case JobType.RESTART_APPLICATION:
      return handleRestartApplication(job);
    case JobType.RESIZE_APPLICATION:
      return handleResizeApplication(job);
    case JobType.RECONCILE_APPLICATION_STATE:
      return reconcileLifecycleState();
    default:
      throw new Error(`Unknown lifecycle job type: ${job.name}`);
  }
}
