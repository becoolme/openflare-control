# Docker all-in-one upgrades

How the in-panel upgrade system works, what it guarantees, what it honestly
does not, and how to recover when something goes wrong.

## Architecture

```
browser ──HTTPS + Basic auth──▶ console ──internal network + token──▶ updater ──▶ docker.sock
                                    (no docker socket)               (never published)
```

The design deliberately does **not** follow the common pattern of mounting
`/var/run/docker.sock` into the management UI:

- the **console** never touches Docker. It serves the Settings page and
  proxies exactly four endpoints (`status` / `check` / `start` / job polling)
  to the updater, injecting a server-side token the browser never sees.
  Mutations additionally require a custom header, so a cross-site form cannot
  fire them with ambient Basic-auth credentials;
- the **updater** is the only container with the Docker socket. It is never
  published on a host port, sits on a dedicated network no tenant container
  joins, and exposes only a fixed API — there is no endpoint that accepts a
  shell command, an arbitrary image, or an arbitrary compose file;
- the updater is **opt-in** behind the `update` compose profile.

## Authoritative configuration layout

An updater-managed installation has two separate trees:

```text
/opt/openflare                  exact release-tag git checkout
/var/lib/openflare              operator configuration and generated state
/var/lib/openflare/.env         authoritative compose env file (mode 0600)
```

`OPENFLARE_STATE_DIR` is **not** the host configuration directory. It remains
the updater container's internal job-state directory, normally `/state`, backed
by the `updater-state` volume. Host configuration is expressed only through:

- `OPENFLARE_ENV_FILE` — absolute path to the authoritative env file,
  normally `/var/lib/openflare/.env`;
- `OPENFLARE_CONFIG_ROOT` — absolute path to generated configuration and
  file-backed secrets, normally `/var/lib/openflare`.

The updater service must mount the config root at the **same absolute path**
inside the container. The updater validates that the file exists, is not a
symlink, is outside the release checkout, and (when declared in the file)
matches the `OPENFLARE_ENV_FILE` / `OPENFLARE_CONFIG_ROOT` values it contains.
Every Compose invocation — including rollback and the detached updater
self-refresh helper — passes that exact file with `--env-file`. There is no
implicit checkout `.env` fallback.

During an upgrade the updater edits exactly one logical env key:
`OPENFLARE_IMAGE_TAG`. The replacement is a same-directory temporary file,
fsync, atomic rename, and best-effort directory fsync. Unrelated keys,
comments and secrets are preserved byte-for-byte; mode and ownership are
preserved as far as the filesystem permits. Duplicate active assignments fail
closed instead of letting the updater guess which one Compose would use.

The env file must be exposed through a **directory** bind mount. Bind-mounting
the file itself is incorrect: atomic rename creates a new inode and a file
bind mount would continue to show the old inode.

## Required-config manifest and reconcile gate

Each release declares its configuration contract in:

```text
apps/updater/release-requirements.json
```

The schema is intentionally small, strict and deterministic. Unknown fields,
duplicate keys, unsafe relative paths and unsupported schema versions are
errors; an older updater must fail closed rather than ignore a requirement it
does not understand.

```json
{
  "schemaVersion": 1,
  "requiredEnv": [
    { "key": "POSTGRES_PASSWORD", "secret": true },
    { "key": "OPENFLARE_UPDATER_TOKEN", "secret": true, "profiles": ["update"] }
  ],
  "requiredFiles": [
    { "path": "${OPENFLARE_TRAEFIK_STATIC_CONFIG}", "profiles": ["tls"] },
    { "path": "${OPENFLARE_TRAEFIK_DYNAMIC_DIR}", "type": "directory", "profiles": ["tls"] },
    { "path": "secrets/cloudflare_zone_api_token", "secret": true, "profiles": ["tls"] },
    { "path": "secrets/cloudflare_dns_api_token", "secret": true, "profiles": ["tls"] }
  ],
  "reconcile": {
    "script": "scripts/all-in-one-reconcile.mjs",
    "required": true
  }
}
```

Semantics:

- `requiredEnv` values must be present exactly once and non-empty in the
  authoritative env file. `profiles` limits a requirement to active Compose
  profiles; omitting it means always required. `secret` only suppresses value
  exposure and never makes a key optional.
