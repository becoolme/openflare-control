# Dokploy-parity gap analysis for the hybrid platform direction

Status: analysis, 2026-12-06. Verified against `openflare-control` @ `b1538fa`
(v0.11.1) and the pinned runtime contract `ad3d19ca`. Issue: #325.

Product direction (2026-12-04): OpenFlare Control is a hybrid Workers
self-hosting + Docker deployment platform. Dokploy's Docker-facing surface is
in scope for **functional** parity, implemented through the controlled
cell/agent, signed desired-state, least-privilege, auditable architecture —
not by exposing raw host Docker control.

## 1. Method and honesty rules

Dokploy inventory sources, all retrieved 2026-12-06:

- Dokploy documentation (`https://docs.dokploy.com/docs/core/...`): `features`,
  `docker-compose`, `databases`, `docker-dashboard`, `networks`, `cluster`,
  `remote-servers`, `monitoring`, `web-server`, `multi-tenancy`, `permissions`,
  `schedule-jobs`, `volume-backups`, plus the documentation sidebar inventory.
- `https://dokploy.com/llms.txt` (vendor-maintained feature summary).
- Dokploy README (`github.com/Dokploy/dokploy`).

Where Dokploy's documented semantics are ambiguous and we did not verify them
against the Dokploy source code, the entry says so instead of guessing.

OpenFlare-side claims are verified against this repository and the pinned
runtime repository; each mapping entry cites the evidence. Nothing in this
document is aspirational unless it is inside §4 (architecture fit) or §5
(milestones), which are explicitly proposal territory.

Status legend: **implemented** · **partial** (exists, materially incomplete) ·
**absent** · **oos** (out of scope, reason given — scope decisions are the
operator's to revisit, not the document's).

## 2. Dokploy feature inventory by capability cluster

### 2.1 Application deployment

Dokploy "Applications" are single-service deployments. Inventory from
`features`, `applications/*`, `auto-deploy`, `watch-paths`, `patches`:

- Sources: GitHub, GitLab, Bitbucket, Gitea, generic Git, Docker image,
  drag-and-drop upload ("Drop").
- Build types: Dockerfile, Railpack, Nixpacks, Heroku Buildpacks, Paketo
  Buildpacks, Static.
- Auto-deploy on push (webhook); watch paths (rebuild only when matched paths
  change); concurrent-build controls; deployments queue with cancel-queued and
  kill-running-build.
- Preview deployments: isolated deployment per GitHub pull request.
- One-click rollback to a previous deployment.
- Zero-downtime/HA: applications run as Swarm services; rolling updates with
  `update_config`, healthchecks, restart policy, replica count, registry
  selection per application. HA mode = ≥2 replicas spread across nodes with
  rolling updates and automatic rollback.
- Per-app: env vars, persistent volumes (named volumes **and bind mounts**),
  resource limits (CPU/memory), custom run command, cluster/swarm settings.
- Domains: add/delete/generate domains; per-domain Traefik config — redirects,
  security headers, basic auth, port mapping, middlewares.
- Operations: real-time logs, in-browser terminal (exec) inside the container,
  CPU/memory/disk/network monitoring graphs.

### 2.2 Docker Compose / multi-service stacks

From `docker-compose` and `docker-compose/example`:

- Compose services from Git providers or a raw compose file pasted/edited in a
  built-in editor.
- Two modes chosen at creation time: plain `docker compose` or Docker Swarm
  `stack` (`build:` unavailable in stack mode; immutable choice after create).
- Dokploy runs `docker compose -p <project> -f <file> up -d --build
--remove-orphans` (or the stack equivalent) on the target server; the
  operator may replace the whole command with a custom one.
- Per-service domains (Traefik labels injected/merged), per-service attach to
  user-managed networks, env var interpolation from the service's environment.
- Compose spec semantics are otherwise whatever Docker implements: arbitrary
  ports (TCP/UDP), privileged mode, cap_add, devices, host paths, host network
  — nothing is structurally excluded.
- Wildcard domain support per compose service is undocumented in what we read;
  semantics unclear.

### 2.3 Database services

From `databases`, `databases/backups`, `databases/restore`, `features`:

- One-click database types: PostgreSQL, MySQL, MariaDB, MongoDB, Redis, libSQL
  (sqld, optional replicas).
- Managed lifecycle: deploy/stop/delete, env vars, custom docker image
  override, custom run command, volumes, resource limits, "danger zone" data
  reset.
- External access: databases can expose a port for direct client connections
  (implied by the connection guides for pgAdmin/Mongo Atlas etc.; exact
  exposure mechanics not verified beyond the port-mapping model).
- Backups: manual + scheduled logical backups to S3 destinations for every
  type except Redis; restore flow documented. Optional encryption at the S3
  destination level.
- Real-time logs, monitoring graphs, terminal in the database container.

### 2.4 Templates catalog

- ~700 one-click open-source app templates (vendor claim on
  `dokploy.com/templates`); templates are pre-canned compose/service
  definitions (Plausible, Pocketbase, Cal.com, Supabase are the headline
  examples). Exact parameterization mechanics not verified.

