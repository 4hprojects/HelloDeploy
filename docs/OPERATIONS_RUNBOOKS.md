# HelloDeploy Operations Runbooks

These runbooks cover routine platform operations for the single-server V1 deployment model.

The V1 production target is the complete self-hosted platform on one administrator-controlled Ubuntu host: privilege-separated web and worker services, the constrained Nginx helper, Docker, Nginx, and Cloudflare Tunnel. Do not use the superseded vendor-dashboard/remote-worker path as an installation shortcut. See [Product and Platform Architecture](PLATFORM_ARCHITECTURE.md).

## Ubuntu 26.04 In-Place Baseline

Ubuntu 26.04 is candidate-supported. The candidate flags permit deliberate validation on the current pilot; they do not establish general support.

Before any package, identity, service, Nginx, tunnel, or traffic change:

1. Run `npm run host:baseline -- --web-port <active-web-port> --json` to record the current full Git commit, worktree state, bounded service/dependency state, local `/health` and `/ready` results, and blocker codes. Run the public production checker separately. Evidence must contain statuses only, never environment values or private identifiers.
2. Create a protected backup of the current `.env`, repository release, Nginx dashboard configuration, Cloudflare Tunnel configuration, MongoDB state or verified external snapshot, and any existing HelloDeploy data. Verify its checksums and access controls before continuing.
3. Record rollback destinations for the repository checkout, repository-run web/worker command, Nginx site, tunnel configuration, and process startup mechanism.
4. Run `node scripts/preflight.js --json`. The Ubuntu 26.04 OS row must fail as candidate-only unless explicit acknowledgment is supplied.
5. After steps 1–3 pass, run `node scripts/preflight.js --allow-candidate-os --json`. Candidate acknowledgment changes only the OS gate; Docker and every other missing prerequisite must still fail independently.
6. Do not run the installer with `HELLODEPLOY_ALLOW_CANDIDATE_OS=true` until the tracker records the verified backup, immutable release, current health, and rollback commands.

Stop immediately if the backup cannot be verified, the current release is ambiguous, health is degraded, or any rollback destination is missing. Keep the current repository-run pilot and tunnel route in place until isolated candidate services pass readiness.

For the repository-run pilot, use `infrastructure/backup-pilot.sh` rather than the installed-host `backup.sh`. First create a root-owned destination directory that denies group and other access, import only the intended recipient's public GPG key into the root keyring, and record its complete 40-character fingerprint outside repository evidence. Provide exactly one database evidence mode: independently verify an external snapshot, or run `infrastructure/export-pilot-database.sh` to create a compressed `mongodump` export with a non-restoring archive check and matching checksum. Install the signature-verified Database Tools under a root-owned path first; the export command refuses user-writable tool binaries. A local export and its checksum must be root-owned, private, outside the repository, and stored on encrypted media. Create a separate root-owned mode-`0600` text file containing the exact current repository path and full commit, existing web/worker startup mechanism, active Nginx/tunnel files, prior queue state, and the ordered recovery commands. Do not put credentials, endpoints, or secret values in that file.

The destination and instruction files can be prepared with `sudo install -d -m 0700 <destination>` and `sudo install -m 0600 /dev/null <rollback-instructions>`, followed by `sudoedit <rollback-instructions>`. Keep both outside the repository. Then run:

```sh
sudo bash infrastructure/backup-pilot.sh \
  --repo "$PILOT_REPO" \
  --output "$PROTECTED_DESTINATION/hellodeploy-pilot.tar.gz.gpg" \
  --gpg-recipient "$BACKUP_GPG_FINGERPRINT" \
  --nginx-config "$ACTIVE_DASHBOARD_NGINX_CONFIG" \
  --rollback-instructions "$PRIVATE_ROLLBACK_INSTRUCTIONS" \
  --external-database-snapshot-confirmed
```

The normal backup path rejects a dirty checkout. During an explicitly approved
production-reconciliation window, when known manual drift must be preserved before it
can be removed, add `--capture-dirty-checkout`. That opt-in mode records the
Git-visible NUL-delimited status, binary index and worktree patches, and changed or
untracked file objects inside the encrypted artifact. It does not print filenames or
patch content. The verifier requires all drift members to agree with the manifest;
do not restore the changed-file archive directly over a checkout. Inspect it only in
an isolated protected location.
The version-2 manifest records whether drift was captured; the verifier remains able
to validate earlier version-1 clean artifacts.

For Atlas Free or another database without managed snapshots, replace the final option with the protected export path:

```sh
sudo bash infrastructure/backup-pilot.sh \
  --repo "$PILOT_REPO" \
  --output "$PROTECTED_DESTINATION/hellodeploy-pilot.tar.gz.gpg" \
  --gpg-recipient "$BACKUP_GPG_FINGERPRINT" \
  --nginx-config "$ACTIVE_DASHBOARD_NGINX_CONFIG" \
  --rollback-instructions "$PRIVATE_ROLLBACK_INSTRUCTIONS" \
  --database-export "$PROTECTED_DATABASE_EXPORT"
```

Do not use the snapshot-confirmation option for a `mongodump` export. The manifest records these as distinct evidence modes.

The creation command validates the ciphertext with GPG's non-decrypting packet mode. This is intentional: only the public key remains on the pilot, so a normal packet listing attempts decryption and reports a false failure when the secret key is correctly absent. Successful creation is still only the first gate; recovery-key import and the verifier below prove that the artifact can actually be decrypted and checked.

Store the encrypted artifact on the approved off-host medium, unmount and remount or otherwise retrieve it, then run `bash infrastructure/verify-pilot-backup.sh --prompt-passphrase <encrypted-artifact>` from a temporary GPG home containing the passphrase-protected recovered private key. The prompt reads only from the controlling terminal, never places the passphrase in command arguments, unsets it immediately after use, and bounds decryption to two minutes. Omit `--prompt-passphrase` only for a deliberately noninteractive key provider that is already configured to unlock the key. The verifier does not restore files or change services. Retrieval verification on the pilot host proves that the artifact and separately held key are usable; it does not satisfy the cross-host restore gate. Do not proceed based only on successful encryption.

