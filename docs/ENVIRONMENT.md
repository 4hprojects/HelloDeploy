# Environment Variable Reference

Updated 2026-10-21.

All configuration is read from the process environment (a `.env` file at the repo root is loaded via `dotenv` by both apps). "Required (prod)" means startup fails without it when `NODE_ENV=production`; in development a safe default applies.

Source of truth: [apps/web/src/config/env.js](../apps/web/src/config/env.js) and [apps/worker/src/config/env.js](../apps/worker/src/config/env.js).

## Core

| Variable         | Used by     | Required (prod) | Default (dev)                           | Purpose                                                                                |
| ---------------- | ----------- | --------------- | --------------------------------------- | -------------------------------------------------------------------------------------- |
| `NODE_ENV`       | web, worker | —               | `development`                           | Environment mode; `production` enables rate limiting, secure cookies, strict config    |
| `PORT`           | web         | no              | `3000`                                  | Web server listen port                                                                 |
| `HOST`           | web         | no              | `localhost`                             | Web server bind address                                                                |
| `MONGODB_URI`    | web, worker | **yes**         | `mongodb://127.0.0.1:27017/hellodeploy` | MongoDB connection string                                                              |
| `REDIS_URL`      | web, worker | managed         | —                                       | Preferred managed Redis connection; remote production connections must use `rediss://` |
| `REDIS_HOST`     | web, worker | no              | `127.0.0.1`                             | Legacy/local Redis host, used only when `REDIS_URL` is empty                           |
| `REDIS_PORT`     | web, worker | no              | `6379`                                  | Legacy/local Redis port                                                                |
| `REDIS_PASSWORD` | web, worker | no              | —                                       | Legacy/local Redis password                                                            |
| `LOG_LEVEL`      | web, worker | no              | `debug` dev / `info` prod               | `error` \| `warn` \| `info` \| `debug`                                                 |

`REDIS_URL` is authoritative when present, so stale legacy Redis fields cannot redirect a service. Production rejects `redis://` for a non-loopback endpoint and rejects non-loopback `REDIS_HOST`; use `rediss://` for managed Redis. Diagnostics and logs report only a bounded connection mode or error classification, never the URL, hostname, username, password, or provider endpoint.

## Security

| Variable                      | Used by     | Required (prod) | Default (dev)   | Purpose                                                                                                                                  |
| ----------------------------- | ----------- | --------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `SESSION_SECRET`              | web         | **yes**         | dev placeholder | Session cookie signing secret                                                                                                            |
| `HELLODEPLOY_MASTER_KEY`      | web, worker | **yes**         | dev placeholder | Base64-encoded 32-byte master key encrypting environment secrets (`scripts/generate-secrets.js` can create one)                          |
| `HELLODEPLOY_MASTER_KEY_NEXT` | web, worker | no              | —               | Distinct base64-encoded 32-byte key set only during rotation; startup validates it before secret access                                  |
| `TURNSTILE_SITE_KEY`          | web         | no              | —               | Cloudflare Turnstile site key (bot protection on sign-in, account creation, and password recovery); must be paired with the secret       |
| `TURNSTILE_SECRET_KEY`        | web         | no              | —               | Cloudflare Turnstile server secret; must be paired with the site key. Production without either key passes `config:check` with a warning |
| `GOOGLE_CLIENT_ID`            | web         | no              | —               | Google OAuth 2.0 web client ID; must be paired with `GOOGLE_CLIENT_SECRET`                                                               |
| `GOOGLE_CLIENT_SECRET`        | web         | no              | —               | Google OAuth 2.0 web client secret; must be paired with `GOOGLE_CLIENT_ID`                                                               |

Turnstile is enabled only when `NODE_ENV=production`. In development and test modes, the web application ignores both Turnstile variables so local sessions and automated tests do not render the widget or contact Cloudflare. Production requires the site and secret keys to be configured together: set both or leave both empty.

To enable Google authentication, create an OAuth 2.0 **Web application** client in Google Cloud, configure its consent screen, and register the exact authorized redirect URI `https://<PLATFORM_DOMAIN>/auth/google/callback`. For local development, register `http://localhost:3000/auth/google/callback` as a separate redirect URI. Set both Google variables or leave both empty; partial configuration fails startup validation. HelloDeploy requests only `openid email profile` and does not retain Google access or refresh tokens.