### 2.5 Volumes and workload backups

From `volume-backups`:

- Volume backups: named Docker volumes (bind mounts unsupported) → tar-style
  backup to S3 destinations, cron schedule, optional stop-container-during-
  backup for consistency, restore flow.
- Database backups per §2.3. Dokploy self-backup (panel state) also exists
  under `backups`.

### 2.6 Networks

From `networks`:

- User-managed Docker networks per server: create/delete/inspect, driver
  `bridge` or `overlay`, MTU/internal/attachable/IPv4/IPv6/IPAM options.
- Everything joins a shared `dokploy-network` overlay by default (that is how
  Traefik reaches services); per-service attach of additional networks, plus
  "detach from dokploy-network" isolation (e.g. database reachable only by one
  app).
- Sync/import of networks created outside Dokploy.

### 2.7 Registry integrations

From `registry`, `cluster`:

- Registry accounts: Docker Hub, GHCR, DigitalOcean, ECR, GCR, Azure (per the
  docs sidebar), test-connection before use.
- Registries are used both for pulling private images and as the **push
  target for built images** — required for cluster mode because nodes must
  pull what the build produced.

### 2.8 Container debugging

From `docker-dashboard`, `databases`, `features`:

- Docker dashboard per server: every container (including non-Dokploy ones)
  with logs, inspect/config, mounts, networks, **terminal (exec)**, file
  explorer (browse/preview/edit/download/upload into containers and volumes),
  remove.
- Images list + inspect + delete; volumes list + browse + delete; events feed
  (`docker events`); disk usage + build-cache prune; read-only server health
  diagnostics (inotify, disk, network pool exhaustion, daemon errors).

### 2.9 Multi-server operations

From `remote-servers/*`, `cluster`, `deployment-options`:

- Two kinds: **deployment servers** (run apps) and **build servers** (compile
  and push images; no user workloads).
- Dokploy reaches servers over **SSH** and provisions them (Docker, Traefik,
  directories) from the panel; validation/setup UI with per-step checks.
- Cluster mode: Docker Swarm — the Dokploy server is the manager; nodes join
  as workers/managers; requires a registry and open Swarm ports
  (2377/7946/4789); Dokploy itself recommends private networking for the
  control traffic.
- Server-level: monitoring config, docker cleanup (manual + daily auto),
  schedule jobs that run arbitrary scripts on the host.

### 2.10 Proxy / edge management

From `web-server`, `domains`, `certificates`:

- Traefik is operator-visible and operator-editable: env vars (e.g. DNS
  challenge config), extra port mappings (TCP/UDP/SCTP published ports +
  custom entrypoints), dashboard toggle, version check/update, reload, logs.
- Per-service domain config: redirects, security headers, basic auth,
  middlewares, custom certificates upload; automatic Let's Encrypt.
- Request logs: Traefik access-log viewing plus scheduled cleanup.

### 2.11 Monitoring, alerting, logs

From `monitoring`, `logs-and-metrics`, `docker-dashboard`:

- Per-service CPU/memory/disk/network graphs (self-hosted included).
- Server monitoring with configurable refresh, retention, include/exclude
  service selection, CPU/memory **threshold alerts** pushed to notification
  channels — documented as a Dokploy Cloud feature.
- Per-server events feed and health diagnostics (see §2.8).

### 2.12 Users, teams, access control

From `multi-tenancy`, `permissions`, enterprise pages:

- Hierarchy: organization → project → environment → service; multiple
  organizations per instance (instance owner only, self-hosted).
- Roles owner/admin/member; per-member permissions (create/delete projects,
  services, environments; access to Docker tab, Traefik files, API/CLI, SSH
  keys, git providers); per-project/per-environment grants.
- Account security: 2FA, sessions.
- Enterprise (commercial license): SSO (Auth0/Azure/Keycloak/Okta/Zitadel),
  SCIM, custom roles with ~25 permission categories, audit logs, white
  labeling.

### 2.13 Scheduled jobs

From `schedule-jobs`: cron-scheduled jobs of four types — command inside an
application container, command in a compose service, **arbitrary bash on a
remote server's host**, bash inside the Dokploy container itself. Execution
logs per run.

### 2.14 Platform operations

From `web-server`, `deployments-queue`, `concurrent-builds`:

- Panel-driven Dokploy self-update; deployment queue management (cancel
  queued, kill running build); concurrent build limits; docker cleanup
  actions; log rotation/cleanup for request logs.

### 2.15 API, CLI, SDK, MCP, AI

- Full REST API + OpenAPI, official CLI, TypeScript SDK, MCP server.
- AI assistant: describe-and-generate deployment setups, log analysis, custom
  AI providers.
- Sandboxes: ephemeral resource-limited containers for executing untrusted/
  AI-generated code via API/MCP.

### 2.16 Integrations

- Notifications: Slack, Discord, Telegram, email, Gotify, ntfy, Pushover,
  Lark, Mattermost, Resend + generic webhook (per docs sidebar pages).
