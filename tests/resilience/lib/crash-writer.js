// Child process for RES-05: writes traffic minutes one by one and announces
// when half are in, so the parent can SIGKILL it in the middle of the run.
import { emptyHistogram } from '@hellodeploy/contracts';

import { openHistoryStore } from '../../../apps/worker/src/observability/history-store.js';

const [path, startText] = process.argv.slice(2);
const start = Number(startText);
const store = await openHistoryStore({ path, readFreeBytes: async () => 1e12 });

for (let m = 0; m < 60; m += 1) {
  const histogram = emptyHistogram();
  histogram[3] = 10;
  const startMs = start + m * 60_000;
  await store.writeTrafficMinutes({
    ingest: [{ startMs, coveredSeconds: 60, quality: 'complete', scopes: 1 }],
    buckets: [
      {
        scopeId: 'p1',
        startMs,
        requests: 10,
        status: { '1xx': 0, '2xx': 10, '3xx': 0, '4xx': 0, '5xx': 0 },
        durationSumMs: 500,
        histogram,
        upstreamSumMs: 400,
        upstreamCount: 10,
        bytesIn: 100,
        bytesOut: 1000,
        classes: { human: 10, bot: 0, unknown: 0 },
        peakRps: 2,
        coveredSeconds: 60,
        quality: 'complete',
      },
    ],
  });
  if (m === 30) {
    process.stdout.write('half\n');
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
}
process.stdout.write('done\n');
