# Test and acceptance matrix

For each ID record automated test path, command, result, staging evidence or blocker. Unit: policy precedence, state machine, idempotency, schedule DST, allocation. Integration: Mongo/Redis recovery, job fencing, worker adapters, Nginx helper and role guards. End-to-end: dashboard actions and public HTTP on test project. Fault injection: crash after intent, route, stop, reservation, start, health and activation; restart worker/host in controlled staging only. Test concurrent requests and cross-project isolation. Regression: deploy, retry, rollback, maintenance, archive, suspend, quota, GitHub/hooks, domain management, all enabled runtimes. Run repository lint, format, tests and build as applicable. Never use real customer traffic or secrets for destructive testing.

| ID    | Pass condition                                                                           |
| ----- | ---------------------------------------------------------------------------------------- |
| LC-01 | Owner pauses eligible running project; observed paused only after verification           |
| LC-02 | Runtime processes stopped; actual CPU/RAM usage no longer attributed                     |
| LC-03 | Settings, secrets, domains, history and supported data retained                          |
| LC-04 | Paused project remains stopped after controlled host reboot                              |
| LC-05 | Exact retained release resumes without rebuild; health before traffic                    |
| LC-06 | Auto deployment cannot restart paused app                                                |
| LC-07 | Hooks/manual/retry/approval/internal triggers obey restrictions                          |
| LC-08 | Freeze preserves running website; no new activation outside defined critical section     |
| LC-09 | Admin restriction cannot be bypassed; voluntary state preserved                          |
| LC-10 | All project routes return 503/no-store while paused, resume restores appropriate routing |
| LC-11 | Resume failure/missing image/low capacity handled safely                                 |
| LC-12 | Capacity reservations and ports consistent under concurrency/retry                       |
| LC-13 | Unauthorized and cross-project operations rejected                                       |
| LC-14 | Pause/deploy/rollback races safely handled; no stale activation                          |
| LC-15 | Audits and operation history accurate, secret-free                                       |
| LC-16 | Retained release pinned through cleanup and restart                                      |
| LC-17 | Scheduled operations respect timezone, dedupe, capacity and admin policy                 |
| LC-18 | Existing deployment/rollback/maintenance regressions pass                                |
| LC-19 | Desktop/mobile/keyboard interface verified                                               |
| LC-20 | Platform infrastructure cannot be paused through project endpoints                       |
| LC-21 | Redis/Mongo/worker failure and reconciliation verified                                   |
| LC-22 | Bulk partial failures isolated; platform freeze does not erase project freeze            |
| LC-23 | Missed commits never automatically replayed; explicit deployment works after unfreeze    |

Do not mark physical host reboot, public ingress or production capacity tests passed based on mocks. Mark BLOCKED with exact missing environment, command and owner action.
