# Dokploy parity gap analysis and roadmap

Status: analysis, 2026-12-08. Issue: #325. This document supersedes
`docs/dokploy-parity-gap-analysis.md`; that draft was correct when written, but
database templates, public TCP, volume backups, additional notification
channels, container CLI verbs, console sessions and second-factor sign-in have
merged since then.

OpenFlare evidence is verified against control commit `2ba4198` (main after
the v0.12.1 release commit `143c5b3`) and runtime commit `5e8f327`. The control
repository pins the runtime contract revision in the `OPENFLARE_CONTRACT_REV`
file; at this baseline that is `9215aa49` (`of-v0.1.19`, #395). The three
runtime commits after that pin are an `of-provider` SMTP MIME fix
(becoolme/openflare#350), an `of-provider` R2/S3 mount egress hardening
(becoolme/openflare#351) and a `cell-controller` settle grace that stops
reporting a rollout as PARTIAL while pods are still loading a freshly
delivered snapshot (becoolme/openflare#352).
`git diff --name-only` shows no `of-container-*` or `of-local` changes after
the pin, and none of the three changes alters the container capabilities
inventoried here.
Dokploy evidence is its public documentation retrieved 2026-12-07 and public
repository `Dokploy/dokploy` at canary commit
`5c7ae73db3158d4d5b352751fecf0f820994d138`.

Product direction (2026-12-04): OpenFlare Control is a hybrid Workers
self-hosting + Docker deployment platform. Dokploy's Docker-facing surface is
in scope for **functional** parity, but the implementation must preserve
OpenFlare's controlled cell/agent, signed desired-state, least-privilege and
auditable architecture. Raw host Docker exposure is not a parity goal.

## 1. Method and honesty rules

Status legend:

- **implemented**: the cluster is materially available for users.
- **partial**: a useful slice exists, but important documented capabilities are
  missing or deliberately narrower.
- **absent**: no meaningful implementation exists.
- **out of scope**: the Dokploy mechanism conflicts with the product security
  model. Functional parity may still be required through another mechanism.

Dokploy claims cite the public docs and repository paths. Where the docs are
ambiguous and the implementation was not read closely enough to resolve the
ambiguity, this document says so rather than guessing. OpenFlare claims cite
files in this repository unless prefixed with `runtime:`; PR numbers without a
repository prefix are control-repository PRs, while runtime PRs are written as
`becoolme/openflare#N`.

### 1.1 Dokploy source register

Primary documentation pages:

- [Feature overview](https://docs.dokploy.com/docs/core/features)
- [Applications](https://docs.dokploy.com/docs/core/applications),
  [auto-deploy](https://docs.dokploy.com/docs/core/auto-deploy),
  [watch paths](https://docs.dokploy.com/docs/core/watch-paths),
  [patches](https://docs.dokploy.com/docs/core/patches)
- [Docker Compose](https://docs.dokploy.com/docs/core/docker-compose)
- [Databases](https://docs.dokploy.com/docs/core/databases), including the
  backup, restore, connection and libSQL child pages linked from it
- [Volume backups](https://docs.dokploy.com/docs/core/volume-backups)
- [Docker dashboard](https://docs.dokploy.com/docs/core/docker-dashboard)
- [Networks](https://docs.dokploy.com/docs/core/networks)
- [Registry](https://docs.dokploy.com/docs/core/registry)
- [Remote servers](https://docs.dokploy.com/docs/core/remote-servers) and
  [cluster](https://docs.dokploy.com/docs/core/cluster)
- [Web server settings](https://docs.dokploy.com/docs/core/web-server)
- [Logs and metrics](https://docs.dokploy.com/docs/core/logs-and-metrics) and
  [monitoring](https://docs.dokploy.com/docs/core/monitoring)
- [Multi-tenancy](https://docs.dokploy.com/docs/core/multi-tenancy),
  [account security](https://docs.dokploy.com/docs/core/account-security), and
  the Enterprise SSO/SCIM/custom-role/audit-log pages linked in the docs sidebar
- [Schedule jobs](https://docs.dokploy.com/docs/core/schedule-jobs)
- [CLI](https://docs.dokploy.com/docs/cli),
  [sandboxes](https://docs.dokploy.com/docs/core/sandboxes),
  [AI assistant](https://docs.dokploy.com/docs/core/ai),
  [MCP server](https://docs.dokploy.com/docs/core/mcp), and
  [TypeScript SDK](https://docs.dokploy.com/docs/core/sdk)
- [Dokploy llms.txt](https://dokploy.com/llms.txt), a vendor-maintained summary
  that reports 701+ templates and the product edition split

Repository evidence at commit `5c7ae73d` is principally the router and schema
surface under
[`apps/dokploy/server/api/routers`](https://github.com/Dokploy/dokploy/tree/5c7ae73db3158d4d5b352751fecf0f820994d138/apps/dokploy/server/api/routers)
and
[`packages/server/src/db/schema`](https://github.com/Dokploy/dokploy/tree/5c7ae73db3158d4d5b352751fecf0f820994d138/packages/server/src/db/schema):
`application.ts`, `compose.ts`, `postgres.ts`, `mysql.ts`, `mariadb.ts`,
`mongo.ts`, `redis.ts`, `libsql.ts`, `volume-backups.ts`, `network.ts`,
`registry.ts`, `docker.ts`, `docker-image.ts`, `docker-volume.ts`, `server.ts`,
`cluster.ts`, `swarm.ts`, `schedule.ts`, `preview-deployment.ts`,
`rollbacks.ts`, `sandbox.ts`, `dns-provider.ts`, `vault-provider.ts` and the
proprietary SSO/SCIM/custom-role/audit-log routers. The repository tree also
contains the corresponding dashboard components under `apps/dokploy-next` and
tests under `apps/dokploy/__test__`.

## 2. Dokploy feature inventory by capability cluster

### 2.1 Application deployment

Sources: [features](https://docs.dokploy.com/docs/core/features),
[applications](https://docs.dokploy.com/docs/core/applications),
[auto-deploy](https://docs.dokploy.com/docs/core/auto-deploy),
[watch paths](https://docs.dokploy.com/docs/core/watch-paths);
repo `routers/application.ts`, `routers/deployment.ts`,
`routers/preview-deployment.ts`, `routers/rollbacks.ts`.

- Sources: GitHub, GitLab, Bitbucket, Gitea, generic Git, Docker image, and
  drag-and-drop upload ("Drop").
- Build types: Dockerfile, Railpack, Nixpacks, Heroku Buildpacks, Paketo
  Buildpacks and static sites.
- Webhook auto-deploy on push, watch-path filtering, deployment queue,
  cancellation of queued deployments and kill of a running build.
- Pull-request preview deployments and one-click rollback.
- Runtime model: applications and databases run as Docker Swarm services
  (even a single node can be a Swarm manager). Rolling update, healthcheck,
  restart policy, replica count, high availability, registry and placement
  settings are operator-visible.
- Per application: environment variables, volumes/bind mounts, resource
  limits, custom commands, domains and Traefik-facing redirects, security
  headers, basic auth, middlewares and port settings.
- Operations: logs, monitoring graphs and browser terminal/exec in the
  container.

### 2.2 Docker Compose and multi-service stacks

Sources: [Docker Compose](https://docs.dokploy.com/docs/core/docker-compose);
repo `routers/compose.ts`, compose network tests under
`apps/dokploy/__test__/compose`.

- Compose input from Git providers or raw/edited compose YAML.
- Two modes: normal `docker compose` and Swarm stack mode. Stack mode cannot
  use `build:` and the mode is fixed after creation.
- Dokploy executes a full compose command server-side; the operator can
  replace the default command with another command starting with `docker`.
- Environment-file handling, per-service monitoring/logs/terminal, deployment
  history, cancellation, webhook deployment and volume management.
- Per-service domains and network attachment. The compose feature intentionally
  inherits most Docker Compose semantics, including host paths and arbitrary
  ports. Those semantics matter for parity because they are broader than
  OpenFlare's strict container spec.

### 2.3 Database services

Sources: [databases](https://docs.dokploy.com/docs/core/databases) and its
backup/restore/connection/libSQL child pages; repo routers `postgres.ts`,
`mysql.ts`, `mariadb.ts`, `mongo.ts`, `redis.ts`, `libsql.ts`, `backup.ts`.

- One-click PostgreSQL, MySQL, MariaDB, MongoDB, Redis and libSQL.
- Lifecycle, environment variables, custom image/command, volumes, resource
  limits and data-reset danger zone.
- Database-specific internal and external connection information. External
  access is direct publication of a user-selected host port; Dokploy advises
  restricting it with network-side controls such as VPNs or IP allow lists.
- Manual and scheduled logical backups to S3 for all types except Redis, plus
  documented restore. Optional encryption is configured at the destination.
- Logs, metrics and terminal/file debugging through the common container
  surface.

### 2.4 Templates catalog

Sources: [llms.txt](https://dokploy.com/llms.txt) and
[dokploy.com/templates](https://dokploy.com/templates); repo template tests and
project template UI (`apps/dokploy/__test__/templates`,
`apps/dokploy-next/components/dashboard/project/add-template.tsx`).

- A large catalog of pre-authored open-source application templates (the vendor
  currently claims 701+), deployed into projects with little or no compose
  authoring by the user.
- The templates presuppose Docker/compose semantics. Exact parameterization
  mechanics were not verified deeply enough to describe beyond that.

### 2.5 Volume, database and platform backups

Sources: [volume backups](https://docs.dokploy.com/docs/core/volume-backups),
[backups](https://docs.dokploy.com/docs/core/backups); repo
`routers/volume-backups.ts`, `routers/backup.ts`, `routers/destination.ts`.

- Named-volume backup for applications and compose services to S3-compatible
  destinations. Bind mounts are explicitly unsupported by volume backup.
- Cron schedule, backup prefix, optional stop-container-during-backup for
  consistency, enable/disable, retention/history and restore flow.
- Database logical backups per section 2.3.
- Backup of the Dokploy installation itself.

### 2.6 Networks

Sources: [networks](https://docs.dokploy.com/docs/core/networks); repo
`routers/network.ts` and `schema/network.ts`.

- Per-server first-class Docker networks: create, inspect, delete, import/sync.
- Bridge or overlay driver, MTU, internal, attachable, IPv4/IPv6 and optional
  IPAM settings. Networks are immutable after creation.
- Services normally join shared `dokploy-network` so Traefik can reach them.
  Additional networks can be attached per service, and a service can be
  detached from the shared network for isolation.

### 2.7 Registry integrations

Sources: [registry](https://docs.dokploy.com/docs/core/registry) and
[cluster](https://docs.dokploy.com/docs/core/cluster); repo `routers/registry.ts`.

- Multiple registry accounts/providers with connection testing.
- Credentials are used to pull private images and, importantly, as the push
  target for images built by Dokploy. A registry is a hard prerequisite for
  multi-node Swarm deployment because every node must pull the built image.

### 2.8 Docker debugging and server visibility

Sources: [Docker dashboard](https://docs.dokploy.com/docs/core/docker-dashboard);
repo routers `docker.ts`, `docker-image.ts`, `docker-volume.ts`,
`docker-disk-usage.ts`, WebSocket files `docker-container-logs.ts` and
`docker-container-terminal.ts`.

- Per-server inventory of all containers, including non-Dokploy containers.
- Logs, inspect/config/mounts/network views, terminal exec, file browse,
  preview/edit/download/upload, and container removal.
- Images, volumes, networks, Docker events, disk usage, build-cache prune and
  server health diagnostics (inotify, disk, network pool, daemon errors).

### 2.9 Multi-server and cluster operations

Sources: [remote servers](https://docs.dokploy.com/docs/core/remote-servers),
[deployment options](https://docs.dokploy.com/docs/core/deployment-options),
[cluster](https://docs.dokploy.com/docs/core/cluster); repo routers `server.ts`,
`cluster.ts`, `swarm.ts`, server-security routers.

- Deployment servers run workloads; dedicated build servers compile and push
  images but do not run user workloads.
- Remote servers are reached over SSH and provisioned/validated from the panel.
  Terminal, Docker views, security settings, updates, cleanup and Fail2ban
  management are part of the server surface.
- Swarm cluster mode uses the Dokploy machine as manager, adds workers or
  managers, requires a registry and requires Swarm ports between nodes. Dokploy
  itself recommends private networking for that control/data traffic.
- Services can be moved between servers; build servers are for applications,
  not compose deployments.

### 2.10 Domains, proxy and edge management

Sources: [web server settings](https://docs.dokploy.com/docs/core/web-server),
[domains](https://docs.dokploy.com/docs/core/domains),
[certificates](https://docs.dokploy.com/docs/core/certificates); repo
`routers/domain.ts`, `routers/certificate.ts`, `routers/redirects.ts`.

- Operator-visible Traefik management: reload, logs, environment editing,
  dashboard toggle, extra published ports (TCP/UDP/SCTP), version check/update.
- Automatic Let's Encrypt certificates plus custom certificate handling.
- Per-service domain configuration: redirects, security headers, basic auth,
  middlewares and ports.
- Request access logs with scheduled cleanup.

### 2.11 Monitoring, logs and alerting

Sources: [logs and metrics](https://docs.dokploy.com/docs/core/logs-and-metrics),
[monitoring](https://docs.dokploy.com/docs/core/monitoring), [Docker
dashboard](https://docs.dokploy.com/docs/core/docker-dashboard).

- Per-service CPU, memory, disk and network graphs; real-time logs.
- Server-level monitoring configuration and retention/include/exclude controls.
  Threshold alerting is documented as a Dokploy Cloud capability.
- Docker events and health diagnostics are part of the operational surface.

### 2.12 Organizations, users and access control

Sources: [multi-tenancy](https://docs.dokploy.com/docs/core/multi-tenancy),
[account security](https://docs.dokploy.com/docs/core/account-security),
Enterprise pages linked from the docs sidebar; repo `routers/organization.ts`,
`routers/user.ts`, proprietary `sso.ts`, `scim.ts`, `custom-role.ts`,
`audit-log.ts`, `whitelabeling.ts`.

- Hierarchy: organization -> project -> environment -> service. Projects and
  environments also carry shared variables that inherit downward and can be
  overridden at the environment/service level.
- Organization members and roles (owner/admin/member). Members can be scoped
  to specific projects/environments and receive configurable resource-type
  permissions such as Docker access, Traefik files, API/CLI, SSH keys and git
  providers.
- Account sessions and two-factor authentication.
- Enterprise/commercial: SSO, SCIM, custom roles across fine-grained
  permission categories, audit logs and white labeling.

### 2.13 Scheduled jobs

Sources: [schedule jobs](https://docs.dokploy.com/docs/core/schedule-jobs);
repo `routers/schedule.ts`.

- Cron jobs inside an application container or compose service.
- Arbitrary scripts on a remote server host.
- Scripts inside the Dokploy container itself, including Docker maintenance.
- Per-run execution logs.

### 2.14 Platform operations

Sources: [web server settings](https://docs.dokploy.com/docs/core/web-server),
[concurrent builds](https://docs.dokploy.com/docs/core/concurrent-builds),
[deployments queue](https://docs.dokploy.com/docs/core/deployments-queue).

- Panel-driven Dokploy update check/update.
- Deployment queue visibility, cancel queued deployment, kill active build and
  concurrent-build controls.
- Manual and daily Docker cleanup, patch-cache cleanup, monitoring cleanup and
  request-log rotation.

### 2.15 API, CLI, SDK, MCP, AI and sandboxes

Sources: [CLI](https://docs.dokploy.com/docs/cli),
[MCP](https://docs.dokploy.com/docs/core/mcp),
[TypeScript SDK](https://docs.dokploy.com/docs/core/sdk),
[AI assistant](https://docs.dokploy.com/docs/core/ai),
[sandboxes](https://docs.dokploy.com/docs/core/sandboxes); repo routers `ai.ts`
and `sandbox.ts`, plus `apps/dokploy/server/routes/openapi.ts` and generated
`openapi.json`.

- REST/OpenAPI API, CLI and TypeScript SDK.
- MCP server for operating Dokploy through AI agents.
- AI-assisted setup generation and log analysis with user-selected providers.
- Ephemeral, resource-limited sandbox containers for untrusted or AI-generated
  code execution.

### 2.16 Integrations

Sources: docs sidebar pages for notifications, S3 destinations, git sources,
secrets providers, DNS providers, SSH keys; repo routers `notification.ts`,
`destination.ts`, `github.ts`, `gitlab.ts`, `bitbucket.ts`, `gitea.ts`,
`git-provider.ts`, `dns-provider.ts`, `vault-provider.ts`, `ssh-key.ts`.

- Notifications: generic webhook, Slack, Discord, Telegram, email, Gotify,
  ntfy, Pushover, Lark, Mattermost, Microsoft Teams and Resend providers.
- DNS record management through providers such as Cloudflare, Route53, OVH,
  Porkbun and Infomaniak.
- External secrets providers such as HashiCorp Vault, Infisical, Doppler, AWS
  Secrets Manager/Parameter Store, Azure Key Vault, Phase and Scaleway.
- Git providers and S3-compatible backup destinations.

### 2.17 Remainder

GPU support, service tags, patches (file edits layered over repository content
at deploy time), service transfer between servers, project export/import,
ownership transfer and white labeling. These are smaller than the clusters
above but matter when importing real-world Dokploy workflows.

## 3. OpenFlare current state by cluster

### 3.1 Application deployment - **partial**

Implemented:

- Digest-pinned standalone containers in project environments. Every mutation
  becomes an immutable deployment row and is published with the cell desired
  state in one transaction (`apps/plane/src/containerSpec.ts`,
  `apps/plane/src/admin/standaloneContainers.ts`; #229).
- Strict spec whitelist: no privileged mode, capabilities, devices, host
  paths, host namespaces, runtime selection or arbitrary user control. Unknown
  fields are rejected (`apps/plane/src/containerSpec.ts`,
  `packages/control/src/standaloneDesired.ts`; runtime enforcement in
  `runtime:of-container-agent/src/standalone/model.rs`).
- Replica count 1-8, named/custom CPU-memory-disk sizing, env vars, write-only
  secrets (optionally materialized as files), command/args, restart policy,
  health checks, read-only rootfs and named sized volumes.
- Rolling replacement for stateless containers: the runner starts the new
  replica set before retiring the old one; volume-bearing containers are
  deliberately stop-before-start (`runtime:of-container-agent/src/standalone/reconcile.rs`).
- Rollback to a prior immutable deployment and restart/redeploy operations
  (`apps/plane/src/admin/standaloneContainers.ts`).
- HTTP hostnames per HTTP port, generated domains, custom-domain verification
  and TLS materialization (`apps/plane/src/admin/standaloneContainers.ts`,
  `apps/plane/src/tlsVerification.ts`, `apps/plane/src/hostnames.ts`).
- Logs, runtime status and per-instance metrics
  (`apps/plane/src/containerStatus.ts`,
  `apps/console/app/pages/apps/[name]/logs.vue`,
  `apps/console/app/pages/apps/[name]/metrics.vue`; #233, #241, #247). The
  console calls standalone containers "Apps" and serves them under `/apps`
  since #391; old `/containers` URLs redirect.
- Container CLI list/info/templates/create/delete/restart/rollback/deployments/
  logs verbs (`runtime:of-local/src/bin/of.rs`; becoolme/openflare#325).

Missing or narrower than Dokploy:

- No build-from-source pipeline at all for container images: no Dockerfile,
  Nixpacks/Railpack/buildpack or static-image output. The git-runner builds
  Worker bundles in a sandbox (`apps/git-runner/lib/dockerBuild.mjs`); it is
  reusable machinery but not an image pipeline.
- No container auto-deploy on push and no container preview deployments.
  Workers already have git deployment, bindings, preview lifecycle and stage
  logs (`apps/plane/src/admin/gitDeployments.ts`, `docs/previews.md`; #296).
- No deployment queue/build cancellation surface for containers because there
  are no asynchronous image builds.
- No drag-and-drop source upload and no Bitbucket/generic-git source.
- No user-controlled stopped state or stop/start lifecycle: replicas are
  validated as at least one, while Dokploy applications and databases can be
  stopped without deleting them. Restart/redeploy exists, but maintenance-mode
  stop does not.
- No operator-visible rollout tuning beyond the runner's fixed safe behavior.
- CLI coverage is still partial: update/patch, env/secret editing, domains,
  public-port management and volume-backup operations are absent from the verb
  set even though the REST API implements the underlying operations.

### 3.2 Docker Compose and multi-service stacks - **absent**

No compose input, compiler, executor or console surface exists. Nothing in the
plane, console, CLI or runtime accepts a compose file as tenant input.

Important groundwork already shipping:

- Team -> project -> environment exists; the environment is the network and
  service-binding boundary and workers/containers share a namespace inside it
  (`apps/plane/src/admin/projects.ts`; #225, #227).
- Per-environment isolated networks with egress mode `internet`/`none` are
  signed desired state (`NetworkDesired`) and are enforced by runner IPAM,
  bridge creation and firewall rules (`packages/control/src/standaloneDesired.ts`,
  `runtime:of-container-agent/src/standalone/ipam.rs`,
  `runtime:of-container-agent/src/standalone/reconcile.rs`).
- There is no project/environment shared-variable inheritance layer; every
  container currently carries its own env/secret list.
- Internal DNS short names and `<name>.internal`, plus container-to-Worker
  calls, are served by the project-network gateway
  (`runtime:of-container-gateway/src/lib.rs`; becoolme/openflare#280, #281).

Thus multi-container networking semantics exist; the missing part is the
authoring surface and lifecycle grouping of a multi-service application.

### 3.3 Database services - **partial**

Implemented since the first draft of this analysis:

- Server-side database templates for PostgreSQL, Redis, MySQL, MariaDB and
  MongoDB. They expand once into ordinary standalone containers with official
  images pinned by major line, generated write-only passwords, persistent
  volume layout, TCP health checks and conservative defaults
  (`apps/plane/src/containerTemplates.ts`; #343, #348).
- Template major-version protection for data-bearing containers
  (`assertTemplateImage` in `apps/plane/src/containerTemplates.ts`).
- Internal connection-string rendering for every database template, with
  password masking and client command hints; public connection hints are
  rendered only for templates that define a public form. Redis, MongoDB and
  MariaDB deliberately omit the public URL and CLI because a mapped public TCP
  port has no verified TLS identity, so the hint would hand credentials to a
  cleartext listener. MySQL and PostgreSQL require explicit opt-in on each
  exposed port for unverified public connections (`templateConnection` in
  `apps/plane/src/containerTemplates.ts`); the PostgreSQL URL carries
  `sslmode=require` so libpq cannot silently fall back to plaintext, and the
  template serves TLS with a self-signed certificate generated on the data
  volume at first start. Traffic is encrypted, but the server identity is not
  verified (no `verify-full`).
- Raw TCP ports in the strict spec and per-cell capability gating
  (`packages/control/src/standaloneDesired.ts`,
  `apps/plane/src/store.ts`; becoolme/openflare#321).
- Opt-in public TCP exposure: plane-allocated host ports from a configured
  per-cell pool, per-container and per-team limits, CIDR allow lists, explicit
  confirmation for internet-wide exposure, one-day port reuse cooldown and
  audit events (`apps/plane/src/admin/standaloneContainers.ts`; #343).
  The runtime ingress byte-splices TCP without parsing it, enforces CIDRs and
  per-IP/per-listener concurrency and rate limits
  (`runtime:of-container-gateway/src/tcp_ingress.rs`).
- Generic container volume backups apply to database volumes (section 3.5).

Still missing:

- libSQL templates and replica semantics.
- Logical database backup/restore (`pg_dump`, `mysqldump`, `mongodump`) and
  database-aware restore workflows. A volume archive is not a consistent
  logical database backup unless the container is stopped; even stop-first
  volume backup is not a database migration/restore interface.
- Database-specific operational actions: stop/start lifecycle, reset danger
  zone, major-version migration workflow, replica management, user/database
  administration and database-specific metrics.
- Public TCP is direct host-port exposure on the cell, not hostname/SNI-based
  ingress, TLS termination, TLS passthrough routing or UDP. Database TLS is the
  database/image's own concern.
- The remote-node composition is still worker-centric; see section 3.9.

Verdict: the first useful database slice is real, not merely a container running
Postgres by hand. It is still materially short of Dokploy's managed database
operating surface.

### 3.4 Templates catalog - **partial**

The server-side expansion mechanism and a small database-only template catalog
exist (`apps/plane/src/containerTemplates.ts`, console creation flow in
`apps/console/app/pages/apps/new.vue`). There is no general application
catalog comparable to Dokploy's hundreds of templates, and no multi-service
templates. Treat this as partial infrastructure, absent catalog.

Dokploy's catalog cannot be imported wholesale: much of it assumes bind mounts,
arbitrary published ports, privileged containers, host networking or Docker
socket access, none of which the strict OpenFlare spec can represent.

### 3.5 Volume, database and platform backups - **partial**

Implemented:

- Control-plane backup/restore: scheduled/manual/pre-upgrade jobs, pull-model
  backup runner, pg_dump plus bundle/asset/state archive, age encryption,
  multiple S3 destinations and retention (`apps/backup-runner`,
  `apps/plane/src/admin/backups.ts`, `docs/backup.zh-CN.md`; #144).
- Container volume backup policies and manual runs: per-volume enablement,
  interval or daily UTC cadence, stop-container option, retention count/days,
  destination selection, history and presigned download URLs
  (`apps/plane/src/admin/volumeBackups.ts`, `apps/plane/src/volumeBackups.ts`;
  #345).
- Manual volume restore exists as a host-side operator script. It verifies the
  recorded sha256 before decrypting, requires the offline age identity, uses a
  throwaway container to extract into exactly the target Docker volume, refuses
  volumes in use and refuses non-empty volumes unless `--replace`
  (`scripts/restore-volume.sh`, `docs/backup.zh-CN.md`).
- The plane owns policy, schedule, S3 credentials and retention. A scoped
  `CONTAINER_VOLUME_BACKUP` cell op is minted; the runner creates a tar+zstd
  archive, seals it with age and uploads multipart directly to S3 through
  one-part-at-a-time presigned URLs. S3 credentials are not sent to the cell
  (`apps/plane/src/cellVolumeBackups.ts`,
  `runtime:cell-controller/src/volume_backup.rs`,
  `runtime:of-container-agent/src/standalone/volume_backup.rs`;
  becoolme/openflare#322).
- Audit events exist for policy/schedule/prune lifecycle; `backup.failed`
  notification wiring exists for failed or expired runs.

Missing:

- Console/API-mediated volume restore. The manual script is real, but it runs
  as root on the cell host, outside the plane's actor/audit model. It is a
  disaster-recovery path, not Dokploy-style self-service panel restore. Its
  documented "stop the app first" step also exposes a lifecycle gap: there is
  currently no first-class stopped container state in the plane/console.
- Team-member self-service backup authorization. The volume-backup API is
  documented for the master token or operator API keys with `backups:*` scopes;
  the member authorizer has no matching team-scoped path.
- Logical database backup/restore (see section 3.3).
- Backup of cell-local Workers state (KV/D1/R2/queues/Durable Objects). That is
  deliberately outside the control-plane backup today and is not required for
  Dokploy container parity.

### 3.6 Networks - **partial**

Implemented:

- First-class project/environment network isolation in the platform model, not
  just Docker implementation detail (`apps/plane/src/admin/projects.ts`).
- Signed `NetworkDesired` with egress `internet`/`none`; runner-owned bridge,
  deterministic IPAM, anti-spoof firewall and internal DNS/gateway
  (`runtime:of-container-agent/src/standalone/mod.rs`,
  `runtime:of-container-gateway/src/lib.rs`).

Missing or deliberately different:

- No user-created networks independent of environments, no cross-project or
  shared networks, no per-service multi-attach/detach overrides, and no IPAM or
  driver knobs for tenants.
- There is no tenant-visible shared ingress network because ingress is platform
  owned. That removes Dokploy's documented footgun where detaching a domain
  service from `dokploy-network` breaks routing.
- Tenant-controlled low-level network plumbing should remain out of scope;
  attach/detach/egress policy can fit the model.

### 3.7 Registry integrations - **partial**

Implemented:

- Team-scoped private-registry pull credentials with repository-prefix scope,
  write-only encrypted passwords, rotation, usage inventory and audit events
  (`apps/plane/src/admin/registryCredentials.ts`; #242).
- Plane-side image resolution uses those credentials and records immutable
  digest references (`apps/plane/src/imageResolver.ts`).
- Runtime delivery of registry credentials is scoped to the owning tenant/host
  (`runtime:cell-controller/src/render_inputs.rs`).

Missing:

- No push-side registry because there is no image build output.
- No first-party build registry, build-server registry selection or cluster-wide
  distribution story for built images.

### 3.8 Docker debugging and server visibility - **partial**

Implemented:

- Container logs (historical query and live polling), runtime status, ready/
  desired replicas, per-instance metrics and immutable deployment history
  (`apps/plane/src/containerStatus.ts`,
  `apps/plane/src/admin/standaloneContainers.ts`, console App detail pages
  under `apps/console/app/pages/apps/[name]/`).
- Public TCP bind/status errors are reported back through runner status
  (`runtime:cell-controller/src/container_status.rs`).

Missing:

- No mediated exec/terminal, file browse/edit/upload/download, inspect-equivalent
  view, Docker events feed, image inventory, build-cache/disk usage or prune
  operations for the workload data plane.
- The installer doctor covers the control-plane composition
  (`docs/operations.md`), not workload-node container health in the Dokploy
  dashboard sense.

### 3.9 Multi-server and cluster operations - **partial**

Implemented:

- Pull-based multi-cell enrollment rather than SSH control. Nodes run the cell
  composition and pull signed desired state with per-cell scoped tokens; token
  plaintext is returned once and only hashes are stored
  (`apps/plane/src/admin/cells.ts`, `apps/plane/src/admin/edge.ts`,
  `scripts/enroll-node.sh`, `scripts/install-node.sh`,
  `deploy/docker/node/docker-compose.yml`; #144, #315).
- Central edge routing through cell-router, endpoint registry, explicit sticky
  placement, drain/activate lifecycle, enrollment-info discovery and fail-closed
  snapshot behavior (`apps/cell-router`, `docs/architecture.md`,
  `docs/multi-server.zh-CN.md`).
- Multi-node enrollment and positive multi-cell routing are covered by dedicated
  verification lanes (#309, #317, #341), with the documented caveat that the
  compose lane is a single-kernel approximation rather than a two-machine drill.
- Host metrics and cell silence alerting exist (`apps/plane/src/metrics`).

Missing or deliberately different:

- The shipped remote-node compose does not include the standalone container
  runner/gateway/TCP ingress stack. Multi-node container placement is therefore
  not yet a documented, installable parity path even though the control protocol
  is cell-general.
- No automated node provisioning/upgrade orchestration, no node version/skew
  console, no per-node cleanup/prune surface and no build servers.
- No Swarm-style replica spreading across machines. Sticky placement is a
  documented product decision, not an accidental gap.
- SSH push control and host scripting are **out of scope** as mechanisms. The
  parity target is centrally operable multi-machine outcomes, not raw host
  access.

### 3.10 Domains, proxy and edge management - **partial**, with large intentional exclusions

Implemented:

- Platform-owned HTTP edge with wildcard DNS-01 certificates, HTTP-01 custom
  domain materialization, Cloudflare proxied/dns-only edge modes and hostname
  lifecycle protections (`apps/plane/src/tlsVerification.ts`,
  `apps/plane/src/hostnames.ts`,
  `docs/security/domain-lifecycle.md`).
- Generated and custom HTTP hostnames for containers.
- Direct public TCP host-port exposure with allow lists and status reporting
  (section 3.3).

Missing or intentionally excluded:

- No redirects/security-headers/basic-auth/middleware decorator surface for
  container HTTP endpoints.
- No tenant-visible access-log surface.
- No UDP/SCTP ingress, SNI-based hostname multiplexing, central TLS
  termination/policy or central TCP edge. Backend TLS can pass end-to-end
  because the listener byte-splices TCP, but exposure is still IP/host-port
  only and deliberately narrow.
- Operator-editable Traefik internals, arbitrary edge port mappings and custom
  proxy middleware are **out of scope**: the edge is part of the platform trust
  boundary, not tenant-modifiable infrastructure.

### 3.11 Monitoring, logs and alerting - **partial**

Implemented:

- Host metrics, container instance metrics, worker invocation analytics, usage
  metering and quota/threshold notifications (`apps/plane/src/metrics`,
  `apps/plane/src/admin/metrics.ts`; #247).
- Built-in firing/resolved alert rules `disk_full`, `disk_critical`, `mem_low`, `cell_silent`
  and `container_mem`, persisted in Postgres (`apps/plane/src/metrics/alerts.ts`).
- Notification channels: signed generic webhook, Slack, Discord, Gotify,
  Telegram, ntfy, Pushover, Lark, Mattermost and SMTP email
  (`docs/notifications.md`; #291, #303, #304, #308, #347).
- Container logs and deployment history.

Missing:

- User-defined alert rules and per-service alert selection; current rules are
  compiled in with environment-tunable thresholds.
- Docker event feed and server health diagnostics for workload nodes.
- Container disk/block-I/O metrics are not exposed in the console metric API
  even though the runner samples raw block counters.
- Resend- and Microsoft-Teams-specific notification integrations (generic
  SMTP/email and webhooks cover only a subset).
- Retention and metric-selection configurability comparable to Dokploy Cloud.

### 3.12 Organizations, users and access control - **partial**

Implemented:

- Teams with credential-authenticated members and per-team `viewer`/`deployer`
  roles (`apps/plane/src/admin/members.ts`).
- A team switch controlling whether deployer members may write standalone
  containers (`apps/plane/src/admin/teams.ts`, `apps/plane/src/authz.e2e.test.ts`).
- Master admin token, scoped operator API keys (`ofk_`), scoped worker tokens
  (`ofw_`), OAuth-delegated MCP access and a redacting platform audit log with
  master-only read/export (`apps/plane/src/audit.ts`,
  `apps/plane/src/admin/audit.ts`; #290). Credential-issuing routes (cell pull
  tokens, edge-router tokens and worker tokens) stay master-only, and worker
  tokens are capped at 90 days (#423).
- Session-based console sign-in for the administrator and members: revocable
  server-side sessions in an HttpOnly cookie, only a hash of the session token
  stored, idle and absolute expiry, per-login and per-address sign-in rate
  limits, sessions bound to the credential that created them, and a Settings
  (Workspace for members) list to revoke one or all other sessions
  (`apps/plane/src/admin/authSessions.ts`, `docs/console.md`; #398).
- Two-factor authentication for console sessions: a TOTP authenticator factor
  with ten single-use recovery codes (#426) and passkeys (WebAuthn) as a second
  factor alongside or instead of TOTP (#432). Enrollment needs the current
  password, attempts are rate-limited in Postgres, a master-only reset exists
  for member factors and an in-container break-glass command exists for the
  administrator; every step is audited and the security-relevant ones notify
  (`apps/plane/src/admin/mfa.ts`, `apps/plane/src/mfa/`,
  `apps/plane/src/mfaBreakGlass.ts`).
- Second-factor coverage for member credentials: once a member has a confirmed
  factor, their `ofm_` credential only signs in to the console and is refused
  as a Bearer token and on the MCP OAuth authorize page (#428).
- A step-up action catalog that maps every mutating management route and the
  sensitive reads to an action id, plus a master-only policy API with
  Recommended/Strict/Off presets (`apps/plane/src/stepUp/`,
  `apps/plane/src/admin/stepUp.ts`; #389). This is catalog and policy storage
  only: no route enforces the policy yet.

Missing:

- Organizations above teams, admin-tier team roles, custom roles,
  project/environment/resource-scoped grants and Enterprise-style SSO/SCIM.
- Enforcement of the step-up policy (re-verification of the second factor
  before high-risk actions), and an admin-enforced "second factor required"
  rule that is actually applied at sign-in.
- The second factor covers console sessions only; master tokens, operator API
  keys and worker tokens are bearer credentials outside it by design.
- White labeling is treated as out of scope unless the owner explicitly reverses
  that product decision.

The existing audit log and two-factor sign-in are implemented in the open
platform, whereas Dokploy gates audit logs commercially. RBAC depth, not audit,
session or second-factor existence, is the gap.

### 3.13 Scheduled jobs - **absent** for containers; host scripting **out of scope**

Workers have cron triggers and manual cron-run operations. Containers have no
scheduled command execution and no scheduled lifecycle actions. Dokploy's
arbitrary host-script job types are the raw-control pattern and should stay out
of scope permanently. A controlled analogue can exist only through mediated,
scoped container ops (section 4.6).

### 3.14 Platform operations - **partial**

Implemented:

- Digest-verified installer/updater, release visibility, pre-upgrade backups,
  operational docs and doctor checks (`docs/upgrades.md`, `docs/operations.md`,
  `apps/updater`).
- Internal runner reconciliation/reaping of its own container resources.

Missing:

- Operator-facing workload-node disk usage, image/container/volume inventory
  and prune/cleanup controls.
- Node version/skew visibility and node upgrade orchestration.
- Build queue/concurrency controls (there are no builds yet).

### 3.15 API, CLI, SDK, MCP, AI and sandboxes - **partial**

Implemented:

- Management REST API and generated OpenAPI 3.1 document
  (`docs/openapi.json`, `apps/plane/src/openapi`; #286).
- OAuth-protected MCP meta-tools with a sandboxed catalog/execute bridge that
  preserves the delegated credential's existing authorization
  (`apps/plane/src/mcp`, `docs/mcp.md`; #205, #218).
- `of` CLI login/profiles plus Workers/resource verbs and the new container
  verbs listed in section 3.1 (`runtime:of-local/src/bin/of.rs`).

Missing or undecided:

- No typed TypeScript SDK.
- Container CLI coverage is incomplete.
- No product AI assistant for generating deployments or analyzing logs.
- No tenant-facing ephemeral sandbox product. The MCP QuickJS sandbox is an
  internal control-plane isolation mechanism, not a container sandbox service.
  Whether AI assistant/sandbox-as-product belongs in the roadmap is an owner
  decision, not assumed here.

### 3.16 Integrations - **partial**

Implemented:

- GitHub App, GitLab and Gitea connections for Worker git deployment
  (`apps/plane/src/gitProviders`).
- S3-compatible backup destinations for control-plane and volume backups.
- Broad notification channel coverage (section 3.11).

Missing:

- Bitbucket, generic git and drop-upload sources.
- DNS-provider record management beyond install-time Cloudflare automation.
- External secrets providers (Vault/Infisical/Doppler/AWS/Azure/Phase/Scaleway).
  These lean out of scope because OpenFlare's own write-only secret model is a
  security feature; any future integration needs an explicit threat-model
  decision.

### 3.17 Remainder

GPU support is absent and would require a strict whitelist extension. Service
tags, project export/import, ownership transfer and service transfer are
absent. Cross-cell service transfer conflicts with sticky stateful placement;
the honest model is backup/migrate/recreate rather than transparent movement.

## 4. Architecture fit notes

### 4.0 Common executor, desired-state and audit pattern

Three different planes of control must not be conflated:

1. **Continuous desired state** belongs in the signed `compute.desired`
   publication. Examples already shipping: networks, container specs, routes,
   public TCP exposures and deletion tombstones. The plane validates and signs
   a bounded shape; the cell verifies revision/signature and the runner
   revalidates with unknown-field rejection before touching Docker.
2. **One-shot or streaming imperative work** belongs in scoped, expiring
   `plane_cell_ops`, not in desired state. Volume backup is the first container
   example. Browser Run and D1 operations already establish the pattern
   (`apps/plane/src/schema.sql`, `apps/plane/src/routes.ts`). An op names one
   cell, kind, resource key, payload, expiry and result state; the cell pulls it
   under its own credential and reports completion.
3. **Control-plane orchestration and audit** stay in Postgres. Every user
   mutation and the publication/op lifecycle must be attributable to an actor
   through the redacting audit log (`apps/plane/src/audit.ts`). Scheduler-run
   work records the system actor plus the policy/actor that caused the schedule.

That separation is the answer to "what the cell-controller executor surface
looks like": continuous state is rendered into the existing signed snapshot;
imperative work becomes a new narrowly typed op kind; neither exposes Docker.

The cluster-level fit for closing the gaps is therefore:

| Gap cluster                  | Cell/agent executor surface                                | Signed desired-state representation                    | Audit story                                             |
| ---------------------------- | ---------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------- |
| Source/image builds          | Pull-model build runner, not workload-cell Docker access   | Only the output image digest enters container specs    | Actor, source commit, inputs, digest and publication    |
| Compose/multi-service        | Unchanged container/network runner after plane compilation | Rendered `NetworkDesired` plus strict containers       | Import actor, input hash, diagnostics and revision      |
| Database operations          | Scoped mediated ops for dump/restore/reset/migration       | Template, size, volume and exposure policy             | Credential, backup, restore, reset and exposure actions |
| Template catalog             | No new executor; templates expand before publication       | Expanded ordinary container/network specs              | Template id/version, parameter hash and publication     |
| Volume backup/restore        | Scoped backup/restore ops                                  | Volumes stay declarative; backup policy is plane state | Policy actor, op id, artifact digest and target         |
| User-defined networks        | Existing runner network reconciliation                     | Explicit network resources and attachment lists        | Create/delete and attach/detach mutations               |
| Registry push                | Build runner or plane registry path, not cell push access  | Digest-only runtime references                         | Credential use, push digest and rotation                |
| Debugging/exec/files         | New mediated one-shot/streaming op kinds                   | None; imperative work never becomes desired state      | Actor, target, payload hash, result and output digest   |
| Multi-node container runtime | Same cell pull loop plus capability/status reporting       | Existing explicit cell placement                       | Enrollment, drain, capability, upgrade and placement    |
| Edge exposure                | Existing edge/gateway/tcp-ingress executors                | HTTP routes and `publicTcp` entries                    | Hostname, certificate, port and allow-list lifecycle    |
| Monitoring/alerts            | Existing metrics/log shippers; no tenant executor          | Alert policy is control-plane state, not cell state    | Rule/channel changes and notification lifecycle         |
| RBAC/step-up/SSO             | None; plane authorization only                             | None                                                   | Grants, denials, credential and role lifecycle          |
| Scheduled container jobs     | Plane scheduler mints the same narrow mediated op          | Cron policy is plane state; execution is an op         | Schedule owner, system actor, op and result             |
| Node/platform operations     | Scoped maintenance/upgrade ops, never host shell           | Version/capability targets where truly continuous      | Operator, node, action, result and rollback             |
| API/CLI/SDK/MCP              | None beyond the existing audited plane API                 | None                                                   | Existing management mutation audit                      |
| External integrations        | Plane-side connectors; cells receive only rendered secrets | No provider configuration in tenant desired state      | Connection, rotation and use-by-resource lifecycle      |

### 4.1 Image build pipeline

Design: [image-build-pipeline.md](image-build-pipeline.md). Cache design:
[build-cache.md](build-cache.md).

Required for application sources, compose `build:` and meaningful templates.

- Executor surface: a pull-model build runner using the lease/claim/reporting
  discipline of git-runner and backup-runner. It builds untrusted source in a
  sandboxed container with CPU/memory/time/network limits. The cell runner
  should not become the builder by default.
- Desired-state representation: builds end in an OCI digest. Only the digest
  enters the signed standalone-container spec, preserving the current invariant
  that desired state never carries floating tags.
- Registry decision: either a first-party plane-adjacent registry that cells
  pull from through existing credential machinery, or user-supplied external
  registries. The first-party option is the controlled default and deserves a
  design document before implementation.
- Audit story: repository/commit/build inputs, builder version, output digest,
  logs pointer, queue cancellation and publication revision are linked to the
  initiating actor. Cache reuse needs provenance because poisoned build cache is
  a supply-chain hole.
- Dockerfile first. Nixpacks/Railpack/buildpacks are curated front ends over
  the same primitive, not separate cell capabilities.

### 4.2 Git-sourced containers and previews

Once image artifacts exist, most control-plane machinery already exists:
provider connections, webhook verification, build environments, stage logs,
leases, supersede/cancel and preview lifecycle for Workers
(`apps/plane/src/admin/gitDeployments.ts`, `docs/previews.md`).

- Desired state: a preview is ordinary signed container/network desired state
  with preview-scoped names, hostnames and expiry metadata.
- Executor surface: no new cell executor beyond the image artifact runner; the
  hard work is control-plane build orchestration.
- Audit story: link pull request, commit, build, preview publication, teardown
  and actor/system initiator.
- Open design issue: previews are running containers with cost and port/host
  pressure, unlike hibernating Workers. Quotas and automatic teardown must be
  designed before enabling them broadly.

### 4.3 Compose and multi-service authoring

The cell must never execute compose. The correct architecture is compile at
the plane:

```text
compose.yaml -> parse/validate -> native application spec
             -> per-service container specs + environment/network desired state
```

- Executor surface: unchanged. Cells receive `NetworkDesired` plus strict
  standalone container entries. Service discovery, internal DNS and egress
  isolation already exist.
- Desired-state representation: a native multi-service application resource in
  the plane can render to existing signed container desired state. Compose can
  be an import format even if the canonical form is native.
- Strict diagnostics: reject rather than silently drop unsupported directives:
  `privileged`, `cap_add`, `devices`, host paths, host network/IPC/PID modes,
  Docker socket mounts, arbitrary host port bindings and unsupported Swarm
  extensions. `build:` is rejected until section 4.1 exists.
- Approximations must be explicit: `depends_on` is not identical to health-
  ordered startup; compose network modes and port publishing do not map
  one-to-one; bind mounts are never representable.
- Audit story: import actor, source hash, compiler version, diagnostics,
  rendered spec hash and publication revision. Re-import/update must be a new
  auditable revision rather than a hidden mutation.

### 4.4 Database service depth

The current template model is the right base: database types are parameterized
presets over ordinary containers, not a second runtime.

- Executor surface: basic database lifecycle needs no new executor. Logical
  backup, restore, reset and major-version migration need mediated container
  ops (section 4.6), because they run type-specific commands inside exactly one
  container.
- Desired-state representation: database type/version/size/exposure policy can
  remain plane metadata that renders to the existing signed container spec.
  Continuous exposure stays declarative (`publicTcp`); dumps/restores are ops.
- Audit story: generated-credential rotation, exposure changes, backup policy,
  every dump/restore/reset and the immutable publication revision must be
  linked. Restore should require explicit confirmation and record the source
  artifact digest.
- Version upgrades: minor tag movement is already controlled by digest-pinned
  deployments. Major upgrades should be export/import or new-volume migration
  workflows, never silent in-place image replacement.

### 4.5 TCP/UDP ingress scope

The pivotal decision has changed since the first draft: narrow public TCP now
exists. The remaining decision is scope expansion, not whether TCP is possible.

Current model: opt-in cell capability, plane-allocated host port, signed
`publicTcp` desired state, CIDR filtering and unaudited bytes passing through a
small ingress process. This fits least privilege surprisingly well because the
ingress never terminates or parses the protocol.

Open choices:

- Keep direct host-port TCP as the only external non-HTTP path. This is simple,
  auditable and already shipping, but exposes IP/port rather than nice names.
- Add SNI/TLS-passthrough or TLS-terminating TCP edge for database/service
  names. This is feasible but introduces certificate, tenant isolation, abuse
  and edge-availability design work.
- UDP/SCTP should remain out of scope until a concrete product need justifies
  the abuse surface.

Whichever direction is chosen, exposure authorization, CIDRs, allocation,
release cooldown and lifecycle status must remain declarative and audited.

### 4.6 Mediated exec, file access and scheduling

Dokploy's terminal/file explorer is useful; raw Docker exec is not the right
interface. The OpenFlare primitive should be mediated ops:

- Executor surface: new op kinds such as `CONTAINER_EXEC`,
  `CONTAINER_ARCHIVE_READ` and `CONTAINER_ARCHIVE_WRITE`. Each is scoped to one
  cell, one container/instance, a bounded command or path policy, expiry,
  output limit and actor. The cell-controller authenticates/pulls it and hands
  only the validated payload to the runner. Interactive terminal is a later
  streaming extension of the same authority, preferably relayed by the plane
  rather than direct Docker access.
- Desired-state representation: none. These are imperative operations and must
  never be smuggled into signed desired state. Scheduled execution is control-
  plane cron state that mints the same narrow op at fire time.
- Audit story: actor, target, command/path shape (with secrets redacted),
  payload hash, expiry, start/finish, exit status and output artifact digest.
  The audit entry is created before execution and completed afterward.
- Safety: read-only archive inspection is the first slice. Write/exec should
  require explicit capability and probably deployer-plus-container permission.
  Arbitrary host scripts remain out of scope.

### 4.7 Backup and restore completion

Volume backup already demonstrates the correct architecture: policy in the
plane, scoped expiring op to the cell, runner-produced encrypted archive, direct
multipart S3 upload without cell-held credentials, retention in the plane.

Remaining work:

- Restore already exists as the host-side `scripts/restore-volume.sh` flow,
  but panel-mediated restore is a trust-model decision rather than a small UI
  task: volume archives are encrypted only to offline age recipients, so the
  plane and cell cannot decrypt them today. The owner must choose between
  keeping restore operator/manual-only, encrypting an additional copy to a
  platform-held restore key (weaker offline confidentiality), or a flow in
  which the operator decrypts/re-encrypts for one ephemeral restore recipient.
  Any automated shape then needs the same stop/rewrite/restart safety already
  present in the script, mediated through a scoped op; live overwrite is never
  allowed.
- Team authorization must be designed before calling this self-service parity:
  policy, run, history/download and restore permissions need team-scoped roles
  rather than master-only/operator-key access.
- Logical database backup should use mediated exec and stream dump output into
  the existing encrypted artifact pipeline. Restore should use type-specific
  controlled commands, not volume replacement while the database is live.
- Audit story: backup policy actor, scheduler actor, op id, artifact digest,
  destination, restore initiator, confirmation and target volume/container must
  be correlated. The current host-script restore is intentionally outside that
  audit story.

### 4.8 Network depth

User-defined networks can fit because `NetworkDesired` is already signed
desired state and runner convergence already understands bridges, egress and
anti-spoof leases.

- Executor surface: unchanged runner network reconciliation.
- Desired-state representation: first-class network resources plus service-to-
  network attachment lists rendered into per-tenant network desired state.
- Boundaries: no tenant IPAM, driver, host-interface or low-level firewall
  control. Attach/detach and egress policy are enough for application isolation.
- Audit story: network creation/deletion and every attach/detach mutation are
  team-scoped audited configuration changes tied to the publication revision.

### 4.9 Multi-node container runtime and operations

The multi-node architecture is already pull-based and cell-general, but the
installable node composition does not yet carry the standalone container
runtime. Closing this does not require changing the control model:

- Executor surface: same signed snapshot delivery plus runner status/log
  shipper and scoped ops on the enrolled cell.
- Desired-state representation: unchanged; containers already carry explicit
  cell placement through the create path.
- Audit/operations story: node enrollment, runtime capability advertisement,
  version/skew reporting, drain, upgrade and cleanup visibility should be
  operator-audited. Node host scripts remain out of scope.
- Public TCP needs explicit per-node address/pool configuration and firewall
  documentation. It should remain opt-in per cell.

### 4.10 RBAC depth

Docker-capable platforms have larger destructive surfaces than Workers-only
control planes: volumes, public ports, backups, restores and exec. The current
viewer/deployer model is not enough.

- Executor surface: none; this is plane authorization.
- Desired-state representation: none directly, although permission checks must
  wrap every mutation before publication/op minting.
- Audit story: authorization denials and grants are already representable in
  the audit actor/resource model. Custom role changes must themselves be
  audited.
- Two-factor sign-in, console sessions and the step-up action catalog have
  shipped (section 3.12). What remains here is enforcing the step-up policy on
  high-risk actions (volume restore, public-port exposure, exec, deletes) and
  applying the stored enrollment requirement at sign-in. SSO/SCIM can wait.

### 4.11 Permanent exclusions

These should not be re-litigated as accidental gaps:

- SSH-into-host control and arbitrary host scripts.
- Tenant-controlled Docker socket, privileged containers, host namespaces,
  host paths, device/capability escape hatches.
- Tenant-editable edge proxy internals.
- Docker Swarm as a required orchestration dependency. Swarm-like outcomes can
  be implemented without adopting Swarm's control plane.

## 5. Milestone sequencing

Sizing is rough: **S** is under about one engineer-week, **M** is several
weeks, **L** is a month or more. Dependencies are architectural, not merely
cosmetic.

### M1 - Workload data protection foundation (L)

Finish the security and operability foundation around the backup and database
slices that have already merged. This milestone is deliberately design-first:
panel-mediated volume restore cannot be implemented honestly until the owner
chooses how offline age encryption should interact with restore.

- Volume-restore trust-model decision and team-scoped backup authorization
  design; implementation follows the chosen model.
- First-class stopped/start lifecycle state for containers, required for safe
  maintenance and restore.
- Read-only/non-interactive mediated container ops first slice.
- PostgreSQL logical backup/restore first, then assess MySQL/MariaDB/MongoDB.
- Standalone container runtime in the enrolled-node composition, because data
  protection and databases must not become single-node-only features.
- CLI/API parity quick wins where they are pure client work.

No dependency on image builds. Appendix A contains the proposed issue breakdown
for this milestone.

### M2 - Image build pipeline (L)

Build-runner, first-party registry decision, digest handoff, Dockerfile build,
cache provenance/GC, build secrets and queue controls. Design document first.
This is the largest single unlock in the program.

### M3 - Git-sourced containers and container previews (M)

Depends on M2. Reuse Worker git deployment machinery with image artifacts;
design preview cost, quota, hostname and teardown policy.

### M4 - Database service depth (M)

Depends on M1. Extend logical backup/restore beyond PostgreSQL, add libSQL,
reset/migration workflows, database-specific operational console and exposure
hardening decisions. External exposure scope beyond direct host TCP is decided
here with evidence from M1 usage.

### M5 - Multi-service authoring (L)

Depends on M2 for compose `build:`; the image-only subset can begin earlier.
Native application spec and/or strict compose import compiler, diagnostics,
project/environment variable inheritance, lifecycle grouping and console. This
is the point where containers become an application platform rather than
isolated services.

### M6 - Debugging depth (M)

Depends on the M1 mediated-ops primitive. Inspect-equivalent view, events,
interactive terminal, file browse/upload and workload-node health/disk
surfaces. Can interleave with M4/M5 once the op primitive exists.

### M7 - Template catalog (M)

Depends on M5. Curate and re-author templates for the strict spec. Do not bulk
import Dokploy's catalog. Start with the common self-hosted stack and measure
which unsupported directives matter.

### M8 - RBAC depth (M)

Independent, but should land before or with M5 because multi-service, volume,
public-port and exec destruction without role granularity is unsafe. Covers
team/project/resource-scoped roles, admin-tier team roles and custom roles,
plus enforcement of the existing step-up policy (#389) and its enrollment
requirement. Two-factor sign-in, passkeys and console sessions already shipped
(#398, #426, #428, #432) and are not part of this milestone; SSO/SCIM
explicitly deferred.

### M9 - Operations surface depth (S-M)

Parallel quick wins: user-defined alerts, remaining notification providers,
node version/skew visibility, workload disk/cleanup visibility, retention
configuration, CLI completion. Some CLI pieces are already in M1 because they
are low-risk client work.

### Explicit non-milestones

- UDP/SCTP ingress: deferred until a concrete need outweighs abuse cost.
- User-editable edge internals and host scripting: permanent out of scope.
- External secrets providers: out-of-scope-leaning owner decision.
- AI assistant and tenant sandboxes-as-product: owner decision, not required
  for Docker parity core.
- White labeling: assumed out of scope unless the owner says otherwise.

Dependency summary:

```text
M1 -> M4 database depth
M1 -> M6 debugging depth
M2 -> M3 git containers/previews
M2 -> M5 multi-service authoring -> M7 templates
M8 and M9 are independent/parallel
```

## 6. Honest unknowns and decisions for the owner

- Dokploy database external exposure is direct user-selected host-port TCP.
  OpenFlare now has the safer plane-allocated/CIDR-filtered analogue, so the
  remaining product question is whether hostname/TLS/central-edge semantics are
  worth their additional abuse and availability surface.
- Dokploy template parameterization mechanics were inventoried only at feature
  level.
- Dokploy threshold alerting is documented as cloud-only; self-hosted per-
  service graphs are documented generally.
- Whether AI assistant and tenant sandboxes are product direction is unresolved.
- Whether organizations/custom RBAC are near-term product direction is an owner
  decision; this roadmap recommends RBAC depth before broad destructive Docker
  parity.

## Appendix A. Proposed M1 issues

Do not file these verbatim without owner review. They are written as issue
titles plus short bodies so the owner can edit scope and then file them. They
intentionally reference the current codebase rather than the stale first draft.

### 1. `design(containers): mediated ops for exec, archive access and database maintenance`

Body: Define the wire, authorization, audit and safety contract for scoped
container operations. Cover one-shot exec, read-only archive listing/read,
later archive write, output limits, expiry, instance selection, idempotency,
capability advertisement and error taxonomy. Reuse `plane_cell_ops`; do not put
imperative operations in signed desired state. Deliver a design doc plus
contract catalog plan before implementation.

### 2. `feat(runtime): execute read-only mediated container ops in of-container-runner`

Body: Implement the first runtime slice of the mediated-ops design in
cell-controller and of-container-runner: authenticated pull, strict payload
validation, target ownership checks, bounded non-interactive execution or
read-only archive access, output capture and result reporting. Include unit
and protocol tests; no interactive terminal in this issue.

### 3. `design(backups): panel-mediated volume restore trust model`

Body: Decide how encrypted volume backups can be restored without weakening
the offline-age-recipient confidentiality model. Compare manual-only restore,
a platform-held restore recipient, and operator-side decrypt/re-encrypt for an
ephemeral restore recipient. Define team-scoped backup/restore authorization,
the mediated op contract, stop/rewrite/restart safety, audit events and the
fate of the existing `scripts/restore-volume.sh` path. Implementation follows
in a separate issue after the owner chooses the model.

### 4. `feat(containers): first-class stop/start lifecycle state`

Body: Add a declarative stopped state for standalone containers without
deleting volumes or configuration. Define the API/spec semantics, runner
convergence, interaction with rolling deploys and volume-backup holds, console
controls, audit events and rollback behavior. This is a prerequisite for safe
maintenance windows and any panel-mediated restore flow.

### 5. `feat(containers): PostgreSQL logical backup and restore through mediated ops`

Body: Build the first database-logical backup path for PostgreSQL templates:
`pg_dump`/restore execution inside the database container, streaming through
the encrypted backup artifact pipeline, schedule/manual policy integration,
restore confirmation and operator-visible history. Keep volume backup as the
crash-consistent complementary mechanism. Design the implementation so MySQL,
MariaDB and MongoDB can follow without a second architecture.

### 6. `feat(installer): standalone container runtime on enrolled nodes`

Body: Extend `scripts/install-node.sh` and `deploy/docker/node/docker-compose.yml`
with an opt-in standalone container runner/gateway/public TCP composition
equivalent to the all-in-one overlay. Document address/pool/firewall inputs,
capability reporting, upgrades and drain behavior. Add render tests and extend
multi-node verification so a container placed on an enrolled cell is routed,
metered, logged and backed up.

### 7. `feat(cli): complete container management verbs`

Body: Extend `of containers` beyond the current list/info/templates/create/
delete/restart/rollback/deployments/logs slice. Cover update/patch, env and
secret replacement, domain management, public-port expose/update/unexpose,
volume-backup policy/run/history where appropriate, and machine-readable JSON
output. Keep the CLI a thin client over the audited REST API.

### 8. `test(e2e): prove database template backup, restore and public TCP paths end to end`

Body: Add a focused non-docker-compose-heavy verification lane or script suite
for PostgreSQL/Redis/MySQL-class templates: internal DNS connectivity, opt-in
public TCP allow-list behavior, volume backup artifact creation/download,
host-script restore and rollback/upgrade invariants. Use unique compose project
names and strict cleanup for any Docker lanes; keep unit/script coverage as the
default local proof.

## Appendix B. Relationship to the prior analysis

PR #333 produced `docs/dokploy-parity-gap-analysis.md` as a first-pass
inventory and roadmap. This document keeps that document's central conclusions
(compile-at-the-plane rather than compose-at-the-cell, no SSH/raw Docker
control, mediated ops rather than exec escape hatches, digest-only desired
state) but updates the implementation inventory for merged work through
control commit `2ba4198` (2026-12-08). The largest factual changes are:

- database templates are no longer absent (#343, #348);
- narrow public TCP is implemented (#343, becoolme/openflare#321);
- container volume backup plus a manual host-side restore script are implemented,
  while panel-mediated/team-self-service restore remains absent (#345,
  becoolme/openflare#322);
- additional notification channels are implemented (#347);
- container CLI verbs exist but are incomplete (becoolme/openflare#325);
- console sign-in is session-based, and console sessions support TOTP and
  passkey second factors with recovery codes; a step-up action catalog and
  policy API exist but are not enforced yet (#389, #398, #426, #428, #432);
- the console presents standalone containers as "Apps" under `/apps` (#391).