Only after off-host storage and retrieval verification pass, create a root-owned mode-`0600` candidate configuration under a root-owned directory that is not group/other-writable. Preserve the existing cryptographic and integration values, set production-safe routing, and choose a candidate web port that does not conflict with the repository-run pilot. Run the installer with `HELLODEPLOY_PREPARE_ONLY=true`, `HELLODEPLOY_CONFIG_SOURCE`, the immutable release ref, and all three Ubuntu 26.04 acknowledgements. Preparation must leave the global Nginx include, platform ingress, and service activation unchanged. Its read-only prepared-foundation verifier must pass the expected full commit, identities, permissions, Docker allow/deny boundary, inactive/disabled units, absent helper socket, candidate port, existing Nginx syntax, and both production configuration checks before a separate activation workflow can be authorized.

Rollback from a failed pre-cutover candidate by stopping only the new HelloDeploy units, restoring the recorded Nginx and tunnel files, validating Nginx, restoring the prior repository release and command, and rechecking local and public health. Do not remove the pilot process or switch traffic until this recovery path has been rehearsed without secret exposure.

Record the following values outside the repository before rehearsal: the pilot's full commit, exact existing startup mechanism, encrypted artifact location, active dashboard Nginx file, active tunnel file, and whether the queue was already paused. Stop only the candidate `hellodeploy-*` units; never terminate the repository-run pilot until the candidate passes. If a cutover-stage check fails, restore the encrypted backup on an isolated staging path, install the recorded Nginx and tunnel files with their prior ownership/modes, run `nginx -t`, reload Nginx, restart the tunnel only if its file changed, restore the recorded full Git commit and locked dependencies, start the recorded pilot command, and require both local and public health before resuming the queue. Keep the queue paused if any rollback verification fails.

## P2 Routing Foundation

Do not start the production worker or process queued deployments while the routing
foundation is unavailable. First pause and drain the deployment queue with
`scripts/queue-maintenance.js`, record its prior state in a private file outside the
repository, and inventory waiting jobs without recording job payloads or private
identifiers. Cancel stale deployment work deliberately; keep valid domain-verification
work paused until application routing is ready.

After the reviewed P2 release is installed at `/opt/hellodeploy`, confirm that the
worker and helper are inactive and that the queue remains paused. Then activate the
managed-route include and constrained helper:

```sh
sudo env \
  HELLODEPLOY_EXPECTED_RELEASE_COMMIT=<reviewed-full-commit> \
  bash /opt/hellodeploy/infrastructure/activate-routing-foundation.sh
```

The command fails closed unless the installed checkout is clean and matches the full
commit, the worker is inactive, the helper is inactive and disabled, the queue is
paused, and the fixed loopback probe is unused. It installs only the reviewed
`/etc/nginx/hellodeploy.d/*.conf` include, starts only the helper, and proves route
creation, replacement, invalid-candidate rejection with prior-route restoration, and
removal through the worker identity.

Success leaves the helper active and enabled, the worker inactive, the queue paused,
and no probe route or listener. Failure removes partial probe state, disables the
helper if activation began, removes an include created by the command, validates and
reloads Nginx, and leaves the queue paused. Treat a rollback-validation failure as a
stop condition: do not start the worker or resume the queue. Wildcard DNS, tunnel
ingress, candidate web/worker startup, dashboard cutover, and controlled queue resume
are separate later P2 gates.

## Ordered Production Workflow

Run these stages in order and record each in the [Live Workflow Acceptance Checklist](archive/LIVE_WORKFLOW_ACCEPTANCE.md):

1. **Preflight:** run the supported-host preflight. Stop on unsupported software, missing capacity/tools, or unsafe permissions.
2. **Configuration:** complete `.env`, enable the constrained local Nginx routing path, run web and worker validation with `--require-production` under their service identities, and resolve every `non-production`, `incomplete`, or invalid result.
3. **Install:** install one immutable tag or full commit with `npm ci`; do not continue from a dirty or moving checkout.
4. **Verify:** run the installed-host verifier and confirm identities, protected files, helper socket, Nginx, services, and `/ready`. Then run `npm run production:check -- https://your-platform-domain.example` from an external network. Stop if the web identity can access Docker or the route helper, or if HTTPS headers, readiness sanitization, or session-cookie attributes fail.
5. **Deploy:** deploy representative supported runtimes and confirm routing, non-root identity, loopback binding, resource limits, secret redaction, cleanup, and healthy-release continuity.
6. **Upgrade:** verify the backup, pause and drain the queue, activate the candidate, and restore prior queue state only after complete verification.
7. **Rollback:** on any candidate failure restore the previous full commit, locked dependencies, units, ingress, services, readiness, and prior queue state. Keep the queue paused on failed rollback verification.
8. **Backup:** create checksummed, encrypted, access-controlled off-host artifacts containing every required recovery component.
9. **Restore:** restore on a second clean supported host, redeploy a representative project, and record RPO/RTO.

For every stage capture only command status, sanitized component names, timings, and expected-versus-actual outcomes. Never capture environment values, cookies, session identifiers, credentials, private addresses, or raw tokens.

If the public check reports `session-cookie: missing secure`, confirm that the deployed process uses the supported `npm start` command or otherwise sets `NODE_ENV=production`. Confirm the immediate trusted ingress preserves `X-Forwarded-Proto: https`, restart or redeploy, and rerun the check. Do not work around the failure by disabling secure cookies, trusting arbitrary proxies, or recording a raw `Set-Cookie` header.

## Release Smoke Test (Docker-Capable Host)

