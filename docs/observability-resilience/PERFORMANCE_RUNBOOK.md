# Performance test runbook (k6)

For the operator who runs the staged capacity milestones once an isolated staging target and a separate generator exist (OWNER_ACTIONS OA-03). Until then only the CI smoke runs, and AC-13 stays BLOCKED.

## Never

- Never point a run at production, at any platform domain, or at the HelloDeploy host itself (it is also the production host). The runner refuses these, but do not try to work around a refusal.
- Never set `PERF_TEST_ENVIRONMENT_MARKER` on production.
- Never run the generator on the target's machine for a milestone. A co-located run is recorded as `colocated` and is not capacity evidence.
- Never commit reports with real hostnames. The runner's sanitizer refuses labels that look like an address or a host name.

## Prerequisites

1. **Staging target.** A separate machine (or VM) running the candidate commit with synthetic data only. Configure it with:
   - `PERF_TEST_ENVIRONMENT_MARKER=<marker>` on the web unit (3–40 characters from a–z, 0–9 and -). Every response then carries `X-HelloDeploy-Test-Environment: <marker>`.
   - No real GitHub webhook secret, no notification credentials, no Cloudflare API token.
   - Nothing in front of it that redirects.
2. **Generator.** A different machine with k6 installed (`k6 version`) and Node 22, holding a checkout of this repository at the same commit.
3. **On the generator:** `export PERF_TARGET_ALLOWLIST=<staging host name>`. Only exact host names in this list are accepted.

## Stage order

Every stage requires a PASS report of the stage before it, for the same `--environment` label, in the same `--reports-dir`. Synthetic and co-located reports open no gate beyond smoke.

| Step | Profile      | Load                                                | Gate          |
| ---- | ------------ | --------------------------------------------------- | ------------- |
| 1    | `smoke`      | 2 VUs, 60 s                                         | none          |
| 2    | `load100`    | ramp to 100 VUs over 2 min, hold 10 min, 1 min down | smoke PASS    |
| 3    | `scale250`   | ramp to 250 VUs over 3 min, hold 10 min             | load100 PASS  |
| 4    | `scale500`   | ramp to 500 VUs over 4 min, hold 10 min             | scale250 PASS |
| opt. | `stress`     | 25/50/75/100 % of `--max-vus`, 3 min each           | load100 PASS  |
| opt. | `spike`      | 10 → `--max-vus` for 60 s → 10, 3 min recovery      | load100 PASS  |
| opt. | `breakpoint` | arrival rate 10 → `--max-rate` req/s over 20 min    | load100 PASS  |
| opt. | `soak`       | 50 VUs, 30 min                                      | load100 PASS  |
| opt. | `regression` | 50 VUs, 5 min, compared with the previous run       | smoke PASS    |

Hard caps: 500 VUs, 2000 req/s, 60 min per run, plus a wall-clock kill 2 minutes after the planned duration. The pass guard is p95 < 500 ms, p99 < 1000 ms, failed requests < 1 % and checks > 99 %. A run stops early when failed requests pass 10 % or p95 passes 3 s for 30 s.

If a stage fails: stop. Find the bottleneck from the report and the staging host's metrics, fix it, and repeat that stage. Do not move up.

## Commands

```bash
# 1. Check everything without sending load
node scripts/perf/run-k6.js --profile smoke --base-url https://<staging-host> \
  --marker <marker> --environment "staging" --dry-run

# 2. Run a stage (repeat per stage, in order)
node scripts/perf/run-k6.js --profile load100 --base-url https://<staging-host> \
  --marker <marker> --environment "staging" \
  --hardware "4 vCPU 8 GiB" --generator "separate 2 vCPU runner" \
  --resources staging-resources.json --bottleneck "none observed"
```

`--resources` takes a JSON file with the staging host's figures, read from its own monitoring during the hold phase:

```json
{
  "cpuCores": 4,
  "memoryTotalBytes": 8589934592,
  "baselineCpuPercent": 6,
  "peakCpuPercent": 48,
  "baselineMemoryBytes": 2147483648,
  "peakMemoryBytes": 3221225472
}
```

Without it, the dashboard shows the verified stage but no illustrative estimate.

Exit codes: 0 PASS (or a clean dry run), 1 FAIL or ABORTED, 2 refused before any load.

Between stages, let the target cool down. Confirm its `/health` and resource use are back to baseline before the next stage.

## Reports

Each run writes `perf-reports/<reportId>.json` and `.md`, sanitized, with a SHA-256 checksum. To show a report on the admin capacity panel, import it on the HelloDeploy host as the worker user:

```bash
sudo -u hellodeploy-worker node scripts/perf/import-report.js --file <report>.json
```

The worker republishes the report list within a minute. Reports are kept for the policy's report retention (365 days by default).

## What a pass means

A PASS holds only for the tested commit, workload (public read routes), dataset and hardware. Virtual users are simulated clients, not real visitors, and requests per second are not users per second. Do not quote a milestone as production capacity.