## Platform / routing

| Variable                       | Used by     | Required (prod)    | Default                                                                              | Purpose                                                                                                                                                                                                                |
| ------------------------------ | ----------- | ------------------ | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PLATFORM_DOMAIN`              | web, worker | no                 | web `localhost:<PORT>` / worker `hellodeploy.online`                                 | Public dashboard and authentication hostname; worker fallback for backward compatibility                                                                                                                               |
| `DEPLOYMENT_DOMAIN`            | web, worker | no                 | web: `PLATFORM_SUBDOMAIN_SUFFIX` without the leading dot / worker: `PLATFORM_DOMAIN` | Wildcard application routing base; a project serves at `<slug>.<DEPLOYMENT_DOMAIN>`                                                                                                                                    |
| `PLATFORM_SUBDOMAIN_SUFFIX`    | web         | no                 | `.hellodeploy.online`                                                                | Dashboard display suffix; keep equal to `.` plus `DEPLOYMENT_DOMAIN`                                                                                                                                                   |
| `GOOGLE_SITE_VERIFICATION`     | web         | no                 | —                                                                                    | Search Console HTML-tag token (the `content` value only); adds the verification meta tag to `/` when set                                                                                                               |
| `ADSENSE_CLIENT_ID`            | web         | no                 | —                                                                                    | AdSense publisher id (`ca-pub-` + 16 digits). When set, adds the `google-adsense-account` meta tag to every page and serves `/ads.txt`, so Google can verify the site before any ad renders                            |
| `ADSENSE_ENABLED`              | web         | no                 | `false`                                                                              | Owner switch for ads. With `ADSENSE_CLIENT_ID` it adds the AdSense and consent-dialog hosts to the CSP and allows inline styles; article slots also need `ADSENSE_ARTICLE_SLOT_ID` and `adEligible: true` front matter |
| `ADSENSE_ARTICLE_SLOT_ID`      | web         | no                 | —                                                                                    | AdSense ad unit id (6–12 digits) for the slot after a Learning Hub article body                                                                                                                                        |
| `GA4_MEASUREMENT_ID`           | web         | no                 | —                                                                                    | Google Analytics 4 measurement id (`G-…`) for public pages; signed-in, auth, and admin pages never load it                                                                                                             |
| `ANALYTICS_CONSENT_READY`      | web         | no                 | `false`                                                                              | Owner confirmation that Google's consent message is published. GA4 runs only with this, `GA4_MEASUREMENT_ID`, and `ADSENSE_CLIENT_ID` (the consent tag's publisher id)                                                 |
| `DONATIONS_ENABLED`            | web         | no                 | `false`                                                                              | Shows the voluntary donation section on `/pilot` when `true` and at least one destination below is valid                                                                                                               |
| `PAYPAL_DONATE_URL`            | web         | no                 | —                                                                                    | PayPal hosted donate button URL (`https://www.paypal.com/donate?hosted_button_id=…`); anything else is ignored                                                                                                         |
| `DONATION_GCASH_QR_PATH`       | web         | no                 | —                                                                                    | Owner-supplied GCash QR image under `/assets/support/` (`.png` or `.webp`)                                                                                                                                             |
| `DONATION_BANK_QR_PATH`        | web         | no                 | —                                                                                    | Owner-supplied bank transfer QR image under `/assets/support/` (`.png` or `.webp`)                                                                                                                                     |
| `NGINX_ENABLED`                | worker      | no                 | `false`                                                                              | When `true`, the worker writes nginx server blocks and reloads nginx on activation                                                                                                                                     |
| `ALLOW_UNROUTED_RELEASES`      | worker      | no (must be unset) | `false`                                                                              | Local pipeline testing only: lets a release go live with `NGINX_ENABLED=false`. Without it, such a release fails as `ROUTE_NOT_CONNECTED` and the previous release keeps serving                                       |
| `NGINX_HELLODEPLOY_CONFIG_DIR` | worker      | no                 | `/etc/nginx/hellodeploy.d`                                                           | Directory for generated per-app nginx configs                                                                                                                                                                          |
| `NGINX_BINARY_PATH`            | worker      | no                 | `nginx` (Nginx helper: `/usr/sbin/nginx`)                                            | nginx binary used for `-t` validation and reload                                                                                                                                                                       |
| `NGINX_HELPER_SOCKET`          | worker      | no                 | `/run/hellodeploy/nginx-helper.sock`                                                 | Local Unix socket used to request privileged Nginx route changes                                                                                                                                                       |
| `NGINX_HELPER_TIMEOUT_MS`      | worker      | no                 | `15000`                                                                              | Maximum time to wait for the local Nginx helper                                                                                                                                                                        |

