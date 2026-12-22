# Image build pipeline and local upload source

Status: design for issue #384 (parent #382, milestone M2 in #325).

This document is the design-first deliverable for the image build pipeline. It
covers runner placement, the first-party registry, sandboxing, build secrets,
garbage collection and quotas. Implementation follows in separate, reviewable
changes; no build path is enabled by this document alone.

Decision summary:

| Topic            | Decision                                                                                                                                  |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Runner placement | A separate, pull-model `build-runner` service, never the cell runner and not a new kind inside `git-runner`.                              |
| Registry         | A first-party OCI Distribution registry with per-team repository ACL, TLS and system-managed pull credentials; digests are authoritative. |
| Sandbox          | Rootless BuildKit in a hardened, non-root container with cgroup, disk, time and log limits; no host Docker socket.                        |
| Secrets          | Sealed build environment delivered in memory, mounted as BuildKit secret files; never build arguments, environment or layers.             |
| GC               | Upload TTL, keep the active plus the last N successful deployment digests per app, bounded build/log retention, registry blob GC.         |
| Quotas           | Per-team concurrency, monthly builds/minutes, image storage and upload storage; fixed per-build resource bounds.                          |

## 1. Scope

The first consumer is **local upload**: a user or CLI sends a compressed build
context, the platform builds it, pushes the result to a first-party registry,
and deploys the digest-pinned image. This source needs no Git provider, webhook
or branch logic, so it proves build, push, digest handoff and deploy end to end
with the fewest moving parts.

In scope:

- A pull-model image build queue with leases, cancellation and terminal
  reporting.
- An isolated build sandbox with CPU, memory, disk, process and wall-clock
  limits.
- A first-party OCI registry as the default push target, with per-team
  repository isolation.
- Build secrets delivered as secret mounts, never as build arguments or image
  layers.
- A digest-only handoff into the existing standalone container deployment path.
- The local upload API, deployment source metadata and build logs.
- Retention for uploads, images, build rows and logs.
- Build quotas and per-build limits.

Out of scope for this phase, tracked separately:

- GitHub-sourced apps and push-to-deploy (#385; design in
  [app-git-sources.md](app-git-sources.md)).
