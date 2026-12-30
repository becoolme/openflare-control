# Changelog

## 2026-12-30 — 0.22.0: passkey-only sign-in, add-node wizard and console coverage

0.22.0 carries 8 reviewed changes since 0.21.0. The headline changes:

- **Sign in with a passkey alone.** The sign-in page has a "Sign in with a passkey" button and, where the browser supports it, passkey autofill in the login field. A discoverable passkey signs in without a password and ends in the same verified session as password plus second factor (#2580).
- **Add a node from the console.** The Cells page has an "Add node" wizard that registers the cell, sets its endpoint, issues the enrollment token and shows the install command, so a second host no longer needs `docs/cells.md` and four API calls (#2582).
- **Top Paths on by default.** Projects store their top request paths unless they are turned off. The Worker Analytics page and project settings have a switch, and Worker Analytics no longer needs the `analytics` feature or ClickHouse (#2581).
- **API features reach the console.** Profile and password editing, member API key policy and revocation, two-factor reset for members, R2 S3 tokens, team rename and delete, extension credentials and app stack value rotation now have console controls (#2583, #2584).
- **Git runner needs its own token.** The deprecated `ADMIN_FALLBACK` is gone: the plane no longer accepts the master admin token on the git-runner queue, and the runner no longer falls back to `PLANE_ADMIN_TOKEN` (#2587).
- **Translated plane copy.** Step-up action descriptions, Browser Run notes, official template descriptions and several plane errors show in the user's language (#2579).

The pinned Runtime stays at OpenFlare `550935ef`.

### Upgrade notes

- **Breaking: configure the scoped git-runner token before upgrading** (#2587). A plane without `PLANE_GIT_RUNNER_TOKEN` now refuses every git-runner request, and a runner without `GIT_RUNNER_TOKEN` refuses to start. Set the same scoped credential, distinct from the admin token, as `PLANE_GIT_RUNNER_TOKEN`/`PLANE_GIT_RUNNER_TOKEN_FILE` on the plane and `GIT_RUNNER_TOKEN`/`GIT_RUNNER_TOKEN_FILE` on the runner. All-in-one installs already generate and mount this pair. Before upgrading, check that `diagnostics.gitRunnerAuth.scopedTokenConfigured` on `GET /healthz` is `true` wherever git deployments are used. The healthz diagnostic now carries only `scopedTokenConfigured`.
- **Upgrade the plane first.** This release adds the `plane_passkey_sign_in_challenges` table and changes the `plane_traffic_settings.top_paths_enabled` default to `true` (#2580, #2581). Both are additive. Upgrade the management plane before remote node updaters; the all-in-one updater already applies this order.
- **Top Paths starts recording for existing projects** (#2581). A project with no Top Paths setting now counts as on, so the plane starts storing its path rows after the upgrade. Projects that were explicitly turned off stay off. Turn it off per project in project settings or on the Worker Analytics page.
- **Worker Analytics routes moved to core** (#2581). `GET /teams/:teamId/analytics` and `GET`/`PUT` on `.../analytics/settings` no longer depend on the `analytics` feature. Installations that turned `analytics` off still serve Worker Analytics.
- **Passkey-only sign-in needs `CONSOLE_PUBLIC_ORIGIN`** (#2580). Without a configured relying party, `POST /api/v1/auth/passkey/options` answers `409 OF_PASSKEYS_UNAVAILABLE` and the button reports that passkeys are not configured. Password sign-in is unchanged.
- **Action error toasts are localized** (#2579). When a plane error carries a mapped `OF_*` code, the console toast shows the localized text instead of the server message. `error`/`errorDetail` still carry the server message.
- **Chinese term for a cell** (#2582). The zh-CN and zh-TW console calls a cell 节点/節點 instead of 单元/單元. English copy, API paths and URLs still say "cell".

### Plane

- Passwordless passkey sign-in: `POST /api/v1/auth/passkey/options` and `POST /api/v1/auth/passkey/sign-in`, single-use five-minute challenges, shared sign-in limiters and `auth.sign_in` audit events with `method: 'passkey'` (#2580).
- Top Paths defaults to on; Worker Analytics routes move to the core routes (#2581).
- Git-runner authentication accepts only `PLANE_GIT_RUNNER_TOKEN`; the `ADMIN_FALLBACK` path, its startup warning and the `adminFallback*` healthz fields are removed (#2587).
- Browser Run support notes and queue stats notes carry a stable `noteCode` next to `note` (#2579).

### Console

- "Sign in with a passkey" button and conditional-mediation autofill on the sign-in page (#2580).
- "Add node" wizard on the Cells page (#2582).
- Top Paths switch on the Worker Analytics page and in project settings (#2581).
- Profile, password, member API keys and two-factor reset controls (#2583).
- R2 S3 tokens, team rename and delete, extension credentials and app stack value rotation (#2584).
- The top bar no longer shows the cell status twice, and the extension environment field no longer overlaps the next field (#2585).
- Plane-supplied copy is translated in en, zh-CN and zh-TW (#2579).

## 2026-12-29 — 0.21.0: TCP Workers, shared object storage, standby plane and form cleanup

0.21.0 carries 30 reviewed changes since 0.20.0. The headline changes:

- **Inbound TCP for Workers.** A new labs feature, `tcpIngress`, lets a team attach public TCP ports with a CIDR allow-list to a Worker that exports `connect()`. It is off by default and needs a cell installed with a TCP port range (#2573).
- **Shared object storage for the plane.** With `PLANE_OBJECT_STORE=s3`, bundles, assets, Browser Run artifacts, D1 transfer files and container uploads live in one S3-compatible bucket, so plane replicas that share a database also share files (#2567, #2570).
- **Warm standby for the control plane.** `scripts/control-plane-standby.sh` ships WAL to a standby machine and promotes it after the primary is fenced. The plane drops connections to a demoted primary and serves `/readyz` only on a writable one (#2544, #2555).
- **Outgoing mail through Cloudflare.** Mail can go through the Cloudflare Email Sending API as well as SMTP, chosen in **Settings → System settings → Outgoing mail** or with `PLANE_EMAIL_PROVIDER` (#2576).
- **Console forms.** System settings are split into tabs, forms across the console use shared field, grid and action components, and the UI crawl now checks zh-CN text, focus rings and the 768px layout (#2572, #2574, #2575, #2577).

The pinned Runtime moves to OpenFlare `550935ef` (becoolme/openflare#1449), which adds TCP ingress for Workers and `OF_TLS_EXTRA_CA_FILE` (becoolme/openflare#1447). Read the upgrade notes first.

### Upgrade notes

- **Pinned Runtime bump** (#2573). The contract now points at OpenFlare `550935ef5056a1b206a9964635db54f7ce93e80d`. Deployments that pin the runtime by revision must move together with this release.
- **Upgrade the plane first.** This release adds additive database changes: the `plane_worker_tcp_routes` table, `plane_cell_ops.upgrade_request_id` (#2534) and the volume backup upload identity columns (#2563). Upgrade the management plane before remote node updaters and the backup runner. The all-in-one updater already applies this order.
- **Nodes whose updater runs v0.20.0** (#2565). That updater rejects the empty release digest template the node compose file passes, so every plane-driven node upgrade fails in `preflight`. Set `OPENFLARE_RELEASE_IMAGE_DIGESTS_URL_TEMPLATE` once in the node env file and recreate only the updater, as `docs/upgrades.md` shows. Updaters from this release treat an empty value as unset.
- **Traefik has its own rollout stage** (#2546). Upgrades recreate Traefik in a separate `ingress` stage, so tenant ingress no longer goes down for the whole runtime-chain recreate.
- **Removing a Git binding needs its revision** (#2557). `DELETE` on a Worker Git binding now requires the binding `revision` in `If-Match` and answers `412` when it is stale. API clients that remove bindings must read the binding first.
- **Node upgrade guard** (#2561). `POST /api/v1/cells/{cellId}/upgrade` refuses new upgrades on `LOST` cells and accepts an optional `ifStatus` precondition.
- **TCP ingress is opt-in per cell** (#2573). Install or reinstall a cell with `--tcp-ingress-ports MIN-MAX` (`OPENFLARE_TCP_INGRESS_PORTS`) to start the `worker-tcp-ingress` service, then turn on the `tcpIngress` labs feature.
- **Private plane CA on worker nodes** (#2569). `install-node.sh --plane-ca <file>` trusts a private CA for the plane's internal API in addition to the bundled public roots.
- **Signed snapshot lifetime** (#2543). `PLANE_SNAPSHOT_TTL_MS` sets the lifetime of signed cell snapshots; the renewal sweep interval is validated against it.

### Plane

- Opt-in S3-compatible object store for bundles, assets, run artifacts, D1 transfer files and container uploads (#2567, #2570).
- Recover from a Postgres primary switch and add `/readyz` (#2544).
- Outgoing mail through the Cloudflare Email Sending API (#2576).
- Volume backup uploads are fenced to the active attempt and each attempt gets its own object key (#2563).
- Node upgrade requests replay by cell and request key; paused Git bindings can be removed while keeping deployment history (#2534).
- Log reads seek the time indexes instead of scanning the day (#2545).
- Backup destination fixtures are isolated by schema (#2560).

### Console

- Edge security moves to its own **Security** navigation group with one page per tool, and the rule editor is rebuilt into labelled sections (#2556).
- Tabbed system settings and shared form layout components across the console (#2575).
- Translated system settings and notification event copy (#2572).
- Text spacing, insets and page gutters fixed on the pages the UI crawl flagged (#2574); the crawl now covers zh-CN, focus rings, 768px and screenshot diffs (#2577).
- Host CPU, memory and disk sizes beside usage (#2553); the log list no longer waits for the volume chart (#2566) and the detail panel opens from loaded rows (#2554).
- Smaller fixes: worker id badge (#2568), secret boxes without the accent stripe (#2564), all provider bindings in the Git removal dialog (#2562).

### Operations

- Warm standby for the control plane via WAL shipping, with a drill and `docs/control-plane-redundancy.md` (#2555).
- `install-node.sh --plane-ca` (#2569) and `--tcp-ingress-ports` (#2573).
- The postgres:18 template manifest digest is refreshed (#2537).
- Held-reconnect cleanup and timing in the cell router tests are stabilised (#2559).
- Multi-edge custom-domain certificates design note (#2558).

## 2026-12-28 — 0.20.0: lost-cell recovery, remote node upgrades, extensions and disk safety

0.20.0 carries 99 reviewed changes since 0.19.5. The headline changes:

- **Lost-cell recovery.** Operators can evacuate a lost cell. Stateless Workers move to another cell, Durable Objects fail over behind a fence, D1 databases are taken over and volume containers are restored.
- **Remote node upgrades.** The plane upgrades worker nodes that run the opt-in node updater, and refuses new placements on a node more than one release behind.
- **Extensions.** Extensions install, upgrade and uninstall as hardened Compose services from the console or `ofctl ext`, with scoped credentials and plane-signed console pages.
- **Disk safety.** Upgrades prune old release images, the installer caps journald, and the plane alerts and notifies operators when host disk usage is high.

The pinned Runtime moves to OpenFlare `61321335` (becoolme/openflare#1427, released as `of-v0.1.23`), which carries workerd `of-20261227-69fd2c2` (upstream `v1.20261223.1`). Read the upgrade notes first.

### Upgrade notes

- **Pinned Runtime bump** (#2501, #2532, #2533). The contract now points at OpenFlare `61321335d235ffc06c0690da4f0d2a6e414535d9`. Deployments that pin the runtime by revision must move together with this release. Tenant compatibility flags are validated against workerd `1.20261223.1`.
- **Upgrade the plane first** (#2533). This release adds an additive database migration for cell status generations and backup claim attempts. Upgrade the management plane before remote node updaters and the backup runner: an older backup runner cannot complete a job the new plane reclaimed. The all-in-one updater already applies this order.
- **Old release images are pruned** (#2463). After a healthy upgrade, the updater removes local first-party release images older than the previous release, and repeats the same cleanup once a day. The current and previous releases stay for offline rollback. Pass `ofctl upgrade --keep-images` to skip pruning for one upgrade; `ofctl doctor` lists what the next upgrade would remove.
- **journald is capped at 1 GiB** (#2464). The installer and every compose up write `/etc/systemd/journald.conf.d/60-openflare.conf`. On an existing install the cap applies at the next journald restart. `ofctl doctor` warns above 85% disk usage, and the built-in `disk_full` rule now fires at 85% with a new `disk_critical` rule at 95%.
- **Per-service resource limits** (#2423). Every all-in-one service now has CPU, memory and PID limits, overridable with `OPENFLARE_<SERVICE>_{CPUS,MEMORY,PIDS_LIMIT}`. `of-host` stays uncapped for CPU and memory. Staged rollout and rollback no longer pull images. `ofctl status` warns when pre-upgrade dumps are unencrypted.
- **Tenants may burst to 2 GiB** (#2535). The all-in-one `of-host.toml` template adds `[limits.rssBurst]`: a tenant above 512 MiB keeps running while the host has more than 512 MiB available, up to 2 GiB.
- **Automatic rollback refuses schema changes** (#2411). When the plane schema changed between the failed target and the previous release, the updater records `ROLLBACK REFUSED`, names the pre-upgrade backup and leaves the deployment at the target.
- **Worker nodes pin signed digests** (#2362). `install-node.sh` verifies the release's signed `image-digests.txt` and pins the four cell images by digest. Pass `--with-updater` to enable the node updater that plane-driven upgrades need (#2426).
- **New `extensions` network** (#2356). The plane and console join an internal-only `extensions` network on the next compose up.

### Runtime

- Pinned workerd moves to `of-20261227-69fd2c2` (upstream `v1.20261223.1`).
- The runtime reports D1 takeover, Durable Object failover fencing, container migration preparation, storage domain and placement generation capabilities (#2501).
- GeoIP downloads accept the GitHub release-assets CDN, so country analytics no longer fall back to unknown on fresh installs (#2532).
- R2 multipart writes verify the upload identity, and the release carries the runtime's cache, scheduled task and queue reliability fixes (#2533).

### Features

- Lost-cell recovery: evacuation operations (#2465), safe stateless Worker moves (#2409, #2489), Durable Object failover (#2467), D1 takeover (#2470), volume container restore (#2459), container migration targets (#2449) and placement generation after moves (#2471).
- Remote worker node upgrades from the plane, with release-train skew gating (#2426).
- Extensions: registry, principals and scoped credentials (#2388), declared features (#2392), opaque configuration (#2363), Compose lifecycle in the updater and `ofctl ext` (#2356), console proxy with a plane-signed identity (#2443), console lifecycle actions (#2466), and an example extension with the v1 contract suite (#2440, #2448).
- A cursor-based watch endpoint over plane events (#2359).
- A stable installation id (#2389), cell enrollment time and last desired poll (#2407, #2408), and operator-defined Worker labels (#2425).
- Host disk and memory alerts notify operators (#2462, #2464).

### Console

- Search across every page and run commands from the palette (#2527).
- Alert rule presets and rule recipients (#2529); editable notification channels and URL-kept audit filters (#2528).
- One Git providers section with removal (#2530); settings split into sections (#2434).
- Manage existing users (#2398); rename and delete projects and environments (#2399); edit Worker bindings and schedules (#2414); clearer deploy, files and rollback flow (#2406).
- Cell health, last report and endpoint guidance (#2437); upgrade impact and update status (#2391).
- Confirmation for production and destructive actions (#2410).
- Locale-aware dates, numbers and sizes (#2424), localized status labels (#2413), a shared error state (#2397), a glossary for Chinese terms (#2412), and polish across storage, observability and admin pages (#2427, #2428, #2430, #2390, #2441, #2442).

### Fixes

- Cell status changes, node upgrades, backup claims and Git provider removal are guarded against delayed or retried work (#2533).
- D1 takeovers reserve their targets and names and reconcile after interruption (#2505, #2507, #2521). Stale Durable Object failover fencing is stopped (#2516).
- The watch endpoint orders cursors by commit and reads from one snapshot (#2439, #2495, #2515).
- Commit status results bind to their claim, and the delivery window restarts (#2514, #2518).
- The node updater recreates the provider in the new host network namespace and probes convergence in that namespace (#2506, #2508).
- Traffic analytics keep partial days on minute buckets and preserve dates across time zones (#2509, #2512); cross-day log invocations stay reachable (#2513).
- KV put expiration options are preserved and validated (#2510); storage list validation matches the cell executors (#2522).
- Build caches fail closed on partial measurements and count directories toward eviction (#2520, #2523, #2524).
- Backups keep capped live volumes out of orphan archives (#2517); lost-cell restore confirmation binds to capture evidence (#2503).
- Extensions need a fresh heartbeat after an upgrade, offline rows leave the navigation cap, and unregistered credentials are revoked (#2504, #2526, #2417).
- Cell desired polls no longer wait on the cell row lock (#2418); team feature dependencies are re-checked (#2415); the cell `storageDomain` capability is kept from the ACK (#2422).
- KV bulk delete waits for pending file reads (#2502); API coverage stays out of release builds (#2395).

### Internal

- Install and upgrade docs match the installer (#2366); internal files were removed and contributor templates added (#2364).
- A shrink-only console UX consistency guard (#2396).
- Test isolation fixes for watch e2e, restore-volume fixtures and the cell view plan (#2436, #2511, #2519, #2525).
- Generated base image digests refreshed (#2438); dependency updates (#2451–#2457).
- `sync-version.mjs` now also updates the node compose test pin.

## 2026-12-24 — 0.19.5: Durable Object launch no longer holds a tenant down

0.19.5 ships the runtime fixes for the 2026-12-23 outage: after a host restart with no clean-exit proof, the full integrity check of one large Durable Object class kept the whole tenant answering `503 host_starting` for minutes. The pinned Runtime moves to OpenFlare `becoolme/openflare#1350`.

### Upgrade notes

- **Pinned Runtime bump.** The contract the plane validates against now points at OpenFlare `becoolme/openflare#1350` (`ee7a435d`, #2344). Deployments that pin the runtime by revision must move together with this release.
- **Requests are held while a tenant starts.** During a tenant's cold start after a host restart, of-host holds ingress requests instead of answering `503 host_starting` at once. The default `ingress.switchHoldMaxMs` rises from 30 s to 60 s; an explicit value in the of-host configuration is kept.
- **New runtime alert.** `OpenflareDoClassDegraded` fires when a tenant has served for 15 minutes with a Durable Object class left out. The k8s `runtime-alerts` component carries it (#2344); the standalone compose profile reads the runtime's rule file directly.
- **Existing installs keep their feature switches** (#2336). Upgrades never turn on Containers, Standalone containers or image builds for an install created before those became new-install defaults. `ofctl doctor` now lists the kept-off features with the exact `install.sh --reconfigure` command, and the console shows the same command where a feature is unavailable.
- **Host paths compose needs are declared** (#2337). Reconcile now creates Traefik's `acme-ca` bind when it is missing, and `ofctl doctor` reports any other missing host path.

### Runtime

- A slow or failing Durable Object class no longer takes its tenant down at launch:
  - Restore time no longer counts against the 30 s launch budget. The local check runs `PRAGMA quick_check` in full, then gives `PRAGMA integrity_check` a 5 s deadline per class (becoolme/openflare#1345).
  - A class that fails to come up is left out and bound to a stand-in that answers with a retryable error, while every other class and worker launches (becoolme/openflare#1347, becoolme/openflare#1348).
  - A background probe retries the left-out classes and switches back to the full generation once they pass (becoolme/openflare#1350).
- Ingress holds requests during a tenant cold start (becoolme/openflare#1346).
- The `of features` CLI lists and switches plane features (becoolme/openflare#1349).

### Features

- Durable Object export routes: export one object of a class as a ZIP and download it through a signed URL (#2326).

### Console

- Workers, workflows, Durable Objects, D1, containers, apps, security, team, helper and miscellaneous page copy is localized (#2330, #2331, #2332, #2333, #2334, #2335, #2340). CIDR errors on standalone public access are translated (#2342).

### Fixes

- Upgrade end-to-end snapshots keep boolean flag values, so feature-gated env keys are checked correctly (#2338).
- Postgres and Redis template image digests are refreshed (#2343).

### Internal

- The feature registry guide is published (#2329).
- Long-hop upgrades are diffed against a fresh candidate install (#2328).
- D1 session read-your-writes is proven against a replica (#2327).
- Flaky console nav and MCP sandbox tests wait for the state they assert (#2339, #2341).
- The contract scripts read the runtime's split `compute_desired` module (#2344).

## 2026-12-23 — 0.19.4: first published 0.19.x release after 0.19.2

0.19.4 replaces 0.19.3, which was tagged but never published: the release gate's image-build lane read the image-build settings before the plane's feature state had caught up with the cell's new capabilities, so `release-images.yml` stopped before any image was pushed. No `v0.19.3` images, CLI assets or GitHub release exist. Upgrade from 0.19.2 straight to 0.19.4.

0.19.4 ships everything listed under 0.19.3 below, plus the changes in this entry. Read the 0.19.3 upgrade notes as well; they apply unchanged to 0.19.4. Where they name 0.19.3 as the first release with a property (for example the first updater image that `install.sh --repair-updater` can target), read 0.19.4.

### Upgrade notes

- **Git-runner admin-token fallback is deprecated** (#2320). The fallback that lets git-runner queue endpoints accept the master admin token is removed in v0.22.0.
  - Authentication is unchanged in this release.
  - While `PLANE_GIT_RUNNER_TOKEN` is unset, the plane logs a startup warning and `GET /healthz` reports `diagnostics.gitRunnerAuth`.
  - Set a scoped `PLANE_GIT_RUNNER_TOKEN` on the plane and the runner before v0.22.0. [Operations](docs/operations.md) describes the migration.

### Fixes

- The plane refreshes its feature state as soon as a cell reports changed capabilities, instead of waiting for the next 5-second refresh. Surfaces that depend on a capability, such as image builds, are enabled as soon as the cell reports it (#2323).

### Internal

- DATABASE_URL-gated test suites now warn loudly when they skip (#2319).
- Superseded contract matrix reports moved to the archive (#2321).
- The static security check forbids unaudited SQL query interpolation (#2322).

## 2026-12-22 — 0.19.3: feature switches, team owners, upgrade convergence and per-worker CPU

0.19.3 carries 25 reviewed changes since 0.19.2. The headline changes:

- **Optional feature switches.** Operators can turn platform features on and off from the console or the API without a restart, and team owners can switch the core primitives off for their own team.
- **Team owner role.** A new `owner` team role can manage the team's own memberships.
- **Pre-deploy Durable Object snapshot restore.** Operators can list and restore the snapshots taken before a deploy.
- **Upgrade convergence.** Upgrades now converge every installer-generated credential, so older installs reach fresh-install state without manual `.env` edits.
- **Per-worker CPU.** Per-worker CPU milliseconds are now measured end to end.

The pinned Runtime moves to OpenFlare `becoolme/openflare#1334`, which carries workerd `of-20261222-8b7727e`. Read the upgrade notes first.

### Upgrade notes

- **Pinned Runtime bump.** The contract the plane validates against now points at OpenFlare `becoolme/openflare#1334` (#2311, #2313). Deployments that pin the runtime by revision must move together with this release.
- **Cell capability refusals share one error code.** Requests that a cell cannot serve now answer `409 OF_CELL_CAPABILITY_MISSING` (#2310).
  - The error carries machine-readable `missing` capability keys and the `cellId`.
  - It replaces `OF_CAPABILITY_UNSUPPORTED`, `OF_CONTAINER_EXEC_UNSUPPORTED`, the lower-case `*_unsupported` codes, and the volume backup, restore and migration capability codes.
  - Scripts that matched those codes must match the new code instead.
  - A restore whose target cell is not active answers the new `OF_VOLUME_RESTORE_CELL_NOT_ACTIVE`.
- **Feature state gates optional surfaces** (#2297, #2299, #2300, #2301).
  - Every registered feature defaults to on, so nothing disappears on upgrade.
  - Exception: an install that set `PLANE_MCP_ENABLED=0` has that setting imported once as a stored `mcp` override, and from then on the stored override wins.
  - Turning a feature off makes its exclusive API routes, OpenAPI entries, MCP tools, webhooks and jobs answer `404 OF_FEATURE_DISABLED`, without a restart.
  - The console hides the matching pages.
  - Existing workloads and resources are never stopped or deleted.
  - `PLANE_IMAGE_BUILDS` stays a provisioning check in deployment configuration.
- **Upgrades backfill installer-generated credentials** (#2282, #2284, #2285).
  - The updater now adds the nine service credentials the installer mints on fresh installs, together with `OF_TRAFFIC_ANALYTICS_TOKEN` and `PLANE_BACKUP_TOKEN`.
  - Backfill is add-only: an existing value, including an explicit empty opt-out such as `OF_TRAFFIC_ANALYTICS_TOKEN=`, is never replaced.
  - `POSTGRES_PASSWORD`, `PLANE_SIGNING_SECRET` and `PLANE_SECRETS_KEY` are never invented.
- **`install.sh --repair-updater` can repair pre-0.19 installs** (#2281). It normalizes the legacy root-owned config root, release checkout and `updater-state` volume before recreating the updater. 0.19.3 is the first release whose updater image can be the target of such a repair.
- **Team memberships gain an `owner` role** (#2298). Upgrades create no owner rows, so existing teams keep working unchanged until an administrator assigns one.

### Features

- Instance feature switches:
  - A feature registry and resolver (#2297).
  - Persisted overrides through `GET /api/v1/features` and `PUT /api/v1/system/features/:id` (#2299).
  - Live gating in the plane and the console (#2300, #2301).
  - A features settings page (#2308).
- Team-scoped feature overrides (#2312). Team owners can hide Queues, Hyperdrive, Workflows, Durable Objects, R2 public access or D1 time travel for their team, within the instance ceiling.
- A team owner role that manages its team's memberships and container-deploy policy (#2298).
- Operators can list pre-deploy Durable Object snapshots, estimate the writes a restore would discard, and restore one after an explicit confirmation (#2263).
- Per-worker CPU milliseconds in the usage series are covered by the pinned runtime, and the live scenario now requires a real measured value (#2307).

### Console

- Volume backup pages, settings and API key management are localized (#2305, #2309).
- Control heights are unified, and new UI lints catch row misalignment, overlap and clipped fields (#2286).

### Fixes

- Build registry:
  - The build-registry auth shim also serves port 443, so the bare registry host that new installs default to works for local builds (#2279, #2280).
  - Build runners retry incomplete build-context downloads (#2277).
- Per-worker cold starts are recorded as covered by the pinned runtime (#2304).
- MySQL template image digests are refreshed (#2303).

### Quality and CI

- The upgrade lane covers a chained long-hop upgrade across several releases (#2306).

## 2026-12-21 — 0.19.2: publish fix for 0.19.1

0.19.2 is 0.19.1 with a repaired release pipeline. The `v0.19.1` tag exists and its images were built and signed, but the run failed in the publishing job before the GitHub release was created. No installer assets or digest record were published, so no install can upgrade to it, and installs on 0.18.1 upgrade straight to 0.19.2. Read the 0.19.1 and 0.19.0 entries below for everything this release carries.

### Quality and CI

- The release publishing job runs every release script from a bare checkout again. The updater's digest-record module loads its download helper only on the download path, and the post-publish quickstart smoke moved to its own read-only job that installs workspace dependencies. A new test fails if a script the publishing job runs imports a package (#2273).

## 2026-12-21 — 0.19.1: weighted rollouts, honest activation, default builds and a release-matrix repair

0.19.1 was tagged but never published: its release run failed in the publishing job, and 0.19.2 ships these changes. The `v0.19.0` tag also exists without a published release, so installs on 0.18.1 upgrade straight to 0.19.2 and get all three entries. It carries 82 reviewed changes since the `v0.19.0` tag. The headline changes are weighted version sets for gradual rollouts, version activation that reports the cell's real ACK result, mTLS certificates bound to worker versions, new installs that turn on Containers and image builds by default, and a GitHub import that picks an account and searches its repositories. Every release-matrix end-to-end lane was repaired and is green again. The pinned Runtime moves to OpenFlare `becoolme/openflare#1329`, which carries workerd `of-20261221-4b2cb57`. Read the upgrade notes first.

### Upgrade notes

- **Pinned Runtime bump.** The contract the plane validates against now points at OpenFlare `becoolme/openflare#1329` (#2238, #2255, #2261, #2264). Deployments that pin the runtime by revision must move together with this release.
- **Version activation can answer `202`.** `POST .../versions/:id/activate` (also the rollback path) waits up to about 10s for the cell's publication ACK (#2158).
  - If the ACK is still pending, the response is `202` with `activated: false`, the signed `revision` and `publication.ackStatus: PENDING`.
  - If the cell rejects the bundle, the response is `409 OF_ACTIVATION_REJECTED` instead of a false `activated: true`.
  - Scripts that treated every non-`200` as failure must accept `202` and follow the returned revision.
- **Two-step deploys with `keepVars: false` now enforce `expectedVarsRevision` at activation.** A text-variable write between `POST /versions` and activation returns `409` instead of being silently overwritten (#2209).
- **Public saved-version previews need an explicit acknowledgement.** Creating one with `accessMode: PUBLIC` now requires `confirmProductionExposure: true`, otherwise it fails with `400 OF_CONFIRMATION_REQUIRED` (#2172). Token-gated previews are unchanged.
- **New one-command installs turn on Containers, Standalone containers (`single-owner` only) and image builds by default** (#2262). `install.sh --enable-builds` now bootstraps builds end to end, including build secrets, `.env` keys, the registry host certificate and a DNS preflight. Existing installs keep their current settings.
- **The updater checks `CONSOLE_AUTH_PASSWORD` against the target plane before upgrading.** A password the new plane would refuse at boot stops the upgrade before anything changes (#2254).
- **Passkeys default their origin to the console host.** `CONSOLE_PUBLIC_ORIGIN` no longer needs to be set by hand on all-in-one installs (#2248).
- **Unexpected 500/502 responses carry fixed messages.** The console proxy, updater and Browser Run runner log the raw error on the server instead of returning it (#2211).

### Features

- Weighted version sets on activation, for canarying a deploy on a share of traffic (#2136, #2251).
- mTLS certificates can be bound to worker versions (#2244).
- Firewall exceptions and rule-hit analysis (#2064).
- D1 read sessions through the plane query API (#1948).
- Per-queue message retention in the API, stats and console (#2241).
- Workflow queued admission and queue-depth limits are exposed (#2242).
- Per-worker CPU and cold starts are folded into usage series (#1933).
- Log reader worker status in health and metrics (#2225).
- Git deploys support workflows, Durable Objects, hostnames and Flagship apps (#2245).
- Apps can move between projects and show their worker membership (#2168).

### Console

- GitHub import picks an account or org and searches its repositories (#2260).
- Loading states everywhere and a redesigned log chart (#2174, #2231, #2222).
- App stacks are grouped and related services linked (#2165).
- Staged volume restore (#2146).
- Traditional Chinese (Taiwan) locale, and more components localized (#2148, #2216).
- App stop and restart ask for confirmation (#2217).
- Path-template rules warn that they match raw paths only (#2171, #2235).
- Smaller fixes for layout overflow, tooltips, metric titles, generated secrets, project moves and the default cell (#2215, #2212, #2164, #2163, #2214, #2224, #2156).

### Security fixes

- R2 S3 requests are authenticated before their bodies are buffered, list pagination is bounded, and DeleteObjects parses only the `Delete` body (#2198, #2220, #2226).
- PKCE challenges are compared in constant time (#2229).
- Legacy log ingest is scoped by cell ownership (#2252).
- Source map lookups are filtered by worker and version (#2197).
- Egress hostnames have repeated trailing dots stripped (#2228).
- Git archives stream without shell interpolation (#2227).
- Volume archive restores are hardened (#2204).
- Duplicate team creation is rejected (#2081).

### Reliability and performance

- Cell-router tells an unwired cell apart from a dead upstream again (#2167).
- Worker log purges are queued and day-file errors isolated; cross-day invocation merges are preserved (#2218, #2236).
- Log reads are offloaded and the invocation outcome query fixed (#2203).
- Missing R2 and auth-expiry indexes were added, registry storage is scanned asynchronously, and source maps are parsed once and cached (#2210, #2207, #2219, #2208, #2221).
- R2 stats observation failures are bounded and surfaced (#2161).
- Queue DROP acks that contradict state are rejected (#2157).
- Installer doctor verifies the rendered cell config, accepts `host:port` registry hosts, and checks the plane host on older Python (#2159, #2259, #2175).
- The updater keeps failure diagnostics in the job log (#2155).

### Quality and CI

- Every release-matrix e2e lane is green again. Fixes cover the build-pipeline state root, the bridge egress DNS fixture, the CPU recipe spinning on workerd's frozen clock, pending activation ACKs in the live verifiers, and the cell-router dead-upstream body check (#2265, #2266, #2267, #2268, #2269, #2270).
- Console API paths are checked against OpenAPI (#2147).
- The wire replay tolerates unpinned runtime fields (#2247).

## 2026-12-18 — 0.19.0: S3-compatible R2, source maps, mTLS and a security sweep

0.19.0 was tagged but never published: its release run failed before publishing, and 0.19.1 ships these changes. 0.19.0 carries 125 reviewed changes since 0.18.1. The headline additions are an S3-compatible R2 endpoint with SigV4 tokens, worker source maps with remapped stack traces, batched log export, team mTLS certificates, managed HTTP firewall rules, and a broad security and correctness sweep driven by review rounds across the plane, console, cell-router and release pipeline. The pinned Runtime moves to OpenFlare `becoolme/openflare#1084`; read the upgrade notes first.

### Upgrade notes

- **Pinned Runtime bump.** The contract the plane validates against now points at OpenFlare `becoolme/openflare#1084`. Deployments that pin the runtime by revision must move together with this release; `chore/contract` fixtures were resynced in the same change.
- **Node 26 across services, CI and tooling.** Services and CI now run on Node 26 (#2053), and app builds default to Node 26 while accepting `NODE_VERSION` (#2051). Custom build images pinned to an older Node need that pin updated.
- **Stateful containers run as non-root users.** Container templates that assumed root in their entrypoint must adjust ownership or paths (#2000).
- **Strict request input schemas are enforced in CI.** New request schemas must be `.strict()`; the gate is shrink-only against the existing baseline (#2098). WebAuthn extension fields remain a documented exception.
- **Unsaved work is now guarded across every exit path**, including context switches and browser refresh (#2139). Operators who relied on a refresh discarding edits will now be prompted.
- **Browser `confirm`/`alert` are gone from the console**, replaced by in-app alert dialogs (#2126). Automation that drove the native dialogs needs to target the in-app dialog instead.

### Features

- S3-compatible R2 endpoint with SigV4 tokens and presigned URLs (#2134).
- Worker source maps are stored with the version and exception traces are remapped before they reach logs (#2135).
- Batched worker-log exports to operator-controlled destinations (#2143).
- Team mTLS certificates can be uploaded and bound for outbound worker fetch (#2140).
- HTTP firewall rules and rate limits are manageable through the API and console (#1954).
- Saved version preview URLs (#1934).
- Automated Cloudflare DNS for team-owned domains (#1942).
- Multi-service stack membership tracking for containers (#2002).
- Worker variable merge with revisions (#2066).
- Pagination contract with truncation markers across list endpoints (#2079).
- Central OF error-code registry gate (#2080).

### Console

- Hard-coded copy is ratcheted down and new app views are localized (#2137, #2030, #1901).
- Delete confirmations disclose consequences, and same-team hostname conflicts name the owner (#2123, #2106).
- Platform update card shows one state and hides acknowledged past runs (#1994).
- Runtime and build variables are distinguished in the editor (#2052).
- Workers list is scoped and first-team creation is offered (#1998).
- Truncation is disclosed for workflow stats, Analytics rows and large audit details (#1944, #1938, #2058).

### Security fixes

- Deploy hooks are revoked when their target is deleted (#2114).
- Binding targets are revalidated on version activation (#2115, #2100).
- KV absolute expiration is validated at the API boundary (#2133).
- Member API keys reject unusable scopes, and master-only key fallout maps to resource scopes (#2078, #2082).
- Edge security rules reject non-canonical CIDRs and audit reordering (#2016, #2057).
- Cell-router prevents preview open redirects and topology leaks, protects trusted headers and request targets, and bounds the route-index response size (#2018, #2019, #2017).
- Observability app filtering is scoped to caller teams (#2020).
- Git-runner requires a stable identity and polices bridge-mode build egress (#2045, #2022).
- Build-runner requires gVisor for shared builds and validates the registry token realm (#1996, #2033).

### Data and lifecycle

- KV and R2 deletion queue physical purges instead of orphaning data (#2119).
- Worker logs are purged with the worker (#2122).
- Volume restore keeps the source backup until it is preparing, and download resolves against the recorded location (#1929, #1923).
- Bundle quota is released atomically during retention, and build image GC is serialized with activation (#1931, #1936, #1940).
- D1 duplicate inserts no longer happen and generic D1 ops serialize against pending work (#1807, #1738).
- R2 public access reuses the publication transaction (#1935).

### Reliability and performance

- Ingest writes moved off the event loop (#2107).
- Render inputs are cached with ETag/304 and batched into fewer queries (#2092, #2096).
- Console fetches log rows and stats concurrently (#2091).
- Updater validates release redirects, narrows helper mounts, and binds refreshed `ofctl` to target release evidence (#2044, #2001).
- Backup runner scopes cleanup, cancels uploads, and rotates failed upload cleanup past persistent errors (#2038, #1937).
- Volume backup history paginates with a stable cursor (#1941).
- All-in-one compose services are hardened (#1999).

### Quality and CI

- Shrink-only file-size budgets are enforced (#2037).
- Wire replay is a blocking contract gate (#2014).
- Release-gate scripts are type-checked with tsc (#2035).
- Security gate and audit run on PRs, with npm watched by dependabot (#1997).
- Published quickstart contract is verified during release (#1957).
- Orphaned OpenAPI client types were removed and the registry split into per-domain modules (#2026, #2032).

## 2026-12-16 — 0.18.1: per-request deploy hooks, a team bundle quota and console fixes

0.18.1 replaces 0.18.0, whose release images were never published: the 0.18.0 release run stopped at its security gate. Everything listed under 0.18.0 ships for the first time in 0.18.1, so read the 0.18.0 upgrade notes below as well as the notes here. 0.18.1 adds 19 reviewed fixes and features on top. The shipped Runtime CLI is still OpenFlare `10e3f08` (`of-v0.1.21`); the contract the plane validates against moved to OpenFlare `d204603` (#1873).

### Upgrade notes

- **All 0.18.0 upgrade notes apply**, including the stop-the-world plane upgrade for `enc:v2` sealed secrets.
- **Per-team bundle quota.** Bundle ingestion is now charged against a per-team quota on distinct stored bundle bytes, `PLANE_TEAM_BUNDLE_QUOTA_BYTES` (default 4 GiB). Direct bundle uploads that no version references yet are bounded plane-wide by `PLANE_STAGED_BUNDLE_QUOTA_BYTES` (default 16 GiB). Existing bundles are counted the first time a team deploys after the upgrade, so a team that already holds more than the quota has further new bundles refused until bundle retention frees space. Raise the limit, or set `0` to turn the check off, before upgrading if a team is near it (#1709) The first deploy records a per-team backfill marker, so later deploys skip the backfill scan (#1921).

### Features

- Per-request deploy hooks for Workers and standalone container apps. A secret trigger URL or an authenticated endpoint redeploys a target, with `env`, `build` and `cache` query parameters choosing the environment, the source and the build cache policy. The console's Worker and app settings pages manage hooks (#1861). Hook redeploys keep live variables (#1888).

### Fixes

- Browser binding clones snapshot live variables (#1889). Cell-ops ordering is preserved beyond scan windows (#1892). Workflow pending starts are tracked and their ops validated (#1899).
- R2 uploads no longer reuse stale object keys or write twice (#1898) R2 folder deletes reconcile after a lost response (#1897).
- The command palette isolates results by cell and guards keys (#1885). Analytics results are scoped and edited SQL is kept (#1894). Composing Enter is ignored and in-flight drafts are kept (#1891).
- Resource list filters come back after navigation (#1893). The document language and title follow the active page (#1890). The worker header menu works from the keyboard (#1900).
- Live tail reports closed streams as stopped instead of retrying forever (#1896). Mobile overflow is contained on the users, Durable Object detail and cron pages (#1895).

### Release pipeline

- The release security gate runs its smoke test against its own database, which unblocks the release run that stopped 0.18.0 (#1903).

## 2026-12-16 — 0.18.0: console users, first-run setup and a hardening sweep

0.18.0 carries 148 reviewed fixes and features since 0.17.0. The headline additions are multi-user console sign-in, a first-run setup flow, and a broad stability and security sweep across the plane, console, runners and installer. The Runtime pin is still OpenFlare `10e3f08` (`of-v0.1.21`). Read the upgrade notes first.

### Upgrade notes

- **Stop-the-world plane upgrade for sealed secrets.** At boot the plane reseals every stored secret as `enc:v2`, which binds each ciphertext to its table, row and column (#1831). Older binaries cannot read `enc:v2`. With more than one plane replica, stop every older replica before starting 0.18.0 (or use a recreate-style rollout). A downgrade after the migration needs a pre-upgrade database backup. The out-of-band `migrate` command now also needs `PLANE_SECRETS_KEY`. Single-host all-in-one installs upgrade normally.
- **Weak console passwords block plane boot.** The plane applies the setup-password policy to `CONSOLE_AUTH_PASSWORD` and refuses to boot when it is a common or predictable password (#1751, #1815). A value that was accepted by older releases can therefore prevent the 0.18.x plane from starting. Before upgrading, replace a weak value in `/var/lib/openflare/.env` with a unique random password at least 16 characters long (for example `openssl rand -hex 16`) and keep it different from `PLANE_ADMIN_TOKEN`; recreate plane and console if the change must apply before the upgrade. Updaters that carry the newer preflight run the target plane's own password boot check before mutating the deployment, but older updaters cannot do so retroactively.
- **Owners and admins stay enrolled in a second factor** once setup turns enrollment on (#1754). Management-API step-up is also enforced for member bearers through MCP (#1814).
- **Upgrade the console with or before the plane** when legacy Basic auth is enabled and the admin has a second factor. A newer plane refuses console-marked mutations from older consoles, but those consoles do not mark reads (#1809).
- **Direct-compose installs verify a signed bundle.** The quickstart and manual Compose docs now download the signed `openflare-compose.tar.gz` and its digest record instead of using tag-only defaults (#1852).
- **OpenAPI documentation corrections.** Untyped management routes are now typed in the registry (#1726, #1756, #1760, #1868). Some documented response codes and request bodies changed to match what the handlers already return. Runtime behavior is unchanged.

### Console users and access

- Console users with passwords, a users API and a users admin page (#1659, #1749). Users can be renamed and moved between member and admin (#1662). Admins can invite users and reset passwords by link (#1734), with setup, invitation and password-reset pages (#1739).
- New installations can set `OF_SETUP_TOKEN` instead of `CONSOLE_AUTH_PASSWORD` and finish a one-time first-run setup in the console (#1737, #1854).
- Common and predictable console passwords are refused (#1751). Changing your own email requires the current password (#1743). A password change revokes minted keys and locks second factors during a move (#1731).
- `of login --browser` approval is bound to a pending request the CLI registered with the plane, and the page shows the stored port and label. The URL-only approval endpoint is deprecated and kept for older CLI releases (#1870).
- Legacy Basic, Git webhook and CLI login exchange ingress are throttled per client and process-wide (#1815). Dynamic MCP OAuth client registration is bounded globally (#1715).

### Console and observability

- Worker variables and secrets can be written in one batch publication, including `.env` paste (#1844).
- Container migration flow in the console (#1708). Existing alert rules and backup destinations can be edited (#1722).
- Destructive actions ask for confirmation first, dialogs cannot be dismissed while a mutation is in flight, and unsaved work is guarded (#1685, #1782, #1793, #1804).
- Error, empty and loading states are honest: fetch failures render as errors with retry, stale data is kept on load failures, and polling pauses in hidden tabs (#1682, #1684, #1686, #1687, #1689, #1720, #1791, #1795, #1798, #1800, #1802).
- Validation errors attach to their form fields (#1699, #1783, #1808). Keyboard and assistive-technology access improved (#1692, #1794). Remaining hardcoded copy is localized (#1691, #1730).
- The console sends a restrictive content security policy and HSTS (#1810). `CF-Connecting-IP` is trusted only from a verified Cloudflare edge hop (#1827).
- Metrics surfaces report sampling freshness (#1845). Internal runtime polls are labelled and hidden by default in Observability (#1853). Log loads are guarded and tail rows clear on refilter (#1781).
- Layout fixes for volume tables, worker log actions, long tokens and catalog setting rows (#1752, #1755, #1757, #1758).

### Workers, templates and the management API

- New worker templates: workflow, queue, Analytics Engine and R2 (#1796, #1816). Multi-service app catalog stacks, starting with Plausible (#1792).
- D1 databases and K2 streams can be renamed in place (#1725).
- Op-acceptance responses include a status pointer (#1842). Worker version identifiers and active state are clearer, and publish/activate responses carry a deployment-state pointer (#1864).
- Validation errors name the offending keys, never their values (#1867).
- Template and deployment readiness are signalled (#1860). Container creates that claim no hostname are flagged (#1863).
- K2 streams, vectorize indexes, flagship apps and legacy cell logs are scoped to their own resource kinds (#1670, #1674, #1678, #1668).

### Containers and data

- Public PostgreSQL TLS is verified with a platform CA (#1729). Existing PostgreSQL containers migrate to an app role (#1711). Existing MySQL-family volumes are remediated on redeploy (#1713).
- Migration cutover is bound to confirmed endpoints (#1683), and volumes must be ready before quiesce (#1664).
- D1 transfer artifact quotas are fully enforced (#1710). Generic D1 ops are serialized against pending work (#1738), and duplicate D1 inserts no longer happen (#1807).
- Volume backup object digests are verified at completion (#1696). Backups are deleted and flagged by their recorded destination (#1694).

### Security fixes

- Sealed secrets are bound to their storage coordinates (#1831). Rotated build registry credentials are retired (#1830).
- Authorization is rechecked inside mutations and after waits (#1806), credential scope is rechecked on start and preview resume (#1700), and version-skew capability and auth edges are closed (#1809).
- GitHub webhooks are bound to their App (#1677). Detection previews require bound installations (#1679). Forge label approval DNS and backup S3 DNS are pinned (#1790, #1812).
- Step-up is required for preview link token reveals and team notification secrets (#1667, #1672).
- Credential generation and comparisons are hardened (#1826). Metrics series and meter rollups are purged on team and worker deletion (#1717, #1719).
- Release pipeline: mutable workflow and Dockerfile frontend refs are pinned, base image inputs are validated, the bootstrap signer is pinned, and template-manifest dispatch is restricted to main (#1712, #1824, #1825, #1828).
- Boundary validation is aligned across plane, console and updater (#1801). The updater redacts access-key env values in failure output (#1705). A forced `.env` rewrite enforces owner-only mode (#1695).

### Reliability and performance

- Plane stability batches bound locks, scans, retries, downloads, MCP, alert and ingest paths, and background metrics work (#1649, #1655, #1657, #1660, #1680, #1745, #1811).
- Git deployments and backups reconcile after lease expiry (#1797). Interrupted compose deploys and lost webhook secrets recover (#1813). Webhook ordering is enforced and closed previews are tombstoned (#1805).
- The cell-ops pull honours its limit with fair delivery buckets and carries the tenant (#1681, #1859). Cell endpoint literals the runtime parser rejects are refused (#1803), and hello ingress resolves from the registered cell endpoint (#1858).
- The backup runner bounds execution, sockets, heartbeats and response reads, and cancels wedged pipelines (#1663, #1688, #1698, #1716, #1724).
- The git runner enforces a kernel-bounded build workspace and fixes five stability defects (#1644, #1676). The build runner logs safe diagnostics and accepts VM-mapped workspace ownership (#1721, #1855).
- The cell router hardens route-index polling and bounds held upstream reconnects (#1658, #1665). The updater batches nine stability fixes (#1654).
- The installer bounds unstable operations, hung probes and downloads, and `ofctl doctor` no longer fails healthy Containers and pinned-bind installs (#1669, #1697, #1728, #1744).
- The publication fixpoint uses an indexed worklist (#1666).

### Docs

- The docs site moved into this repository and was refreshed against the current implementation (#1829).
- New guides: container overlay platform requirements, manual containers and builds enablement, and an MCP terminal walkthrough (#1846, #1851, #1865).

## 2026-12-14 — 0.17.0: release signing moves to the default branch

0.17.0 changes how releases are authorized and signed, and carries 33 reviewed fixes and features since 0.16.1. The Runtime pin is still OpenFlare `10e3f08` (`of-v0.1.21`). Read the upgrade notes first: an existing install cannot update to 0.17.0 through its in-panel updater.

### Upgrade notes

- **Install or upgrade to 0.17.0 manually, with the new bootstrap.** Releases are now dispatched from `main` and signed with the default-branch workflow identity (`release-images.yml@refs/heads/main`) instead of the tag ref. The installer, updater and one-line bootstrap of 0.17.0 trust only that identity, and the updater of 0.16.1 and earlier trusts only the old tag-ref identity. So 0.16.1's updater rejects 0.17.0's evidence. Run the 0.17.0 one-line installer (or `scripts/install.sh` from the 0.17.0 release) on each existing install once. Later releases update through the panel as before (#1647).
- **Release publishing is gated by the `release-publish` environment.** A pushed `v*` tag no longer starts a release. `scripts/cut-release.mjs` creates the tag and dispatches the release workflow from `main`. That run then waits for a release actor to approve the deployment. The npm publish workflow takes `NPM_TOKEN` from that environment only (#1647).
- **Client IPs behind cell-router:** the all-in-one stack pins `cell-router` to `OF_CELL_ROUTER_IP` (default `172.31.42.248`) and trusts it for client IP resolution. Request logs, Observability, `cf-connecting-ip` and `request.cf` now show the real client address instead of the router's. If that address collides with something on your compose network, set `OF_CELL_ROUTER_IP` before updating (#1605).

### Console and observability

- The per-worker Logs tab now uses the Observability explorer, locked to that worker. It gains the Events and Invocations views and the invocation drawer (#1606).
- Management-API operations for KV, R2, D1 and queues appear in a new Observability Operations view (#1331).
- Environment variables can be edited, and secrets replaced, in place (#1639).
- The container volumes Used column shows the bytes each cell reports (#1640).
- An unbound Git deployments card starts collapsed until **Connect repository** is clicked (#1638).
- The volume backup history dialog no longer discards valid responses (#1336).

### Containers and data

- Pre-cutover migration rollback now actually compensates. It supersedes migration-owned data movement, removes and proves removal of the target shadow, and republishes the frozen deployment on the source. Target volume data is retained (#1333).
- Public cross-cell migration creation fails closed with 501 until a production executor can advance `planned` migrations (#1338).
- Archiving a stopped container's volume requires the cell's `containerStoppedVolumeArchive` capability (#1335). Restore staging volumes are bound to their exact docker volume target (#1343).
- New MariaDB template databases keep root local and advertise a database-scoped user (#1370). Public PostgreSQL hints use `sslmode=require`, and the PostgreSQL template serves TLS (#1340).

### Security fixes

- D1 export creation and export download URL minting require MFA step-up (#1642).
- GitLab and Gitea connections are claimed per team, like GitHub App installations (#1641).
- Legacy R2 public domains recorded without DNS proof are downgraded and re-challenged (#1332).
- PostgreSQL egress DNS validation also covers Hyperdrive credential rotation and PG HTTP endpoint writes (#1607).
- Tenant metric labels are validated against worker placement history (#1369).
- The git runner proves its artifact root is contained in the job workspace (#1371).
- Equal advisory feed revisions must carry identical payloads (#1372).
- The real-install verification workflow runs only on `main` dispatches by admins or maintainers (#1643).

### Reliability and performance

- The build runner bounds its post-push secret scan, sweeps leaked build networks, retries failed cache layouts and recovers its cleanup paths (#1645).
- Git-runner and BuildKit disk budgets account for held-open bytes and inodes (#1334).
- Durable-object binding resolution is indexed in the publication fixpoint (#1342). Compose entry-name collision handling is linear (#1375).
- Plane stability fixes: build-context downloads are read once, bounded and deadlined. Retention sweeps and manual prunes share one pass. Member credential and policy writes are atomic. Second-factor and recovery-code sign-ins no longer turn bookkeeping failures into 500s. Notification channels commit with their subscriptions. The SSE log tail drops frames for a stalled consumer instead of buffering them (#1648).
- The build runner reads registry responses under a byte cap and deadline, uses a per-chunk idle deadline for build-context downloads, and retries failed idle worker stops with backoff (#1646).
- Git fetch and checkout run under the per-job workspace byte and entry budget (`GIT_BUILDER_WORKSPACE_LIMIT_BYTES`, `GIT_BUILDER_WORKSPACE_LIMIT_ENTRIES`). That budget is now shared by clone-time and build-time writes, so a repository that used to fit may fail with `GIT_CLONE_LIMIT_EXCEEDED` if its checkout plus build output exceeds the limit. Raise the limits if that happens (#1650).
- More plane stability fixes: op long-polling stops on client disconnect and backs off. R2 public-access changes commit atomically with their sync. A lost D1 op no longer wedges its database once the op's expiry passes, and new D1 ops get a default one-hour expiry. Two D1 transfer-artifact leaks are closed. The services catalog no longer holds most of the connection pool. Queue pull and ack no longer take the exclusive cell lock. Queue sends accept an idempotency key (body `idempotencyKey` or the `Idempotency-Key` header) (#1651).
- The git runner bounds payload reads, build-context scans, catalog requests and forge DNS lookups, and Docker reconciliation always reaches cleanup (#1652).
- The backup runner keeps response deadlines active while it reads bodies, validates multipart completion before recording an offsite copy, retries success reports instead of contradicting them with a failure, and journals upload keys before retention deletes anything (#1653).
- `of-k8s-check` handles `endPort` ranges, named ports and empty port lists in probe coverage (#1373).

## 2026-12-14 — 0.16.1: first published 0.16 release

0.16.1 is the first 0.16 release with published images: the `v0.16.0` tag was cut but its release validation failed before any image was pushed, so no `v0.16.0` images exist. Upgrade straight to 0.16.1 and read the 0.16.0 notes below, including its upgrade notes, which apply unchanged. The Runtime pin is still OpenFlare `10e3f08` (`of-v0.1.21`).

### Fixes

- **Build cache reuse ratio:** the base-image `FROM` step is no longer counted as a cacheable step. BuildKit never reports it as cached, so a fully reused rebuild was shown as `7/8 steps reused` instead of 100% (#1337).
- **Build runner cache mode on all-in-one:** the build runner's workspace and cache roots are mounted at the same absolute path inside and outside the container, so BuildKit workers started through the host Docker daemon find their state (#1337).
- **Build secrets with a private-CA registry:** `BUILD_RUNNER_REGISTRY_CA_FILE` is now trusted by the build runner process too, not only by the BuildKit daemon. Before, the post-push secret-leak scan could not verify such a registry, and every build carrying a secret failed with `BUILD_SECRET_SCAN_FAILED` (#1337).
- **Generated builds with the build cache:** auto and generated builds no longer fail with `BUILD_CACHE_IDENTITY_INVALID` when per-project caching is on. The cache identity now uses the strategy and template the runner resolved, not the unresolved claim (#1337).
- **Backup downloads:** the 0.16 change that creates backup artifacts with private permissions (#1075) made them unreadable to the plane, so every download from the console or API would have failed with 409. No published release had this. Artifacts are now readable by the plane's group as well (mode 0640, `BACKUP_ARTIFACT_GID`), and still not by other users (#1337).
- Release validation now builds the git runner from source with the pinned CLI, gives it a private workspace root, and routes the contract provider's PostgreSQL fixture through the tenant gateway endpoint required by Runtime `10e3f08`, and accepts cell-router's held 503 + `Retry-After` answer for a dead upstream (#1337).

## 2026-12-14 — 0.16.0: staged volume restores, container migration cutover, runtime policy settings, and a security hardening sweep

0.16.0 moves the Runtime pin to OpenFlare `10e3f08` (`of-v0.1.21`) and bundles about 200 reviewed changes since 0.15.2, most of them security hardening from an audit pass. Read the upgrade notes before updating: backups without an encryption recipient now fail closed, and re-running the remote worker node installer needs an explicit ingress bind.

### Upgrade notes

- **Backups now require encryption.** When `OPENFLARE_BACKUP_AGE_RECIPIENTS` is empty, `backup-runner` refuses every backup job instead of writing a plaintext archive that contains `state/.env` and `PLANE_SECRETS_KEY`. Configure an age recipient before updating, or set `OPENFLARE_BACKUP_ALLOW_PLAINTEXT=1` to keep plaintext artifacts deliberately (#1114). Operator backup deletion now also removes artifacts and offsite copies (#1201).
- **Remote worker nodes bind tenant ingress to one interface.** `scripts/install-node.sh` resolves the bind from the persisted `.env`, `--bind`, or the route to `--trusted-cidr`, and refuses wildcard binds without `--allow-wildcard-bind`. The node compose file requires `OF_BIND` and no longer falls back to `0.0.0.0` (#1263).
- **New volume mounts at or under `/run` are rejected.** Containers saved with such a mount keep running and keep being published (#1200).
- **Database templates use least-privilege accounts.** New PostgreSQL template containers advertise a non-superuser `app` role, and new MySQL ones keep root local with a database-scoped application user. Existing containers keep their current connection strings (#1298, #1302).
- **Kubernetes manifests** pre-create the `of-cron-leader` Lease, drop the `create` verb from the cell-controller Role, and stop automounting its ServiceAccount token outside the multi-replica overlay. `of-k8s-check` now requires full `restricted` security contexts on every container (#1258, #1077).

### Containers and backups

- **Staged volume restores:** the plane mints a non-destructive prepare operation that validates an archive into staging on the target cell, and mints the destructive apply only after confirmation bound to that stage. Prepare payloads carry no object-store credentials or decryption secrets (#789). The matching Runtime protocol ships in this pin with the cell capability still reported as off.
- **Cross-cell migration cutover:** manual or automatic confirmation, volume movement through staged target restores, route and public TCP switchover, and a stopped source copy retained for a configurable grace window (#1181, #1317).
- Containers have a configurable stop timeout (#808), and the plane image ships a curated catalog of fourteen boot-verified application templates (#846).
- Database connection hints are chosen per port, and cleartext public hints are omitted for Redis, MongoDB, MariaDB and MySQL without verified TLS (#1245, #1063, #1056).
- Registry credentials are emitted with their owning tenant, and worker-version images are scoped to their registry credentials (#1316, #1178).
- Custom domains are capped per container and per team (#1080).

### Plane, console and edge

- **Runtime policy settings:** administrators can change log privacy, built-in alert thresholds, data and metric retention, SMTP delivery and session lifetimes under Settings → System settings, without a redeploy (#1312).
- **Upgrade hold:** tenant requests that arrive while an update recreates of-host wait at cell-router and are delivered afterwards instead of failing with 502 (#1315).
- A DNS-proof challenger can now take over a hostname held only by an unverified pending claim, and pending challenges are listed in hostname views (#1262, #1319). Re-releasing a hostname within the same team no longer extends its cooldown (#1191).
- DNS-only edges render an explicit empty forwarded-header trust list (#1329).
- The build runner exposes loopback-only build-cache metrics (#854), and the console lists declared Analytics Engine datasets (#1061).

### Security hardening

This release closes a broad set of audit findings. Highlights:

- **Authorization and tenancy:** GitHub installation ownership on worker git bindings, team-scoped observability reads, PG tenant management scoped to the pg resource, DNS proof for R2 public bucket domains, cell report identities scoped to the reporting cell, platform-managed workers refused on version and config routes, and CLI login codes bound to the approver's live credential (#842, #845, #847, #851, #1035, #1314, #856, #1057, #1182).
- **Step-up and sessions:** step-up for private-key and render-input reads and for installation updates, MFA regeneration re-checked inside its transaction, and expired authorization-code replay revokes its grants (#853, #855, #1159, #1064, #1306).
- **Network boundaries:** non-public CIMD IP literals, TLS probe targets and network-path health checks are rejected, git clones use a vetted DNS address, and Kubernetes egress and probe policies are tightened (#1058, #1062, #1066, #1047, #1243, #1247, #1250, #1257).
- **Resource bounds:** size, count and time caps on Dockerfiles, artifact manifests, log files, compose folding, tar metadata, restore archives, release and installer downloads, websocket tunnels and snapshot payloads (#1032, #1034, #1033, #1040, #1120, #1305, #1253, #1300, #1307, #1288, #1133, #1163).
- **Secrets handling:** secrets masked with a linear-time scan, backup artifacts and node secrets created with private permissions, client IPs scrubbed from log metadata, and credentials redacted from installer, reconcile, updater and S3 error output (#1070, #1075, #1204, #1039, #1036, #1194, #1195, #1196).
- Release publishing requires protected-environment authorization, and npm publish actions are pinned to commit SHAs (#852, #1042, #1097).

## 2026-12-12 — 0.15.2: upgrade fix for installs with a GitHub App

0.15.2 fixes upgrades to 0.15.x on installs that configured a GitHub App for git deploy. Read the 0.15.1 and 0.15.0 notes below, including their upgrade notes, which apply unchanged. The Runtime pin is still OpenFlare `9661abb`.

### Upgrade fix

- **The plane no longer crash-loops on a GitHub App private key it cannot read.** On installs created before 0.15, the key is root-owned with mode 0600 and the plane runs as uid 1000. In 0.15.0 and 0.15.1 the boot-time legacy App import threw, the plane restarted until the runtime stage failed with `plane is unhealthy`, and the updater rolled the upgrade back. The import now logs and skips unreadable or empty credentials, and git deploy keeps working through the existing secret reference. New installs and reconfigures hand the key to the plane uid. To have an existing install import its App into the console-managed store, run `chown 1000:1000 <config root>/secrets/github_app_private_key` (#810).

### Builds, containers and updater

- Completed image builds are checked against the team's image storage quota (#801), and build images and terminal build rows are garbage-collected (#800).
- During a staged rollout the updater no longer re-gates dependencies that belong to another stage (#807).
- Operators can supply their own application template catalog for standalone containers (#806).

## 2026-12-11 — 0.15.1: release gate fixes, app previews, console-managed GitHub Apps, and request body logging

0.15.1 supersedes 0.15.0, whose release gate failed before any image was published. Read the 0.15.0 notes below, including its upgrade notes, which apply unchanged. The Runtime pin is still OpenFlare `9661abb`.

### Git deploy and console

- **Standalone app previews:** pull requests build and tear down preview deployments, and the preview's status and URL are reported back to the pull request (#739, #749).
- The plane now receives the GitHub App private key it needs to mint installation tokens (#751).
- The console shows Durable Object usage and cost estimates (#743).
- **Pull request preview controls** on standalone app settings: opt in, set the preview TTL, manage preview-only variables, and list, approve, retry, share or tear down previews (#763).
- **GitHub Apps from the console:** create and install a GitHub App for git deploy without hand-editing configuration (#759).
- **Request body logging (opt-in):** a worker version can enable masked request body capture. The plane re-applies the masking rules at ingest, enforces size caps, and shows the body in the invocation drawer. The `PLANE_LOGS_REQUEST_BODY=off` instance switch strips captured bodies (#783).
- The generated worker config is listed last in the file view, and file rows stay on one line (#778).

### Plane, builds and deploy

- **Conditional polls:** unchanged route-index and desired-snapshot polls are answered with `304 Not Modified` instead of rebuilding the payload, and the cell-router revalidates with the returned ETag (#773). Route-index revisions are tracked per input table and carry a per-database epoch, so a restored database cannot reissue an ETag that routers already saw (#781).
- **First-party build registry:** an opt-in `builds` compose profile starts a digest-pinned registry behind an auth shim (per-team repository ACL and storage quota) together with the build-runner. The default profile is unchanged, and image builds stay off until configured (#785).
- Traffic analytics: deploy forms now set the analytics token and the cell-controller collector section, so per-hostname analytics reach the plane (#624).
- Cross-cell container migrations have real cutover and rollback executors (#733).
- Standalone containers can be stopped and started: a stopped desired state and stop/start API keep the container's configuration while it is not running (#786).
- Template image digests for MongoDB and Redis are refreshed (#784).

### Security

- The internal GitHub App installation-token endpoint now requires the calling runner to hold a live claim on the deployment job or commit-status delivery it names, scoped to the requested installation and repository. A runner credential alone can no longer mint tokens for arbitrary repositories (#780).

### Fixes

- A queued image build that the plane cannot cancel at boot no longer crashes the plane. The boot-time sweep logs the error and keeps serving (#754).
- The build network's bridge gateway is now added to the egress deny list on Docker 28 hosts, which omit an auto-assigned gateway from the network inspect output (#756).
- Release gate fixes: the matrix fixtures for Hyperdrive and Postgres work under the Runtime's private-origin guard, the real metric matrix supports plane-only scenarios, and the build network test no longer relies on traffic between containers on the build bridge (#755, #761, #762). The all-in-one backup drill expects the manifest entry, and the invocation-metrics check waits for the usage meter to settle before taking its baseline (#764, #770). Tests also cover R2 public-bucket serving and real-machine installs (#742, #745).
- Release pipeline: image legs built with provenance and SBOM attestations resolve their config digest from the registry, and the all-in-one e2e lanes retry third-party image pulls (#787, #779). The real-install lane verifies the published `ofctl`, the stable bootstrap URL is documented, and installer tests cover reinstall, pull failure and compose parity with the updater (#771, #769, #775, #772). A seeded scale and soak suite covers the plane (#718).

### Upgrade notes

- Since 0.15.0, the Runtime provider refuses Hyperdrive and Postgres origins that resolve to private, loopback or link-local addresses. To allow private origins on purpose, set `OF_ALLOW_PRIVATE_PG_ORIGIN=1` on `of-provider`.

## 2026-12-10 — 0.15.0: Durable Object restore fixes, app image builds and git push-to-deploy, and plane hardening

0.15.0 moves the Runtime pin from OpenFlare `dbd8df0` to `9661abb`. The most important change is in Durable Object storage durability; operators running SQLite-backed Durable Objects should upgrade.

### Durable Objects (Runtime)

- **A healthy local DO directory is no longer rolled back to an older snapshot.** The restore path previously treated some intact, newer local SQLite directories as corrupt and replaced them with the last uploaded snapshot, losing writes made since. Restore now classifies the local directory (live, intact, newer, corrupt) and replaces it only when the remote snapshot has a strictly newer epoch; ambiguous cases fail closed with 503 instead of discarding data, and any replaced directory is kept as a `.replaced-bak` copy (OpenFlare #403, #468).
- **DO snapshots are scheduled for newly seen classes,** S3 snapshot uploads stream via multipart, superseded snapshot objects are garbage-collected after commit, and a failed upload drops its stage (#457, #479, #486).
- DO leases are released when the active generation crashes, the switch drain is bounded by the hold budget, tombstones are guarded against re-created Workers, and `uniqueKey` reuse after rename or delete is prevented (#481, #458, #429, #430).

### Containers, app builds and git deploy

- **Image builds from source.** A new build-runner image runs rootless BuildKit with per-owner worker slots, bounded cache with eviction, build-network egress policy, sealed build variables and secrets, team build quotas, cancel/supersede, build logs, and failure notifications. Verified image digests are activated on success.
- **Push-to-deploy for standalone apps** from a bound GitHub repository and branch, with repository/branch verification on bind and exact-commit build contexts.
- **Console:** create an app by drag-and-drop upload, build strategy detection with Dockerfile download, and build state on deployments.
- **Domain Connect** one-click setup for custom hostnames.

### Runtime (other)

- Per-host traffic analytics counters collected by the cell controller and pushed to the control plane.
- Host isolation hardening across containers, providers, workerd and SQL (tenant containers drop all Linux capabilities and get back a minimal baseline: CHOWN, DAC_OVERRIDE, FOWNER, FSETID, KILL, NET_BIND_SERVICE, SETGID, SETUID); tenant uid allocation without collisions; R2 client cache partitioned per owner.
- Idle queue lease writes stopped and lanes isolated in the cell controller; filesystem KV listings indexed.

### Plane and operations

- Bounded database pool and advisory-lock waits, throttled API key last-used writes, and a time-bounded retention sweep that also runs at boot.
- Cell router reuses upstreams and fails over between endpoints.
- The updater's pre-upgrade `pg_dump` timeout is configurable, and generated secrets declared in the release manifest are provisioned on install and upgrade. The installer sigstore-verifies its bootstrap.
- Images and CI move to Node 24 LTS.

### Upgrade notes

- Take a backup (`ofctl backup`) before upgrading. This release adds plane schema migrations.
- **Do not roll back the Runtime to 0.14.x after upgrading.** The older of-host can misclassify a newer local Durable Object directory and restore an older snapshot over it. If a rollback is unavoidable, stop DO Worker deploys first and keep the host data directory backed up.
- Avoid redeploying Durable Object Workers on 0.14.x hosts between now and the upgrade.

## 2026-12-09 — 0.14.1: release gate fix, app preview settings, upload-backed image builds, and cross-cell migration API

0.14.1 replaces 0.14.0, whose tag release stopped at the release resource matrix before any image or GitHub release was published. Upgrade from 0.13.0 straight to 0.14.1; everything in the 0.14.0 notes below applies. The Runtime pin stays at OpenFlare `dbd8df0`.

### Release gate

- **Release contract matrix reaches its Postgres fixtures again.** The public-only egress policy for Hyperdrive origins and Postgres HTTP endpoints rejected the matrix's in-compose fixture hosts, which failed the `hyperdrive-postgres` and `pg-query-transaction` lanes. The disposable matrix overlay now sets the existing `OF_ALLOW_PRIVATE_PG_ORIGIN=1` escape hatch. Production defaults are unchanged.

### Containers and app builds

- **Upload-backed image builds.** `POST .../containers/{name}/deployments` accepts an uploaded build context and returns `202` after enqueueing a Dockerfile build. The pending deployment and queued build are created atomically, older queued builds are superseded, the active deployment is left untouched, and the referenced context is kept from retention while the build is running.
- **In-browser build context packer.** The console can pack a dropped folder, or repack a `.zip` or `.tar.gz`, into the deterministic gzip tar the upload endpoint accepts. It applies `.dockerignore` before reading files, excludes likely secret files by default, and refuses contexts over the plane's file-count and upload limits before uploading.
- **App preview settings and records.** A git-bound container can opt into pull request previews with a TTL, idle-stop lifetime, instance preset, HTTP port, volume mode and sealed preview variables. Preview records now store app previews as well as Worker previews, and teams get an `app_previews_max` quota (default 3). Previews are not built or run yet.
- **Cross-cell container migration API.** Operators can plan a migration of a standalone container to another cell, read its step evidence, request a pre-cutover rollback, and confirm cutover bound to the planned endpoint-diff digest. Planning freezes the active deployment and preflights the target cell first.

### Internal

- The plane cell transaction adapter is split into standalone-state, hostname and D1 modules, and the worker lifecycle admin routes move to their own module, with no behavior change.

### Upgrade notes

- These changes add plane schema migrations on top of 0.14.0's. As with 0.14.0, `ofctl rollback` refuses to roll a 0.14.1 plane back to 0.13.0. Take a backup (`ofctl backup`) before upgrading.

## 2026-12-09 — 0.14.0: ofctl day-2 operations and rollback, standalone container trust tiers, app build groundwork, and template password reveal

0.14.0 is the first stable release after 0.13.0. The Runtime pin stays at OpenFlare `dbd8df0`; this release changes the control plane, console, installer and updater only.

### Operator CLI, installer and updater

- **`ofctl config`, `backup` and `restore`.** `ofctl config` reads and changes non-secret day-2 configuration through the installer's existing `--reconfigure` path. `ofctl backup` drives the backup-runner manual job and copies out a digest-verified artifact. `ofctl restore` wraps `scripts/restore.sh` in a two-step prepare/confirm flow.
- **Operator-triggered rollback.** The updater gains `POST /v1/rollback` and a read-only preview, and `ofctl rollback [--to TAG]` drives them. Only the previous release recorded by the latest succeeded upgrade is admitted. The rollback needs exact confirmation, is refused while another job is active, and is refused when the plane schema changed between the two releases. Data is never restored automatically. `--dry-run` prints the planned action without creating a job.
- **The updater replaces the installed `ofctl` after a verified upgrade.** Once the release train converges, the updater downloads the target tag's `ofctl` and checks the published sha256 and the sigstore bundle with the pinned cosign verifier. It then atomically replaces the binary at `OPENFLARE_OFCTL_PATH` (default `/usr/local/bin/ofctl`). A failed replacement is logged but does not undo a successful platform upgrade.
- **Standalone container trust tiers.** Installs choose an explicit `single-owner` or `shared` tier, and the choice is carried through install, reconfigure, compose, upgrades and `doctor`.
  - `single-owner` prefers gVisor and falls back to `runc` with a warning.
  - `shared` fails closed unless both gVisor and enforceable disk quotas are present.
  - Switching tiers explains the recreation and security consequences and requires confirmation before anything is changed.
- **Volume backups before host-level changes.** When `--reconfigure` changes the derived `of-container-runner` flags, including a disk-quota flip, the installer first takes one protected backup of each live standalone volume. Containers are stopped for the backup by default. `--host-change-backup live` skips the stop, and `--skip-host-change-backup` is an explicit, confirmed opt-out.

### Containers

- **Reveal template database passwords on demand.** `POST /api/v1/cells/{cellId}/teams/{teamId}/containers/{name}/secrets/{key}/reveal` returns the generated password of a template database container, plus connection strings rendered with it.
  - Access uses the existing container-write boundary and the new `containers.secret.reveal` step-up action (sensitive reads).
  - MCP is refused.
  - Responses are `no-store`, and the audit record never contains the value.
  - The console app overview has a Show/Hide control, and the create banner no longer says the password can never be read again.
- **Clearer public TCP allow-lists.** The expose dialog explains CIDR notation with single-address and internet-wide examples, and says that `0.0.0.0/0` or `::/0` needs explicit confirmation. The plane returns actionable messages for malformed CIDRs and for a missing `confirmOpenToInternet`.
- **Resumable cross-cell migrations (control-plane state).** Migration attempts are persisted as a state machine that survives control-plane crashes and resumes through stored idempotency state. Every transition emits a migration event and a platform audit record. Real cell operations will be connected later.
- **Image build deployment schema.** This adds the queue and deployment metadata schema that build enqueueing will use. Standalone deployment objects now expose lifecycle and source metadata. Existing deployments migrate as active image deployments, and rows that cannot be deployed are ignored by rollback and desired-state rendering.

### App builds and git deployment

- **Detection previews.** The plane previews `openflare-app-build` detection without building anything, in two places:
  - For a GitHub App repository branch and root directory, it reads the tree through the installation token instead of cloning. The result includes Dockerfile presence and a port hint.
  - For an uploaded build context, a bounded tar parser streams the stored archive without extracting it. This endpoint keeps the upload route's authorization and fails closed while `PLANE_IMAGE_BUILDS` is off.
- **CLI upload card in New app.** The source chooser shows the `of apps deploy` command for the selected cell and team. The new read-only `GET /api/v1/image-builds/settings` endpoint reports whether image builds are enabled and returns the upload limits.
- **Generalized repository binding targets.** A git repository binding can now target either a Worker or an app/standalone container. Existing bindings migrate as `target_type='worker'` and behave as before. Responses add a normalized `target` object and keep the legacy Worker fields. Enqueue, redeploy and preview remain Worker-only for now.

### Analytics and console

- **Per-hostname traffic analytics (control-plane half).** This adds:
  - a bounded minute-snapshot ingest channel, with idempotent storage and daily rollups;
  - a team-scoped read API;
  - a per-project Top Paths opt-in;
  - a Worker Analytics tab in the console.

  The cell runtime still does the counting.

- **Console polish.** The Alerts page and the firing-alert banner follow the console's page, form and table conventions and show readable alert details. On the Worker Deployments tab, "Compare versions" is now a per-row dialog, and the raw publication history section has been removed.

### Security

- **Public-only egress for Hyperdrive and Postgres endpoints.** The control plane rejects non-public hosts for Hyperdrive origins and Postgres HTTP endpoints.
- **Reduced container agent capabilities.** In the all-in-one container overlays, `of-container-agent` and `of-container-runner` drop all default Linux capabilities and add back only `NET_ADMIN`.

### Upgrade notes

- This release adds plane schema migrations for analytics, git binding targets, image build deployments and container migrations. `ofctl rollback` therefore refuses to roll a 0.14.0 plane back to 0.13.0. Take a backup (`ofctl backup`) before upgrading.

## 2026-12-09 — 0.13.0: member API keys, the ofctl operator CLI, passkey step-up security, and standalone container operations

0.13.0 is the first stable release after 0.12.1. It advances the Runtime pin to OpenFlare `dbd8df0` and carries the standalone-container public TCP repairs needed for a multi-network all-in-one cell: the TCP ingress now sees runner socket state, and the container gateway keeps DNS running while retrying an HTTP bind conflict.

### Access and authentication

- **Member API keys (`ofp_`) let members automate within their own access.** Members create labelled, expiring keys in Workspace → Security → API keys, optionally narrowed to teams and `<resource>:read|write` scopes. Creation requires a verified console session (`aal=2` with a second factor, password re-authentication without one); plaintext is shown once and only the hash is stored. Every request intersects the member's current teams/roles with the key's team and scope subsets, while master-only, console-authentication and credential-minting surfaces remain closed. Operators can list/revoke keys and set the feature policy (enabled, maximum expiry, active keys per member); member revocation or factor reset revokes that member's keys. Creation, revocation and use denials are audited without secret material, and creation emits the `auth.member_api_key.created` notification.

- **Passkeys (WebAuthn) as a second factor.** Settings → Two-factor authentication registers, names, renames and removes passkeys (several per principal, up to 20), alongside or instead of the authenticator app. Sign-in offers the passkey first, with the app and recovery codes as fallbacks. Registration re-asks the password; user verification is required, attestation is `none`; challenges are kept by the plane, bound to the session and purpose, single-use and valid for 5 minutes; signature-counter regressions are refused unless the authenticator always reports zero. Recovery codes come with the first factor of either kind. Removing the last factor still ends other sessions and the member's MCP grants; removing one of several does not.

- **New setting `CONSOLE_PUBLIC_ORIGIN`** (plane) — the console's origin as browsers open it, for example `https://console.example.com` (`http://localhost` for development). It is the passkey relying party. Unset, passkeys are unavailable and the console explains why; an invalid value stops the plane at startup. Passkeys stay bound to that origin.

- **API:** `POST /api/v1/auth/mfa/passkeys/options`, `POST /api/v1/auth/mfa/passkeys`, `PATCH`/`DELETE /api/v1/auth/mfa/passkeys/{id}` and `POST /api/v1/auth/verify/options`. `POST /api/v1/auth/verify`, `DELETE /api/v1/auth/mfa/totp` and `POST /api/v1/auth/mfa/recovery-codes` also accept `{method: "passkey", response}`. Sign-in and session responses report `secondFactorMethods`; `GET /api/v1/auth/mfa` reports `passkeys`.

- **Changing `CONSOLE_PUBLIC_ORIGIN` changes the passkey relying party ID.** Passkeys registered under the old origin stop working; users whose only factor is a passkey need a recovery code, a member reset by the admin, or the admin break-glass reset. Make sure recovery codes are on hand before moving the console.

- **Step-up confirmation for protected actions.** With a second factor enrolled, protected management actions ask the console session to confirm it again: the console opens a shared "Confirm it's you" dialog (passkey, authenticator code or recovery code), retries the request once confirmed, and shows an error when it is cancelled. The step-up policy introduced in 0.12.0 is now enforced: per action `grace` (a confirmation within 1–60 minutes, default 5, covers it) or `always` (a single-use token bound to the session, action and request path, valid for two minutes). The default Recommended preset protects CLI login approval, API key creation and MCP consent among others.

- **Settings → Security → Step-up** (admin only) picks a preset (Recommended, Strict, Off) or sets each action, the grace window, whether a factor is required to enroll (`requireEnrollment`), whether sign-in asks for it, and whether member credentials may skip step-up. Always-protected actions (the policy itself, adding or removing a factor, regenerating recovery codes, resetting a member's factor) cannot be turned off.

- **API:** protected requests may answer `403 OF_STEP_UP_REQUIRED` with the action, mode, resource path and the methods the caller can use; `POST /api/v1/auth/verify` and `POST /api/v1/auth/verify/options` accept `purpose: "step_up"` with `action` and `resource`, and the verify answer is now either a sign-in result (`token`) or a step-up result (`purpose: "step_up"`, optional `stepUpToken`, sent back as `x-openflare-step-up`). `requireEnrollment` limits factorless sessions to enrollment routes (`403 OF_ENROLLMENT_REQUIRED`). The master token, API keys, worker tokens and MCP calls are not asked for a step-up; a member's `ofm_` credential is refused on protected actions unless the policy allows it.

- **Audit and notifications:** `auth.step_up.succeeded`, `auth.step_up.failed` and `auth.step_up.denied` audit events, and an `auth.second_factor.repeated_failures` notification when repeated failed confirmations lock a principal.

- **Team `workersMax` is now enforced.** Worker creation (API, git previews, Browser Run and R2 public-access system Workers) refuses a new Worker once the team is at its limit, with `409 OF_TEAM_QUOTA_WORKERS` (previews are marked `QUOTA_BLOCKED`). `null` now means unlimited. **Migration:** teams without an explicit quota keep the default of 100 Workers, which was previously reported only; before upgrading, check team usage and raise `workersMax` (or set it to `null`) for any team at or above its limit with `PATCH /api/v1/teams/{teamId}`.

### Operator CLI and release operations

- **`ofctl` is the operator CLI for a self-hosted Docker all-in-one installation.** It ships from this repository under the same release tag and signing as the images, and runs as root on the server it manages. `ofctl install` keeps the existing installer flow (including `--non-interactive` and a new `--config FILE` replay of non-secret answers); `status` reports release, service health, updater state and certificate expiry (`--json`); `start`, `stop`, `restart` and `logs` use the installation's exact env file, profile and overlay resolution; `upgrade` delegates to the updater's own job, lock and admission path; `uninstall` keeps volumes and the config root unless `--purge-data` is confirmed.
- **One-line bootstrap.** Stable releases now publish `ofctl`, `ofctl.sha256` and `ofctl.sigstore.json`, plus a small `install` bootstrap that resolves the tag, verifies the sha256, installs to `/usr/local/bin/ofctl` and runs `ofctl install`. `install.sh` remains as a compatibility shim and release asset.
- **The updater refreshes the installed CLI after an upgrade.** Once the release train converges, the updater downloads the target tag's `ofctl`, verifies its published sha256 and sigstore bundle with the pinned verifier, and atomically replaces the host file recorded in `OPENFLARE_OFCTL_PATH` (default `/usr/local/bin/ofctl`) through a dedicated mount. A failed replacement is logged on the job and leaves the existing binary in place; the mismatch notice in `ofctl upgrade` remains the fallback.
- **Fail-closed guards.** The installer refuses to run when a Compose project named `openflare-all-in-one` already has containers but no installation env file, and prints the inspection command instead of adopting or removing anything. A release-packaged `ofctl` refuses day-2 actions on an installation pinned to another release, except `upgrade`, `doctor` and `status`.
- **Day-2 configuration and backups.** `ofctl config get` and `ofctl config set` read and change non-secret configuration through the installer's existing `--reconfigure` path; secrets, the release pin and installation layout keys stay on their own supported paths. `ofctl backup` enqueues the same manual backup job the console uses and copies a digest-verified artifact with a fresh sidecar. `ofctl restore --prepare` validates an archive into staging and writes a plan; `ofctl restore --confirm --plan` re-verifies the unchanged bytes and applies it through the existing `scripts/restore.sh` procedure.

### Application builds and git deployment

- **Application framework detection and generated Dockerfiles.** The new pure `openflare-app-build` package resolves an app build to exactly one strategy, detects supported frameworks from a relative file list plus bounded file reads, and renders versioned production Dockerfiles. The same detector can run against a Git tree, packed upload or checked-out build context.
- **Monorepo path routing.** Push deploys are routed per service: each binding's `rootDirectory` and new `watchPaths` globs decide whether a push deploys that service, skips it, or forces every service. Compare/credential failure falls back to deploying every service, and skipped services remain visible in deploy history with an auditable reason.
- **Durable commit statuses.** GitHub, GitLab and Gitea commit statuses now go through a durable plane outbox rather than best-effort inline runner calls. Deployment and preview-only states produce status rows that a trusted runner claims and retries with backoff when a provider is unavailable.
- **Build-context upload intake.** The plane accepts gzip build-context uploads into dedicated short-lived object storage with digest retry idempotency, team quota, audit metadata and TTL cleanup. The endpoint is additive and fails closed while `PLANE_IMAGE_BUILDS` is off; no build is enqueued yet.
- **Build cache policy model.** The new pure `openflare-build-cache` module defines cache identity, secret generations, metadata validation, size accounting, eviction planning and the no-prune source scan. It is not wired into a build runner yet.

### Containers and backups

- **Container templates are data files.** The five database templates now live in `templates/<id>/template.yaml`, validated by a JSON Schema, with the plane catalog generated from them. Templates declare inputs and outputs (database, volume, generated password, host, port, user, URL, CLI and bindable env names), a `minEngine` that hides them on older planes, and optional retirement replacements that send new installs to a live line while existing deployments get a migration notice. CI checks the generated artifacts, a nightly job resolves every image through the registry manifest API, and a weekly amd64/arm64 job installs every default template, waits for health, runs its declared check and tears it down.

- **Mediated read-only container exec.** Team deployers (when member container deploys are enabled), master tokens and `containers:write` keys can run fixed read-only templates through `POST /api/v1/cells/{cellId}/teams/{teamId}/containers/{name}/exec`: `readFile`, `listDirectory`, or `postgresDump`. There is no shell and no arbitrary argv; the plane validates the template, mints a generic `CONTAINER_EXEC` cell op with deadline and concurrency limits, audits the invocation, and returns bounded base64 stdout/stderr through `GET .../exec/{execId}` after strict ack validation; `GET .../exec` lists the 50 most recent operations without their output. Starting an operation and reading its output are the new `containers.exec` step-up action (sensitive reads). Output is capped at 512 KiB stdout and 64 KiB stderr with truthful byte counts/truncation flags. Cells must opt in with `[standalone] exec = true` and report `containerExec`; cell-init enablement is deliberately left to the runtime-pin follow-up so current pinned runtimes never see an unknown config key. This primitive is the foundation for logical database dumps and later debugging surfaces.

- **Compose import with a review gate.** The plane folds a `docker-compose.yml` into strict container specs, reports unsupported directives as blocking issues with sensitive values redacted, and returns an HMAC revision of the exact authored text. The console reviews each service and deploy requires the same revision, so a file edited after review is refused.
- **Rollback state is frozen and confirmed.** Standalone container deployments freeze the resolved spec, image digest metadata and encrypted environment snapshot. Rollback uses a planner preview plus exact confirmation before restoring the frozen spec, variables and secrets, with configurable deployment-history retention.
- **Staged restores, protected backups and pre-deploy gates.** Container volume backups gain an exhaustive payload-facts registry, staged restores with an explicit apply step, and retention/deploy guardrails. Protected restore points are never pruned, an optional per-volume policy can make a deploy wait for a successful pre-deploy backup, backup creation is single-flight, and runner network waits/endpoint egress are bounded.
- **Standalone lifecycle deletion is repaired.** Deleting a container no longer blocks project/environment cleanup through a non-null environment foreign key; soft-deleted containers are detached while rollback/audit state is retained.
- **The TCP ingress overlay mounts the runner socket directory.** The all-in-one standalone-containers compose overlay now gives `of-tcp-ingress` the runner status/socket mount it needs to follow public TCP port mappings.
- **The container gateway tolerates HTTP port conflicts.** In the pinned runtime, gateway DNS startup is independent from the HTTP listener: an HTTP `:80` bind conflict is logged and retried in degraded mode rather than preventing DNS and later gateway recovery.
- **Public TCP installer contract.** With standalone containers enabled the installer requires a specific local IPv4 for `OF_TLS_BIND`; when unset it detects the primary egress IPv4 and writes it to the env file. This prevents wildcard docker-proxy listeners on `0.0.0.0:80` from covering future bridge gateway addresses. **Upgrade note for existing installations:** the updater deliberately does not rewrite the env file. If an existing standalone-container installation has no `OF_TLS_BIND`, set it to the host's specific primary IPv4 before upgrading/recreating Traefik.

### Domains, metrics, data and integrations

- **User-defined metric alert rules.** Teams and operators are no longer limited to the four compile-time alert rules: `GET/POST/PATCH/DELETE /api/v1/metrics/alert-rules` manages threshold rules over any metrics bucket — plain or ratio-of-two metrics, optional counter rate, per-label match/groupBy and a "for" duration with the same slot semantics as the built-ins. Team rules are written by team deployers and constrained to the container/tenant buckets with the team label forced server-side; platform-global rules need the master admin token. Rule identity (bucket/metric/denominator) is immutable after creation. Firing and resolving notify through the new `alert.firing` / `alert.resolved` notification events (subscribable per channel), and disabling or deleting a rule resolves its open alerts on the next round. Rules are bounded (50 per team, 200 subjects per rule, a per-round subject and time budget) and isolated: a failing rule is logged and keeps its alert state, and never stops the built-in alerts. The console gains an Alerts page for rule management and alert state.
- **Binding subrequest metering is wired end to end**, so binding-mediated usage is reflected in the same accounting path as direct Worker subrequests.
- **D1 insert tab.** The console D1 table view has an "Add data" flow for inserting rows. D1 operation creation is serialized to avoid conflicting intake state.
- **MCP improvements.** The plane hardens management execution, adds task guides, an access-request tool and a plugin manifest, and refuses duplicate CLI auth codes per challenge.
- **Traefik certificate import and retry isolation.** Existing Traefik `acme.json` certificates can be imported, and TLS retry state is isolated from container deployment reconciliation.
- **Structured request/error observability.** The plane generates request correlation ids, propagates bounded context through requests/background work, attaches stable `errorId` values to JSON errors, exports redacted structured errors through a bounded non-blocking queue, and shows returned error ids in the console.

### Runtime and supply-chain hardening

- **Runtime pin advances to OpenFlare `dbd8df0`.** Beyond the container-gateway fix, the pinned runtime includes mediated read-only container exec support, typed JSON variables, standalone overlay listeners kept on loopback, orphaned volume-backup spool sweeping, provider egress/buffer hardening, time-travel/dump fixes, runtime CVE regression reproductions, and an expanded `of` command catalog with destructive-command confirmation.
- **Release and updater hardening.** Release evidence, cosign downloads and GHCR tag listings are bounded; cached update checks and job saves are race-safe; updater/git-runner failure redaction is bounded; forge egress is pinned and redirects are disabled.
- **Browser runner tokens are sealed at rest** and compared in constant time. Console static-file errors are handled, tokens are hidden from script output, and security headers/stale polling were tightened.

## 2026-12-08 — 0.12.1: console two-factor authentication and release gate repairs

0.12.0 was tagged but never published: its release security gate failed before any image was pushed. 0.12.1 carries everything in 0.12.0 plus the changes below. Upgrade from 0.11.x straight to 0.12.1, and read the 0.12.0 upgrade notes too.

- **Console two-factor authentication.** The admin and team members can add a TOTP authenticator app as a second factor, with ten single-use recovery codes. With a factor enrolled, a password sign-in opens a restricted session that can only finish the sign-in at the new `/sign-in` second step; any other route returns `403 OF_SECOND_FACTOR_REQUIRED`. Settings (and Workspace for members) has a Two-factor authentication panel. The master admin can reset a member's factor with `DELETE /api/v1/members/:login/mfa`, and a break-glass command inside the plane container clears the admin's own factor. New routes: `GET /api/v1/auth/mfa`, `POST`/`DELETE /api/v1/auth/mfa/totp`, `POST /api/v1/auth/mfa/totp/confirm`, `POST /api/v1/auth/mfa/recovery-codes` and `POST /api/v1/auth/verify`. Enrolling, removing and regenerating need a console session.
- **A member with two-factor authentication can no longer use its `ofm_` credential outside console sign-in.** As a Bearer token on the management API (directly or through the console) it gets `403 OF_MEMBER_CREDENTIAL_REQUIRES_SESSION`, audited as `auth.member_credential.refused`, and the MCP OAuth authorize page refuses it. Confirming a factor revokes the member's MCP OAuth tokens and unredeemed codes made from the credential. Members without a factor are unchanged.
- **Migration:** before a member turns on two-factor authentication, scripts and integrations that use its `ofm_` credential should move to a member API key (`ofp_`) from the member console, narrowed to the teams and scopes needed.
- **The release security gate runs again.** Its quality job now builds the contract-matrix report that the test-counter check reads and strips terminal colour codes before counting, and the full resource matrix's provider fixture reuses the `[vectorize]` store the all-in-one config already ships instead of refusing to start. Both broke the 0.12.0 release; neither changes what ships.

## 2026-12-07 — 0.12.0: container volume backups, public TCP and more database templates, D1 CSV import, Vectorize storage, and signed releases

- **Standalone containers become Apps** in the console, with opt-in public TCP exposure, PostgreSQL/Redis/MySQL/MariaDB/MongoDB templates and a complete detail page, plus scheduled volume backups to S3 with console-managed retention.
- **Console sign-in uses server-side sessions** instead of browser Basic auth; plain-HTTP access from non-loopback origins is refused.
- **Credential-issuing routes are master-only**: API keys can no longer mint cell, edge-router or worker tokens.
- **Release evidence is now signed** with Sigstore keyless signatures, and the installer and updater verify them fail-closed.
- **Vectorize has persistent storage** in the Docker all-in-one, remote-node and Kubernetes topologies.
- **D1 imports CSV** through the existing transfer artifact and IMPORT path.
- **Five more notification channels**: Telegram, ntfy, Pushover, Lark and Mattermost.
- **Runtime pin advances to OpenFlare `9215aa4` (`of-v0.1.19`)**, which removes the experimental WebSocket detach/reattach path. Kubernetes cells must drop `[ingress.websocket] hibernation` and `hibernationReplayBytes` before upgrading; the shipped configs already do.

### Notification channels

- **Telegram, ntfy, Pushover, Lark and Mattermost notification channels** join webhook/Slack/Discord/Gotify/email. Telegram uses the canonical Bot API `sendMessage` URL with `chat_id` in the query string, Pushover carries the application token and user key as query parameters, and ntfy publishes JSON at the server root with optional `?auth=` credentials for protected topics; Telegram and Pushover credential parameters are lifted into the request body at delivery time so they never appear in a request line, while ntfy's `?auth=` stays in the publish query string as the ntfy docs define it. Lark renders plain-text custom-bot messages and Mattermost renders Slack-shaped markdown. Every new kind is sealed at rest, masked in display, validated for shape at create/patch time, and covered by renderer unit tests plus end-to-end delivery tests.

### Backups

- **Container volume backups.** The console Backups page splits into _System_ and _Apps_ tabs. _Apps_ lists every standalone-container volume with its cell capability, policy and last backup; batch policies set an every-N-hours or daily-UTC schedule, an optional container stop for a consistent copy (on by default for Postgres/Redis templates), retention by count and days, and a destination. Cells archive the volume (`tar | zstd | age` to `OPENFLARE_BACKUP_AGE_RECIPIENTS`) and upload straight to S3 through plane-presigned multipart parts — S3 credentials never leave the plane. The history drawer shows the S3 key, sha256, error codes (`E_VOLUME_BACKUP_*` / `OF_VOLUME_BACKUP_*`) and a copyable `scripts/restore-volume.sh` command. New admin API: `GET /api/v1/backups/volumes`, `PUT`/`DELETE /api/v1/backups/volumes/policies`, `POST /api/v1/backups/volumes/{volumeId}/run`, `GET /api/v1/backups/volumes/{volumeId}/history`. Requires a runtime whose cells report `containerVolumeBackup` (`[standalone] volume_backup = true`, set by cell-init).
- **System backup schedule and retention are console settings.** `GET`/`PUT /api/v1/backups/settings` stores the interval, retention count and new retention days; backup-runner reads them every minute and falls back to `OPENFLARE_BACKUP_SCHEDULE_HOURS` / `OPENFLARE_BACKUP_RETENTION_COUNT` / `OPENFLARE_BACKUP_RETENTION_DAYS` (new, default 0 = off). Retention now also deletes offsite S3 copies, and the newest successful backup is never pruned.

### Containers

- **Database templates expand to MySQL, MariaDB and MongoDB.** The standalone-container template catalog gains MySQL 8.4 LTS / 9, MariaDB 11.8 / 11.4 LTS and MongoDB 8 / 7 alongside PostgreSQL and Redis, with generated credentials, connection strings and CLI hints, engine-correct data volumes and the same repository/major upgrade guard. Template major lines may now be dotted (`8.4`), matching how MySQL and MariaDB publish their release lines; minor tags inside a line stay deployable while cross-line swaps keep failing with `OF_TEMPLATE_MAJOR_UPGRADE`. MySQL and MariaDB containers open root to the cell network (`%`) because the database is a network service; reachability beyond the environment stays governed by the network policy.
- **Public TCP access (off by default).** A standalone container can expose one TCP port as plain `IP:port` (no TLS in this version) with an optional source allow-list and a "make internal" action; the plane stores the requested exposure and the cell-assigned port, and the console Public access card shows pending/active state.
- **PostgreSQL 18/19 and Redis 8 templates**, resolved to a digest at deploy time. The generated password is shown once after creation, with the internal URL and CLI command.
- **Complete standalone container detail page.** The console now reads the plane's nested detail shape, so replicas, live instances (state, restarts, start time, last exit) and runtime errors render instead of empty fields.

### D1

- **CSV import.** `POST /api/v1/cells/:cell/d1/databases/:id/import-assets/csv?table=…` streams UTF-8 CSV into an ordinary SQL import artifact that the unchanged `/import` endpoint dispatches. Import targets an existing table only; the header row supplies exact column names, and malformed quoting, arity mismatches, invalid headers and invalid UTF-8 are typed errors. The console Transfer tab gains CSV import, and the gitdeploy `of` CLI pin moves to OpenFlare `9215aa4` so `of d1 import --format csv` and the new `of containers` verbs are available in builds.
- **Kubernetes of-sql keeps 7 days of Time Travel history** (`timeTravelRetentionMs = 604800000`), matching the Docker all-in-one config; before this only the two newest snapshots were restorable.

### Vectorize

- **Docker all-in-one and remote nodes** mount a dedicated `cell-vectorize-data` volume for `of-provider` (index files) and `cell-controller` (scoped storage purge), provisioned `0700` for uid/gid 10001 by `cell-init`.
- **Kubernetes cells** get an `of-vectorize-state` PVC with the same `[vectorize]` / `[storage_purge.vectorize]` config pair, and `of-k8s-check` fails a render that wires only one half.

### API key authorization

- Routes that issue, list or revoke credentials (cell pull tokens, edge-router tokens and per-worker `ofw_` tokens) now require the master admin token. Scoped API keys, including `*` and `of login` keys, get `403 OF_CREDENTIAL_MASTER_ONLY` there, and worker tokens can no longer be issued with an expiry more than 90 days out. Automation that minted these tokens with an API key must switch to the master token.
- Groundwork for console two-factor authentication: a step-up action catalog and an operator policy at `/api/v1/auth/step-up/*` (master token only, audited). Nothing enforces the policy yet.

### Release security

- **Sigstore keyless signing.** Release builds sign `install.sh`, `image-digests.txt` and every train image with GitHub Actions OIDC, and bind the digest record to the release commit. The installer and the updater verify the signatures against the exact per-tag workflow identity before pulling anything, and fail closed with `E_RELEASE_SIGNATURE_*` / `E_COSIGN_*` / `E_RELEASE_COMMIT_*`. Unsigned releases are invisible to the updater. `OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS=1` is a loud escape hatch, and `OPENFLARE_SIGSTORE_TRUSTED_ROOT` and `OPENFLARE_COSIGN_BIN/URL/SHA256` support air-gapped installs.

### Runtime and deployment

- **WebSocket detach/reattach removed.** The Kubernetes `of-host.toml` configs drop `[ingress.websocket]` hibernation keys, and the `OpenflareDoSessionsFailReattach` alert is gone from the runtime VMRule, matching OpenFlare `9215aa4`.
- **Remote-node install fix.** `install-node.sh` now substitutes the scale-to-zero placeholders that the shared templates gained, and golden render tests plus `docker compose config` validation catch future drift.

### Console

- **Session-based sign-in replaces browser Basic auth**: the console has a real `/sign-in` page and issues a revocable server-side session in an HttpOnly `__Host-of_session` cookie, with sign-out and session listing/revocation under `/api/v1/auth/`. Sign-in from a plain-HTTP origin other than loopback is refused with `OF_CONSOLE_INSECURE_ORIGIN`, so reach the console over HTTPS (or a loopback tunnel) before upgrading.
- **Apps** replace the Containers nav item: standalone containers now live under `/apps` with a source chooser on `/apps/new`, worker-declared container classes appear on a new Containers tab of their worker, and every old `/containers/*` URL redirects to its new location. API paths do not change.
- Browser Run quick actions and the attach form have field borders again; metric charts use smooth curves with a light fill; Cells, Hosts, Backups, API Keys and Audit log move under a Settings popover in the side nav; dialog field rows stay inside the dialog; several off-theme controls now use theme tokens, guarded by a new UI lint crawl in CI.

### Testing

- New end-to-end coverage for multi-node enrollment and routing, D1 query metrics, migrations ledger and Time Travel, R2 against the external object store, invocation metrics, worker logs, custom-domain edge materialization and workflow restart durability.

## 2026-12-07 — 0.11.1: worker publication and standalone-container firewall hotfix

- **Fix worker publication after upgrades across the `vrt` → `of` rename.** Schema apply now migrates databases whose `plane_workers.runtime` default or rows still carry the pre-rename label, so upgraded and newly inserted workers are projected as `OF` again. Publication also fails closed with `409 OF_PUBLICATION_TARGET_MISSING` when the targeted active worker is absent from the signed `compute.desired` payload, instead of reporting success for a worker the cell cannot serve.
- **Fix the standalone container agent image.** The runtime contract pin advances to OpenFlare `ad3d19c` (becoolme/openflare#314). `openflare-container-agent` now includes the native nftables userspace, explicitly selects the nftables iptables backend, and carries `cap_net_admin` on both `/usr/sbin/nft` and the xtables helper; `of-container-gateway` carries `cap_net_bind_service`, firewall spawn errors name the missing program, and the read-only bridge IPv6 sysctl is best-effort after the nftables anti-spoofing rules. Standalone container firewall reconciliation no longer retries forever on a missing `/usr/sbin/nft`, and the gateway can bind ports 53/80 with only its declared container capability.
- **Console container management polish.** Container forms keep link buttons readable, top-align hint rows and render instance-preset resources without overflow; registry credential creation and rotation use the shared form layout, wrap scope correctly and no longer appear stuck while rotating.

## 2026-12-06 — 0.11.0: `of` identity rename, pull-request previews, notifications, and D1 operations

- **This is a breaking upgrade train.** `vrt` identifiers and data identities move to `of` without a compatibility fallback; read the first subsection before upgrading.
- **Git deployment expands beyond GitHub** with a provider abstraction plus GitLab and Gitea connections, including self-hosted instances, and Workers can now deploy isolated pull-request previews.
- **Notifications are end-to-end** for deployment, backup, certificate, cell and quota events through generic signed webhooks, email, Slack, Discord and Gotify, with a retrying Postgres outbox, redaction, audit records, test delivery, API and console management.
- **D1 operations expand** with Time Travel in Console, streaming export/import artifacts, and privacy-preserving per-minute query insights.
- **The management plane gains an OpenAPI 3.1 contract, a platform audit log, and control-plane support for Workers AI bindings.**
- **Security and operability hardening** covers meter ownership attribution, sealed pre-upgrade dumps, non-root untrusted builds, restore checksum verification, domain takeover defenses, digest-gated updater offers and a read-only `install.sh doctor` health report.
- **Browser Run and console correctness improve** with artifact transport for large results, safer quick-action state, queue/op encoding fixes, compact charts and cron/detail-page polish.

### Breaking: `vrt` naming retired in favor of `of`

- **Every remaining `vrt` / `Vrt` / `VRT` identifier is renamed to `of` / `Of` / `OF`, with no compatibility fallback.** This covers environment variables (`VRT_*` → `OF_*`), HTTP headers (`x-vrt-*` → `x-of-*`), error codes, config files (`vrt-host.toml` → `of-host.toml`, `vrt.toml` → `of.toml`), Postgres tables and roles, the Kubernetes namespace, metric names, the `.vrt` state directory, and image/binary names. Operators must rename their env vars and config files before upgrading.
- **Data identities change too.** Resource-ID derivations (`of-d1:`, `of-q:`, `of-do:`, `of-wf:`, `of-k2:`, `of-vx:`), the workflow coordination key, the of-sql segment magic (`OFSEG001`) and KV/R2 cursor/upload hash domains now use `of`. Existing cells cannot read data written under the old identities; treat this release as a fresh install or migrate data out and back in.
- The reserved service-entrypoint prefix is now `Of` / `of`, reserved only as a whole word (`OfWaituntilProbe`, `of_x`, bare `Of` are rejected; `offer`, `Office` stay valid). Any tenant entrypoint matching that rule must be renamed.
- Published `becoolme/workerd` release tags (`vrt-YYYYMMDD-sha`) are immutable and keep their names; new fork releases are tagged `of-YYYYMMDD-sha` from the fork's `of` branch.

### Git deployment providers

Git deployment is now provider-based rather than GitHub-only. GitLab and Gitea join GitHub, including operator-managed connections to self-hosted instances. Connection secrets remain server-side, webhook ingress is routed explicitly at the all-in-one edge, and the runner reports commit status back through the provider abstraction.

### Pull request previews (Workers)

Projects with a git binding can opt in to per-PR preview Workers at
`pr-<n>--<worker>.<preview zone>` for GitHub and Gitea pull requests and
GitLab merge requests. Opened, reopened and pushed PRs build the head
(idempotent per project, PR and head SHA); closed or merged PRs tear the
preview down while the record stays visible. Previews are off by default,
expire after a TTL (default 7 days), count against a per-team `previewsMax`
quota (default 10) and are swept by `PLANE_PREVIEW_SWEEP_INTERVAL_MS`.
Fork PRs wait for a maintainer to approve the exact head SHA (console, API or
an approval label). Previews never receive production variables, secrets or
build secrets, only preview-marked variables; shared resource bindings,
crons and consumers are refused unless opted in. Preview hosts are token
gated at the cell router by default, the `pr-<n>--` name and host label are
reserved, and the runner reports an `openflare/preview` commit status. New
management routes live under `…/git-deploy/preview-settings` and
`…/git-deploy/previews`, with a console panel in Worker settings. Set
`PLANE_PREVIEW_DOMAIN` to choose the zone. See `docs/previews.md`.

### Notifications

- **Add notification channels (generic webhook, Slack, Discord, Gotify and email).** Operators and teams can
  subscribe to these events:
  - `deploy.succeeded` and `deploy.failed`;
  - `backup.failed`;
  - `cert.expiring` and `cert.failed`;
  - `cell.offline` and `cell.recovered`;
  - `quota.threshold` at 80% and 100% of a monthly quota.

  Channels and how they behave:
  - Channels live per team, or installation-wide for operator events. You
    manage them from the console's new Notifications page or through
    `/api/v1/notifications/...` and
    `/api/v1/teams/{teamId}/notifications/...`. API keys use the new
    `notifications` scope; team deployers manage their own team's channels.
  - Events go through a Postgres outbox (`plane_notification_deliveries`)
    with leased claims, exponential backoff, and terminal
    `delivered`/`failed` states. Delivery is retried for up to 8 attempts or
    24 h, and terminal rows are pruned after 45 days.
  - Payloads are secret-redacted before they are stored, using the same
    redaction module as the audit log.
  - The B5 job sweeper also resolves stuck outbox rows, and a backup job it
    reaps emits `backup.failed`.
  - Channel mutations are recorded in the audit log as
    `notification.channel.*`, without URLs, recipients or secrets.

  Generic webhooks:
  - Each body is signed with `x-openflare-signature:
v1=HMAC-SHA256(secret, "<timestamp>.<body>")`.
  - The secret and URL are sealed with `PLANE_SECRETS_KEY`.
  - Requests go only to globally routable addresses, through the plane's
    single SSRF guard (`outboundUrl.ts`). Self-hosted GitLab/Gitea base URL
    checks now use the same module, which additionally refuses documentation,
    benchmarking, transition-range and IPv4-mapped/compatible literals there.
  - DNS is resolved and pinned, redirects are refused, and requests use a
    10 s timeout and 64 KiB caps.

  Slack, Discord and Gotify channels:
  - Render the same redacted event into Slack Block Kit `plain_text` blocks,
    a mention-safe Discord embed, or a Gotify priority message and post it to the provider's webhook URL.
  - Treat the URL itself as the credential: it is sealed, path-masked in API
    and console responses, and rotated by patching in a replacement URL rather
    than by OpenFlare HMAC secret rotation.
  - Share the generic webhook SSRF egress policy, retry outbox, delivery log
    and synchronous test action.

  Email uses `PLANE_SMTP_*`. Without SMTP, email channels are refused with
  `OF_SMTP_NOT_CONFIGURED`.

  `upgrade.failed` is reserved but not emitted yet, because the updater does
  not report to the plane. See `docs/notifications.md`.

### Data operations, API, and console

- **D1 Time Travel is available in Console.** The D1 detail page gains bookmark reads, a dry-run restore flow and restore history over the existing plane/cell/runtime time-travel machinery.
- **D1 export/import runs through a streaming artifact chain.** Export and import artifacts carry digest/byte attestations in a content-addressed store (up to the 256 MiB cap), with admin API and Console surfaces; import assets upload first and bind to their dispatch operation.
- **D1 query metrics gain history.** Cells report per-database reads/writes, rows, error classes and latency histogram deltas; the plane stores them in resource-bucket series, exposes `queryHistory` and 24-hour overview totals, and renders missing data as null rather than fabricating zeroes.
- **D1 query insights are privacy-preserving and end-to-end.** Per-database opt-in is signed into desired state, cells report bounded literal-free per-minute query-shape buckets, and the plane serves typed query/settings APIs for Console. Empty or incomplete latency cases render honestly instead of masquerading as data.
- **Workers AI bindings have control-plane support.** Plane validation accepts the AI binding literal, signed desired state carries the minimal `{ "type": "ai" }` wire shape, and use is gated on the runtime `ai` capability bit. Upstream selection and credentials remain cell-level operator configuration, never part of a signed deploy.
- **The management API has a machine-readable OpenAPI 3.1 contract.** The committed `docs/openapi.json` is generated from the live route table, served at `GET /api/v1/openapi.json`, and protected by CI drift and breaking-change gates.
- **A platform audit log records administrative mutations.** Actions are classified from route templates with explicit overrides, payloads are secret-redacted, and operators can read the log through a master-only API and a Console page.
- **Browser Run and console correctness improve.** Large quick-action results use artifact transport, action buttons remain busy through execution, queue send handles binary payloads correctly, encoded op polling is fixed, and cron/detail pages, compact metric charts and collapsible job errors are polished.
- **The cell runtime contract advances to OpenFlare `e974934`.** The pinned runtime carries the `of` rename, Workers AI binding support, D1 query metrics/insights and export/import execution paths, container-agent packaging fixes and Browser Run artifact transport. The artifact-capable CLI pin used by git deploy images advances to the same upstream commit, keeping the trusted builder CLI on the post-rename `of-local` package required by the release image build.

### Security

- The updater's pre-upgrade Postgres dump is now sealed with age when
  `OPENFLARE_BACKUP_AGE_RECIPIENTS` is set: `pg_dump` streams straight into
  `age` and lands as `<job>-postgres.sql.age` (0600) in the updater volume, so
  no plaintext dump touches disk. Invalid recipients or an age failure stop
  the upgrade before any mutation instead of falling back to plaintext.
  Automatic rollback never reads the dump, so the identity stays offline.
  Without recipients the dump stays plaintext (0600) and the job log warns.

- Meter ingest checks worker ownership: a usage entry is kept only when the
  reporting cell owned the worker for the whole batch window. Ownership comes
  from the new append-only `plane_worker_placements` table, maintained by
  triggers on `plane_workers` and kept after a worker is deleted, so late
  usage for deleted or moved workers stays with the cell that ran it. The
  batch response adds `accepted` and `rejected` counts. Existing workers are
  backfilled on schema apply; late batches for workers deleted before the
  upgrade are dropped.

- Untrusted git builds now run inside the already isolated builder container as the numeric non-root identity `1000:1000` by default. Build-spec validation rejects missing, named or malformed users; bind-mounted build inputs are ownership-mapped without following symlinks; and `0:0` remains only an explicit operator opt-out.
- Backup artifacts now carry sha256 sidecars, including S3 uploads. `restore.sh` verifies the checksum before decrypting or extracting, refuses mismatches even when `--skip-verify` is present, and requires an explicit escape hatch only for pre-change archives without sidecar evidence.
- Hostname lifecycle and edge rendering are hardened against takeover and stale routing: deleted hostnames leave short-lived release tombstones, route indexes include only verified/route-enabled hostnames on live cells, standalone containers block deletion of their cell, and TLS materializer convergence failures fail the compose healthcheck instead of silently serving stale state forever.
- Email delivery upgrades Nodemailer from the vulnerable 6.x line to 10.6.0; the production dependency audit is clean at the high-severity gate used by the release workflow.

### Operations

- **Add `install.sh doctor` (alias `--doctor`).** A read-only post-install
  health report for Docker all-in-one installs. It checks DNS, origin TLS
  certificates (FAIL within 14 days of expiry), edge → cell, cell → plane and
  runner → plane connectivity, backup job recency and offsite upload results,
  clock skew, disk, memory and container health. It prints PASS/WARN/FAIL lines
  with remediation hints, masks secrets, takes no install lock and exits 1 on
  any FAIL. See `docs/operations.md`.

- **Update discovery is digest-evidence gated.** A release becomes visible to panels only when its exact-tag `image-digests.txt` downloads, parses and covers the complete twelve-image train; candidates are checked newest-first so a broken newer publish cannot hide the newest complete train, and legacy cache entries written before this evidence check are invalidated.
- Cloudflare installation prerequisites are documented for operators preparing DNS/API access before the one-click install.

## 2026-12-06 — 0.10.2: Containers reconcile and updater repair hotfix

- **Fix Containers-enabled upgrade reconcile.** Intentional escaped shell parameter expansion in the Containers egress-interceptor command is no longer misclassified as unresolved Compose interpolation, allowing forward reconcile and rollback validation to proceed.
- **Add `install.sh --repair-updater`.** The release-packaged installer can now repair only the updater container from outside a broken updater: it reads the existing installation env, preserves Containers/Standalone overlay selection, refuses active updater jobs, verifies the updater image against release digest evidence, recreates only updater, and waits for health without editing the checkout or authoritative image pin.

## 2026-12-05 — 0.10.1: Containers updater bootstrap hotfix

- **Fix the Containers overlay updater bootstrap deadlock.** Updaters now activate overlay-implied Compose profiles during service discovery and profile-independent compose queries, so Containers-enabled all-in-one installations pass preflight instead of failing with `vrt-host` depending on an undefined `vrt-container-agent`. Scale-to-zero and edge-mode compose operations use the same overlay-aware profile set.
- **Document the operator-only updater bootstrap.** Because the defect exists in the already-running updater, `docs/upgrades.md` now documents how to pull and recreate only the `v0.10.1` updater image without editing the authoritative env pin, then use the normal in-panel upgrade path for the rest of the release train.

## 2026-12-05 — 0.10.0: standalone containers, private registries, scale-to-zero, release supply-chain enforcement

- **Standalone long-running containers** are now end-to-end: projects and environments, strict container specs, private registry credentials, create/patch/deploy/rollback/restart APIs, domains, volumes, write-only vars/secrets, runtime status ingestion, container logs, per-environment internal DNS, container-to-Worker internal ingress, and a console experience covering the unified list, creation wizard, detail tabs, logs, variables, domains, volumes, deployments, settings, and worker-related containers. Cells advertise the capability only when the pinned runtime and opt-in all-in-one overlay are present; unsupported cells fail closed instead of pretending the feature exists.
- **Worker Containers and version configuration are truthful in Console.** Files shows a generated read-only `openflare.config.json` projected from the active immutable version, source redeploys inherit the active version through `baseVersionId`, binary `data`/`wasm` modules are preserved instead of corrupted, long editors scroll internally, and Deploy → Version settings can edit container instance resources and max-instances with bounded validation. Container and worker detail pages now link across the binding relationship.
- **Tenant scale-to-zero is console-controlled for Docker all-in-one cells.** It defaults on with a ten-minute idle timeout, renders into `vrt-host.toml`, persists through installer reconfigure, and can be enabled or disabled from Settings only after typed confirmation. The updater performs the mutation as a logged job, preserves the same-release compose contract, recreates the runtime chain in order, and reports progress/failure honestly.
- **Custom hostnames gain a real TLS verification lifecycle.** The plane actively probes verified hostnames with SNI, certificate-chain and name validation; persists untested/pending/active/failed verdicts with typed failure kinds; exposes an on-demand TLS check; and the console renders issuance progress, expiry, stale verdicts, concrete errors, and remediation hints. Managed wildcard hostnames and unverified hostnames are explicit 409s rather than fake probe results.
- **Release-image supply-chain enforcement is fail closed.** Installer and updater download the exact target release's complete twelve-image digest evidence, require exact first-party release tags, pre-pull forward-compatible service images, verify local `RepoDigests` including aliases, reject malformed/missing/conflicting evidence, and pin shipped third-party images as `tag@sha256`. Release verification and installer tests cover the same contract; cosign/Sigstore is documented as a future externally-bootstrapped design rather than a circular half-implementation.
- **Installer and updater correctness hardening** closes the correctness gaps found in the release/incident audit: release runnability is verified before traffic-bearing DNS mutation, DNS write permission is proven with a bounded TXT probe, concurrent DNS changes are re-read before mutation, installer-managed directories have strict ownership/mode contracts, release checkouts publish atomically, postgres-volume recovery deadlocks fail closed with explicit choices, install-lock pid reuse is classified conservatively, restore never shell-sources archived `.env`, external command inputs are constrained, and Cloudflare CIDRs are validated before entering `.env`.
- **API-key authorization is route-template based.** Tenant-controlled path parameters can no longer masquerade as resource segments, `teams:write` cannot rewrite member grants, `cells:read` cannot read render-inputs, and unrouted/master-only surfaces fail closed. Scoped keys can introspect themselves at `/api/v1/identity` without widening authority, asynchronous operations are authorized from their stored resource kind, and secret-bearing backup/build/error paths mask credentials including multiline values.
- **Analytics Engine and data-plane wiring advance.** Shipped all-in-one and k8s configs now wire the object-store placement needed for AE parquet sync and DO placement, cell-controller receives the matching objstore config so analytics query ops execute, and the render checker enforces the lockstep. The e2e matrix now exercises real Hyperdrive pg-wire queries across sslmode/sslrootcert behavior and real durable-object data-plane paths instead of only control-plane 200s.
- **Console and operator UX polish** includes unified page panels/toolbars, registry-credential management, project/environment navigation, release-note display across upgrade intervals, active upgrade/edge-job spinners, consistent form controls, and the header logo's reduced-motion-aware flame animation.
- **Browser Run lands as a capability-gated control-plane and console feature.** Teams get an immutable singleton `BROWSER` binding backed by a per-team system runner, authenticated content/screenshot/pdf quick actions over the pinned runtime bridge, dedicated `browser-run` API-key scopes, encrypted execution tokens, and a console page; unauthenticated browser-session control is deliberately not exposed.
- **Metrics move to a bounded SQLite store with host/container visibility.** Worker, tenant, cell, resource, host, and container samples use tiered raw/5-minute/1-hour retention; missing points stay null, high-cardinality overflow is explicit, billing CPU remains in Postgres, and alert state survives restart. The plane can ingest optional host and standalone-container usage reports; Console gains Hosts and per-container metrics pages plus disk, memory, silent-cell, and container-memory alerts. The derived `plane-metrics` volume is intentionally outside the backup set.
- **Runtime and CLI pins advance together** to OpenFlare `3b519e0`: the cell images carry the standalone-container protocol, runner, routing, gateway, per-network ingress, runtime-status relay, log shipper, and current CLI/local-dev fixes and the Browser Run bridge; the artifact-capable `of` CLI pin includes scoped-key `whoami` introspection and the local dev/bundler fixes on current runtime main.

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
