#!/usr/bin/env node
/**
 * Import a sanitized performance report into the observability history, so
 * the admin capacity panel can show it (the worker republishes the list
 * within a minute).
 *
 *   node scripts/perf/import-report.js --file perf-reports/<reportId>.json \
 *     [--db /var/lib/hellodeploy/observability/metrics.db] [--report-days 365]
 *
 * Run as the worker user on the host that owns the history file. The report
 * is sanitized again before it is written; a report that fails is refused
 * whole. Exit: 0 imported, 1 refused or failed.
 */
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import {
  OBSERVABILITY_POLICY_DEFAULTS,
  OBSERVABILITY_POLICY_LIMITS,
  sanitizePerformanceReport,
} from '@hellodeploy/contracts';

import { openHistoryStore } from '../../apps/worker/src/observability/history-store.js';

const { values: args } = parseArgs({
  options: {
    file: { type: 'string' },
    db: {
      type: 'string',
      default: process.env.OBSERVABILITY_DB_PATH ?? '/var/lib/hellodeploy/observability/metrics.db',
    },
    'report-days': {
      type: 'string',
      default: String(OBSERVABILITY_POLICY_DEFAULTS.retention.reportDays),
    },
  },
});

try {
  process.exitCode = await importReport(args);
} catch (error) {
  console.error(`[perf] import failed: ${error.message}`);
  process.exitCode = 1;
}

async function importReport({ file, db, 'report-days': reportDaysText }) {
  if (!file) {
    console.error('[perf] --file is required');
    return 1;
  }
  const limits = OBSERVABILITY_POLICY_LIMITS.retention.reportDays;
  const reportDays = Number(reportDaysText);
  if (!Number.isInteger(reportDays) || reportDays < limits.min || reportDays > limits.max) {
    console.error(`[perf] --report-days must be an integer from ${limits.min} to ${limits.max}`);
    return 1;
  }
  const checked = sanitizePerformanceReport(JSON.parse(await readFile(file, 'utf8')));
  if (!checked.ok) {
    console.error(`[perf] refused: ${checked.errors.join('; ')}`);
    return 1;
  }
  const store = await openHistoryStore({ path: db });
  try {
    if (!(await store.insertReport(checked.report, reportDays))) {
      const reason = store.status.lastError ?? 'disk guard: not enough free space';
      console.error(`[perf] not written: ${reason}`);
      return 1;
    }
  } finally {
    store.close();
  }
  console.log(
    `[perf] imported ${checked.report.reportId} (${checked.report.result}), kept ${reportDays} days`,
  );
  return 0;
}
