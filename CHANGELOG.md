## Unreleased

### Added

- Browser Run control-plane support: cell capability inventory, immutable
  singleton `BROWSER` binding management, a per-team system runner, and
  authenticated `content`/`screenshot`/`pdf` quick actions over the pinned
  runtime `BROWSER_RUN` bridge. Adds `browser-run` API-key scopes and a
  capability-gated console page.

### Security

- Meter ingest checks worker ownership: a usage entry is kept only when the
  reporting cell owned the worker during the batch window. Ownership comes
  from the new append-only `plane_worker_placements` table, maintained by
  triggers on `plane_workers` and kept after a worker is deleted, so late
  usage for deleted or moved workers stays with the cell that ran it. The
  batch response adds `accepted` and `rejected` counts. Existing workers are
  backfilled on schema apply; late batches for workers deleted before the
  upgrade are dropped.
- Browser quick-action tokens are encrypted secrets, never plaintext vars or
  API-response payloads; terminal-op acknowledgement strips the token from the
  durable op payload. Quick-action execution has a dedicated
  `browser-run:write` authorization boundary and is not accepted through the
  generic cell-op submission route.
- The unauthenticated browser session probe from the orphaned prototype was
  not carried forward because it would expose browser-session control on a
  public Worker hostname.

# Changelog

## 2026-12-05 — unreleased: metrics move to a SQLite store

- Control-plane metrics (worker, tenant, cell, resource, host and container samples) are now kept in a SQLite store (`node:sqlite`, no new dependency) under `PLANE_METRICS_DIR` instead of Postgres. Reads are served from three tiers chosen by query span: raw up to 48h, 5-minute rollups up to 30d, 1-hour rollups beyond. Missing points come back as `null`, never as 0, and series beyond a bucket's cap fold into the entity label value `_overflow`. Existing API response shapes and console pages are unchanged. Postgres keeps only billing CPU (`plane_team_cpu_usage`) and alert state (`plane_metric_alerts`).
- The all-in-one compose gains a `plane-metrics` volume mounted at `/var/lib/openflare/plane-metrics`. It is **not part of the backup set**: the data is derived, high-churn telemetry that refills from fresh cell reports after a restore, so backup-runner does not mount it.
- `PLANE_METRICS_RETENTION_DAYS` is deprecated and has no effect; the plane logs a warning at startup when it is set. Retention is now per bucket (see below). History previously in `plane_cell_metrics` and `plane_resource_history` is not migrated and not read any more; those tables are kept in the schema for this release but are no longer written or read. Billing CPU history is backfilled into `plane_team_cpu_usage` once on upgrade.
- New: the plane can sample its own host (`node=plane`, every 60s), cell reports may carry optional `host` and `containers` sections, and built-in metric alerts (disk, memory, silent cell, container memory) surface in the console. New console Hosts page and per-container metrics page; new `GET /api/v1/metrics/host` (master admin token only) and `GET /api/v1/metrics/alerts`. The report schema additions are all optional, so `OPENFLARE_CONTRACT_REV` is unchanged and older cells keep reporting.
- New plane environment variables:
  - `PLANE_METRICS_DIR` — store directory (all-in-one: `/var/lib/openflare/plane-metrics`).
  - `PLANE_METRICS_MAINTAIN_MS` — rollup/retention/vacuum interval, default `300000` (minimum 1000).
  - `PLANE_METRICS_<BUCKET>_RAW_HOURS`, `_5M_DAYS`, `_1H_DAYS`, `_MAX_SERIES`, `_MAX_BYTES` — per-bucket retention and caps; `<BUCKET>` is one of `WORKER`, `TENANT`, `CELL`, `RESOURCE`, `HOST`, `CONTAINER`. Defaults: raw 48h, 5m 30d, 1h 365d; max series 200000 for `WORKER`, 50000 for the others.
  - `PLANE_HOST_METRICS` — `on` or `off`; all-in-one compose defaults to `off`.
  - `PLANE_ALERT_DISK_RATIO` (default `0.9`), `PLANE_ALERT_DISK_FOR_MS` (`600000`), `PLANE_ALERT_MEM_RATIO` (free-memory ratio, `0.1`), `PLANE_ALERT_MEM_FOR_MS` (`600000`), `PLANE_ALERT_CELL_SILENT_PERIODS` (`3`), `PLANE_ALERT_CONTAINER_MEM_RATIO` (`0.95`), `PLANE_ALERT_CONTAINER_MEM_FOR_MS` (`300000`). A `_FOR_MS` alert fires when every minute of the window held a breaching sample (worst sample per minute, so a dip inside a minute counts). Resolved alerts are deleted 30 days after they resolve.

## 2026-12-05 — unreleased: `of login` approval links are single-use

- `POST /api/v1/cli-auth/approve` now approves a PKCE challenge at most once. Reopening the console `/cli-auth` link after approving (or denying and retrying the same link) returns 409 `VRT_CLI_AUTH_USED` ("This login link was already approved. Run `of login` again to sign in."), so the page can no longer mint a second code. Spent challenges are kept for 7 days after their code expires, then pruned. Each `of login --browser` run brings a fresh challenge, so normal logins are unaffected.

## 2026-12-05 — unreleased: Analytics Engine object store wired in the shipped deploy configs

