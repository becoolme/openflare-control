# Runtime settings inventory

Review of control 5637e2bd and the public-port change. Scope covers the
production Compose inputs, service configuration readers in apps and packages,
and the installer/updater settings they consume. Excludes CI, test fixtures,
worker bindings, temporary job variables, and Runtime-only settings outside
this repo. Names in braces expand independently. Rows below are proposals
except where marked implemented. Do not copy the process environment into
a settings API.

## Implemented and partially implemented

| Area                          | Current behavior                                                                                                                            | Next action                                                                                                                                                                                        |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL and MySQL          | Expose or edit a public port in the container overview. The URL and command are opt-in per allocation.                                      | No environment switch. This governs display only. The server and client still control TLS.                                                                                                         |
| Worker logging                | Worker preferences exist. Instance policy is editable in System settings.                                                                   | Keep the instance ceiling separate. A worker cannot override a disabled capture policy.                                                                                                            |
| HTTP firewall and rate limits | [Security](edge-security.md) publishes team, resource, hostname and HTTP port rules through signed cell snapshots.                          |
| Edge mode and scale to zero   | [Settings](../apps/console/app/pages/settings.vue) submits updater jobs for `OPENFLARE_CLOUDFLARE_EDGE_MODE` and `OPENFLARE_SCALE_TO_ZERO`. | Reuse the existing controls. Add `OPENFLARE_SCALE_TO_ZERO_IDLE_MS` to the same form. [Updater](../apps/updater/lib/scaleZero.mjs) still writes the env file. Live changes require Runtime support. |
| Service capabilities          | Installer selects `OPENFLARE_ENABLE_CONTAINERS`, `OPENFLARE_ENABLE_STANDALONE_CONTAINERS` and Compose profiles.                             | Show installed capabilities and prerequisites. Adding services remains a deployment operation.                                                                                                     |

## Live settings

Administrators can open **Settings → System settings** and choose Log privacy,
Alert thresholds, Data retention, Metric retention, Outgoing mail or Console
sessions. Each group starts with the plane's effective environment defaults.
Saving persists that entire group encrypted under the plane secrets key.
Saved groups override the defaults on restart. Retain the secrets key for
recovery. Environment values still need to pass startup validation.

Changes take effect on the handling replica immediately and on other healthy
replicas within one refresh cycle (5 seconds plus query time). Log policy
applies to new records, alerts on the next evaluation, retention at cleanup,
mail on the next delivery and absolute lifetimes at session creation. Idle timeouts also apply on session renewal. Existing
records are not rewritten. Zero has field-specific meanings. In particular,
zero build images keeps only active or non-terminal images. Shortening
retention can permanently remove data at the next cleanup.

GET and PUT `/api/v1/system/settings` require the master principal or an
operator API key with `system:read` / `system:write` respectively; members
and worker tokens are refused. PUT accepts
a group ID, its revision and a map of changed fields. Reload on 409.
SMTP passwords and Cloudflare API tokens are write-only. Changing the destination, authentication user
or TLS mode requires supplying the password again or clearing it.

### Feature overrides

Optional platform features use the same live-operator model but are not free-form
settings fields. `GET /api/v1/features` resolves every registry entry for any
authenticated principal: operators receive status, unavailable reason, stage,
default, override marker and revision; members receive only the feature id and
whether it is on. `GET /api/v1/system/features/{id}/impact` is the master-only
read-only preview used by the console confirmation dialog; it answers the fresh
feature revision plus point-in-time counts of resources that keep running.
`PUT /api/v1/system/features/{id}` is master-only and compare-and-swaps one
instance override with `{enabled, revision}`; `enabled: null` clears the
override. Enabling checks registry dependencies, installed pipeline
provisioning and reported cell capabilities. Disabling returns an impact
summary for resources that keep running. Replicas refresh the database rows on
the same five-second cadence as runtime settings. An explicit `off`
override removes the feature-owned management routes, product ingress,
OpenAPI operations and MCP operations without restarting the plane; core
routes, internal runner/cell channels and the feature API itself stay
reachable. An `unavailable` feature does not start new work, but its routes
remain visible so existing resources can still be inspected and their handlers
can return the narrower admission error.

