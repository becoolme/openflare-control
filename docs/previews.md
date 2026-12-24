# Pull request previews

A project — a Worker with a git binding — can build every open pull request
(GitHub, Gitea) or merge request (GitLab) into its own short-lived Worker at
`https://pr-<n>--<worker>.<preview zone>/`. Previews are **off by default**
and are turned on per project.

The first sections describe the implemented Worker preview lifecycle. The
[Container app previews](#container-app-previews-design) section is a design
for issue #526: it extends the same model to git-sourced standalone container
apps without enabling any code path by itself.

## Lifecycle

| Provider event                                                    | Result                                                                                    |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| opened, reopened, synchronize (GitLab: open, reopen, update+push) | Build and deploy the PR head. A repeated delivery for the same head SHA is deduplicated.  |
| closed or merged                                                  | Tear the preview down: Worker, hostname, preview variables. The record stays as `CLOSED`. |
| labeled with the approval label                                   | Approves a waiting fork preview at its current head SHA (see below).                      |

Only pull requests targeting the binding's production branch are previewed.
Idempotency is keyed on (project, PR number, head SHA): a new push supersedes
the previous preview job and rebuilds the same preview Worker; reopening a
closed PR starts a new preview record.

Closing is final for delivery ordering too. Once teardown has finished, the
terminal preview row is a tombstone: a delayed pre-close `synchronize`
delivered for the first time afterwards is recorded as ignored and does not
recreate the preview Worker/container, its hostname, or a deployment for the
closed PR's code. Only an explicit reopen starts a fresh lifetime. After a
plane-side ending (`DELETED`, `EXPIRED`, `ORPHANED`), the tombstone covers
the exact torn-down head; a genuinely new push to a still-open pull request
recreates the preview.

The runner fetches the provider-maintained head ref (`refs/pull/<n>/head`, or
`refs/merge-requests/<n>/head` on GitLab), which also covers fork heads, and
then verifies the exact head SHA. If the PR moved between the webhook and the
clone, the build fails with `GIT_COMMIT_MISMATCH`; the next `synchronize`
event builds the new head.

Statuses:

| Live                | Meaning                                                                          |
| ------------------- | -------------------------------------------------------------------------------- |
| `AWAITING_APPROVAL` | Fork PR, no build until a maintainer approves the exact head SHA.                |
| `QUOTA_BLOCKED`     | The team is at its concurrent preview quota.                                     |
| `BLOCKED`           | Could not be created: name or hostname in use, no preview domain, draining cell. |
| `ACTIVE`            | Preview Worker exists; builds run per head SHA.                                  |
| `TEARDOWN_PENDING`  | Being removed.                                                                   |

Terminal (kept for history, listed with `state=all`): `CLOSED`, `EXPIRED`,
`DELETED`, `ORPHANED`.

## Safety model

- **Forks are never built automatically.** A fork PR waits in
  `AWAITING_APPROVAL`. A maintainer approves it in the console or API (the
  request must carry the head SHA they reviewed; a different SHA is refused
  with `409 OF_PREVIEW_HEAD_CHANGED`) or applies the configured approval
  label. Every new fork commit needs a new approval. Fork detection fails
  closed: an unknown head repository counts as a fork.
- **No production secrets.** Preview builds run with no build environment, and
  the preview Worker receives only the variables configured in the project's
  preview settings. Production vars, secrets and build secrets are never
  copied.
- **No shared production resources by default.** A preview version may use
  plain vars, secrets, static assets and Durable Objects of its own classes.
  KV, R2, D1, queue producers, service bindings and Hyperdrive are refused
  unless the project sets `allowResourceBindings` (they then point at the same
  resources as production). Crons, queue consumers, tail consumers, containers
  and Durable Object bindings to another Worker's classes are always refused.
- **Closing is final for deploys.** Once a preview enters `TEARDOWN_PENDING`
  — the PR closed, previews were turned off, or the preview was deleted — any
  of its deployments still in flight is refused at activation instead of
  serving revoked code at the preview hostname for the rest of the teardown
  window. The status still counts as live for quota and sweeping until the
  resources are actually gone.
- **Protected by default.** `accessMode: TOKEN` publishes the preview host to
  the edge with a token policy. The cell router answers `401` unless the
  request carries the token (`?openflare_preview_token=` once — exchanged for
  an `HttpOnly; Secure; SameSite=Lax` cookie with a redirect that strips it —
  the cookie, or the `x-openflare-preview-token` header). Share links come
  from `POST …/previews/{id}/link`; only the token hash is published to the
  edge. `accessMode: PUBLIC` disables the gate.
- **Hostnames never squat on user names.** The preview host is claimed through
  the normal hostname machinery as a managed, verified hostname. The
  `pr-<n>--` label is reserved: user custom hostnames of that shape under the
  preview zone or the Worker base zone are refused, Worker names with that
  prefix cannot be created, and a hostname already owned by someone else
  blocks the preview (`BLOCKED`) instead of being taken over.
- **Plane-owned Workers.** Preview Workers are hidden from Worker lists and
  refuse `PATCH`/`DELETE` through the Worker routes
  (`403 OF_PREVIEW_MANAGED`); manage them through the previews API.

## Lifetime, quota and sweeping

- `ttlSeconds` (default 7 days, 1 hour to 90 days) is renewed on every build.
  The sweeper marks expired previews `EXPIRED` and tears them down.
- The team quota `previewsMax` (default 10, `PATCH /api/v1/teams/{teamId}`
  with `{"quotas":{"previewsMax":n}}`) caps live previews per team. Over quota
  the preview is recorded as `QUOTA_BLOCKED`; retry it with `approve` once a
  slot is free.
- The sweeper also tears down previews whose project binding disappeared
  (removed binding or deleted production Worker) as `ORPHANED`, tears down
  live previews of projects that turned previews off as `DELETED`, and
  retries every teardown left in `TEARDOWN_PENDING`. Turning previews off
  through the API tears down that project's live previews immediately.

## Commit status

Preview statuses use the `openflare/preview` context (production builds keep
`openflare/git-deploy`) and travel through the plane's durable commit-status
outbox. Every deployment state and the blocking preview states
`AWAITING_APPROVAL`, `QUOTA_BLOCKED` and `BLOCKED` produce a row; a trusted
runner claims and delivers it with the forge credentials it holds. Failed
deliveries retry with exponential backoff, and the latest delivery state is
shown with the deployment events. On success the status links to the preview
URL.

## Configuration

| Variable                          | Default                   | Purpose                                                                                             |
| --------------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------- |
| `PLANE_PREVIEW_DOMAIN`            | the default Worker domain | Zone for `pr-<n>--<worker>.<zone>`; needs wildcard DNS/TLS.                                         |
| `PLANE_PREVIEW_SWEEP_INTERVAL_MS` | `300000`                  | Orphan/expiry sweep interval for pull request and saved-version previews; `0` disables the sweeper. |

Webhooks: GitHub needs the `pull_request` event on the App; GitLab needs
"Merge request events"; Gitea needs "Pull Request" (and "Pull Request Label"
for label approval).

## API

All under `/api/v1/cells/{cell}/teams/{team}/workers/{name}/git-deploy`
(`git-deploy:read` for GET, `git-deploy:write` otherwise; members and worker
tokens have no access):

| Method | Path                        | Purpose                                                                                                         |
| ------ | --------------------------- | --------------------------------------------------------------------------------------------------------------- |
| GET    | `/preview-settings`         | `enabled`, `ttlSeconds`, `approvalLabel`, `accessMode`, `allowResourceBindings`, `environment`, `previewDomain` |
| PUT    | `/preview-settings`         | Partial update. `environment` uses the build-environment shape; secret values are write-only.                   |
| GET    | `/previews?state=live\|all` | Previews of this project, newest first.                                                                         |
| GET    | `/previews/{id}`            | One preview.                                                                                                    |
| POST   | `/previews/{id}/approve`    | `{ "headSha": "<40 hex>" }` — approve a fork head or retry a blocked preview.                                   |
| POST   | `/previews/{id}/link`       | Share URL carrying the access token.                                                                            |
| DELETE | `/previews/{id}`            | Tear down now (`DELETED`).                                                                                      |

The console shows the same under **Worker → Settings → Pull request
previews** once the Worker has a git binding.

## Saved Worker version previews

Any saved Worker version (not only git-sourced versions) can be smoke-tested
at its own preview URL before production traffic is moved to it. Creating a
preview clones the chosen version into a plane-owned Worker named
`vp-<version-slug>-<digest>-<worker>` and serves it at
`https://vp-<version-slug>-<digest>-<worker>.<preview zone>/`. The slug is the
version id reduced to `[a-z0-9-]` (`v` when nothing is left), and the 8-hex
digest covers the team, the Worker name and the version id, so two teams with
the same Worker name and version id get different hostnames. Production
hostnames and the active version pointer are never changed.

- **Access and lifetime.** Previews are token-gated by default
  (`accessMode: TOKEN`): `?openflare_preview_token=` is exchanged for an
  `HttpOnly` cookie by the cell router, exactly like pull request previews.
  `accessMode: PUBLIC` disables the gate, making the URL unauthenticated while
  the preview runs with copied production secrets and shared bindings. Because
  that is a deliberate exposure, the create call refuses PUBLIC unless it also
  carries `confirmProductionExposure: true` (`400 OF_CONFIRMATION_REQUIRED`
  otherwise). `ttlSeconds` defaults to 24 hours and is bounded to 5 minutes
  through 30 days. `POST …/link` reveals a share URL and is the
  `workers.version_preview.link` step-up action.
- **One live preview per version.** Repeating the create call for the same
  Worker and version returns the existing live preview. A preview past its
  TTL expires on the sweeper; deleting it, deleting the source Worker/version
  or removing the version marks it `EXPIRED` or `ORPHANED` and removes the
  preview Worker, hostname, vars and secrets.
- **Copied configuration.** The preview gets the saved version's bundle and
  bindings, the version's vars snapshot, and the base Worker's current secrets
  so a candidate that depends on them behaves like production. Crons, queue
  consumers and tail consumers are not copied, so a preview never duplicates
  production side effects. Durable Object bindings to the Worker's own classes
  are cloned to preview-only classes.
- **Quota and visibility.** Saved-version previews share the team
  `previewsMax` quota with pull request previews and count as preview Workers
  toward `workersMax`. Preview Workers are hidden from Worker lists, refuse
  management through the general Worker routes (`403 OF_PREVIEW_MANAGED`),
  and the reserved hostname shape cannot be claimed by user hostnames.

API under `/api/v1/cells/{cell}/teams/{team}/workers/{name}` (`workers:read`
for GET, `workers:write` otherwise; members and worker tokens have no
access):

| Method | Path                                       | Purpose                                             |
| ------ | ------------------------------------------ | --------------------------------------------------- |
| GET    | `/version-previews?state=live\|all&limit=` | Saved-version previews of this Worker, newest first |
| GET    | `/version-previews/{previewId}`            | One saved-version preview                           |
| POST   | `/versions/{versionId}/preview`            | Create (or return) a preview of a saved version     |
| POST   | `/version-previews/{previewId}/link`       | Share URL; token-carrying for `TOKEN` previews      |
| DELETE | `/version-previews/{previewId}`            | Tear down now and revoke preview access             |

The console exposes the same entry point as **Preview** on each row of
**Worker → Deployments**. It sends the default token-gated create body and has
no PUBLIC toggle.

## Container app previews (design)

Status: design for issue #526 (part of #387). This section is a
design-first deliverable and enables no code path. It builds on the app git
binding and exact-checkout model in
[app-git-sources.md](app-git-sources.md) and on the image build, digest
verification and quota rules in
[image-build-pipeline.md](image-build-pipeline.md).

The preview settings schema, app-target preview records and the settings
`GET`/`PUT` API landed in #527. Preview creation, checkout/build queueing,
push refresh and close/merge teardown landed in #528: the webhook creates a
preview container in a hidden single-container environment with a managed
hostname and a queued app source job, the git-runner handoff reuses the
reserved deployment, and teardown cancels pending work and removes the
container, hostname, secrets, volumes and hidden environment. Shared and
app-specific concurrent quota enforcement, the small default instance shape,
TTL renewal on accepted heads and expiry teardown landed in #529. App-preview
commit statuses land in #530: blocking states, checkout progress and the
terminal image-build outcome are written to the durable outbox under the
`openflare/app-preview` context. Idle stop landed in #549: the sweeper stops
an app preview after its configured idle period with the first-class stopped
container state, and the next push or the manual `resume` route starts the
retained deployment again. Router-reported activity and preview-route hiding
of plane-owned containers remain follow-up work.

Here **app** means one standalone container (`plane_containers` row). It does
not mean a Worker container declaration, a compose file, or a multi-service
project.

### Decision summary

| Topic             | Decision                                                                                                                                                           |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Target            | A preview is a separate plane-owned standalone container built from the pull request head. Production app deployments are never mutated by preview automation.     |
| Opt-in            | Previews remain disabled unless the app binding's preview settings explicitly enable them.                                                                         |
| Checkout          | `git-runner` checks out the exact provider pull-request ref and SHA; `build-runner` stays forge-credential-free.                                                   |
| Isolation         | Every preview gets its own hidden project environment/network. It never joins the production environment network.                                                  |
| Runtime variables | Only preview-specific variables are present. Production environment variables, secrets, sealed environment snapshots and build secrets are never copied.           |
| Volumes           | `volumeMode: NONE` is the default. An explicit `EPHEMERAL` opt-in creates empty preview-owned volumes; production volumes are never attached or cloned.            |
| Cost controls     | A shared preview cap plus a lower app-preview cap, one replica, small instance presets, TTL, idle stop, existing build quotas and bounded ephemeral storage apply. |
| Hostname          | `https://pr-<n>--<app>.<preview zone>/` routes to one selected HTTP port and uses the same managed-hostname and token-gate machinery as Worker previews.           |
| Idle lifetime     | Idle previews stop declaratively but retain their record, hostname, image and ephemeral volumes. An authenticated request or manual resume wakes them.             |
| Teardown          | Close/merge, expiry, disablement, deletion and orphaning cancel pending builds and remove the preview container, hostname, secrets and preview-owned volumes.      |
| PR status         | App previews report through the separate `openflare/app-preview` commit-status context; success is emitted only after digest verification and activation.          |

### Alternatives considered

| Alternative                                           | Why rejected                                                                                                                                                                                   |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Deploy the pull request into the production container | A stale, malicious or broken build could replace production. A separate plane-owned container keeps production authority and rollback independent.                                             |
| Copy the production environment network               | That would expose private production containers to pull request code. A single-container hidden network preserves isolation without inventing a new network model.                             |
| Copy production variables or secrets unless disabled  | A silent copy makes production credentials available to code changed in a pull request. Explicit preview variables make every granted value deliberate.                                        |
| Clone production volumes                              | Cloning is expensive, can copy sensitive production data, and still cannot make two writers safe. Empty ephemeral volumes make the data boundary explicit.                                     |
| Use production-sized resources by default             | Previews are short-lived review environments, so the safe default is small; larger instances need a separate capacity/accounting design.                                                       |
| Tear down idle previews instead of stopping them      | Recreating the image, hostname and deployment for every review interaction adds build cost and loses the stable preview record. Idle stop saves runtime resources while preserving cheap wake. |
| Allow arbitrary instance sizes as an escape hatch     | That bypasses the cost invariant. Phase 1 uses the bounded `lite`/`basic` allow-list instead.                                                                                                  |

### 1. Lifecycle and build pipeline

The app lifecycle mirrors the Worker lifecycle at the webhook boundary:

| Provider event                                                    | Result                                                               |
| ----------------------------------------------------------------- | -------------------------------------------------------------------- |
| opened, reopened, synchronize (GitLab: open, reopen, update+push) | Create or refresh the preview and build the exact pull request head. |
| closed or merged                                                  | Tear the preview down. The record stays as `CLOSED`.                 |
| labeled with the approval label                                   | Approves a waiting fork preview at its current head SHA.             |

Only pull requests targeting the app binding's production branch are
previewed. Idempotency remains keyed on `(binding, pull request, head SHA)`.
Fork gating is unchanged: fork heads never build automatically, approval is
pinned to one exact 40-character SHA, unknown fork state fails closed, and a
new push requires a new approval.

The asynchronous path is longer than the Worker path because the output is an
OCI image:

1. After fork-approval and quota gates pass, the webhook transaction creates
   or refreshes the preview row, preview container row, hidden network
   environment and managed hostname. The container starts in the image
   pipeline's non-serving `BUILDING` state, so quota and hostname ownership
   are established before runner work starts.
2. The plane enqueues a git source job for the provider pull-request ref and
   exact head SHA. The job's target is the **preview container**, not the
   production container.
3. `git-runner` clones and verifies the exact commit, packs the context and
   hands it off exactly as described in
   [app-git-sources.md §5](app-git-sources.md#5-checkout-location-and-trust-boundary).
4. The atomic handoff creates the preview image build and a `BUILDING`
   container deployment for the preview container. The build uses the binding's
   Dockerfile path, target and public build arguments snapshot.
5. `build-runner` builds and pushes the image without forge credentials. The
   plane verifies the registry manifest digest, writes the digest-pinned spec,
   activates the deployment and publishes the cell revision in the image
   pipeline's activation transaction.
6. A newer head supersedes older queued or executing work **for that preview
   container**. Production deployments and other previews have independent
   ordering keys and must not supersede it.

The per-app ordering key is therefore `(targetType='app', previewContainerId)`,
never `(targetType='app', productionContainerId)`. This is an important
difference from production git automation: a production redeploy, rollback or
configuration-only deployment must not cancel a preview build, and a preview
build must never replace the production active deployment.

`HANDED_OFF` is not a user-visible success. Checkout failure before handoff is
a preview build failure; after handoff, the linked image build/deployment
terminal state is authoritative. A failed initial build leaves the preview
container without an active deployment and not rendered to the cell. A failed
update leaves the previous preview image serving (or stopped) while the failed
deployment remains available for logs and history.

#### Lifecycle states

App previews reuse the existing preview states and add one live state:

| Live                | Meaning                                                                                                                                                           |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AWAITING_APPROVAL` | Fork pull request; no checkout or build until exact-head approval.                                                                                                |
| `QUOTA_BLOCKED`     | The shared preview cap or app-preview cap is full. No runtime object is created.                                                                                  |
| `BLOCKED`           | Could not be created: no base active deployment, no usable HTTP port, hostname in use, draining cell, missing stopped-state capability, or invalid volume layout. |
| `ACTIVE`            | Preview container exists. Its current deployment may be building, serving, or failed while a previous deployment serves.                                          |
| `IDLE_STOPPED`      | An active deployment exists but the workload is declaratively stopped after idle timeout.                                                                         |
| `TEARDOWN_PENDING`  | Cancellation and removal are in progress.                                                                                                                         |

Terminal states remain `CLOSED`, `EXPIRED`, `DELETED` and `ORPHANED`. Live
states count toward quota only after the preview owns runtime resources;
`AWAITING_APPROVAL`, `QUOTA_BLOCKED` and pre-creation `BLOCKED` rows do not.
`ACTIVE`, `IDLE_STOPPED` and `TEARDOWN_PENDING` rows count until teardown is
terminal because they can still own hostnames, images, volumes or cell state.

### 2. Isolation and the preview spec

A preview is a separate standalone container in the production app's team
and cell. It is named `pr-<n>--<app>`, bounded to one DNS label with the same
hash-suffix truncation rule as Worker preview names. The container is hidden
from ordinary app and project lists and refuses normal
create/patch/delete/rollback/exec mutation routes with
`403 OF_PREVIEW_MANAGED`; read-only state and build/deployment linkage remain
available through the preview API. User-created containers with the
reserved `pr-<number>--` shape are rejected for new writes, just as preview
hostnames are reserved.

#### Network isolation

The preview must not join the production project environment. The environment
is the network and service-binding boundary, so copying the production
environment would let untrusted pull request code reach production containers
that are not exposed publicly.

Instead, creation makes one hidden environment row for the preview in the
production app project. Its name is the random, collision-resistant preview id
rather than a user-chosen `pr-*` name; it contains exactly the one preview
container. The
row copies only the production environment's egress mode (`internet` or
`none`) so an operator's no-egress policy still applies. Project/environment
APIs hide and refuse direct mutation of preview-owned environments. Deleting
or disabling the production app first tears down these dependent previews
under the orphan rules below.

This design deliberately does not add service bindings, private network
aliases or a shared “preview services” network in phase 1. An app that needs
a database or dependency must use an explicitly configured external preview
endpoint in its preview variables.

#### Frozen non-secret shape

The source-job enqueue copies an immutable configuration snapshot. The snapshot
comes from the production app's active deployment at enqueue time and contains
only non-secret shape fields:

- `command`, `args`, `ports`, `healthCheck`, `restartPolicy` and
  `readonlyRootfs` are copied;
- `replicas` is always rewritten to `1`;
- the instance is always the preview `instancePreset`, not the production
  instance;
- volume mount layout is copied only when `volumeMode: EPHEMERAL` is selected,
  and always with fresh preview-owned volume ids;
- the image, image credential reference, production environment entries,
  production secrets, custom domains, public TCP exposures, backup policy,
  rollback linkage and template-generated secrets are not copied.

The image field is filled only when the image build produces a verified digest.
A production configuration change does not mutate a queued or running preview
build; it applies to previews created or refreshed by later pull request
events. This keeps deployment rows immutable and avoids silently mixing one
commit with a different, later configuration.

If the production app has no active frozen deployment, preview creation is
`BLOCKED` with reason `OF_APP_PREVIEW_NO_BASE_DEPLOYMENT`. If the selected
port is absent or is not an HTTP port, creation is `BLOCKED` with reason
`OF_APP_PREVIEW_NO_HTTP_PORT`.

#### Runtime variables and secrets

Preview runtime configuration is explicit and preview-specific:

- `environment` in the app's preview settings is the only source of runtime
  variables. Plain entries become container environment variables; entries
  marked secret become rows in `plane_container_secrets` for the preview
  container and are write-only afterwards.
- The two kinds share the normal container environment namespace. Duplicates
  and collisions are rejected before creation, and the normal count, name and
  value-size bounds apply.
- Production `spec.env`, production container secrets, production frozen
  environment snapshots and template-generated secrets are never copied.
- The production binding's build environment is never copied into a preview
  source job or image build. Preview builds receive no BuildKit secret mounts.
  Public build arguments from the binding snapshot are allowed because they
  are non-secret by contract.
- Secret values must not appear in source-job rows, build claims, build args,
  effective Dockerfiles, deployment specs, audit events, stage logs or render
  inputs except as the normal `ctrsec:<previewContainerId>:<NAME>` secret
  reference for the preview container itself.

Updating `environment` affects previews created or refreshed after the update.
It does not mutate running preview containers in place; operators can delete a
preview immediately if a value must be revoked. Turning previews off still
tears every live preview down immediately.

#### Volumes

`volumeMode` is `NONE` by default:

- `NONE`: the preview spec has an empty `volumes` list. The container may still
  use its ephemeral image filesystem subject to its instance disk limit. No
  persistent volume rows are created.
- `EPHEMERAL`: for every volume mount in the frozen production shape, creation
  makes a new, empty volume owned by the preview container. The mount name,
  path and read-only flag are copied; the volume id and data are not.

Ephemeral volumes are cost-controlled and intentionally small:
`ephemeralVolumeSizeGb` defaults to `1`, may be `1` through `5`, and the total
`volume count × ephemeralVolumeSizeGb` must not exceed `8 GB`. A layout over
that cap blocks creation with reason `OF_APP_PREVIEW_VOLUME_QUOTA` rather than
silently resizing or dropping a mount.

Preview-owned volumes are never cloned from production, never share production
volume ids, never have backup or pre-deploy backup policies, and are purged at
preview teardown instead of using the normal seven-day user-data retention
window. Persistent preview volumes and data seeding are deliberate follow-up
work, not implicit behaviour.

### 3. Cost controls

App previews consume build-runner capacity, registry/storage capacity and cell
CPU/memory/disk. The controls are therefore layered and each layer has an
observable rule.

#### Concurrent preview quota

Two serialized per-team checks apply before the first runtime object is
created:

| Quota            | Default | Scope                                                                                                 |
| ---------------- | ------- | ----------------------------------------------------------------------------------------------------- |
| `previewsMax`    | `10`    | Existing team preview quota, generalized to count Worker and app previews that own runtime resources. |
| `appPreviewsMax` | `3`     | App-only cap backed by `plane_team_quotas.app_previews_max`; zero disables app previews for the team. |

Both checks run under the team preview lock in the creation transaction, so
concurrent webhooks cannot overshoot either cap. A row that fails either check
is `QUOTA_BLOCKED` and can be retried with the existing approve/retry endpoint
after a slot becomes free. `TEARDOWN_PENDING` rows continue to count until
teardown finishes, preventing delete/create races from bypassing the cap.

The app cap is intentionally lower than the combined cap because even a small
container consumes memory, disk and image storage continuously. Operators may
raise it for a team, but the effective concurrency can never exceed the
combined `previewsMax`.

#### Runtime size

- `instancePreset` defaults to `lite` (`0.0625` vCPU, 256 MiB memory, 2 GiB
  disk) and may be only `lite` or `basic` (`0.25` vCPU, 1 GiB memory, 4 GiB
  disk) in phase 1. Other presets and custom sizes are rejected by settings
  validation with `OF_APP_PREVIEW_INSTANCE_TOO_LARGE`.
- `replicas` is always `1`, even when production runs more replicas.
- Public TCP ports are never exposed for a preview. Only the selected HTTP
  port receives the managed preview hostname.
- Preview-owned ephemeral volumes are bounded as described above.

Larger preview instances are deliberately not a per-app setting yet. If they
become necessary, they need a separate memory/disk quota design rather than a
free-form instance override.

#### Build and storage quotas

Preview builds count toward the existing team image-build quotas without
exception: build concurrency, monthly builds, monthly build minutes, image
storage, upload/context storage, per-build CPU/memory/disk/time/output/image
caps and registry quota. A quota failure is a truthful build failure or a
blocked enqueue; it is never bypassed because the target is a preview.

A successful preview image is retained while its preview is live or retained
deployment history references it. Terminal previews release their deployment
references, after which the normal image garbage collection can remove
unreferenced tags and blobs. Build rows and logs follow the normal build
retention policy.

#### TTL

`ttlSeconds` has the same bounds as Worker previews: default seven days,
minimum one hour, maximum ninety days. It is renewed whenever a head is
accepted for build, including an approved retry of the same head, but not by
HTTP traffic. Expiry is a hard teardown as
`EXPIRED` even when the preview is actively serving.

#### Idle stop and wake

`idleStopAfterSeconds` defaults to `86400` (24 hours), may be `900` through
`604800`, and may be set to `null` to disable idle stopping. The sweeper uses
the existing preview sweep cadence, so enforcement granularity is the sweep
interval rather than request time.

Activity is measured at the cell router for the preview hostname:

- only requests that pass the token gate (when enabled) and are proxied toward
  the container count; a long-lived response or WebSocket also keeps the host
  active while the connection remains open;
- routers batch the latest activity timestamp per preview hostname to an
  internal plane endpoint using the existing edge credential;
- the endpoint accepts only bounded timestamps for live app-preview routes,
  rejects timestamps beyond the supported clock-skew window, and rate-limits
  malformed or unknown-host reports;
- the plane stores the maximum accepted timestamp as `lastActivityAt`;
- initial activation, a successful wake and activation of a newer deployment
  also refresh `lastActivityAt`;
- container CPU use, health checks, build progress and requests to production
  hostnames do not count as preview user activity.

When `now - lastActivityAt` exceeds the setting and an active deployment
exists, the plane marks the preview `IDLE_STOPPED`, marks the container
`STOPPED`, and publishes `stopped: true` in signed desired state. This uses
the first-class stopped container semantics required by
[container-cross-cell-migration.md](container-cross-cell-migration.md#2-add-a-first-class-stopped-state-before-implementing-migration):
the workload does not run, volumes are retained, routes may remain configured,
and disappearance from desired state still means deletion. Cells must report
the corresponding stopped-state capability before app preview creation; without
it the preview is `BLOCKED` rather than allowed to run without its cost
control.

The hostname remains in the edge route index while stopped, marked as sleeping.
An authenticated request causes the router to send a deduplicated wake hint to
the plane and returns `503` with `Retry-After` while the container starts; it
does not proxy to a known-absent backend. The wake transaction clears the
stopped flag, marks the preview `ACTIVE` and refreshes `lastActivityAt`.
`POST …/previews/{id}/resume` is the manual equivalent for operators. A wake
for a preview with no active deployment or one already tearing down is a no-op
because there is no image to start or no live preview to preserve.

Stop and wake mutations take the same per-preview/container lock, re-read
`lastActivityAt` inside the transaction, and publish in normal revision order.
A stop decision based on a stale activity read therefore cannot overwrite a
newer wake, and a wake cannot resurrect a preview whose teardown transaction
won the lock.

Idle stop and wake do not emit new commit statuses. The already delivered
success status remains truthful: the preview still exists and can wake.

### 4. Hostname and access

The app preview hostname uses the same namespace as Worker previews:

```text
https://pr-<n>--<app>.<preview zone>/
```

The name is lower-case, bounded to one 63-byte label, and uses the same
hash-suffix truncation rule as Worker previews when the app name is long. The
hostname is claimed through the normal hostname machinery as `MANAGED` +
`VERIFIED`, is owned by the preview container and routes to the selected HTTP
port. Existing ownership by another Worker, container or custom hostname blocks
the preview (`BLOCKED`); ownership is never taken over.

`portName` in preview settings may select one HTTP port from the frozen
production shape. When omitted, the first HTTP port in that shape is used.
Changing a port's protocol or removing it in production does not mutate an
existing preview, but the next refresh can block if the selected port no longer
exists. TCP-only apps therefore have no preview URL in phase 1.

`PLANE_PREVIEW_DOMAIN` is shared with Worker previews. If it is unset, the
default Worker domain remains the fallback. The `pr-<number>--` label shape is
reserved under both zones for every hostname owner type, including container
hostnames and automatic app domains.

`accessMode: TOKEN` remains the default and uses the same edge token flow:
`POST …/previews/{id}/link` mints the share URL, the query token is exchanged
for an `HttpOnly; Secure; SameSite=Lax` cookie and stripped, and only the token
SHA-256 is published in the route index. The route-index lookup is generalized
so container-owned preview routes carry the same access object as
Worker-owned preview routes. `accessMode: PUBLIC` disables the gate. Tokens are
erased when the preview becomes terminal.

### 5. Teardown

The triggers are the same as Worker previews, with container-specific cleanup:

- pull request close or merge: terminal reason `CLOSED`;
- TTL expiry: `EXPIRED`;
- previews disabled or explicit preview deletion: `DELETED`;
- app binding removed or disabled, production app/project/environment deleted,
  or required hidden environment removed outside the preview machinery:
  `ORPHANED`.

Teardown is ordered and fenced:

1. Mark the preview `TEARDOWN_PENDING` and record the terminal reason.
2. Cancel queued source jobs and image builds for the preview container and
   send cancellation/supersede intent to executing ones. Handoff, completion
   and activation remain fenced by job/build id, attempt, lease and preview
   teardown state, so a stale runner cannot activate after deletion.
3. Remove the container through the normal signed desired-state deletion path,
   including its hostname, preview secrets, environment snapshots, public route
   and container tombstone publication.
4. Purge preview-owned ephemeral volumes immediately. Production volumes are
   never touched.
5. Delete the hidden preview environment once no live container references it.
   It is lifecycle-owned internal state, not user data.
6. Erase the access token and mark the preview with its terminal status.

A failure leaves the row in `TEARDOWN_PENDING`; the existing sweeper retries
in bounded batches. Terminal rows remain for history. Because teardown is a
normal publication, a cell that is offline converges when it next pulls or
acknowledges desired state; the plane does not report the preview terminal
before the database-side deletion transaction commits.

### 6. Pull request status reporting

App previews use a separate commit-status context:

```text
openflare/app-preview
```

This prevents an app preview from overwriting either production app statuses
(`openflare/app-git-deploy`) or Worker preview statuses (`openflare/preview`)
when one commit produces several artifacts.

The durable outbox and trusted-runner delivery mechanism are unchanged. The
mapping is:

| Preview/build event                                | Forge state                     | Target URL      |
| -------------------------------------------------- | ------------------------------- | --------------- |
| `AWAITING_APPROVAL`                                | `pending`                       | console preview |
| `QUOTA_BLOCKED` or `BLOCKED`                       | `failure`                       | console preview |
| source checkout queued/running or handed off       | `pending`                       | console preview |
| image build queued, preparing, building or pushing | `pending`                       | console preview |
| digest verified and preview deployment activated   | `success`                       | preview URL     |
| source checkout failure before handoff             | `failure`/`error` by error kind | console preview |
| image build failure, cancellation or supersede     | `failure`/`error` by error kind | console preview |

Handoff itself must never report success. Success is enqueued only after the
manifest digest verification and the activation transaction commit. Idle stop
and wake do not change the committed status. A newer commit owns a new status
row because the commit SHA is part of the status key; superseding the older
build does not rewrite the newer head's state.

### 7. App API shape

The app routes live beside the generalized app binding routes under
`/api/v1/cells/{cell}/teams/{team}/containers/{name}/git-deploy`. They use the
containers authorization inventory: `containers:read` for reads and
`containers:write` for mutations; member access follows the existing container
deployment permission.

| Method | Path                        | Purpose                                                                       |
| ------ | --------------------------- | ----------------------------------------------------------------------------- |
| GET    | `/preview-settings`         | Read app preview settings. Secret values are never returned.                  |
| PUT    | `/preview-settings`         | Partial update. Turning `enabled` off tears down live previews.               |
| GET    | `/previews?state=live\|all` | List this app's previews, newest first.                                       |
| GET    | `/previews/{id}`            | Read one preview, including deployment/build linkage and idle state.          |
| POST   | `/previews/{id}/approve`    | `{ "headSha": "<40 hex>" }` — approve a fork head or retry a blocked preview. |
| POST   | `/previews/{id}/link`       | Share URL carrying the access token.                                          |
| POST   | `/previews/{id}/resume`     | Wake an idle-stopped preview when it has an active deployment.                |
| DELETE | `/previews/{id}`            | Tear down now (`DELETED`).                                                    |

Settings shape:

```json
{
  "enabled": false,
  "ttlSeconds": 604800,
  "idleStopAfterSeconds": 86400,
  "approvalLabel": null,
  "accessMode": "TOKEN",
  "instancePreset": "lite",
  "portName": null,
  "volumeMode": "NONE",
  "ephemeralVolumeSizeGb": 1,
  "environment": [{ "name": "API_URL", "value": "https://api-preview.example.test" }],
  "previewDomain": "preview.example.test"
}
```

The strict target-specific validation rejects Worker-only
`allowResourceBindings` on an app target and rejects app-only fields on a
Worker target. Secret environment entries use the existing write-only
build-environment representation. Unknown keys are rejected rather than
ignored.

### 8. Data-model direction

The implementation should generalize the existing preview model rather than
create a second lifecycle engine:

- preview settings remain keyed by the generalized git binding and gain the
  app-only fields above;
- preview rows gain `targetType` with typed nullable target columns. Worker
  rows keep the existing base/preview worker columns; app rows carry
  base/preview container ids and names, selected port, hidden environment id
  and `lastActivityAt`. Exactly one target shape is enforced;
- `IDLE_STOPPED` is added as a live status and indexes that count live or
  resource-owning previews are updated explicitly;
- `plane_team_quotas` gains `app_previews_max` with default `3` (public API
  field `appPreviewsMax`);
- preview-owned environments are marked with their owning preview id so
  project APIs can hide and protect them;
- the route index carries container-owner preview access and sleeping state;
- audit events record preview create, approval, quota block, idle stop, wake,
  teardown and terminal outcome without secret values or user-controlled
  unbounded labels.

This is one lifecycle engine with target-specific resource adapters, not two
independent preview implementations.

### 9. Security and cost invariants to test

The implementation's test matrix must prove at least:

- validation defaults and bounds: `enabled=false`, `ttlSeconds`, idle range,
  `instancePreset` allow-list, volume mode/size/total cap, strict unknown-key
  rejection and target-specific field rejection;
- a fork pull request creates no checkout, no image build and no container
  before exact-head approval; a different SHA is refused with the existing
  `409 OF_PREVIEW_HEAD_CHANGED` semantics;
- production runtime vars, production secrets, production sealed environment
  snapshots, template secrets and binding build secrets never appear in the
  preview spec, render inputs, build claim, audit event or logs;
- explicit preview secret values appear only as preview-container secret
  references in desired state and are write-only in APIs;
- the preview container's network environment is distinct from production and
  contains exactly one container; no service route to production is rendered;
- `volumeMode=NONE` emits no volume rows or mounts; `EPHEMERAL` emits new
  empty ids, never production ids, and teardown purges them without the user
  data retention delay;
- concurrent creation attempts cannot exceed either team cap, and rows in
  `TEARDOWN_PENDING` still count;
- every app preview deployment has `replicas=1` and an instance no larger than
  the `basic` preset;
- TTL expiry tears down even an active preview; idle stop publishes
  `stopped:true`, authenticated activity wakes exactly once despite duplicate
  router hints, and disabling idle stop leaves the workload running;
- close/delete/disable/binding-removal teardown cancels or fences checkout,
  handoff, build completion and activation races;
- commit statuses use `openflare/app-preview`, report success only after
  activation, and never overwrite Worker preview or production app statuses;
- token-protected container preview routes enforce the same query/cookie/header
  flow as Worker previews, while `PUBLIC` routes do not;
- direct mutation of the preview container, its hidden environment or its
  hostname is refused as plane-owned.

### 10. Rollout and compatibility

- Existing Worker preview rows migrate as `targetType='worker'`; their routes,
  API shape, quota behaviour and commit-status context remain compatible.
  Existing user containers that already use the `pr-<number>--` shape are not
  rewritten, but new uses are rejected and an existing collision simply blocks
  preview creation rather than being taken over.
- App preview API routes, settings fields, quota field, deployment metadata and
  console types are additive public surface. The implementation change registers
  them in OpenAPI, the authorization inventory, the resource catalog and the
  generated contract matrix under the existing containers resource.
- The declarative stopped container field is a Runtime protocol change. It is
  implemented and pinned through the normal cross-repository contract process,
  with an explicit cell capability. A cell without that capability fails closed
  for app preview creation; there is no silent best-effort stop emulation.
- The feature remains disabled until app git bindings, the image build pipeline,
  stopped desired state and the edge activity/wake path are all deployed. A
  partially deployed plane must reject enablement rather than queue work that
  cannot honor the cost or teardown rules.
- Hidden preview environments are owned by the preview lifecycle. Project and
  environment deletion paths either refuse while a live preview owns the row or
  first mark that preview orphaned and wait for teardown; they never delete the
  network row from underneath an active container.
- No migration copies production secrets, variables or volume data into a
  preview. This invariant applies during schema migration and backfills as well
  as normal webhook operation.

### 11. Deliberate limits and follow-ups

- Phase 1 previews one standalone container, not a compose service graph.
- HTTP is the only preview ingress. Raw TCP stays unexposed even when the
  production app exposes it.
- Larger instances, persistent preview volumes and data seeding require
  separate memory/storage quota and data-safety designs.
- Preview-specific dependent services need an explicit multi-service/network
  design; the hidden single-container network is intentionally isolated.
- Settings edits are not retroactively applied to running previews. Deleting a
  preview is the immediate revocation path.
- As with Worker previews, token enforcement and wake-on-demand depend on
  traffic passing through the cell-router fleet. Direct-to-cell routing bypasses
  both controls, and direct traffic is invisible to idle activity accounting,
  so it does not prevent idle stop.

## Known gaps

- The token gate is enforced by the cell router. Deployments that route
  preview hosts to a cell without the cell router do not gate them.
- `AWAITING_APPROVAL`, `QUOTA_BLOCKED` and `BLOCKED` statuses depend on the
  commit-status outbox just like deployment statuses; if no runner for the
  provider is available, they remain visible only in the console and API until
  delivery catches up.
- Gitea label events do not say which label was added, so any label event
  while the approval label is present approves the current head.
- Preview variable names follow the build-environment naming rules.
- The installer does not yet prompt for `PLANE_PREVIEW_DOMAIN`; without it,
  previews use the default Worker domain.
- App previews build, tear down, report pull request statuses and idle-stop
  after the configured period. The idle timer is refreshed by an accepted head
  and by a successful wake; routers do not yet report request activity, so
  serving traffic without a push does not extend the idle window. Hiding
  preview containers and their hidden environments from the ordinary container
  and project APIs remains follow-up work, so preview containers can still be
  reached through the normal container routes.