- The k8s base/example and all-in-one `vrt-host.toml` now carry an fs `[placement]` (`/data/objstore`), so AE parquet syncs off the spool (`ae/` prefix) and DO placement runs through the manifest store (`do/` prefix; existing installs start at epoch 1). It stays single-copy, so `allowLocalDurability` is unchanged; deployable overlays still switch to `backend = "s3"`.
- `cell-controller.toml` gains a matching `[objstore]` (fs root `/host-data/objstore`, the same directory through a new read-only mount of vrt-host's data volume), so `POST /api/v1/cells/:cellId/analytics/query` ops execute instead of staying PENDING.
- `vrt-k8s-check` adds an AE lockstep rule: an object-store `[placement]` without `[objstore]` (or the reverse), a backend mismatch, s3 endpoint/region/bucket/prefix drift, non-pinned controller credential files, or fs roots that resolve to different volume paths fail the render. Deployable s3 overlays must add the matching `[objstore]`.

## 2026-12-05 — unreleased: contract pin carries standalone containers

- Contract pin `OPENFLARE_CONTRACT_REV` advances to `f1f3855` (OpenFlare #272, #271, #273, #276). Cell images built from the pin now carry the standalone-containers protocol: signed `compute.desired` tenant `networks`/`standaloneContainers`, top-level `containerDeletions`, and the `standaloneContainers` ACK capability bit. They also carry `vrt-container-runner` (shipped in the `openflare-container-agent` image with its firewall tools), vrt-host container routes, and `containerService` bindings. Cells installed with `--enable-standalone-containers` now advertise the capability, so the plane's standalone container API is no longer gated with 409 `standalone_containers_unsupported` on them.

## 2026-12-04 — unreleased: scoped API-key introspection at /api/v1/identity

- `GET /api/v1/identity` now introspects scoped API keys instead of refusing them: an authenticated `ofk_` caller receives its own key row minus the hash — `id`, `label`, `scopes`, `createdAt`, `expiresAt`, `lastUsedAt` — however narrow the key's scopes, because read-only self-knowledge widens nothing. Every response now also carries `authType` (`master`/`member`/`api-key`) alongside the existing `login` display identity; keys render as the composite `api-key:<label>`, which cannot collide with `admin` or a member login, so older clients reading only `login` keep reporting a truthful identity and never mistake a key for the master token. The response never contains secret material or another key's metadata, revoked/expired keys keep the exact pre-change 401 semantics, key management (`/api/v1/api-keys*`) remains master-only, and `/api/v1/identity/workers` stays member-grant surface (keys broad enough to pass its `workers:read` classification read honestly empty lists). This unblocks `of whoami` reporting key label/scopes/expiry (openflare-control#215).

## 2026-12-04 — unreleased: op-aware API-key authorization, upgrade release notes

- Scoped API keys now classify asynchronous resource operations by the stored operation kind rather than by the HTTP method: KV/R2/Workflow read-kind operations can be submitted with the matching `:read` scope, while mutating kinds still require `:write`. D1 SQL execution and queue data operations remain write-scoped because their read/write effect cannot be represented safely as a read-only op kind.
- Unified op polling (`GET /api/v1/cells/{cell}/ops/{op}`) is authorized from the originating op row's resource and kind. `cells:read` is no longer an implicit readback scope for resource results; wildcard keys and the master token keep their existing broad behavior. Raw op-history endpoints filter rows by the same rule so they cannot bypass unified polling.
- The management API documentation now records the full operation/scope matrix, including conservative D1/queue classification, same-cell/creator-independent polling semantics, and fail-closed handling for unknown op kinds.
- Upgrade checks now prefetch target-release changelog sections through the updater, and the confirmation dialog lists every target-train version in the upgrade interval in a fixed-height scrollable region; notes-fetch failures degrade to the bare version without blocking the upgrade. Active platform-upgrade and edge-mode jobs also show an explicit spinner during their expected interruption window.

## 2026-12-04 — 0.9.0: OAuth-protected MCP meta-tools, age-encrypted backups

- The control plane gains an **OAuth-protected MCP endpoint** exposing exactly two meta-tools, `search` and `execute`. `search` queries a catalog generated from the live management API routes plus `docs/management-api.md`; `execute` runs model-written JavaScript in a QuickJS sandbox with no network, filesystem, process, or ambient host access, invoking the management API in-process through a tightly constrained bridge. OAuth grants delegate to existing management credentials — admin token, API keys, member credentials, worker tokens — whose scopes stay the authorization authority and whose liveness is re-checked on every MCP token use. See the MCP subsection below and `docs/mcp.md`.
- Backup artifacts can now be **encrypted at rest with age** (`--backup-age-recipients` / `BACKUP_AGE_RECIPIENTS`): the tar stream is piped through age so plaintext never touches disk, recipients hold only public keys (an identity pasted by mistake is rejected loudly), plaintext staging is mode-0700 and swept at startup, `restore.sh` decrypts through host age or a pinned alpine container, and the console shows a red alert when the newest backup of an encrypted deployment is unencrypted.
- Console dialogs are consolidated into a single `UiDialog` implementation — 37 handwritten modal shells across 23 files replaced by one accessible primitive (teleport, backdrop, click-outside, role, aria-modal, width). Browser e2e coverage closes the audited gaps: queues HTTP pull consumers, edge-mode switching, hyperdrive detail operations, container multi-owner conflicts, settings channel switching. The new coverage caught a real bug: an edge-mode switch used to toast "platform updated" and arm the upgrade celebration although nothing was upgraded — fixed.
- The runtime contract pin advances to a cell runtime with the cron manual-run executor and libpq `sslmode`/`sslrootcert` render support announced in 0.8.5.

### MCP meta-tools (`search` + `execute`)

AI agents that operate an OpenFlare deployment authenticate to
`POST /mcp` with an OAuth access token. The authorization server implements
authorization-code flow with mandatory PKCE S256, dynamic client registration,
client ID metadata documents, resource/audience binding, refresh-token
rotation with reuse-family revocation, token revocation, and RFC 6750/9728
challenges. Replay and race edges are closed: authorization-code replay
revokes every grant minted from that code including rotated descendants,
concurrent refresh rotation has exactly one winner and treats the loser as
reuse evidence, and revocation is bound to the issuing client.

`execute` never exposes credentials to model-written code: the bridge injects
the delegated bearer server-side, constrains paths to `/api/v1/`, caps
request count, body and response sizes, and strips `set-cookie` headers. The
sandbox enforces a 64 KiB code limit, a 32 MiB memory ceiling and a hard
wall-clock deadline; host-side bridge operations are capped independently.
The transport is intentionally stateless JSON-response Streamable HTTP.

### age-encrypted backups

Operators who off-site their backup artifacts can encrypt them to one or more
age recipients at install time or later. The data key never exists on the
host: `BACKUP_AGE_RECIPIENTS` accepts only `age1…` public keys, and an
identity file pasted by mistake fails validation instead of silently
encrypting to a key the host could decrypt. Encryption streams — `tar` pipes
into `age` inside the backup-runner — so plaintext artifacts never hit disk,
and the `.work-<job>` staging directory (mode 0700) is swept at startup
rather than trusting last run's cleanup. `restore.sh` decrypts through the
host `age` binary when present or a digest-pinned alpine container otherwise.
The console backup card shows a red alert when the newest artifact of an
encrypted deployment is plaintext, which is the detectable signature of a
partially failed encryption rollout.

## 2026-12-04 — 0.8.5: R2/Hyperdrive operations, opt-in Containers, installer hardening

- R2 bucket detail pages now expose **Public access** and **Delete/Detach** actions. When a bucket has public hostnames attached, the object viewer shows the complete object URL for each hostname, copyable or openable in a new window, with object-key segments escaped correctly.
- Hyperdrive configs can now be edited as one complete connection URL; origin and credentials rotate together without exposing the stored password. The detail page can also deploy a starter Worker with the Hyperdrive binding already attached. libpq `sslmode`/`sslrootcert` connection parameters are preserved and rendered instead of silently dropped.
- The all-in-one installation gains opt-in Containers support (`--enable-containers`): an isolated container-agent supervisor, digest-pinned egress interceptor, fail-closed host preflights, updater/reconcile integration, and a downgrade guard when the feature is enabled.
- Installer and updater hardening closes secret-exposure and dry-run mutation holes, repeat-install/concurrency preflight gaps, compose healthcheck gaps, and Containers downgrade/reconcile edge cases.
- Updates remain stable-only by default; operators can explicitly opt into the rc update channel from Console Settings. Channel switching is durable, confirmed, blocked during active rollout/edge jobs, and never silently mixes stable and rc tracks.
- Worker cron triggers gain an explicit **Run now** path that honestly reports queued, executed, failed, or expired manual runs without consuming automatic-schedule idempotency slots.
- Console polish and correctness: unified dialog layout, no underlined teleported menus, tidier deploy dialogs, collapsible job errors, compact number formatting, skeleton loading states, and consistent component layout primitives.
- Plane/deployment correctness: D1 migration listing now follows application order, and template deploys are refused up front when the target cell does not advertise the required capability.
- CI/e2e coverage expands across backups, queues, cron, websocket roundtrips, TLS-edge issuance, prebuilt-image installs, Containers, and browser-driven console workflows.
- Backup download, browser CLI login, and the runtime contract pin advance documented in the subsections below also ship in this train.

### Hyperdrive honors libpq `sslmode`/`sslrootcert` connection parameters

Provider-issued Postgres connection strings often end in `?sslmode=require`
or `verify-full`. Hyperdrive origins now accept the two libpq parameters the
runtime implements: exact `sslmode` values and percent-encoded PEM content in
`sslrootcert`. Both thread verbatim into cell render-inputs; origins without
them render exactly as before. Unsupported, duplicated, or malformed query
parameters are rejected at creation instead of being silently dropped. Using
`sslmode` end-to-end requires a cell runtime with the libpq implementation;
older runtimes fail closed only for configs that opt into those parameters.

### Worker cron "Run now" (manual trigger)

The Cron tab of a Worker gains a per-trigger **Run now** action plus a form
that test-fires `scheduled()` once with an arbitrary expression — Cloudflare's
test-scheduled analogue for production triggers. The plane endpoint
`POST .../workers/{name}/cron/run` validates the selector against the active
version and enqueues a `CRON_RUN` cell op with a 10-minute expiry (a "run now"
must never fire retroactively). A manual run never consumes or is shadowed by
the automatic schedule's idempotency slot. The console polls the op and
reports exactly what happened — executed with its outcome, the cell-reported
failure, expiry, or still queued — instead of pretending success. Executing
the op requires a cell-side executor in the openflare runtime (documented in
docs/management-api.md); until a runtime image ships it, manual runs report
their queued/failed state honestly and never fire.

### fix: backup download in the all-in-one deployment

The plane container now mounts `backup-data` read-only at `PLANE_BACKUP_DIR`
(`/backups-ro`). Before this, the plane had the env var but not the volume, so
every console "download" link returned 409 `VRT_BACKUP_FILE_MISSING`. Existing
installs pick it up on the next `docker compose up -d`.

### `of login` through the console origin

The plane's management API stays on loopback, so a remote `of` could not
complete browser login. The console now passes three CLI paths through
without its own credential: `GET /healthz` (the CLI preflight), `POST
/api/v1/cli-auth/exchange` (PKCE-verified on the plane; any caller
authorization is stripped), and `Bearer ofk_…` API-key requests to
`/api/v1/*` (validated, expired and revoked keys rejected by the plane). This
also lets keys from the API Keys page be used against the console origin.
`of login --browser --console-url https://<console> --url https://<console>`
now works end to end.

### browser login for the `of` CLI

`of login --browser` signs in through the console (loopback + PKCE, like
`wrangler login`). New plane routes `POST /api/v1/cli-auth/approve` (master
token only) and `POST /api/v1/cli-auth/exchange` (unauthenticated, PKCE
verifier required); new console page `/cli-auth`. Issues a revocable `ofk_` key
(`*` scope, 90 days). New table `plane_cli_auth_codes`.

### contract pin advances to openflare 6eae2b4

`OPENFLARE_CONTRACT_REV` moves to `6eae2b4`, so runtime images built from it tag
scheduled() runs with `kind:"cron"` log records (the Cron events tab needs
them). Vendored desired-ack fixtures refreshed (adds the `queueHttpDlq` /
`queueHttpPull` capability bits).

## 2026-12-02 — 0.8.0-rc.3: one-click installation + git-push deployment (prerelease)

Prerelease for live verification. Stable-version update checks never offer
this train; it exists to prove the release supply chain and the installer on
real infrastructure before 0.8.0. rc.2 supersedes the never-published rc.1
whose image build failed on the pinned Rust toolchain (upstream bundler
dependencies now require rustc 1.97+). rc.3 additionally wires the workflow
rust_image input into the git-builder and git-runner image builds — the
Dockerfile ARG defaults were the effective pins and rc.2 still built with the
old toolchain; it also carries two installer fixes
exposed by the first live dry-run on Ubuntu 24.04 (locale-dependent input
validation, public-IP consensus arithmetic).

- `install.sh` one-click installer: exact-release checkout, Debian/Ubuntu
  Docker installation, Cloudflare DNS-01 wildcard ACME with preflighted CAA
  and propagation checks, atomic secret/config writes with an ownership
  contract (uid 1000 for plane-read files, root-only for the GitHub App key),
  an atomic hardlink install lock, an explicit compose wait state machine
  (one-shot init tasks must exit 0, long-running services must become
  healthy), disabled-feature container cleanup, and fail-closed edge
  post-checks that prove HTTPS routing, tenant wildcard certificates, API
  surface containment and unknown-host behavior before declaring success.
- git-push deployment: a GitHub App webhook ingress (exact-host exact-path
  POST-only at the edge), a trusted git-runner that verifies build artifacts
  with the artifact-capable `of` CLI pinned to an exact upstream merge commit
  (`scripts/release/openflare-cli-lock.env`; no latest/branch-head fallback),
  and isolated builder containers with no Docker socket, no credentials,
  read-only rootfs, internal-only egress by default, and bounded resources.
- plane hardening: mutation+publication atomicity with epoch fencing,
  asset pinning, D1 migration ledger with contiguous-prefix acknowledgment
  semantics, advisory-lock critical sections that reuse the lock-holding
  connection (no pool exhaustion deadlock), unified asset lock keys between
  upload/claim and retention, PG tenant cleanup on team/cell deletion, and
  order-sensitive migration dedup digests.
- The console gains a **Settings** page that checks GHCR for the newest
  complete stable release train and can start a confirmed one-click upgrade.
  Upgrade jobs poll through console restarts and show step/log progress.
- Adds the opt-in `openflare-updater` Compose sidecar. It is the only service
  with the Docker socket, is not published on a host port, and exposes only
  fixed status/check/start/job operations behind a server-side token; the
  console itself never mounts `/var/run/docker.sock`.
- Updates verify that the target tag exists on every release image, refuse
  dirty/non-release/source-build deployments, dump Postgres into the
  `updater-state` volume, check out the target release tag, pin
  `OPENFLARE_IMAGE_TAG`, preserve active Compose profiles, converge the core
  services, and only then refresh the updater sidecar itself.
- `scripts/all-in-one-setup.mjs --upgrade-env` adds the updater key to an
  existing `.env` without rotating the secrets that protect plane state.
- The release workflow publishes `openflare-updater` with the rest of the
  release train and writes OCI version/revision/contract metadata into the
  plane, console, updater and cell images.

## 2026-12-02 — unreleased: AE retention sweeper

- Contract pin `OPENFLARE_CONTRACT_REV` advances to `a107ad8` (OpenFlare
  #231 — hourly sweeper deletes `dt=YYYY-MM-DD` partitions strictly older
  than `retentionDays` (default 92) from both the pod-local tree and the
  object-store mirror; `dt=_invalid` and malformed partitions never
  auto-deleted; listing fails closed; `vrt_host_ae_retention_*` metrics).

## 2026-12-02 — unreleased: AE query hardening + concurrent execution

- Contract pin `OPENFLARE_CONTRACT_REV` advances to `06c495e` (OpenFlare
  #227 + #228 — per-query 128 MiB memory pool, unified plan/execute
  deadline, `vrt_cell_ae_query_*` outcome metrics, and spawn-and-continue
  execution so analytics queries never stall the serial cell-ops loop).

## 2026-12-02 — unreleased: Analytics Engine SQL query proxy

- `POST /api/v1/cells/:cell/analytics/query` enqueues `AE_QUERY` — validated
  `{teamId, dataset, sql}` (dataset `[A-Za-z0-9_]{1,256}`, sql ≤ 16 KiB) —
  plus `GET .../analytics/ops/:opId` and the filtered list for readback.
  Results arrive inline in the op outcome; clients normally long-poll the
  generic `/ops/:opId?waitMs=` endpoint.
- Contract pin `OPENFLARE_CONTRACT_REV` advances to `6305e04` (OpenFlare
  #222 + #223 — parquet object-store sync, cell-side DataFusion execution
  with structural tenant isolation, `of analytics query`).

## 2026-11-28 — unreleased: in-panel Docker all-in-one updates

- The console gains a **Settings** page that checks GHCR for the newest
  complete stable release train and can start a confirmed one-click upgrade.
  Upgrade jobs poll through console restarts and show step/log progress.
- Adds the opt-in `openflare-updater` Compose sidecar. It is the only service
  with the Docker socket, is not published on a host port, and exposes only
  fixed status/check/start/job operations behind a server-side token; the
  console itself never mounts `/var/run/docker.sock`.
- Updates verify that the target tag exists on every release image, refuse
  dirty/non-release/source-build deployments, dump Postgres into the
  `updater-state` volume, check out the target release tag, pin
  `OPENFLARE_IMAGE_TAG`, preserve active Compose profiles, converge the core
  services, and only then refresh the updater sidecar itself.
- `scripts/all-in-one-setup.mjs --upgrade-env` adds the updater key to an
  existing `.env` without rotating the secrets that protect plane state.
- The release workflow publishes `openflare-updater` with the rest of the
  release train and writes OCI version/revision/contract metadata into the
  plane, console, updater and cell images.

## 2026-11-27 — 0.7.4: prebuilt release images + one-command all-in-one

- The `Release images` workflow now triggers on `v*` tags (previously manual
  dispatch only), authenticates to ghcr (previously no login step at all),
  builds the cell images from the _pinned_ `OPENFLARE_CONTRACT_REV` instead of
  openflare main, and additionally publishes `openflare-plane` and
  `openflare-console` — six images per release, all under one tag.
- `docker-compose.all-in-one.yml` pulls the published image set by default
  (`OPENFLARE_REGISTRY`/`OPENFLARE_IMAGE_TAG` override); no openflare
  checkout, workerd fetch or Rust build is needed. Source builds move to the
  new `docker-compose.all-in-one.dev.yml` override, which CI exercises on
  every PR so the build path cannot rot.
- `scripts/all-in-one-setup.mjs` writes a `.env` with generated secrets
  (idempotent; `--force` to rotate) and `scripts/hello-all-in-one.mjs` proves
  the deployment end to end — team, worker, bundle, deploy, publish, cell
  ack and a real ingress invocation — using only Docker on the host (the
  proof itself, `apps/plane/src/hello.ts`, ships inside the plane image).
- The e2e compose invocations honor `COMPOSE_FILE` (colon-separated, the
  docker compose convention), which is how CI layers the dev override.
- plane/console Dockerfiles pin `node:22-bookworm-slim` by digest, matching
  the cell-image pinning discipline.

## 2026-11-27 — 0.7.3: Workers Cache enablement through the deploy path

- Version creation accepts a `cache` object (`enabled`, `crossVersionCache`,
  optional `key.includeQuery`/`excludeQuery` — names 1..256 chars, at most 64)
  on both `POST /versions` and `POST /deploy`; it joins the runtime-config
  fingerprint, round-trips through the version row into the cell view, and
  `computeDesired` emits the `cache` worker field (omitted unless enabled, so
  cache-off snapshots stay byte-identical for old cells).
- New `cache` cell capability bit + `cacheDeclared` deploy gate: a pre-cache
  cell rejects the unknown worker field via `deny_unknown_fields`, which would
  stall the whole publication — the plane therefore fails closed with
  `409 VRT_CELL_CAPABILITY_MISSING` when a cache-enabled version targets a
  cell that does not claim the bit (claimed unconditionally by openflare
  #172's generation).
- The version-readback response now carries the active version's `cache`.

## 2026-11-27 — 0.7.2: `cachePurge` capability bit + cache-purge op endpoint

- Adds the `cachePurge` cell capability bit: a cell reports it when its
  controller is wired with `[cache_purge]` (openflare #170), proving it can
  fan CACHE_PURGE ops out to every pod's loopback purge endpoint. Accepted in
  ACKs so an older control plane never rejects a newer cell; required only
  when a purge is actually enqueued.
- The plane gains `POST /api/v1/cells/:cellId/teams/:teamId/cache/purge` —
  exactly one of `workerName` / `tags` / `pathPrefix` / `all`, validated with
  the vrt-host wire rules; `tenantId` is server-injected from the verified
  team and the worker wire id is derived server-side. The op is minted only
  when the cell reports `cachePurge` (409 otherwise — an op nothing can ack
  would sit PENDING until expiry).

## 2026-11-27 — 0.7.1: `quotasOutboundConnections` capability sub-bit

- Adds the `quotasOutboundConnections` cell capability bit (a sub-bit of
  `quotas`): the pinned workerd fork accepts `limits.outboundConnections`
  (`@24`) only once the bit is reported.
- `VrtCapabilityNeeds` gains `quotaDeviation` / `quotaOutboundDeviation`;
  `requiredCapabilities` requires `quotas` for the former and
  `quotasOutboundConnections` for the latter. `nonDefaultQuotaCount` remains
  supported for existing callers.

## 2026-11-27 — 0.7.0: Workers Cache wire (`workers[].cache`)

- `compute.desired` emits `workers[].cache = {enabled, crossVersionCache, key?}`
  only when the serving version enables it; absent/disabled snapshots stay
  byte-identical (old cells use `deny_unknown_fields`, so cells upgrade first).
- The port gains `VrtCellWorkerView.cache` (`VrtCacheDesired` /
  `VrtCacheKeyDesired`) plus `cacheEnabled` / `crossVersionCache` on
  `VrtStoreVersion` and `VrtCreateVersionInput`.
- `key.includeQuery` / `excludeQuery` are sorted + deduped and empty lists are
  omitted (Rust `skip_serializing_if` parity); a malformed list fails closed by
  excluding that worker from the publication.
- Contract pin `OPENFLARE_CONTRACT_REV` advances to `58535a3` (OpenFlare #169 —
  ingress cache core, single-flight, Range, stale, metrics, purge endpoint).

## 2026-11-26 — 0.6.0: Cloudflare cron day modifiers + weekday numbering

- `validVrtCronExpression` now mirrors the runtime's Cloudflare cron extensions
  (openflare #30): day-of-month accepts bare `L` (last day), `LW` (last
  weekday) and `nW` (nearest weekday to day n, 1–31, case-insensitive);
  day-of-week accepts `xL` (last x-weekday) and `x#n` (nth x-weekday, n 1–5),
  where x is a day name or 1–7.
- Day-of-week numbering is Cloudflare's 1=Sunday..7=Saturday (openflare #11):
  numeric `0` is no longer accepted, and mixed name/numeric ranges order on the
  internal 0-based scale, so `2-MON` (the same day) is a valid range while
  `7-5` is rejected. Previously accepted expressions using numeric `0` in the
  day-of-week position now fail closed — they never meant anything coherent on
  Cloudflare, where `0` is not a valid weekday.
- Contract pin `OPENFLARE_CONTRACT_REV` advances to `2b8996c` (OpenFlare main —
  browser bindings, D1 auto-failover, reference conformance tooling).

## 2026-11-26 — 0.5.0: BROWSER binding type + browser capability bit (#83)

- `VrtBindingType` gains `BROWSER`; computeDesired validates the sentinel
  `resourceId: 'browser'` and emits a name-only wire variant (`{type:"browser",
name}`) matching Rust's `deny_unknown_fields` BrowserBinding.
- Capability key `browser` gates deploys: a cell that has not reported the bit
  fails with `missingCapabilities` instead of receiving a wire variant it
  cannot render.
- Contract pin `OPENFLARE_CONTRACT_REV` is `6c197c7` (OpenFlare #161 — the
  browser binding over the vendored kitesurf engine).

## 2026-11-26 — 0.4.0: cryptographic revision-fence proofs (#63)

- The ack now accepts an optional `fenceProof`
  (`{revision, payloadDigest, envelopeDigest, attestation}`). The plane verifies
  a domain-separated Ed25519 attestation and only then raises the revision floor
  past `VRT_FENCE_RAISE_MAX_DELTA`. This closes forgery/grinding and the
  restored-backup deadlock; old cells keep the bounded path.
- `GET /vrt/desired` also serves `x-vrt-fence-attestation` /
  `x-vrt-fence-revision` (derived from the stored envelope; the signed envelope
  and digest are unchanged) for the cell to persist and echo.
- New exports: `signFenceAttestation`, `verifyFenceAttestation`,
  `fenceAttestationForEnvelope`, `vrtFenceProofSchema`; diagnostics counters
  `fenceProofAccepted` / `fenceProofRejected` / `fenceRaiseRejected`.
- Design + threat model: `docs/fence-proof.md`.

## 2026-11-26 — 0.3.4: re-pin to OpenFlare `cea473ca`

- Bumped `OPENFLARE_CONTRACT_REV` to `cea473ca` (meter `_overflow` hardening +
  `docs/metering.md`; no wire-fixture change — all three vendored fixtures were
  already identical).
- No API change.

## 2026-11-26 — 0.3.3: prod-safe `prepare` + re-pin to OpenFlare `18017bc`

- Moved `typescript` and `@types/node` from `devDependencies` to `dependencies`.
  The package ships only `dist` and builds it in `prepare`; consumers that
  install it from git with production-only semantics (`pnpm deploy --prod`,
  Docker builds) skip devDependencies, so `prepare` failed with
  `tsc: not found`. Making the build toolchain a production dependency keeps
  git installs working without a consumer-side workaround.
- Re-pinned `OPENFLARE_CONTRACT_REV` to `18017bc` (worker usage metering in the
  runtime; no wire-fixture change — all three vendored fixtures were already
  identical).
- Backfilled this changelog for the `e805c4e` re-pin (#80), which had been
  missing.

## 2026-11-25 — re-pin the wire contract to OpenFlare `4a18cd1`

- Bumped `OPENFLARE_CONTRACT_REV` from `5ebe1e0` to `4a18cd1` (configurable
  alarm wake grace + `source` label on wake latency; standalone vmalert /
  Alertmanager wiring; no wire-format change).
- No wire fixture changed: `desired-ack-partial`,
  `desired-ack-tenant-failures` and `cell-report` are identical at the new
  revision.

## 2026-11-23 — re-pin the wire contract to OpenFlare `450bdb6`

- Bumped `OPENFLARE_CONTRACT_REV` from `9c1ee3c` to `450bdb6` (workerd pin
  `vrt-20261123-323dc39`, per-process Hyperdrive session pools, signed preview
  access tokens).
- No wire fixture changed: `desired-ack-partial`, `desired-ack-tenant-failures`
  and `cell-report` are identical between the two revisions, so the vendored
  copies and the derived capability schema stayed as they were.
- No schema or test change was needed: the drift gate reports a clean contract
  at `450bdb6`.

## 2026-11-22 — re-pin the wire contract to OpenFlare `5751f90`

- Bumped `OPENFLARE_CONTRACT_REV` from `99a834b` to `5751f90` (versioned
  preview URLs, the `vrt` → `of` CLI rename and version-metadata projection).
- No wire fixture changed: the cell's `AckReport` / `AckCapabilities` and
  `CellReport` are byte-identical between the two revisions, so the vendored
  `desired-ack-*` and `cell-report` fixtures and the derived capability schema
  stayed as they were.
- The desired snapshot gained one strictly optional field, `workers[].preview`
  (`PreviewDesired { workerId, versionId }`, plus the `MAX_PREVIEWS_PER_WORKER`
  bound). Version previews are not implemented in the plane yet, so it is left
  unemitted; `versionMetadata` remains the recognized-but-not-required bit for
  the `activeVersion` `tag`/`createdAt` projection (also unemitted).

## 2026-11-22 — sync the wire contract to OpenFlare main

- Re-pinned `OPENFLARE_CONTRACT_REV` to OpenFlare `99a834b` and refreshed the
  vendored `desired-ack-*` fixtures (runtime merged quotas, service props,
  queue delivery delay, secrets store, version metadata, k2, email, images,
  vectorize, tail consumers and more).
- Accepted the new ACK capability bits `secretsStore` and `versionMetadata` in
  the strict (derived) capability schema. The plane does not emit either wire
  field yet, so both are recognized-but-not-required; without this a healthy
  cell reporting them would have had its whole ACK rejected.
- `scripts/check-openflare-contract.mjs --write` now reformats the copied
  fixtures with Prettier, so a sync no longer trips `pnpm format:check`.
- Drift guards: the control contract test discovers every vendored
  `desired-ack-*.json` from disk and validates it, and the plane validates the
  vendored `cell-report.json` against the ingest schema without a database.

## 2026-11-22 — full-stack execution e2e

- Added the runtime bundle format (`buildRuntimeBundle` /
  `verifyRuntimeBundle`): the object key is sha256(canonical manifest) and the
  inner stored-document digest is re-derived. `PUT /bundles/{digest}` accepts
  it (legacy raw fixture bytes remain accepted for control-plane-only tests);
  `DirBundleStore` stores by the key digest, not sha256(body).
- Added `scripts/e2e-fullstack.mjs` and the `e2e-fullstack` CI job: management
  API → real cell-controller → real vrt-host → pinned workerd → ingress, v1
  response, redeploy v2, v2 response.
- Runtime fix (openflare#77): control-event socket names accept
  `sock-<teamId>:<workerName>` (colon) and the 256-byte bound, otherwise a real
  cell rejected the listen event as `control`/circuit-open.

## 2026-11-22 — worker deploy lifecycle

- Added `POST /cells/{cell}/teams/{team}/workers/{name}/deploy`: create a
  version, optionally activate and publish in one call.
- Version creation now fails closed unless the content-addressed bundle was
  uploaded (`409 VRT_BUNDLE_NOT_UPLOADED`) and the claimed `bundleBytes`
  matches (`409 VRT_BUNDLE_SIZE_MISMATCH`).
- `SUSPENDED`/`DELETED` worker status is honored by `compute.desired` (only
  `ACTIVE` workers are published); the metadata change takes effect on the
  next `POST /publish`.
- `DirBundleStore.has` is a stat probe instead of reading the whole bundle.
- Added a worker lifecycle e2e: upload → deploy/publish → suspend → activate
  → delete, plus missing-bundle and size-mismatch edges.

## 2026-11-22 — runtime metrics/report collection

- Added the cell report wire contract (`fixtures/vrt-wire/cell-report.json`)
  and ingest endpoint `POST /api/internal/clusters/{cell}/vrt/metrics`.
- Metrics now come from the runtime: request/error/latency/CPU/cold-start
  deltas (logs remain a fallback before the first report).
- D1 size/tables/pages, queue backlog/visible/in-flight/delayed/DLQ,
  Workflow/DO instance ids/storage are real.
- Workflow/DO instance listings replaced the typed 501s.
- R2 object/size stats are fetched on demand with a read-only `R2_STATS`
  cell op (cached; `waitMs` requests a refresh).
- Per-worker CPU/cold starts, queue `delivered`, workflow per-state counters
  and DO active instances remain `null` with explicit notes.
- Added `PLANE_METRICS_RETENTION_DAYS` (14) and metrics pruning.
- Console: live worker latency, D1 size/tables, R2 objects/size, queue
  backlog, workflow/DO instance pages; `/kit/api` marks true gaps `PARTIAL`.
- Hardening: report ingest is idempotent per `(cell, sampledAt)`; an
  out-of-order report cannot regress the resource snapshot; R2 stats support
  `refresh=1` and coalesce concurrent scans; expired PENDING ops are reclaimed;
  worker metrics arrive as one `workers[]` breakdown; `coldStarts` counts
  scale-to-zero wakes while generation `launches` are separate.
- Security: the console proxy now serves only `/api/v1/`; the internal cell
  channel (`/api/internal/...`) is never browser-reachable, and encoded/path
  traversal targets are rejected before proxying.
- Tests: report ingest/stats/instances e2e, fixture contract, retention.

## 2026-11-22 — retention configuration

- Added deployment retention knobs: `PLANE_LOG_RETENTION_DAYS` (7),
  `PLANE_OPS_RETENTION_DAYS` (30), `PLANE_PUBLICATION_KEEP` (20) and
  `PLANE_RETENTION_SWEEP_MS` (6h, 0 disables).
- The plane runs a background sweep; `maintain.ts` and
  `POST /api/v1/maintenance/prune` accept per-run overrides.
- Logs and terminal D1/cell ops (the stats sources) are pruned; pending ops are
  never deleted. Indexes added for the cutoff scans.
- Tests: config parsing + e2e proving old logs/terminal ops are removed while
  old pending ops survive.

## 2026-11-21 — teams, Hyperdrive, stats APIs

- Added teams + quotas CRUD (`plane_teams`, `plane_team_quotas`).
- Added Hyperdrive resource metadata/binding API (`plane_hyperdrives`), with
  credentials explicitly provider-managed.
- Added stats endpoints: log-derived worker metrics, D1/R2 op counts, queue
  consumer/producer counts, workflow op counts, DO class/binding counts.
  Data-plane-only values (size, backlog, instances) are `null` with a note.
- Workflow/DO instance-list endpoints answer typed `501 VRT_NOT_SUPPORTED`.
- Console Hyperdrive page and worker metric cards are live; `/kit/api` probes the
  new surfaces.
- E2E coverage added for teams, Hyperdrive, stats and unsupported paths.

## 2026-11-21 — console service + live API

- `apps/console` now ships as a service: Nuxt static SPA plus
  `server/main.mjs`, which proxies `/api/v1` and `/api/internal` to the plane
  with the admin token injected server-side. Docker Compose starts it on 8788.
- Cell selection in the top bar; workers/D1/R2/KV/queues/workflows/DO list
  pages read live management API data with loading/error/empty states.
- `/kit/api` probes the live API and lists missing surfaces (metrics,
  Hyperdrive, D1/R2/queue/DO stats, workflow instances, team/quota).
- Docker and kind e2e now assert the console HTML and proxied API, in addition
  to the plane lifecycle.

## 2026-11-21 — real kind e2e

- `scripts/e2e-kind.sh` + CI `e2e-kind` job: kind cluster, locally loaded plane
  image, Postgres/plane Deployments + Secret, rollout, migrations,
  port-forward, then the same HTTP lifecycle.
- Scope is the plane on real Kubernetes networking; the four runtime cell images
  and workerd stay outside this repository's cluster e2e.

## 2026-11-21 — real Docker e2e

- `scripts/e2e-docker.mjs` + CI `e2e-docker` job: build and start the real
  plane container + Postgres via compose, migrate, then drive the API over HTTP
  (cell/worker/bundle/version/publish/desired/ACK/ops/logs/services/delete).
- Fixed the image's `/data/bundles` ownership (root-owned volume made every
  bundle PUT fail with EACCES) and added a Postgres healthcheck to compose.
- Clarified test layers: `api.e2e`/`services.e2e` are in-process + Postgres;
  Docker job is deployment-level; the k8s job is a render gate, not a cluster
  deployment.

## 2026-11-21 — service APIs and router split

- Split the management API into focused modules (`admin/cells|workers|config|bundles|publications|ops|logs` and `admin/services/*`); `context.ts` owns auth, parsing and wire mappers.
- Added service resource APIs: D1 databases + query/migrations, R2 buckets + object ops, KV namespaces + data ops, queues (CRUD + delay), workflows (declarations + instance ops), and a `/services` catalog returning ready-to-paste bindings.
- Added unified `GET /cells/{cell}/ops/{id}?waitMs=` polling across the D1 and generic cell-op channels.
- `services.e2e.test.ts` covers the service lifecycle and fail-closed validation/scope injection.

## 2026-11-21 — management API + cell ops/logs

- Added `/api/v1` management API: cell/worker/version/vars/secrets/hostnames/
  bundle CRUD, publish/publications, D1 and generic cell-op enqueue/list, log
  query and retention prune. `PLANE_ADMIN_TOKEN` is the management token
  (falls back to `PLANE_TOKEN`).
- Implemented the cell `d1-ops`, `cell-ops` and `logs` channels: PENDING pull,
  seq ACK, and log ingest deduped by `(workerId,bootId,seq)`; added the
  `plane_logs` table.
- `apps/plane/src/api.e2e.test.ts` drives the full lifecycle over HTTP against
  Postgres (create → bundle → version → publish → desired → ACK → ops → logs →
  delete) and runs in CI.

## 2026-11-21 — package consumption integration test

- `pnpm run check:package-consumption` builds and packs the package, installs
  the tarball into an empty project, and imports/uses the public exports. This
  is the integration gate for `files`/`exports`/`dist` mistakes that in-repo
  source tests cannot catch. Wired into the `control` CI job.

## 2026-11-21 — Product control plane consumes the package

- The hosted product control plane switched from a byte-identical in-tree copy
  to the git dependency
  `github:becoolme/openflare-control#v0.2.1&path:packages/control`.
  The package's `prepare` script builds `dist/` during install.
- The interim source-sync script was retired (since removed).

## 2026-11-21 — runtime contract dependency + capability coverage

- Added `scripts/check-openflare-contract.mjs` and a CI step that check out
  `becoolme/openflare` and fail if the vendored `desired/ack` fixtures drift.
  The runtime is now an enforced contract dependency, not a manual copy.
- Synced the fixtures and accepted the runtime's newer ACK capability bits
  `quotas` and `workerLoader`; without this, a cell reporting either bit would
  have its whole ACK rejected by the strict schema.
- Added capability keys `serviceProps`, `queueDeliveryDelay`, `workerLoader`,
  `quotas` and the matching optional binding fields
  (`services[].props`, queue `deliveryDelaySeconds`, `WORKER_LOADER` bindings)
  so the plane can gate new wire fields on cells that report support.

## 2026-11-21 — rename to openflare-control

- Repository, package and image names unified with the runtime: the library is
  published as `openflare-control`, the reference service is `openflare-plane`,
  images are `openflare-host/provider/sql/cell-controller`, and the namespace is
  `openflare-system`. Binary/config identifiers (`vrt-*`, `VRT_*`) are kept for
  compatibility with deployed cells and explained in the README glossary.
- The one remaining Chinese comment block (vrt-sql probes) is translated.

## 2026-11-21 — portability docs

- 104 unit tests (79% statements), including property tests for canonical
  JSON round-trip/order independence, after adding binding serialization, hostname
  policy and tenant-capacity eviction cases; [docs/conformance.md](docs/conformance.md)
  explains how a third-party store runs the shared suite.

## 2026-11-21 — isolation tests

- route tests prove a secret value never appears in `desired`, that a cell
  cannot fetch a bundle published by another cell, and that an ACK echoing a
  different `cellId` is rejected with 403 (the reference plane now enforces
  that check); `seed` can register secrets.

## 2026-11-21 — public-safety gate

- `scripts/check-sanitized.mjs` fails if the deployment layer contains private
  host addresses, cell tokens, private keys or brand references (masked deny
  CIDRs stay allowed); wired into CI together with a Docker image build.

## 2026-11-21 — concurrency and image fixes

- The Postgres store applied an ACK with a read-then-write sequence: two
  conflicting verdicts could both succeed. It now uses a conditional UPDATE
  (`ack_status in ('PENDING','PARTIAL')`) and classifies the loser as
  `terminal`; a concurrency test pins it.
- The runtime image was missing pnpm's per-package `node_modules`, so it
  crashed on `import 'zod'`. The Dockerfile now copies the workspace store and
  package dependency links; verified by running the image against Postgres
  (healthz, 401, and a signed desired payload).

## 2026-11-21 — coverage and operations

- 83 tests for `openflare-control` (73% statements, thresholds enforced) and 30 for
  the reference plane (85% statements, thresholds enforced); coverage runs in
  CI. The ACK schema is pinned to OpenFlare's cross-language wire fixtures.
- Reference plane: bundle/payload size limits (413), content-length pre-check,
  logged opaque 500s, and a `maintain` command for publication retention.
- Docs: cell API reference, operations runbook (key rotation, retention,
  upgrades, backups, failure modes).

## 2026-11-21 — hardening

- 59 unit tests for `openflare-control` (canonical JSON, signing, contract,
  validation, digests, hyperdrive, text, ack errors, renewal, compat, ACK
  state machine) and 21 tests for the reference plane (routes, signing,
  bundle store, publish/concurrency, shared conformance).
- Fix: `bundleDigestsInEnvelope` crashed on a `null` tenant/worker in a
  stored envelope; it now skips malformed entries as documented.
- Reference plane: every cell endpoint authenticates (including d1-ops,
  cell-ops and logs), JSON parse errors answer 400, a global error handler
  preserves typed statuses, graceful SIGTERM shutdown, schema CHECK
  constraints, and the store proxy no longer fakes `then`.
- Tooling: ESLint (typescript-eslint + prettier) and Prettier at the root;
  tests typechecked; CONTRIBUTING/SECURITY.

## 2026-11-21 — initial split

- `openflare-control`: portable cell plane extracted from a product control plane: wire contract (desired/ACK), desired builder,
  Ed25519 signer over canonical JSON v2, store/bundle ports, and the shared
  store-conformance suite (same cases run against Prisma and Postgres).
- `apps/plane`: reference plane — Hono service, Postgres store, filesystem
  bundle store, migrate/seed/publish CLI; cell channel implemented
  (desired, ACK, render-inputs, bundles), other channels answer empty shapes.
- `deploy/k8s`: kustomize base/components/example overlay, sanitized
  (`vrt-*` namespaces, no internal addresses); `scripts/vrt-k8s-check`
  renders it and fails closed on placeholders, tag-only images or unsafe
  ingress/egress.
- `scripts`: pinned workerd fetch, ELF arch check, image build (4 images,
  digest-pinned pushes) and a source-sync gate (since removed).
