---
title: Upgrades
description: Upgrade a self-hosted OpenFlare install with the in-panel one-click updater or by hand, including release trains, prereleases, rollback and recovery from interrupted jobs.
---

OpenFlare ships as a release train. One immutable `vX.Y.Z` tag covers the control plane, the console, the updater and every cell image, so all of them always move together. See [Release images](/reference/release-images/) for the image list and tag scheme.

You can upgrade in two ways:

- **In the console**, with the optional updater sidecar (Settings page).
- **By hand**, with a git checkout, an env pin and `docker compose up -d`.

Terms used below: the **desired** version is the tag pinned in the env file (`OPENFLARE_IMAGE_TAG`); the **observed** version is what the running containers actually carry. A **channel** (also called the deployment's **track**) is `stable` by default, or the opt-in `rc` channel for release candidates — an updater never crosses tracks. A **cell** is a runtime host running workers.

:::caution[Release candidates and the in-panel updater]
There are two update channels. The default stable channel only offers and installs strict stable tags of the form `vX.Y.Z`. The explicit, operator-chosen rc channel (`OPENFLARE_UPDATE_CHANNEL=rc`, switchable in console Settings with exact confirmation, or via `ofctl upgrade --channel rc`) additionally accepts strict `vX.Y.Z-rc.N` trains — but only rc-to-rc: discovery follows the deployment's own track, and stable and rc trains are never mixed by the in-panel updater. A deployment on an arbitrary prerelease/dev tag outside this vocabulary is not eligible and is upgraded manually (see [Manual upgrade](#manual-upgrade)).
:::

## How the in-panel upgrade works

```text
browser -- HTTPS + session sign-in --> console -- internal network + token --> updater --> docker.sock
                                  (no docker socket)                     (never published)
```

- The **console** never touches Docker. It serves the Settings page and proxies a fixed small set of updater endpoints (status, check, start, job polling, operator/channel switches and rollback) with a server-side token that the browser never sees. Mutations additionally require the `X-OpenFlare-Console-Request: 1` header, so a cross-site form cannot trigger them with ambient session credentials.
- The **updater** is the only container with the Docker socket. It has no host port, sits on its own `updatectl` network that no tenant container joins, and exposes a fixed API. No endpoint accepts a shell command, an arbitrary image or an arbitrary compose file.
- The updater is **opt-in** through the `update` Compose profile.

### Enable the updater

**New install.** Pass `--enable-updater` to the installer. See [Installer options](/docker/installer-options/).

**Existing install.** Enable the updater through the supported reconfigure path:

```bash
sudo ofctl upgrade --enable-updater              # enable, then start an upgrade
sudo ofctl upgrade --enable-updater --to vX.Y.Z  # enable, then upgrade to a target
sudo ofctl upgrade --enable-updater --dry-run    # inspect the planned actions
```

`ofctl upgrade --enable-updater` runs the installer's `--reconfigure --enable-updater` path under the install lock. That path backfills missing generated keys declared by the release manifest without touching existing assignments or the secrets that encrypt plane state, rewrites `OPENFLARE_ENABLE_UPDATER` and `COMPOSE_PROFILES` consistently, and reconciles the stack; `ofctl upgrade` then starts the updater's upgrade job for the newest eligible release (or the `--to` target). To enable the updater without starting an upgrade, run `sudo ofctl install --reconfigure --enable-updater`.

Do not edit `COMPOSE_PROFILES=update` by hand: the installer treats `OPENFLARE_ENABLE_UPDATER` as the source of truth, so the next `--reconfigure` or `ofctl` reconfigure would revert the edit. After the reconfigure you should see an `updater` service in `docker compose … ps` with health `healthy`, and **Settings** in the console shows the updater status instead of “unavailable”. For an installation without `ofctl`, install the release's verified `ofctl` asset as described in the [operator CLI reference](/reference/ofctl/#install) first.

The installation also needs the release's generated keys when upgrading an older install. `ofctl upgrade --enable-updater` runs the installer reconfigure, which performs the same add-only env backfill as `node scripts/all-in-one-setup.mjs --upgrade-env`.

After a successful upgrade is verified healthy, the updater prunes local first-party release images older than the previous release, keeping the current and previous release tags for offline rollback, and reports the bytes reclaimed. Untagged, tenant, third-party and non-release-tagged images are never touched, removal is never forced, and a failed or rolled-back upgrade prunes nothing. Pass `--keep-images` to `ofctl upgrade` to skip pruning; `ofctl doctor` prints a read-only dry-run of the images the next upgrade would remove.

### Layout the updater expects

| Path or name | Role |
|---|---|
| `/opt/openflare` | Git checkout of the exact release tag |
| `/var/lib/openflare` | Configuration root and generated state (`OPENFLARE_CONFIG_ROOT`) |
| `/var/lib/openflare/.env` | Authoritative env file, mode `0640` with state group `10002` (`OPENFLARE_ENV_FILE`). Every Compose call passes it with `--env-file` |
| Volume `updater-state` | Job history and Postgres dumps, mounted at `/state` inside the updater |

The updater mounts the config root at the same absolute path inside its container. The env file must be reachable through a directory bind mount, because the updater replaces it with an atomic rename.

### Run an upgrade

**Before you start:** the prerequisites in [Before you start: checklist](#before-you-start-checklist) at the bottom of this page — in particular a recent verified backup (with `PLANE_SECRETS_KEY`/`PLANE_SIGNING_SECRET` stored separately), a clean `/opt/openflare` checkout, and, **for rc upgrades only**, the deployment must be on a strict rc pin with the rc channel selected (`OPENFLARE_UPDATE_CHANNEL=rc` in the env file, or switch it in Settings as described in the caution at the top; on the default stable channel no rc target will ever be offered).

1. Open the console and go to **Settings**.
2. Choose **Check for updates**. The check queries the GitHub Container Registry anonymously.
3. Select the target version and type the exact version string to confirm.
4. Watch the job. The page shows the current step and its service impact, and keeps polling while the console restarts. You should see the job walk the steps (`preflight` → … → `verify`) and end as **SUCCEEDED**; afterwards, Settings shows the new version as current and `docker compose … ps` shows the release services healthy.

The check lists tags of every release image, keeps only tags in the deployment's channel vocabulary (strict `vX.Y.Z`, plus strict `vX.Y.Z-rc.N` in the rc channel) and intersects them across all images. A tag that is missing from any single image (a half-published release) is reported as incomplete and is never installed. Tag intersection alone is not sufficient evidence: before a candidate can be offered, the updater downloads that exact tag's signed `image-digests.txt`, requires it to parse strictly and to cover every image in its twelve-image assurance baseline (candidates are tested newest-first, so a broken newer publish hides nothing older). The target's registry presence and digest evidence are re-verified immediately before the job starts, and again after pulling — post-pull digests must match the release record or the job fails before any container is recreated.

### The steps of a job

| Step | What happens | Service impact |
|---|---|---|
| `preflight` | Validates the env file and config root, checks the git checkout is clean, fetches the target tag, detects active profiles, reads the target's `apps/updater/release-requirements.json` and checks every required key and file | None |
| `backup` | `pg_dump` of the plane database into the `updater-state` volume as `<job-id>-postgres.sql`, or `<job-id>-postgres.sql.age` (streamed through age) when `OPENFLARE_BACKUP_AGE_RECIPIENTS` is configured. Without recipients the job log warns that the dump is plaintext; `ofctl status` reports it too. Configure recipients with `sudo ofctl config set OPENFLARE_BACKUP_AGE_RECIPIENTS age1...` (see [Backups](/operations/backups/#configure-backup-encryption)) | None |
| `checkout` | Checks out the target release tag, so the compose file, templates and manifest move together | None |
| `env` | Atomically pins `OPENFLARE_IMAGE_TAG` and add-only generated secrets declared by the target release manifest. Existing assignments, including explicit empty opt-outs, plus all other keys, comments and secrets are preserved | None |
| `reconcile` | Runs the release's reconcile script (`scripts/all-in-one-reconcile.mjs`), then re-validates the requirements | None |
| `plan` | Computes the set of services to converge: base services plus optional services that are already active, never the updater itself | None |
| `pull` | Pulls only the OpenFlare release images and fails closed unless every pulled image's digest matches the target's signed `image-digests.txt`. Third-party images such as Postgres, Redis and Traefik are not upgraded | None |
| `control` | Recreates the plane alone and waits for it to be healthy | Management API only. Tenant traffic is unaffected |
| `edge` | Recreates `cell-router` alone and waits for it to be healthy; Traefik retries the dial meanwhile (`tenant-upgrade-hold`, 30s cap) | Tenant requests **held**, not failed, for seconds |
| `runtime` | Recreates the runtime chain (the `of-*` services and cell controller) and waits for them to be healthy; `cell-router` holds new requests until `of-host` listens again | Tenant window: new requests held, in-flight requests cut |
| `console` | Recreates the console and waits for it to be healthy | Management UI only |
| `verify` | Confirms the configured version | None |
| (after) | The updater refreshes itself through a detached helper container | Updater only |

Stage order is deliberate. If the new plane cannot boot, the runtime has not been touched, so a failure costs no tenant traffic. The tenant-facing window is a single stage whose images are already pulled. A long-running service that exits unexpectedly fails its stage immediately instead of waiting for the timeout.

:::note
Single-host all-in-one cannot replace the runtime with zero downtime. Plan upgrades as short maintenance windows. Upgrading the plane does not restart cells.
:::

### Fail-closed requirements

The updater refuses to start an update (and shows the reason in the console) when any of these hold:

- The deployment is not pinned to a readable release tag in its channel — a strict stable `vX.Y.Z`, or a strict `vX.Y.Z-rc.N` in the rc channel — or the target is on the other track (stable↔rc crossing is always refused; source builds, dev tags and `latest` fail).
- The registry is not the default `ghcr.io` release registry.
- The env file is missing, is a symlink, is inside the checkout, disagrees with its own `OPENFLARE_ENV_FILE` or `OPENFLARE_CONFIG_ROOT` values, or the config root is not mounted at the same absolute path.
- The target release manifest is missing or invalid, or an active required env key, file or secret is missing.
- The checkout has tracked local modifications, is not a git checkout, or the target tag cannot be fetched.
- Another job is active, or the newest job was interrupted and not yet acknowledged.
- The running release containers disagree about their version, or carry no readable tag in the active channel.
- The version you typed does not exactly match the target.

If preflight reports missing required configuration, do not edit files under `/opt/openflare`. Repair the named key or file under `/var/lib/openflare` (or rerun the installer's reconfigure path) and retry. A preflight failure made no changes.

### Rollback

If any stage after `checkout` fails, the updater performs exactly one automatic rollback:

1. Check out the previous release tag. This is the version that was actually running (observed from the containers), not the env pin.
2. Re-pin `OPENFLARE_IMAGE_TAG` to it.
3. Re-run the previous release's reconcile script and validation.
4. Converge back onto the previous images, which are still local.

The job ends as `FAILED` either way, and its log states whether the rollback finished (`rollback to vX.Y.Z requested`) or not (`ROLLBACK FAILED`).

There is no rollback loop. After one attempt the manual procedure below applies.

### Operator-triggered rollback

An already-completed upgrade can also be rolled back deliberately through the same job machinery: `POST /v1/rollback` on the updater (never published on a host port; `ofctl rollback` is the terminal front end, with `--dry-run` running the read-only `GET /v1/rollback` admission preview). Admission is narrow by design: the target must be the previous release recorded by the latest succeeded update job, the deployment must still be pinned to that job's target, `confirmTarget` must match exactly, no job may be active or unacknowledged-interrupted, and the plane schema must not have moved between the two tags — if `apps/plane/src/schema.sql` changed, the request fails with `ROLLBACK_REQUIRES_BACKUP` and points at the pre-upgrade dump (`.sql.age` when age recipients are configured) instead of guessing. Data is never restored automatically by a rollback.

:::caution
Plane schema changes are additive-only by project convention, which is what makes running the previous plane binary on an already-migrated database usually safe. The Postgres dump is a data recovery point, not a general downgrade tool. A release that breaks the additive convention says so in its release notes. Rolling back across such a release may require restoring the dump.
:::

### The version truth contract

`OPENFLARE_IMAGE_TAG` is a declaration of the desired version, not proof of what runs. The updater therefore keeps two notions apart:

- **Desired**: the pin in the env file.
- **Observed**: the image tags of the running release containers, read from the Docker daemon at preflight. Postgres, Redis, Traefik and the updater itself are excluded.

Consequences:

- The rollback point is always the observed version. If no release containers exist at all (for example a fresh disaster-recovery reinstall where the stack is not yet started), the pin is the only truth left and the log says so.
- Containers on mixed versions fail preflight with `OBSERVED_VERSION_MIXED`. Converge them manually first.
- A container image without a readable tag in the active channel (digest pin, image id, dev build, or the other track's tag) fails preflight with `OBSERVED_VERSION_UNREADABLE`.
- If the newest job was interrupted or failed and its target equals the current pin, the pin is ahead of what runs. Starting a different target then fails with `409 DESIRED_OBSERVED_VERSION_MISMATCH`. Retrying the same pinned target is allowed as a resume, once any interruption is acknowledged.

### Interrupted jobs

If the updater dies during a job (host reboot, daemon restart, container removal, out-of-memory), nothing can know whether the compose step finished. On the next start the updater marks the job `INTERRUPTED` and does not resume it.

An unacknowledged interrupted newest job blocks every new update with `409 INTERRUPTED_JOB_UNRESOLVED`. This is intentional: a second mutating update on top of a half-applied one is how installs become unrecoverable.

To resolve it:

1. Find which step the job reached, from its log in the console.
2. Verify that the checkout, the pin and the running containers tell one consistent story:

   ```bash
   git -C /opt/openflare describe --tags
   grep '^OPENFLARE_IMAGE_TAG=' /var/lib/openflare/.env
   docker compose --project-directory /opt/openflare \
     --env-file /var/lib/openflare/.env \
     -f /opt/openflare/docker-compose.all-in-one.yml ps
   ```

3. If the containers are mixed, converge everything onto one version first (`up -d` with the current pin, or restore the older checkout and pin).
4. Acknowledge the interruption. This asserts that you inspected and repaired the state, which the updater cannot verify:

   ```bash
   docker compose --project-directory /opt/openflare \
     --env-file /var/lib/openflare/.env \
     -f /opt/openflare/docker-compose.all-in-one.yml \
     exec updater node -e '
       const token = require("fs").readFileSync("/run/secrets/openflare_updater_token", "utf8").trim()
       const id = "<job-id>"
       fetch(`http://127.0.0.1:8790/v1/jobs/${id}/acknowledge-interrupted`, {
         method: "POST",
         headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
         body: JSON.stringify({ confirmJobId: id }),
       }).then(async (r) => console.log(r.status, await r.text()))
     '
   ```

The job keeps the `INTERRUPTED` status in history. Only its blocking effect is lifted. If the interruption happened after the pin moved to the target but before containers converged, the usual fix is to acknowledge and then retry the same target from the console.

### Updater self-refresh

After the job succeeds, the updater replaces itself using a detached one-shot helper container, because an updater cannot recreate the container it is running in. The helper writes a completion marker into `updater-state`. The next updater process reports the outcome as `updaterSelfRefresh` in its status:

| State | Meaning |
|---|---|
| `verified` | The recreate completed |
| `failed` | The helper ran but the recreate failed. The updater may still be the previous version |
| `start-failed` | The helper container never launched. The updater is still the previous version |
| `pending` | Inside the 10 minute completion window with no marker yet. Usually the handoff is just finishing |
| `missing` | The window passed with no marker. Treat the updater as unverified |

The core platform is fine in all of these cases. Recreating the updater by hand is safe and idempotent:

```bash
docker compose --project-directory /opt/openflare \
  --env-file /var/lib/openflare/.env \
  -f /opt/openflare/docker-compose.all-in-one.yml \
  up -d updater
```

## Manual upgrade

Use the manual path for prerelease installs, for installs without the updater, and when the updater refuses to run.

In the commands below, `<target>` is the exact release tag you are moving to — for example `v0.17.0` (or `v0.18.0-rc.1` for an rc train). Run every command from the install checkout (`cd /opt/openflare`) unless a step says otherwise.

1. Take a backup first, and store `PLANE_SECRETS_KEY`/`PLANE_SIGNING_SECRET` separately from it. See [Backups](/operations/backups/).
2. Fetch tags and read the target release notes (`CHANGELOG.md`) for breaking notes:

   ```bash
   cd /opt/openflare
   git fetch --tags
   git status --short   # must show no tracked modifications
   ```

3. Inspect the target's required configuration, and satisfy anything new under `/var/lib/openflare` (not inside the checkout):

   ```bash
   git show refs/tags/<target>:apps/updater/release-requirements.json
   ```

4. Check out the target, run its reconcile script if it has one, and pin the tag:

   ```bash
   git checkout --detach refs/tags/<target>
   node scripts/all-in-one-reconcile.mjs \
     --env-file /var/lib/openflare/.env \
     --config-root /var/lib/openflare \
     --target-version <target>
   ```

   Then make sure the env file contains exactly one `OPENFLARE_IMAGE_TAG=<target>` line.

5. Pull and converge:

   ```bash
   docker compose --project-directory /opt/openflare \
     --env-file /var/lib/openflare/.env \
     -f /opt/openflare/docker-compose.all-in-one.yml pull
   docker compose --project-directory /opt/openflare \
     --env-file /var/lib/openflare/.env \
     -f /opt/openflare/docker-compose.all-in-one.yml up -d
   ```

6. Replace the installed `ofctl` with the target release's verified asset. The manual path does not go through the updater, so it does not refresh the host CLI; after the pin moves, an old `ofctl` refuses normal management commands because its embedded release differs from the installation (only `status`, `doctor`, `upgrade` and `rollback` work across releases). Stable releases publish `ofctl`; rc releases publish no installer assets, so an rc target has no matching CLI asset. The destination is `OPENFLARE_OFCTL_PATH` in `/var/lib/openflare/.env` (default `/usr/local/bin/ofctl`):

   ```bash
   tag=<target>   # stable release tag
   base="https://github.com/becoolme/openflare-control/releases/download/$tag"
   ofctl_dest=$(sed -n 's/^OPENFLARE_OFCTL_PATH=//p' /var/lib/openflare/.env)
   ofctl_dest=${ofctl_dest:-/usr/local/bin/ofctl}
   work=$(mktemp -d)
   curl -fsSL "$base/ofctl" -o "$work/ofctl"
   curl -fsSL "$base/ofctl.sha256" -o "$work/ofctl.sha256"
   curl -fsSL "$base/ofctl.sigstore.json" -o "$work/ofctl.sigstore.json"
   (cd "$work" && sha256sum -c ofctl.sha256)
   cosign verify-blob --bundle "$work/ofctl.sigstore.json" \
     --certificate-identity https://github.com/becoolme/openflare-control/.github/workflows/release-images.yml@refs/heads/main \
     --certificate-oidc-issuer https://token.actions.githubusercontent.com \
     "$work/ofctl"
   sudo install -m 0755 "$work/ofctl" "$ofctl_dest"
   rm -rf "$work"
   sudo "$ofctl_dest" --version
   ```

   `--version` should print `<target>`. Use a `cosign` obtained independently of the bootstrap script: the sha256 check is only transport integrity, and the sigstore bundle proves the release workflow signed these bytes.

7. Verify: `docker compose … ps` should show every release service `healthy` on the new tag, the health endpoints in [Health and monitoring](/operations/health-monitoring/) should answer `{"ok":true}`, and the console's Settings page should report the new version. If any service is `unhealthy` or restarting, read its log (`docker compose … logs <service>`) before exposing traffic again.

The manual sequence is what the updater automates, minus the staged order. If you want the same minimal tenant impact, bring up the plane first (`up -d plane`), then the runtime services, then the console.

## Manual rollback

**Before you run this:** `<previous-version>` must be the exact tag that was running before the failed upgrade (check the job log or `git -C /opt/openflare describe --tags` history), you need a backup of the current state, and read the caution under [Rollback](#rollback) — if the failed release changed the plane schema non-additively, rolling the binary back alone is not enough and you may need to restore the pre-upgrade dump (below) as well. For example, `<previous-version>` might be `v0.16.0` when `v0.17.0` failed.

```bash
cd /opt/openflare
git checkout --detach refs/tags/<previous-version>
# set OPENFLARE_IMAGE_TAG=<previous-version> in /var/lib/openflare/.env
docker compose --project-directory /opt/openflare \
  --env-file /var/lib/openflare/.env \
  -f /opt/openflare/docker-compose.all-in-one.yml \
  up -d
```

You should see every service come back `healthy` on the previous tag (`docker compose … ps`, plus the health endpoints in [Health and monitoring](/operations/health-monitoring/)). If the failed release changed the database schema in a non-additive way, restore the Postgres dump into a consistent database of the matching version first or afterwards: the updater's dump is `<job-id>-postgres.sql` — or `<job-id>-postgres.sql.age` when age recipients are configured, which needs the age identity to decrypt — in the `updater-state` volume. See [Backups](/operations/backups/).

A manual rollback has the same stale-CLI consideration as a manual upgrade: if `<previous-version>` is a stable release, replace the installed `ofctl` with that tag's verified asset using the procedure in [step 6 under Manual upgrade](#manual-upgrade) (`tag=<previous-version>`), and confirm the installed `ofctl` reports `<previous-version>`. Without a matching CLI, only `status`, `doctor`, `upgrade` and `rollback` run across releases.

## Releases, prereleases and pinning

| Kind | Tag shape | Images published | Installer assets | Offered by the in-panel updater |
|---|---|---|---|---|
| Stable | `vX.Y.Z` | Yes (all thirteen) | `install.sh` (+sha256/sigstore), `ofctl` (+sha256/sigstore), `install` bootstrap (+sha256/sigstore), signed `image-digests.txt`, hash-pinned `openflare-compose.tar.gz`, `upgrade-fixture.json`, SBOMs | Yes (stable channel) |
| Prerelease (rc) | `vX.Y.Z-rc.N` | Yes (all thirteen) | No installer assets; signed `image-digests.txt`, hash-pinned `openflare-compose.tar.gz`, `upgrade-fixture.json` and SBOMs are published | Only to rc-track deployments, in the opt-in rc channel |

Prerelease trains exist to prove the supply chain and the installer on real infrastructure before a stable version. They are fully installable and, in the rc channel, upgradeable rc-to-rc in-panel; other prerelease shapes move manually. Pin to an exact tag with `OPENFLARE_IMAGE_TAG`. There is no moving `latest` tag. See [Release images](/reference/release-images/).

## Compatibility between the plane and cells

The control plane and cells talk over a versioned wire contract, which is why a release train is always upgraded as a whole. The cell images in a release are built from one pinned contract revision (`OPENFLARE_CONTRACT_REV`), and the control plane vendors the matching wire contract, so image contents match byte for byte. Never mix image tags from different releases. See [Compatibility](/reference/compatibility/).

Two behaviors reduce upgrade risk:

- Upgrading the plane does not restart cells. Cells keep serving the last accepted signed snapshot for up to 24 hours while the plane is down or being replaced, then fail closed.
- The plane applies its schema at boot (`src/schema.sql`) unless `PLANE_MIGRATE_ON_BOOT=0`. A revision fence prevents a restored plane database from re-signing a revision that a cell has already applied.

### Hostname migration gate

After an upgrade, hostname writes can fail with `503 OF_HOSTNAME_MIGRATION_REQUIRED`. This means a unique hostname index is missing or the data holds duplicate rows. Run the migration tool in dry-run mode first (it only reports; it changes nothing), read its report, resolve any duplicates it names, and only then apply. You should see the dry run print the duplicate/invalid rows it found (or a clean bill), and after `--apply` succeed, hostname writes succeed again — retry the write that originally failed to confirm.

```bash
docker compose --env-file /var/lib/openflare/.env -f docker-compose.all-in-one.yml \
  exec plane sh -c 'DATABASE_URL=$(cat /run/secrets/database_url) node dist/migrateHostnames.js'

docker compose --env-file /var/lib/openflare/.env -f docker-compose.all-in-one.yml \
  exec plane sh -c 'DATABASE_URL=$(cat /run/secrets/database_url) node dist/migrateHostnames.js --apply'
```

## Before you start: checklist

- A recent verified backup exists, and `PLANE_SECRETS_KEY` and `PLANE_SIGNING_SECRET` are stored separately. See [Backups](/operations/backups/).
- `git status` in `/opt/openflare` shows no tracked modifications.
- Enough free disk for the new images (the installer itself requires at least 10 GiB free).
- You have read the release notes and are ready for a short tenant interruption.

If an upgrade does not go as planned, see [Troubleshooting](/operations/troubleshooting/).
