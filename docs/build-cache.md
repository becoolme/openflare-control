# Build cache design

Status: design for issue #360 (part of the image build pipeline in #384,
milestone M2 in #325).

This document fixes the build-cache design for the image build pipeline: cache
identity, secret handling, per-owner isolation, network restrictions, disk
bounds and observability. It is the design-first deliverable; no build path is
enabled by this document alone. Implementation slices are listed in
[§15](#15-implementation-sequence).

Decision summary:

| Topic           | Decision                                                                                                                                                                 |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Cache ownership | One cache owner per app build (team, project, environment and container), never shared between owners.                                                                   |
| Cache backend   | A local, per-owner rootless BuildKit worker and state directory. No shared or remote cache in phase 1.                                                                   |
| Cache key       | An owner-scoped key over project, app, Dockerfile path, target, platform, non-secret build arguments, strategy and builder; the commit SHA is deliberately excluded.     |
| Secrets         | Secret values only through BuildKit `--secret` mounts. A per-value secret generation id selects a different cache state, so a rotated secret cannot reuse a stale layer. |
| Isolation       | One worker process and state directory per owner; no host Docker socket, host paths, devices or shared BuildKit cache.                                                   |
| Egress          | Public egress only. Metadata endpoints, loopback, link-local, private, carrier-grade NAT, unique-local and control-plane ranges are denied.                              |
| Disk policy     | Idle caches are bounded to about 20% of the filesystem, expire after 7 days unused, and are evicted least-recently-used first. Attached caches are protected.            |
| Deletion        | Only whole owner cache directories are deleted, by an explicit id. No `builder prune`, `system prune` or other global prune exists in any code path.                     |
| Observability   | Per-build hit ratio and cache size in the build log, plus counters and size metrics per owner.                                                                           |

## 1. Scope and non-goals

In scope:

- Cache identity for Dockerfile builds: which inputs select a reusable state.
- Secret-safe cache invalidation when a build secret value changes.
- Per-owner BuildKit state, worker and filesystem permissions.
- Build-network policy that blocks cloud metadata and platform-internal
  addresses.
- Disk accounting, TTL, LRU eviction and protection of attached caches.
- Metrics and build-log reporting for hit ratio, cache size and evictions.
- Tests that prove the behaviour, including the no-global-prune invariant.

Out of scope for this design:

- A shared cache between projects, runners or replicas.
- A remote registry cache (`--cache-to`/`--cache-from`) and cache attestations.
- Multi-architecture builds; a single target platform is recorded per build.
- Cache sharing between the worker bundle builder and the image builder.
- The image build queue, registry, upload API and sandbox details already
  covered by the image build pipeline design.

## 2. Current state and gap

The image build pipeline does not exist on `main` yet. Worker git deployments
build JavaScript artifacts in `apps/git-runner`; they do not produce OCI images
and have no image cache. The image build pipeline design starts with **no
shared cache** because a cache entry that one tenant can write and another can
read is a supply-chain hole.

This design fills that gap without turning the cache into a shared trust
boundary:

- Every build app owns its cache state and its worker.
- The cache key is content-addressed by BuildKit for individual instructions,
  and scoped by the build owner for the state directory.
- A changed secret value selects a new cache state instead of trusting
  BuildKit, which deliberately ignores secret contents in its instruction cache
  key.
- Eviction only ever deletes an owner's cache directory. It never touches the
  host's images, volumes, networks or another owner's state.

## 3. Threat model and invariants

| Threat                                                 | Mitigation                                                                                                                                                   |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Cross-project cache poisoning                          | Per-owner worker and state directory; no shared cache; cache metadata must match the claimed owner before it is attached.                                    |
| Cross-project cache read                               | State directories are owner-only, the worker cannot mount another owner's directory, and the cache path is never exposed to the build context.               |
| Secret baked into a layer or image history             | Secrets are BuildKit secret mounts only; they are never build arguments, environment values, labels or context files. Logs and history are redacted/scanned. |
| Stale layer reused after secret rotation               | A secret generation id derived from the secret values participates in the cache storage key; a changed value starts from a different state.                  |
| Secret value in cache metadata, logs or metrics        | Metadata stores only a keyed HMAC of the secret set; logs and metrics expose a public cache scope and a changed/unchanged flag, never the value or HMAC.     |
| Build step reaches cloud metadata or the control plane | The build network denies metadata, loopback, link-local, private, CGNAT, unique-local and configured platform ranges; public DNS only.                       |
| Cache fills the disk or evicts unrelated host data     | Global cache cap, TTL, LRU, protected attached caches, per-owner state and explicit whole-directory deletion. No global prune.                               |
| A malicious build corrupts another app's cache         | It cannot reach another owner's state. Within its own owner, a poisoned cache can only affect that app, which is the app owner's trust domain.               |
| Stale or replayed cache metadata from another owner    | Metadata carries owner, scope, builder and strategy; a mismatch is quarantined, not attached.                                                                |
| Metadata endpoint reached by DNS rebinding             | Destination rules are applied after resolution; a public name that resolves to a denied address is still dropped.                                            |

Security invariants:

1. No build step can read another owner's cache.
2. No secret value or secret-derived reversible value appears in a cache key,
   cache metadata, build log line, metric label or image history generated by
   the platform.
3. A build after a secret change never reuses a layer produced with the old
   secret value.
4. No code path invokes a global prune or deletes anything outside the
   configured cache root.
5. An attached cache is never evicted while its build is running or its lease
   is valid.

## 4. Architecture

```text
plane
  │  build job (owner, key inputs, secrets, limits)
  ▼
build-runner
  │
  ├─ cache policy ── key, metadata, size accounting, eviction
  │
  └─ per-owner worker slot
        ├─ state directory  <cache-root>/state/<storage-id>/
        ├─ rootless BuildKit (one per owner, serial builds)
        ├─ build network namespace (nftables policy)
        ├─ read-only context mount
        └─ secret files in a private per-build directory
```

The cache is local to one build runner. A build for the same owner that lands on
another runner starts cold; that is safe and is the accepted cost of not
sharing state between runners. A future affinity or shared-cache design can
change that without changing the key or secret rules.

### 4.1 Cache owner

The cache owner is the app being built, not the whole tenant project:

```text
owner = (teamId, projectId, environmentId, containerId)
```

The build claim must carry `projectId`, `environmentId` and `containerId` (or a
single stable `owner` string derived from them) so the runner can validate the
cache. `containerId` is the stable app identity; the display name is not used in
the key. This is intentionally narrower than project-level sharing: two apps in
the same project cannot influence each other's layers.

The owner tuple appears in the metadata and is part of the public cache scope.
It contains identifiers only, never secrets.

### 4.2 Worker and state directory

For each owner the runner maintains at most one active worker slot:

- `<cache-root>/state/<storage-id>/` is the BuildKit state root.
- `<cache-root>/meta/<storage-id>.json` is the cache metadata.
- `<cache-root>/work/<build-id>/` holds transient context, secret files and
  daemon sockets, and is removed on every terminal path.

The worker is rootless BuildKit in its own process and network namespace. It
runs as a numeric non-root identity, with a read-only root filesystem and a
bounded tmpfs, matching the sandbox discipline of the worker build runner. It
never sees the host Docker socket, the planner's token, the registry push
credential or another owner's state directory.

Builds for one owner are serialized. Concurrency comes from multiple owners,
bounded by the runner's CPU, memory and cache budgets. Serializing one owner
avoids two workers writing the same cache state and avoids one app racing
another attempt of itself.

The worker stops after an idle period (default 10 minutes) or when its cache is
evicted. Stopping a worker is not a cache deletion; the state directory stays
for reuse until TTL or LRU eviction. A failed idle stop (for example a Docker
daemon hiccup) is retried with bounded backoff until it succeeds, the owner
builds again or the runner shuts down, so the container is not leaked.

Permissions:

- Cache and work roots are `0700`, owned by the runner account.
- Each state directory is `0700` and is never group- or world-readable.
- Where the host supports per-project filesystem quotas or per-owner UIDs, the
  runner uses them; otherwise it combines process isolation and owner-only
  modes with the filesystem accounting and free-space floors described below.
- Paths under the cache root are generated from hex ids only. User-controlled
  names never become path components.

### 4.3 Request flow

1. The runner claims a build from the plane and receives the owner, key inputs,
   build arguments, secrets and limits.
2. It computes the public cache scope, the secret generation and the storage id.
3. It validates metadata. A missing or mismatched state is a cold cache; a
   state with a foreign owner or impossible metadata is quarantined and never
   attached.
4. It reserves the owner slot (one build at a time), writes the protection
   lease and updates `lastUsedAt`.
5. It starts or reuses the owner worker with the state directory attached and
   the build network namespace applied.
6. BuildKit resolves instructions from the local state. A `COPY` or `RUN`
   input that changed misses only that instruction and its descendants;
   unchanged instructions are reused.
7. On completion the runner records size, hit statistics and provenance, pushes
   the image under a candidate tag, scans the image metadata for secret leaks,
   reports the digest and releases the protection lease.
8. On failure, timeout or cancellation the runner releases the lease, removes
   transient files and leaves the cache state for the next attempt.

## 5. Cache keys

BuildKit already keys each instruction by its command, parent layer and source
content. This design adds a **cache scope** that selects the state directory.
It must not include the commit SHA: an unchanged tree in a new commit must reuse
the same layers.

### 5.1 Scope key

The key input is a canonical JSON object with a fixed version:

```json
{
  "version": 1,
  "owner": {
    "teamId": "team-...",
    "projectId": "prj_...",
    "environmentId": "env_...",
    "containerId": "ctr_..."
  },
  "dockerfilePath": "Dockerfile",
  "target": null,
  "platform": "linux/amd64",
  "buildArgs": [["NODE_ENV", "<sha256 of the value>"]],
  "strategy": {
    "kind": "dockerfile",
    "version": "dockerfile-v1"
  },
  "builder": {
    "buildkitVersion": "...",
    "frontend": "dockerfile.v0"
  }
}
```

```text
cacheScope = hex(sha256("of-build-cache-scope-v1\0" + canonicalJson(input)))
```

Rules:

- `owner` is the full tuple from §4.1.
- `dockerfilePath` is a normalized relative path with no leading `./` or `..`.
  The target is recorded separately.
- `platform` is explicit even when the builder has only one platform, so a
  future multi-platform build cannot silently reuse the wrong state.
- `buildArgs` are sorted by name. Each value is hashed so the key is bounded and
  safe to log. Build arguments are public by contract; a value that is actually
  secret is rejected before the build starts.
- `strategy` includes the generated-template id and version when the generated
  strategy is used, so changing the template cannot attach an old cache.
- `builder` includes the BuildKit and Dockerfile frontend version. A builder
  upgrade may change layer semantics and must not silently reuse incompatible
  state.
- `buildArgs` changes intentionally invalidate the whole owner scope. This is
  conservative and matches the issue requirement that non-secret build
  arguments are part of the key. BuildKit's own per-instruction key would be
  narrower, but a scope change is simpler to reason about and cannot serve a
  layer produced with a different public input.

### 5.2 Deliberately excluded inputs

The scope key never contains:

- `commitSha`, branch, ref, repository URL or pull-request number;
- the context archive digest or upload id;
- the build id, attempt number or runner id;
- secret names, secret values or a reversible secret digest;
- timestamps or random values that would change every attempt.

Source changes still invalidate the correct layers because BuildKit hashes the
context and instruction inputs. A new commit with an unchanged tree therefore
hits the old layers, which is the required behaviour.

The runner never injects the commit SHA, ref, build id or attempt into a build
argument. If a user supplies such a value as a public build argument, it is an
explicit input and naturally changes the key; the platform does not add it on
the user's behalf.

### 5.3 Secret generation

BuildKit includes a secret mount's id in the instruction cache key but
deliberately does not include the secret contents. Changing a secret value
therefore does **not** invalidate a cached `RUN --mount=type=secret` step. The
platform must add that input explicitly.

The runner derives a secret generation id from the complete secret set:

```text
secretGeneration = HMAC-SHA256(
  runnerCacheKey,
  "of-build-cache-secret-v1\0" +
  canonicalJson(sorted [[name, value], ...])
)
```

- `runnerCacheKey` is a 32-byte random key created on first start, stored with
  mode `0600` outside the cache state, and never logged or exported. It is
  published atomically from a synced temporary file, so a crash cannot leave an
  empty or short key that every later start would refuse as invalid.
- The HMAC input exists only in runner memory. Only the HMAC output is stored in
  local metadata.
- With no secrets, `secretGeneration` is the literal `none`.
- Rotating `runnerCacheKey` intentionally makes all secret-bearing caches cold.
  This is documented operationally and is not done on ordinary restarts.

The storage id combines the public scope and the secret generation:

```text
storageId = hex(sha256("of-build-cache-storage-v1\0" + cacheScope + "\0" + secretGeneration))
```

This is the per-attempt secret id required by the issue: an opaque id for the
secret set that participates in cache identity, rather than a rewritten
BuildKit mount id. A changed secret therefore selects a different state
directory. The steps that depend on the secret cannot be served from a layer
built with the old value; the whole owner cache is rebuilt, which is coarser
than per-step invalidation.
The coarser blast radius is deliberate: it avoids parsing or rewriting an
untrusted Dockerfile, and it cannot under-invalidate. Unchanged secrets reuse
the same state and keep the hit ratio.

The generated Dockerfile strategy owns its Dockerfile, so it may later use
per-value mount ids to invalidate only the steps that declare secrets. That is a
performance optimisation, not the safety mechanism; the storage key remains the
guarantee for user-supplied Dockerfiles.

`storageId` is never written to build logs, metrics, audit events or the plane.
Logs expose `cacheScope` (or a short prefix) and a `secretGenerationChanged`
boolean computed against the previous metadata when that metadata is present;
a missing previous state is reported as cold, not as a secret change.

### 5.4 Metadata and provenance

Metadata is a small JSON document next to the state, written atomically
(temp file, fsync, rename):

```json
{
  "version": 1,
  "storageId": "<hex>",
  "cacheScope": "<hex>",
  "owner": {
    "teamId": "team-...",
    "projectId": "prj_...",
    "environmentId": "env_...",
    "containerId": "ctr_..."
  },
  "dockerfilePath": "Dockerfile",
  "target": null,
  "platform": "linux/amd64",
  "buildArgsHash": "<hex>",
  "strategy": { "kind": "dockerfile", "version": "dockerfile-v1" },
  "builder": { "buildkitVersion": "...", "frontend": "dockerfile.v0" },
  "secretGeneration": "<hmac hex or none>",
  "createdAt": "2026-12-08T00:00:00.000Z",
  "lastUsedAt": "2026-12-08T00:00:00.000Z",
  "lastBuildId": "bld_...",
  "lastDeploymentId": "dep_...",
  "sizeBytes": 0,
  "state": "idle",
  "lease": null
}
```

On attach the runner recomputes the expected scope and generation and checks:

- `owner` equals the claimed owner;
- `cacheScope`, `buildArgsHash`, `strategy`, `builder` and `platform` match;
- `storageId` matches the directory name;
- the state is not quarantined;
- the lease is absent or belongs to this build.

Any mismatch is a cold cache. A foreign owner, path mismatch or unreadable
metadata is quarantined and deleted through the scoped deletion path, never
attached. Metadata is local, non-secret and never the source of truth for
image digests or deployment activation.

## 6. Build secrets

### 6.1 Delivery

- The plane seals build secrets with the existing `SecretsCipher` mechanism and
  delivers them only in the claimed job, in memory.
- The runner writes each secret to a `0600` file in a private per-build
  directory outside the build context and mounts it with
  `--secret id=<name>,src=<file>`.
- The Dockerfile must request it with `RUN --mount=type=secret,id=<name>`.
  Secrets are never `ARG` or `ENV` instructions, labels, context files or
  build arguments. A secret may be exposed to a single step through the secret
  mount's `env=` option; that is still a secret mount, not an image `ENV`.
- The API rejects a build argument whose name collides with a secret name.
- Secret files are removed after the build, including timeout, cancellation and
  lost-lease paths. A startup sweep removes leftovers from a crashed runner.
- Stage logs are redacted with the existing `maskBuildOutput` variants (raw,
  base64, URL-encoded, JSON-escaped and partial forms).
- Registry push credentials stay in the runner and are not build secrets.

### 6.2 Cache invalidation

The secret generation id from §5.3 is the only secret input to cache identity.
When it changes:

- the runner reports `secretGenerationChanged=true` in the build summary;
- the new attempt uses a different storage id and cannot read the old state;
- the old state remains available for an in-flight build and is then subject to
  normal TTL/LRU eviction;
- a subsequent attempt with the original value can reuse the original state if
  it still exists.

No secret value is compared or stored outside the HMAC computation.

### 6.3 Leak guard

The secret mount prevents automatic inclusion in layers, but a malicious
Dockerfile can still copy a secret into an artifact or print it. The platform
cannot make an arbitrary command safe; it can detect the common accidental
cases:

- After the candidate push and before the digest is reported to the plane, scan
  the image config, history entries, environment, labels and build arguments for
  exact secret values and their common encodings. The image is not published to
  cells until the digest is reported.
- In the release test suite, also export the image filesystem and scan every
  uncompressed layer for a secret sentinel.
- On a match, fail the build with `BUILD_SECRET_LEAK`, delete the candidate tag
  (registry garbage collection removes the unreferenced blobs) and quarantine
  the owner cache state so a leaked layer cannot be reused. This is a scoped
  deletion, not a global prune.
- The registry reads that support the scan stream under a byte cap and a
  client-side deadline, so an oversized or stalled registry response fails the
  one build instead of buffering without limit or holding the runner's only
  build loop.
- Emit an audit event and a redacted error; never repeat the matched value.

A build can always copy its own secret into its own private image; the guard
detects the common accidental cases and the release tests prove that the mount
path itself does not leak. It is best-effort against deliberate obfuscation and
is an additional guard, not a replacement for the secret-mount boundary and
network policy.

## 7. Isolation and network policy

### 7.1 Process and mount isolation

- One rootless BuildKit worker per owner; no shared state root.
- No host Docker socket, no host paths outside the runner-owned state, context
  and work directories, no devices, no added capabilities and no privilege
  escalation.
- The context is mounted read-only; the only writable mounts are the owner's
  state directory, a bounded tmpfs and a private transient work directory.
- The registry push credential is used by the runner's registry client, not
  mounted into build steps.
- Build steps cannot see the runner token, plane token, other owners' state or
  the host engine.
- The worker fails closed if it cannot run rootless; it never falls back to a
  root daemon.

### 7.2 Egress policy

Builds need public package registries, so public egress is allowed. Everything
that could reach the platform or a cloud control plane is denied.

Denied destinations include:

- IPv4 cloud metadata: `169.254.169.254`, `169.254.170.2`, `100.100.100.200`;
- IPv6 metadata and link-local: `fd00:ec2::254`, `fe80::/10`;
- loopback (`127.0.0.0/8`, `::1/128`);
- link-local (`169.254.0.0/16`);
- private ranges (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`);
- carrier-grade NAT (`100.64.0.0/10`);
- IPv6 unique-local (`fc00::/7`);
- the host gateway, Docker bridge gateway and every configured plane, cell and
  build-registry network;
- multicast and unspecified addresses.

The rules are implemented in the worker's network namespace, not by
Dockerfile instructions:

- Default drop for new destinations; allow established and related traffic.
- Allow DNS only to configured public resolvers. The runner configures the
  build namespace's only DNS upstreams; Docker's embedded resolver may appear
  as the local nameserver, but it forwards solely to those public resolvers and
  never to a cell or plane resolver.
- Apply destination rules after name resolution, so DNS rebinding to a denied
  address is still dropped.
- Do not mount `host.docker.internal`, the Docker socket, the plane socket or
  any host path.
- The BuildKit control socket is a Unix socket in the private work directory,
  not a loopback TCP endpoint reachable from build steps.

### 7.3 Metadata endpoint test

The release matrix starts a fake metadata service on a denied address in a
dedicated network namespace (for example a dummy interface carrying
`169.254.169.254`) and a fake platform-internal service on a denied private
address. A build step attempts to reach both. The test passes only when both
connections fail and a control request to an allowed public test endpoint still
works. The same test covers `169.254.170.2`, `100.100.100.200`,
`fd00:ec2::254` and a DNS name that resolves to a denied address.

## 8. Disk policy and eviction

### 8.1 Configuration

| Setting                                | Default       | Meaning                                                    |
| -------------------------------------- | ------------- | ---------------------------------------------------------- |
| `BUILD_CACHE_MODE`                     | `per-project` | `off` or `per-project`; no shared mode.                    |
| `BUILD_CACHE_MAX_PERCENT`              | `20`          | Share of the cache filesystem used as the hard cap.        |
| `BUILD_CACHE_MAX_BYTES`                | `0`           | Absolute override; `0` uses the percentage.                |
| `BUILD_CACHE_MIN_BYTES`                | `2 GiB`       | Floor when the percentage is small.                        |
| `BUILD_CACHE_TTL_HOURS`                | `168`         | Idle state older than this is eviction-eligible.           |
| `BUILD_CACHE_TARGET_PERCENT`           | `90`          | Evict down to this share of the cap (hysteresis).          |
| `BUILD_CACHE_PER_OWNER_MAX_BYTES`      | `0`           | Optional per-owner ceiling; `0` means global only.         |
| `BUILD_CACHE_PER_OWNER_MAX_ENTRIES`    | `64`          | Retained identities per owner; `0` means no count ceiling. |
| `BUILD_CACHE_EVICTION_INTERVAL_MS`     | `900000`      | Periodic eviction pass; also runs after builds.            |
| `BUILD_CACHE_WORKER_IDLE_MS`           | `600000`      | Stop an idle worker without deleting its state.            |
| `BUILD_CACHE_METRICS_PORT`             | `9496`        | Loopback Prometheus endpoint port (§9.2); `0` off.         |
| `BUILD_CACHE_METRICS_MAX_OWNER_LABELS` | `100`         | Owner label sets exported before `other`.                  |

The effective hard cap is computed once at startup from the filesystem that
contains the cache root:

```text
cap = BUILD_CACHE_MAX_BYTES > 0
  ? BUILD_CACHE_MAX_BYTES
  : max(BUILD_CACHE_MIN_BYTES, totalBytes * BUILD_CACHE_MAX_PERCENT / 100)
```

Defaults are documented and configurable; hard upper bounds in code prevent a
misconfiguration from allowing unbounded growth.

### 8.2 Size accounting

- The size of an owner state is the sum of allocated blocks under its state
  directory, deduplicating `(device, inode)` so hardlinks are not counted twice.
- Metadata is included in the accounting but is small.
- Sizes are refreshed at the end of every build and during each eviction pass.
- Traversal is bounded by time and entry count. If a directory cannot be
  measured, it is treated as eviction-eligible and is never assumed to be small.
  The observed prefix is only a lower bound. When that state is retained
  because it is attached, leased or queued, capacity and target use cannot be
  established from the lower bound, so new cache writes stay disabled until a
  later complete scan shows headroom or the state is deleted.
- Directory sizes are necessarily retrospective and cannot see space held only
  through an open unlinked file. While a cache-enabled build runs, the runner
  therefore also samples filesystem free space beneath the state mount. It
  enforces net allocation since the fixed pre-build baseline, up to the
  claim's `diskMb` byte budget and, where the filesystem reports inode
  accounting, a hard 200,000-entry allocation ceiling.
  Those same values are minimum free-space headroom. Crossing either boundary
  stops the owner worker, fails the build with
  `BUILD_LIMIT_EXCEEDED`, and preserves the cache state. Filesystem counters
  are shared rather than per-job, so unrelated writes during the same window
  can fail a build closed and unrelated frees can make attribution imprecise;
  the conservative failure and the absolute free-space floor are deliberate
  because the alternative is missing writes a directory walk cannot see.
- Where the host provides a filesystem project quota for the cache root, that
  quota is the hard backstop; eviction keeps usage below the normal cap.

### 8.3 Eviction algorithm

An eviction pass is single-flight per runner:

1. Snapshot all owner directories and metadata. If a post-build scan cannot
   fully measure a state with a live worker or lease, close write admission
   and repeat the snapshot once with the same traversal limits. Use only
   the fresh snapshot for planning. A second incomplete measurement of
   retained state keeps admission closed.
2. Skip any state with an active lease, a running worker, an open lock or an
   owner in the queued-build snapshot.
3. Mark idle states whose `lastUsedAt` is older than the TTL.
4. Delete TTL-expired states in oldest-first order.
5. If a per-owner byte ceiling is configured, delete idle states above it in
   least-recently-used order even when global usage is under the cap. Then
   delete idle states above the per-owner identity ceiling (default `64`) in
   least-recently-used order. The identity ceiling bounds how many tiny
   metadata documents one owner can retain; a byte ceiling alone never selects
   them. Protected state counts as retained and is never selected.
6. If total size is still above the target, delete remaining idle states in
   least-recently-used order until the target is met.
7. If the protected set alone exceeds the hard cap, stop admitting new cache
   writes, keep existing attached caches, and report `cache_over_capacity`.
   Never evict an attached cache to satisfy the cap. Treat an unmeasurable
   retained state as unknown rather than small: while one remains, capacity is
   unestablished, the conservative capacity state is over capacity, and new
   writes stay disabled even when the measured lower bound is below the cap.
8. Recompute sizes after deletions and emit eviction counters. If deletion of
   an unmeasurable idle state does not complete, keep it in the retained set
   and keep writes disabled; a later pass may delete it or measure it
   completely.

Deletion of one owner state:

1. Mark metadata `state: "evicting"` and stop the owner worker if it is idle.
2. Rename the state directory to a temporary eviction name under the same root.
3. Delete the renamed directory and then the metadata.
4. If any step fails, leave the metadata marked and retry on the next pass;
   never count bytes as freed until removal succeeds.

The delete function accepts exactly one `storageId`, validates that it is a hex
id whose directory resolves directly under the configured cache root, and
refuses ids in the protected set. It never accepts a path, a glob, a project
name or a filter.

### 8.4 Protection of attached and queued caches

A cache is **attached** from the moment the runner writes the protection lease
for a claimed build until the build reaches a terminal state and the lease is
released. Protection is per `storageId`, not per owner name.

- The lease is written before the worker starts and is renewed on the build
  heartbeat.
- A lease has an expiry. On runner startup, an expired lease with no matching
  process is stale and may be cleared; a live process always wins.
- A build requeued after a lost lease keeps its protection until the lease
  expiry plus a grace period, so a retry does not race an eviction.
- A queued build is protected before it is claimed. The claim poll returns a
  bounded `protectedOwners` list (at most 256 distinct owners) of queued and
  building build owners for the claimed build's cell, and eviction skips
  every existing state whose owner appears in the list. This covers the
  window between enqueue and claim without exposing per-build secret
  generations to the plane.
- If the queue snapshot is unavailable, the runner protects active leases only
  and logs a degraded state. A queued build may then run cold; it cannot reuse
  a state that was evicted, and no security invariant is relaxed.
- A running worker holds an open state directory; eviction checks both the
  lease and the worker handle, so a stale metadata file cannot cause deletion
  of a live state.

### 8.5 Failure behaviour

- A corrupt or unreadable state is quarantined and deleted when idle. The build
  runs cold; it does not fail because a cache is corrupt.
- If the cache cannot be written (disk full, quota exceeded), the build fails
  with `BUILD_CACHE_DISK_LIMIT` before producing a partial cache entry. It may
  retry uncached once, subject to the per-build scratch limit.
- If eviction cannot bring the protected set under the cap, or a retained
  state's size cannot be fully measured, new cache writes are refused but
  running builds are not killed. The runner reports the condition as a metric
  and an operator alert; it does not exceed the cap by deleting protected
  data. Admission resumes only after a pass establishes measured headroom.
- A runner restart runs a startup sweep: remove temporary eviction directories,
  stale sockets and abandoned work dirs; clear only expired leases; keep valid
  state and metadata. The sweep is best-effort: an entry that cannot be removed
  is skipped and logged, and the remaining entries are still swept, so one
  undeletable leftover cannot stop the runner from starting.

### 8.6 No global prune

There is no global prune in the build runner:

- The runner does not use the Docker engine for cache and has no Docker socket.
- It never invokes `docker builder prune`, `docker system prune`,
  `docker image prune`, `buildctl prune` or a wildcard `rm -rf` under the cache
  root.
- The only deletion path is `deleteCacheScope(storageId)` from §8.3, which
  deletes one validated owner directory and its metadata.
- A static test scans the build-runner command construction and scripts for
  banned prune commands. An integration test snapshots host images, volumes,
  networks and unrelated cache state before and after eviction and asserts they
  are unchanged.
- Image garbage collection is separate and tag-scoped in the plane; it never
  delegates to a builder-wide prune.

## 9. Observability

### 9.1 Build log summary

Every build appends one redacted summary line to its stage log:

```text
cache: 42/50 steps reused (84.0%), owner scope 1f3c9a2d7b04,
size 3.2 GiB, secret generation changed: no, evictions this pass: 0
```

The summary may include the owner ids, the public cache scope prefix, sizes,
counts and a changed/unchanged flag. It never includes the secret generation,
storage id, secret values or context bytes.

To set the changed/unchanged flag, the runner compares the claimed generation
with the newest readable metadata for the same owner and cache scope. It reads
at most 256 metadata documents per acquire, in name order, so the identity
history one tenant retains cannot make every build on a shared runner pay for
the whole directory. A directory beyond that bound is still safe; the flag is a
redacted diagnostic and never affects cache attachment.

### 9.2 Metrics

The build runner exposes a loopback-only administrative endpoint in Prometheus
text format:

| Metric                                      | Type    | Labels                                                           |
| ------------------------------------------- | ------- | ---------------------------------------------------------------- |
| `openflare_build_cache_steps_total`         | counter | `result="hit"\|"miss"`                                           |
| `openflare_build_cache_builds_total`        | counter | `cache="hit"\|"cold"\|"skipped"`                                 |
| `openflare_build_cache_size_bytes`          | gauge   | `team_id`, `project_id`, `container_id`                          |
| `openflare_build_cache_evictions_total`     | counter | `reason="ttl"\|"lru"\|"corrupt"\|"secret_leak"\|"over_capacity"` |
| `openflare_build_cache_evicted_bytes_total` | counter | `reason`                                                         |
| `openflare_build_cache_entries`             | gauge   | none                                                             |
| `openflare_build_cache_protected_entries`   | gauge   | none                                                             |

Cardinality is bounded: at most a configured number of owner label sets are
exported (`BUILD_CACHE_METRICS_MAX_OWNER_LABELS`, default 100); additional
owners are aggregated into an `other` bucket whose bytes are the sum of the
overflow. The largest owners keep their identifiers. Labels are identifiers
only and are never user-controlled names or secret material. The endpoint
binds `127.0.0.1` only (`BUILD_CACHE_METRICS_PORT`, default 9496; `0`
disables it) and serves `GET /metrics` in Prometheus text format. A build
counts as `hit` when its cache state was attached from a previous build,
`cold` when it started a fresh state, and `skipped` when it ran without a
cache identity; `reason="over_capacity"` counts eviction passes that ended
with the protected set alone above the cap.

Hit ratio is derived as
`rate(steps_total{result="hit"}) / (rate(steps_total{result="hit"}) + rate(steps_total{result="miss"}))`.
The per-build summary uses the same counts.

### 9.3 Hit ratio measurement

The runner requests BuildKit raw JSON progress and keeps a small streaming
parser. For each completed vertex it records whether BuildKit marked the vertex
as cached. Internal build vertices are excluded from the user-facing ratio, and
a build with no cacheable vertices reports no ratio rather than a misleading
100%.

If progress parsing fails, the build still succeeds but reports
`cacheStatsUnavailable`; metrics are not guessed from wall-clock time.

## 10. Failure modes and recovery

| Failure                                  | Behaviour                                                                                                            |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Runner crashes mid-build                 | Lease expires, plane requeues once; startup sweep removes work files and stale locks; valid cache state is retained. |
| BuildKit worker crashes                  | Build fails or retries per the build state machine; state is validated before reuse; corrupt state is quarantined.   |
| Metadata write fails                     | Build proceeds cold or fails closed for cache writes; a partial temp file is ignored and removed on the next sweep.  |
| Cache directory disappears               | Treated as a cold cache; the build starts a new state; no image or deployment effect.                                |
| Secret generation changes                | New storage id; old state protected until its build ends, then normal eviction.                                      |
| Secret leak detected                     | Build fails, tag deleted, owner state quarantined and evicted, audit event emitted.                                  |
| Disk cap reached                         | Idle state evicted LRU; if protected state fills the cap, new cache writes are refused and an alert is raised.       |
| Cache quota impossible on the filesystem | Startup fails with a clear configuration error rather than running unbounded.                                        |

## 11. Security and privacy review

- Cache keys and metadata contain identifiers and hashes, no secret values.
- The secret generation is keyed HMAC; the key is local, `0600`, never exported.
- The public cache scope is a SHA-256 over non-secret identifiers and public
  inputs; it is safe to log.
- The storage id is treated as sensitive operational metadata and is not sent to
  the plane or exposed in metrics.
- Build logs and errors are redacted with the existing secret redactor. The
  cache summary has no free-form user text.
- Cache directories are owner-only and not visible to build steps. The build
  context is read-only.
- No cache content is copied into an image automatically; only the build's own
  output is pushed.
- The leak guard scans image metadata and, in release tests, layers for exact
  secret sentinels; it fails closed on a match.
- Deletion is scoped to the cache root and one id at a time. Host images,
  volumes and networks are never touched by cache eviction.

## 12. Configuration and rollout

- `BUILD_CACHE_MODE=off` keeps the current clean-state behaviour and is the
  escape hatch for debugging or an incident.
- `per-project` is the production mode in the reference composition. A
  deployment may still pin `off` while validating a new builder. It is not a
  shared cache and does not change the build protocol except for the owner
  fields in the claim.
- The build claim gains the owner fields and an optional cache policy block.
  Older planes that do not send them are treated as `off` by the runner; the
  runner never invents an owner.
- A cache format or builder-semantics change bumps the key version, making old
  states cold. Old directories then age out through TTL/LRU; there is no
  in-place migration.
- The `runnerCacheKey` is created once and backed up with the runner's other
  local secrets. Rotating it is an explicit action that invalidates
  secret-bearing caches; it is never rotated by a normal restart or upgrade.
- Multi-runner deployments have per-runner caches. Cache affinity is a future
  optimisation; correctness does not depend on it.

## 13. Test plan

### 13.1 Unit tests (no Docker)

- Scope key is stable across input ordering; it excludes commit SHA, ref,
  context digest and build id; it changes with owner, Dockerfile path, target,
  platform, non-secret build args, strategy version and builder version.
- Build argument values are hashed and never appear in the serialized key.
- Secret generation is stable for the same secret set, changes when a value
  changes, changes when a secret is added or removed, and contains no raw
  value. With no secrets it is `none`.
- Storage id is scoped by both cache scope and secret generation; a different
  owner or secret cannot collide.
- Metadata validation rejects a foreign owner, a mismatched storage id, a
  missing scope, a malformed lease and a quarantined state.
- Eviction planner honours TTL first, then LRU, never selects a protected
  entry, reaches the target cap, fails closed while a retained measurement is
  incomplete, and leaves host paths untouched.
- Size accounting deduplicates hardlinks and treats unmeasurable directories as
  eviction-eligible.
- Progress parser counts hits and misses from a raw JSON fixture and returns no
  ratio when there are no cacheable vertices.
- A source scan test proves the build-runner command list contains no global
  prune command and that the only deletion entry point takes one id.

### 13.2 Runner integration tests (fake BuildKit and registry)

- Two builds for the same owner and inputs attach the same state, the second
  reports cached vertices, and the commit SHA alone does not change the state.
- A source change reuses earlier cached vertices and reruns the affected vertex
  and its descendants.
- A build secret is passed as `--secret`, never as `--build-arg`, `ARG`, `ENV`
  or context bytes; secret files are removed on success, timeout, cancellation
  and lost lease.
- Changing a secret selects a different storage id; the old state is not read;
  the build summary reports the generation change.
- A foreign or corrupt metadata file is quarantined and the build runs cold.
- An attached cache is not selected by eviction; a stale lease after a crash is
  cleared only after the grace period.
- A build with no cacheable vertices reports no ratio and does not fail.
- Eviction deletes only the expected owner directories and leaves a sentinel
  host image, volume, network and unrelated cache directory intact.

### 13.3 Release matrix tests (real BuildKit, registry and network)

These run in the blocking release matrix, not daily CI, because they need a
privileged builder and network namespaces:

- Cold build followed by an unchanged rebuild reaches a hit ratio of 1.0 for
  all cacheable steps.
- A new commit with an unchanged tree reaches the same ratio, proving the
  commit SHA is not in the key.
- A one-file change reuses earlier layers and reruns only the affected
  instruction and its descendants.
- A changed non-secret build argument and a changed target platform each start a
  cold cache.
- A secret sentinel is absent from image history, environment, labels, build
  logs, argv, the effective Dockerfile, exported filesystem and every
  uncompressed layer. Changing the sentinel invalidates the dependent step.
- A build step cannot reach a fake metadata service on `169.254.169.254`,
  `169.254.170.2`, `100.100.100.200`, `fd00:ec2::254`, a link-local address,
  the plane-internal address or a DNS name resolving to a denied address; an
  allowed public test endpoint still works.
- A populated cache root with a small cap evicts in TTL and LRU order, honours
  the protected set and never exceeds the cap by deleting protected state.
- No global prune runs: host images, volumes, networks and unrelated builder
  state are byte-for-byte unchanged after an eviction pass.

### 13.4 Acceptance criteria mapping

| Acceptance criterion                                                 | Evidence                                                                       |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Rebuild of an unchanged commit range reuses layers (hit ratio test). | §13.3 cold/unchanged/empty-commit rebuilds; §13.1 scope key tests.             |
| Secret is not in image history/layers and changing it invalidates.   | §6.1–§6.3; §13.2 secret-delivery tests; §13.3 sentinel history and layer scan. |
| Build step cannot reach metadata endpoints.                          | §7.2–§7.3; §13.3 network matrix.                                               |
| Eviction honours cap, TTL, LRU and attached-cache protection.        | §8.3–§8.4; §13.1 planner tests; §13.2 and §13.3 eviction tests.                |
| No code path invokes a global prune.                                 | §8.6; §13.1 source scan; §13.2 and §13.3 host-state snapshot tests.            |

## 14. Alternatives rejected

| Alternative                                         | Why rejected                                                                                                                           |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Shared BuildKit cache between projects              | A cache write is a supply-chain input for another tenant; isolation would depend on correct keying forever.                            |
| Remote registry cache in phase 1                    | Adds credential, ACL and poisoning surface before the local cache is proven; deferred with the shared-cache design.                    |
| Including the commit SHA in the key                 | Forces every layer to miss on every commit; directly contradicts the reuse requirement.                                                |
| Sending secrets as build arguments                  | Build arguments are visible in image history and metadata; secrets must never take that path.                                          |
| Rewriting secret mount ids in arbitrary Dockerfiles | Requires parsing untrusted Dockerfile syntax and risks under-invalidating on unsupported forms; the scoped secret generation is safer. |
| Per-step secret ids for user Dockerfiles            | Only possible with a custom frontend or a trusted rewrite; reserved for the generated strategy after the base cache is proven.         |
| No cache at all                                     | Safe but needlessly slow and does not meet the performance requirement.                                                                |
| A global builder prune on a schedule                | Would delete other projects' caches and potentially host images; the issue explicitly forbids it.                                      |
| Evicting attached caches to satisfy the cap         | Would fail running builds and violate the protection guarantee; refuse new cache writes and alert instead.                             |

## 15. Implementation sequence

This design is split so each step is reviewable and leaves the platform safe:

1. **Cache policy module.** Key derivation, secret generation, metadata
   validation, size accounting, eviction planner and configuration parsing,
   with unit tests and the no-prune source scan.
2. **Owner fields and protocol.** Add `projectId`, `environmentId` and
   `containerId` to the build claim, add the bounded queued-owner snapshot for
   eviction protection, and record the cache policy in the job. Keep the
   feature behind `BUILD_CACHE_MODE=off` until the worker exists.
3. **Per-owner worker and state.** Rootless BuildKit worker slots, state
   directories, protection leases, queued-owner protection, metadata writes and
   startup sweep.
4. **Build execution.** Attach/validate scope, compute secret generation,
   collect raw JSON hit statistics, enforce the leak guard and write the build
   summary.
5. **Egress policy.** Network namespace rules, public DNS, metadata and
   control-plane denials, and the fake-service integration tests.
6. **Eviction and metrics.** Periodic eviction, metrics endpoint, cardinality
   bounds and the release-matrix tests. Implemented: the loopback
   Prometheus endpoint with the §9.2 series and the `other` cardinality
   bucket, plus the §13.3 cases in the release-matrix build-pipeline and
   build-network lanes (hit-ratio rebuilds, one-file change, build-arg cold
   start, secret-sentinel history/layer scan, eviction host snapshot). The
   changed-platform cold start is proven at the policy level (the scope key
   includes the platform) because phase 1 builds a single platform.

Remaining work after this document is therefore the implementation slices
above. The acceptance criteria stay open until the release matrix in §13.3
passes; this document alone does not enable a build path.