- `requiredFiles` entries are regular files or directories. Relative paths are
  below `OPENFLARE_CONFIG_ROOT`. A `${KEY}` placeholder is expanded only from
  the authoritative env file, which keeps custom generated-config locations
  deterministic. Secret files must additionally be non-empty. Symlinks are
  rejected.
- Active profiles come from `COMPOSE_PROFILES` in the authoritative env file,
  plus inference from already-running optional containers for legacy CLI-only
  `--profile` use. Unknown future profiles present in the env file are carried
  through unchanged.

Before backup or checkout, the updater fetches the target tag and reads the
manifest directly with `git show refs/tags/<target>:apps/updater/release-requirements.json`.
If the manifest is absent/invalid, or any active requirement is missing, the
job fails in `preflight` with each missing key/path enumerated. It does not
start the database backup, checkout, env write, pull or service recreate.
Secret values are never printed.

A release that introduces a new required compose input must update this
manifest in the same release commit. Otherwise the gate cannot protect that
input.

### Reconcile hook

After checkout and after pinning `OPENFLARE_IMAGE_TAG`, the updater runs the
manifest's reconcile script when present. The fixed invocation is argv-only —
no shell:

```text
node <checkout>/scripts/all-in-one-reconcile.mjs \
  --env-file <OPENFLARE_ENV_FILE> \
  --config-root <OPENFLARE_CONFIG_ROOT> \
  --target-version <target>
```

The script also receives `OPENFLARE_TARGET_VERSION`, the env/config locations
and active `COMPOSE_PROFILES` in its environment. It must be idempotent, may
fill or re-render non-rotating configuration, must never rotate or print
secrets, and must leave `OPENFLARE_IMAGE_TAG` equal to the target. The updater
re-validates the manifest afterwards; hook failure or validation failure enters
the normal rollback path.

Rollback re-runs the **previous** checked-out release's reconcile hook before
recreating services. This is necessary because generated configuration is no
longer restored by `git checkout` when it lives outside the release checkout.

`reconcile.required=false` exists only for the transitional release that
introduces this updater contract before the shared reconcile script lands.
When the script is a required part of a release, the manifest must set
`required=true`; absence then fails the upgrade/rollback instead of being
silently ignored.

## What an upgrade is

OpenFlare ships as a **release train**: one immutable `vX.Y.Z` tag covers the
plane, console, updater and every cell image. The wire contract between
control plane and cells means partial upgrades are never valid, so the
updater treats "a tag that exists on every release image" as the only thing
it will ever offer. A tag missing from any single image — a half-failed
release publish — is reported as incomplete and never installed.

The update check queries GHCR anonymously, filters strict stable semver
(`vX.Y.Z`, no prereleases), sorts numerically, and intersects across all
image repositories. Before a mutation starts, the target is re-verified
against the registry — a stale UI can never start a half-release.

## The upgrade state machine

| step        | what happens                                                                                                                                       | service impact                                                              |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `preflight` | docker-in-docker path translation, external env/config validation, git cleanliness, tag fetch, active profile detection, target manifest preflight | none                                                                        |
| `backup`    | `pg_dump` of the plane database into the `updater-state` volume                                                                                    | none                                                                        |
| `checkout`  | git checkout of the target release tag — compose file, templates and manifest move together                                                        | none                                                                        |
| `env`       | only `OPENFLARE_IMAGE_TAG` pinned in the external env file atomically                                                                              | none                                                                        |
| `reconcile` | release reconcile hook runs when present; env tag and required config are revalidated                                                              | none                                                                        |
| `plan`      | compute the reconciliation set: base + already-active optional services, never the updater itself                                                  | none                                                                        |
| `pull`      | pull only the OpenFlare release-train images (third-party images are never blindly upgraded)                                                       | none                                                                        |
| `control`   | recreate **plane alone**, gate on healthy                                                                                                          | management API only — **tenants unaffected**                                |
| `runtime`   | recreate the vrt-* chain, gate on healthy                                                                                                          | **tenant traffic interruption window** (seconds — images are already local) |
| `console`   | recreate console, gate on healthy                                                                                                                  | management UI only                                                          |
| `verify`    | confirm configured version                                                                                                                         | none                                                                        |
| —           | updater self-refresh via a detached helper container                                                                                               | updater only                                                                |