Team-scoped features use the instance state as a ceiling. The stable core
primitives `queues`, `hyperdrive`, `workflows`, `durableObjects`,
`r2PublicAccess` and `d1TimeTravel` default on and can be hidden per team.
`GET /api/v1/teams/{teamId}/features` resolves those entries: team owners and
administrator-shaped callers receive the team status, instance ceiling,
override marker and compare-and-swap revision, while other team members
receive only the effective ids and on bits. Team owners using the member
credential or an interactive console session (not a personal member API key)
can read `GET /api/v1/teams/{teamId}/features/{id}/impact` and write
`PUT /api/v1/teams/{teamId}/features/{id}` with `{enabled, revision}`;
`enabled: null` clears the team override. Enabling cannot cross the instance
ceiling and writes are audited as `feature.update` with scope `team`; the
write is the step-up action `teams.features.update`. Hiding a primitive
removes its team console/API surfaces, pauses feature-owned job work for
that team and filters cell-wide aggregate reads, but does not stop deployed
Workers or delete existing resources. Deleting a team deletes its override rows, so a reused team id
does not inherit the old team's switches.

### Registering an optional feature

Every new optional feature must be registered in
[packages/control/src/features.ts](../packages/control/src/features.ts) with
its stage, default, scopes, dependencies, runtime requirements and every
surface it owns: console navigation keys, console routes, product API routes,
background jobs and MCP tools. Keep shared deployment, inventory, audit,
credential and runner/cell channels out of the feature when they must remain
available for existing resources, and classify those routes explicitly in
`apps/plane/src/featureCoreRoutes.ts`. A team-scoped feature additionally
needs resource-to-team admission in `apps/plane/src/featureGates.ts` and
per-team filtering in every cell-wide aggregate read. Register new API
operations in the resource and OpenAPI contracts and cover owner/viewer,
instance-ceiling, audit, compare-and-swap and hidden-surface behavior in
tests.

The legacy `PLANE_MCP_ENABLED=0` state is imported once on upgrade as an MCP
override written by actor `system` and audited as `feature.import`; after that
import the database row is authoritative and the environment value is ignored.
`PLANE_IMAGE_BUILDS` is not imported: it remains deployment provisioning that
says whether the image-build pipeline exists.

### Adding a group

Register defaults, labels, field validators, optional cross-field checks and
a synchronous apply function in [settingGroups.ts](../apps/plane/src/settingGroups.ts).
Use stable IDs. Always validate before saving. Apply should only swap local
policy, never perform I/O. [RuntimeSettings](../apps/plane/src/runtimeSettings.ts)
handles persistence, optimistic concurrency, replica refresh and secret masking.
The [console form](../apps/console/app/components/RuntimeSettings.vue) renders
the field descriptions. Exercise the actual consumer and a second replica.
Use a separate operation for changes requiring a deployment or external job.

## Plane migration inventory

The first six groups above are implemented. The table also lists remaining
timer, collection and certificate controls. Only the certificate warning
threshold has moved so far among the certificate settings.

Use instance-admin permissions for global policy. Where resource overrides
are allowed, show the effective value and its origin. Never change existing
capture or deletion policies during upgrade.

| Console location        | Inputs to migrate                                                                                                                                                                                                            | Application point                                                                                                                                                                        |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Observability → Privacy | `PLANE_LOGS_CLIENT_IP`, `PLANE_LOGS_REQUEST_BODY`                                                                                                                                                                            | Next ingest. Enforce the instance rule before persistence. See [log policy](../apps/plane/src/logstore/config.ts).                                                                       |
| Observability → Alerts  | `PLANE_ALERT_{DISK_RATIO,DISK_CRITICAL_RATIO,DISK_FOR_MS,MEM_RATIO,MEM_FOR_MS,CONTAINER_MEM_RATIO,CONTAINER_MEM_FOR_MS,CELL_SILENT_PERIODS}`, `PLANE_CERT_EXPIRY_WARN_DAYS`                                                  | Next evaluation. Reset pending windows when thresholds change. See [alerts](../apps/plane/src/metrics/alerts.ts).                                                                        |
| System → Data retention | `PLANE_{LOG,OPS,ASSET,BUNDLE,AUDIT,BUILD,GIT_DEPLOYMENT,GIT_WEBHOOK,GIT_WEBHOOK_IGNORED}_RETENTION_DAYS`, `PLANE_{PUBLICATION_KEEP,VERSION_KEEP,GIT_DEPLOYMENT_KEEP,BUILD_IMAGE_KEEP,TRAFFIC_MINUTE_HOURS,TRAFFIC_DAY_DAYS}` | Preview deletion impact before reducing retention. Apply on next sweep. Preserve per-field zero semantics and keep minimums from [retention](../apps/plane/src/retention.ts).            |
| Observability → Metrics | `PLANE_METRICS_<bucket>_{RAW_HOURS,5M_DAYS,1H_DAYS}` for WORKER, TENANT, CELL, RESOURCE, HOST and CONTAINER                                                                                                                  | Reload [bucket policies](../apps/plane/src/metrics/config.ts) before maintenance. Ignore deprecated `PLANE_METRICS_RETENTION_DAYS`. Keep MAX_SERIES and MAX_BYTES as hard ceilings.      |
| System → Notifications  | `PLANE_EMAIL_PROVIDER`, `PLANE_SMTP_{HOST,PORT,FROM,USER,PASS,SECURE,REQUIRE_TLS}`, `PLANE_CLOUDFLARE_EMAIL_{ACCOUNT_ID,API_TOKEN}`                                                                                          | Encrypt credentials, return only configured status, support test delivery and replace the transport after validation. Reuse [mail validation](../apps/plane/src/notifications/email.ts). |
| Security → Sessions     | `PLANE_CONSOLE_SESSION_{TTL_S,IDLE_TTL_S}`                                                                                                                                                                                   | Apply to new sessions. Make invalidation of existing sessions explicit.                                                                                                                  |
| Domains → Certificates  | `PLANE_CERT_RENEWAL_TAKEOVER_DAYS`, `PLANE_TLS_PROBE_{INTERVAL_MS,PENDING_MS,TIMEOUT_MS}`                                                                                                                                    | Reschedule probes and apply takeover on next renewal. Keep CA and DNS trust under operator control.                                                                                      |
| System → Monitoring     | `PLANE_HOST_METRICS`, `PLANE_R2_STATS_INTERVAL_MS`, `PLANE_TABLE_GROWTH_MS`, `PLANE_NOTIFICATIONS_{CHECK_MS,INTERVAL_MS}`                                                                                                    | Replace timers without duplicate jobs. Distinguish disabled collection from unavailable host mounts.                                                                                     |