- DNS providers: manage zone records for Cloudflare, Route53, OVH, Porkbun,
  Infomaniak from the panel.
- Secrets providers: pull environment secrets from HashiCorp Vault, Infisical,
  Doppler, AWS (Secrets Manager + Parameter Store), Phase, Scaleway.
- Git providers: GitHub (app), GitLab, Bitbucket, Gitea, generic git.
- S3-compatible backup destinations (AWS, R2, B2, MinIO-class).

### 2.17 Remainder

GPU support (NVIDIA passthrough for swarm services), service tags, patches
(file edits applied over repo content at deploy time), transfer-service
between servers, project export/import, ownership transfer, white labeling
(enterprise).

## 3. Mapping to OpenFlare current state

Evidence citations are paths in this repository unless prefixed with
`runtime:` (the pinned becoolme/openflare runtime repo at `ad3d19ca`).

### 3.1 Application deployment — **partial**

What exists (standalone containers, the closest analogue):

| Dokploy capability                                 | OpenFlare state                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Deploy a Docker image                              | **implemented** — strict create/patch spec, tag resolved to digest at mutation time, immutable deployment rows, publish in the same cell transaction (`apps/plane/src/containerSpec.ts`, `admin/standaloneContainers.ts`)                                                                                                         |
| Source: git providers, drop upload                 | **absent** — containers are image-only; there is no build-from-source path at all (no Dockerfile/nixpacks/buildpack image output anywhere; the git-runner builds _worker bundles_, not images — `apps/git-runner/lib/dockerBuild.mjs` is a build sandbox, not an image pipeline)                                                  |
| Auto-deploy on push                                | **absent** for containers. Workers have git push deploys with bindings, previews, stage logs (`gitDeployments.ts`, `docs/previews.md`) — the queue/lease machinery is reusable                                                                                                                                                    |
| Preview deployments per PR                         | **absent** for containers; **implemented for workers** (GitHub/Gitea/GitLab, off by default, `docs/previews.md`)                                                                                                                                                                                                                  |
| Rollback                                           | **implemented** — `POST /api/v1/cells/:cell/teams/:team/containers/:name/rollback` redeploys a previous immutable spec (`admin/standaloneContainers.ts`)                                                                                                                                                                          |
| Zero-downtime / rolling updates                    | **partial** — the runner starts the full new replica set before stopping the old one and keeps per-port sockets serving until every new replica is healthy; volume-attached containers are deliberately stop-before-start (`runtime:of-container-agent/src/standalone/reconcile.rs` header). No operator-visible rollout controls |
| Replicas / instance sizing                         | **implemented** — 1–8 replicas (volumes force 1), named presets + custom sizes within bounds (`containerSpec.ts`, `packages/control/src/standaloneDesired.ts`)                                                                                                                                                                    |
| Env vars / secrets                                 | **implemented** — vars + write-only secrets, optional `asFile` materialization, shared namespace validation                                                                                                                                                                                                                       |
| Persistent volumes                                 | **partial** — named sized volumes only (1–100 GB, ≤8 per container), read-only option, 7-day tombstone retention after delete. **Bind mounts are not representable — deliberate** (the spec whitelist cannot express host paths; `containerSpec.ts` header)                                                                       |
| Resource limits                                    | **implemented** — cpu/memory/disk per instance enforced by the runner (tmpfs `/tmp` 64 MB, log rotation 10 MB × 3, optional disk-quota enforcement; `runtime:standalone/create.rs`)                                                                                                                                               |
| Domains per app                                    | **implemented** — hostnames per HTTP port, custom domain verification, generated `autoDomain`, TLS materialization (`admin/standaloneContainers.ts`, `tlsMaterializer.ts`)                                                                                                                                                        |
| Real-time logs                                     | **implemented** — query API + console live polling tail (`pages/apps/[name]/logs.vue`)                                                                                                                                                                                                                                            |
| Exec terminal                                      | **absent** — no plane API, no console surface, and the standalone runner's assignment model carries no exec operation. (The agent does implement Docker exec endpoints, but exclusively as workerd's client in the DO-container protocol — not operator-reachable.) See §4.6                                                      |
| Redeploy/update mechanics                          | **implemented** — every mutation is a new signed deployment; restart endpoint exists                                                                                                                                                                                                                                              |
| Deployments queue / kill build / concurrent builds | **n/a-ish** — no builds exist. Git-worker deployments already have lease + supersede/cancel semantics (`gitDeployments.ts`) reusable when builds appear                                                                                                                                                                           |
| Non-HTTP ports                                     | **absent** — ports are HTTP-only end to end (`protocol: z.literal('http')` in `containerSpec.ts`; `ContainerPortProtocol::Http` is the only variant in `runtime:snapshot-protocol`). No TCP/UDP ingress exists anywhere in the edge                                                                                               |
| Watch paths, patches                               | **absent** (workers included — no path-filtered rebuild triggers found)                                                                                                                                                                                                                                                           |

### 3.2 Docker Compose / multi-service stacks — **absent**

