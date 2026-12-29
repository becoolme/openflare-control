---
title: Backups and restore
description: What state an OpenFlare Docker install holds, how to back up and restore each piece, and which retention settings bound its growth.
---

An OpenFlare install keeps its state in a handful of Docker volumes plus files under the configuration root. This page lists each piece, what it contains, and concrete commands to back it up and restore it.

Terms used below: a **cell** is the runtime host that actually runs worker processes (in this Docker install, the `of-host`/`cell-controller` services); a **tenant** is one worker's isolated process on that cell; the **plane** is the control plane (the `plane` service) that stores teams, workers and publications and pushes signed **desired state** — the configuration snapshot a cell applies — to each cell.

:::caution
The supported system backup is the shipped `backup-runner` service (console **Backups** page, scheduled or manual, or `POST /api/v1/backups`), which produces one age-encrypted archive containing the Postgres dump, bundles, assets and installer state, restored with the shipped `scripts/restore.sh`. The manual `pg_dump`/volume-tar commands below cover cell-local volumes and disasters the archive cannot; treat them as fallback procedures and rehearse a restore on a scratch host before you depend on them.
:::

## What state exists

| State | Where it lives | Contains | Back up with |
|---|---|---|---|
| Control plane database | Volume `plane-db` (Postgres, database `of_plane`, user `of`) | Teams, workers, publications, versions, hostnames, variables, worker secret ciphertext, usage and reports | `pg_dump` |
| Worker bundles | Volume `plane-bundles` (`/data/bundles`, `PLANE_BUNDLE_DIR`) | Content-addressed, additive worker bundles | Volume archive |
| Static assets | Volume `plane-assets` (`/data/assets`, `PLANE_ASSET_DIR`) | Static-deploy assets | Volume archive |
| Bundles and assets in a bucket | Only with `PLANE_OBJECT_STORE=s3`: the configured bucket and prefix | The same bundles and assets, plus short-lived Browser Run artifacts, D1 transfer files and container uploads; the two volumes above stay empty | The object store's own tooling (versioning, replication or a sync). The system backup does not include it |
| ACME state | Volume `traefik-acme` (`/acme/acme.json`) | ACME account key and issued certificates | Volume archive. Never delete it |
| D1 data | Volume `cell-sql-data` | D1 SQLite databases and queue data served by `of-sql` | Stop the SQL services, then archive |
| KV data | Volume `kv-data` (Redis, append-only file) | Tenant KV namespaces | Stop Redis, then archive |
| R2 data | Volume `r2-data` (Silo, an S3-compatible store) | R2 buckets and objects | Stop Silo, then archive (or use an S3 mirror tool) |
| Durable Object and Workflow data | Volumes `cell-data` and `cell-cc-data` | Runtime and controller data for the cell | Stop the cell services, then archive |
| Cell configuration | Volume `cell-config` (`/etc/of`) | Rendered by `cell-init` at start | Regenerated. Archive only if you want an exact copy |
| Updater job state | Volume `updater-state` (`/state`) | Job history and pre-upgrade `<job-id>-postgres.sql` dumps (`.sql.age` when age recipients are configured) | Optional |
| System backup artifacts | Volume `backup-data` (`/backups`) | Age-encrypted system backup archives and `.sha256` sidecars written by `backup-runner` | The shipped system backup (offsite S3 copies are managed as destinations, not env vars) |
| Plane metrics / logs | Volumes `plane-metrics`, `plane-logs` | Derived plane metrics store and log store | `plane-metrics` is deliberately **not** part of backups — it rebuilds from fresh cell reports after a restore |
| Vectorize / edge state | Volumes `cell-vectorize-data`, `edge-secrets` | Vectorize index files; edge token material | Volume archive (cell-local state, see below) |
| Operator configuration | `/var/lib/openflare` | `.env` (mode `0640`, group `10002`), the `secrets/` directory, rendered Traefik config, `image-digests.txt` | File copy, preserving permissions |
| Secrets | `PLANE_SECRETS_KEY`, `PLANE_SIGNING_SECRET`, `PLANE_ADMIN_TOKEN`, `CONSOLE_AUTH_PASSWORD` and others | See [Security](/operations/security/) | Part of the configuration copy, and also store the first two separately |