## Coordinated migrations

| Console location             | Inputs to migrate                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Dependency                                                                                                                                                                                                                                                                                          |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Backups                      | `OPENFLARE_BACKUP_{SCHEDULE_HOURS,RETENTION_COUNT,RETENTION_DAYS}` → runner `BACKUP_*` equivalents                                                                                                                                                                                                                                                                                                                                                                     | Runner reads a versioned schedule on each poll. Preserve last successful backup. Rotate `OPENFLARE_BACKUP_AGE_RECIPIENTS` separately with recovery verification.                                                                                                                                    |
| Builds → Defaults and quotas | `PLANE_BUILD_{CPU,MEMORY_MB,DISK_MB,PIDS_LIMIT,TIMEOUT_MS,OUTPUT_LIMIT_BYTES,MAX_IMAGE_BYTES}`, `PLANE_{MAX_BUNDLE_BYTES,IMAGE_STORAGE_BYTES,CONTAINER_UPLOAD_MAX_BYTES,CONTAINER_UPLOAD_STORAGE_BYTES,CONTAINER_UPLOAD_TTL_MS,CONTAINER_UPLOAD_DETECTION_MAX_CONCURRENT,CONTAINER_UPLOAD_DETECTION_MAX_CONCURRENT_PER_PRINCIPAL,CONTAINER_UPLOAD_DETECTION_MAX_CONCURRENT_PER_TEAM,CONTAINER_UPLOAD_DETECTION_TIMEOUT_MS}`, `BUILD_REGISTRY_TEAM_STORAGE_QUOTA_BYTES` | Snapshot policy on each new job or upload. Keep runner, registry and host ceilings authoritative.                                                                                                                                                                                                   |
| Builds → Features            | `PLANE_IMAGE_BUILDS`, `BUILD_CACHE_MODE`, `GIT_RUNNER_{COMMIT_STATUS,VERIFY_PROBE}`, `GIT_BUILDER_{CPUS,MEMORY,PIDS_LIMIT,TIMEOUT_MS,OUTPUT_LIMIT_BYTES,WORKSPACE_LIMIT_BYTES,WORKSPACE_LIMIT_ENTRIES}`                                                                                                                                                                                                                                                                | Check installed registry, credentials, runner and cache before enabling. Pass defaults to the runner per job. Keep isolation and egress enforcement outside tenant control.                                                                                                                         |
| Security → MCP               | `PLANE_MCP_{ENABLED,ALLOWED_ORIGINS,ACCESS_TOKEN_TTL_S,REFRESH_TOKEN_TTL_S,RATE_LIMIT_WINDOW_MS,RATE_LIMIT,REGISTER_RATE_LIMIT,REGISTER_GLOBAL_RATE_LIMIT,MAX_REGISTERED_CLIENTS,CLIENT_REGISTRATION_TTL_S,AUTHORIZE_RATE_LIMIT,TOKEN_RATE_LIMIT,REVOKE_RATE_LIMIT,SANDBOX_MAX_CONCURRENT,SANDBOX_MAX_CONCURRENT_PER_PRINCIPAL}`                                                                                                                                       | Gate existing routes at request time, validate origins, update limiters across replicas and define token revocation. Keep public URL and proxy trust tied to ingress. The registration global budget, row cap and unused-registration TTL are hard safety limits and stay deployment configuration. |
| Updates → Advisories         | `OPENFLARE_ADVISORY_FEED_ENABLED`, `PLANE_ADVISORY_FEED_ENABLED`, `OPENFLARE_ADVISORY_REFRESH_MS`, `PLANE_ADVISORY_REFRESH_MS`, `OPENFLARE_UPDATE_CHANNEL`                                                                                                                                                                                                                                                                                                             | Merge aliases using [existing precedence](../apps/plane/src/advisories.ts). Coordinate plane and updater. Keep trust keys and release verification pinned.                                                                                                                                          |
| Integrations                 | `PLANE_ERROR_EXPORT_URL`, `PLANE_GIT_CATALOG_URL`, `PLANE_GITHUB_WEBHOOK_URL`, `OPENFLARE_GITHUB_APP_ID`, `PLANE_DOMAIN_CONNECT_{PROVIDER_ID,SERVICE_ID,KEY_NAME,REDIRECT_URI,SYNC_PUB_KEY_DOMAIN}`                                                                                                                                                                                                                                                                    | Validate destinations, authorize changes separately, test connectivity, rotate associated keys via secret storage. Never return embedded credentials.                                                                                                                                               |
| Domains and TCP pools        | `WORKERS_DOMAIN`, `PLANE_DEFAULT_WORKER_DOMAIN`, `PLANE_PREVIEW_DOMAIN`, `PLANE_RESERVED_WORKER_LABELS`, `OF_STANDALONE_PUBLIC_TCP_{ADDRESS,PORTS}`, `OF_TCP_INGRESS_PORTS`                                                                                                                                                                                                                                                                                            | Show effective value per cell. Require DNS, certificate, port-conflict and active allocation checks before orchestrated changes. A database write alone cannot reconfigure listeners.                                                                                                               |