- Console drag-and-drop upload (#386).
- Framework detection and generated Dockerfiles (#393).
- Compose `build:` support (#361).
- App preview deployments (#387; design in
  [previews.md](previews.md#container-app-previews-design)).
- Shared or remote build cache design (#360).
- User-owned external registries as a push target.
- Multi-architecture image builds and image signing.

## 2. Current state

The existing pieces the pipeline must fit into:

| Area                  | Current behaviour                                                                                                                                                                               | Constraint for this design                                                                                  |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Standalone containers | Image-only. `POST .../containers` resolves a tag to a digest and stores an immutable deployment spec (`apps/plane/src/admin/standaloneContainers.ts`).                                          | Desired state and deployment history must keep carrying digests only.                                       |
| Digest invariant      | `assertContainerSpec` refuses a non-digest `spec.image` (`apps/plane/src/containerSpec.ts`).                                                                                                    | A build result enters the same path as a resolved registry image.                                           |
| Registry credentials  | Team-owned pull credentials are stored encrypted and rendered to the cell as `containerRegistry` (`apps/plane/src/admin/registryCredentials.ts`, `apps/plane/src/renderInputs.ts`).             | The first-party registry reuses this pull path instead of inventing a second one.                           |
| Image resolution      | The plane resolves tags with an SSRF-pinned HTTPS lookup and refuses private destinations (`apps/plane/src/imageResolver.ts`).                                                                  | The first-party registry needs a deliberate, narrow trust exception if it is internal-only.                 |
| Worker git deploys    | `git-runner` claims worker jobs with a lease, builds an artifact in a hardened container, and reports terminal state (`apps/git-runner/lib/runner.mjs`, `apps/git-runner/lib/dockerBuild.mjs`). | Reuse the lease, cancellation, stage-log and redaction discipline; do not reuse the worker artifact output. |
| Build environment     | Worker git build variables are sealed with `SecretsCipher` and delivered only to the claimed runner (`apps/plane/src/gitBuildEnvironment.ts`).                                                  | Build secrets use the same sealing and redaction rules.                                                     |
| Deployment records    | `plane_container_deployments` rows are immutable and `active_deployment_id` selects the served spec.                                                                                            | Add build status and source metadata without breaking existing image deployments.                           |
| Team quotas           | `plane_team_quotas` has request, CPU, worker and preview limits (`apps/plane/src/schema.sql`).                                                                                                  | Add build-specific limits as nullable additive columns.                                                     |
| Object storage        | The asset store is content-addressed and team-scoped, with a separate retention sweep (`apps/plane/src/assetStore.ts`, `apps/plane/src/assetRetention.ts`).                                     | Build contexts need their own short-lived store; they must not be deleted by asset retention.               |

The pipeline does not exist today: `git-runner` produces worker artifacts and
has no image push or registry client, and there is no registry service in the
all-in-one composition.

## 3. Architecture

```text
CLI / console
     │  compressed context + deployment request
     ▼
plane API ──────────────► plane_container_uploads (object store, TTL)
     │
     │  enqueue build, own ordering and quota
     ▼
plane_image_builds (Postgres queue, lease, cancellation)
     ▲
     │  claim / heartbeat / report / logs
     │
build-runner (sandboxed, dedicated service)
     │  rootless BuildKit
     │  push by tag, report digest
     ▼
first-party OCI registry
     │  pull by digest with a per-team read credential
     ▼
cell runner (existing signed desired state)
```

The plane is the only writer of build intent, ordering and terminal state. The
runner is a replaceable executor: it claims work, builds, pushes and reports.
A lost or stale runner can never activate a deployment because activation is a
plane transaction fenced by the build id, attempt and lease.

### 3.1 Runner placement

**Decision: a separate `build-runner` service, not a new kind inside the
existing `git-runner`, and never the cell runner.**

Reasons:

- Image builds are CPU, memory and disk heavy. A dedicated service lets an
  operator place builders on separate nodes and keeps worker git deployments
  responsive when a build queue is saturated.
- The builder needs a different toolchain (BuildKit and a registry client) and
  a different sandbox from the worker artifact builder. Keeping it separate
  avoids growing the `git-runner` image and its Docker socket surface.
- A separate service gets its own scoped token, queue and concurrency limits.
  A compromised build executor cannot report worker deployments.
- The pull protocol is already proven by `git-runner` and `backup-runner`. The
  new service reuses the same lease, heartbeat, cancellation and terminal-state
  rules rather than inventing a push model.

The service is opt-in. In the reference all-in-one composition it runs under a
`builds` profile together with the registry. In multi-node deployments it runs
on a builder node with Docker access; it is not part of the cell.

The cell runner remains unchanged. It only pulls the resulting digest through
the existing registry-credential path.

### 3.2 Why not the existing git-runner

Reusing `git-runner` would save one service, but it would couple worker deploys
to image builds, mix two trust domains in one process, and force every
git-runner deployment to carry the BuildKit toolchain and registry credentials.
The shared code is still reused as the `openflare-runner-core` library: job
validation, lease supervision, workspace handling, bounded process execution,
stage logs and redaction.

## 4. Build queue and protocol

The queue is a Postgres table owned by the plane. It follows the lease shape of
`plane_git_deployments`: claim with `FOR UPDATE SKIP LOCKED`, a bounded lease, a
heartbeat, explicit terminal states, and a cancellation flag checked on every
heartbeat and before every state transition.

### 4.1 States

| Build state  | Meaning                                                      | Terminal |
| ------------ | ------------------------------------------------------------ | -------- |
| `QUEUED`     | Waiting for a runner.                                        | No       |
| `PREPARING`  | Runner claimed the job, downloaded and verified the context. | No       |
| `BUILDING`   | BuildKit is executing the Dockerfile.                        | No       |
| `PUSHING`    | The image is being pushed to the registry.                   | No       |
| `SUCCEEDED`  | Digest reported and verified; activation committed.          | Yes      |
| `FAILED`     | Build or push failed; the previous deployment keeps serving. | Yes      |
| `CANCELED`   | A user or supersede rule canceled the job.                   | Yes      |
| `SUPERSEDED` | A newer build for the same app replaced a queued job.        | Yes      |

A deployment created from a build has its own small state machine:

| Deployment state | Meaning                                                    |
| ---------------- | ---------------------------------------------------------- |
| `BUILDING`       | Build is queued or running; `spec` is not yet publishable. |
| `ACTIVE`         | Digest spec is stored, activated and published.            |
| `FAILED`         | Build failed; the row is retained for history and logs.    |
| `CANCELED`       | Build was canceled before activation.                      |
| `SUPERSEDED`     | A newer deployment replaced this pending one.              |

Existing image deployments are backfilled as `ACTIVE` with source `image`.

### 4.2 Claim payload

The claim response contains only what the runner needs for one attempt:

```json
{
  "buildId": "bld_...",
  "deploymentId": "dep_...",
  "teamId": "team-...",
  "projectId": "prj_...",
  "environmentId": "env_...",
  "cellId": "cell-...",
  "containerId": "ctr_...",
  "containerName": "api",
  "strategy": "dockerfile",
  "strategyVersion": "dockerfile-v1",
  "context": {
    "sha256": "…64 hex…",
    "bytes": 1234567,
    "expiresAt": "2026-12-09T00:00:00.000Z"
  },
  "dockerfile": "Dockerfile",
  "target": null,
  "buildArgs": { "NODE_ENV": "production" },
  "buildEnvironment": [{ "name": "NPM_TOKEN", "secret": true, "value": "…" }],
  "push": {
    "registry": "registry.example.test",
    "repository": "team-.../api",
    "tag": "build-bld_...",
    "username": "…",
    "password": "…"
  },
  "limits": {
    "cpus": "2",
    "memory": "2g",
    "pidsLimit": 512,
    "diskMb": 10240,
    "timeoutMs": 1200000,
    "outputLimitBytes": 2097152,
    "maxImageBytes": 5368709120
  },
  "cachePolicy": { "mode": "per-project" },
  "protectedOwners": [
    {
      "teamId": "team-...",
      "projectId": "prj_...",
      "environmentId": "env_...",
      "containerId": "ctr_..."
    }
  ]
}
```

Rules:

- `buildEnvironment` and `push` are memory-only. They are never stored in the
  job row, never written to a stage log and never placed in the build context.
- `buildArgs` are public. The API rejects a key that collides with a build
  secret name and documents that build arguments are visible in image metadata.
- The context download URL is derived from `buildId`; it is not a signed
  arbitrary URL. The runner authenticates with its scoped bearer token and
  verifies the SHA-256 while extracting.
- The push repository must equal `<teamId>/<containerName>` and the tag must
  equal `build-<buildId>`. The plane rejects a completion that names another
  repository, even if the registry accepted the push.
- `projectId`, `environmentId` and `containerId` are the build-cache owner
  fields (build-cache design §4.1): identifiers only, never display names or
  secrets. `projectId` and `environmentId` are `null` for a legacy container
  without an environment; a claim with any null owner id is a cache-off build
  and the runner must never invent an owner (§12).
- `cachePolicy` is the policy recorded on the job row at enqueue: new jobs
  record `per-project`. A missing or malformed recorded policy reads as
  `off` at claim time, and a claim without a complete owner tuple is forced
  to `off`. Recording `per-project` does not enable caching by itself: a
  runner with `BUILD_CACHE_MODE=off` still runs the build uncached.
- `protectedOwners` is the bounded queued-owner snapshot (§8.4): the distinct
  cache owners with a `QUEUED`, `PREPARING`, `BUILDING` or `PUSHING` build on
  the claimed build's cell, including the claimed owner, sorted by owner
  tuple and capped at 256 entries. Entries carry identifier fields only —
  never build arguments, build-environment values, push credentials or any
  secret-derived value. The snapshot rides on a successful claim; when no job
  is claimed there is no snapshot and eviction falls back to active leases.

### 4.3 Runner endpoints

All runner endpoints live under `/api/internal/image-builds` and require a
dedicated `PLANE_BUILD_RUNNER_TOKEN`. The token must differ from
`PLANE_ADMIN_TOKEN` and `PLANE_GIT_RUNNER_TOKEN`; startup fails otherwise, in
the same way the git runner token is checked.

| Method | Path                         | Purpose                                                            |
| ------ | ---------------------------- | ------------------------------------------------------------------ |
| `POST` | `/jobs/claim`                | Claim one queued build with a lease.                               |
| `POST` | `/jobs/:buildId/heartbeat`   | Extend the lease; return cancellation and supersede flags.         |
| `POST` | `/jobs/:buildId/state`       | Record `PREPARING`, `BUILDING` or `PUSHING` with bounded metadata. |
| `GET`  | `/jobs/:buildId/context`     | Stream the compressed context; verify the digest.                  |
| `PUT`  | `/jobs/:buildId/logs/:stage` | Store one redacted stage capture.                                  |
| `POST` | `/jobs/:buildId/release`     | Release the lease on shutdown; requeue without failing the build.  |
| `POST` | `/jobs/:buildId/complete`    | Report the digest and image reference.                             |
| `POST` | `/jobs/:buildId/fail`        | Report a terminal error code and message.                          |

Claim, heartbeat, complete and fail use the same fencing rules as
`git-runner`: a runner that no longer owns the current attempt gets a typed
`409` and cannot mutate the job. A lease that expires is requeued once, then
failed with `BUILD_LEASE_EXPIRED`. The maximum attempt count is bounded. A
runner that shuts down mid-build stops claiming, gives the attempt a bounded
grace period to finish, and otherwise calls `release`: the attempt returns
to `QUEUED` under the same budget (releasing the final attempt fails it with
`BUILD_LEASE_EXPIRED`), so a routine restart never fails a user's build. If
the release cannot reach the plane, the lease expires and requeues from
there instead. The terminal report endpoint accepts `CANCELED` only when
`cancel_requested_at` is set and `SUPERSEDED` only when a newer build exists
for the same app; an unrequested cancellation or supersede report is a typed
`409`, not a terminal state the runner can invent.

Stage logs, state reports and failures are redacted with the attempt's build
secrets and registry push credentials. That material is re-derived from
durable state on each report — the sealed build environment is read from the
container row and the push credentials are requested with the same claim
inputs — so a restarted plane or another replica redacts the attempt the same
way. Once the registry credential issuer exists it must persist a resolvable
reference per attempt, because a re-issued credential is not necessarily the
value the claim delivered.

### 4.4 Completion and activation

`complete` is idempotent. The plane:

1. Rejects a digest that is not `sha256:<64 hex>` or an image reference outside
   the team repository.
2. Resolves the manifest with the team's read credential and requires the
   reported digest to match the manifest digest. A missing manifest, a tag that
   moved, or an authentication failure is a failed build, not a success.
3. Inside the activation transaction, after the idempotent-replay and attempt
   fencing checks, refuses activation when cancellation was requested or a
   newer build exists. That check is serialized with the user-cancel and
   enqueue transactions by the per-container lock, so a concurrent
   cancel/supersede cannot race the activation commit.
4. In the same transaction, writes the digest spec, marks the deployment
   `ACTIVE`, points `plane_containers.active_deployment_id` at it, records the
   audit event and publishes the cell revision.
5. Leaves the previous active deployment untouched if any step fails. The
   runner may retry `complete`; a retry after a successful activation returns
   the existing result instead of publishing again.

A failed or canceled build never changes `active_deployment_id`. For an app
created from an upload, the container has no previous deployment; it stays
`ERROR` (or `BUILDING` while queued) and is not rendered to the cell until a
build succeeds.

## 5. Sandbox

Build contexts are untrusted. The sandbox follows the discipline already used
by `apps/git-runner/lib/dockerBuild.mjs`: an explicit container boundary, no
host credentials, numeric non-root identity, dropped capabilities, read-only
root filesystem, bounded tmpfs, and a local invariant check before execution.

### 5.1 Builder

**Decision: rootless BuildKit inside a hardened container, with the runner as
the only client.**

- The runner starts one BuildKit daemon per build, or uses a pooled daemon with
  a per-build worker namespace. The daemon runs as a non-root user, in its own
  network namespace, with a read-only root filesystem and a bounded tmpfs.
- On hosts with `runsc`, the BuildKit container uses `runsc`; otherwise it uses
  the host runtime with rootless user namespaces. A build that cannot run
  rootless fails closed instead of falling back to a root daemon.
- A `runsc` runtime used for builds must be registered with `--allow-suid`.
  gVisor ignores setuid bits by default, so without it rootlesskit cannot run
  `newuidmap`/`newgidmap` and the BuildKit daemon exits at startup. The flag
  only honors setuid bits inside the sandbox; it grants nothing on the host.
- rootlesskit creates a user namespace, which the container engine's default
  seccomp profile refuses without `CAP_SYS_ADMIN`. The daemon therefore runs
  with `seccomp=unconfined` on both runtimes. Under `runsc` that profile would
  only filter syscalls inside the gVisor sandbox; the host kernel keeps
  gVisor's own filter, and AppArmor and the masked `/proc` paths are not
  relaxed. Under the host runtime the AppArmor and `/proc` relaxations are also
  required.
- The cache-off BuildKit state tmpfs is mounted `exec`; every other daemon
  tmpfs is `noexec`. The container engine mounts tmpfs `noexec` by default,
  and without overlayfs (rootless under `runsc`) the native snapshotter runs
  each build step from the state directory, so a `noexec` state mount fails
  every `RUN` with `exec /bin/sh: permission denied`.
- All capabilities are dropped except `SETUID`/`SETGID`. Those two are part of
  the container engine's default capability set and are required by the
  sandbox mechanism itself: without them the setuid `newuidmap`/`newgidmap`
  helpers cannot execute, so rootlesskit cannot establish the subordinate
  uid/gid map that keeps every build step unprivileged on the host. No other
  capability is granted, and `no-new-privileges` is deliberately not set for
  the same reason.
- Build steps never see the host Docker socket, the runner token, the plane
  token or the registry push credential. The runner talks to BuildKit through
  the container engine's stdio connection helper (`docker exec` into the
  per-build container), so the daemon exposes neither a host socket nor a
  network listener.
- The daemon container has no host mounts at all. The context, the Dockerfile
  and the secret files are streamed through the BuildKit session from the
  trusted runner side instead of mounting the context directory read-only,
  so even a daemon-level compromise has no host path to escape through. The
  output is pushed directly from BuildKit; the runner does not write an image
  tarball to the host filesystem.

A future image can swap BuildKit for another OCI builder as long as the same
job boundary and result shape are preserved.

### 5.2 Resource limits

Every build gets explicit limits; the runner refuses to start without them.

| Limit               | Default         | Enforced by                                |
| ------------------- | --------------- | ------------------------------------------ |
| CPU                 | 2               | BuildKit container cgroup                  |
| Memory              | 2 GiB           | BuildKit container cgroup                  |
| PIDs                | 512             | BuildKit container cgroup                  |
| Scratch disk        | 10 GiB          | BuildKit state directory quota and tmpfs   |
| Wall clock          | 20 minutes      | Runner timer; cancellation kills the build |
| Log output          | 2 MiB per stage | Runner capture cap and plane column bound  |
| Image size          | 5 GiB           | Registry manifest/config check after push  |
| Context, compressed | 100 MiB         | Upload API and streaming reader            |
| Context, extracted  | 1 GiB           | Runner file and metadata payload cap       |
| Context entries     | 100,000         | Runner archive-object cap                  |

All limits are configurable by the operator, with hard upper bounds in code.
A limit breach is a terminal `BUILD_LIMIT_EXCEEDED` or `BUILD_TIMEOUT` failure
with a clear message; it is never a silent truncation that produces a partial
image.

### 5.3 Network policy

Builds need public package registries, so a fully internal network is not
usable. The build network therefore allows public egress and denies everything
that could reach the platform or a cloud control plane:

- Deny loopback, link-local, RFC 1918, carrier-grade NAT, IPv6 ULA, the host
  gateway, the Docker bridge gateway and every plane/cell network.
- Deny cloud metadata endpoints explicitly, including `169.254.169.254`,
  `169.254.170.2`, `100.100.100.200` and IPv6 equivalents, in addition to the
  link-local range rule.
- Resolve DNS through public resolvers, not the cell or plane resolver. A
  public name that resolves to a denied address is still dropped by the
  destination rules, so DNS rebinding does not reopen the path.
- Allow established and related traffic only.
- Do not mount `host.docker.internal`, the Docker socket, the plane socket or
  any host path.

The policy is implemented with network-namespace rules owned by the runner,
not by user-supplied Dockerfile instructions. Tests start a fake metadata
server and a fake plane-internal service and assert that build steps cannot
reach either. The runner creates a dedicated bridge per build, starts BuildKit
on that bridge with only the configured public resolvers as DNS upstreams,
then starts an idle holder container in the daemon's network namespace and
installs and verifies an nftables output chain there before the first
`buildctl` call. The only DNS destinations the namespace can reach are the
operator's public resolvers and Docker's embedded resolver, which forwards
exclusively to those upstreams; no cell or plane resolver is configured.
Setup failures are terminal `BUILD_NETWORK_POLICY_FAILED` failures; there is no
unfiltered fallback.

One narrow exception exists because the daemon itself (not a build step)
must push the result: before the daemon starts, the runner resolves the
claim's push registry host from its own network and allows exactly those
addresses on the registry port, pinning the answers into the daemon with
`--add-host`. Metadata and loopback answers are refused, resolution
failure fails the build closed, and no other private destination opens.
Build steps share the daemon's namespace and can therefore reach the same
registry host:port, but they hold no push credentials, so the registry
answers them with authentication errors only; every other platform and
metadata destination stays dropped. When the registry certificate is
signed by a private CA, `BUILD_RUNNER_REGISTRY_CA_FILE` pins that bundle
into the daemon as a single read-only mount for the same reason.

When the registry runs as a container on the runner's own Docker host (the
all-in-one `build-registry` service), its resolved address sits on another
user-defined bridge, and Linux Docker drops traffic routed directly between
bridges. A registry container carrying the label
`openflare.build-registry=true` whose address matches the resolved one is
therefore attached to the build bridge for the build's lifetime instead:
the runner creates that bridge with inter-container communication enabled,
runs `docker network connect`, and pins the registry's address on the build
bridge (not its compose-network address) into `--add-host` and the egress
allow rule. The bridge then holds only the daemon and the registry, the
egress chain still limits the daemon to the registry port, and every build
has its own bridge. The runner detaches the registry before it removes the
bridge, including bridges a crashed runner left behind. A publicly routable
registry address skips the lookup, more than one matching container or an
unreadable Docker answer fails the build closed, and a recreated registry
container restarts a per-owner cache worker so its bridge is attached again.

Operators can tune the policy with `BUILD_RUNNER_DNS_SERVERS` (comma-separated
public resolvers), `BUILD_RUNNER_DENY_CIDRS` (extra plane/cell/registry ranges)
and `BUILD_RUNNER_NETWORK_IMAGE` (an explicit holder image; the runner defaults
to its own image).

### 5.4 Context extraction

The runner extracts the compressed context itself before handing a directory to
BuildKit:

- Accept only gzip-compressed tar for phase 1. The API rejects other content
  types.
- Reject absolute paths, `..` components, NUL bytes, device nodes, FIFOs and
  entries that resolve outside the extraction root.
- Reject hard links, and symlinks whose target is absolute or resolves
  outside the extraction root; never follow a symlink while writing a later
  entry.
- Do not restore setuid, setgid or sticky bits. Apply a fixed owner and mode.
- Cap total decompressed tar bytes, file and metadata payload bytes, archive
  objects (including metadata headers and implicitly created ancestor
  directories) and path length before and during extraction. Global PAX records
  are additionally limited to 256 keys and 64 KiB in aggregate.
- Remove the extraction directory after the build, on success or failure.

## 6. Build secrets

Build secrets reuse the sealed build-environment mechanism already used by
worker git deployments (`apps/plane/src/gitBuildEnvironment.ts`):

- Secrets are sealed with `SecretsCipher` and stored with the build
  configuration, not in the build job payload table.
- The claim response decrypts them into memory only. The runner registers every
  value with its redactor before any child process starts.
- The runner writes each secret to a `0600` file under a per-build directory
  that is not part of the build context, then passes it to BuildKit as
  `--secret id=<name>,src=<file>`.
- The Dockerfile must request the secret explicitly with
  `RUN --mount=type=secret,id=<name>`. A secret is never passed as an `ARG`,
  `ENV`, build argument, label, image layer or Docker config entry.
- Stage logs are masked with the existing `maskBuildOutput`/`stageCapture`
  logic, including partial, base64, URL-encoded and JSON-escaped forms.
- A build secret name may not collide with a public build argument. The API
  rejects the request before enqueueing.
- The runner deletes the secret files after the build, including on timeout and
  cancellation.

Registry push credentials are not build secrets. They are held by the runner,
used by `buildctl` outside the build steps, and never written into the context
or exposed through the BuildKit socket.

Private base images are not supported in phase 1. A Dockerfile that needs a
private `FROM` image fails with a clear error; adding scoped base-image pull
credentials is a follow-up.

## 7. First-party registry

### 7.1 Decision

The default push target is a first-party OCI Distribution-compatible registry
deployed alongside the plane. It is not the release-image registry and it is
not a user-owned registry. An operator may point the plane at an external OCI
registry that implements the same repository and auth contract, but the
first-party registry is the default because it keeps build output, credentials
and retention under platform control.

The plane depends only on the OCI Distribution API (manifest `HEAD`/`GET`/
`PUT`, blob upload and tag deletion). The reference composition provides one
registry service with TLS and per-repository access control.

**Picked implementation** (resolves §20): the upstream registry is
**Distribution 3.0.0** (`distribution/distribution:3.0.0`, digest-pinned in
the all-in-one composition and in [image-pinning.md](image-pinning.md)) — a
maintained OCI Distribution-spec registry with filesystem storage. Because
Distribution has no per-repository ACL of its own, a first-party **auth shim**
sits in front of it: the plane image's `buildRegistryProxy` entrypoint
(`apps/plane/src/buildRegistryProxy.ts`). The shim serves the Distribution
token flow, enforces the §7.3 credential contract and the §7.5 per-team ACL
and storage quota, terminates TLS for the registry hostname, and is the only
service that can reach the upstream (internal network, no published port;
client `Authorization` headers are never forwarded). An operator may still
point the plane at an external registry implementing the same credential
contract, but external deployments are not part of the `builds` profile.

### 7.2 Namespace and tags

- Repository: `<teamId>/<containerName>`.
- Tag: `build-<buildId>`.
- The deployment and desired state always use
  `<registry>/<teamId>/<containerName>@sha256:<digest>`.
- Tags are traceability only. Nothing deploys a tag.
- The plane and runner both reject a completion outside the team repository.
  The registry ACL is the second layer, not the only one.

### 7.3 Credentials

- **Pull:** the plane mints or reuses a team read credential with
  `repository_prefix=<teamId>/`, stores it encrypted in
  `plane_registry_credentials`, and renders it through the existing
  `containerRegistry` path. A container that names the system credential in
  `imageCredentialRef` is allowed, but the credential is hidden from the user
  credential list and cannot be edited or deleted by a member.
- **Push:** the plane mints a per-team builder credential with write access only
  under `<teamId>/`. It is delivered in the claim response, never stored in the
  job row and never returned by a management API. A build step never sees it.
- **Rotation:** rotating a credential bumps `revision`, which changes the render
  fingerprint and republishes the cell inputs. The bump is also the revocation:
  the registry shim rejects older revisions immediately, and republished cells
  pull with the current revision.
- **Scope check:** the existing `assertCredentialScope` check applies to the
  first-party registry as well. A team cannot use its credential to pull another
  team's repository.
- **Registry-side credential contract:** the shim verifies password
  derivation statelessly from a shared secret and reads only the revision
  state through the plane's narrow authenticated internal endpoint, so no
  control-plane database credential is mounted in the shim and no per-team
  user database is provisioned in the upstream registry. The username encodes
  the principal —
  `of1.<purpose>.<teamId>.<revision>` with purpose `pull` or `push` — and the
  password is
  `base64url(HMAC-SHA256(secret, "openflare-build-registry/v1\0<purpose>\0<teamId>\0<revision>"))`.
  Rotating a credential is a revision bump. Derivation alone can recompute
  older revisions under the same shared secret, so the shim asks the plane for
  the hidden credential row's current revision on every verification and
  rejects usernames naming any other revision. A team without a row yet is
  at revision 1, which allows its first claim before completion
  creates the row. The same rule applies to pull and push passwords, the
  token endpoint's password grant, and bearer tokens minted before the bump.
  Build completion owns the rotation and republishes every cell whose active
  container spec names the credential.
  A `pull` credential may only pull; a `push` credential may
  pull, push and delete, each only under its own `<teamId>/` prefix. The
  catalog endpoint is never granted. The plane mints through
  `buildRegistryCredential` in `apps/plane/src/buildRegistryCredentials.ts`, so
  minting and verification cannot drift. The hidden pull row lives in
  `plane_registry_credentials` with kind `build_registry_pull`; it is omitted
  from the member-facing list and the single-credential get/patch/delete
  routes, while containers may still name its ref. The push credential is
  derived per claim and never stored on the job row. Without the registry host
  and shared secret the providers fail closed and no build is leased.

### 7.4 TLS and reachability

The registry is served on a dedicated hostname, for example
`registry.<base-domain>`, with a certificate the cell host trusts. Cells pull
over that hostname; the plane resolves digests over the same TLS endpoint. This
keeps the existing `imageResolver` HTTPS and SSRF rules intact.

In the reference composition the auth shim terminates TLS itself with
operator-provided certificate/key files for that hostname (file-backed
compose secrets; see [operations.md](operations.md#first-party-build-registry-builds-profile)
for the required settings). It listens on both the legacy explicit port 5000
and the HTTPS default port 443 inside the container network. The 443 listener
is what lets the plane and the local build runner use the bare production
hostname in-network without changing TLS verification or the image reference;
the `NET_BIND_SERVICE` capability is the only added privilege the
unprivileged shim needs for it. The shim publishes only port 5000 on loopback
by default (`BUILD_REGISTRY_BIND`); widening that bind is an explicit
operator choice for remote cells pulling directly, while other remote
bare-host traffic must arrive through an HTTPS edge that forwards to the
shim. Plain HTTP is refused unless the operator sets
`BUILD_REGISTRY_ALLOW_INSECURE_HTTP=1` for local development.

If an operator deploys the registry on a private address, the plane needs a
narrow allowlist for the first-party registry hostname only. The allowlist:

- is a separate configuration value, not a general "allow private addresses"
  switch;
- is checked after the same pinned DNS lookup, with no redirects;
- applies only to the configured registry host and only to manifest
  resolution, never to arbitrary user-supplied image references;
- is covered by a negative test proving an arbitrary private host is still
  refused.

### 7.5 Storage

- Registry blobs live on a dedicated volume or object-store bucket, separate
  from plane bundles and assets. In the reference composition this is the
  `build-registry-data` volume; the shim mounts it read-only.
- The registry enforces a per-team repository ACL and a platform storage
  quota. The ACL is the shim's `<teamId>/` rule (§7.3). The quota is charged
  at manifest `PUT` time — the commit point for new layers: bytes the team
  already references through repository links plus declared digests that are
  not already linked must fit `BUILD_REGISTRY_TEAM_STORAGE_QUOTA_BYTES`
  (default 10 GiB, the §13.1 `image_storage_bytes` default; `0` disables the
  registry-side check). An over-quota push is refused with `507` before the
  upstream stores the manifest. Blob uploads are bounded too, because the
  registry links a blob into the repository as soon as its upload commits:
  an upload request is refused with `507` when the team's linked bytes plus
  its in-progress upload bytes already exceed the quota, and a request body
  is cut off once it streams past the remaining quota. Two concurrent pushes
  can both pass the pre-check, which is why the plane re-checks before
  activation (§13.3).
- The shim refuses form-encoded request bodies (Distribution would read
  `mount`/`from` from them) and repeated `mount`/`from`/`digest` query
  parameters, and parses repository routes with the same anchored shape as
  the upstream router so the ACL and quota see the repository upstream acts
  on.
- The plane never stores image layers; it stores only digests and manifest
  metadata.

## 8. Desired state and deployment records

### 8.1 No Runtime protocol change

`ContainerDesired` already requires a digest-pinned image and a registry
credential reference. The build pipeline produces exactly that shape. No new
cell capability is required for builds; the cell only needs network access to
the registry and the existing pull credential.

If the registry is unreachable at deploy time, the cell keeps its previous
deployment and reports the pull failure through the existing container runtime
status path. The plane does not mark a deployment active until the digest is
verified, but the actual pull remains a cell-side operation with the existing
failure semantics.

### 8.2 Schema additions

The exact SQL is part of implementation, but the shape is fixed here:

`plane_container_uploads`

- `upload_id` (`upl_` + 24 hex), `team_id`, `cell_id`, `container_name`
- `sha256`, `bytes`, `storage_key`
- `status` (`READY`, `CONSUMED`, `EXPIRED`)
- `expires_at`, `created_at`, `used_at`

`plane_image_builds`

- `build_id` (`bld_` + 24 hex), `team_id`, `cell_id`, `container_id`,
  `deployment_id`
- `strategy`, `strategy_version`, `dockerfile_path`, `target`,
  `build_args` (JSON object, bounded)
- `effective_dockerfile` (text, bounded; null until the runner reports it)
- `base_images` (JSON array, bounded; the generated Dockerfile's base image
  digest pins, empty for repository Dockerfiles)
- `source_kind` (`upload`), `source_ref` (context SHA-256), `source_bytes`
- `status`, `error_code`, `error_message`
- `runner_id`, `attempt_count`, `lease_expires_at`, `heartbeat_at`,
  `cancel_requested_at`
- `digest`, `image_ref`
- `created_at`, `claimed_at`, `finished_at`, `updated_at`

`plane_build_stage_logs`

- `build_id`, `attempt`, `stage` (`prepare`, `build`, `push`), `stdout`,
  `stderr`, `truncated`, `created_at`

`plane_container_deployments` additions

- `status` (`BUILDING`, `ACTIVE`, `FAILED`, `CANCELED`, `SUPERSEDED`), default
  `ACTIVE` for existing rows
- `source` (`image`, `upload`), default `image`
- `source_ref` (upload SHA-256 for upload builds; null for image)
- `build_id` (nullable)
- `error_code`, `error_message`
- `activated_at`, `finished_at`
- `spec` becomes nullable **only** while `status='BUILDING'`; a check constraint
  requires `spec is not null` for every other state.

`plane_containers` gains a non-terminal `BUILDING` state and an `ERROR` state
for a first build that failed before any deployment became active. The row is
still soft-deleted with `deleted_at`; the new states are only about the initial
build.

### 8.3 Rollback

Rollback keeps working without a rebuild:

- It reads the stored digest spec from a previous deployment.
- It creates a new deployment row from that spec, exactly like the current
  image rollback path.
- It does not enqueue a build, does not need the upload and does not need the
  original context.
- It can target any deployment retained by the history/GC policy. The default
  keep window is larger than the current deployment list limit so a recent
  upload-built deployment remains rollback-able.

### 8.4 Supersede and cancellation

- Enqueueing a build for an app marks older `QUEUED` builds for the same app
  `SUPERSEDED` in the same transaction.
- A claimed `PREPARING`, `BUILDING` or `PUSHING` build is not silently killed
  by a new enqueue. The new build is queued; because a newer build row exists,
  the older attempt's heartbeat returns `supersedeRequested: true`. The runner
  aborts and reports `SUPERSEDED`. The older deployment never activates, even
  if the runner attempts `complete` first or the replacement later fails.
- `POST .../containers/{name}/deployments/{deploymentId}/cancel` cancels the
  build linked to a build-backed deployment. A `QUEUED` build becomes terminal
  `CANCELED` atomically. A claimed build keeps its current state, gets
  `cancel_requested_at`, and returns `202` with outcome `CANCEL_REQUESTED`; the
  runner sees `cancelRequested: true` on the next heartbeat, aborts, and
  reports `CANCELED`. If the runner disappears, lease expiry makes the outcome
  terminal instead of leaving the deployment running forever.
- A build that has already completed activation cannot be canceled; the
  caller gets `409 OF_BUILD_TERMINAL` and can roll back instead. An explicit
  `imageBuilds` feature override hides the public cancel route with the rest of
  the feature surface; attempt-fenced runner endpoints remain available so an
  in-flight build can finish or report cancellation requested before the
  override.
- A canceled or failed build leaves the upload context until its TTL so the
  user can inspect logs and retry without re-uploading.

## 9. Local upload source API

### 9.1 Upload

```http
POST /api/v1/cells/{cellId}/teams/{teamId}/containers/{name}/uploads
Authorization: Bearer …
Content-Type: application/gzip
Content-Length: 1234567

<gzip-compressed tar bytes>
```

Response `201`:

```json
{
  "data": {
    "uploadId": "upl_0123456789abcdef01234567",
    "sha256": "…64 hex…",
    "bytes": 1234567,
    "expiresAt": "2026-12-09T00:00:00.000Z"
  }
}
```

Rules:

- The body is a gzip-compressed tar. `application/gzip` is the only accepted
  content type in phase 1. The API rejects a missing or different type with
  `400 OF_BUILD_CONTEXT_CONTENT_TYPE`.
- The compressed size cap is configurable, default 100 MiB. A body over the cap
  is rejected with `413 OF_BUILD_CONTEXT_TOO_LARGE` before the full body is
  buffered. `Content-Length`, when present, is checked first.
- The SHA-256 is computed over the exact uploaded bytes. The same
  team/container/SHA-256 with an unexpired `READY` row returns the existing
  upload id, so a retried request is idempotent.
- The upload is stored in a dedicated short-lived object store, not the asset
  store. The default TTL is 24 hours and is configurable. The object key is
  derived from the upload id, not from a user-supplied path.
- The upload row is team-scoped and name-scoped. It does not require the
  container to exist yet, so create-from-upload can use it.
- Authorization is `containers:write` for API keys and a team deployer with
  `allow_member_container_deploy` for members. The route inherits the existing
  containers path authorization; it is added to the authorization inventory and
  its negative matrix.
- The upload is audited as `container.upload.create` with the SHA-256, byte
  count and expiry. The bytes are never included in the audit event.

### 9.1.1 Build availability

`GET /api/v1/image-builds/settings` reports the plane-wide build flag and the
upload limits before a client packs a context:

```json
{
  "data": {
    "enabled": false,
    "maxUploadBytes": 104857600,
    "uploadTtlMs": 86400000
  }
}
```

`enabled` is the same gate as `PLANE_IMAGE_BUILDS`; when it is false, uploads
and upload-backed deployments return `409 OF_IMAGE_BUILDS_DISABLED`. The route
is a read of the container resource (`containers:read` or `containers:write`).
The console uses it on **New app** to show the `of apps deploy` command for the
selected cell and team and to explain the disabled state.

### 9.2 Deploy from an upload

```http
POST /api/v1/cells/{cellId}/teams/{teamId}/containers/{name}/deployments
Authorization: Bearer …
Content-Type: application/json

{
  "source": {
    "upload": "upl_0123456789abcdef01234567",
    "dockerfile": "Dockerfile",
    "target": "production",
    "buildArgs": { "NODE_ENV": "production" }
  }
}
```

Rules:

- `source` and `image` are mutually exclusive. Exactly one is required.
- `dockerfile` is a relative path inside the context. It defaults to
  `Dockerfile`, is at most 256 characters, and may not be absolute, contain
  `..`, or contain a NUL byte. The runner verifies it exists.
- `target` is an optional Dockerfile stage name, at most 128 characters,
  matching `[A-Za-z0-9_.-]+`.
- `buildArgs` is an optional object with at most 32 entries. Names match
  `[A-Za-z_][A-Za-z0-9_]*`, values are at most 4096 bytes, and values may not
  contain NUL. A key that names a sealed build secret is rejected.
- The response is `202` with a deployment in `BUILDING` state, the build id,
  the source (`upload`), the source reference (SHA-256) and the expiry of the
  context. It does not wait for the build.
- An unknown, expired or other-team upload returns `404` or
  `410 OF_BUILD_CONTEXT_EXPIRED`; it never falls back to another upload.
- If the cell lacks `standaloneContainers`, the request is refused before the
  build is enqueued, with the existing capability error.
- If image builds are disabled on the plane, the request returns
  `409 OF_IMAGE_BUILDS_DISABLED`. Uploads are refused in the same state so a
  user does not create contexts that can never build.

### 9.2.1 Console preview and strategy pinning

Before sending any bytes, the console runs `planAppBuild` from
`openflare-app-build` on the packed file list. A Dockerfile at the chosen path
is shown as the build source; otherwise the detected framework, its evidence
and the rendered Dockerfile are shown with editable start and port overrides.
When neither matches, the console blocks submission and lists what the detector
checked, so the user adds a Dockerfile or a supported manifest (or runs the CLI
command) instead of uploading a context that cannot build.

The deployment source then pins the previewed decision: `dockerfile` with the
chosen `dockerfile` path, or `generated` with the start/port overrides the user
applied. The build runner still re-runs detection on the extracted context and
remains authoritative.

### 9.3 Create an app from an upload

`POST .../containers` accepts `source` in place of `image`. The container row is
created with `status='BUILDING'`, the normal ports/env/volumes/domains are
validated immediately, and the first deployment is `BUILDING`. The cell does not
receive the container until a build succeeds. On failure the container stays in
`ERROR` with no active deployment and the build logs remain available; the user
can retry with a new deployment or delete the container.

This is the same state machine as a later upload deployment, so create and
deploy share one code path.

`POST .../containers` also accepts a GitHub source (`source.github`, the same
settings as connecting an existing app; see
[app-git-sources.md](app-git-sources.md#93-initial-deployment-when-connecting-git)).
The container is created `BUILDING` with a reserved first `BUILDING`
deployment carrying the pending spec, an `ACTIVE` app binding is stored, and
the first source job is queued for the exact branch-head commit — supplied as
`commitSha` from the provider catalog, or resolved from the branch through
the GitHub API at create time. The git-runner checkout then hands off to the
same image build queue as a push, reusing the reserved deployment; the cell
receives nothing until that build succeeds. A failed checkout or first build
leaves the container `ERROR` with the binding still `ACTIVE`, so the next
push retries it.

### 9.4 Build logs

- `GET .../containers/{name}/deployments/{deploymentId}/logs` returns the stage
  summaries for the build linked to that deployment.
- `GET .../containers/{name}/deployments/{deploymentId}/logs/{attempt}/{stage}`
  returns the redacted stdout/stderr for one stage.
- A deployment without a linked build answers `404 OF_BUILD_NOT_FOUND`. The
  deployment id is resolved inside the container named in the URL, so another
  container, team or cell answers `404 OF_DEPLOYMENT_NOT_FOUND`.
- The console reuses the existing worker git-deploy log component. It shows the
  source (`upload`), the context SHA-256, the build state and the failure code.
- Log access follows the same container read authorization as the deployment
  list; a build log can contain tenant code output, so it is not public.

### 9.5 Deployment view

Every deployment view gains:

- `status`: `BUILDING`, `ACTIVE`, `FAILED`, `CANCELED` or `SUPERSEDED`.
- `source`: `image` or `upload`.
- `sourceRef`: upload SHA-256 for upload builds, null for image builds.
- `buildId`: present for build-backed deployments.
- `error`: `{ code, message }` for a failed build, otherwise null.

A generated build also shows the resolved strategy, the generated-Dockerfile
template id, the detected framework and the bounded evidence strings. Its
**Download Dockerfile** action reads
`GET .../containers/{name}/deployments/{deploymentId}/dockerfile`, so the saved
file is the exact redacted Dockerfile the builder used.

Existing image deployments return `status: "ACTIVE"` and `source: "image"`, so
the console can use one model for both.

## 10. Build strategy hook

The job carries a requested strategy preference and, once the runner reports
back, a resolved strategy. The shape does not assume a user-supplied
Dockerfile:

- `strategyPreference`: `auto` (default), `dockerfile` or `generated`, as
  requested on the deployment source. `overrides` carries the validated
  app-build overrides (framework, install/build/start commands, output
  directory, port, runtime version) from the `openflare-app-build` validator.
- `strategy`: the preference while queued (`auto` until resolved), then the
  runner-reported `dockerfile` or `generated` resolution.
- `strategyVersion`: the generator or Dockerfile-contract version
  (`dockerfile-v1`, `generated-v1`, or `auto-v1` while unresolved).
- `dockerfilePath`: the resolved path, or the synthetic path for a generated
  Dockerfile.
- `framework` / `templateId`: the override or detected framework and the
  generated-Dockerfile template id, once known.
- `effectiveDockerfile`: the exact bytes the builder used, capped at 256 KiB,
  stored on the build for reproducibility and support, and downloadable per
  deployment.
- `detection`: for generated strategies, the detected framework and version
  metadata, stored as bounded JSON (16 KiB).
- `baseImages`: for generated strategies, the `image:tag` and sha256 digest of
  every base image pinned in the rendered Dockerfile, stored as bounded JSON.
  Each `FROM` reference uses `image:tag@sha256:...` from the maintained
  `openflare-app-build` digest map, so the same inputs select the same base
  image content over time. Repository Dockerfiles own their own references and
  report an empty list.

The runner is the authoritative detector: after extracting the context it runs
`planAppBuild` from `openflare-app-build` with the requested
`strategyPreference`, `dockerfilePath`, the validated `overrides` and the public
`buildArgs`. A repository Dockerfile wins under `auto`; pinning `dockerfile`
never falls back to generation, and pinning `generated` never reads a
repository Dockerfile. A missing pinned Dockerfile or an app that matches no
framework fails in `PREPARING`, before `BUILDING`, with the package's message
and the list of inputs it checked.

For `generated`, the rendered Dockerfile and the default ignore file (written
as the BuildKit `<filename>.dockerignore`, the generated equivalent of the
repository's `.dockerignore`) go into a runner-private directory outside the
extracted context. The runner reports `resolvedStrategy`, `framework`,
`templateId`, `detection` (evidence included), `baseImages` (the resolved
base-image digests) and the exact `effectiveDockerfile` in a `PREPARING`
`plan` state report before it enters `BUILDING`. A build step can therefore never read or copy its generated
Dockerfile or default ignore file, and the plane records the resolution before
BuildKit starts.

## 11. Cache

Phase 1 uses **no shared cache**. Each build starts from a clean BuildKit state
for its context. This is the safe default because cache poisoning is a supply
chain attack: a build that can write cache entries can influence another
tenant's later build.

An optional per-app cache is allowed only with all of:

- a cache key scoped to `(teamId, containerId)`;
- a cache volume that no other app can mount;
- provenance metadata on the cache entry (build id, source digest, builder
  version);
- an invalidation path when the cache owner changes or the build strategy
  version changes.

The full design is tracked in #360. Until then, an operator can enable a
per-app cache only as an explicit experiment, never as the default.

## 12. Garbage collection and retention

### 12.1 Uploads

- `READY` uploads expire after the configured TTL (default 24 hours).
- A retention sweep deletes expired rows and their objects in bounded batches.
- An upload referenced by a queued or running build is not deleted until the
  build reaches a terminal state, even if its TTL passed; the build gets a
  short grace extension instead.
- A deployment request for an expired upload fails with
  `OF_BUILD_CONTEXT_EXPIRED`.

### 12.2 Images

- The plane records every successful digest in the build and deployment rows.
- A periodic GC keeps, per app:
  - the active deployment's digest;
  - every digest referenced by the last `PLANE_BUILD_IMAGE_KEEP` successful
    deployments (default 10, bounded);
  - every digest referenced by a queued, building or pushing job.
- Older tags are deleted from the registry by tag, in bounded batches. The
  registry's own blob GC then removes unreferenced layers. Progress is
  recorded per deleted tag in `plane_collected_build_image_tags`, and only
  once no uncollected succeeded tag references a digest does the plane record
  it in `plane_collected_build_images` and forget its image blob ledger rows
  (`apps/plane/src/imageBuildGc.ts`). This keeps identical content under
  several build tags cleanable across separate pages and keeps a failing or
  protected sibling tag retryable while the digest still counts as
  referenced. The rollback planner reads the digest ledger so a collected
  digest plans as `image-gone` and the rollback route answers
  `OF_DEPLOYMENT_IMAGE_GONE`. A later successful build of the same digest
  clears the digest ledger row at activation.
- The plane never deletes a repository or tag outside its configured namespace,
  and never deletes the active deployment's digest even if it is older than the
  keep window.
- A rollback to a deployment whose digest was already collected fails with a
  clear `OF_DEPLOYMENT_IMAGE_GONE` error instead of silently rebuilding. The
  default keep window is chosen so this is exceptional.

### 12.3 Builds and logs

- Terminal build rows are retained for `PLANE_BUILD_RETENTION_DAYS` (default 30) or as long as the linked deployment is retained, whichever is longer.
- Stage logs follow the existing log-retention policy and are deleted with the
  build row.
- Failed builds keep their context until the upload TTL so the user can retry;
  the context is not retained indefinitely.

### 12.4 Runner workspaces

The runner removes its context extraction directory, secret files and BuildKit
state on every terminal path, including timeout, cancellation and lost lease.
A startup sweep removes leftovers from a crashed runner, matching the existing
git-runner startup cleanup.

## 13. Quotas and limits

### 13.1 Team quotas

Add nullable columns to `plane_team_quotas`; `null` means the platform default,
`0` means disabled:

| Column                 | Default | Enforced at                                          |
| ---------------------- | ------- | ---------------------------------------------------- |
| `build_concurrency`    | 2       | Enqueue and claim                                    |
| `builds_month`         | 500     | Enqueue                                              |
| `build_minutes_month`  | 1000    | Completion (actual duration) and enqueue (estimated) |
| `image_storage_bytes`  | 10 GiB  | Push completion and GC                               |
| `upload_storage_bytes` | 5 GiB   | Upload                                               |

Quota checks are plane-side. A runner cannot bypass them by claiming a job.
The checks are:

- Upload: before the first byte is stored, the request reserves its declared
  length (or, for a chunked body, the bytes the team quota still allows) in a
  per-team in-flight ledger. The committed bytes are then rechecked under the
  per-team advisory lock. Concurrent uploads therefore cannot overshoot the
  team quota, and a declared body that cannot fit is refused before it is read.
- Enqueue: the team has fewer than `build_concurrency` non-terminal builds and
  has not exceeded the monthly build count or estimated minutes. A refusal is
  `429 OF_BUILD_QUOTA_EXCEEDED` with the limiting dimension.
- Completion: if the image would exceed the storage quota, the build fails
  before activation and the tag is deleted. The previous deployment keeps
  serving.
- Monthly counters are derived from terminal build rows, not a mutable counter,
  so a lost plane replica cannot lose usage. Build minutes count only claimed
  execution time (`claimed_at` to `finished_at`); queue wait is not charged.
- Claim re-checks concurrency against builds a runner already holds
  (`PREPARING`, `BUILDING`, `PUSHING`). Queued rows are excluded because the
  build being claimed is one of them and enqueue already bounded the total.
- Enqueue estimates one build minute per 10 MiB of compressed context, with a
  minimum of one minute, and adds that estimate to the terminal-row minutes.
- Concurrent enqueue is serialized on a per-team transaction advisory lock, so
  two requests cannot both observe the last free concurrency slot.
- Image storage usage is the sum of unique blob sizes the plane recorded for
  the team's retained activated images (`plane_team_image_blobs`, digests and
  sizes keyed by the image that references them). Images the build image GC
  collected and images of deleted containers do not count, and the GC drops a
  collected image's rows. Completion fetches the pushed manifest, charges
  only declared digests the team does not already reference, and records the
  image's blobs in the activation transaction under the same team lock, so
  the decision and the accounting commit together. A completion that adds no
  new bytes is never refused. A quota of `0` disables the plane-side check,
  mirroring the registry-side opt-out in §7.5.

### 13.2 Per-build limits

The defaults in §5.2 are the platform policy. Operators may lower them per
deployment through environment variables; the plane validates the values and
sends them in the claim. The runner refuses a claim whose limits are missing or
outside the hard bounds. The default value is also the hard upper bound, so a
deployment cannot widen the platform sandbox.

### 13.3 Registry quotas

The registry enforces a storage quota per team repository. The plane also
checks the quota before activation so the user sees a typed failure instead of
a registry-side `507`: an over-quota completion fails the build with
`BUILD_STORAGE_QUOTA_EXCEEDED` (HTTP `429 OF_BUILD_QUOTA_EXCEEDED` naming
`imageStorageBytes`), deletes the pushed manifest by digest unless another
deployment or succeeded build of the container names that digest, and leaves
the previous deployment active.

## 14. Security model

### 14.1 Threat model

| Threat                                               | Mitigation                                                                                                                                              |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Malicious Dockerfile escapes the build sandbox       | Rootless BuildKit in a hardened container; no host socket, host paths, devices or capabilities; `runsc` where available.                                |
| Build step reads cloud metadata or the plane network | Egress rules deny metadata, loopback, private, link-local, CGNAT, ULA, host and plane ranges; DNS uses public resolvers; tested with fake services.     |
| Build step steals registry push credentials          | Credentials stay in the runner and are used by `buildctl`, never mounted into the build or written to the context.                                      |
| Build secret leaks through args, layers or logs      | Secrets are BuildKit secret mounts; logs are redacted; build args are public and cannot collide with secret names; secret files are `0600` and deleted. |
| Malicious tar writes outside the workspace           | Extraction rejects absolute paths, `..`, symlinks escaping the root, devices, FIFOs and oversized trees.                                                |
| Cache poisoning                                      | No shared cache in phase 1; a future cache is per app with provenance and invalidation.                                                                 |
| Stale runner activates a deployment                  | Activation is fenced by build id, attempt and lease; a stale `complete` gets `409` and cannot publish.                                                  |
| Cross-team image pull or push                        | Repository ACL in the registry plus plane-side namespace checks; the existing credential scope check is reused.                                         |
| Resource exhaustion                                  | Per-build cgroups, disk quota, timeout, log cap and image size cap; team concurrency, monthly and storage quotas.                                       |
| Supply chain confusion                               | Desired state and deployment history carry only digests; tags are traceability only; the plane verifies the manifest digest after push.                 |
| Build log exfiltration                               | Logs are tenant-scoped and redacted; no secret values, tokens or registry credentials.                                                                  |

### 14.2 Security invariants to test

- A build container has no Docker socket, no host bind mount, no device, no
  added capability and a numeric non-root user.
- A build step cannot reach a fake metadata endpoint, the plane's internal
  address or the host gateway.
- A secret value never appears in the build argv, environment, context,
  effective Dockerfile, stage logs or audit event.
- A tar with an absolute path, `..`, a device node or an escaping symlink is
  rejected before BuildKit starts.
- A runner that lost its lease cannot complete, fail or write logs for the
  build.
- A completion with another team's repository, a tag instead of a digest, or a
  digest that does not match the registry manifest is rejected.
- An expired upload cannot be deployed.
- A failed or canceled build leaves `active_deployment_id` unchanged.
- Rollback to a retained upload-built deployment does not enqueue a build.

## 15. Observability and audit

Audit events, all with team, actor, build id and deployment id where relevant:

- `container.upload.create`
- `container.build.enqueue`
- `container.build.cancel`
- `container.build.complete`
- `container.build.fail`
- `container.rollback` (existing action, now with source metadata)
- `container.create` (existing action, now records `source`)

Audit details include the context SHA-256, byte count, strategy, Dockerfile
path, target, effective Dockerfile length, digest, image reference and error
code. They never include context bytes, secret values or registry credentials.

Metrics and logs:

- Queue depth and oldest queued age per cell (`image_build_queue_depth`,
  `image_build_queue_oldest_age_seconds` gauges, sampled into the `cell`
  metrics bucket).
- Build duration by strategy and terminal state
  (`image_build_duration_seconds_sum`/`_count`/`_bucket` histogram plus
  `image_build_terminal_total`), measured claimed-to-terminal, or
  enqueue-to-terminal for a build that was never claimed.
- Failure counts by error code (`image_build_failures_total`); strategy and
  error-code labels are allowlisted and fold unknown values into `other`, so
  label cardinality stays bounded. A build that ends before the runner
  resolves `auto` (superseded or cancelled while queued) keeps
  `strategy="auto"`.
- Upload bytes (`image_build_upload_bytes`, counted once per stored upload)
  and expired-upload cleanup (`image_build_uploads_expired_total`).
- Registry push/pull failures.
- Stage logs are the primary user-facing diagnostic; the plane records the
  terminal error code and a bounded message.

Notifications use the team-scoped `container.build.failed` event. The plane
emits it inside the same transaction as a terminal build failure when the
runner reports `/fail`, when the final lease expires, or when claim-time
validation refuses a queued build. Its dedupe key is
`container.build.failed:<build-id>`; superseded and canceled builds do not
emit it. The payload contract is documented in
[notifications.md](notifications.md#payload): app, deployment id, build id,
cell id, attempt, error code and bounded terminal error message only — no log
content, build metadata, credentials or secret values.

## 16. Contracts and generated artifacts

Implementation must update all of the following in the same change as the code:

- **OpenAPI:** the new upload, deployment, cancel and log operations, plus the
  extended deployment and container schemas. Regenerate
  `docs/openapi.json` with `pnpm sync:openapi`.
- **Console client:** regenerate the typed client and any generated operation
  names used by the apps pages.
- **Resource catalog:** register every new API operation under the existing
  `containers` resource in `contract/resources.v1.json`; add the build test
  definitions and link them through `testDefinitions`.
- **Contract matrix:** run `pnpm contract:matrix:generate` against the pinned
  Runtime revision, review the generated diff, and run
  `pnpm check:contract-matrix`.
- **Authorization inventory:** add the upload and build-log routes, their
  principals and the negative tests.
- **Runtime:** no protocol change is expected. If a registry pull needs a new
  Runtime field or capability, update the Runtime schema and tests and pin the
  revision through the existing `OPENFLARE_CONTRACT_REV` process.

## 17. Rollout and compatibility

- The pipeline is behind `PLANE_IMAGE_BUILDS=1` (default off). When the
  pipeline is not provisioned, the feature is unavailable and the upload,
  upload-deploy and runner-claim admission endpoints return
  `409 OF_IMAGE_BUILDS_DISABLED`; no registry or build-runner service is
  required. An operator can also disable the `imageBuilds` feature explicitly,
  which hides its feature-owned public routes with `404 OF_FEATURE_DISABLED`.
- Schema changes are additive. Existing deployments backfill to
  `status='ACTIVE'`, `source='image'`, `source_ref=NULL`, `build_id=NULL`.
- The all-in-one composition adds the registry (upstream + auth shim) and
  the build-runner under a `builds` profile. Enabling the profile requires
  the registry hostname (`PLANE_BUILD_REGISTRY_HOST`), TLS material (or the
  explicit plain-HTTP opt-in), the builder token and the registry credential
  secret as file-backed secrets, the dedicated registry volume, and
  `PLANE_IMAGE_BUILDS=1` on the plane; the full settings list is in
  [operations.md](operations.md#first-party-build-registry-builds-profile).
  The default profile is unchanged: without `builds` in `COMPOSE_PROFILES`
  no registry or runner service starts and image builds stay disabled.
- Disabling the flag cancels queued builds at plane startup and in the job
  sweeper, and stops claiming new ones. The upload, upload-deploy and claim
  endpoints are closed in that state, while attempt-fenced heartbeat, state,
  context, log, completion and terminal-report endpoints remain available so a
  running build can finish or be canceled explicitly; the previous deployment
  keeps serving.
- Existing image deployments, rollbacks, domains, volumes, secrets and
  registry credentials are unaffected.
- An upgrade that enables builds must not reuse the release-image registry
  namespace. The build registry is a separate host and credential scope.

## 18. Test plan

### Unit

- Upload input schema: content type, size cap, digest, idempotent retry, expiry.
- Deployment source schema: mutual exclusion, Dockerfile path, target, build
  args, secret-name collision.
- Context extraction: traversal, symlinks, devices, entry count, byte cap.
- Sandbox spec: no socket, no host mount, numeric user, limits, network policy.
- Build state machine: valid and invalid transitions, lease expiry, attempt
  bound, cancel, supersede.
- Registry namespace and digest validation.
- Quota arithmetic and concurrency.
- Redaction of secrets in argv, environment, logs and error messages.

### Plane end-to-end (fake runner)

- Upload a context, enqueue a build, claim it, report a digest, verify the
  deployment becomes active and the cell publication contains the digest.
- A failed build leaves the previous active deployment and publishes nothing.
- A canceled build leaves the previous deployment.
- A superseded queued build never activates.
- Create-from-upload with no previous deployment.
- Rollback to a previous upload-built deployment without a new build.
- Expired upload, oversized upload, cross-team upload and wrong content type.
- Stale runner completion, wrong repository, tag instead of digest, missing
  manifest.
- Authorization: API key `containers:write`, member deployer, viewer refusal,
  cross-team refusal.

### Runner

- Fake `buildctl`/Docker process: exact argv, no secret in argv or environment,
  context digest verification, cancellation kills the build, cleanup on every
  path.
- Tar extraction rejects malicious inputs.
- A fake metadata server and a fake plane-internal service are unreachable.
- No Docker socket or host path appears in the build spec.

### Real integration (release matrix)

- Start the registry, build a small Dockerfile, push, deploy digest-pinned, and
  verify the app serves.
- Roll back to a previous upload-built deployment without a rebuild.
- Oversized upload, failed build and canceled build report clear errors and
  leave the previous deployment running.
- Build steps cannot reach the metadata endpoint or the plane network.
- Registry GC keeps the active and recent digests and removes older tags.
- Every framework fixture without a Dockerfile is uploaded, built with the
  generated strategy and required to answer HTTP through the cell ingress
  (#548).
- At least one fixture per template family is created from a GitHub source
  through a fixture GitHub App and git double, so the real plane App client,
  git-runner checkout and pack, and image build handoff are exercised without a
  live GitHub App (#548).

### Contract and documentation

- `pnpm check:openapi`, `pnpm check:console-types`,
  `pnpm check:contract-matrix`, `pnpm lint`, `pnpm format:check`.
- The authorization inventory and resource catalog are updated with the code.

## 19. Implementation sequence

This design is deliberately split so each step is reviewable and leaves the
platform in a working state.

1. **Design** (this document). No behaviour change.
2. **Upload intake.** Schema, object store, upload endpoint, TTL sweep, quota,
   audit, authorization inventory, OpenAPI and tests.
3. **Build queue and deployment state machine.** Build table, claim/heartbeat/
   complete/fail endpoints, deployment status/source fields, create-from-upload,
   cancel, supersede, fake-runner e2e tests.
4. **Build runner and sandbox.** New service, BuildKit executor, context
   extraction, network policy, secrets, stage logs, runner tests.
5. **Registry and GC.** Registry service, ACL, TLS, system pull credentials,
   digest verification, image GC, registry quota.
6. **Console and CLI.** Upload card with browser drag-and-drop, an upload
   deployment panel on an app's Deployments tab, deployment source and build
   logs; `of apps deploy` is tracked in the CLI repository.

Steps 2 and 3 can land before the runner exists only if the feature flag stays
off and the endpoints fail closed. Step 4 is the first point where an upload can
actually deploy.

## 20. Open questions and deliberate follow-ups

- Registry implementation and auth shim: **resolved** — Distribution 3.0.0
  (digest-pinned) behind the first-party auth shim (§7.1). Plane-side
  credential minting and the narrow private-host allowlist for manifest
  resolution are implemented; image GC (§12.2) and build-row retention
  (§12.3) are implemented in `imageBuildGc.ts` and run in the retention
  sweep when the registry settings are present.
- Private base images: out of scope until build-time registry auth inside
  BuildKit is designed.
- Multi-architecture images: a build currently targets the builder host
  architecture. A future job field can select platforms.
- Image signing, SBOM and provenance attestations: digest pinning is the phase
  1 supply-chain boundary; signing is a follow-up.
- Build cache: #360.
- Generated Dockerfiles: #393.
- GitHub-sourced apps: #385.
- Compose `build:`: #361.
- App previews: #387, designed in
  [previews.md](previews.md#container-app-previews-design).
- Build-minute billing and public usage reporting: the quota counters exist,
  but a public metric and invoice path are separate.
