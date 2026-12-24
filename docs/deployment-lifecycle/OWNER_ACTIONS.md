# Owner action register

Confirmed after implementation (2026-12-21). Each item lists what it blocks, why the agent cannot do it, the exact steps, a safe check, and what keeps going meanwhile. No secrets here.

## OA-1 — Staging host checks: reboot, restarts, real resource use (LC-02, LC-04, LC-21)

- **Status**: OPEN
- **Dependency**: a staging (or otherwise non-customer) worker host running this branch with `LIFECYCLE_CONTROLS_ENABLED=true`, and a maintenance window to reboot it.
- **Why the agent cannot do it**: a physical reboot and service restarts on a real host are outside the dev sandbox, and the spec forbids passing these on mocks. Docker access on the dev machine is read-only without approval.
- **Steps**:
  1. Deploy a throwaway test project; pause it from the Application card; wait for _Paused_.
  2. `docker ps -a --filter label=hellodeploy.project=<projectId>` shows nothing; `docker stats --no-stream` no longer lists it.
  3. `sudo systemctl reboot`. After boot, within two minutes: the same `docker ps` is empty, `curl -sI http://127.0.0.1/ -H 'Host: <sub>.<deployment-domain>'` returns `503` with `Cache-Control: no-store`.
  4. `sudo systemctl restart hellodeploy-worker` (and Redis, then MongoDB, one at a time) while a pause or resume is in progress; confirm the operation finishes or fails cleanly and the overview matches reality.
  5. Resume; confirm 200 after the health check.
- **Safe check**: `journalctl -u hellodeploy-worker --since -10min | grep -i lifecycle`.
- **Impact if skipped**: LC-04 and the host part of LC-21 stay BLOCKED. The flag is already on in production (OA-3), so a lifecycle bug found here is a production issue.
- **Independent work continuing**: all automated coverage passes (reconciler revival and Redis-loss tests).

## OA-2 — Real ingress/CDN check for the paused page (LC-10)

- **Status**: OPEN
- **Dependency**: an approved test subdomain and one test custom domain behind the production-style Cloudflare tunnel, on the staging host from OA-1.
- **Why the agent cannot do it**: needs the real Cloudflare path and DNS, which the agent must not touch without approval.
- **Steps**: pause the test project, then `curl -sI https://<sub>.<deployment-domain>/` and `curl -sI https://<custom-domain>/some/path` twice each: expect `503`, `cache-control: no-store`, and `cf-cache-status` not `HIT`. Resume and expect `200` on both.
- **Impact if skipped**: LC-10 stays BLOCKED (local nginx evidence only).

## OA-3 — Production enablement decision

- **Status**: DONE 2026-12-22. PR #258 merged as `669fe65` and autodeployed 2026-12-21; the owner set `LIFECYCLE_CONTROLS_ENABLED=true` and restarted web and worker on 2026-12-22, by choice before OA-1 and OA-2. Those two stay open.
- **Steps**: review and merge the PR (CI green); let autodeploy ship it with the flag **off**; then set `LIFECYCLE_CONTROLS_ENABLED=true` in both web and worker environments and restart both units. The agent does not merge this PR or change production settings.
- **Rollback**: set the flag back to `false`; resume or notify owners of any paused projects before reverting code (an older worker would restart them).

## OA-4 — Add the flag to `.env.example`

- **Status**: OPEN (owner; tracked in [OWNER_TASKS.md](../OWNER_TASKS.md))
- **Why**: the agent's tooling is not allowed to read or edit `.env*` files.
- **Step**: add `LIFECYCLE_CONTROLS_ENABLED=false` next to the other feature flags in `.env.example` (documented in `docs/ENVIRONMENT.md`).

## OA-5 — Visual baselines (only if CI fails on them)

- **Status**: WATCH
- **Detail**: `dashboard-1440` and `deployment-failure-390` fail locally on both this branch and base `caf5c5d` with the same diff, so they are local font differences, not this change. This branch does not change those pages. If PR CI fails on them, refresh the baselines from the CI runner (a red main CI stops production autodeploy).
