# HelloDeploy Documentation Index

Updated: 2026-11-25

Start here. The top-level [README](../README.md) stays short; this file maps every current
document. Status and "what's next" live in exactly one place: [Priorities](PRIORITIES.md).

## Start here

- [Priorities](PRIORITIES.md) - the single current list of what to work on, and where things stand.
- [Owner tasks](OWNER_TASKS.md) - the open items only the owner can do (sudo, accounts, staging
  hosts, decisions), ordered by deadline.
- [Multi-Runtime Deployments](multi-runtime/README.md) - overview of the newest initiative: what
  was built, how it shipped, and the gates before users can use it.

## For users

- [User Guide](USER_GUIDE.md) - accounts, projects, GitHub connection, the canonical list of
  supported applications, deployments, rollback, custom domains, roles, and troubleshooting.
- [FAQ](FAQ.md) - common user, project, GitHub, deployment, domain, limits, and pilot questions.
- [Legal Policies](LEGAL_POLICIES.md) - acceptable use, privacy, retention, copyright, security,
  and data-processing policies.

## For operators

- [Operations Runbooks](OPERATIONS_RUNBOOKS.md) - incidents, backup, restore, upgrade, automatic
  deploys, rollback, multi-runtime pilot controls, and uninstall.
- [Self-Hosted Install Guide](SELF_HOSTED_INSTALL.md) - supported Ubuntu versions, install modes,
  setup steps, required environment, and lifecycle commands.
- [Environment Reference](ENVIRONMENT.md) - every environment variable read by the web and
  worker, including the pilot flags.
- [Release Policy](RELEASE_POLICY.md) - automatic CI-gated deploys and manual tagged releases.

## For developers

- [Product and Platform Architecture](PLATFORM_ARCHITECTURE.md) - product definition, single-host
  topology, process boundaries, the optional build tier, and deferred scope.
- [Screen-Reader Check](SCREEN_READER_CHECK.md) - a guided 15–20 minute manual check with Orca;
  repeat after large UI changes.
- [UI Design System](UI_DESIGN_SYSTEM.md) - canonical CSS and EJS patterns for the dashboard.
- [Project Settings Deferred Capabilities](PROJECT_SETTINGS_DEFERRED_CAPABILITIES.md) - settings
  capabilities that stay deferred, and the gates that would unlock them.
- [Autonomous Work Loop](WORK_LOOP.md) - task selection, evidence, and stopping protocol for
  coding agents.

## Initiatives

- [Multi-runtime](multi-runtime/README.md) - Next.js modes, Python, PHP, Java, owner Dockerfiles
  and prebuilt images; merged with every pilot off. Status in
  [multi-runtime/STATUS.md](multi-runtime/STATUS.md).
- [Docker optimization](docker-optimization/README.md) - opt-in `optimized-v1` image templates
  (P0–P1 done); cache, metrics, retention, and rollout phases deferred by owner decision
  (2026-11-25).
- [Learning Hub](learning-hub/00_MASTER_PLAN.md) - public `/blog` with Markdown tutorials, views,
  sharing, and moderated guest comments (live since 2026-11-01). Running it:
  [learning-hub/OPERATIONS.md](learning-hub/OPERATIONS.md); owner items:
  [learning-hub/BLOCKERS_AND_HANDOFF.md](learning-hub/BLOCKERS_AND_HANDOFF.md); cybersecurity
  series plan (done): [learning-hub/CYBERSECURITY_SERIES_PLAN.md](learning-hub/CYBERSECURITY_SERIES_PLAN.md).
- [Hello Motion](hello-motion/README.md) - shared, accessible motion design system; done for
  HelloDeploy (#243, #244).
- [Deployment lifecycle](deployment-lifecycle/00_MASTER_INDEX.md) - pause, resume, restart,
  freeze, schedules and admin bulk actions; live since #258, flag on since 2026-12-22. Progress:
  [deployment-lifecycle/IMPLEMENTATION_PROGRESS.md](deployment-lifecycle/IMPLEMENTATION_PROGRESS.md).
- [Observability and resilience](observability-resilience/README.md) - per-project traffic and
  visitors, metric history, k6 and resilience runs; live since #259 and #260, flags on since
  2026-12-24.
- [Public content package](implementation/IMPLEMENTATION_PROGRESS.md) - the 2026-10-31 legal,
  product, docs, SEO and account work (#170–#176). Owner inputs still needed:
  [implementation/USER_INPUT_REQUIRED.md](implementation/USER_INPUT_REQUIRED.md); page owners and
  review dates: [implementation/CONTENT_REGISTER.md](implementation/CONTENT_REGISTER.md).

## Design notes

- [Custom Domains via Cloudflare for SaaS](design/CUSTOM_DOMAINS_CLOUDFLARE_FOR_SAAS.md)
- [Restricted Compose proposal (P5)](multi-runtime/P5_COMPOSE_ADR.md)

## Archive

Earlier trackers, resolved audits, finished phase specs, and planning briefs are kept for
history in [archive/](archive/README.md). Nothing there is current status.

## Blueprint and ADRs

- [Master Blueprint Index](../hellodeploy-blueprint/00_MASTER_INDEX.md)
- [Implementation Phases](../hellodeploy-blueprint/07_IMPLEMENTATION_PHASES.md)
- [Testing and Acceptance](../hellodeploy-blueprint/08_TESTING_AND_ACCEPTANCE.md)
- [Decisions and Deferred Work](../hellodeploy-blueprint/11_DECISIONS_AND_DEFERRED_WORK.md)
- [Infrastructure Notes](../infrastructure/README.md)
- ADRs: [001 Framework](../infrastructure/decisions/ADR-001-framework.md),
  [002 Database](../infrastructure/decisions/ADR-002-database.md),
  [003 Queue](../infrastructure/decisions/ADR-003-queue.md),
  [004 Authentication](../infrastructure/decisions/ADR-004-auth.md),
  [005 Encryption](../infrastructure/decisions/ADR-005-encryption.md),
  [006 Public Git Repository Sources](../infrastructure/decisions/ADR-006-public-git-sources.md)
  (accepted).

Detailed dated evidence is in the [Worklog](../WORKLOG.md).