### Local development must not share production's database or queue

A worker started by `npm run dev` on the production host picks up production deployments whenever its `MONGODB_URI` and `REDIS_*` point at production's. On 2026-10-14, such a worker, running with `NGINX_ENABLED=false`, took real deployments and marked them live with no route. Use a separate MongoDB database and a separate Redis instance or db index for development. Each worker checks the `deployment-environment` marker in its database at startup:

- A production worker records `production` in an unmarked database and refuses a database registered to any other environment.
- A nonproduction pilot worker with `HELLODEPLOY_NONPRODUCTION_ENVIRONMENT_ID` records that id and refuses any database registered to a different id or to production.
- A development worker without that id refuses any marked database, with or without Nginx routing.

## Custom domains (web)

All three set enables admin-free custom domains (Cloudflare for SaaS, see `docs/OPERATIONS_RUNBOOKS.md`); none keeps the per-domain tunnel flow. A partial set fails startup.

| Variable                 | Used by | Required (prod) | Default | Purpose                                                                          |
| ------------------------ | ------- | --------------- | ------- | -------------------------------------------------------------------------------- |
| `CLOUDFLARE_API_TOKEN`   | web     | no              | —       | Token with _SSL and Certificates: Edit_ on the platform zone only                |
| `CLOUDFLARE_ZONE_ID`     | web     | no              | —       | Zone id of `hellodeploy.online`                                                  |
| `CUSTOM_HOSTNAME_TARGET` | web     | no              | —       | Fallback origin owners point their CNAME at, e.g. `customers.hellodeploy.online` |

## GitHub App

The platform can start without a GitHub App, but repository connection, webhooks, and deployments require the complete integration. In production, configure every row in this group or leave the entire group empty; partial configuration fails validation. Use either the private-key path or the inline private key, not both.

| Variable                      | Used by     | Purpose                                                                  |
| ----------------------------- | ----------- | ------------------------------------------------------------------------ |
| `GITHUB_APP_ID`               | web, worker | GitHub App ID                                                            |
| `GITHUB_APP_NAME`             | web         | GitHub App slug (install links)                                          |
| `GITHUB_APP_PRIVATE_KEY_PATH` | web, worker | Path to the App's PEM (alternative: inline via `GITHUB_APP_PRIVATE_KEY`) |
| `GITHUB_APP_PRIVATE_KEY`      | web, worker | PEM contents, inline                                                     |
| `GITHUB_WEBHOOK_SECRET`       | web         | HMAC secret validating `X-Hub-Signature-256` on `/api/webhooks/github`   |

## Worker build/deploy

Every `MULTIRUNTIME_*` pilot flag below is off by default, and none is set in production
(checked 2026-10-21). Enabling one needs the build tier described in the
[BuildKit and GHCR runbook](multi-runtime/BUILDKIT_GHCR_RUNBOOK.md) and the gates in
[multi-runtime/STATUS.md](multi-runtime/STATUS.md).