No compose input path exists anywhere: plane, console, CLI. Nothing parses a
compose file; nothing executes one.

Groundwork that is already shipping and matters for §4.3:

- **Projects → environments** exist as the grouping model; **the environment
  is the network and service-binding boundary**, with workers and containers
  sharing one name namespace inside it (`admin/projects.ts` header).
- Per-tenant networks with egress modes (`internet`/`none`) are signed
  desired state (`NetworkDesired`); the runner builds them with firewall
  enforcement.
- Compose-style service discovery already exists: `<name>` short names and
  `<name>.internal` resolve inside the project network through
  of-container-gateway's DNS, including container→Worker calls
  (`runtime:of-container-gateway/src/dns.rs`).
- Multi-container networking semantics are therefore already designed and
  shipping — what is missing is the **authoring surface** (compose input or an
  equivalent multi-service spec).

### 3.3 Database services — **absent** (with a hard blocker)

No database service types exist. A postgres image can technically be run as a
standalone container with a volume today, but the result is not a database
service:

1. **No TCP ingress**: the edge is HTTP-only end to end (Traefik → cell-router
   → of-host ingress). A database is reachable only inside its project
   network — fine for app-to-DB, impossible for operator clients, external
   replicas, cross-cell consumers. This is the single hardest parity blocker
   in the inventory.
2. No managed credentials/database bootstrap semantics.
3. No logical backup (dump) or restore integration; volume backup of a running
   database is not a consistent backup.
4. No database-specific console surface (connection info, reset, monitoring).

Adjacent existing surface (different model, not parity): D1/KV/R2/queues/
hyperdrive/vectorize as Workers-native services (`admin/services/*`); the
control-plane Postgres itself is silo-managed infrastructure, not a user
database offering.

### 3.4 Templates catalog — **absent**

Worker templates exist but are single-file worker starters
(`workerTemplates.ts`: hello/json-api/redirect/kv-d1/cron/durable-object/
container) — a different thing. No container/application templates. Depends on
§3.2/§3.3 for anything non-trivial, and on re-authoring rather than importing
Dokploy's catalog: the catalog assumes compose semantics (bind mounts,
arbitrary ports, sometimes privileged) that the strict spec cannot represent
(see §4.3).

### 3.5 Volumes and workload backups — **absent** for workloads, **implemented** for the control plane

- Control-plane backup/restore is **implemented** and strong: scheduled +
  manual + pre-upgrade jobs, pull-model runner, pg_dump + bundle/asset/state
  archive, streaming age encryption, multiple concurrent S3 destinations with
  per-destination reporting, retention pruning (`apps/backup-runner`,
  `admin/backups.ts`, `docs/backup.zh-CN.md`).
- **Workload data is explicitly out of that backup's scope** by design
  (cell-local KV/D1/R2/queue/DO state; the doc states this is a decision, not
  an omission). Container volumes have no backup path at all — no tar export,
  no schedule, no restore. There is no database-logical-backup capability
  because there are no databases (§3.3).

### 3.6 Networks — **partial** (different model)

- **implemented**: per-environment isolated networks with egress policy
  (`internet`/`none`), anti-spoof firewall, internal DNS, container→worker
  ingress — but they are implicit: the network exists because the environment
  exists. Egress mode is the only operator knob (`egressMode` in
  `admin/projects.ts`).
- **absent**: user-defined networks as first-class resources, cross-project
  or shared networks, attach/detach of individual services, internal-only
  service isolation finer than the environment boundary (Dokploy's
  detach-from-shared-network pattern). No equivalent need for a shared
  ingress network exists — ingress is platform-owned, which removes the
  footgun Dokploy documents (detaching a domain-bearing service breaks its
  routing).

### 3.7 Registry integrations — **partial**

- **implemented**: team-scoped registry credentials for **pulling** private
  images — registry + repository-prefix scoped, write-only AES-GCM passwords,
  rotation rekeys the tenant agent, host-only distribution
  (`admin/registryCredentials.ts`; runtime credential handling per
  `runtime:docs/container-agent.md` changelog 2026-12-05). Plane-side tag→digest
  resolution uses them (`imageResolver.ts`).
- **absent**: any push side — there is no built image to push, hence no
  per-team or platform registry target, no build registry selection.

### 3.8 Container debugging — **partial**

- **implemented**: logs (query + live polling tail, stdout/stderr/system
  streams), metrics per instance (cpu/mem/net/blk), immutable deployment
  history, runtime status pushed by the runner (`containerStatus.ts`,
  `/api/internal/.../of/containers/status`).
- **absent**: exec/terminal, file browse/edit/upload, inspect-equivalent view
  (config/mounts/network as deployed), event feed, disk-usage and prune
  surface, server health diagnostics for the workload data plane. The install
  `doctor` (`docs/operations.md`) covers the control plane only.

### 3.9 Multi-server operations — **partial** (different model, deliberately)