## Keep in deployment configuration

- Boot and recovery credentials, signing and encryption roots, token files,
  database DSNs, S3 keys, CA files and secret mounts. Examples include
  `PLANE_ADMIN_TOKEN`, `PLANE_SECRETS_KEY`, `PLANE_SIGNING_SECRET` and `DATABASE_URL`.
- Network topology, bind addresses, proxies, Docker sockets, UID/GID,
  image digests, registry trust, storage paths and runtime isolation.
  This includes the git builder egress boundary (`GIT_BUILDER_EGRESS`,
  `GIT_RUNNER_DNS_SERVERS`, `GIT_RUNNER_DENY_CIDRS` and
  `GIT_RUNNER_NETWORK_IMAGE`); changing it requires recreating the runner
  container and must never become tenant-controlled live policy.
  Keep insecure development overrides and unsigned release flags out of the UI.
- Database pool and migration parameters, worker leases, heartbeats,
  sweep budgets, queue bounds, shutdown grace and process memory ceilings.
  This includes `PLANE_LOG_EXPORT_SWEEP_INTERVAL_MS` (read when the plane
  delivery loop starts) and the insecure development-only
  `PLANE_LOG_EXPORT_ALLOW_HTTP` override; changing either requires a plane
  restart or container recreation and neither is live tenant policy.
  Show sanitized diagnostics where useful. Avoid generic environment editors.
  Backup child-process wedge bounds (`OPENFLARE_BACKUP_{PG_DUMP,ARCHIVE}_TIMEOUT_MS`),
  the pg_dump fast-fail budgets (`OPENFLARE_BACKUP_PG_{CONNECT,LOCK}_TIMEOUT_MS`) and
  the whole-job master bound (`OPENFLARE_BACKUP_JOB_TIMEOUT_MS`)
  are in the same class: they are read when the runner process starts, so changing
  them requires recreating the runner container; they are not live console policy.
  Per-service container resource limits (`OPENFLARE_<SERVICE>_{CPUS,MEMORY,PIDS_LIMIT}`)
  are deployment safety ceilings; changing them requires recreating the affected service.
- The plane object store (`PLANE_OBJECT_STORE` and
  `PLANE_OBJECT_STORE_S3_*`) is read when the plane starts. Changing it
  moves where every replica reads and writes bytes, so it needs a restart of
  every plane together with a copy of the existing objects; it is not live
  console policy.
- Code constants such as `PLANE_TEAM_ASSET_QUOTA` and `PLANE_ASSET_FILES_MAX`
  are not environment variables. Review separately if product limits change.

## Rollout checks

Import existing effective settings once on upgrade. Persist only validated
typed values. Use a version check on writes, redact audit diffs, and refresh
all replicas. For runners expose desired and applied versions. A failed
apply must keep the prior working configuration. Test a second replica,
restart persistence, denied writes, rollback and secret redaction. An ordinary
feature setting should never require SSH or an operator-managed restart.
