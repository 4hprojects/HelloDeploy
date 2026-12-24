# Owner tasks

Updated 2026-12-24. These are the open items only the owner can do: they need sudo on the
production host, a Google or GitHub account, a real staging host, or a business decision. Code
work lives in [PRIORITIES.md](PRIORITIES.md). When an item is done, tell the agent (or edit this
file) with the date, and it moves the result into the worklog and removes the item.

Order is by deadline, then by risk.

## 1. Renew the GHCR production token — by 2027-01-09

- **Why**: the packages token expires about 2027-01-23. Builder control and registry cleanup
  stop working without it.
- **Steps**: create the new token as in the
  [BuildKit and GHCR runbook](multi-runtime/BUILDKIT_GHCR_RUNBOOK.md), then run
  `infrastructure/builder/deactivate-builder-control.sh --remove-credentials` and
  `infrastructure/builder/activate-builder-control.sh`.
- **Avoid the 2026-10-25 outage**
  ([evidence](multi-runtime/EVIDENCE.md#2026-10-25-incident-dashboard-down-about-5-minutes-during-a-token-renewal)):
  restore `.env` by content (`cat backup > .env`), never `cp -a`; confirm `.env` is still
  `root:hellodeploy-config 0640` afterwards; check `https://hellodeploy.online/health` answers.
- **Done when**: a deployment of the builder-control pilot project succeeds after the renewal.

## 2. Confirm the builder DNS fix is rolled out (#257)

- **Why**: on 2026-11-27 every build failed because the builder kept dead ISP resolvers.
  `BUILD_DNS_SERVERS` pins working ones. Its rollout was waiting for sudo.
- **Check**: `grep BUILD_DNS_SERVERS /opt/hellodeploy/.env`. If missing, add
  `BUILD_DNS_SERVERS=192.168.100.1,1.1.1.1`, run
  `sudo -u hellodeploy-worker HOME=/var/lib/hellodeploy docker buildx rm hellodeploy-builder`,
  then `sudo systemctl restart hellodeploy-worker` ([ENVIRONMENT.md](ENVIRONMENT.md)).
- **Done when**: `docker exec buildx_buildkit_hellodeploy-builder0 cat /etc/resolv.conf` lists
  those resolvers.

## 3. Lifecycle checks on a real host (OA-1, OA-2)

- **Why**: lifecycle controls are on in production since 2026-12-22, but reboot, service
  restarts, real resource use and the paused page through Cloudflare were never checked.
- **Steps**: [deployment-lifecycle/OWNER_ACTIONS.md](deployment-lifecycle/OWNER_ACTIONS.md)
  OA-1 and OA-2, with a throwaway project.

## 4. Add the lifecycle flag to `.env.example` (OA-4)

- **Why**: the agent is not allowed to read or edit `.env*` files.
- **Step**: add `LIFECYCLE_CONTROLS_ENABLED=false` next to the other feature flags.

## 5. Backup restore drill on a clean host (#67)

- **Why**: daily encrypted off-host backups run, but a restore has never been proven.
- **Steps**: [Operations Runbooks › Scheduled off-host backups](OPERATIONS_RUNBOOKS.md#scheduled-off-host-backups).

## 6. Learning Hub comment checks

- As a signed-out guest, a comment with a link is refused. The per-article pause works after
  **Save controls**. Then remove leftover test comments in `/admin/learning-hub`.

## 7. GA4 console settings

- Data retention 14 months; enhanced-measurement site search and form interactions off; mark
  `sign_up_click` as a key event once it arrives
  ([ADSENSE_READINESS.md](learning-hub/ADSENSE_READINESS.md)).

## 8. AdSense follow-up (after Google's decision)

- Approved: mark articles `adEligible`, set the slot id and `ADSENSE_ENABLED`. Rejected: fix the
  stated reason and reapply ([ADSENSE_READINESS.md](learning-hub/ADSENSE_READINESS.md)).

## 9. Owner inputs for public pages

- Governing law, liability cap, legal review, operator status, GitHub App permission list,
  Search Console, donations ([USER_INPUT_REQUIRED.md](implementation/USER_INPUT_REQUIRED.md)).

## 10. Re-check version-sensitive article facts — by 2027-04-30

- Node and npm flags, nginx versions, the OWASP and agentic lists in the Learning Hub articles.
  The agent can do the edits once asked.

## 11. Staging target for load tests (observability OA-03)

- **Why**: AC-13 (100, 250 and 500 virtual users) needs an isolated staging target and a
  separate load-generator machine. Production must never be load-tested.
- **Detail**: [observability-resilience/OWNER_ACTIONS.md](observability-resilience/OWNER_ACTIONS.md).

## 12. Release gates

- #65 UI/UX acceptance sessions, #66 runtime pilot matrix, #62 GitHub protections and production
  environment, then the final GO or NO-GO in #68.

## 13. Build host for multi-runtime pilots

- Paused since 2026-10-22 until a build host exists
  ([multi-runtime/STATUS.md](multi-runtime/STATUS.md)).
