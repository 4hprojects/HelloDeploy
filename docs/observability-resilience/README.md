# HelloDeploy Observability and Resilience Framework

Version 1.0 | Approved scope: 2026-12-22 | Implementation specification

## Purpose

Extend HelloDeploy's existing monitoring into a platform-native observability, capacity verification and resilience framework. Measure real traffic, host and project resource use, prove tested capacity, and detect failures without risking production. This is a specification, not an implemented or tested feature.

## Start here

1. Copy this directory into the HelloDeploy repository under a new documentation path such as `docs/observability-resilience/`, preserving existing documents.
2. Read AGENT_INSTRUCTIONS.md and 00_MASTER_PLAN.md, then every numbered document.
3. Run the read-only audit in 01_EXISTING_SYSTEM_AUDIT.md and record results in AUDIT_REPORT.md.
4. Reconcile the implementation plan with the actual repository. The owner has approved the framework. Obtain the single audit/action-plan review before coding per the standing audit-first workflow. After that, progress autonomously except explicit safety gates.
5. Track each requirement in IMPLEMENTATION_PROGRESS.md, choices in DECISION_LOG.md and owner-dependent actions in OWNER_ACTIONS.md. Keep the PR unmerged and production unchanged.

## File index

| File                               | Purpose                                            |
| ---------------------------------- | -------------------------------------------------- |
| 00_MASTER_PLAN.md                  | Scope, requirements and non-goals                  |
| 01_EXISTING_SYSTEM_AUDIT.md        | Evidence-first repository and infrastructure audit |
| 02_ARCHITECTURE_AND_DATA_FLOW.md   | Collection, attribution and service boundaries     |
| 03_TRAFFIC_AND_ACTIVE_USERS.md     | Request metrics and active-visitor semantics       |
| 04_RESOURCE_METRICS.md             | Host, application and infrastructure health        |
| 05_STORAGE_AND_RETENTION.md        | Redis and SQLite design, aggregation and lifecycle |
| 06_ADMIN_DASHBOARD_AND_API.md      | UI, contracts and refresh                          |
| 07_ALERTING_AND_INCIDENTS.md       | Alert rules and operator response                  |
| 08_CAPACITY_INTELLIGENCE.md        | Capacity modelling and verification                |
| 09_PERFORMANCE_TESTING_K6.md       | Controlled load profiles and reports               |
| 10_RESILIENCE_TESTING_TOXIPROXY.md | Failure injection and recovery evidence            |
| 11_SECURITY_AND_OPERATIONS.md      | Trust boundaries, privacy, runbooks                |
| 12_IMPLEMENTATION_PHASES.md        | Dependencies, priorities, effort and gates         |
| 13_TESTING_AND_ACCEPTANCE.md       | Traceable release tests                            |
| 14_RELEASE_AND_HANDOFF.md          | Staged rollout, rollback and handoff               |
| AGENT_INSTRUCTIONS.md              | Claude Code / Codex execution policy               |
| AUDIT_REPORT.md                    | Fill during audit                                  |
| IMPLEMENTATION_PROGRESS.md         | Persistent status tracker                          |
| DECISION_LOG.md                    | Approved and proposed decisions                    |
| OWNER_ACTIONS.md                   | Real operator prerequisites                        |
| CLAUDE_CODE_PROMPT.md              | Copy/paste kickoff prompt                          |

Approved facts were recovered from the December 22 planning discussion and the previous Live Operations Command Center decisions. Exact repository state, current dependencies, file paths, server configuration and performance have not been verified in this package. Thresholds or detailed engineering choices explicitly marked proposed are implementable defaults to validate during audit, not owner-approved production guarantees.