The shipped system backup covers **control-plane state only** (database, bundles, assets, installer state). Cell-local state (D1, KV, R2, queues, Durable Objects, Vectorize) is excluded by design — after a system restore, worker configuration is re-published but cell-side data starts empty, so cover it with the volume procedures below or application-level persistence.

Compose project name is `openflare-all-in-one`, so Docker names the volumes `openflare-all-in-one_<volume>` (for example `openflare-all-in-one_plane-db`). Confirm on your host:

```bash
docker volume ls --filter name=openflare-all-in-one_
```

Throughout this page, run Compose from the checkout with the env file:

```bash
cd /opt/openflare
export DC="docker compose --env-file /var/lib/openflare/.env -f docker-compose.all-in-one.yml"
```

## Back up the secrets first

The database contains worker secrets only as ciphertext. Without the encryption key the ciphertext is useless, and the key is not in the database.

- `PLANE_SECRETS_KEY` encrypts worker secrets, Secrets Store values, Hyperdrive passwords and Postgres tenant tokens. If you lose it you must re-enter every secret. Changing it makes stored secrets unreadable.
- `PLANE_SIGNING_SECRET` derives the Ed25519 key that signs publications. If you lose it you must establish trust in a new key on every cell.

Store both in your password manager or secrets vault, separately from the database backup. Also back up the whole configuration root, because it holds the env file and the file-backed secrets:

```bash
sudo tar --numeric-owner -czpf openflare-config-$(date +%F).tar.gz -C / var/lib/openflare
sudo chmod 600 openflare-config-*.tar.gz
ls -l openflare-config-*.tar.gz   # you should see the new archive listed, mode -rw------- after the chmod
```

Treat this archive like a credential store. It contains the master secrets and the Cloudflare API tokens.

## Configure backup encryption

Generate an age key pair somewhere safe. The private identity must stay off
the backup host; only the public recipient goes into the installation:

```bash
age-keygen -o openflare-backup.agekey
# The output lines start with:
#   Public key: age1...
```

Configure one or more comma-separated public recipients (`age1...` or, for
system backups only, an `ssh-ed25519`/`ssh-rsa` public key). The installer
route persists the value in `.env`, re-renders the stack and recreates the
services:

```bash
sudo ofctl config set OPENFLARE_BACKUP_AGE_RECIPIENTS age1...
# or on the installer path:
sudo ./scripts/install.sh --reconfigure --backup-age-recipients age1...
```

You can also edit `OPENFLARE_BACKUP_AGE_RECIPIENTS` directly in the env file
and recreate `plane` and `backup-runner` with `docker compose ... up -d`; the
updater reads the env file for each job. After that, `ofctl status` reports
`backups: encrypted`, new system backup archives are sealed to the
recipients, and pre-upgrade Postgres dumps are written as
`<job-id>-postgres.sql.age`. An age identity (`AGE-SECRET-KEY-...`) is refused
in the env file and in `--backup-age-recipients`.

Without recipients, pre-upgrade dumps are written in plaintext (mode `0600`)
and both the update job and `ofctl status` warn about it. `backup-runner`
refuses to write a plaintext system backup at all; `OPENFLARE_BACKUP_ALLOW_PLAINTEXT=1`
is only a deliberate, risk-accepted opt-out for those archives and does not
make the pre-upgrade dump encrypted.

## Postgres

### Back up

```bash
$DC exec -T postgres pg_dump -U of -d of_plane | gzip > plane-$(date +%F-%H%M).sql.gz
```

This takes a consistent dump while the plane keeps running. The plane state is small. Protect the file, because it holds worker secret ciphertext. You should see a non-empty new `plane-*.sql.gz` file afterwards — check with `ls -lh plane-*.sql.gz`; an empty file means `pg_dump` failed (check `$DC logs postgres`).

