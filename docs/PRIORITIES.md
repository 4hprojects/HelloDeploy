# Priorities

Updated 2026-12-24 (branch cleanup, the #262 ideas built, owner tasks split out). This is the
single current list of what to work on. Owner-only items live in [OWNER_TASKS.md](OWNER_TASKS.md).
Multi-runtime detail lives in [multi-runtime/STATUS.md](multi-runtime/STATUS.md) and dated
evidence in the [worklog](../WORKLOG.md). The previous version is
[archive/PRIORITIES_2026-11-16.md](archive/PRIORITIES_2026-11-16.md).

Keep this file short. Put evidence in the worklog, not here.

## How to-do packages are handled

`docs/todo/` holds a package only while its work is open. When a package is finished, the same
PR moves it to its initiative folder or to [archive/](archive/README.md) and updates this file,
the [documentation index](README.md) and the initiative tracker. On 2026-12-24 the lifecycle
package moved to [deployment-lifecycle/](deployment-lifecycle/IMPLEMENTATION_PROGRESS.md), so
`docs/todo/` no longer exists.

## Where things stand

- **Production** runs `main` through the CI-gated autodeploy timer
  ([Operations Runbooks › Automatic deploys](OPERATIONS_RUNBOOKS.md#automatic-deploys)). A red
  main CI silently stops deploys. Live customer apps include HelloRun, HelloPera, HelloEventHub and
  HelloUniversity. Check the systemd units, not only `/health`, after host upgrades (#238).
- **Deployment lifecycle** (pause, resume, restart, freeze, schedules, admin bulk): live since
  #258; `LIFECYCLE_CONTROLS_ENABLED=true` since 2026-12-22. Reboot, restart and CDN checks on a
  real host are still open ([owner task 3](OWNER_TASKS.md#3-lifecycle-checks-on-a-real-host-oa-1-oa-2)).
- **Observability and resilience** (per-project traffic and visitors, history, k6, resilience
  runs): live since #259 and #260, both flags on since 2026-12-24
  ([tracker](observability-resilience/IMPLEMENTATION_PROGRESS.md)). AC-13 load runs are blocked
  on a staging target.
- **Built 2026-12-24 from the archived-branch ideas**: configurable container stop grace (#263),
  `[skip deploy]` commit marker (#265), redeploy the live commit (#266), per-project build source
  size quota (#267), email delivery problems on the admin Server page (#268).
- **Resource requests** (2026-12-26): owners ask for a larger preset size from project settings;
  a Super Admin approves at `/admin/resource-requests`. Approving, or saving a memory/CPU quota
  override by hand, resizes the running container in place (`docker update`, lifecycle action
  `RESIZE`). Not yet checked on the production host.
- **Learning Hub**: `/blog` with 15 articles, including the ten-article cybersecurity series
  (#227–#237). Guest comments with moderation since 2026-11-01
  ([operations](learning-hub/OPERATIONS.md)).
- **Analytics and ads**: GA4 with Consent Mode v2 on public pages (#224) is live. AdSense code is
  ready behind flags (#222, #223); Google's review is pending.
- **Backups**: daily encrypted off-host backups are running. The restore drill is still open.
- **Multi-runtime**: every pilot flag is off except the builder control pilot (one
  administrator-owned Next.js project), which passed its watch on 2026-11-25.
- **Hello Motion**: done (#243, #244). **Docker optimization**: `optimized-v1` stays opt-in; P2–P5
  deferred.

## Phase 1 — code, now

Done 2026-12-24:

- **Dependabot** for npm and GitHub Actions (#270): minor and patch grouped weekly, majors one by
  one. Its first batch is merged: the minor/patch group (#278), GitHub Actions v4 → v7 and
  CodeQL v4 (#272), helmet 9 (#276), concurrently 10 (#274), mongodb-memory-server 12 (#277),
  and eslint 10 with `@eslint/js` and `globals` made explicit and its new rules fixed (#279).
- **`argon2` 0.41 → 0.45.3** (#271), with a test that hashes made by 0.41 still verify, and
  `cross-spawn` 7.1.2 for the production audit.

Ongoing: review each week's Dependabot PRs. Merge the group when CI is green; read the changelog
of each major first.

## Phase 2 — owner, time-bound

- **Turn off builder control by 2027-01-23**: the owner decided on 2026-12-24 not to renew the
  GHCR token, so deactivate builder control before it expires
  ([owner task 1](OWNER_TASKS.md#1-turn-off-builder-control-before-the-ghcr-token-expires--by-2027-01-23)).

## Phase 3 — owner and operations

Everything in [OWNER_TASKS.md](OWNER_TASKS.md) from item 2 on: the builder DNS rollout, lifecycle
host checks, the `.env.example` flag, the backup restore drill (#67), comment checks, GA4
settings, AdSense, public-page inputs, and the article fact re-check by 2027-04-30.

## Phase 4 — blocked on outside work

- **AC-13** load runs: need an isolated staging target and a separate generator (owner task 11).
- **Release gates**: #65 (UI/UX sessions), #66 (runtime pilot matrix), #62 (GitHub protections),
  then the final GO or NO-GO in #68.
- **Multi-runtime pilots**: paused by owner decision (2026-10-22) until a build host exists. The
  steps are in [multi-runtime/STATUS.md](multi-runtime/STATUS.md) and the
  [runbook](multi-runtime/BUILDKIT_GHCR_RUNBOOK.md).

## Later

- **Docker optimization P2–P5** (cache, metrics, retention, rollout): only if build time or disk
  space becomes a real problem ([tracker](docker-optimization/IMPLEMENTATION_TRACKER.md)).
- **Installable dashboard (PWA)**, specified fresh.
- **HelloPera release API**: a fresh spec if HelloPera's gated release is wanted.
- **Admin domain tunnels table** prints a `sudo` command; it goes away with the admin tunnel step
  ([design](design/CUSTOM_DOMAINS_CLOUDFLARE_FOR_SAAS.md)).
- **Before owner images are generally available**: a builder per tenant or per build, and runtime
  egress filtering.
- **E2 per-repository clone cache**: only with evidence that fetch time matters.
- **More cybersecurity articles** from the evergreen backlog, on request.

## Product decisions

Closed 2026-12-24: the GHCR packages token is not renewed; builder control is turned off before it
expires (about 2027-01-23). Turning it back on later needs a new token.

Closed 2026-11-25: builder pilot watch passed; `optimized-v1` stays opt-in.

Closed 2026-11-16: `main` is protected (both CI checks required, no review, admins may bypass,
no force push or deletion; #62 keeps the rest of the older release design). Anonymized study
records are kept indefinitely, as `main` does since #116; #88 (5-year expiry) is closed unmerged.
Backups go daily to an encrypted S3-compatible bucket (Backblaze B2 recommended) and are kept 14
days. Container isolation (egress limits, non-root, disk quota) is deferred until access opens to
untrusted users. Uninstalling the GitHub App keeps running apps up; only new deploys stop.

Open: the owner inputs above.