The Settings page labels the live stage with these exact impact levels rather
than hiding behind a single opaque progress bar.

### Why this stage order

Compose recreation is **not transactional**: a container whose replacement
fails to start is down, not degraded. The order exploits the dependency graph
(plane sits upstream of the whole runtime chain):

- if the new control plane cannot boot, the runtime is never touched — the
  failure costs zero tenant impact;
- the tenant-facing window is compressed into a single stage whose images
  are already pulled, typically seconds;
- long-running services that exit unexpectedly fail the stage **fast**
  instead of waiting out the timeout, so rollback starts earlier.

### Why the updater can survive upgrading itself

The updater never drives its own recreation: compose recreate is a
client-side sequence (stop → rm → create → start), so a client killed by its
own stop would never issue the create. Instead, after the job is safely
recorded as succeeded, the updater launches a **detached one-shot helper
container** — outside the compose project, using its own already-local
image — which performs `compose up -d updater` from the outside.

The helper receives the same explicit `--env-file`, active profiles and
same-path config-root directory mounts. It does not receive
`OPENFLARE_IMAGE_TAG` as a process environment variable; the env file remains
the single authority.

## Failure handling and automatic rollback

If any post-checkout stage fails, the updater performs **one** best-effort
automatic rollback:

1. git checkout of the previous release tag (the rollback point captured in
   preflight — upgrades refuse to start without one);
2. external env re-pinned to the previous version, again atomically;
3. previous release reconcile hook and requirements validation;
4. reconcile onto the previous images, which are immutable local tags and
   were never pruned.

The job ends `FAILED` either way (the upgrade did fail), but its error text
and log state explicitly whether the rollback completed:

- `rollback to vX.Y.Z requested` — services are back on the old release;
  verify health before resuming normal use;
- `ROLLBACK FAILED` — manual intervention required; the Postgres backup in
  the `updater-state` volume is the data recovery point.

### Honest caveats

- **Schema direction.** Plane schema changes are additive-only by project
  convention, which is what makes running the old binary on the
  already-migrated database usually safe. A release that breaks this
  convention must say so in its release notes — and in-panel upgrades to it
  must not be offered.
- **Backup ≠ availability.** The pg_dump is a data recovery tool. It does
  not bring a crashed service back; only rollback or repair does.
- **One attempt.** A rollback loop would be worse than a clear failure, so
  there is exactly one automatic attempt. After that, the manual path below.
- **Interruption is not zero.** Single-host all-in-one cannot offer
  zero-downtime runtime replacement — the tenant window is seconds, but it
  exists. Upgrades are operator-triggered maintenance events, not background
  noise. Zero-downtime is a multi-cell draining concern, not a single-node
  compose concern.
- **Reconcile compatibility.** A reconcile hook must be safe to run for both
  upgrade and rollback of adjacent releases. A release that cannot satisfy
  this must document a manual migration gate.

## Bootstrap and migration

The updater itself first shipped in the release that introduced it. A
deployment pinned to an older release has no updater service in its compose
file at all, so the panel cannot drive the upgrade **into** that first
updater-bearing release — there is nothing running that could perform it.

The external-env contract has the same bootstrap property for older updater
installations that still use `<checkout>/.env`. Migrate first: copy the env
file to `/var/lib/openflare/.env`, preserve mode `0600` and ownership, add
consistent `OPENFLARE_ENV_FILE` and `OPENFLARE_CONFIG_ROOT` values, validate
Compose with the explicit file, and only then recreate the updater with the
config-root mount. Do not delete the legacy file until the new Compose
rendering and service health have been verified.

New installations should let the installer perform this migration/reconfigure
path rather than copying commands blindly.

## Requirements and fail-closed cases

The updater refuses to start (with the reason shown in the UI) when:

- the deployment is not pinned to a stable `vX.Y.Z` release (source builds,
  dev tags, `latest`);
- the registry is not the default `ghcr.io` release registry;
- the env file is missing, a symlink, inside the checkout, internally
  inconsistent with `OPENFLARE_ENV_FILE` / `OPENFLARE_CONFIG_ROOT`, or the
  config root is not mounted at the same absolute path;
