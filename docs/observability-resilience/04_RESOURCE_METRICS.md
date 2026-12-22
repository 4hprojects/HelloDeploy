# 04 Resource and operational metrics

## Catalog

| Metric                | Scope               | Semantics                                                                                        |
| --------------------- | ------------------- | ------------------------------------------------------------------------------------------------ |
| CPU                   | host/project        | delta busy/total for host; runtime CPU normalized to cores, explicitly show % basis              |
| Memory                | host/project        | bytes used/available; host available memory not simply free; runtime working set/RSS with source |
| Disk                  | host/volumes        | capacity, free bytes, inodes, I/O deltas if available                                            |
| Network               | host/runtime        | byte-counter deltas per second; avoid host+container double-count                                |
| Runtime               | project/environment | container/process health, uptime, restart count, configured limits                               |
| Platform dependencies | service             | MongoDB, Redis, worker, queue, Nginx, tunnel and builder health if exposed                       |
| Deployments           | project             | status, duration, queue wait, success/failure, existing rollback outcome                         |
| Collector             | source              | last success, duration, errors, lag, dropped events, storage size, heartbeat                     |

Reconcile project identity by deployment metadata. Multi-container applications aggregate only owned containers; mark shared services separately. No raw container environment or command output. CPU percentages can exceed 100% per core; show basis and number of logical cores. Reset/delta protection for reboot, counter wrap and container replacement. Project memory sums can double-count shared pages; disclose method. Limits are not utilization. Distinguish missing, stale, unsupported, degraded and healthy.

## Polling

Reuse existing collector; proposed initial defaults aligned with prior approved dashboard: cached host/project resource refresh 15s, disk/services 30s, charts query 60s. Keep collection intervals separate from browser polling; do not sample per tab. Resource probes stagger and use low bounded concurrency; query timeout shorter than interval; skip overlap, backoff on repeated failure. Use monotonic elapsed time for rates and wall-clock UTC for samples. Gauge rollups preserve min/max/sum/count; counters preserve increments. Never replace unknown with zero.

## Resource budget

Small existing self-hosted infrastructure is a design constraint; actual CPU/RAM/disk baseline during audit. Proposed acceptance: p95 collector peak working set <=128 MiB above baseline, average CPU <=5% of one logical core during ordinary traffic, no >5% median or p95 latency regression under same controlled load, bounded SQLite growth and collection backlog. Calibrate against audit and measurements; if budget fails optimize before enabling. Keep the current production service untouched.
