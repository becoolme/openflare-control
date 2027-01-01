# Git-sourced app builds

Status: design for issue #513 (part of #385). This is a design-first deliverable;
it enables no code path by itself.

This document extends [the image build pipeline](image-build-pipeline.md) from
manual build-context uploads to apps built from a forge repository. It relies on
the pipeline's scope decision that local upload is the first consumer
([§1](image-build-pipeline.md#1-scope)), reuses its per-app supersede and
cancellation rules ([§8.4](image-build-pipeline.md#84-supersede-and-cancellation)),
and keeps the resolved build-strategy hook ([§10](image-build-pipeline.md#10-build-strategy-hook))
instead of adding a second image-build model.

Decision summary:

| Topic              | Decision                                                                                                                                                                             |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Binding target     | One git binding and source-job model is generalized to `targetType: worker\|app`. An app target is one standalone container (`plane_containers` row), not a project or compose file. |
| Checkout location  | `git-runner` clones and verifies the exact commit, packs it as a build context, and uploads it through the plane. It is the only runtime component that receives forge credentials.  |
| Build-runner trust | `build-runner` stays credential-free with respect to forges. It receives only a build id, context digest, build options and registry push credentials.                               |
| Context shape      | The context is the complete repository tree at the commit, excluding `.git`; it is not filtered to `rootDirectory`. `rootDirectory` and `watchPaths` are routing inputs only.        |
| Pipeline shape     | A git source job and an image build are separate authoritative jobs, linked atomically at handoff. The plane remains the only writer of ordering and terminal state.                 |
| Ordering           | Pending work is keyed per app. Newer deployment intent supersedes queued work, signals executing work, and is fenced at handoff and activation so stale work cannot deploy.          |
| Source switching   | An active git binding owns the app's image source. Image/upload source changes require explicitly disabling that binding; configuration-only changes remain allowed.                 |
| Commit provenance  | A git-built deployment records the exact commit SHA, context SHA-256, image build id and immutable repository metadata. Rollback never silently maps a commit to a moving branch.    |
| Build strategy     | Phase 1 is `dockerfile` only, using the strategy fields defined by the image build pipeline. Generated strategies remain additive follow-up work.                                    |

## 1. Scope

In scope for this design:

- Generalizing git repository bindings and webhook-routed source jobs from
  Worker-only targets to `worker|app` targets.
- The trust boundary and handoff between forge checkout, build-context storage
  and credential-free image builds.
- The Dockerfile-source configuration carried by an app binding.
- Per-app queue ordering, supersede, cancellation, lease recovery and activation
  fencing across the two asynchronous stages.
- Commit and build provenance on container deployments, including rollback and
  source-switching behaviour.
- Watch-path routing for apps, matching the existing monorepo routing rules.

Out of scope for this document, tracked separately:

- Implementation changes; this document only fixes the design.
- App preview deployments (#387); their design lives in
  [previews.md](previews.md#container-app-previews-design). Existing pull
  request previews remain Worker-only in implementation.
- Framework detection and generated Dockerfiles (#393), beyond preserving the
  strategy hook.
- Shared or remote build cache design (#360). Cache ownership and secret
  invalidation are governed by [the build cache design](build-cache.md).
- Compose `build:` support (#361).
- Multi-architecture builds, private base-image credentials, image signing and
  software bill of materials generation.
- Bitbucket or generic-git provider support. The provider-neutral binding model
  still applies to GitHub, GitLab and Gitea.

## 2. Current state and constraints

| Area                   | Current behaviour                                                                                                                                                     | Constraint for this design                                                                                                    |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Worker git deployments | `plane_git_repositories` and `plane_git_deployments` are Worker-scoped. `git-runner` claims jobs, clones exact commits, builds artifacts and deploys them.            | Existing Worker routes, job history, leases, cancellation and commit statuses must remain compatible.                         |
| Forge credentials      | The plane stores sealed credentials and exposes them only in a claimed git job. `git-runner` mints or decrypts the credential and registers it with the redactor.     | No new component may receive forge credentials as a consequence of image builds.                                              |
| Watch paths            | Push routing already supports `rootDirectory` plus up to 20 repository-relative `watchPaths` and fails open to a full deploy when the changed-file set is incomplete. | Apps use the same routing decision rather than a second path matcher.                                                         |
| Standalone containers  | Apps are digest-pinned standalone containers. Deployment rows are immutable; `active_deployment_id` selects the served spec.                                          | A git build must enter the same digest-only deployment path as an image or upload deployment.                                 |
| Rollback provenance    | `plane_container_deployments.source_commit` already exists and the rollback planner has a `rebuild-from-commit` mode, but nothing populates the commit today.         | Git builds are the writer that makes this metadata meaningful; rollback must use exact immutable provenance.                  |
| Image build pipeline   | The planned first source is local upload. It defines the build queue, sandbox, registry, digest verification, deployment states, retention and quotas.                | Git becomes another source kind feeding that pipeline; it must not fork the registry, sandbox, activation or digest rules.    |
| Build strategy hook    | The image build job carries `strategy`, `strategyVersion`, `dockerfilePath`, `effectiveDockerfile` and optional detection metadata.                                   | App bindings resolve those fields before enqueueing the image build. Phase 1 resolves only `dockerfile`.                      |
| Checkout side effects  | Worker git jobs treat `UPLOADING` and later states as externally visible and therefore not blindly requeueable.                                                       | The app checkout design needs an explicit point before which all side effects are inert and after which activation is fenced. |

## 3. Architecture

```text
forge push / operator redeploy
        │
        ▼
plane webhook intake and changed-file routing
        │  enqueue source job for targetType=app
        ▼
plane_git_deployments (source checkout queue, lease, cancellation)
        ▲
        │ claim / heartbeat / state / context upload / handoff
        │
git-runner (forge credential in memory only)
        │ clone exact commit, verify SHA, pack canonical tar.gz
        ▼
git build-context store (plane-mediated object storage, TTL)
        │
        │ atomic handoff transaction
        ▼
plane_image_builds + plane_container_deployments(BUILDING)
        ▲
        │ claim / heartbeat / logs / complete / fail
        │
build-runner (no forge credentials)
        │ download context by build id, verify SHA-256
        │ rootless BuildKit, push image by tag
        ▼
first-party OCI registry
        │ plane verifies manifest digest and activates deployment
        ▼
cell runner (existing digest-pinned desired state)
```

The important separation is authority:

- The **git source job** is authoritative for clone, exact-commit verification,
  context packing and the handoff attempt.
- The **image build** is authoritative for BuildKit execution, push, digest
  verification, build logs and activation.
- The **container deployment row** is authoritative for what the app is
  configured to run and which deployment is active.

The plane is the only writer that can connect these authorities. A runner can
propose bytes, stage states or terminal reports, but cannot alter ordering,
supersede decisions or activate a deployment outside the plane transaction that
fences its lease.

## 4. Binding target generalization

### 4.1 Target model

`targetType` is required on every generalized binding and source job:

- `worker`: the existing Worker target. Behaviour and routes remain unchanged.
- `app`: one standalone container. Internally this is a `plane_containers` row;
  the console may continue to present it as an App.

The relational model uses typed nullable columns rather than pretending that
one foreign key can reference two tables:

- Worker rows keep `worker_id` and `worker_name`.
- App rows gain `container_id` and `container_name`.
- `target_type` plus a check constraint requires exactly one target shape.
- Existing rows migrate as `target_type='worker'`; no existing Worker binding or
  job changes meaning.
- Team, cell and denormalized name fields remain immutable snapshots so history
  survives target deletion. Typed foreign keys protect live rows; deletion
  handling is explicit rather than depending on a polymorphic cascade.

The API exposes a normalized target object while preserving legacy Worker
fields for compatibility:

```json
{
  "target": { "type": "app", "id": "ctr_…", "name": "web" },
  "workerId": null,
  "workerName": null
}
```

For Worker rows, `target` is present in addition to the existing populated
`workerId` and `workerName` fields. Clients that only understand Workers can
ignore app rows because app rows are returned only from app-scoped or explicit
mixed-target list endpoints, not from the existing Worker-scoped routes. The
existing cell-wide binding list remains Worker-only by default for API
compatibility; callers opt into app rows with an explicit target filter, and
the implementation registers that filter in the public contract.

### 4.2 Binding routes

Existing Worker routes under
`/api/v1/cells/{cell}/teams/{team}/workers/{name}/git-deploy` remain the
Worker surface. The app surface uses the existing containers resource path:

| Method   | Path                                                                                 | Purpose                               |
| -------- | ------------------------------------------------------------------------------------ | ------------------------------------- |
| `PUT`    | `/api/v1/cells/{cell}/teams/{team}/containers/{name}/git-deploy/binding`             | Create or replace the app binding.    |
| `GET`    | `/api/v1/cells/{cell}/teams/{team}/containers/{name}/git-deploy/binding`             | Read the app binding.                 |
| `DELETE` | `/api/v1/cells/{cell}/teams/{team}/containers/{name}/git-deploy/binding`             | Disconnect (set `status='DISABLED'`). |
| `GET`    | `/api/v1/cells/{cell}/teams/{team}/containers/{name}/git-deploy/jobs`                | List source jobs for the app.         |
| `GET`    | `/api/v1/cells/{cell}/teams/{team}/containers/{name}/git-deploy/jobs/{jobId}`        | Read one source job and its events.   |
| `POST`   | `/api/v1/cells/{cell}/teams/{team}/containers/{name}/git-deploy/redeploy`            | Redeploy the newest known commit.     |
| `POST`   | `/api/v1/cells/{cell}/teams/{team}/containers/{name}/git-deploy/jobs/{jobId}/cancel` | Cancel a non-terminal source job.     |

Authorization follows the containers authorization inventory, not Worker token
scopes: API keys need the containers write scope for mutations and the
containers read scope for reads; team members need the same container-deploy
permission used by other app deployment operations. The routes are added to the
authorization inventory and negative matrix when implemented.

### 4.3 Binding fields

Common target fields keep their existing meaning:

- provider scope (`installationId` or `connectionId`), repository owner/name,
  branch and status;
- `rootDirectory`, used for routing and as the default Dockerfile directory;
- `watchPaths`, used only for routing;
- sealed build environment storage, redaction and revision handling.

Target-specific fields are strict:

| Field                         | Worker target     | App target                                                                                                       |
| ----------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------- |
| `installCommand`              | Allowed as today. | Rejected.                                                                                                        |
| `buildCommand`                | Allowed as today. | Rejected.                                                                                                        |
| `dockerfilePath`              | Rejected.         | Optional repository-relative path. Default is `Dockerfile` for root `.`, otherwise `<rootDirectory>/Dockerfile`. |
| `target`                      | Rejected.         | Optional Dockerfile stage name.                                                                                  |
| `buildArgs`                   | Rejected.         | Optional bounded object of public build arguments.                                                               |
| build environment, non-secret | Build variable.   | Rejected; public Dockerfile inputs belong in `buildArgs`.                                                        |
| build environment, secret     | Build variable.   | BuildKit secret mount.                                                                                           |

The split is deliberate. Build arguments are public and can appear in image
metadata. Secret values are never build arguments: they are delivered through
the image build pipeline's BuildKit secret mounts. A build argument whose name
collides with a secret name is rejected before enqueueing, matching the upload
source rule.

On the wire, the Dockerfile stage is named `buildTarget` on the app binding
because `target` is already the normalized binding target object
(`{type, id, name}`). The sealed build environment is not part of this draft:
app build variables and secrets stay on the container build-environment route
and are reused by every image build.

Binding edits never mutate queued work. The enqueue transaction copies the
repository coordinates, commit, root, watch decision, Dockerfile path, target,
public build arguments and sealed build-environment revision into the source
job. The handoff copies the same immutable snapshot into the image build row.

### 4.4 Uniqueness and deletion

Each target has at most one binding row, just as a Worker does today. Updating
the row is the reconnect path; setting `status='DISABLED'` is the disconnect
path.

The existing source-root uniqueness rule remains global across target types in
phase 1: a repository/branch/root that is already bound cannot be bound to a
second target, even of another type. This preserves the current anti-duplication
invariant and avoids ambiguous concurrent automation and commit-status ownership
for exactly the same source root. Relaxing it for a root that intentionally
produces both a Worker artifact and an image is a separate follow-up decision,
not part of this design.

Deleting or soft-deleting an app disables its binding in the same transaction.
Pending source jobs for that app are canceled when still queued and receive
cancellation intent when executing; pending image builds follow the normal
per-app cancellation path. History rows remain immutable.

## 5. Checkout location and trust boundary

### 5.1 Decision

**The source checkout happens in `git-runner`.** The runner clones the exact
commit, verifies it, packs the repository tree into a gzip-compressed tar
context, and uploads that context through a plane-internal, job-fenced endpoint.
The plane writes the object into the build-context store.

**`build-runner` never checks out source and never receives forge credentials.**
It downloads only the context associated with a claimed image build, verifies
the SHA-256 in the claim, and treats the bytes as untrusted input in the same
way as a user upload.

This is the trust boundary:

| Material                        | Plane                                                           | `git-runner`                                              | `build-runner`                         |
| ------------------------------- | --------------------------------------------------------------- | --------------------------------------------------------- | -------------------------------------- |
| Forge installation/access token | Sealed at rest; decrypted only into a claimed git job response. | Memory only; registered with redactor.                    | Never present.                         |
| Clone remote                    | Repository coordinates in the job.                              | Credential-free HTTPS URL plus auth in child environment. | Never present.                         |
| `.git` directory                | Never stored.                                                   | Exists only in the private checkout workspace.            | Never present.                         |
| Build context                   | Stores bytes and digest; mediates upload/download.              | Writes bytes through the plane.                           | Reads by build id and verifies digest. |
| Registry push credential        | Minted/scoped per team and build.                               | Never present.                                            | Memory only, used outside build steps. |
| Build secrets                   | Sealed at rest; decrypted into an image-build claim.            | Never present for app images.                             | BuildKit secret mounts only.           |

A compromised or stale `build-runner` therefore cannot read a repository, mint
forge tokens, or broaden a repository credential into registry or plane access.
A compromised `git-runner` can already build and deploy Worker artifacts, so
letting it attest source content does not create a new privileged principal;
the design still limits that principal to the git queue and records exact
provenance for audit.

### 5.2 Alternatives rejected

| Alternative                          | Why rejected                                                                                                                                                 |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `build-runner` clones the repository | It would need installation tokens or forge connection tokens, merging two credential domains in the most privileged build executor.                          |
| The plane clones the repository      | The plane would take on heavyweight untrusted clone I/O and process isolation work that belongs in a runner; it would also hold live credentials more often. |
| `git-runner` runs BuildKit too       | This recreates the coupling rejected by the image build pipeline: different sandbox, resource profile, registry credentials and scaling ownership.           |
| Users upload a git archive manually  | It loses webhook automation, exact commit verification, immutable provenance and the explicit handoff fence.                                                 |

### 5.3 Exact checkout and context format

The checkout uses the existing exact-commit discipline:

1. Clone with credential material confined to the child process environment.
2. Fetch the exact commit or the explicitly supported pull-request ref shape.
3. Verify `HEAD` equals the job's 40-character lowercase commit SHA. A moved
   ref fails closed with `GIT_COMMIT_MISMATCH`.
4. Inspect the resulting `.git/config` for persisted credential material before
   packing.
5. Pack the working tree without executing repository code, hooks or build
   commands.

The packed context is:

- the complete repository tree at that commit, excluding every `.git`
  directory and git metadata;
- a gzip-compressed tar, streamed rather than buffered in memory;
- deterministic for the same commit and normalized options, including stable
  path ordering, normalized owners/modes where appropriate and a zero gzip
  timestamp, so retries can reuse the same content digest;
- limited by the same compressed, extracted, entry-count and path-length caps
  as an uploaded context;
- hashed over the exact compressed bytes. That SHA-256 is the context digest
  (`sourceRef` on the resulting deployment).

The context is intentionally **not** filtered to `rootDirectory`. A monorepo
Dockerfile commonly needs shared packages outside the service directory, and
`watchPaths` would be misleading if those files could trigger a build but were
absent from the build input. Docker-style ignore behaviour remains a build
concern: `.dockerignore` files are packed as part of the repository and the
Dockerfile frontend applies their normal semantics. Packing never interprets
them as a source filter.

Phase 1 does not support submodules or Git LFS. A checkout containing
`.gitmodules`, gitlink entries or an LFS pointer input fails with an explicit
unsupported-input error rather than silently packing empty directories or
pointer files. Adding either feature later requires exact commit-pinned object
verification and the same credential confinement as the top-level clone.

### 5.4 Git build-context store

Git checkout contexts are internal provenance objects, not user uploads. The
plane keeps them in a separate git-context row/object namespace while reusing
the build-context object-store implementation, streaming checks, retention
sweep interface and storage quota accounting. A context row records:

- context id, job id, team, cell and app target;
- compressed SHA-256 and byte count;
- object storage key, status, creation time and expiry;
- the exact commit and binding id as immutable provenance.

Separating these rows from user uploads gives three invariants:

- an internal context cannot be deployed through the user upload endpoint by
  guessing or copying an upload id;
- user upload listing and idempotent-retry semantics never expose private git
  content metadata beyond the owning app's deployment view;
- retention and quota accounting can distinguish user-supplied bytes from
  system-created checkout bytes while still enforcing one bounded store.

Bytes count toward the team `upload_storage_bytes` quota from the image
pipeline; git-created bytes are not a quota bypass even though that column name
is upload-centric. A queued or running image build pins its context. After
terminal state, the object follows the configured build-context TTL; rollback
does not depend on retaining it because a rebuild can clone the recorded exact
commit again.

### 5.5 Handoff protocol

The upload and handoff are separate operations because the context can be large:

1. `PUT /api/internal/git-deploy/jobs/{jobId}/context` streams the compressed
   context. The plane verifies ownership, state, lease, size and SHA-256. The
   object is content-addressed and inert: by itself it changes no deployment.
2. `POST /api/internal/git-deploy/jobs/{jobId}/complete-source` reports the
   context digest, byte count and normalized build options. The plane performs
   one transaction that:
   - re-checks runner ownership, lease, cancellation and supersede intent;
   - requires the stored object digest and byte count to match the report;
   - marks the source job handed off;
   - writes the immutable git provenance and build configuration to a new
     `plane_image_builds` row;
   - creates the linked container deployment in `BUILDING` state with
     `source='git'` and `source_commit` set;
   - applies the per-app supersede rules to older pending image builds; and
   - writes audit and outbox rows.

Both operations are idempotent. A retried byte upload for the same job and
digest returns the existing stored object. A retried handoff returns the
existing image build/deployment linkage instead of inserting a second build.
A handoff that loses the lease, cancellation race or supersede race receives a
typed `409`; already uploaded bytes remain inert and are removed by retention.

## 6. Build strategy resolution

The app binding resolves the image build pipeline's strategy hook
([§10](image-build-pipeline.md#10-build-strategy-hook)) at enqueue time:

```json
{
  "strategy": "dockerfile",
  "strategyVersion": "dockerfile-v1",
  "dockerfilePath": "apps/web/Dockerfile",
  "target": "production",
  "buildArgs": { "NODE_ENV": "production" },
  "detection": null
}
```

Rules:

- Phase 1 accepts only `strategy='dockerfile'`.
- `dockerfilePath` is repository-relative because the context root is the
  repository root. It may not be absolute, contain `..`, contain a NUL byte or
  exceed the bounded path length.
- The default is `Dockerfile` when `rootDirectory='.'`; otherwise it is
  `<rootDirectory>/Dockerfile`.
- `target` follows the image pipeline's stage-name validation.
- `buildArgs` follows the image pipeline's entry-count, key and value bounds.
  Values are public and must never include secrets.
- Secret build variables are copied from the sealed binding environment into
  the image-build claim and delivered as BuildKit secret mounts. They are never
  written into the context.
- The runner verifies that the Dockerfile exists in the extracted context and
  records the exact bytes as `effectiveDockerfile` on the image build.
- Worker `installCommand` and `buildCommand` play no role in an app image
  build. A repository that needs shell-generated input must express that input
  in its Dockerfile or use a later generated strategy.

This preserves the additive path for a `generated` strategy: the binding can
later resolve detector metadata and a synthetic Dockerfile without changing the
checkout, context or build-runner trust boundary.

## 7. Push routing and watch paths

App bindings use the same `routeChangedFiles` decision as Worker bindings and
the monorepo routing document (#359):

1. `[redeploy-all]` in the head commit message deploys every matching binding.
2. Unknown, truncated, forced or failed-to-compare changed-file sets deploy
   every matching binding conservatively.
3. A repository-root build input deploys every matching binding.
4. A change inside `rootDirectory` deploys that app.
5. A change matching one of the app's `watchPaths` deploys that app.
6. Otherwise the plane records a terminal `SKIPPED` row with the routing
   metadata; no runner work is queued.

`watchPaths` are repository-relative globs and never alter the packed context.
They only answer whether this app needs a build for this push. This distinction
is important for monorepos: `packages/shared/**` can trigger an app whose root
is `apps/web`, and because the context is the repository tree, the Dockerfile
can actually consume that shared package.

A manual redeploy bypasses changed-file routing for the newest commit already
recorded for the binding, exactly as Worker redeploy does. It does not fetch a
moving branch head implicitly; it uses an exact commit already present in
history or an explicit initial commit supplied when the binding was created.

The routing event metadata keeps `rootDirectory`, `watchPaths`, the matched
rule and the matched file when present. App and Worker skipped rows are
therefore auditable in the same shape, while their target objects make the
resource unambiguous.

## 8. Queue ordering, supersede and leases

### 8.1 Two queues, one per-app ordering key

There are two execution queues in the end-to-end path:

- the generalized git source-job queue, claimed by `git-runner`;
- the image-build queue from the image build pipeline, claimed by
  `build-runner`.

Both use the same target key for one app: `(targetType='app', containerId)`.
Worker jobs use `(targetType='worker', workerId)`, so an app and a Worker with
similar display names never serialize or supersede each other accidentally.

The plane takes the per-target queue lock for every deployment-intent mutation.
For apps this includes a git push job handoff, manual image deployment, upload
deployment, rollback and a configuration mutation that creates a deployment.
This single ordering point is what prevents two independent queues from
deciding contradictory winners.

### 8.2 Source-job states

App source jobs use a smaller state machine than Worker artifact deployments:

```text
QUEUED → CLONING → PACKING → UPLOADING → HANDED_OFF
   │         │         │          │
   └─────────┴─────────┴──────────┴→ FAILED / CANCELED / SUPERSEDED

SKIPPED (terminal, recorded at intake)
```

Meaning:

| State        | Meaning                                                                                        |
| ------------ | ---------------------------------------------------------------------------------------------- |
| `QUEUED`     | Waiting for a git-runner claim.                                                                |
| `CLONING`    | Fetching and verifying the exact commit.                                                       |
| `PACKING`    | Producing the deterministic compressed context. No repository code executes.                   |
| `UPLOADING`  | Streaming context bytes to the plane and/or completing the handoff request.                    |
| `HANDED_OFF` | Terminal for the source job: the atomic transaction created the linked image build/deployment. |
| `FAILED`     | Checkout, packing, upload or validation failed before handoff.                                 |
| `CANCELED`   | Operator cancellation took effect before handoff.                                              |
| `SUPERSEDED` | Newer app deployment intent took effect before handoff.                                        |
| `SKIPPED`    | Routing proved the push irrelevant; no checkout was queued.                                    |

`HANDED_OFF` is deliberately not deployment success. It must be rendered as a
handoff, and it must not produce a success commit status, success notification
or healthy-deployment evidence. Final success or failure belongs to the linked
image build and container deployment.

### 8.3 Source-job leases

The lease shape remains the existing pull-model one: runner id, attempt count,
heartbeat, bounded lease expiry and fencing on every mutation. The app target
changes only the recovery classification because every pre-handoff side effect
is local or inert:

- Expired `CLONING` and `PACKING` attempts may be requeued up to the same
  bounded attempt count used for git deployments.
- Expired `UPLOADING` attempts may also be requeued. Context bytes are
  content-addressed and inert, and the handoff transaction is atomic: observing
  the row still in `UPLOADING` proves no image build was created. A stale runner
  that later finishes cannot mutate the job because ownership and lease fencing
  reject it.
- A queued replacement suppresses requeue, matching the existing lease-recovery
  rule.
- Once `HANDED_OFF` is committed the source job has no lease and never resumes.
  The image-build row then has its own independent lease, attempt count and
  runner identity namespace.

Cancellation is exact before handoff. A queued job becomes `CANCELED`
immediately. An executing job receives cancellation intent, the runner aborts
within one heartbeat interval, and the completion fence rejects a racing
handoff. Operator cancellation takes precedence in the terminal reason when it
races a supersede; the event metadata still records the replacement when one
exists.

### 8.4 Supersede semantics across both stages

Newer deployment intent for the same app orders older work as follows:

- Older `QUEUED` source jobs become `SUPERSEDED` in the enqueue transaction.
- A delayed or replayed push whose commit is ancestor-or-equal of the
  current head for its binding and ref never queues: under the per-target
  queue lock the intake validates the push against the persisted
  `before_commit_sha -> commit_sha` chain and records it as a birth-terminal
  `SUPERSEDED` job with error code `STALE_PUSH` (exact redeliveries of an
  already-processed push deduplicate against the original job instead).
  Stale records are audit history only — they never become the head, and
  latest-known-commit reads behind operator redeploy exclude them. A push
  whose before tip is the current head always queues, so a force-push that
  rolls the branch back to an earlier deployed commit still deploys.
- An executing app source job receives explicit supersede intent. Unlike a
  Worker artifact deploy, every app source-job side effect is still local or
  inert before handoff, so there is no reason to let known-stale work finish.
  The runner aborts on heartbeat or at a phase boundary; if it ignores the
  signal, the handoff fence rejects it.
- Creating a newer image build marks older queued image builds `SUPERSEDED` and
  sets supersede intent on an executing older image build, exactly as specified
  by the image pipeline's [§8.4](image-build-pipeline.md#84-supersede-and-cancellation).
  The older build never activates after that intent is committed.
- A manual image/upload deployment, rollback or configuration deployment is
  newer app deployment intent too. It supersedes pending source jobs and image
  builds in the same per-app transaction, even though it does not itself enqueue
  a build. This prevents an old asynchronous image from activating after the
  operator deliberately moved the app to newer configuration or source state.
- The active deployment is never rolled back or replaced merely because a new
  job is queued. Replacement happens only through the normal verified image
  activation transaction.

A completion race is resolved by transaction order and fencing, not by runner
timestamps. If an older build activates before supersede intent commits, that
activation was still the newest intent at its commit time and the newer queued
work will replace it. If supersede intent commits first, the older completion
is rejected and cannot activate.

### 8.5 Commit-status and notification authority

Existing Worker git rows drive commit statuses directly. That is not correct
for app rows because `HANDED_OFF` is not a deployment result. The implementation
must therefore make commit-status mapping target-aware:

- app targets use a new `openflare/app-git-deploy` commit-status context, so
  they cannot overwrite the existing Worker `openflare/git-deploy` status;
- checkout progress and handoff may report `pending` under that app context,
  but handoff must never report success;
- a source-job failure before handoff reports a truthful failure under that
  context because no image build will follow;
- once handoff commits, the linked image build/deployment terminal state owns
  the authoritative app status for the exact commit;
- build failure, cancellation and supersede report truthful non-success states;
- deploy success is enqueued only after the image digest is verified and the
  container deployment activation transaction commits.

The same rule applies to user notifications: checkout failure can notify as a
failed source preparation, but deployment success/failure notifications are
emitted from the image build/deployment outcome, not from `HANDED_OFF`.

## 9. Source switching and rollback

### 9.1 Deployment source is history; a git binding is continuous intent

Every deployment row records how its image was produced: `image`, `upload` or
`git`. That field is immutable history. It is not, by itself, a lock on future
deployments.

Continuous source intent is represented by the active git binding:

- Connecting or re-enabling an app binding switches future image production to
  git. It does not mutate the currently active image/upload deployment.
- While that binding is active, requests that introduce a non-git image source
  — changing the image reference or deploying from an upload — are rejected
  with `409 OF_CONTAINER_GIT_BINDING_ACTIVE`. This avoids silent drift where a
  manual image is overwritten by the next push.
- Disabling the binding is the explicit switch away from git. It stops webhook
  intake for that binding. A following image or upload deployment changes the
  deployment source and supersedes any still-pending git work through the
  per-app ordering rule.
- Re-enabling or recreating the binding switches future intent back to git. The
  current manual deployment keeps serving until a git-built image succeeds.

This model intentionally does not add a third mutable app-level source enum.
The active deployment's historical `source` and the binding's active/disabled
state already answer the two independent questions: "what is running?" and
"what may automation deploy next?"

### 9.2 Configuration changes while git is bound

A git binding owns the image source, not the whole app configuration. Operators
must still be able to change environment variables, ports, instance size,
health checks, restart policy and similar non-source fields.

A configuration-only update is therefore allowed while the binding is active.
It creates a normal immutable deployment using the currently active image
digest. If the base deployment was git-built, the new row inherits
`source='git'`, the same `sourceCommit`, `sourceRef` and originating build
metadata because the image itself still came from that build. The update is
newer deployment intent and supersedes pending asynchronous work as described
in §8.4. This conservative ordering is necessary because deployment rows are
immutable: allowing an older pending build to activate after the configuration
deployment could otherwise reactivate stale configuration. A future build
system that composes the newest configuration at activation time may narrow
this rule, but that is a separate compatibility decision.

Rollback is also allowed. The new rollback deployment copies the target
deployment's image digest and provenance. It supersedes pending builds because
it is an explicit operator deployment decision; it does not disable the git
binding, so a later push can move the app forward again.

### 9.3 Initial deployment when connecting git

A binding creation or app creation request may carry an exact
`initialCommitSha` selected by the caller from the provider catalog. When
present, the same transaction queues the first source job with delivery kind
`operator-connect` or app creation. When absent, the binding simply waits for
the first matching push or an explicit redeploy backed by known history.

The plane does not treat a branch name as a deployment source. The initial
commit is exact immutable input even if the branch moves before the runner
claims the job; a later push supersedes it normally.

### 9.4 Rollback metadata and rebuild-from-commit

For a git-built deployment:

- `source` is `git`;
- `sourceRef` is the packed context SHA-256, not the commit;
- `sourceCommit` is the exact 40-character commit SHA;
- `buildId` is the image build id;
- the image build row links back to the git source job and stores immutable
  repository, branch/ref, actor, delivery, root, Dockerfile and routing metadata.

The existing `source_commit` column is therefore the rollback planner's stable
input. If the image digest is absent locally and in the registry, the planner's
`rebuild-from-commit` mode means exactly that: requeue a source job for the
recorded commit and the build configuration snapshot associated with the
original build. It never means "use the current branch head" and never silently
uses the current binding after a repository, branch or root change.

A rebuild can fail closed when the binding was removed, the installation or
connection is no longer active, or the exact commit is no longer reachable.
That failure is preferable to deploying different source. The retained image
retention policy remains the normal rollback path; rebuild-from-commit is the
exceptional recovery path.

## 10. API, audit and observability

### 10.1 Deployment view

Container deployment views extend the image pipeline's deployment fields rather
than introducing a parallel shape:

```json
{
  "deploymentId": "dep_…",
  "status": "ACTIVE",
  "source": "git",
  "sourceRef": "…context sha256…",
  "sourceCommit": "…40 hex…",
  "buildId": "bld_…",
  "git": {
    "provider": "github",
    "repository": "acme/platform",
    "branch": "main",
    "ref": "refs/heads/main",
    "actorLogin": "octocat",
    "deliveryId": "…",
    "sourceJobId": "gd…",
    "rootDirectory": "apps/web",
    "dockerfilePath": "apps/web/Dockerfile"
  }
}
```

`git` is null for image and upload deployments. Secret values, forge tokens,
credential references and build arguments are not included in this object. The
full build log path remains the deployment/build-log API defined by the image
pipeline, with git source stages linked when relevant.

### 10.2 Audit events and metrics

New audit events are additive and redacted:

- `container.git.bind` and `container.git.disable` with target, repository,
  branch, root and whether an initial commit was queued;
- `container.git.source.handoff` with source job id, image build id, commit and
  context digest;
- `container.build.enqueue`, completion, failure and cancellation events from
  the image pipeline, now carrying `sourceKind='git'` when applicable;
- source-switch refusals are not separate audit events unless the request is
  otherwise authenticated and rate-limited; successful switches are represented
  by the binding-disable and deployment events.

Metrics follow the image pipeline cardinality rules. Useful additions are
checkout duration by provider/result, context bytes by result, handoff failures
by error code, and queue depth split by target type. Labels use bounded machine
values, never repository names or user-controlled strings.

## 11. Security model and invariants

| Threat                                                    | Mitigation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Build step steals forge credentials                       | Credentials never leave the plane/git-runner boundary and are never in the context or image-build claim.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Credential persists in `.git/config` or remote URL        | Existing exact-clone inspection fails the job; `.git` is excluded from the packed context.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| A moved branch or ref deploys the wrong content           | The runner verifies the checked-out `HEAD` equals the immutable commit SHA; mismatches fail closed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| A stale git-runner hands off after cancellation/supersede | Handoff is fenced by job id, runner id, attempt, lease, cancellation and supersede intent in one plane transaction.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| A stale build-runner activates an old image               | Image-build completion and activation use the image pipeline's lease, build id, attempt and supersede fence.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Cross-team context access                                 | Context rows are team-scoped; the build runner can download only the context bound to its claimed build id; no arbitrary URL or object key is accepted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Upload endpoint confused with internal git context        | Git contexts use a separate internal row/object namespace and are never valid input to the user upload deployment API.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Malicious archive or symlink escapes extraction           | The image build runner applies the pipeline's archive extraction caps and path rules; packing does not follow symlinks.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Build secret leaks into image metadata/logs               | Secrets use BuildKit secret mounts, public build args are separate, and output is redacted/scanned under the image build pipeline rules.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Git-runner substitutes content for the claimed commit     | This is inside the existing trusted-runner boundary. The design records exact commit/context provenance for audit, but trust in that runner is explicit.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Malicious checkout fills the git-runner disk              | The clone-time repo and home directories share the same byte/entry budget as the build; baseline-aware filesystem deltas and free-space floors count hidden usage, aborting git with `GIT_CLONE_LIMIT_EXCEEDED`.                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Untrusted build fills the runner disk                     | Build containers have no host bind mounts. Their only writable workspace is a per-job tmpfs volume whose kernel byte and inode limits also charge unlinked files still held open; a read-only scanner rejects links and special files before the artifact is copied back. Copy-out also requires a workspace-sized free byte and inode margin on the host filesystem. The script pins a non-raisable per-file `RLIMIT_FSIZE`. tmpfs pages count against the writer's memory cgroup, so the build container's memory limit is `GIT_BUILDER_MEMORY` plus the workspace, `/tmp` and `/dev/shm` sizes: a full workspace fails with ENOSPC, not an OOM kill. |
| Large monorepo context exhausts storage                   | Compressed/extracted caps, per-team storage quota, TTL and pinned-context retention apply equally to git contexts.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

Security invariants to test when implemented:

- A build-runner claim contains no installation id credential, connection token,
  clone auth header, credentialed remote or `.git` data.
- The packed context contains no `.git` entry and no forge credential sentinel.
- The context digest in the image-build claim equals the exact uploaded bytes.
- A submodule or LFS input fails closed in phase 1.
- A superseded or canceled source job cannot complete handoff, even if its
  bytes were fully uploaded.
- A superseded image build cannot activate, even if it pushed successfully.
- A manual image/upload deployment cannot be created while a git binding is
  active, and becomes possible after the binding is disabled.
- Rollback copies exact provenance and never re-resolves a moving branch.

## 12. Rollout, compatibility and contracts

- Worker rows migrate to `target_type='worker'`; their API shape, queue
  behaviour and commit statuses remain compatible.
- The feature depends on the image build pipeline. It is behind the image-build
  feature flag plus an app-git-source flag until both the handoff and build
  runner are deployed. Disabled planes reject app binding creation and app git
  redeploys without queueing work.
- No Runtime protocol change is expected. The cell still receives only a
  digest-pinned container image and existing registry credentials.
- OpenAPI, console types, authorization inventory, resource catalog and the
  generated contract matrix are updated in the implementation change that adds
  the API surface. New public deployment fields and operations are registered
  under the existing containers resource rather than creating a parallel
  resource family.
- Build logs and source-job events are tenant-scoped and redacted. Context
  bytes are not exposed through a management download endpoint.
- Multi-runner operation is safe because both queues are pull-based and fenced;
  cache affinity remains an optimization owned by the build cache design, not a
  correctness requirement.

## 13. Implementation sequence

1. **Generalize the binding model.** Add target shape, app routes, validation,
   migration, worker compatibility tests, authorization inventory entries and
   OpenAPI/resource catalog updates.
2. **App source-job queue.** Generalize webhook routing and the git queue key,
   add app source-job states, lease recovery, cancellation/supersede intent and
   fake-runner tests.
3. **Checkout packing and context store.** Implement deterministic packing,
   internal context upload, unsupported submodule/LFS detection, digest
   verification, retention and quota accounting.
4. **Atomic handoff.** Add the source-completion endpoint, immutable provenance,
   image-build/deployment insertion, per-app supersede integration and idempotent
   retry tests.
5. **Build execution.** Teach the image build implementation to accept
   `sourceKind='git'` and the binding-resolved Dockerfile configuration. No
   forge capability is added to `build-runner`.
6. **User-facing provenance and rollback.** Extend deployment views, console
   display, commit statuses, notifications and rebuild-from-commit recovery.
7. **Real integration lane.** Add the release-matrix test with a fixture forge
   or test repository, real checkout, BuildKit build, registry push, activation,
   supersede race, cancellation and rollback evidence.

Each step must leave the system fail-closed. In particular, step 2 must not be
able to create contexts before step 3 exists, and step 4 must not activate a
container before the image build pipeline itself is functional.

## 14. Test plan for implementation

### Unit and store tests

- Binding schema accepts exactly the worker/app field combinations and rejects
  cross-target fields, invalid Dockerfile paths, oversized build args and
  secret/arg collisions.
- Migration backfills existing rows as Worker targets and preserves the old
  queue, binding uniqueness and API responses.
- Target-keyed advisory locks, queued-commit uniqueness and delivery dedupe do
  not collide across worker/app targets.
- Routing fixtures prove root, watch path, root-input, forced-push,
  unknown-diff, skipped and `[redeploy-all]` behaviour for app bindings.
- Context packer fixtures prove deterministic output, no `.git`, safe symlink
  handling, size/entry caps, submodule rejection and LFS rejection.
- Handoff idempotency, digest/byte mismatch, stale runner, expired lease,
  cancellation race and supersede race.
- Lease recovery requeues expired pre-handoff states at most the configured
  attempt count and never resurrects a handed-off job.
- Source switching: active binding rejects image/upload source changes, config
  updates inherit git provenance, disabling the binding permits a manual source
  deployment, and rollback copies exact commit metadata.

### Plane integration with fake runners

- Push webhook enqueues app source jobs only for matching branch/root/watch
  bindings and records skipped rows otherwise.
- A fake git-runner claims, uploads a context, hands off exactly once, and the
  transaction creates exactly one image build and one `BUILDING` deployment.
- Push A followed by push B supersedes A's queued source job; executing A is
  aborted or fenced, and only B can create a build.
- A source job handed off while an older image build is executing supersedes
  that build; the older build cannot activate even when fake completion races.
- A manual deployment after disabling git supersedes pending git work; the same
  request is rejected while binding is active.
- Image-build terminal events produce the authoritative commit status and
  notification; `HANDED_OFF` never produces a success status.
- Authorization negative matrix covers API keys, members, viewer/deployer roles,
  cross-team access and internal runner tokens.

### Real integration / release matrix

- A fixture repository push builds and deploys a small Dockerfile app end to
  end; the served image is digest-pinned and deployment metadata contains the
  exact commit/context/build link.
- A monorepo fixture proves a change in a watched shared directory rebuilds the
  app and the Dockerfile can consume files outside `rootDirectory` but inside
  the repository.
- A change outside root/watch records `SKIPPED` and starts no runners.
- Cancellation and supersede stop stale work without changing the active
  deployment.
- Build secrets are absent from the context, image history, logs and build
  arguments; public build args are visible only where expected.
- Rollback to a retained git-built deployment works without a rebuild; removing
  the retained image in a controlled fixture exercises exact-commit rebuild or
  the typed failure when credentials/source are unavailable.

## 15. Deliberate follow-ups

- App preview deployments reuse this checkout boundary; their cost, hostname,
  approval and teardown design is in
  [previews.md](previews.md#container-app-previews-design).
- Generated Dockerfile strategies use the same strategy hook (#393).
- Submodule and Git LFS support require explicit object-pinning design before
  either is enabled.
- A narrower configurable context root can be considered as a performance
  optimization, but only alongside routing semantics that remain truthful for
  watched shared files.
- Commit provenance attestations and image signing can build on the immutable
  commit/context/digest chain; they are not part of phase 1.