| Variable                                   | Required (prod)        | Default                                         | Purpose                                                                                                                                                                                                                                          |
| ------------------------------------------ | ---------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `WORKER_CONCURRENCY`                       | no                     | `1`                                             | Parallel BullMQ deployment jobs per worker process                                                                                                                                                                                               |
| `NOTIFICATION_WORKER_CONCURRENCY`          | no                     | `4`                                             | Independent parallel email-delivery jobs                                                                                                                                                                                                         |
| `BUILD_TIMEOUT_MS`                         | no                     | `600000`                                        | Default build time limit for projects without a quota override, and the host-wide hard cap no override can exceed. Read by web and worker (same `.env`)                                                                                          |
| `BUILD_MEMORY_MB`                          | no                     | `1024`                                          | Build memory ceiling. Enforced only through `BUILD_BUILDER_NAME`; BuildKit ignores the per-build flag                                                                                                                                            |
| `BUILD_BUILDER_NAME`                       | no                     | empty                                           | Local mode: dedicated builder the worker may create. Remote mode: pre-provisioned authenticated-TLS Buildx context that the worker only probes and uses                                                                                          |
| `BUILD_DNS_SERVERS`                        | no                     | empty                                           | Local mode: comma-separated resolver IPs pinned into the dedicated builder (for example `192.168.100.1,1.1.1.1`). Without it the builder keeps the host resolvers from its last start. Recreate the builder after changing it                    |
| `BUILD_EXECUTOR`                           | no                     | `local`                                         | Build executor (`local` or `remote-buildkit`). Remote mode exports each image to the worker, which pushes it to the configured registry with ORAS; it never falls back to a local build                                                          |
| `USER_IMAGE_REGISTRY`                      | pilot only             | empty                                           | Lowercase private GHCR image prefix used by the remote executor, such as `ghcr.io/example/hellodeploy-apps`                                                                                                                                      |
| `REGISTRY_MANIFEST_DELETE_ENABLED`         | pilot only             | `false`                                         | Allows digest-safe GHCR manifest deletion through ORAS; required for the Next.js pilot so retention cannot leak registry artifacts                                                                                                               |
| `REGISTRY_DELETE_API`                      | pilot only             | `oci`                                           | How cleanup deletes platform images: `oci` sends the OCI manifest DELETE through ORAS; `github-packages` deletes package versions through the GitHub REST API, for registries that refuse the OCI call                                           |
| `GHCR_PACKAGES_TOKEN_PATH`                 | with `github-packages` | —                                               | File holding a classic token with `read:packages` and `delete:packages`, readable only by the worker; checked at startup                                                                                                                         |
| `GHCR_PACKAGES_OWNER_TYPE`                 | with `github-packages` | `org`                                           | `org` or `user`: who owns the platform image repository                                                                                                                                                                                          |
| `MULTIRUNTIME_NEXT_V1_ENABLED`             | no                     | `false`                                         | Exposes versioned Next.js strategies only when set to `true`; worker validation also requires remote BuildKit, GHCR, an allowlist, and concurrency `1`                                                                                           |
| `MULTIRUNTIME_NEXT_V1_PROJECT_IDS`         | pilot only             | empty                                           | Comma-separated project ObjectIds allowed to select the versioned Next.js strategies                                                                                                                                                             |
| `MULTIRUNTIME_PYTHON_V1_ENABLED`           | no                     | `false`                                         | Exposes the Flask, FastAPI, and Django strategies only when set to `true`; the worker requires the same isolated build path as the Next.js pilot                                                                                                 |
| `MULTIRUNTIME_PYTHON_V1_PROJECT_IDS`       | pilot only             | empty                                           | Comma-separated project ObjectIds allowed to select the Python strategies                                                                                                                                                                        |
| `MULTIRUNTIME_PHP_V1_ENABLED`              | no                     | `false`                                         | Exposes the plain PHP and Laravel strategies only when set to `true`; the worker requires the same isolated build path as the Next.js pilot                                                                                                      |
| `MULTIRUNTIME_PHP_V1_PROJECT_IDS`          | pilot only             | empty                                           | Comma-separated project ObjectIds allowed to select the PHP strategies                                                                                                                                                                           |
| `MULTIRUNTIME_JAVA_V1_ENABLED`             | no                     | `false`                                         | Exposes the Spring Boot Maven and Gradle strategies only when set to `true`; the worker requires the same isolated build path as the Next.js pilot                                                                                               |
| `MULTIRUNTIME_JAVA_V1_PROJECT_IDS`         | pilot only             | empty                                           | Comma-separated project ObjectIds allowed to select the Java strategies                                                                                                                                                                          |
| `MULTIRUNTIME_DOCKERFILE_V1_ENABLED`       | no                     | `false`                                         | Lets allowlisted projects build their own Dockerfile on the remote builder; requires `IMAGE_SCANNER=trivy`                                                                                                                                       |
| `MULTIRUNTIME_DOCKERFILE_V1_PROJECT_IDS`   | pilot only             | empty                                           | Comma-separated project ObjectIds allowed to build their own Dockerfile                                                                                                                                                                          |
| `MULTIRUNTIME_OCI_V1_ENABLED`              | no                     | `false`                                         | Lets allowlisted projects deploy a prebuilt docker.io or ghcr.io image; requires `IMAGE_SCANNER=trivy`                                                                                                                                           |
| `MULTIRUNTIME_OCI_V1_PROJECT_IDS`          | pilot only             | empty                                           | Comma-separated project ObjectIds allowed to deploy a prebuilt image                                                                                                                                                                             |
| `BUILDER_CONTROL_ENABLED`                  | no                     | `false`                                         | Web and worker. Turns on the on-demand build service that super-admins start and stop ([design](multi-runtime/BUILDER_CONTROL_DESIGN.md)); refused together with the owner-image pilots or `BUILD_EXECUTOR=remote-buildkit`                      |
| `BUILDER_CONTROL_BUILDX_NAME`              | with builder control   | empty                                           | Buildx builder (the `remote` driver) for the on-demand builder; must differ from `BUILD_BUILDER_NAME`, which legacy Node builds keep using                                                                                                       |
| `BUILDER_CONTROL_ENDPOINT`                 | with builder control   | empty                                           | `unix://` or `tcp://` BuildKit address the builder must report; the Docker daemon socket is refused                                                                                                                                              |
| `BUILDER_CONTROL_UNIT`                     | no                     | `hellodeploy-buildkitd.service`                 | The one `hellodeploy-*.service` unit the worker may start, stop and kill                                                                                                                                                                         |
| `BUILDER_CONTROL_STORE_PATH`               | no                     | `/var/lib/hellodeploy-builder`                  | Builder cache mount, read for free space by the admission check                                                                                                                                                                                  |
| `IMAGE_SCANNER`                            | no                     | `none`                                          | `trivy` scans owner images for fixable critical vulnerabilities before activation                                                                                                                                                                |
| `CUSTOM_IMAGE_MAX_MB`                      | no                     | `2048`                                          | Largest uncompressed owner image the worker will run                                                                                                                                                                                             |
| `HELLODEPLOY_NONPRODUCTION_ENVIRONMENT_ID` | pilot only             | empty                                           | 8–128 letters, digits, `-` or `_` naming a nonproduction pilot database. Must equal the acceptance `confirmationId`. Rejected with `NODE_ENV=production`                                                                                         |
| `USER_IMAGE_TEMPLATE_VERSION`              | no                     | `legacy`                                        | Default hosted user-image template (`legacy` or `optimized-v1`)                                                                                                                                                                                  |
| `USER_IMAGE_OPTIMIZED_PROJECT_IDS`         | no                     | empty                                           | Comma-separated project ObjectIds allowed to use `optimized-v1`                                                                                                                                                                                  |
| `RUNTIME_MEMORY_MB`                        | no                     | `256`                                           | Default memory for each deployed application container when no quota override applies. Read by web and worker (same `.env`)                                                                                                                      |
| `CONTAINER_STOP_GRACE_SECONDS`             | no                     | `30`                                            | Worker: seconds an app container gets after SIGTERM to finish in-flight requests before Docker kills it, on stop, swap and restart (1–300)                                                                                                       |
| `BUILD_WORKSPACE_ROOT`                     | no                     | `/var/lib/hellodeploy/builds`                   | Scratch dir for cloned build contexts                                                                                                                                                                                                            |
| `SOURCE_CACHE_DIR`                         | no                     | `/var/lib/hellodeploy/source-cache`             | Worker: public-repository archives cached by commit SHA (newest 3 per repository) so redeploys and retries skip the download. Empty disables it                                                                                                  |
| `MONITORING_COLLECTOR_ENABLED`             | no                     | `true`                                          | Worker: run the admin operations collector (host `/proc`, `docker ps/inspect/stats`, `systemctl show`; read-only). `false` stops sampling; deployments are unaffected.                                                                           |
| `OBSERVABILITY_TRAFFIC_ENABLED`            | no                     | `false`                                         | Worker: receive the nginx `hd_telemetry` feed on loopback UDP and publish per-project traffic and 5-minute visitor estimates to Redis. Needs `infrastructure/nginx/hellodeploy-telemetry.conf` installed. Off: no listener, nothing else changes |
| `OBSERVABILITY_TRAFFIC_PORT`               | no                     | `5514`                                          | Worker: loopback UDP port for the telemetry feed (1024–65535). Must match the port in `hellodeploy-telemetry.conf`                                                                                                                               |
| `OBSERVABILITY_HISTORY_ENABLED`            | no                     | `false`                                         | Worker: write minute/hour/day aggregates (traffic, per-project and host resources) to SQLite and materialize chart series into Redis. Off: live views only                                                                                       |
| `OBSERVABILITY_DB_PATH`                    | no                     | `/var/lib/hellodeploy/observability/metrics.db` | Worker: SQLite history file. Must be on local disk, writable only by the worker user, outside any web root                                                                                                                                       |
| `OBSERVABILITY_HISTORY_MIN_FREE_MB`        | no                     | `1024`                                          | Worker: history writes pause (and an alert opens) when the database filesystem has less free space than this                                                                                                                                     |
| `RELEASE_METADATA_ROOT`                    | no                     | `/var/lib/hellodeploy/releases`                 | Reserved: parsed by the worker but not read by any code path yet, so setting it has no effect                                                                                                                                                    |
| `PROJECT_VOLUME_ROOT`                      | no                     | `/var/lib/hellodeploy/projects`                 | Reserved for per-project persistent volumes: parsed by the worker but not read by any code path yet, so setting it has no effect                                                                                                                 |
| `PORT_RANGE_START`                         | no                     | `10000`                                         | First loopback host port available for deployed containers                                                                                                                                                                                       |
| `PORT_RANGE_END`                           | no                     | `19999`                                         | Last loopback host port available for deployed containers                                                                                                                                                                                        |