- **implemented**: pull-based cell enrollment — no SSH, no plane-initiated
  connection; node runs `deploy/docker/node/docker-compose.yml`, per-cell
  scoped tokens (sha256-only storage, mint-once plaintext), central edge
  routing through cell-router with endpoint registry, explicit sticky
  placement, drain flag refusing new placements, host metrics per node, cell
  offline/recovered alerts, enrollment-info for node provisioning
  (PR #144, #186, #309; `admin/edge.ts`, `cellEndpoints.ts`,
  `apps/cell-router`, `docs/multi-server.zh-CN.md`).
- **absent**: automated node provisioning/upgrade orchestration (operator
  installs/upgrades nodes manually — philosophically aligned, but the ops
  surface is thinner: no node version/skew visibility found in console, no
  per-node cleanup/prune operations); build servers (no builds); Swarm-style
  replica spreading across nodes (placement is sticky per cell by design
  decision — documented non-goal, `docs/multi-server.zh-CN.md` §3);
  zero-downtime migration of stateful workloads (explicit non-goal).
- Dokploy's SSH-into-the-server model itself is **oos**: it is exactly the
  raw-host-control pattern this platform exists to avoid. Functional parity
  target is the outcome (apps land on multiple machines, operable centrally),
  not the mechanism.

### 3.10 Proxy / edge management — **partial**, substantially **oos** by design

- **implemented**: the edge is platform-owned and verified — wildcard DNS-01
  certificates, per-host HTTP-01 materialization for verified custom domains,
  Cloudflare proxied/dns-only edge modes, hostname lifecycle security
  (`tlsVerification.ts`, `domainLifecycle`, `docs/security/domain-lifecycle.md`).
- **absent but arguably wanted**: redirects/security-headers/basic-auth style
  edge decorators for container endpoints (workers do this in code; containers
  cannot); request-log (access log) surface.
- **oos**: operator-editable Traefik env/config/middlewares, arbitrary
  published port mappings, custom cert upload (no evidence found in repo).
  The edge being non-tenant-editable is the security posture, not a missing
  feature. TCP/UDP ingress is the open design question — see §4.5, not a
  given.

### 3.11 Monitoring, alerting, logs — **partial**

- **implemented**: per-node host metrics (cpu/mem/disk ratios), per-container
  instance metrics, worker invocation analytics, usage metering + team quotas
  with threshold notifications, built-in alert rules `disk_full` / `mem_low` /
  `cell_silent` / `container_mem` with firing/resolved state in Postgres
  (`metrics/alerts.ts`), notification channels webhook/slack/discord/gotify/
  email (`docs/notifications.md`).
- **absent**: user-defined alert rules (rules are compiled-in constants with
  env-tunable ratios), per-service alert selection, additional channels
  (telegram/ntfy/pushover/lark/mattermost/resend — all trivially similar to
  the existing five), metrics retention configurability.

### 3.12 Users, teams, access control — **partial**

- **implemented**: members with credential auth, per-team roles
  `viewer`/`deployer` (`schema.sql` line ~144), master admin token, operator
  API keys (`ofk_`), scoped worker tokens (`ofw_`), full audit log with
  redaction — **not** enterprise-gated (`audit.ts`, `pages/audit.vue`).
- **absent**: organizations above teams; roles beyond viewer/deployer (no
  admin-tier member, no per-resource grants, no custom roles); SSO/SCIM; 2FA
  (no evidence found); sessions surface. White labeling **oos** (not a
  product-direction fit that we can see; flagged for operator confirmation).

### 3.13 Scheduled jobs — **absent** as such; partially **oos**

- Dokploy's host-script and in-container cron jobs are the raw-control pattern
  again; running operator bash on cell hosts is **oos**.
- The controlled analogue for workload scheduling exists for workers only:
  cron triggers (`cronRun`, `pages/workers/[name]/cron.vue`). **absent**:
  scheduled commands inside containers — needs the mediated-exec primitive
  (§4.6) if ever wanted; scheduled container lifecycle actions (restart
  windows) unverified demand.

### 3.14 Platform operations — **partial**

- **implemented**: updater with digest-verified releases, in-panel update
  visibility, pre-upgrade backups, install doctor, operations docs
  (`docs/operations.md`, `docs/upgrades.md`, `apps/updater`).
- **absent**: per-node workload cleanup/prune surface (the runner reaps its
  own leaks internally — `runtime:standalone/reaper` — but there is no
  operator-facing disk-pressure management for the container data plane);
  deployment queue surface for containers (no async deployments exist —
  mutations are synchronous publish transactions; a queue appears only when
  builds do).

### 3.15 API, CLI, SDK, MCP, AI — **partial**

- **implemented**: full management REST API + generated OpenAPI document
  (`docs/openapi.json`, served live); audit-covered; MCP server in the plane
  (`apps/plane/src/mcp`); `of` CLI with login/profiles/kv/r2/d1/secrets-store/
  workflows verbs against the plane (runtime repo `of-local/src/bin/of.rs`).
- **absent**: container verbs in the CLI (console/API only today); typed SDK;
  AI assistant (no opinion here — operator call, plausibly **oos**);
  sandboxes-for-AI-code as a product (note: the MCP server already has an
  internal sandbox concept — `mcp/sandbox.ts` — but it is plane-internal, not
  a tenant feature).

