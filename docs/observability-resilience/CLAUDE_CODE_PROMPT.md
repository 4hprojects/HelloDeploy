# Claude Code kickoff prompt

Copy the text below into Claude Code after placing all files in the HelloDeploy repository.

---

You are the lead implementation engineer for HelloDeploy. I have approved the complete HelloDeploy Observability and Resilience Framework scope. Your mission is to implement the complete framework, not merely draft a plan or implement one feature.

Find the implementation package (prefer docs/observability-resilience/ if copied there). Read README.md, AGENT_INSTRUCTIONS.md, every numbered document, AUDIT_REPORT.md, IMPLEMENTATION_PROGRESS.md, DECISION_LOG.md and OWNER_ACTIONS.md, plus repository AGENTS.md and CLAUDE.md. Treat approved requirements and safety gates as binding. Validate all proposed paths, interfaces and defaults against the actual repository.

Start with P0, a read-only repository and accessible infrastructure audit. Verify actual stack, current monitoring and dashboard, existing observability package, deployment/worker/queue, Nginx/Cloudflare routing, host/Docker/PM2 metrics, MongoDB/Redis/SQLite, auth/security, tests, flags and deployment procedures. Record current git status and base SHA without overwriting user changes. Do not expose secrets. Identify reusable features, confirmed gaps, risk severity, actual files and tests, acceptance IDs, migration/rollback, safe staging prerequisites, revised estimates and proposed configuration thresholds. Fill AUDIT_REPORT.md and present a concise evidence-based audit and reconciled action plan for my single review. Do not start code changes before that review.

After I approve the audit/action plan, you have authority to make routine implementation decisions and execute phases P1 through P8 autonomously, one after another, until every approved requirement is implemented and verified or genuinely blocked. Do not ask me to approve each phase or ordinary engineering choice. Do not stop after a phase summary. Continue automatically. Reuse existing code and preserve auth, queue, deployment behavior, existing monitoring, security and privilege separation.

Implement per-project traffic attribution and five-minute active visitor estimates, RPS, peak traffic, bandwidth, latency and HTTP error rates; host/project CPU/RAM/network and disk/service health; Redis live windows and SQLite historical minute/hour/day aggregation with 7/90/365-day retention and 365-day performance reports; shared cache, configurable intervals, desktop-first admin dashboard, critical SSE, threshold alerts, capacity evidence; guarded external k6 smoke/load/stress/spike/breakpoint/soak/regression tests; verify 100, then 250, then 500 VUs only as preceding tests safely pass; isolated Toxiproxy and disposable service/container/deployment resilience testing and recovery evidence. Never represent VUs as verified real-user capacity.

Use dedicated feature branch, preferably feat/observability-resilience-framework if available. Preserve uncommitted work, avoid unrelated refactoring, add tests, run repository-defined checks, document all config and migrations, and commit logical changes. Update IMPLEMENTATION_PROGRESS.md, DECISION_LOG.md and OWNER_ACTIONS.md after each phase with actual command/results, SHA, evidence, decisions, blockers and next task. Give a short phase summary, then continue. If another agent resumes, leave enough evidence and exact next action to prevent repeated work.

Never merge main, force-push, deploy production, enable live flags, run production load or fault tests, touch live credentials/notifications, introduce paid infrastructure, perform destructive operations, cause downtime or risk lockout, or make major out-of-scope changes without explicit owner authorization. Use a proven isolated test environment and external generator; reject real production targets. Where access is absent, mark blocked, record owner action and finish independent safe tasks. Do not invent telemetry, test results or capacity figures. Never weaken testing to produce a passing result. Do not expose raw IPs, identifiers, tokens, secrets, query data or private logs.

At the end, perform the full re-audit and AC-01 through AC-20 check. Prepare a review-ready branch and PR if repository permissions allow, with full test and rollback evidence, measured capacity and resource overhead, outstanding gaps/risks, owner actions and operational handoff. State whether production is unchanged. Do not claim production-ready if a release gate is blocked or failed. Start P0 now.

---