## Quota ceilings (web)

Upper bounds an admin quota override may set, so a typo can't give one app more than the host has. Overrides are edited at `/admin/quotas/:scopeType/:scopeId` or granted from an owner's request at `/admin/resource-requests`. A memory/CPU change resizes running apps in place when `LIFECYCLE_CONTROLS_ENABLED=true`, otherwise it applies on the next deployment; projects without an override use `RUNTIME_MEMORY_MB` and `BUILD_TIMEOUT_MS` above.

| Variable                     | Required (prod) | Default | Purpose                                                                        |
| ---------------------------- | --------------- | ------- | ------------------------------------------------------------------------------ |
| `QUOTA_MAX_MEMORY_MB`        | no              | `2048`  | Highest memory (MB) a quota override may assign                                |
| `QUOTA_MAX_CPU_CORES`        | no              | `2`     | Highest CPU core count a quota override may assign                             |
| `QUOTA_MAX_BUILD_CONTEXT_MB` | no              | `2048`  | Highest build source size (MB) a quota override may assign; the default is 500 |

## Performance-test target (web)

| Variable                       | Required (prod) | Default | Purpose                                                                                                           |
| ------------------------------ | --------------- | ------- | ----------------------------------------------------------------------------------------------------------------- |
| `PERF_TEST_ENVIRONMENT_MARKER` | never in prod   | unset   | Isolated test targets only: every response carries `X-HelloDeploy-Test-Environment: <marker>` (3-40 of a-z 0-9 -) |

