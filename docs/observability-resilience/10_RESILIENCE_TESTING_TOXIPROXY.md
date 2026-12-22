# 10 Resilience testing

## Isolation boundary

Toxiproxy runs in a disposable non-production network namespace/compose project with test-only dependencies, non-production credentials/dataset and unique project names. App under test points to proxy, proxy to test dependency only. Do not insert in production Cloudflare/Nginx/DB path, change host-wide firewall, kill production PM2/systemd/container, or connect to live MongoDB/Redis. Test harness validates network, environment marker, target identity and absence of production credentials; fail closed. No public proxy admin API. Bind locally or isolated network.

## Scenarios

| ID     | Fault                                                                | Expected behavior / evidence                                                                                |
| ------ | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| RES-01 | Redis live cache latency/disconnect                                  | hosted requests/deployments unaffected by new telemetry; stale/unknown live metric, bounded retry, recovery |
| RES-02 | SQLite history writer unavailable/locked/full using fixture volume   | bounded queue/backpressure, no app-write impact, explicit gap, restore and resume                           |
| RES-03 | test MongoDB dependency latency/timeout                              | existing app semantics preserved, no auth bypass, bounded errors, health recovery                           |
| RES-04 | network latency/jitter, timeout, connection reset or bandwidth limit | timeout/circuit/backoff, no retry storm, recovery recorded                                                  |
| RES-05 | collector restart/crash during flush                                 | lease/checkpoint recovery, idempotence or documented gaps                                                   |
| RES-06 | disposable container/process exits                                   | project health changes, correct attribution, existing supervised recovery                                   |
| RES-07 | test deployment fails / worker interrupted                           | existing deploy failure state/rollback behavior, no new false success, no duplicate job                     |
| RES-08 | Nginx telemetry log rotation/truncation                              | bounded replay, no cross-project leakage, coverage visible                                                  |
| RES-09 | SSE disconnect and reconnect, stale browser data                     | fallback snapshot, last sample, no duplicates/leaked data                                                   |
| RES-10 | alert evaluator/notification mock failure                            | no duplicate incidents, capped retry, delivery status separate                                              |

Toxiproxy is for TCP faults only; use test fixtures or disposable orchestration for process/disk/log failures. Use deterministic seeds and bounded fault parameters (example latency 200ms, fault duration 30s, timeout/reset test; calibrate). Never run on an unsupported environment.

## Procedure each case

1. Prove baseline healthy and capture test env identity, SHA, metrics.
2. Inject exactly one fault initially; record settings, expected behavior, start/end and telemetry.
3. Assert expected bounded degradation, authorization and alert behavior, then remove toxic in finally/trap even on failure.
4. Verify normal health, queue/drain, no permanent resource leak or unapproved data loss. Proposed recovery target <=2 minutes after fault removal for telemetry reconnect, validate per dependency. Report observed recovery time and gaps.
5. Teardown only owned disposable targets, verify no residual toxic/containers/network/test data. If cleanup fails stop subsequent scenarios and report.
   Combined cases after standalone passes. Report FAIL/ABORTED on unmet expectation, including logs redacted and exact reproducible command with dummy variables.
