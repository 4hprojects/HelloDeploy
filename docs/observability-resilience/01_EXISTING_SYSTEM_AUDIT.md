# 01 Mandatory read-only audit

## Rules

Check AGENTS.md, CLAUDE.md, git status, branch, HEAD and existing uncommitted changes before any edit. Do not reset, stash, overwrite or disturb user changes. Record commit SHA, dates, accessible environments and uncertainty. Use read-only commands; never print secrets, raw cookies or full .env files. No probing live endpoints with load or fault tools. Do not claim a server audit from repository files alone.

## Evidence inventory

| Area            | Inspect                                                              | Capture                                                                |
| --------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Runtime         | package manifests, lockfile, engine, workspaces, deployment docs     | actual Node/Express/EJS, runtime support                               |
| Observability   | package @hellodeploy/observability if present, logs, host collector  | paths, interfaces, unit conventions, sample cadence, existing tests    |
| Admin           | routes/middleware/templates/assets and SSE                           | existing authorization, layout, refresh, status/card APIs              |
| Traffic         | Nginx config templates/log format, proxy chain, domains, Cloudflare  | canonical routing ID, access-log permissions/rotation, trusted proxies |
| Deployment      | worker, Redis/BullMQ, deployment lifecycle, pause/rollback, builder  | events, retries and existing controls                                  |
| Runtime metrics | PM2, Docker, systemd, host agent, container limits                   | process mapping, allowed APIs, privileged boundaries                   |
| Data            | Mongo models, Redis namespace, SQLite usage, backup policy           | persistence strategy, migration constraints, TTL, memory policy        |
| Testing         | unit/integration/E2E, CI, staging, fixtures                          | exact commands, known failures, existing reports                       |
| Infrastructure  | read-only OS/disk/RAM/cgroup metrics if available                    | actual capacity, service dependencies, generator separation            |
| Security        | session auth, RBAC, CSRF, audit logging, secrets, network boundaries | fail-closed controls and vulnerabilities                               |
| Operations      | service restarts, backup/restore, incident/runbook, alerts           | staging isolation, deployment rollback, maintenance                    |
| Prior work      | merged/open PRs and existing observability docs                      | reuse vs extend vs defer                                               |

Search identifiers: observability, health, metrics, status, logs, SSE, admin, cpu, memory, disk, nginx, access_log, projectId, container, redis, queue, deployment, rollback, alert, sqlite, k6. Use repository-native file search and git history; avoid broad sensitive source output.

## Audit outputs

Fill AUDIT_REPORT.md with verified findings (path/line, command, result), existing feature inventory, gaps mapped to ORF-01..10, architecture delta, test baseline, risks ranked critical/high/medium/low, affected files, dependency compatibility, migration/rollback, proposed thresholds, and revised phase estimates. Record unavailable access explicitly and create owner actions. Present concise recommended action plan for one approval; do not implement until audit review. If a feature exists and passes acceptance, reuse it and mark evidenced, not duplicate it.