`scripts/perf/run-k6.js` refuses a target that does not echo the marker it was given, so never set this on production.

## Project approval (web)

| Variable                | Required (prod) | Default | Purpose                                                                        |
| ----------------------- | --------------- | ------- | ------------------------------------------------------------------------------ |
| `AUTO_APPROVAL_ENABLED` | no              | `false` | When `true`, low-risk project submissions are approved without an admin review |

### Deployment lifecycle controls

| Variable                     | Required (prod) | Default | Purpose                                                                                                         |
| ---------------------------- | --------------- | ------- | --------------------------------------------------------------------------------------------------------------- |
| `LIFECYCLE_CONTROLS_ENABLED` | no              | `false` | Web: shows Pause/Resume/Restart, Freeze Deployments, admin bulk controls and schedules. Worker: runs schedules. |

Set it on both the web and worker units. With it off, the routes answer 404 and schedules do not run. Projects already paused or frozen stay that way: deployment admission and the worker's paused-state reconciliation do not depend on the flag.

With the flag on, a submission that passes every readiness check and has no application-check warnings is approved on submit in two cases:

- **The owner is trusted:** a Premium account, marked trusted by an admin on `/admin/users/:userId`, or already has an approved project.
- **It is a static, React, or Vue site from an established GitHub repository.** On submit, the web process reads the repository's history from the GitHub API. It uses the installation token for GitHub App repositories. All four conditions must hold:
  - the repository was created at least 7 days ago;
  - the GitHub account that owns it is at least 30 days old;
  - it is not a fork;
  - the production branch has at least 5 commits.

  GitHub sets both creation dates, so owners cannot backdate them. The thresholds are constants in `apps/web/src/services/approval-readiness.service.js`. If GitHub cannot be reached, the request is queued (`repository_history_unavailable`).