### Restore

:::caution[Before you drop the database — read this first]
Step 2 below **destroys the current plane database**. Before running it, confirm all three: (1) you have the dump file you intend to load, from the **same OpenFlare release** that will run against it (a dump from a different release train can carry a schema the plane does not expect); (2) the `PLANE_SECRETS_KEY` in the env file is the key the dump was taken under, or every stored secret becomes unreadable; and (3) you have a second copy of the dump somewhere other than this host.
:::

Restore into an empty database of a matching OpenFlare version, as follows:

```bash
# 1. Stop the services that use the database
$DC stop plane console

# 2. Recreate an empty database
$DC exec -T postgres psql -U of -d postgres -c 'DROP DATABASE IF EXISTS of_plane;'
$DC exec -T postgres psql -U of -d postgres -c 'CREATE DATABASE of_plane;'

# 3. Load the dump
gunzip -c plane-2026-12-02-0300.sql.gz | $DC exec -T postgres psql -U of -d of_plane

# 4. Start the plane again
$DC up -d plane console
```

After a restore, the plane's revision fence stops the restored database from re-signing a revision that a cell has already applied, so cells that are ahead of the backup are never forced backwards. Publish a new revision from the console to bring everything forward.

If you use the in-panel updater, every upgrade also writes a Postgres dump into the `updater-state` volume: `<job-id>-postgres.sql` in plaintext, or `<job-id>-postgres.sql.age` (streamed through age, mode 0600) when `OPENFLARE_BACKUP_AGE_RECIPIENTS` is configured. When recipients are not configured, the updater job log and `ofctl status` both warn that the pre-upgrade dump is unencrypted; configure recipients as described in [Configure backup encryption](#configure-backup-encryption) before relying on the dump. To copy one out:

```bash
docker run --rm -v openflare-all-in-one_updater-state:/state -v "$PWD":/out alpine \
  sh -c 'ls -1 /state/*-postgres.sql* && cp /state/*-postgres.sql* /out/'
```

:::caution[Age recipients are required — check this before you need the dump]
The shipped `backup-runner` fails every system backup job before writing anything unless `OPENFLARE_BACKUP_AGE_RECIPIENTS` holds at least one age recipient (`age1…` or an SSH public key); a plaintext archive contains `PLANE_SECRETS_KEY`, so it is never written silently. The only opt-out is the explicit `OPENFLARE_BACKUP_ALLOW_PLAINTEXT=1`, for a deliberate, risk-accepted migration — do not leave it set in production. Keep the matching age identity off this host, and know where it is before an upgrade writes an encrypted dump.
:::

For the encrypted form you need that age **identity** (private key) file before you can restore it — decrypt first, then load: `age -d -i <identity-file> <job-id>-postgres.sql.age | $DC exec -T postgres psql -U of -d of_plane`, where `<identity-file>` is your offline age key and `<job-id>` is the upgrade job that wrote the dump (same-version database only). Treat that dump as a safety point taken just before an upgrade, not as your regular backup.

## Pre-upgrade orphaned KV/R2 bytes

Releases before asynchronous KV/R2 deletion removed the catalog row first, so an upgraded installation can contain bytes that no management API resource represents. To clean those pre-fix orphans, first establish the exact owning team and physical storage id from a database backup or runtime evidence, then confirm that the current database has no catalog row, version binding, or pending `STORAGE_PURGE` for that id; never infer the prefix from a mutable KV title or bucket display name. Quiesce writers (or stop the cell) and use the storage backend's own tooling to delete only the exact physical scope: KV keys under `of:kv:<team>:<physical-namespace>:` together with that namespace's `of:kx`/`of:ke` indexes, or cell-local R2 objects under `of/<team>/<physical-bucket>/` in the S3-compatible layout (the equivalent `<tenant>/<bucket>/` directory in the filesystem backend). Remote `ofp-` proxy prefixes are customer-owned and are never purge targets. If the exact physical identity cannot be proven, leave the bytes in place and investigate from a backup rather than deleting a broader prefix.

## Volumes

### Generic archive and restore

For volumes that hold plain files (`plane-bundles`, `plane-assets`, `traefik-acme`), you can archive while the stack is running. Bundles are content-addressed and additive, so a copy that misses the newest files is still internally consistent.

```bash
# Archive
docker run --rm -v openflare-all-in-one_plane-bundles:/data:ro -v "$PWD":/backup alpine \
  tar -czpf /backup/plane-bundles-$(date +%F).tar.gz -C /data .

# Restore into an empty volume
docker run --rm -v openflare-all-in-one_plane-bundles:/data -v "$PWD":/backup alpine \
  sh -c 'cd /data && tar -xzpf /backup/plane-bundles-2026-12-02.tar.gz'
```

Substitute the volume name and archive name for `plane-assets`, `traefik-acme` and the others. For example, for static assets: replace `openflare-all-in-one_plane-bundles` with `openflare-all-in-one_plane-assets` and `plane-bundles-$(date +%F).tar.gz` with `plane-assets-$(date +%F).tar.gz` in both commands. You should see a non-empty `.tar.gz` in `$PWD` after archiving; list it with `ls -lh *.tar.gz`.

### ACME state

The `traefik-acme` volume holds the ACME account and the issued certificates. Back it up and do not delete it. Deleting it forces new issuance and can run into certificate authority rate limits. If you must restore onto a fresh host, restore this volume before the first start so Traefik reuses the existing certificates. Certificates can always be reissued through DNS-01 as long as your Cloudflare tokens still work. See [TLS certificates](/docker/tls-certificates/).

### D1, KV, R2 and cell data

These stores are live databases or object stores. To get a consistent copy, stop the service that writes them, archive the volume, then start it again.

| Data | Services to stop | Volume |
|---|---|---|
| D1 (SQLite) | `of-sql`, `of-sql-follower` | `cell-sql-data` |
| KV (Redis) | `redis` | `kv-data` |
| R2 (Silo) | `silo` | `r2-data` |
| Durable Objects, Workflows and controller state | `of-host`, `cell-controller`, `of-provider` | `cell-data`, `cell-cc-data` |

Example for D1:

```bash
$DC stop of-sql of-sql-follower
docker run --rm -v openflare-all-in-one_cell-sql-data:/data:ro -v "$PWD":/backup alpine \
  tar -czpf /backup/cell-sql-data-$(date +%F).tar.gz -C /data .
$DC up -d of-sql of-sql-follower
```

:::caution
Stopping a data service interrupts every tenant worker that uses that binding for the duration of the archive. Schedule it in a maintenance window.
:::

Redis runs with the append-only file enabled and snapshotting disabled. The password for Redis is `REDIS_PASSWORD` in the env file. For the Silo object store, the root credentials are `OF_R2_ACCESS_KEY` and `OF_R2_SECRET_KEY`, which you must also keep in the configuration backup.

To restore any of these, stop the same services, restore the archive into the (emptied) volume as shown above, and start the services again.

### Full restore onto a new host

For a shipped system backup archive, prefer the supported one-command path, which verifies the archive against the independently supplied digest before decrypting or extracting anything.

**Before you run it** — have all of these ready, because the script is destructive (it replaces the installer state under the config root, though it refuses a non-empty one):

1. A complete release checkout on this host (you run `./scripts/restore.sh` from it; the Compose files always come from this checkout, never from the archive).
2. An **empty** config root (`/var/lib/openflare` must not already hold an install).
3. For an encrypted archive: the age **identity** file matching the recipient the backup was sealed to, kept off the backup host (for example `./openflare-backup.agekey`).
4. The archive's `artifactSha256` copied from the console **Backups** page or the backups API — not the `.sha256` sidecar sitting next to the archive, which only detects corruption in the same trust domain.

```bash
sudo ./scripts/restore.sh /path/to/openflare-backup-....tar.gz.age \
  --sha256 <artifactSha256-from-console-or-API> --identity ./openflare-backup.agekey
```

`restore.sh` runs from a complete release checkout on the fresh host: it unpacks the archive, restores the installer state, starts only Postgres, loads the dump with `pg_restore`, rebuilds the bundle/asset volumes and starts the full stack. Plaintext (pre-age) archives restore the same way without `--identity`, with a warning. You should see the script progress through unpack → Postgres → `pg_restore` → volume rebuild → full stack start and finish without a `die`/`ERROR` line; then sign in to the console (the restored credentials are the ones in the archive) and trigger one manual backup to prove the restored install works end to end.

The manual sequence below is the fallback (for example when only a `pg_dump` and volume archives survived):

1. Install Docker and restore `/var/lib/openflare` from your configuration archive, preserving ownership and modes (the `secrets/` files are mode `0640` with state group `10002`, and the database URL is owned by uid 1000); `storage-init` re-normalizes them on the next `compose up`.
2. Check out the same release tag in `/opt/openflare` and keep `OPENFLARE_IMAGE_TAG` pinned to it.
3. Create the volumes by running `$DC create`, or restore the archives into volumes you create with `docker volume create`. Restore `traefik-acme` early.
4. Start only Postgres (`$DC up -d postgres`), then restore the dump as described above.
5. Start the rest (`$DC up -d`).
6. Verify with [Health and monitoring](/operations/health-monitoring/), then publish a new revision from the console if any cell reports an older one.

## Retention: bounding growth

The control plane prunes old operational data on a timer. These are the defaults, set as environment variables on the plane through the env file:

| Env | Default | What it prunes |
|---|---|---|
| `PLANE_LOG_RETENTION_DAYS` | 7 | Ingested worker logs |
| `PLANE_OPS_RETENTION_DAYS` | 30 | Terminal D1 and cell operations. Unexpired pending operations are never deleted. Expired pending ones are reclaimed after a one-day grace |
| `PLANE_METRICS_RETENTION_DAYS` | — (deprecated, ignored) | No effect. Metrics live in the SQLite store (`PLANE_METRICS_DIR`); tune `PLANE_METRICS_<BUCKET>_{RAW_HOURS,5M_DAYS,1H_DAYS,MAX_SERIES}` instead |
| `PLANE_ASSET_RETENTION_DAYS` | 7 | Unreferenced asset manifests and objects |
| `PLANE_PUBLICATION_KEEP` | 20 | Terminal-acknowledged publications kept per cell |
| `PLANE_RETENTION_SWEEP_MS` | 3600000 (1 hour) | Sweep interval (first pass runs 30s after boot). `0` disables the sweep |

To confirm a value took effect, check the plane's boot log line (`retention: logs=… ops=… publications=…`): the `docker compose … logs plane` output at startup prints the effective retention numbers.

Retention keeps what you could still need to roll back. A bundle is retained while any retained publication references it, so a cell can always fetch the bundle for a publication it may still be asked to apply. Asset retention is version-safe in the same way.

You can also trigger a prune on demand with `POST /api/v1/maintenance/prune` (see [Management API](/guides/management-api/)). The plane source tree also has a standalone maintenance entry point (`src/maintain.ts`, accepting `--keep`, `--log-days` and `--ops-days`; `--metrics-days` is deprecated and ignored) for cron-driven setups. The built-in sweep is normally all you need.

## A sensible schedule

| Item | Frequency |
|---|---|
| System backup (`backup-runner`) | Daily (default schedule 24h), kept off the host; manual `pg_dump` as fallback |
| Configuration root archive and the two master secrets | After every change to configuration or secrets |
| `plane-bundles`, `plane-assets` | Daily |
| `traefik-acme` | Weekly, and before any host migration |
| D1, KV, R2 | According to how much tenant data matters to you, in a maintenance window |
| Restore drill | Quarterly |

See the [Production checklist](/operations/production-checklist/) for the go-live items that depend on backups.