### 3.16 Integrations — **partial**

- **implemented**: git providers GitHub (app) + GitLab + Gitea connections
  (`gitProviders/`); notification channels per §3.11; S3-compatible backup
  destinations with sigv4 for the control plane.
- **absent**: Bitbucket/generic-git/drop sources; DNS-provider record
  management beyond install-time Cloudflare automation; external secrets
  providers (Vault/Infisical/Doppler/...). External secrets providers lean
  **oos**: the platform's own write-only secret model is the point; pulling
  tenant secrets from third-party vaults is a feature for much later if ever.

### 3.17 Remainder

GPU support **absent** (no GPU fields anywhere in the spec; would be a strict
whitelist extension); tags **absent**; project export/import **absent**;
transfer-service **absent** (placement is sticky — cross-cell moves are
rebuild-and-migrate by design); ownership transfer **n/a** (single-tenant
install model today).

## 4. Architecture fit notes for absent/partial clusters

The constraint that shapes everything below: the cell/agent model means the
plane never holds host Docker control. Capabilities are expressed as signed
desired state or scoped ops, executed by the agent under a whitelist the
tenant cannot escape, and every mutation is an auditable, signed,
replay-checked publication. Raw docker socket exposure, SSH-into-host, and
host-script execution are non-negotiable exclusions.

### 4.1 Image build pipeline (unlocks §3.1 builds, §3.2 `build:`, §3.4)

Dokploy builds images on the target server or a build server and pushes to a
registry. The OpenFlare-fit version:

- A **build-runner** in the existing pull model (same lease/claim shape as
  git-runner and backup-runner): the plane owns intent and ordering in
  Postgres; the runner claims, builds, and reports. Untrusted build execution
  inside a sandbox container with resource limits — the git-runner already
  implements exactly this sandboxing discipline (`dockerBuild.mjs`); what is
  new is **image output** instead of bundle output.
- Output images must end as digest references in desired state — the
  standalone spec already refuses anything that is not a digest
  (`assertContainerSpec`), so the supply chain is coherent by construction:
  build → push → record digest → publish.
- Push target options: (a) a plane-adjacent first-party OCI registry the cells
  pull from through the existing registry-credential machinery; (b) the
  user's external registry. (a) is the controlled default and keeps untrusted
  registries out of the cell path; (b) is a later convenience. This decision
  needs its own design doc.
- Build types: Dockerfile first. Nixpacks/Railpack/buildpacks are curated
  templates over the same primitive, not new machinery — sequence them after.
- Hard problems to design honestly: build-cache provenance (poisoned cache is
  a supply-chain hole), build secrets handling (the sealed build-environment
  mechanism exists for workers — reuse), multi-arch, cache garbage collection.

### 4.2 Git-sourced containers and container previews

Once images can be built, git-source containers are the git-deploy machinery
with a different artifact type: bindings, webhook verification, stage logs,
build environments, leases, supersede/cancel — all exist
(`gitDeployments.ts`). Previews for containers extend the worker-preview
model with the harder parts being lifecycle cost (a preview is a running
container set, not a hibernating worker) and hostname pressure; both are
policy, not architecture.

### 4.3 Compose / multi-service authoring

The right shape is a **compile step at the plane**, never compose execution
at the cell:

```
compose.yaml ──parse+validate──▶ per-service container specs + environment network
                                 (reject, don't ignore, what can't be represented)
```

- The cell never sees compose. What it receives is the same signed desired
  state it already consumes: `NetworkDesired` + `StandaloneContainerDesired[]`
  per tenant. Multi-container networking, DNS short-names, egress isolation
  already ship.
- The compile step rejects — loudly, with a directive-by-directive error —
  anything the strict spec cannot express: `privileged`, `cap_add`, `devices`,
  host paths/bind mounts, `network_mode: host`, `pid`, non-HTTP published
  ports, `build:` (until §4.1 lands, then it becomes a build reference),
  swarm `deploy` extensions beyond replicas/update ordering approximations.
  The existing spec philosophy — unknown keys rejected, never ignored — is
  exactly right for this.
- Compose env interpolation, `depends_on` (approximate: healthcheck-ordered
  startup is a runner concern the reconcile loop mostly subsumes), and
  per-service domains map onto existing primitives.
- What genuinely does not map: host-networked anything, host-path state,
  docker-socket-mounted "meta" containers (watchtower-class). Those templates
  are unrepresentable by design and the compile errors should say so plainly.
- Open question to answer in the design doc: whether compose is the authoring
  surface at all, or whether a native multi-service spec (with compose import
  as a lossy-but-explicit converter) is the honest primary artifact. Dokploy
  users think in compose; the import path matters even if the canonical form
  is native.

### 4.4 Database service types

First-class database types are **parameterized presets over the container
machinery**, not a parallel runtime:

- A `database` resource type in the plane carrying type (postgres/mysql/
  mariadb/mongo/redis/libsql), version-pin, sizing, superuser secret
  (write-only, plane-generated by default), volume layout, and exposure
  policy. Desired state renders to the same standalone-container shape plus
  type-specific healthchecks — no new executor surface for basic operation.
