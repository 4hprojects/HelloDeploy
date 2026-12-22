# 08 Capacity intelligence

## Measure, do not speculate

Capacity is measured under a defined workload and environment. Show virtual users (VU), arrival rate, successful requests/sec, latency distribution, error rate, duration, dataset, read/write mix, cache state, dependency behavior, generator saturation, commit SHA and hardware. An idle VU is not an active visitor, a distinct visitor is not concurrent in-flight requests, and requests/sec is not users/sec.

## Evidence model

- Baseline host/runtime idle and representative workload CPU, available RAM, disk, queue, network, dependency response.
- Repeat k6 stages for 100, 250 and 500 concurrent VUs; advance only after prior thresholds and stability pass. If a lower milestone fails, stop, identify bottleneck, remediate and repeat.
- Mark result PASS/FAIL/ABORTED/NOT_RUN, with thresholds and environment. A pass is bounded to the workload/commit/setup tested. Do not extrapolate production SLA.
- Record per-project resource use and shared platform overhead; compare aggregate vs host utilization, leave unattributed usage visible.

## Proposed planning formulas

headroomCPU = max(0, target CPU budget - observed CPU); memory headroom = available RAM - configured reserve; capacity estimate = minimum of defensible resource-specific estimates derived from measured per-workload increments. Explicit units, reserve and uncertainty. Default planning reserve 25% proposed, not a guaranteed capacity limit. For nonlinear saturation, refuse linear extrapolation; decide next measured stage. Compare latency/error ceilings and queue trend, not CPU alone. Disk forecast = free bytes / observed positive growth/day only when enough history and positive trend. No automated provisioning or resource limits change.

## UI

Show last verified capacity and timestamp/commit, throughput/latency/error and bottleneck. Separately show illustrative estimate with inputs/assumptions, unavailable if insufficient sample. Include trend and recommended next test. Report regression relative to comparable baseline, not mismatched workloads.