- the target release manifest is missing or invalid, or any active required
  env key/config path/secret is missing;
- the checkout has tracked local modifications, is not a git checkout, or
  the target tag cannot be fetched;
- another update job is active, or a previous job was interrupted (updater
  restarted mid-job) — interrupted jobs are never silently resumed;
- the confirmation does not exactly match the target version.

## Operator runbook

**Enable:** set `COMPOSE_PROFILES` to include `update` in
`/var/lib/openflare/.env`, then:

```sh
docker compose \
  --project-directory /opt/openflare \
  --env-file /var/lib/openflare/.env \
  -f /opt/openflare/docker-compose.all-in-one.yml \
  up -d
```

**Upgrade:** Console → Settings → Check for updates → type the exact target
version to confirm. The console may disconnect briefly while it is recreated;
the page polls through that window.

**If preflight reports missing required configuration:** do not edit files in
`/opt/openflare`. Run the release's installer/reconcile command or repair the
named key/file below `/var/lib/openflare`, then retry. The job intentionally
made no mutation.

**If the job fails with rollback succeeded:** services are on the old
release. Read the job log in the UI, fix the cause (often environmental —
disk, network), and retry when ready.

**If rollback failed:** the platform may be partially on the new release.
Recovery path, in order:

```sh
cd /opt/openflare
git checkout --detach refs/tags/<previous-version>
# re-pin the previous image tag in /var/lib/openflare/.env
docker compose \
  --project-directory /opt/openflare \
  --env-file /var/lib/openflare/.env \
  -f /opt/openflare/docker-compose.all-in-one.yml \
  up -d
```

The database backup lives in the `updater-state` volume as
`<job-id>-postgres.sql`; restore it only into a consistent database of the
matching version.

**Manual update without the panel** (or for unsupported deployments):
fetch tags, inspect the target release's
`apps/updater/release-requirements.json`, satisfy it outside the checkout,
checkout the target release, run its reconcile hook when present, pin
`OPENFLARE_IMAGE_TAG`, then `docker compose --env-file ... pull && up -d` —
the updater automates exactly this sequence with gates around it.

## Verifying the mechanism: the upgrade drill

`scripts/updater-drill.sh` rehearses the entire mechanism end-to-end against
real Docker — no mocks for the machinery under test:

- a local registry hosts tiny nginx-based images tagged as four fake releases
  of every release-train role;
- a real git remote provides the release tags; the deployment checkout is a
  real dirty-check-sensitive git repo on a host-owned path (exercising the
  dubious-ownership handling);
- the authoritative env file and generated config live in a separate config
  root, never in the checkout;
- the **real updater image** runs as a compose service with the real socket
  and same-path config-root mounts, and `performUpdate` is driven
  in-container;
- scenario 1 upgrades `v1.0.0 → v1.1.0` and asserts: manifest preflight,
  reconcile hook execution, staged rollout, content actually serving the new
  version, exact external env pinning, unrelated env preservation, mode
  `0600`, no checkout `.env`, the pg_dump marker row, and updater
  self-refresh;
- scenario 2 upgrades to `v1.2.0` whose vrt-host image crashes on boot, and
  asserts: job `FAILED` at runtime, automatic rollback restoring `v1.1.0`
  content/health/env pin, and rollback reconcile restoring generated state;
- scenario 3 makes `v1.3.0` declare a missing required env key and config
  file, and asserts preflight failure with no backup, checkout, env write,
  generated-file creation or running-service mutation.

Everything is namespaced `updater-drill*`; a real deployment on the same
host is never touched. Run it after changing anything in
`apps/updater/lib/`:

```sh
docker build -f apps/updater/Dockerfile -t openflare-updater:test .
bash scripts/updater-drill.sh
```

## Current integration boundary

This document describes the updater-side contract now implemented in
`apps/updater`. Full one-click operation additionally requires the compose
file/installer to pass and mount `OPENFLARE_ENV_FILE` and
`OPENFLARE_CONFIG_ROOT`, migrate legacy checkout env files, render generated
Traefik configuration, and ship the real `scripts/all-in-one-reconcile.mjs`.
Those integration pieces must also extend the manifest whenever they introduce
new required inputs or release-train images (including the future gitdeploy
services).
