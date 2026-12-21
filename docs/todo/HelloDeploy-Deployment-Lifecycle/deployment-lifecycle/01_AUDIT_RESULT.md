# Phase 0 result: repository audit

Date: 2026-12-21. Base: `main` @ `caf5c5d` (docs(runtime): record Java production pilot). Branch: `feat/deployment-lifecycle-management`.

## Baseline

- Working tree: untracked `images/hellodeploy-adsense-logo-512.png`, `oracleJdk-27/`, and this spec package (`docs/todo/`). The image and JDK tree are owner files; they are left untouched and never committed.
- `npm run lint`: 0 errors, 3 pre-existing `no-console` warnings in `docs/learning-hub/verification/**`.
- `npm run format:check`: 39 files flagged, all inside the untracked `oracleJdk-27/` tree. Tracked code is clean.
- Full test suite is not run locally by policy (focused files only); CI on the PR runs it.

## Code map (actual paths and symbols)

| Concern | Path / symbol | Notes |
|---|---|---|
| Project state | `packages/database/src/models/project.model.js` — `status` (`ProjectStatus` DRAFT/ACTIVE/SUSPENDED/ARCHIVED), `activeDeploymentId`, `maintenanceMode`, `suspendedAt`, `suspensionReason`, `archivedAt`, `lastTriggerFailure`, `reviewFlag` | No runtime desired/observed state, no freeze. |
| Admin suspension | `apps/web/src/services/admin.service.js` `adminSuspendProjectWithStop`, `adminReactivateProject` | Suspension enqueues `STOP_PROJECT`; reactivation does not restart. |
| Archive | `apps/web/src/services/project.service.js` `archiveProject` | Enqueues `STOP_PROJECT`. Archived projects are read-only via `requireEditableProject`. |
| Stop runtime | `apps/worker/src/jobs/stop-project.job.js` `handleStopProject` | Removes container, marks release `ROLLED_BACK`, clears `activeDeploymentId`. 503 route only for the platform subdomain; verified custom domains keep proxying to a dead upstream. |
| Maintenance | `project.service.js` `enable/disableProjectMaintenance` → `apps/worker/src/jobs/set-project-maintenance.job.js` | Route swap only, subdomain only. Disabling restores the app route unconditionally. |
| Job contracts | `packages/contracts/src/jobs.js` `JobType`, `job-validators.js` | `RESTART_PROJECT` has an enum value and retry options but no handler. |
| Deployment admission | `apps/web/src/services/deployment.service.js` `createDeployment`, `retryDeployment`, `rollbackDeployment`; callers `deployment.controller.js` (manual), `webhook.controller.js:269` (push), `deploy-hook.controller.js:75` (hook) | The only three creation sites. Approval review does not create deployments. |
| Worker pipeline | `apps/worker/src/jobs/build-deployment.job.js` → `activate-release.job.js` / `rollback-release.job.js` → `deployment/pipeline.js` `runReleasePipeline` | Rechecks cancellation before start, during health, and before routing; rechecks `ProjectStatus.ACTIVE` before routing. |
| Cancellation | `deployment.service.js` `cancelDeployment` + pipeline `abandonRelease` | Reused unchanged. |
| Route lock | `apps/worker/src/nginx/project-route-lock.js` `withProjectRouteLock` | In-process promise chain (single-host V1). |
| Nginx | `apps/worker/src/nginx/template.js`, `helper-client.js` (`activateRoute(s)`), `route-manager.js` | Privileged helper with allowlisted ops. |
| Docker | `apps/worker/src/deployment/container.js` `startContainer` (labels `hellodeploy.managed/project/deployment`, `--restart unless-stopped`), `stopAndRemoveContainer`, `inspectContainer` | No `docker restart` wrapper. |
| Ports | `apps/worker/src/deployment/port-allocator.js` `allocatePort` | Claim-verify-probe on `Deployment.containerPort`. |
| Capacity | `apps/web/src/services/quota.service.js` `checkDeploymentQuota`, `countRunningApps` (HEALTHY with `activeContainerId`); `apps/web/src/services/admin-ops/capacity.js` (host memory/CPU from collector snapshot) | No resume reservation. |
| Retention | `apps/worker/src/deployment/retention.js`, `jobs/cleanup-releases.job.js` | Protect `project.activeDeploymentId`. |
| Boot recovery | `apps/worker/src/runtime.js` | Builder interruption recovery, uptime sweep. No lifecycle reconciliation. Containers revive via Docker restart policy only. |
| Platform switches | `PlatformSetting` (`maintenanceMode` key) via `platform-settings.service.js`; queue pause in `admin.service.js` | No platform deploy freeze. |
| Roles | `ProjectRole` OWNER/MAINTAINER/VIEWER; `require-project-role.js`; routes in `routes/pages/project.routes.js` | Deploy = owner/maintainer; maintenance/settings = owner. |
| Audit | `packages/observability/src/audit.js` `writeAuditEvent`; project activity page | Reused. |
| Notifications | `apps/web/src/services/notification.service.js` `queueEmailNotification`; worker `notification/deployment-notification.js` | Reused for failure email. |
| Persistent storage | No volume support in `startContainer` | None added. |
| Remote builder / pilots | `apps/worker/src/builder/*`, `env.isStrategyEnabledFor` | Build tier separate; runtime adapters are image-based, so pause/resume is strategy-agnostic. Resume honours the pilot gate like rollback. |