- The hard parts are operational, and they are precisely where the security
  model pays off:
  - **Logical backup**: mediated exec (§4.6) running `pg_dump`/`mysqldump`/
    `mongodump` inside the container, output streamed to the backup pipeline
    (age + S3 destination machinery already exists). Never volume-consistent
    shortcuts for the primary path.
  - **Restore**: a gated op that stops the container, replaces volume content
    through a controlled helper container (the snapshot copy-helper pattern
    already exists in the DO container machinery), then restarts.
  - **Upgrade**: version-pin changes are new immutable deployments; major-
    version upgrades are export/import workflows, not in-place mutation.
- **Exposure policy is the fork in the road** (see §4.5): internal-only
  databases are safe and already work modulo backups; externally reachable
  databases require TCP ingress. v1 should ship internal-only and say so.

### 4.5 TCP/UDP ingress — the pivotal design decision

Everything in this document is achievable within the existing model except
arbitrary non-HTTP ingress. Today there is none: edge, cell-router, and
of-host ingress are HTTP-only end to end. Dokploy parity for databases,
game servers, mail, etc. depends on it.

Honest assessment:

- TLS-passthrough TCP proxying (SNI-routed) is implementable at the edge
  without violating the trust model — the edge already terminates/routes; a
  TCP router is more of the same kind. Port-space allocation, per-tenant
  isolation, abuse surface (open relays, amplification), and exposure
  authorization are the real design content.
- UDP is a further step (QUIC-ish aside, most UDP services are exactly the
  abuse-prone kind).
- Alternative worth stating plainly: **no external TCP at all** — databases
  internal-only, operator access through a mediated tunnel (an auditable,
  time-boxed exec/proxy session). This diverges from Dokploy parity on
  purpose and may be the right permanent answer for a least-privilege
  platform. The operator owns this decision; the analysis does not presume
  it.

### 4.6 Mediated exec, terminal, file access, and scheduling inside containers

Dokploy's exec terminal and host scripts are raw control. The OpenFlare-fit
primitive is **mediated ops**: `plane_cell_ops` already exists as a scoped,
expiring, result-reporting op channel the cell pulls with its own credential
(used today for browser-run and d1 ops; `apps/plane/src/schema.sql`). Shape:

- An op (`exec`, `archive-read`, `archive-write`) is minted plane-side scoped
  to exactly one container, one command shape or path policy, one expiry,
  one actor; it rides the authenticated cell pull channel (idempotent,
  expiry-checked — the d1-ops executor is the existing pattern); the agent
  executes it under the same whitelist discipline as everything else and
  streams output back through the plane relay. Interactive terminal = a
  sequence/upgrade of the same op with a websocket relay at the plane. Every
  op is audit-logged with actor, target, and payload hash.
- The docker-archive endpoints needed for file browse/upload already exist in
  the agent's wire inventory for the DO snapshot machinery
  (`runtime:docs/container-agent.md` §2) — the capability is half-built.
- Scheduled jobs inside containers become cron-scheduled mediated exec ops —
  the plane owns the schedule, the audit trail is automatic. Host-level
  scripting stays **oos** permanently.

### 4.7 Volume and workload backups

- Volume backup: extend the existing backup pipeline with a cell-side,
  lease-claimed job type. Consistency options mirror Dokploy's:
  stop-container-first (the reconcile loop already tolerates/controls stop
  ordering) or live-with-warning. Artifact: tar → optional age encryption →
  S3 destination — the exact machinery `backup-runner` already operates.
  Desired-state representation: backup schedule + destination refs as plane
  resources attached to the volume/container, rendered into the runner's
  assignment or a parallel signed job channel.
- Restore: controlled rewrite of a volume through a helper container,
  container stopped, audit-logged, never a blind overwrite of live state.
- Cell-local Workers state (KV/D1/R2/queue/DO) backup is a separate, harder
  topic the backup doc already defers by design; it is **not** required for
  Dokploy parity and stays out of these milestones.

### 4.8 Networks depth

User-defined networks are an extension of an already-shipping primitive:
`NetworkDesired` is signed desired state today; environments are just the
only current authoring path. Sharing/attachment semantics (a network
spanning multiple environments, service-level attach overrides) is a plane
modeling change plus runner convergence it already knows how to do. The
non-goal to hold: no tenant-controlled network plumbing beyond attach/
detach/egress — no IPAM control, no host-visible bridges by request.

### 4.9 RBAC depth

The viewer/deployer two-role model will not carry a Docker-capable platform
(destructive surface is much larger: volumes, databases, backups).
Fine-grained roles are a plane-side authorization problem — the audit
machinery, member/API-key actor model, and team scoping already exist; the
work is permission modeling + enforcement sweep, not architecture. SSO/SCIM
is enterprise-shaped and can wait; 2FA is independent and small.

### 4.10 What does not fit and should not be bent to fit

Recorded so future scoping debates start from honesty:

