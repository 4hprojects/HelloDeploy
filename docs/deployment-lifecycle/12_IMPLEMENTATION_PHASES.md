# Phase plan and gates

| Phase | Priority | Deliverable                                    | Gate                                       |
| ----- | -------- | ---------------------------------------------- | ------------------------------------------ |
| 0     | P0       | Audit, baseline, gap matrix                    | Actual code paths mapped                   |
| 1     | P0       | State, migrations, auth, operation contracts   | Legacy compatibility and policy tests      |
| 2     | P0       | Worker pause/resume/restart, routing, recovery | Lifecycle integration and crash tests      |
| 3     | P0       | Freeze, admission and cancellation             | All trigger paths and races tested         |
| 4     | P0       | Project UI, public 503                         | Accessible UI and routing tests            |
| 5     | P1       | Capacity, admin, bulk controls                 | No resource leaks, partial failure tests   |
| 6     | P1       | Audit, notifications, metrics                  | Durable history and redaction              |
| 7     | P2       | Scheduling and platform freeze                 | Timezone, dedupe and restrictions verified |
| 8     | P0       | Full regression, staging, fault injection      | Acceptance matrix evidence                 |
| 9     | P0       | Docs, rollout/rollback, PR                     | Review-ready and gates accurately reported |

Capacity admission and basic audit are core P0 dependencies, not deferred to phases 5–6. Test incrementally per phase; use feature flags default off until readiness. Planning estimate from approved discussion: approximately 6.5–13 hours of agent work and 120k–250k tokens, unmeasured and subject to audit; do not use as a hard budget or promise. Prioritize correctness; report actual usage if available. Commit coherent phase changes and update tracker after each phase; continue without approval between phases. If a phase is blocked, isolate and continue independent work; never skip a dependent safety gate.
