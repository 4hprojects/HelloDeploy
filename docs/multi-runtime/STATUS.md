# Multi-Runtime Status

Updated 2026-12-10. The pilot foundation is merged and deployed; the current Java readiness and Maven
template fixes remain local. Builder control (an on-demand builder administrators start and stop)
remains live for the administrator-owned Next.js project. A narrow
Java Maven production pilot is now configured and allowlisted for one super-admin-owned project,
`builder-pilot-java-maven`. GHCR authentication and the on-demand builder now pass, but deployment #1
exposed a Maven Wrapper prerequisite defect in the production template; the builder remains stopped
and no Java release has been deployed. The pilot is intentionally proceeding without an off-device
backup, so host-level recovery remains limited.
The overview is in [README.md](README.md).

| Gate                   | State                 | Evidence / blocker                                                                                                                                                                                                                                                        |
| ---------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P0A baseline           | Repository-complete   | Baseline, readiness isolation, threat model, and runbook are recorded here                                                                                                                                                                                                |
| P0B contracts          | Repository-complete   | Strategy/application-root contracts, snapshots, environment fencing, v1/v2 jobs, digest activation, remote executor, digest-aware retention, nonproduction database registration, and image platform checks implemented                                                   |
| P0B live migration     | Partial live evidence | The existing host's isolated rootless BuildKit and private GHCR now pass readiness; Java deployment #1 exercised the real path but failed before image creation, so complete migration acceptance remains open                                                            |
| P1 Next.js code        | Repository-complete   | Detection/confirmation UI, three templates, route policy, flags, tests, docs; 2026-10-17 close-out audit fixed binding, telemetry, and failure warnings                                                                                                                   |
| Acceptance harness     | Repository-complete   | Tracked fixture matrix, preflight-first coordinator, disruptive opt-ins, redacted evidence schema, and operator runbook implemented                                                                                                                                       |
| P2 Python code         | Repository-complete   | Flask/FastAPI/Django strategies, detection, images, UI, flags, fixtures, docs; default-off and allowlisted                                                                                                                                                                |
| P3A PHP code           | Repository-complete   | Plain PHP and Laravel strategies, detection, Apache images, UI, flags, fixtures, docs; default-off and allowlisted.                                                                                                                                                       |
| P3B Java code          | Narrow pilot blocked  | One Maven project is active and allowlisted; registry and builder readiness pass, but live deployment #1 found that Temurin lacks `unzip`, causing Maven Wrapper to verify a fallback tarball against the pinned ZIP checksum. A local tested template fix awaits release |
| P4 owner images code   | Merged, pilots off    | Dockerfile and prebuilt-image pilots, policy, scanning, credentials, fixtures, docs; merged with both flags off by owner decision (2026-10-21); the flags stay off until security review and live gates pass                                                              |
| Builder control        | Live pilot (Phase D)  | On in production since 2026-10-25 for one administrator-owned Next.js project (`builder-pilot-next16`); first build, deploy and rollback passed; 7-day watch ended 2026-11-01, passed (owner, 2026-11-25); owner images stay off; [design](BUILDER_CONTROL_DESIGN.md)     |
| P5 restricted Compose  | Blocked (entry gate)  | Requires live-proven P4 controls and measured headroom; design in [P5_COMPOSE_ADR.md](P5_COMPOSE_ADR.md)                                                                                                                                                                  |
| P1–P3B live acceptance | Blocked on release    | Java deployment #1 safely failed before image creation; the local Maven prerequisite fix must ship before build, route, and rollback evidence can continue                                                                                                                |
| Production rollout     | Narrow pilots only    | Existing Next.js builder pilot remains live; Java is enabled only for project `6b1965f4dd57f4e9cc8e8398`; Python, PHP, Dockerfile, and OCI pilots remain off                                                                                                              |

Local automated results belong in `EVIDENCE.md`. No external or supported-host gate is
considered passed by mocks or unit tests. Six full-branch code reviews and a local
registry run (2026-10-20, `EVIDENCE.md`) are complete; CI and CodeQL pass on #119 and #120.

## Production readiness

#119 and #120 are merged and running in production with every pilot flag off. Enabling a
pilot is a separate, later step.

Merge and release (done unless marked):

- [x] Pre-merge smoke runs with flags off: #119 on 2026-10-20 and #120 on 2026-10-21
      (`EVIDENCE.md`). Legacy fixtures, rollback, failure cases, a project document from
      before this work, a v1 job from the previous web, and owner-image refusal all behaved
      as expected.
- [x] #119 merged 2026-10-20 (`9572051`); #120 merged 2026-10-21 (`e54f99b`) by owner
      decision, with its flags off.
- [x] Releases: autodeploy ran `upgrade.sh` for each merge with a backup first; installer
      verification passed and the dashboard and live apps answered 200.
- [x] The pending `.env.example` change was committed unread in #121 (`f3576cd`) at the
      owner's request; its diff still needs a human look.
- [x] Server check (2026-10-21): no `MULTIRUNTIME_*` flag is set in `/opt/hellodeploy/.env`,
      and `config:check` reports the web and worker configurations valid for production.
- [x] Deploy and roll back one existing production project on the new code: HelloEventHub,
      2026-10-22 (deploys at 00:13 and 00:34, rollback at 07:28, all healthy).

Before enabling a P0–P3 pilot (paused by owner decision on 2026-10-22 until a build host exists):

- [ ] Rootless BuildKit host with mTLS, cgroup limits, and builder egress limited to the
      package hosts; ORAS on the worker; private GHCR repository and token.
- [ ] Runbook step 7: choose `REGISTRY_DELETE_API` from a live GHCR deletion probe and
      confirm the referrers fallback tag is removed.
- [ ] Full nonproduction acceptance run, disruptive cases included, with build time and
      memory recorded per framework.
- [ ] One allowlisted project per flag, `WORKER_CONCURRENCY=1`.

Before turning on the P4 owner-image pilots: a security review of the owner-image threat
model, Trivy installed, every fail-closed case run live, and Docker Hub anonymous pull
limits measured. Before general availability: a builder per tenant or per build, and
runtime egress filtering. P5 stays behind its entry gate in `P5_COMPOSE_ADR.md`.