Everything else still waits in `/admin/approval-requests`, which shows the repository age, GitHub account age, fork status, and commit count. Each automatic approval writes a `project.auto_approved` audit event with its reasons. A queued request records why it was not approved in `autoApprovalBlockers`.

With the flag on, the web process also checks the queue every minute. A request nobody has reviewed within 30 minutes is approved **provisionally**, as long as its repository and settings still match the submission. Requests held back for repository history (`repository_history` or `repository_history_unavailable`) are never approved provisionally, so an admin always decides them. The project goes live with a project quota override of 256 MB memory, 0.25 CPU and no custom domains, and stays in the approval queue until an admin confirms it (the override is removed) or suspends it (the container is stopped). Provisional approvals write a `project.provisionally_approved` audit event. Admins are emailed when a project enters the queue, whether or not the flag is on.

## Learning Hub (web)

| Variable                           | Required (prod)          | Default | Purpose                                                                                                 |
| ---------------------------------- | ------------------------ | ------- | ------------------------------------------------------------------------------------------------------- |
| `LEARNING_HUB_ENABLED`             | no                       | `false` | Serves the public blog at `/blog`; off answers 404                                                      |
| `LEARNING_HUB_VIEWS_ENABLED`       | no                       | `false` | Counts and shows approximate article views (Redis dedup, 30 minutes)                                    |
| `LEARNING_HUB_COMMENTS_ENABLED`    | no                       | `false` | Shows article discussions; submissions need every safeguard below too                                   |
| `LEARNING_HUB_MODERATION_PROVIDER` | no                       | `none`  | `none` refuses all comment submissions; `openai-moderation` uses the provider below                     |
| `OPENAI_MODERATION_API_KEY`        | with `openai-moderation` | empty   | Key for the moderation endpoint; sends comment text to OpenAI, so it needs the owner's privacy approval |

Guest comments accept submissions only when `LEARNING_HUB_COMMENTS_ENABLED=true`, both `TURNSTILE_*` keys are set (production only), a moderation provider is configured, the article has `commentsEnabled: true`, and the administrator has not paused comments at `/admin/learning-hub`. Missing any one keeps submissions closed while published comments stay readable. See [learning-hub/OPERATIONS.md](learning-hub/OPERATIONS.md).

## Email / notifications

Resend is optional. In production, when the complete email group or its Redis-backed notification queue is unavailable, password signup, verification resend, and password recovery return a clear service-unavailable response without creating replacement credentials. Google authentication and existing sessions remain available. Deployment mail remains non-blocking and its operational outcome is recorded on the durable notification record and in safe audit metadata.

| Variable                | Used by     | Default                                                                              | Purpose                                                                             |
| ----------------------- | ----------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| `RESEND_API_KEY`        | web, worker | —                                                                                    | Resend API key; password signup and recovery are unavailable when email is disabled |
| `EMAIL_FROM`            | web, worker | web `noreply@hellodeploy.online` / worker `HelloDeploy <noreply@hellodeploy.online>` | From address for outbound mail                                                      |
| `RESEND_WEBHOOK_SECRET` | web, worker | —                                                                                    | Signing secret for `/api/webhooks/resend`; required with the API key in production  |

When email is enabled in production, all three variables must be set. Configure Resend to send `email.sent`, `email.delivered`, `email.delivery_delayed`, `email.failed`, `email.bounced`, and `email.suppressed` events to `https://<PLATFORM_DOMAIN>/api/webhooks/resend`. Run `npm run email:index:repair` to inspect the obsolete user-verification TTL index and rerun with `-- --apply` during a maintenance window to drop only that exact unsafe index.

## Configuration validation

