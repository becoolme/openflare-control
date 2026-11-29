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
- the updater is **opt-in**: it lives behind the `update` compose profile.
  Uncomment `COMPOSE_PROFILES=update` in `.env` and run `docker compose -f
docker-compose.all-in-one.yml up -d` to enable it. Existing deployments add
  the token without rotating secrets via `node
scripts/all-in-one-setup.mjs --upgrade-env`.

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

| step        | what happens                                                                                                    | service impact                                                              |
| ----------- | --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `preflight` | docker-in-docker path translation, git cleanliness, tag fetch, active profile detection, rollback point capture | none                                                                        |
| `backup`    | `pg_dump` of the plane database into the `updater-state` volume                                                 | none                                                                        |
| `checkout`  | git checkout of the target release tag — compose file, config templates and defaults move together              | none                                                                        |
| `env`       | `OPENFLARE_IMAGE_TAG` pinned in `.env` atomically, secrets untouched                                            | none                                                                        |
| `plan`      | compute the reconciliation set: base + already-active optional services, never the updater itself               | none                                                                        |
| `pull`      | pull only the OpenFlare release-train images (third-party images are never blindly upgraded)                    | none                                                                        |
| `control`   | recreate **plane alone**, gate on healthy                                                                       | management API only — **tenants unaffected**                                |
| `runtime`   | recreate the vrt-* chain, gate on healthy                                                                       | **tenant traffic interruption window** (seconds — images are already local) |
| `console`   | recreate console, gate on healthy                                                                               | management UI only                                                          |
| `verify`    | confirm configured version                                                                                      | none                                                                        |
| —           | updater self-refresh via a detached helper container                                                            | updater only                                                                |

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
image — which performs `compose up -d updater` from the outside. The
persisted job remains correct regardless of when the old updater process
dies.

## Failure handling and automatic rollback

If any post-checkout stage fails, the updater performs **one** best-effort
automatic rollback:

1. git checkout of the previous release tag (the rollback point captured in
   preflight — upgrades refuse to start without one);
2. `.env` re-pinned to the previous version;
3. reconcile onto the previous images, which are immutable local tags and
   were never pruned.

The rollback is symmetric with the upgrade because the same mechanism — the
git checkout — restores compose file, config templates and image pin
together. The job ends `FAILED` either way (the upgrade did fail), but its
error text and log state explicitly whether the rollback completed:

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

## Bootstrap: the first upgrade is manual

The updater itself first ships in the release that introduces it. A
deployment pinned to an older release has no updater service in its compose
file at all, so the panel cannot drive the upgrade **into** that first
updater-bearing release — there is nothing running that could perform it.

The path is therefore:

1. upgrade **manually once** (fetch tags, checkout the new release, pin
   `OPENFLARE_IMAGE_TAG`, `docker compose -f docker-compose.all-in-one.yml
up -d` — the same sequence the updater automates), opting into the
   `update` profile;
2. every upgrade after that is panel-driven.

New installations that start on an updater-bearing release never see this
step.

## Requirements and fail-closed cases

The updater refuses to start (with the reason shown in the UI) when:

- the deployment is not pinned to a stable `vX.Y.Z` release (source builds,
  dev tags, `latest`);
- the registry is not the default `ghcr.io` release registry;
- the checkout has tracked local modifications, is not a git checkout, or
  the target tag cannot be fetched;
- another update job is active, or a previous job was interrupted (updater
  restarted mid-job) — interrupted jobs are never silently resumed;
- the confirmation does not exactly match the target version.

## Operator runbook

**Enable:** uncomment `COMPOSE_PROFILES=update` in `.env`, then
`docker compose -f docker-compose.all-in-one.yml up -d`.

**Upgrade:** Console → Settings → Check for updates → type the exact target
version to confirm. The console may disconnect briefly while it is recreated;
the page polls through that window.

**If the job fails with rollback succeeded:** services are on the old
release. Read the job log in the UI, fix the cause (often environmental —
disk, network), and retry when ready.

**If rollback failed:** the platform may be partially on the new release.
Recovery path, in order:

```sh
cd <deployment checkout>
git checkout --detach refs/tags/<previous-version>
# re-pin the previous image tag in .env (OPENFLARE_IMAGE_TAG=...)
docker compose -f docker-compose.all-in-one.yml up -d
```

The database backup lives in the `updater-state` volume as
`<job-id>-postgres.sql`; restore it only into a consistent database of the
matching version.

**Manual update without the panel** (or for unsupported deployments):
fetch tags, checkout the target release, pin `OPENFLARE_IMAGE_TAG`,
`docker compose ... pull && up -d` — the updater automates exactly this
sequence with gates around it.

## Verifying the mechanism: the upgrade drill

`scripts/updater-drill.sh` rehearses the entire mechanism end-to-end against
real Docker — no mocks for the machinery under test:

- a local registry hosts tiny nginx-based images tagged as three fake
  releases of every release-train role;
- a real git remote provides the release tags; the deployment checkout is a
  real dirty-check-sensitive git repo on a host-owned path (exercising the
  dubious-ownership handling);
- the **real updater image** runs as a compose service with the real socket
  mount, and `performUpdate` is driven in-container;
- scenario 1 upgrades `v1.0.0 → v1.1.0` and asserts: staged rollout order,
  content actually serving the new version, `.env` pinned, the pg_dump
  containing a marker row inserted before the upgrade, and the updater
  container id changing (self-refresh helper);
- scenario 2 upgrades to `v1.2.0` whose vrt-host image crashes on boot, and
  asserts: job `FAILED` at the runtime stage, automatic rollback restoring
  `v1.1.0` content and health, `.env` re-pinned.

Everything is namespaced `updater-drill*`; a real deployment on the same
host is never touched. Run it after changing anything in
`apps/updater/lib/`:

```sh
docker build -f apps/updater/Dockerfile -t openflare-updater:test .
bash scripts/updater-drill.sh
```