All paths that can start a container: `runReleasePipeline` (activate, rollback). All paths that write a route: pipeline, `set-project-maintenance.job.js`, `stop-project.job.js`, domain activation/removal jobs. Docker's restart policy restarts containers after boot without HelloDeploy involvement.

## Gap matrix

| Requirement | Existing | Reuse | Missing | Risk | Change | Test |
|---|---|---|---|---|---|---|
| Pause | STOP_PROJECT | container stop, helper, route lock | retained release, custom-domain 503, verification, fencing | High | new lifecycle worker module, `generatePausedBlock`, `buildProjectRoutes` | `tests/worker/lifecycle-pause.test.js` |
| Resume | rollback pipeline | port allocator, startContainer, health check, routes | non-deployment restart of exact release, capacity reservation | High | `lifecycle/resume.js` | `tests/worker/lifecycle-resume.test.js` |
| Restart | RESTART_PROJECT enum | health check | handler | Medium | `restartContainer`, `lifecycle/restart.js` | `tests/worker/lifecycle-restart.test.js` |
| Freeze | none | admission sites, cancellation | flag, all trigger paths, skipped commit | High | contracts policy + service wiring | `tests/deployment/lifecycle-admission.test.js` |
| Admin precedence | SUSPENDED | STOP_PROJECT | preserve voluntary pause/release | Medium | STOP keeps release when paused | `tests/worker/stop-project-paused.test.js` |
| Durable intent | none | Mongo | operation record, reconciliation | High | `LifecycleOperation`, reconciler | `tests/worker/lifecycle-reconcile.test.js` |
| Public 503 | maintenance block | helper | no-store, all hostnames | Medium | template | `tests/nginx/paused-route.test.js` |
| Platform freeze | none | PlatformSetting | key + admin UI | Low | settings service | `tests/admin/platform-freeze.test.js` |
| Bulk | none | admin projects page | bulk route | Medium | admin service | `tests/admin/lifecycle-bulk.test.js` |
| Schedules | none | — | model + tick | Medium | `LifecycleSchedule` | `tests/worker/lifecycle-schedule.test.js` |

## Migration compatibility

New subdocuments default to "running / not frozen". Legacy records derive the displayed state from `activeDeploymentId` and the release's container. No backfill script, no container starts as a migration side effect. Older code ignores the new fields. That is why rollback requires resolving paused projects first (see the runbook).

## External references (doc-level only, read 2026-12-21; no code copied)

- Dokku (https://dokku.com/docs/deployment/application-management/, https://dokku.com/docs/processes/process-management/; docs list 0.39.x): `ps:stop` / `ps:start` reuse containers, `ps:restart` reuses the image, `apps:lock` blocks builds but not restart/start. HelloDeploy matches the lock semantics: freeze blocks deploys, not restart.
- Coolify (https://coolify.io/docs/applications/deployments/automatic-deployments; no version shown): manual-only mode ignores pushes, and a newer push cancels queued webhook deploys. HelloDeploy keeps the mode untouched while paused/frozen and records the latest skipped commit instead.
- Render (https://render.com/docs/deploys, https://render.com/docs/rollbacks): one deploy at a time, rollback reuses a retained artifact and disables auto-deploy. The suspend page returned 404, so suspend semantics are unverified. HelloDeploy does **not** mutate the auto-deploy preference on rollback/pause, per spec.

Difference from all three: HelloDeploy removes the container on pause, so a host reboot cannot revive it. Resume recreates the container from the pinned image.
