# 14 Release, rollback and handoff

## Branch and PR

Use dedicated branch (suggested feat/observability-resilience-framework), verify current branch and branch policy. Never merge main, force-push, deploy production, change live flags or modify system services without owner approval. Push branch/open PR only if repository policy and credentials allow. Include summary, ORF/AC mapping, test commands, evidence, changed schema/config, risk and rollback. Do not include private logs, credentials, real visitor identifiers or enormous generated artifacts.

## Staged rollout proposal

1. Local disposable full tests; flag-off existing behavior.
2. Staging backup and test migration/restore; enable collector read-only, confirm attribution and load budget.
3. Staging traffic/history enable, compare trusted counters and coverage, verify retention.
4. Staging admin/alerts, simulate stale and incident lifecycle.
5. Staging external capacity and fault tests after environment isolation proof; publish honest sanitized evidence.
6. Owner reviews PR, real capacity evidence, staging results, security, operational dependencies and rollout/rollback. Only owner authorizes production window.
7. Production rollout by authorized operator: take backup, deploy under disabled new flags, verify baseline, progressively enable collector/history/dashboard/alerts. Observe each interval and rollback if guard breached. No production load/fault tests as part of this plan.

## Rollback

Disable affected feature through existing authorized flag/config procedure, keep original monitoring and hosted traffic. Stop only new collector/test processes through known service owner. Revert candidate commit or restore known-good artifact using existing deployment process. For additive migrations, prefer leaving compatible schema; restore SQLite snapshot in approved maintenance window if needed. Preserve incident and test evidence securely. Never globally flush Redis or drop MongoDB/SQLite data. Check app health, deployment queue, auth, resource budget, stale UI and alert state after rollback. Document actual rollback test, not just instructions.

## Owner handoff

Final report includes implemented/reused/deferred/blocked features, commit/PR, verification matrix, measured overhead, capacity profile(s) and limitations, retention sizing, isolated failure recovery, operator steps, rollback, residual risks, decisions, owner actions and next iteration. Mark production not deployed. Provide short phase summaries and final ready-for-review status, not unsupported capacity guarantees.