- SSH-into-host provisioning and host scripts (raw control) — the enrollment
  pull model replaces it functionally.
- Operator-editable edge proxy internals — the edge is the trust boundary.
- Privileged/host-namespace/bind-mount container escape hatches "for power
  users" — the spec whitelist cannot express them, and adding them would
  void the isolation posture that is the product's reason to exist.
- Docker Swarm itself as an orchestration dependency — the multi-server doc
  already decided against new orchestration layers; nothing in the Dokploy
  parity surface requires Swarm semantics specifically (rolling updates and
  replica spreading are already implemented or designable without it).

## 5. Milestone sequencing

Sizing: S < 1 engineer-week-ish, M = weeks, L = month-plus. Dependencies are
hard (design or machinery), not cosmetic. Order inside a milestone is
loose; order across milestones is mostly real.

### M1 — Workload data protection (M)

Volume backup/restore for standalone containers per §4.7 (stop-first +
live-warned modes, age/S3 reuse, console surface) and the mediated-exec
**read-only** primitive needed later by databases and debugging (§4.6 first
slice: audit-logged, one-shot, non-interactive). No dependency on anything;
unblocks M4/M6. Quick win inside: `of` CLI container verbs (S) — pure client
work over existing APIs.

### M2 — Image build pipeline (L)

Per §4.1: build-runner, first-party registry decision, digest-into-desired-
state wiring, Dockerfile builds, build cache and GC design, supply-chain
controls. Everything composable with the existing runner pattern but the
largest single item in the program. Design doc precedes code.

### M3 — Git-sourced containers + container previews (M)

Depends on M2. Reuses git-deploy machinery with image artifacts; preview
lifecycle/cost policy per §4.2.

### M4 — Database service types, internal-only v1 (M)

Depends on M1 (backup primitive) and §4.6 first slice (logical dumps).
Postgres first, then redis/mysql/mongo/mariadb/libsql by demand. Explicitly
deferred inside the milestone: external TCP exposure — gated on the §4.5
decision, which the operator makes with M4 evidence in hand.

### M5 — Multi-service authoring (L)

Depends on M2 (for `build:`) but the image-only subset can start in parallel
with M3. Compose import compiler + strict-reject diagnostics per §4.3, or
native multi-service spec first — decided in the milestone's design doc.
This is the milestone that turns "containers" into "applications platform".

### M6 — Debugging depth (M)

Depends on §4.6 interactive slice. Console inspect view (deployed config/
mounts/networks), event feed from runner status transitions, exec terminal,
file browse/upload. Independent of M2–M5 except the shared mediated-exec
primitive; can interleave.

### M7 — Templates (M)

Depends on M5. Curated, re-authored templates for the strict spec — not an
import of Dokploy's catalog (§3.4). Size depends entirely on catalog
ambition; start with the 10–20 that cover the common self-hosted stack.

### M8 — RBAC depth (M)

Independent; should land before or with M5 because multi-service destructive
surface without role granularity is a footgun. Includes 2FA. SSO/SCIM
explicitly deferred.

### M9 — Ops surface depth (S–M)

Mostly independent quick wins, parallelizable throughout: user-defined alert
rules; additional notification channels (telegram/ntfy/pushover/lark/
mattermost/resend — each S); per-node workload disk/cleanup visibility;
node version/skew surface in console; metrics retention configurability.

### Explicit non-milestones

Recorded as decisions-to-confirm, not silently dropped: TCP/UDP ingress
(§4.5 — a design decision + its own program if approved), user-managed edge
internals (**oos**), host scripting (**oos**), external secrets providers
(**oos**-leaning), AI assistant/sandboxes-as-product (operator call),
white labeling (operator call), GPU passthrough (demand-driven, small spec
extension when it comes).

### Dependency summary

```
M1 ─┬─▶ M4 (databases)          M2 ─▶ M3 (git containers)
    └─▶ M6 (debugging)          M2 ─▶ M5 (compose) ─▶ M7 (templates)
M8, M9 independent/parallel     §4.5 TCP decision gates M4-external exposure
```

## 6. Honest unknowns and unverified claims

- Dokploy compose wildcard-domain and stack-mode routing semantics: inferred
  from docs + a community discussion; not verified against Dokploy source.
- Dokploy database external-exposure mechanics (TLS? plain TCP on published
  port?): the docs we read do not say precisely; treated as "published port"
  pending verification. Does not change the OpenFlare-side blocker analysis.
- Dokploy template parameterization mechanics: not verified.
- Whether Dokploy self-hosted (non-cloud) ships threshold alerting: the
  monitoring doc says the feature is cloud-only; per-service graphs are
  documented generally. Treated as cloud-only here.
- OpenFlare-side claims are code-verified at the pinned revisions; anything
  merged after `b1538fa` / `ad3d19ca` is not reflected.

## 7. Acceptance note

This document satisfies the analysis deliverable of #325. Filing the M1
breakdown issues is deliberately deferred until the operator reviews the
sequencing above — the milestones are a proposal, and the issues should
encode the reviewed version, not the first draft.
