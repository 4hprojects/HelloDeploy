# Observability operations runbook

For the HelloDeploy operator who enables, watches and rolls back the observability features after the PR is merged. Production runs from `/opt/hellodeploy` under systemd; every step that needs root is marked **sudo**.

## What ships, and what is off by default

| Piece                                                                                         | Where it runs                          | Default                                              | Turned on by                                                          |
| --------------------------------------------------------------------------------------------- | -------------------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------- |
| Traffic listener: per-project requests, errors, latency, bandwidth, 5-minute visitor estimate | worker                                 | off                                                  | `OBSERVABILITY_TRAFFIC_ENABLED=true` plus the nginx telemetry include |
| SQLite history: minute/hour/day rollups, retention, chart series, report list, disk forecast  | worker                                 | off                                                  | `OBSERVABILITY_HISTORY_ENABLED=true`                                  |
| Admin traffic panel, drill-down, capacity evidence, settings                                  | web                                    | shown, "Unavailable" until the worker publishes data | nothing to enable                                                     |
| Traffic alerts (project 5xx, p95, stale feed, history disk)                                   | worker, with the existing alert engine | evaluated only when traffic data exists              | nothing to enable                                                     |
| k6 runner and resilience workflows                                                            | operator machine, GitHub Actions       | never on the host                                    | see `PERFORMANCE_RUNBOOK.md`                                          |

With both flags off, the worker runs exactly as before. The admin page shows "Traffic is Unavailable" and capacity shows "Untested".

## Configuration

| Variable                            | Default                                         | Notes                                                         |
| ----------------------------------- | ----------------------------------------------- | ------------------------------------------------------------- |
| `OBSERVABILITY_TRAFFIC_ENABLED`     | `false`                                         | Worker. Needs `MONITORING_COLLECTOR_ENABLED=true` too.        |
| `OBSERVABILITY_TRAFFIC_PORT`        | `5514`                                          | Loopback UDP port; must match the nginx include.              |
| `OBSERVABILITY_HISTORY_ENABLED`     | `false`                                         | Worker.                                                       |
| `OBSERVABILITY_DB_PATH`             | `/var/lib/hellodeploy/observability/metrics.db` | Local disk, worker-owned, mode 0600.                          |
| `OBSERVABILITY_HISTORY_MIN_FREE_MB` | `1024`                                          | History writes pause below this; an alert opens.              |
| `PERF_TEST_ENVIRONMENT_MARKER`      | unset                                           | Web. Isolated test targets only. **Never set on production.** |

Policy (Admin → Overview → Settings, SUPER_ADMIN): retention of minute data (7 days), hour data (90), day data (365) and reports (365); 5xx thresholds 1 % / 5 %; p95 thresholds 500 / 1000 ms; minimum 100 requests; 300 s sustain; visitor cap 20 000 per project; and the `traffic` collector switch, which pauses ingestion without a restart. Shortening retention needs an explicit confirmation and is audited.

Sizing: about 188 bytes per stored row. The worst case for 12 projects plus platform and unknown, with traffic every minute and full retention, is about 158 MiB. Redis holds at most one visitor set per active project (capped, 10-minute TTL) plus chart series with TTLs of 5–120 minutes.

## Enable, in order

Do one step at a time, in a quiet window, and watch for at least 30 minutes before the next.

1. **Privacy text (OA-04).** Publish the approved visitor-hashing disclosure before step 3.
2. **History directory.** Nothing to do: the worker owns `/var/lib/hellodeploy` (checked 2026-12-22) and creates `observability/` with mode 0750 on first open.
3. **nginx include (OA-07), sudo.** From `/opt/hellodeploy`:
   `sudo infrastructure/nginx/install-telemetry.sh /opt/hellodeploy/.env`
   The script writes `/etc/nginx/conf.d/hellodeploy-telemetry.conf` and runs `nginx -t`. If the test fails, it restores the previous file and skips the reload. Until the worker listens, nginx sends to a closed loopback port. This costs nothing and nothing is logged.
4. **Traffic (OA-08).** Add `OBSERVABILITY_TRAFFIC_ENABLED=true` to the worker env, then `sudo systemctl restart hellodeploy-worker`. Check:
   - Admin → Traffic by project shows "Receiving" within a minute, and figures appear after the first minute closes.
   - `npm run monitoring:overhead` stays within budget: worker RSS increase ≤ 64 MiB, average CPU ≤ 5 % of one core.
   - "Telemetry dropped" stays at 0 or near it.
5. **History (OA-08).** Add `OBSERVABILITY_HISTORY_ENABLED=true`, then restart the worker. Check that `/var/lib/hellodeploy/observability/metrics.db` exists with mode 0600, and that the drill-down's 24h range fills after an hour.

## Watch

- Admin → Traffic: "Receiving", coverage notes, dropped count.
- Incidents: `monitoring:traffic` means the feed is stale. It is a coverage problem, not an app outage: check that the worker is running and that the nginx include is present. `project:errors:<id>` and `project:latency:<id>` fire only after the sustain window and above the minimum volume. `monitoring:history:disk` means writes are paused for lack of space.
- What to do for an alert: confirm the data is fresh, look at the project's recent deployments and health, decide the scope, then use the existing controls (pause, rollback). Nothing here restarts, rolls back or scales anything automatically.

## Known behaviour (from the resilience runs)

- While Redis is down, visitor estimates show "Live store unreachable". Requests still count in memory and reach history. Visitors recover on the first flush after Redis returns.
- While MongoDB is down, traffic keeps the last good project routes. New routes appear on the first refresh after MongoDB returns.
- A worker restart loses the telemetry sent during the gap, plus the first record after the restart. The cause is nginx's connected UDP socket, which reports the earlier "port unreachable" on its next send. The gap shows as uncovered minutes, never as zero traffic.
- A locked history file makes a write give up after 250 ms; it retries the next minute.

## Back up and restore the history

Run as the worker user:

```bash
sudo -u hellodeploy-worker node scripts/observability/history-backup.js backup \
  --db /var/lib/hellodeploy/observability/metrics.db --out /var/lib/hellodeploy/backups
```

To restore: stop the worker, verify the backup (`... history-backup.js verify --file <backup>`), remove `metrics.db`, `metrics.db-wal` and `metrics.db-shm`, copy the backup to `metrics.db`, restore owner `hellodeploy-worker` and mode 0600, then start the worker. The restore and a failed migration are rehearsed in `tests/observability/history-backup-script.test.js`.

## Roll back

Choose the smallest step that removes the problem. None of these touches deployments, the queue or hosted apps.

1. **Pause ingestion, no restart.** Settings → collectors → turn off `traffic`. The listener drops records and minutes show as uncovered.
2. **Turn a feature off.** Set `OBSERVABILITY_TRAFFIC_ENABLED=false` and/or `OBSERVABILITY_HISTORY_ENABLED=false`, then restart the worker. The admin page shows "Unavailable" again, and existing monitoring (host, containers, apps, incidents, Mongo history) carries on unchanged.
3. **Remove the nginx include, sudo.** `sudo infrastructure/nginx/install-telemetry.sh --remove`. This runs `nginx -t`, then reloads.
4. **Revert the code.** Deploy the previous release through the normal upgrade procedure. The SQLite file is self-contained. Leave it in place, or move it aside. Never delete Redis keys in bulk, and never flush Redis: it is shared with the deployment queue. All `obs:v1:*` keys expire on their own within two hours.

After any rollback, check the admin overview: services, deployment queue, sign-in, and that the incident strip has no stale traffic incidents. Stale project traffic incidents resolve or can be acknowledged; they never auto-clear while the feed is stale.