Run `npm run config:check` after editing `.env`. The supported `npm start` commands force `NODE_ENV=production`; development remains available through `npm run dev`. Installation and upgrade additionally run `scripts/validate-config.js --require-production`, so they fail before service activation if the runtime is not actually in production mode. Production validation also rejects insecure remote Redis, missing or invalid startup values, partial conditional integrations, unreadable configured private keys, and disabled local Nginx routing. Diagnostics report configuration names and bounded statuses such as `production`, `managed-tls-url`, `local-nginx-helper`, `configured`, `disabled`, or `incomplete`, never configured values.

After deploying a public release, verify the HTTPS, header, health, readiness, and session-cookie contract without printing cookie values:

```sh
npm run production:check -- https://your-platform-domain.example
```

### Multi-runtime acceptance operator environment

`npm run acceptance:multi-runtime` reuses the installed `MONGODB_URI`, Redis settings,
master key, Buildx context, Docker credential store, and ORAS login. Its schema-versioned
JSON configuration is a separate mode-`0600` file outside the repository; do not copy
hook URLs, canary values, private targets, or connection strings into `.env`, source,
shell history, or committed evidence. The command refuses `NODE_ENV=production`.
See [the BuildKit/GHCR runbook](multi-runtime/BUILDKIT_GHCR_RUNBOOK.md).

## Installer-only controls

These values control host lifecycle scripts and do not belong in the application `.env`:

| Variable                                      | Purpose                                                                                                                                        |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `HELLODEPLOY_RELEASE_REF`                     | Required immutable tag or full commit for installation                                                                                         |
| `HELLODEPLOY_ALLOW_CANDIDATE_OS=true`         | Explicitly acknowledges Ubuntu 26.04 candidate validation after the protected backup and rollback baseline passes; does not grant support      |
| `HELLODEPLOY_PILOT_BACKUP_VERIFIED=true`      | Required for Ubuntu 26.04 installation after off-host storage, retrieval, and integrity verification                                           |
| `HELLODEPLOY_ROLLBACK_BASELINE_VERIFIED=true` | Required for Ubuntu 26.04 installation after exact rollback preparation                                                                        |
| `HELLODEPLOY_PREPARE_ONLY=true`               | Prepares an inactive in-place foundation without ingress or service activation                                                                 |
| `HELLODEPLOY_CONFIG_SOURCE`                   | Root-owned private reviewed production configuration used without generating or changing secrets                                               |
| `HELLODEPLOY_REPO_URL`                        | Repository `install.sh` clones; defaults to `https://github.com/4hprojects/HelloDeploy.git`                                                    |
| `HELLODEPLOY_DATABASE_BACKUP_MODE`            | `local` (default) or `external`; `external` makes `upgrade.sh` skip the database in its pre-upgrade backup (for managed MongoDB)               |
| `HELLODEPLOY_UPGRADE_DRAIN_TIMEOUT_MS`        | How long `scripts/queue-maintenance.js` waits for active jobs to drain before an upgrade; default `600000` (10 minutes), max 1 hour            |
| `HELLODEPLOY_EXPECTED_RELEASE_COMMIT`         | Full commit the `activate-*`, `deactivate-*`, `revert-*`, and `verify-prepared-installation.sh` scripts require the installed release to match |
| `HELLODEPLOY_TUNNEL_CREDENTIALS_DIR`          | Where `provision-custom-domain-tunnel.sh` finds `cloudflared` credentials; defaults to the invoking (`sudo`) user's `~/.cloudflared`           |

`npm run production:check` also accepts `HELLODEPLOY_EXPECTED_RELEASE_COMMIT` (or `--expected-sha`) and `PUBLIC_BASE_URL` in place of the URL argument. Under PM2, `HELLODEPLOY_LOG_DIR` points `ecosystem.config.cjs` at a shared log directory instead of PM2's own.

Preflight uses the corresponding `--allow-candidate-os` flag. Both paths fail closed by default, and neither acknowledgment bypasses Docker, service, routing, capacity, or recovery checks.

## Seeding (one-time)

Used only by `scripts/seed-super-admin.js`: `SUPER_ADMIN_EMAIL`, `SUPER_ADMIN_PASSWORD`, `SUPER_ADMIN_FIRST_NAME`, `SUPER_ADMIN_LAST_NAME`.
