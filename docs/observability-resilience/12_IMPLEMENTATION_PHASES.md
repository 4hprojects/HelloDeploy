# 12 Implementation phases

Estimates are planning ranges for agent-assisted development after audit, not guarantees. One primary agent works sequentially with persistent handoff. Token estimates include approximate combined analysis/coding/test feedback per phase and depend on repository size, tool context and retries; not a cost guarantee.

| Phase                      | Priority | Deliverables / dependencies                                                   | Estimated focused hours | Estimated tokens |
| -------------------------- | -------- | ----------------------------------------------------------------------------- | ----------------------: | ---------------: |
| ORF-P0 Audit               | P0       | inventory, baseline, action plan, review                                      |                     4-8 |          25k-50k |
| ORF-P1 Foundation          | P0       | validated contracts, flags, collector/shared cache, mapping, unit tests       |                    6-12 |          35k-70k |
| ORF-P2 Traffic & resources | P0       | 5-min visitor estimates, ingress and host/project metrics, coverage           |                   10-18 |         55k-100k |
| ORF-P3 History             | P0       | SQLite migration, rollups, retention, backup                                  |                    8-14 |          45k-80k |
| ORF-P4 Admin & alerts      | P0       | admin API/UI, SSE, alert state/config and audit                               |                   10-18 |         55k-100k |
| ORF-P5 Capacity            | P1       | evidence model, trend/estimates, report display                               |                    5-10 |          25k-55k |
| ORF-P6 k6                  | P1       | guarded runner, profiles, report automation, controlled staging runs          |                    6-12 |          35k-65k |
| ORF-P7 Resilience          | P1       | isolated Toxiproxy scenarios, process/DB fixtures and cleanup                 |                    6-12 |          35k-65k |
| ORF-P8 Release readiness   | P0 gate  | re-audit, full regression, security, overhead, operational docs, PR           |                    6-12 |          35k-70k |
| Total                      |          | excludes owner waiting / infrastructure provisioning / long test elapsed time |                  61-116 |        345k-655k |

Suggested calendar 2-4 weeks depending on access, test duration, defect count and agent availability. P0 safeguards cannot be deferred to release. P1 items are part of approved complete framework, not optional omissions. Re-estimate with evidence after audit. If 250/500 stage fails or no safe staging available, framework implementation can be reviewed but production capacity remains unverified; do not mark release gate complete.

## Phase execution

Before each phase: inspect affected code, review previous tests, confirm acceptance IDs, choose minimal compatible changes. During: implement, add unit/integration/negative tests, run relevant scripts, update docs and migration/rollback. After: check requirements, capture actual pass/fail, git diff and secret checks, commit logical changes and update tracker/decision log. Continue without ordinary confirmations after audit review. If blocked, do unaffected work and record concrete owner action; never bypass safety. Run full checks at P8.

## Dependencies

P0 -> P1 -> P2 -> P3 -> P4 -> P5 -> P6 -> P7 -> P8. Tests developed alongside features. API/dashboard may use fixture-backed data during P1-P3 but must consume real services before acceptance. Baseline tests before behavioral changes; test runner may be developed earlier but full tests require isolation and reports.