Run this after pulling any release that touches the build/deploy pipeline —
step 5 of the Ordered Production Workflow above ("Deploy: ... confirm
routing, non-root identity, loopback binding, ... healthy-release
continuity") in concrete commands. Originally written for the non-root
container change (`docs/archive/phases/phase-2-non-root-containers.md`), which
could not be exercised in the development environment (no Docker socket
access) — keep running it on every pipeline-touching release, not just
that one.

### 1. Static runtime (STATIC/REACT/VUE)

1. Deploy any static or React/Vue project from the dashboard.
2. First deploy after the non-root change pulls `nginxinc/nginx-unprivileged:1.27-alpine` — expect a one-time image pull in the build log.
3. When HEALTHY:

```bash
docker ps --filter label=hellodeploy.managed=true          # find the container
docker exec <container> whoami                              # expect: nginx (uid 101), NOT root
docker exec <container> sh -c 'nginx -V 2>&1 | head -1'     # nginx runs
curl -sI http://127.0.0.1:<hostPort>/                        # 200 from the mapped loopback port
```

4. Open the site on its platform subdomain — assets and pages serve normally.

### 2. Node runtime (EXPRESS/NODEJS/NEXTJS)

1. Deploy a Node project.
2. When HEALTHY:

```bash
docker exec <container> whoami            # expect: node (uid 1000), NOT root
docker exec <container> id -u             # expect: 1000
curl -s http://127.0.0.1:<hostPort>/      # app responds
```

3. If the app writes runtime files (uploads, Next.js image cache), exercise one such path — writes into the app directory and `/tmp` must succeed.

### 3. Rollback

1. Deploy twice, then roll back to the first release.
2. Expect: rollback goes HEALTHY, the replaced release shows ROLLED_BACK, and the source release's image was reused (no new build).

### 4. If something fails

- `whoami` returns `root` → the image was built before the Phase 2 templates; redeploy (fresh build) rather than rollback.
- Static site 502/connection refused → confirm the container listens on 8080 (`docker port <container>`); the host mapping should be `127.0.0.1:<hostPort>->8080/tcp`.
- Node app crashes writing files → check the path; only the app directory (owned by `node`) and `/tmp` are writable.

## Incident Response

1. Open `/admin/server` and check maintenance mode, queue state, host memory, disk, load, running apps, and failed jobs.
2. Enable maintenance mode if user mutations could make the incident worse.
3. Pause the deployment queue if Redis, Docker, Nginx, disk, or worker health is unstable.
4. Preserve logs and audit event correlation IDs. Do not paste secrets, tokens, database URLs, or private keys into tickets.
5. Suspend an abusive or unsafe project from `/admin/projects`; the worker should stop the container and serve the neutral suspension route. The suspension is refused while the deployment queue is unreachable, so the project is never marked suspended while still running. Suspending a user from `/admin/users` stops every app they own and refuses their deploys, pushes, deploy hooks, retries and rollbacks until they are reactivated. Stops wait while the queue is paused. Reactivation does not restart apps; the owner deploys again.
6. Check **Failed project cleanups** on `/admin/server` (the sidebar shows a count next to Server). Each row is a deleted project whose containers, images or routes the worker could not remove after 3 attempts. **Retry** queues the cleanup again for only the listed items; fix the cause first (Docker, the nginx helper or the registry), or the retry fails the same way.
7. Check **Email delivery** on `/admin/server` when users report missing verification or password-reset mail. It counts the last 7 days of email by status and lists the latest failed, bounced, suppressed or delayed ones with the recipient and reason. `provider_unconfigured` means the worker has no `RESEND_API_KEY`; `recipient_unavailable` means the user has no email address or the provider refused it. Content is never shown.
8. Restore the last healthy route or rollback through the deployment UI when a project-specific release caused the incident.
9. Rotate affected credentials if a secret may have been exposed.
10. Record the root cause, corrective action, affected projects, and follow-up tests in `WORKLOG.md`.

### Apps down after a reboot or Docker update

The dashboard can still say **Live** while an app container is stopped. Since PR #76, new deployments start containers with `--restart unless-stopped`, so they come back after a Docker restart or host reboot. Containers started by an older release keep `on-failure:3`, which never restarts a clean exit (a Docker package update stops containers with exit code 0). Check and fix them in place:

```sh
docker ps -a --filter label=hellodeploy.managed=true \
  --format '{{.Names}}\t{{.Status}}'
docker inspect --format '{{.Name}} {{.HostConfig.RestartPolicy.Name}}' <container>
docker update --restart unless-stopped <container> && docker start <container>
```

A redeploy also replaces the container with the current policy.

### App redirects forever or builds `http://` links

Cloudflare ends TLS and the tunnel reaches Nginx over plain HTTP. Generated routes pass the visitor's original scheme to apps as `X-Forwarded-Proto` (PR #105), so an app that trusts its proxy (for example Express `app.set('trust proxy', 1)`) sees `https`. Routes are rewritten on each activation, so a project still on a route written before that change gets the header after its next deployment.

### Legacy password accounts missing lifecycle state

Accounts created before the `User.status` field existed cannot sign in or request a
password-reset email until their lifecycle state is normalized. Inspect the bounded
count without changing data:

```sh
npm run users:status:repair
```

The command reports counts only; it does not print user IDs, email addresses, or
credentials. After verifying a current backup and entering a maintenance window, run
`npm run users:status:repair -- --confirm` against the intended database. The repair
sets only password accounts with a missing `status` to `ACTIVE`; it does not change
explicitly active, pending, suspended, or archived accounts, and it does not activate
Google-only accounts. Re-run the dry-run command and require a zero count before
restarting the web service and testing password recovery.

### Remove the unsafe email-verification TTL index

Older installations may have a MongoDB TTL index that deletes the entire user
document when an email-verification deadline expires. Application queries enforce
link expiry; MongoDB must not delete the account. Inspect the configured database
without changing it:

```sh
npm run email:index:repair
```

The command prints counts only. After confirming a current backup and the intended
database, apply the bounded repair during a maintenance window:

```sh
npm run email:index:repair -- --apply
```

The command drops only a single-field `emailVerificationExpiresAt: 1` index whose
`expireAfterSeconds` is exactly zero. Re-run the dry run and require a zero count.
Then run `npm run config:check`, restart the web and worker services, and confirm
readiness reports the notification queue healthy when email is enabled.

### GitHub webhooks rejected (rotate the webhook secret)

**Symptom:** pushes don't trigger deployments, repository access changes don't show up, and the
admin **Server & Queue** page shows **GitHub Webhooks: Rejecting**. The web log has
`Webhook: invalid signature rejected` errors, and nginx logs `401` for `GitHub-Hookshot`:

```sh
grep 'POST /api/webhooks/github' /var/log/nginx/access.log | tail -5
```

**Cause:** `GITHUB_WEBHOOK_SECRET` in `/opt/hellodeploy/.env` differs from the webhook secret saved in
the GitHub App. The verification code is fine; the two copies have drifted. From 2026-07-31 to at
least 2026-10-21, every delivery to production was rejected this way.

**Fix** (needs sudo on the host and owner access to the GitHub App):

1. Generate a new secret: `openssl rand -hex 32`.
2. Set it on the server, replacing the old value, and restart the web service:

   ```sh
   sudoedit /opt/hellodeploy/.env        # GITHUB_WEBHOOK_SECRET=<new value>
   sudo systemctl restart hellodeploy-web
   ```

3. In GitHub, open **Settings › Developer settings › GitHub Apps › (the HelloDeploy app) ›
   General**, paste the same value into **Webhook secret**, and save.
4. Under **Advanced › Recent Deliveries**, choose a recent delivery and select **Redeliver**.
5. Confirm it arrived: the redelivery shows a `200` response in GitHub, nginx logs `200` for
   `GitHub-Hookshot`, and the admin Server page shows **GitHub Webhooks: Healthy**.

Pushes made while webhooks were failing are not replayed automatically. Deploy any project that
should be on its latest commit from the dashboard.

### Resend delivery tracking

Set `RESEND_API_KEY`, `EMAIL_FROM`, and `RESEND_WEBHOOK_SECRET` as one complete
production group. In Resend, point the supported email lifecycle events at
`https://<PLATFORM_DOMAIN>/api/webhooks/resend`. Do not log or copy webhook bodies,
recipient addresses, reset codes, verification URLs, or provider error text into an
incident ticket. Diagnose with the notification correlation ID, bounded error type,
status, attempt count, and lifecycle timestamps. A database status proves local
processing or provider acknowledgement only; inbox delivery and live webhook receipt
remain external release gates.

## Admin-free custom domains (Cloudflare for SaaS)

One-time setup that lets owners connect a custom domain themselves: they point one CNAME at `customers.hellodeploy.online` from any DNS provider, and no per-domain tunnel is needed. Design: `docs/design/CUSTOM_DOMAINS_CLOUDFLARE_FOR_SAAS.md`. Until all three environment variables below are set, the old tunnel flow stays in place.

1. **Enable custom hostnames.** In the Cloudflare dashboard, open the `hellodeploy.online` zone → **SSL/TLS** → **Custom Hostnames** and enable Cloudflare for SaaS. The first 100 hostnames are free; Cloudflare may ask for a payment method on file.
2. **Create the fallback origin.** In the same zone, under **DNS** → **Records**, add a proxied `CNAME customers → d2fae729-9a0c-4c3b-a2c5-6ebaca6de6d0.cfargotunnel.com` (the platform tunnel). Back in **Custom Hostnames**, set **Fallback Origin** to `customers.hellodeploy.online` and wait for it to show Active.
3. **Let the platform tunnel pass custom hostnames to nginx.** The platform tunnel runs two connectors with separate configs, `/etc/cloudflared/config.yml` (`cloudflared.service`) and `/etc/cloudflared/hellodeploy.yml` (`cloudflared-hellodeploy.service`), and Cloudflare spreads requests across both. In **both** files, change the last ingress rule from `- service: http_status:404` to `- service: http://localhost:80`, then run `sudo systemctl restart cloudflared cloudflared-hellodeploy`. nginx answers unknown hostnames with its default server, and HelloDeploy writes a server block for each connected domain.
4. **Create an API token.** Under **My Profile** → **API Tokens** → **Create Token** → **Custom token**, grant **Zone · SSL and Certificates · Edit** on the `hellodeploy.online` zone only. Copy the zone id from the zone's Overview page.
5. **Configure HelloDeploy.** Add to `/opt/hellodeploy/.env`:
   ```
   CLOUDFLARE_API_TOKEN=<token>
   CLOUDFLARE_ZONE_ID=<zone id>
   CUSTOM_HOSTNAME_TARGET=customers.hellodeploy.online
   ```
   Then restart the web service: `sudo systemctl restart hellodeploy-web`. Setting only some of the three variables fails startup on purpose.
6. **Check it.** On a verified domain's page, **Get my DNS record** appears. After the owner swaps their records, **Check routing** reaches Live. Admin → Domains shows "Connected automatically" for such domains.

**Hard cap at 100.** Cloudflare includes 100 custom hostnames and bills each one beyond that monthly, so HelloDeploy never registers more than `CUSTOM_HOSTNAME_LIMIT` (100, hard-coded in `apps/web/src/services/cloudflare-custom-hostnames.js`). It counts what Cloudflare reports, including hostnames added by hand, and refuses when that count can't be read. At the limit, owners see "HelloDeploy can't connect more custom domains right now" and the web log records `CustomHostname: platform limit reached`. Admin → Domains shows the usage and turns amber from 90. To make room, delete stale hostnames under **SSL/TLS → Custom Hostnames**. Raise the constant only after deciding to pay.

Domains connected with a tunnel before this change keep working. Migrate them one at a time: register the hostname (Get my DNS record), switch the owner's CNAME to `customers.hellodeploy.online`, confirm Live, then retire the per-domain connector.

## Application lifecycle (pause, resume, restart, freeze)

Feature flag: `LIFECYCLE_CONTROLS_ENABLED` (web and worker, default `false`). Off hides every control and answers 404 on the endpoints, and stops schedules. **Enforcement does not depend on the flag**: the worker keeps paused projects stopped and refuses deployments for paused or frozen projects either way.

How it works: the web writes a `lifecycle_operations` record and a fenced update on `Project.lifecycle` (version number), then queues the job on the separate `lifecycle` BullMQ queue. The worker reconciles every minute: it re-dispatches operations Redis lost, fails operations after 3 attempts, stops any container that came back for a paused project (for example after a reboot, because containers run `--restart unless-stopped`), clears stale capacity reservations and expires timed freezes. It never starts a container.

- **Stuck operation** (overview shows "in progress" for minutes): check the worker unit and `lifecycle` queue in Redis. The reconciler retries ACCEPTED records after 60 s and RUNNING records with no heartbeat for 10 min, up to 3 attempts, then marks them FAILED and clears the project's pending marker. Inspect with `db.lifecycle_operations.find({ status: { $in: ['ACCEPTED','RUNNING'] } }).sort({ updatedAt: 1 })`. Do not delete records by hand.
- **Resume fails with RELEASE_MISSING**: the retained image is gone. Ask the owner to resume with "Rebuild the paused release's commit" or the latest commit. Retention pins the paused release, so this means the image was removed outside HelloDeploy.
- **Resume fails with CAPACITY_UNAVAILABLE**: the owner is at `maxRunningApps`, or host memory headroom (from the monitoring snapshot) is below the reserve. Raise the quota or free memory; unknown host memory does not block.
- **After a reboot or Docker update**: do not `docker start` a container whose project is paused (`db.projects.find({ 'lifecycle.desiredState': 'PAUSED' }, { slug: 1 })`); the reconciler stops it again within a minute. The paused page is served by nginx, not the container.
- **Platform-wide freeze**: Super Admin, `/admin/server` > Platform Deployment Freeze. Running apps keep running; queued deployments are refused at the worker. If the setting cannot be read, the worker refuses deployments (fails closed).
- **Bulk pause/resume**: `/admin/projects`, select up to 50 projects, give a reason (owners see it) and confirm; each project gets its own result.
- **Monitoring**: a paused app shows as _Stopped (Paused)_, not as an outage.

Rolling back this feature: first set `LIFECYCLE_CONTROLS_ENABLED=false` and decide what to do with paused projects (resume them, or tell their owners). A worker from before this feature does not know about pauses and would deploy or restart them. The new collections (`lifecycle_operations`, `lifecycle_schedules`) and the new project fields are ignored by older code and can stay.

## Admin operations monitoring

The `/admin` overview reads one sanitized snapshot that the **worker** publishes; the web process
never touches Docker or the host. Design and evidence:
[implementation/admin-operations-dashboard/](implementation/admin-operations-dashboard/IMPLEMENTATION_PROGRESS.md).

**What runs (worker, read-only, whether or not anyone has the page open):**

| Every                            | What                                                                                                                                  |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| resource interval (default 15 s) | `/proc` CPU, memory, swap, PSI, network; `docker ps -aq`, one `docker inspect`, `docker stats --no-stream`; queue counts; alert rules |
| disk interval (30 s)             | `statfs` on `/`, the build workspace and `/var/lib/docker`                                                                            |
| service interval (30 s)          | `systemctl show` for the platform units                                                                                               |
| probe interval (30 s)            | one HTTP GET per live release on `127.0.0.1:<port><healthCheckPath>`, 3 s timeout, 3 at a time                                        |
| 5 min                            | Nginx helper `validate`                                                                                                               |
| 30 min, background               | `docker system df`                                                                                                                    |

Redis holds `monitoring:snapshot` (TTL ≥ 90 s), `monitoring:samples` (240 raw points) and the
collector lease `monitoring:collector:lease`; events go out on `admin-ops:events`. Mongo holds
`monitoring_samples` (1 m, 5 m, 1 h and 1 d buckets, TTL from the policy, about 1.5 MB at the
defaults) and `monitoring_incidents` (resolved ones expire after 90 days).

**Settings.** `/admin/overview/settings`: personal view settings for every administrator; the
platform policy (intervals, thresholds, retention, reserves, optional collectors, notification
mute) for super administrators only, each change audited as `admin.monitoring_policy_updated` or
`_reset`. The worker picks up a saved policy within 30 seconds; no restart.

**During planned maintenance** mute notifications in the platform policy (30 min to 24 h). Checks
keep running and incidents are still recorded; only live announcements are held back. Do not turn
collectors off for maintenance.

**Reading the page.** _Unknown_ or _Unavailable_ means the evidence is missing, never that things
are fine. _Stale_ means the snapshot is more than two intervals old: check the worker
(`journalctl -u hellodeploy-worker -n 100 | grep -i monitoring`) and Redis. Acknowledging an
incident records that someone is on it; it resolves only when its rule recovers.

**After a release that changes monitoring:**

```bash
npm run production:check -- https://hellodeploy.online --expected-sha <full sha>
journalctl -u hellodeploy-worker --since "-10 min" | grep -iE "monitoring|collector"
npm run monitoring:overhead -- --cycles 8 --interval 15   # as a docker-group user, read-only
```

Expect the overview badge **Live**, a collector row reporting cycle time, and the overhead report
near the Phase 2 baseline (collector ≈0.04% host CPU, Docker ≈0.4%, p95 cycle ≈2.3 s).

**Turn it off without a rollback.** Set `MONITORING_COLLECTOR_ENABLED=false` in the worker
environment and restart `hellodeploy-worker`. Deployments are unaffected; the overview shows the
collector as Down and falls back to the web process for memory and disk.

**Roll back** with the normal [Rollback](#rollback) procedure if any of these happen after a
release: deployment throughput or queue latency regresses; worker RSS grows steadily; host memory
or disk pressure traceable to the collector; the overview shows a wrong critical state; anything
sensitive appears in `/admin/overview/snapshot` or the event stream; non-admin access to any
`/admin/overview` route. The new collections and the optional `User.dashboardPreferences` field
are additive: older code ignores them, so a rollback needs no data change. Never delete monitoring
records or loosen access as a workaround.

**Known limits.** Backup status shows Unknown: backup manifests are root-only (mode 0600) and
reading them would need a privilege change the owner has not approved. Public reachability probes
are off by default.

## Backup

Back up these assets before upgrades and after major configuration changes:

- MongoDB Atlas backup/export for platform collections.
- `/etc/hellodeploy` protected configuration.
- `/etc/nginx/hellodeploy.d` generated HelloDeploy route files.
- Cloudflare Tunnel configuration and tunnel identifiers.
- `/var/lib/hellodeploy/releases` release metadata.
- Approved persistent project volumes if they are enabled in a later phase.

Do not rely on Docker images as the only backup. Source repositories and reproducible builds remain the primary recovery path.

### Scheduled off-host backups

`hellodeploy-backup.timer` runs `infrastructure/backup-offsite.sh` daily at about 03:30. It runs
`backup.sh` (`.env`, `/var/lib/hellodeploy`, a `mongodump`, Nginx routes), adds `/etc/hellodeploy`
and `/etc/cloudflared`, and uploads one archive through an rclone `crypt` remote, which encrypts it
on the host. It refuses any remote that is not `crypt`. After a successful upload it deletes
uploads and local `/var/backups/hellodeploy/<timestamp>` directories older than
`BACKUP_RETENTION_DAYS` (default 14), so a failed run never prunes. The privacy page states this
14-day period; change both together.

Setup (once, as the owner):

1. Create a private bucket with an S3-compatible provider (Backblaze B2 recommended) and an
   application key limited to that bucket. On B2, set the bucket lifecycle to keep only the last
   version, or deleted backups stay as hidden versions.
2. `sudo apt install rclone`, then `sudo rclone config`:
   - a remote for the bucket (for example `b2store`, type `b2`, with `hard_delete = true`);
   - a `crypt` remote named `hdbackup` wrapping `b2store:<bucket>`, with generated password and
     salt.
3. Save both crypt passwords in your password manager. Without them, no backup can be decrypted,
   and a dead host takes `/root/.config/rclone/rclone.conf` with it.
4. `sudo bash infrastructure/install-backup.sh --remote hdbackup:hellodeploy`. It writes
   `/etc/hellodeploy/backup.conf`, runs the first backup, and enables the timer only if that
   succeeds.

Check: `sudo rclone lsl hdbackup:hellodeploy` lists the uploads;
`journalctl -u hellodeploy-backup -n 20` shows the last run; `systemctl list-timers
hellodeploy-backup.timer` shows the next. A failed run only appears there, so look weekly.

Restore drill (#67), on a clean host with HelloDeploy installed and the same rclone remotes:

1. `sudo rclone copy hdbackup:hellodeploy/<archive>.tar .` and `tar -xf <archive>.tar`.
2. `sudo bash infrastructure/restore.sh backup` restores `.env`, data, routes and the database.
3. Unpack `host-config.tar.gz` into `/etc` by hand, keeping `root:hellodeploy-config` and `0640`
   on files the services read.
4. Follow **Restore** below from step 6, and record the date and result in the worklog.

## Restore

1. Put the platform into maintenance mode.
2. Pause the deployment queue.
3. Restore MongoDB data to the intended database.
4. Restore protected configuration and verify file permissions.
5. Restore Nginx HelloDeploy route files and run `nginx -t`.
6. Restart web, worker, Redis, Nginx, and Cloudflare Tunnel services as needed.
7. Open `/health` and `/admin/server`.
8. Resume the queue only after host, queue, and route checks pass.
9. Disable maintenance mode after a successful smoke test.

## Upgrade

1. Confirm the working tree is clean and the current release commit is recorded.
2. Back up MongoDB, configuration, Nginx route files, and release metadata.
3. Enable maintenance mode.
4. Let `infrastructure/upgrade.sh` pause the deployment queue and wait up to 10 minutes for active jobs to drain. Set `HELLODEPLOY_UPGRADE_DRAIN_TIMEOUT_MS` only when a documented workload needs a different 1-second to 1-hour deadline.
5. Pull or deploy the new release.
6. Run `npm ci --omit=dev` from the immutable release.
7. Run `npm run lint`, `npm run format:check`, and `npm test`.
8. Restart web and worker processes.
9. Check `/health`, `/admin/server`, queue status, and a known project route.
10. Confirm the script restored the queue's prior state, then disable maintenance mode. A queue that was already paused remains paused.

`infrastructure/upgrade.sh` automatically checks out the previous full commit when candidate installation or verification fails. It reinstalls locked dependencies, validates both service configurations, restores the previous service units and platform ingress, restarts services, and runs the complete installed-host verifier. It resumes the deployment queue only when the script paused it and rollback verifies successfully. Treat a `CRITICAL: rollback ... failed verification` message as an outage: keep the queue paused and inspect `journalctl -u 'hellodeploy-*'` before attempting another change.

## Automatic deploys

The host cannot receive inbound connections, so GitHub cannot push a deploy. Instead `hellodeploy-autodeploy.timer` runs `scripts/autodeploy.js` as root every 5 minutes. It fetches `main` and runs `infrastructure/upgrade.sh --ref <sha>` only when:

- `main` is ahead of `/opt/hellodeploy` and contains the deployed commit, so a release deployed by hand from another ref is never moved backwards;
- the `CI` workflow (`ci.yml`) completed successfully on a push of that commit. CodeQL is ignored because its upload always fails on this plan;
- that commit has not already failed to deploy.

`upgrade.sh` still does the backup, queue drain, verification, and automatic rollback. A failed upgrade marks the unit failed and records the commit in `failedShas` in `/var/lib/hellodeploy/autodeploy-state.json`; the next commit on `main` is tried normally. After a successful deploy, `/var/backups/hellodeploy` keeps the newest 10 backups plus the first backup of each of the last 12 months as monthly restore points; older ones are deleted.

**Install once.** `/opt/hellodeploy` must already run a release that contains `scripts/autodeploy.js`, so deploy that release with `upgrade.sh` first, then:

```bash
sudo bash infrastructure/install-autodeploy.sh
```

The installer pins GitHub's SSH host key, creates a read-only deploy key and prints it for `Settings → Deploy keys` (re-run after adding it), switches the checkout's `origin` to SSH with that key, and stores a fine-grained token with **Actions: Read-only** in `/etc/hellodeploy/autodeploy-github-token`. Manual `upgrade.sh` runs then fetch with the deploy key too, without a credentials prompt.

| Task                             | Command                                                                     |
| -------------------------------- | --------------------------------------------------------------------------- |
| Watch                            | `journalctl -u hellodeploy-autodeploy -f`                                   |
| Next check                       | `systemctl list-timers hellodeploy-autodeploy.timer`                        |
| Check now without deploying      | `sudo node /opt/hellodeploy/scripts/autodeploy.js --dry-run`                |
| Pause (incident, manual upgrade) | `sudo touch /etc/hellodeploy/autodeploy.disabled`                           |
| Resume                           | `sudo rm /etc/hellodeploy/autodeploy.disabled`                              |
| Retry a failed commit            | Remove it from `failedShas` in `/var/lib/hellodeploy/autodeploy-state.json` |

Pause auto-deploy before running `upgrade.sh` by hand so the two never overlap. Production `.env` changes are not in git and still need a manual edit and service restart.

## Host Node.js runtime

Production runs NodeSource's Node 22 at `/usr/bin/node`, from the same source `infrastructure/install.sh` uses. That build bundles Brotli and OpenSSL, so only a new Node package fixes a Node security release. The host ran Ubuntu's `nodejs` (which links the system `libbrotli1`, OpenSSL and `libnode127`) until 2026-10-26. The switch below is kept for any host still on the Ubuntu package.

**Patch release (NodeSource already installed).** Pause as in step 3, run `sudo apt update && sudo apt-get install --only-upgrade nodejs`, then follow steps 7–10.

**Switching from Ubuntu's package.** Work in a quiet window: no build running, and no pilot watch in progress. All four HelloDeploy services, `hellodeploy-autodeploy` and `pm2-henz` run `/usr/bin/node`. The native addons (`argon2`, `msgpackr-extract`) are N-API, so a Node 22 patch release does not need a rebuild.

1. **Check Ubuntu first.** Run `sudo apt update && apt-cache policy libbrotli1 nodejs`. If Ubuntu has a fixed package, install it with `sudo apt install --only-upgrade libbrotli1 nodejs` and go to step 7. Otherwise continue with NodeSource.
2. **Save the distro packages for rollback.**

   ```bash
   sudo mkdir -p /var/backups/hellodeploy/node-distro && cd /var/backups/hellodeploy/node-distro
   dpkg -l | grep -E 'node|npm|handlebars' | sudo tee installed-before.txt
   for p in nodejs libnode127 npm; do sudo apt-get download "$p=$(dpkg-query -W -f='${Version}' "$p")"; done
   ```

3. **Pause.** Run `sudo touch /etc/hellodeploy/autodeploy.disabled`, then
   `sudo bash -c 'cd /opt/hellodeploy && node scripts/queue-maintenance.js pause-and-drain --state-file /var/backups/hellodeploy/node-distro/queue-state.json'`.
4. **Add NodeSource.** Download the setup script, read it, then run it:

   ```bash
   curl -fsSL https://deb.nodesource.com/setup_22.x -o /tmp/nodesource_setup.sh
   sudo bash /tmp/nodesource_setup.sh
   apt-cache policy nodejs
   ```

   The candidate must be the fixed release from `deb.nodesource.com`, for example `22.23.4-1nodesource1`. Note the source and pin files the script reports; rollback removes them.

5. **Simulate.** Run `sudo apt-get -s install nodejs` and read the `Remv` lines. Expect only the distro `npm`, `libnode-dev`, `nodejs-doc`, `handlebars` and `node-*` library packages; HelloDeploy uses none of them. Stop if anything else would be removed.
6. **Install.** Run `sudo apt-get install -y nodejs`. npm keeps working: `/usr/local/bin/npm` (11.x, installed globally) comes first on `PATH`.
7. **Check before restarting.**

   ```bash
   node -v                                    # the fixed release
   ldd /usr/bin/node | grep -c brotli         # NodeSource: 0 (bundled, patched)
   which npm && npm -v                        # /usr/local/bin/npm
   sudo bash -c 'cd /opt/hellodeploy && node -e "require(\"argon2\"); require(\"msgpackr-extract\")"'
   node -e "fetch('https://api.github.com').then((r) => console.log(r.status))"
   ```

   `process.versions.brotli` may not change after a fix, because Node cherry-picks patches into its bundled copy. 22.23.4 still reports `1.1.0`. Check the release notes instead.

8. **Restart.** Run `sudo systemctl restart hellodeploy-nginx-helper hellodeploy-web hellodeploy-worker pm2-henz`. Running processes keep the old libraries mapped until they restart.
9. **Verify.**
   - Run `sudo bash -c 'cd /opt/hellodeploy && bash infrastructure/verify-installation.sh'`.
   - Check that `/ready` returns 200 and `/admin/server` shows MongoDB, Redis, Docker and the webhook as healthy.
   - Check that `journalctl -u 'hellodeploy-*' --since -10min` shows no TLS or `ERR_` errors.
10. **Resume and test.** Follow these steps in order:
    1. Run `sudo bash -c 'cd /opt/hellodeploy && node scripts/queue-maintenance.js resume --state-file /var/backups/hellodeploy/node-distro/queue-state.json'`.
    2. Redeploy one app, such as HelloEventHub, and confirm it reaches HEALTHY. It cannot run while the queue is paused.
    3. Run `sudo rm /etc/hellodeploy/autodeploy.disabled`.
    4. Watch the next autodeploy run, because it runs `npm ci` on the new runtime.

**Rollback.** Follow these steps in order:

1. Pause the queue and autodeploy as in step 3.
2. Delete the files step 4 created: `/etc/apt/sources.list.d/nodesource.sources`, `/etc/apt/preferences.d/nodejs`, `/etc/apt/preferences.d/nsolid` and `/usr/share/keyrings/nodesource.gpg`. Then run `sudo apt update`. The pins (priority 600) would otherwise keep the NodeSource package.
3. Run `sudo apt-get install --allow-downgrades /var/backups/hellodeploy/node-distro/*.deb`.
4. Restart the services as in step 8, then verify as in step 9.
5. Reinstall any package in `installed-before.txt` that is now missing and still needed.

## Host nginx sites outside HelloDeploy

HelloDeploy writes its own routes to `/etc/nginx/hellodeploy.d/` and the platform vhost to
`/etc/nginx/conf.d/hellodeploy-platform.conf`. Three host-managed sites sit alongside them, set up
on 2026-10-22:

- `sites-enabled/default`: the catch-all for hostnames no site claims. It returns `404` with the
  branded "Site not found" page (`apps/web/public/site-not-found.html`, which explains the likely
  causes and invites visitors to deploy their own app). Install or refresh it from the repository:
  `sudo cp /opt/hellodeploy/infrastructure/nginx/default-site.conf /etc/nginx/sites-available/default`,
  then `sudo nginx -t && sudo systemctl reload nginx`. Every install and upgrade republishes
  the page, together with the platform outage page, to `/var/www/hellodeploy-status/`. nginx runs as
  `www-data` and cannot read the checkout, which holds the production `.env`.
- `sites-enabled/www-redirects`: redirects `www.hellopera.online`, `www.hellorun.online`, and
  `www.hellouniversity.online` to their apex domains. Add a domain's `www.` name here when a
  custom domain's `www.` should work and is not added in HelloDeploy itself.
- `sites-enabled/hellotasks`: a pre-HelloDeploy app on port 3000, outside HelloDeploy.

After editing any of them: `sudo nginx -t && sudo systemctl reload nginx`.

## Image templates

Production builds use the `legacy` image template (`USER_IMAGE_TEMPLATE_VERSION=legacy`). The
`optimized-v1` template adds safer build-context exclusions and builds Next.js apps that have no
`public/` folder, which `legacy` cannot. Enable it for chosen projects only, by adding their
project ids to `USER_IMAGE_OPTIMIZED_PROJECT_IDS` in `/opt/hellodeploy/.env` and restarting the
worker; their next deploy uses it. Making it the default is a separate rollout decision (see the
[docker-optimization plan](docker-optimization/README.md)).

## Multi-runtime pilots

Next.js modes, Python, PHP, Java, owner Dockerfiles, and prebuilt images are merged but every
pilot is **off** in production (checked 2026-10-21: no `MULTIRUNTIME_*` variable is set, and
`config:check` passes). Do not set a pilot flag on the production host until its gates in
[multi-runtime/STATUS.md](multi-runtime/STATUS.md) pass.

- Check the flags without printing other values:
  `sudo grep -E '^MULTIRUNTIME_' /opt/hellodeploy/.env || echo "no pilot flags set"`.
- Provisioning the build tier, the GHCR deletion probe, acceptance runs, and the stop procedure
  are in the [BuildKit and GHCR runbook](multi-runtime/BUILDKIT_GHCR_RUNBOOK.md); the variables
  are in [ENVIRONMENT.md](ENVIRONMENT.md).
- To stop a pilot: remove its project from the allowlist (or set the flag to `false`) and
  restart web and worker. Retained releases keep running; nothing is deleted.

## Audit event retention

Audit events are kept for 90 days, as the Privacy Policy states, and each event names its project in `projectId`. Mongoose never changes an existing TTL index, so a host that ran a release from before 2026-10-15 still deletes audit events after 7 days until this one-off repair runs. The same script links older events to their project. Auto-deploy does not run it. Run it once by hand after that release is live, dry run first:

```bash
# /opt/hellodeploy is not readable by the login user, so cd inside sudo; a bare
# `cd` fails and the script would run from the current directory and its .env.
sudo bash -c 'cd /opt/hellodeploy && node scripts/repair-audit-retention.js'            # dry run
sudo bash -c 'cd /opt/hellodeploy && node scripts/repair-audit-retention.js --confirm'
```

It needs only the app's normal `readWrite` database role.

It is safe to re-run: a second run finds nothing to change.

## Deployment study archive

Raw deployment logs expire after 30 days. Every hour, and when it starts, the worker copies finished deployments (settled for 10 minutes) into the `study_deployments` collection. Each copy holds the outcome, failure code, timings per stage, and up to 2,000 log lines, after `apps/worker/src/deployment/study-anonymizer.js` has redacted secrets and replaced names, emails, repository and project names, domains, commit hashes, IP addresses, and private URL hosts with placeholders. Rows hold no user, project, repository, commit, or deployment ids. `studyProjectKey` and `studyId` are random values kept only on the live `Project` and `Deployment`, so a deleted project's rows can no longer be linked back. This is the retention the Privacy Policy describes.

The same sweep copies project audit events into `study_audit_events` before their 90-day expiry. A row keeps the action, outcome, UTC day and hour, the actor's kind (`system`, `member`, `admin` or `other`) and project role, plus allowlisted metadata: counts, deployment numbers, trigger types, failure codes and roles. It never stores the actor id, IP, user agent, names, emails, hostnames, commit hashes or secret names. `studyId` is a SHA-256 of the project's `studyKey` and the event id. Progress is a cursor in `platform_settings` (`study.audit_cursor`), so the raw audit events are never modified.

Export for analysis (NDJSON, one deployment per line, file mode 0600):

```bash
cd /opt/hellodeploy
sudo node scripts/export-study-dataset.js --out ~/study.ndjson --since 2026-10-01
```

Add `--dataset audit` to export the anonymized audit events instead.

## Rollback

1. Enable maintenance mode and pause the queue.
2. Restore the previous application release or Git commit.
3. Restore configuration only if the failed upgrade changed it.
4. Restore the release's systemd units and platform ingress, reload systemd, and restart the helper, web, and worker services.
5. Run the installed-host verifier, `/ready`, `/admin/server`, and one known project route smoke test.
6. Resume the queue and disable maintenance mode after checks pass.

## Uninstall

Use `infrastructure/uninstall.sh` for host cleanup. Before running it, back up MongoDB, Nginx route files, protected configuration, and any project volumes that must be retained.
