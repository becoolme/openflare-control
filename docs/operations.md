# Operations

## Health

`GET /healthz` is unauthenticated. Alongside `ok`, it exposes the embedded
log and metrics ingest writer state under `ingestWriters` and the log
read/delete worker state under `ingestReaders.logs`, with pending/active
queue depth, crash count and rejected-overflow count so a stuck, restarting or
overloaded worker is visible without access to plane internals.
`diagnostics.gitRunnerAuth` exposes only sanitized git-runner authentication
state: whether the scoped token is configured, whether the deprecated
`ADMIN_FALLBACK` path is active, its removal version and an operator warning.
It never includes either credential. `disk` reports live usage of the root
filesystem and the plane data volume (`PLANE_METRICS_DIR`), each with
total/free/used bytes, `usedRatio` and a `level` (`ok`, `warning` above 85%,
`critical` above 95%), plus the active thresholds and an overall `status`
(`unknown` when statfs is unavailable). The same thresholds drive the built-in
`disk_full` warning and `disk_critical` critical metric alerts; the alert
banner shows both, and crossings emit global `host.disk` notifications. When
the optional Prometheus exporter is
enabled, the same writer state is exported as
`openflare_ingest_writer_*` gauges and the reader state as separate
`openflare_ingest_reader_*` gauges. Each writer keeps at most 16 ingest write
requests in flight or queued; overload fails the ingest with a retryable
`OF_RESOURCE_BUSY` 503 rather than buffering unbounded report payloads. The log
reader keeps at most 32 reads or deletes queued; overflow fails the request
with the same retryable `OF_RESOURCE_BUSY` 503. Everything under
`/api/internal/clusters/<cellId>/*` requires `Authorization: Bearer
<cell-token>` — a per-cell credential issued (and rotated) by the admin-only
`POST /api/v1/cells/:cellId/token` endpoint; only the sha256 is stored.
Answers carry `Cache-Control: no-store`.

The plane is not on the tenant request path. If it is down, cells keep serving
their last accepted snapshot until it expires (1 h by default, see
[Snapshot lifetime](#snapshot-lifetime)), then fail closed (they refuse new
work rather than serving an unverified document).

## Correlation and error export

Every management request receives a plane-owned `x-request-id` (24 lowercase
hex characters). A well-formed inbound `x-request-id` is kept only as
`parentRequestId` in structured logs and audit details; clients cannot choose
or collide with the plane's own id. Timer-based background work (retention,
publication renewal, metrics maintenance, notification delivery and the job
sweeper) starts each unit of work with a fresh id and its job name.

API error responses carry a stable top-level `errorId` (`err_` plus 24
lowercase hex characters). The console displays that id with the error, and
the same id appears in the plane's JSON error log. Unknown server faults keep
their details out of the API response; quote the `errorId` when investigating
them.

Error export is offline by default. Set `PLANE_ERROR_EXPORT_URL` to an
absolute `http`/`https` ingestion URL to POST redacted structured error
reports. The URL must not embed credentials or a fragment; put sink
credentials in the ingestion endpoint configuration or use a local forwarder.
Request handling only appends to a bounded in-memory queue (default 100,
`PLANE_ERROR_EXPORT_QUEUE_MAX`, maximum 10000); one background drain POSTs
with `PLANE_ERROR_EXPORT_TIMEOUT_MS` (default 5000, maximum 30000). When the
queue is full the new report is dropped and the host-metric series
`plane_error_export_overflow_total` increases, so export pressure is visible
without blocking or unbounding the request path.

### Growth and background-job metrics

The plane samples its own append-only tables and every scheduled job into the
`host` metrics bucket with `cell="plane"` and `node="plane"`:

- `plane_table_rows` and `plane_table_bytes` carry a bounded `table` label
  (logs, ops, traffic minutes, meter batches, publications, webhook
  deliveries, and the other growth-prone tables). Row counts are the stats
  collector's estimate; relation bytes are exact. Sampling runs every five
  minutes and is disabled with `PLANE_TABLE_GROWTH_MS=0`.
- `plane_job_duration_seconds_sum`, `_count` and cumulative `_bucket` series
  carry a `job` label. `plane_job_skipped_total` with `outcome="skipped_overlap"`
  increments when a timer tick fires while the same job is still running (the
  tick is skipped), which is the signal that a pass no longer fits its
  interval.

`GET /api/v1/metrics/host` returns these series alongside CPU, memory, load and
disk usage and the machine's capacity (`cpu_count`, `mem_total_bytes`, and
`disk_total_bytes` per mount; a host that never reported one simply has no such
series), so a table that only grows or a job whose duration climbs toward
its cadence is visible before it turns into an incident. Operator API keys
with `observability:read` may read it; members and worker tokens cannot.

### Post-install doctor (Docker all-in-one)

The release CLI has a read-only health report for a one-click install:

```sh
sudo ofctl doctor        # read-only; exits 1 on FAIL
sudo ofctl doctor --config-root /srv/openflare   # non-default layout
```

The historical `install.sh doctor` form still works through the compatibility
shim. It reads the authoritative env file (`<config-root>/.env`, or
`--env-file`) and prints one line per finding, `PASS`, `WARN` or `FAIL`. Every
`WARN` and `FAIL` line is followed by a `->` remediation hint. The command
exits `1` when any check fails and `0` otherwise (warnings alone keep `0`), so
it can gate a cron job or a monitoring probe. With `--repair-updater` or
`--reconfigure` it is a usage error (exit 64).

| Check            | What it verifies                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `config`         | The env file is readable and is a one-click env file.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `containers`     | Every expected compose service exists and is running. `(unhealthy)`, `restarting` and `exited` fail; `(health: starting)` warns. `git-runner`, `updater` and the `builds`-profile services (`build-registry`, `build-registry-upstream`, `build-runner`) are expected only when their profile is on; `cell-init`/`silo-init` may be `Exited (0)`.                                                                                                                                                                                                                         |
| `cell-render`    | The rendered `of-host.toml` in the `cell-config` volume matches the running topology: its trusted proxy CIDRs pin the live cell-router IPv4 address as `/32`, trust the live Traefik IPv4 address, exactly retain the compose-resolved `OF_TRUSTED_CIDR` entries, and contain no other entries; `cellId` matches compose-resolved `OF_CELL_ID`; and `listenAddr` matches the base endpoint or the `OF_CONTAINERS_HOST_ADDR:OF_CONTAINERS_HOST_PORT` endpoint when Containers are enabled. Drift fails with the remedy to re-run cell-init with the container environment. |
| `render-mtime`   | None of the four rendered cell configs is older than its template in the deployment checkout. A newer template means the checkout moved forward without a cell-init re-render.                                                                                                                                                                                                                                                                                                                                                                                            |
| `standalone-tcp` | With Standalone containers on, reports the public TCP address and host port range, or warns when it is off with the `install.sh --reconfigure --standalone-public-tcp-address <address>` command that enables it. An explicit `off` opt-out passes. The line reminds the operator to allow the TCP range in the host firewall / cloud security group.                                                                                                                                                                                                                     |
| `memory`         | `MemTotal` below 1 GiB or `MemAvailable` below 256 MiB fails; below 2 GiB total warns.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `disk`           | Free space under the config root, install dir and Docker root: below 2 GiB fails; over 85% used or below 10 GiB warns.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `reclaimable`    | Informational list of the largest reclaimable host items, sorted largest first: old OpenFlare release images no container uses, journald storage, and orphaned snapshot/backup staging directories.                                                                                                                                                                                                                                                                                                                                                                       |
| `release-images` | Read-only dry-run listing of first-party release images older than the installed release that the next upgrade would prune, with the total image bytes; informational only. Reports the opt-out `ofctl upgrade --keep-images`.                                                                                                                                                                                                                                                                                                                                            |
| `clock`          | Skew against the `Date` header of `https://github.com/`: over 300 s fails (the installer preflight bound), over 30 s warns.                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `dns`            | Console, API and webhook hosts and a fixed probe name under the worker wildcard (`openflare-doctor-probe.<worker base>`) resolve to this host: `OPENFLARE_PUBLIC_IPV4` in `dns-only` mode, the Cloudflare ranges in `OPENFLARE_TRAEFIK_TRUSTED_IPS` in `proxied` mode, either in `mixed`. Any other answer fails.                                                                                                                                                                                                                                                         |
| `tls`            | The certificate Traefik serves on `127.0.0.1:443` for each of those names verifies for the name, and does not expire within 14 days. Traefik renews 30 days ahead, so 14 days left means renewal has failed for two weeks.                                                                                                                                                                                                                                                                                                                                                |
| `edge-cell`      | An HTTPS request for the wildcard probe name through the local edge reaches the cell. A `cell-router:` 5xx body (router cannot reach the cell) or a bare Traefik 5xx (edge cannot reach cell-router) fails.                                                                                                                                                                                                                                                                                                                                                               |
| `plane-api`      | The loopback admin API answers with `PLANE_ADMIN_TOKEN`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `cell-plane`     | The newest publication of `OF_CELL_ID` (system renewals included, so it doubles as a heartbeat) is `ACKED`/`APPLIED`. `PENDING` for more than 10 minutes or `EXPIRED` fails; `PARTIAL`/`REJECTED` warns.                                                                                                                                                                                                                                                                                                                                                                  |
| `runner-plane`   | `backup-runner` (and `git-runner` with `gitdeploy`, `build-runner` with `builds`) reach `http://plane:8787/healthz` from inside their containers.                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `backup-jobs`    | The newest backup job is not `pending` for more than 30 minutes (runner not claiming jobs) and not `failed`; the last successful backup is younger than twice `OPENFLARE_BACKUP_SCHEDULE_HOURS`.                                                                                                                                                                                                                                                                                                                                                                          |
| `backup-dest`    | `/backups` is writable inside `backup-runner`; `OPENFLARE_BACKUP_AGE_RECIPIENTS` is set (or `OPENFLARE_BACKUP_ALLOW_PLAINTEXT=1` explicitly accepts unencrypted artifacts); every enabled offsite destination's newest upload report is `done`.                                                                                                                                                                                                                                                                                                                           |
| `builds`         | With the `builds` profile on: `PLANE_BUILD_REGISTRY_HOST` is a hostname with an optional `:port` (with a port, `PLANE_BUILD_REGISTRY_HOSTNAME` must name the bare host), `PLANE_IMAGE_BUILDS=1`, the runner-token/credential-secret/TLS source files are non-empty, and the team quota is a byte count (plain HTTP warns). With the profile off this passes trivially. See [First-party build registry](#first-party-build-registry-builds-profile).                                                                                                                      |
| `builds-runtime` | With the `builds` profile on: `BUILD_RUNNER_RUNTIME` is `runsc`, `auto` or `runc`; `shared` trust mode requires `runsc` and fails closed when dockerd lacks gVisor; single-owner without gVisor warns that builds fall back to `runc`.                                                                                                                                                                                                                                                                                                                                    |

Doctor is read-only. It takes no install lock, writes nothing, never creates
plane resources and never starts, stops or recreates a container. It does not
hold destination credentials and does not test them itself: the evidence that
a destination is writable is the backup-runner's newest upload report. A
destination with no upload yet warns until a manual backup runs. Every env
value whose key names a secret (`*TOKEN*`, `*PASSWORD*`, `*SECRET*`,
`*_KEY`, …) is registered for redaction before the first line is printed, and
the report never shows destination endpoints or access keys.

The installer also writes `/etc/systemd/journald.conf.d/60-openflare.conf`
with `[Journal]` and `SystemMaxUse=1G` so an unbounded journal cannot fill the
host root disk. Existing installs receive the same drop-in on upgrade through
the root `storage-init` one-shot; a custom file at that path is replaced only
when its bytes differ. journald reads drop-ins only when it starts: the installer
also trims the existing journal to 1G right away (`journalctl --vacuum-size`),
while on upgrades the cap applies at the next journald restart or reboot.
Run `sudo journalctl --vacuum-size=1G` to reclaim the space sooner.

DNS checks need `dig` (package `dnsutils`) or `getent`; without either they
warn. Memory is read from `/proc/meminfo`, so the memory check warns on
non-Linux hosts.

The DNS check is post-install evidence, not a remediation path. It assumes the
management DNS required by the one-click installer already exists: operator-created
exact records for the console host, the API host when configured, and the webhook
host when gitdeploy is enabled, or deliberate worker-wildcard coverage for a
first-level management name. In a proxied deployment those management records
must be `proxied=true`; doctor reports the resulting DNS/TLS state but never
creates records or changes Cloudflare proxy/SSL settings.

## Operator CLI (ofctl)

`ofctl` is the operator entry point for a self-hosted Docker all-in-one
installation. It ships from this repository under the same release tag as the
images and runs as root on the server it manages. `of` remains the developer
CLI and is not involved.

```sh
# release bootstrap: resolves the tag, verifies ofctl's sha256, installs it
# to /usr/local/bin/ofctl and runs `ofctl install`
curl -fsSL https://github.com/becoolme/openflare-control/releases/latest/download/install | sudo -E sh

# install directly from a verified release asset
sudo -E ofctl install --non-interactive \
  --release-tag vX.Y.Z --base-domain example.com --acme-email admin@example.com

# replay the non-secret answers saved from an earlier install
sudo -E ofctl install --non-interactive --config answers.env
```

Run the bootstrap through `sudo -E`: the bootstrap must be root to write
`/usr/local/bin/ofctl` and `ofctl install` requires root, and `-E` preserves
exported variables such as the Cloudflare API tokens. The bootstrap installs
`ofctl` to `/usr/local/bin/ofctl` by default; set
`OPENFLARE_OFCTL_INSTALL_DIR` (exported so `sudo -E` keeps it) to install to
another directory.

The one-liner is trust-on-first-use (TOFU): the bootstrap script executes
over TLS to GitHub before any signature check can run - the verification
logic is part of the payload it executes - and `latest` moves as new
releases publish. Once running, the bootstrap verifies the downloaded
`ofctl` before installing it: the published sha256 must match and the
sigstore bundle must verify with a sha256-pin-verified cosign under the
exact release-workflow certificate identity
(`https://github.com/becoolme/openflare-control/.github/workflows/release-images.yml@refs/heads/main`,
issuer `https://token.actions.githubusercontent.com`). The verified
alternative pins a tag, downloads the bootstrap with its checksum and
signature assets, verifies both with a locally trusted `cosign`, and only
then runs it:

```sh
tag=vX.Y.Z
base="https://github.com/becoolme/openflare-control/releases/download/$tag"
curl -fsSLO "$base/install" "$base/install.sha256" "$base/install.sigstore.json"
sha256sum -c install.sha256
cosign verify-blob --bundle install.sigstore.json \
  --certificate-identity https://github.com/becoolme/openflare-control/.github/workflows/release-images.yml@refs/heads/main \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  install
OPENFLARE_VERSION=$tag sudo -E sh install
```

The sha256 asset is a transport/TOFU integrity check (it proves the bytes
match the published checksum); the sigstore check is the authenticity
proof. Both must pass before `sh install` runs.

Bootstrap trust-root environment invariants mirror the installer and
updater validation, because a `curl | sh` run inherits its wrapper's
environment:

- `OPENFLARE_RELEASE_REPO` is accepted only with the canonical value
  `becoolme/openflare-control`. Any other repository is refused before any
  download, instead of deriving the sigstore identity from itself and
  re-trusting a fork's signer while the checks still pass. A deliberate
  mirror operator sets `OPENFLARE_ALLOW_MIRROR_RELEASE_REPO=1` explicitly;
  only then does the identity follow the mirror repository.
- `OPENFLARE_COSIGN_SHA256` (64 lowercase hex characters) is valid only
  together with `OPENFLARE_COSIGN_URL` or `OPENFLARE_COSIGN_BIN`; a
  standalone value is refused instead of re-pinning the verifier for the
  default cosign download URL.
- `OPENFLARE_COSIGN_URL` and `OPENFLARE_COSIGN_BIN` are mutually exclusive.

These refusals apply even under `OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS=1`,
exactly as in the installer. See [image pinning](image-pinning.md#escape-hatch-and-air-gap-operation)
for the mirror/air-gap modes.

| Command                                            | Behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ofctl install`                                    | The existing install flow. Interactive prompts by default, `--non-interactive` with flags/env, and `--config FILE` for non-secret answers. Secrets are refused in answer files and on argv.                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `ofctl status [--json]`                            | Read-only release tag, installation id, service state/health, updater state, backup encryption status (warns when `OPENFLARE_BACKUP_AGE_RECIPIENTS` has no valid public recipient) and locally readable certificate expiry. Never takes the install lock.                                                                                                                                                                                                                                                                                                                                                                                                        |
| `ofctl doctor`                                     | The installer's read-only health report; exits 1 on FAIL.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `ofctl start / stop / restart [s]`                 | Compose with the installation's own config root, env file, profiles and overlay order, the same resolution the updater uses.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `ofctl logs [s] [-f] [--since T]`                  | The same resolution, read-only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `ofctl upgrade`                                    | Delegates to the updater's own job and lock: no second upgrade implementation. Streams progress and exits non-zero on failure, and reports bytes reclaimed by post-upgrade release image pruning. Supports `--to TAG`, `--channel stable`, `--channel rc`, `--enable-updater` and `--keep-images` (skip pruning old release images).                                                                                                                                                                                                                                                                                                                             |
| `ofctl rollback [--to TAG]`                        | Delegates to the updater's operator-triggered rollback job. Reads its read-only admission preview, starts and streams the job, and exits non-zero on refusal or failure. `--to` must equal the recorded previous release; `--dry-run` runs the same preview.                                                                                                                                                                                                                                                                                                                                                                                                     |
| `ofctl ext list / install / upgrade / remove`      | Drives the updater's extension lifecycle jobs. `ext list` merges updater install records (image digest, installed version) with plane registration status (health, last seen, identity key id) and shows installed-but-unregistered and registered-but-uninstalled states; `--json` returns the merged shape. `install` requires a digest-pinned image and explicit scopes, renders the hardened Compose service override and waits for healthy registration; `remove` deregisters the extension on the plane and revokes its credentials; `--purge` also deletes the extension's directory. Registry credentials are read from stdin, never command-line flags. |
| `ofctl repair-updater`                             | The installer's `--repair-updater` path.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `ofctl config get KEY`                             | Prints one non-secret configuration value from the authoritative env file. Secret keys are refused. `--json` prints `{"key":…,"value":…}`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `ofctl config set KEY VALUE`                       | Changes one non-secret value through the installer's `--reconfigure` path, then reconciles the stack. Secrets, the release pin and installation layout keys are refused.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `ofctl config keys`                                | Lists the keys `config set` accepts.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `ofctl ext config set ID KEY --file PATH`          | Stores `PATH` as one opaque extension configuration value through the plane owner/admin API, at most 64 KiB. Uses the current optimistic revision, preserves binary bytes exactly, reports the stored SHA-256 digest and accepts `--content-type TYPE` (default `application/octet-stream`).                                                                                                                                                                                                                                                                                                                                                                     |
| `ofctl backup [--output DIR]`                      | Enqueues the existing backup-runner manual job through the plane API, streams its state, verifies the artifact sha256 and copies the artifact plus a fresh `.sha256` sidecar to `DIR` (default: the current directory). No second backup implementation.                                                                                                                                                                                                                                                                                                                                                                                                         |
| `ofctl restore --prepare ARCHIVE --sha256 HEX`     | Verifies the archive against the independently supplied console/API digest, decrypts into a private staging directory, validates the archive member shape, `manifest.json`, `plane.pgdump`, `state/.env` and the release pin, and writes a `0600` restore plan. Changes nothing on the host.                                                                                                                                                                                                                                                                                                                                                                     |
| `ofctl restore --confirm --plan FILE`              | Re-verifies the archive against the plan and applies it through the release checkout's `scripts/restore.sh`. Destructive: the config root must be empty, exactly like the existing restore procedure.                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `ofctl uninstall [--purge-data [--confirm-purge]]` | Stops and removes the stack. Keeps volumes and the config root unless `--purge-data` is confirmed by typing `purge` on a terminal, or by the separate `--confirm-purge` flag for a scripted run. `--yes` never confirms a purge; unsafe config-root paths are refused.                                                                                                                                                                                                                                                                                                                                                                                           |

`ofctl backup` is a terminal front end for the same manual backup job the
console enqueues. `ofctl restore` prepares first, then applies; the prepared
plan records the exact archive digest and the archive is re-verified before
anything is written, so swapping the file after validation is refused. The
operator must supply that digest with `--sha256` from the console/API backup
record. The adjacent `.sha256` sidecar remains useful corruption detection,
but because it sits in the same trust domain as the archive it is never
restore authorization; `restore.sh --verify-only` may use it only with the
explicit `--trust-adjacent-sidecar` inspection flag. Archive member validation
before extraction uses the host `python3` tar parser. It also bounds the
inventory before anything is written as root: 100,000 raw archive
member-table or extracted filesystem entries, 64 GiB per member and 256 GiB
of expanded files by default, with at least 1 GiB left free on the
extraction filesystem after the member payload and per-member filesystem-entry
overhead estimate. Validation itself is limited to 1 GiB of memory and,
by default, 1,800 seconds of wall clock (it decompresses the whole archive;
raise `OPENFLARE_RESTORE_VALIDATION_TIMEOUT_SECONDS`, up to 86,400, for a
larger backup or a slow disk), member names and normalized paths to 1,024
characters, normalized paths to 64 components, and each pax/GNU long-name
metadata header to 1 MiB. Sparse member representations are rejected before
their variable-length maps are parsed. Raise `OPENFLARE_RESTORE_MAX_MEMBERS`,
`OPENFLARE_RESTORE_MAX_MEMBER_BYTES` or `OPENFLARE_RESTORE_MAX_TOTAL_BYTES`
when restoring a legitimately larger control-plane backup; hard ceilings of
1,000,000 members, 1 TiB per member and 4 TiB total fail closed rather than
disabling the resource bound. `OPENFLARE_RESTORE_MIN_FREE_BYTES` adjusts the
filesystem headroom check and is capped at the signed 64-bit integer range.
Apply needs the release checkout's `scripts/restore.sh` (found under
`OPENFLARE_INSTALL_DIR`, default `/opt/openflare`, or override it with
`OPENFLARE_RESTORE_SCRIPT`). It is never resolved from the current working
directory: a planted `$PWD/scripts/restore.sh` must not be able to run as root
on a fresh recovery host. Because a disaster restore may have no surviving
installation, it is the one command that does not load the installation or
enforce release alignment; it does refuse a non-empty config root exactly like
the existing procedure.

Every other mutating command takes the installer lock and honours the updater
exclusion check. `--dry-run` prints the same refusals and the planned Compose
invocations without changing the host. Non-TTY input or `--json` never implies
`--yes`.

A release-packaged `ofctl` carries exactly one release tag. It refuses to
drive an installation pinned to a different release, except for `upgrade`,
`rollback`, `doctor` and `status`. To manage a differently pinned installation,
run the `ofctl` of that release, or run `ofctl upgrade --to <your-tag>`.

A successful upgrade also replaces the installed CLI with the target release's
`ofctl` asset after verifying its published sha256, its `# ofctl-sha256:`
binding in the tag's signed digest evidence, and its sigstore signature with
the pinned verifier. The destination is the installer-recorded
`OPENFLARE_OFCTL_PATH` (default `/usr/local/bin/ofctl`), replaced atomically
through a dedicated mount. If that step fails, the upgrade still succeeds, the
job log records why, and the mismatch notice from `ofctl upgrade` remains the
manual fallback.

### Appendix: raw Compose invocations

`ofctl` exists so operators do not have to reconstruct this by hand. The exact
shape is the base file, then the Containers overlay, then the Standalone
containers overlay when enabled, with profiles from `COMPOSE_PROFILES` in the
env file:

```sh
cd /opt/openflare
docker compose --project-directory /opt/openflare \
  --env-file /var/lib/openflare/.env \
  -f /opt/openflare/docker-compose.all-in-one.yml \
  -f /opt/openflare/docker-compose.all-in-one.containers.yml \
  -f /opt/openflare/docker-compose.all-in-one.standalone-containers.yml \
  ps -a
```

Use `ofctl` rather than copying this: a missing overlay silently changes the
topology, and a wrong env file makes Compose interpret a different installation.

## Transport security (TLS)

> **Trusted proxies and client addresses.** Sign-in throttling and the
> per-address second-factor attempt limits key on the client address. The
> console takes it from the last `X-Forwarded-For` hop when
> `CONSOLE_TRUST_PROXY=true`; the plane takes the first hop when
> `PLANE_TRUST_PROXY=1` or `PLANE_MCP_TRUST_PROXY=1`. Enable these only behind
> a proxy that overwrites `X-Forwarded-For` and cannot be bypassed;
> otherwise a client picks its own address for every attempt and only the
> per-login and account-wide ceilings still hold. `CF-Connecting-IP` and
> `True-Client-IP` are stripped inbound at the console proxy before
> anything reaches the plane. The console itself reads
> `CF-Connecting-IP` only when `CONSOLE_TRUST_PROXY` is on **and** the
> last `X-Forwarded-For` hop falls inside Cloudflare's published IP
> ranges (kept fresh by the background sync in
> `apps/console/server/cloudflareRanges.mjs`, which caches the lists in
> memory and falls back to a built-in snapshot when fetching fails) -
> that proves the request
> really arrived via a Cloudflare edge, which is what makes the header
> (set by Cloudflare, overwriting any client copy) believable. In every
> other case the header is ignored and the recorded address is the last
> proxy hop or the socket peer. If Cloudflare's ranges change and this
> hop stops matching, the recorded address degrades to the edge hop -
> less precise, never forgeable. In the default loopback Compose install
> the published ports bind `127.0.0.1`, but a host request still reaches
> the console container from the Docker bridge gateway (`172.31.42.1`
> with the default `OF_NET_SUBNET` of `172.31.42.0/24`), so session and
> audit records show that bridge address rather than `127.0.0.1` — read
> it as loopback-published traffic, and expect the per-address sign-in
> and second-factor limits to key on that one shared address (the
> per-login and account-wide ceilings still apply).

> **Passkeys need the console's public origin.** The all-in-one deployment
> defaults it to `https://<OPENFLARE_CONSOLE_HOST>`. Elsewhere, or when browsers
> use another address, set `CONSOLE_PUBLIC_ORIGIN`
> in the plane's environment to the console's origin as users type it, for
> example `https://console.example.com`. It is the WebAuthn relying party:
> passkeys registered under it work only there. Unset, passkeys are
> unavailable and the console says so (the authenticator app still works);
> anything other than a bare `https://` origin with a domain name (or
> `http://localhost` for development) stops the plane at startup.
>
> **Changing `CONSOLE_PUBLIC_ORIGIN` changes the relying party ID**, and every
> passkey registered under the old one stops working. Users who also have the
> authenticator app or a recovery code sign in with it and register new
> passkeys. Users whose only factor is a passkey and who have no recovery
> code left are locked out: a member needs the admin to reset its second
> factor, and the admin needs the break-glass reset. Before moving the
> console, make sure everyone with a passkey still holds recovery codes. See
> [console.md](console.md#passkeys-and-console_public_origin).

The plane and console speak plain HTTP. Everything on the wire is sensitive:
bearer tokens authenticate the plane's cell and management APIs, the console's
sign-in password and session cookie gate its proxied management surface, and the cell
channel's render-inputs carries worker **secrets in cleartext** by design (cells
must inject them as bindings). Therefore:

- **Loopback and cluster-internal hops are fine without TLS.** The compose
  defaults bind the published plane/console/Postgres ports to `127.0.0.1`;
  pod-to-pod traffic inside one trust domain stays on the cluster network.
- **Any hop leaving the host/cluster boundary must be TLS-terminated** — a
  reverse proxy or ingress in front of the plane/console, or a service mesh
  doing mTLS. Never expose a bearer- or Basic-authenticated endpoint over
  plaintext HTTP to a shared network: the credential grants full access to
  anyone who sniffs it.
- `*_BIND=0.0.0.0` on the compose ports is the deliberate opt-out — use it
  only behind a TLS terminator or on a fully trusted network.

### Custom-hostname TLS verification

The plane actively verifies the TLS posture of DNS-verified custom hostnames
by resolving each hostname and completing a real TLS handshake to port 443
with the hostname as SNI, then validating chain trust and name coverage. The
verdict (`PENDING`/`ACTIVE`/`FAILED` plus the factual error, error kind,
check time and certificate expiry) is persisted on the hostname row and
rendered in the console; see `docs/management-api.md` for the wire shape.

Configuration (all optional, with production-safe defaults):

- `PLANE_TLS_PROBE_INTERVAL_MS` — sweep cadence, default 600000 (10 minutes).
  **Set `0` to disable the sweep** on deployments where the plane cannot
  reach its own edge — the classic case is a plane host behind NAT without
  hairpinning, where public IPs are unreachable from inside. Disabled means
  the console honestly shows hostnames as untested rather than manufacturing
  vantage-point failures. The on-demand `tls-check` endpoint still probes
  when called.
- `PLANE_TLS_PROBE_PENDING_MS` — how long after DNS verification a missing
  certificate still reads as `PENDING` (issuance in progress) rather than
  `FAILED`; default 1800000 (30 minutes), covering normal HTTP-01 issuance
  including retry backoff.
- `PLANE_TLS_PROBE_DNS_SERVERS` — comma-separated resolver IPs for probe DNS
  lookups, for split-horizon deployments where the plane's system resolver
  cannot see the public view. Independent of the system resolver, so the
  plane's own service discovery is unaffected.
- `PLANE_TLS_PROBE_CA_FILE` — extra PEM bundle the probe trusts in addition
  to system roots, for private or staging ACME CAs. A missing file degrades
  to system roots with a boot warning (the file often appears only after a
  sidecar renders it); malformed content fails fast.
- `PLANE_TLS_PROBE_ALLOW_PRIVATE_ADDRESSES` — unset by default. The probe
  dials only globally routable addresses returned for a hostname, because
  those DNS answers are tenant-controlled; a hostname resolving only to
  private, loopback, link-local or cloud-metadata addresses is refused
  without connecting and reported as `blocked`. Set `1` only for a hermetic
  test lane or a split-horizon deployment whose edge legitimately answers
  on a private network: the guard then widens to private-network addresses
  (RFC 1918, shared address space and IPv6 unique-local, plus public
  addresses), while loopback, link-local and metadata addresses stay
  blocked. Never set it where tenants control the probed DNS answers.

Each sweep pass claims every verified custom hostname that has never been
probed or whose last probe is older than the sweep cadence, oldest first;
there is no fixed per-pass hostname cap. Claiming new probes stops after a
soft wall-clock budget (80% of the cadence) so a healthy pass normally
finishes before the next timer tick, while already-started handshakes always
finish. If the budget expires first, the plane logs the sweep at warn with
`candidates`, `deferred` and `truncated`; the remaining oldest hostnames are
claimed first on the next pass. Periodic passes are single-flight in each
process and leader-elected across plane replicas, so an overrunning pass
never overlaps itself.

**Concurrency bound.** A probe keeps one pooled database connection for its
whole outbound handshake, so the plane bounds how many handshakes run at once:
at most four probe sessions per process, and at most one on-demand `tls-check`
per team at a time. The slot is reserved before a probe connection is taken.
When the bound is full, an on-demand check answers `429`
`OF_TLS_CHECK_THROTTLED` and leaves the stored verdict untouched; the sweep
and post-deploy audits wait for a slot instead of skipping, and the sweep
ignores the per-team bound so a single-team fleet still drains its whole
backlog in one pass. This leaves the rest of the database pool available to
ordinary control-plane requests even while the slowest probes run.

**What the verdict does and does not prove.** The probe is single vantage
point: `ACTIVE` proves the edge serves a valid, hostname-covering certificate
**as reachable from the plane** — it does not prove public reachability
end-to-end, and `connect`/`timeout` failures can reflect the plane's own
egress or DNS view rather than the edge. Conversely a `no-cert` verdict (the
edge serving its fallback certificate) is unambiguous regardless of vantage
point: ACME issuance has not completed. Remediation hints in the console are
written for the common case; operators with exotic network topologies should
confirm reachability from an external vantage point before acting on them.

**End-to-end coverage boundary.** The canonical custom-domain materialization
proof lives in the `e2e-tls-edge` lane, not the plain all-in-one lane, because
Traefik ACME, tls-materializer and the active TLS probe are only composed in
the TLS profile. The lane uses a test-only CoreDNS authority for exact
ownership TXT and customer CNAME answers, mirrors the same answers into
pebble-challtestsrv because Pebble's validator is pinned there, then drives
the real verify endpoint, signed cell publication, exact-host route render,
HTTP-01 issuance, HTTPS response and plane TLS verdict. A wrong CNAME after a
previously working chain must move the verdict to typed `FAILED` state rather
than leave a silent success. The harness deliberately does **not** cover
public registrar propagation, a public CA's external vantage point, or Docker
NAT/hairpin behavior; those remain operator-visible vantage-point caveats of
the single-plane probe.

### Importing an existing Traefik ACME store

A migration can import certificates from an existing Traefik `acme.json`
instead of re-issuing every name. The installer exposes
`--import-acme-json PATH` and `--import-acme-json-dry-run`, and the management
API serves `POST /api/v1/certificates/import`. Imported private keys are sealed
at rest, the `tls-materializer` loads the certificates into Traefik's file
provider, and the normal ACME resolvers take over renewal a few days before
expiry. See [acme-json-import.md](acme-json-import.md) for the exact matching,
reporting and takeover rules.

## Secrets at rest

`PLANE_SECRETS_KEY` (at least 32 characters) roots the AES-256-GCM cipher for
`plane_secrets.value`, Secrets Store values, Hyperdrive passwords, and PG
tenant tokens. It is required at boot and must not be derived from or rotated
with the signing key: a signing-key rotation would otherwise make every stored
secret unreadable. The `enc:v2` format binds every ciphertext to its table,
primary-key coordinates, and column with AES-GCM additional authenticated
data, so copying a ciphertext to another row, column, or renamed secret key
fails closed. At boot the plane runs a one-time migration that reseals legacy
`enc:v1` and pre-encryption plaintext rows as `enc:v2`; runtime reads accept
only `enc:v2`. Rotating `PLANE_SECRETS_KEY` requires a decrypt/re-encrypt
migration for every encrypted column; simply changing the key makes existing
credentials unreadable and causes render-inputs to fail closed.

The v2 conversion is not a mixed-version rolling plane upgrade. When more
than one plane replica is in use, stop every older replica before starting
the first release that performs this migration (or use a recreate-style
rollout): older binaries cannot decrypt `enc:v2`, and their legacy writes
either fail the new database guards or leave rows that current readers reject.
A downgrade after the migration likewise requires restoring a pre-upgrade
database backup rather than only starting the older binary.

## Signing key

The key is derived from `PLANE_SIGNING_SECRET` (HKDF → Ed25519). Its
`keyId`/`publicKey` are printed at startup and must be present in every
component's `trustedKeys`. The secret must be at least 32 characters and
the floor is enforced at boot — an existing deployment upgraded to a
release with this check refuses to start until the secret is lengthened
(a new secret produces a new key, so follow the rotation steps below).

Rotation (no downtime):

1. Pick a new secret and start a second plane (or set the new value after
   step 2; the key must be known before cells verify it).
2. Add the new public key to `trustedKeys` in the cell ConfigMaps and roll
   the pods. Old keys keep verifying; nothing is invalidated yet.
3. Switch `PLANE_SIGNING_SECRET`, restart the plane, and publish once.
4. Remove the old key from `trustedKeys` after the new revision is `APPLIED`.

Never remove a key that signed a snapshot a cell may still hold: a cell only
accepts the keys in its config, and an unknown key fails closed.

## Snapshot lifetime

Every signed desired-state snapshot carries an expiry. A cell that cannot
reach the plane keeps serving its last accepted snapshot until then, and
refuses an expired one. The plane renews each publication once a third of its
lifetime has elapsed; the renewal sweep is leader-elected across replicas.

| Variable                     | Default                                   | Meaning                                                           |
| ---------------------------- | ----------------------------------------- | ----------------------------------------------------------------- |
| `PLANE_SNAPSHOT_TTL_MS`      | `3600000` (1 h)                           | lifetime of each signed snapshot, 60000–86400000 (protocol bound) |
| `PLANE_PUBLISH_HEARTBEAT_MS` | `900000`, or a quarter of a TTL under 1 h | renewal sweep interval; `0` disables renewal                      |

After the last successful renewal, cells keep serving for between
`2/3 × TTL − heartbeat` and `2/3 × TTL`. With the defaults that is roughly
25–40 minutes of plane outage. The plane refuses to start when the heartbeat
is at or above two thirds of the TTL, because renewals would then miss their
window while the plane is healthy.

Choosing a value:

- A longer TTL rides out a longer plane outage (for example 6–24 h for a
  single management node with no standby).
- A shorter TTL bounds how long a cell that is cut off from the plane keeps
  serving routes that were removed or moved in the meantime (for example
  15–30 min where workloads may be failed over to another cell automatically).

A changed value applies to each cell at its next publication or renewal;
snapshots already on cells keep the lifetime they were signed with.

## Admin second-factor break-glass

If the administrator loses every second factor (authenticator app and
passkeys) and every recovery code,
nobody can finish a console sign-in as `admin`. There is no API for this
case on purpose: clear the factor from a shell inside the plane container,
which only someone holding the database credential can reach.

```sh
docker compose --env-file /var/lib/openflare/.env -f docker-compose.all-in-one.yml \
  exec plane sh -c 'DATABASE_URL=$(cat /run/secrets/database_url) node dist/mfaBreakGlass.js --reset-admin'
```

From a source checkout, `DATABASE_URL=... pnpm --filter openflare-plane
mfa:break-glass --reset-admin` runs the same code.

The command deletes the admin's TOTP secret, passkeys and recovery codes, ends every
admin console session, records a `auth.mfa.reset` audit event
(`actor_kind=system`, `actor_id=break-glass`, `details.severity=high`) and
queues the `auth.mfa.break_glass` notification. The admin then signs in with
the password alone and should enroll a new factor right away
(Settings → Two-factor authentication). Members who lose their factor are
reset by the admin with `DELETE /api/v1/members/:login/mfa` instead.

## Database connection pool

Every plane request shares one Postgres connection pool. Its size and wait
bounds are set in the plane's env, so a slow request or lock holder cannot
leave every other request queued forever:

| Env                                 | Default   | Effect                                                                                                                                                                                                                 |
| ----------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PLANE_DB_POOL_MAX`                 | `10`      | maximum pooled connections (`1`–`1000`); keep the sum over all plane replicas below the server's `max_connections`                                                                                                     |
| `PLANE_DB_CONNECTION_TIMEOUT_MS`    | `10000`   | how long a request waits for a free pooled connection (or for a new connection to open); `0` waits forever                                                                                                             |
| `PLANE_DB_IDLE_TIMEOUT_MS`          | `10000`   | close pooled connections idle this long; `0` keeps them open                                                                                                                                                           |
| `PLANE_DB_ADVISORY_LOCK_TIMEOUT_MS` | `30000`   | how long a request waits for a resource lock another request holds (project, environment, secrets, container and binding changes); `0` waits forever                                                                   |
| `PLANE_DB_STATEMENT_TIMEOUT_MS`     | `0` (off) | server-side `statement_timeout` for every pooled connection                                                                                                                                                            |
| `PLANE_DB_LOCK_TIMEOUT_MS`          | `0` (off) | server-side `lock_timeout` for every pooled connection; it also bounds row, table and transaction-scoped lock waits, including background jobs and the boot-time schema migration, so size it above their longest wait |

Timeouts are in milliseconds, up to `86400000` (24 hours). When a bound is
reached the request fails with HTTP 503 and `Retry-After: 1` instead of
hanging: `OF_RESOURCE_BUSY` when another request holds the resource lock, and
`OF_DATABASE_BUSY` when no pooled connection freed up in time or a statement
hit `PLANE_DB_STATEMENT_TIMEOUT_MS` / `PLANE_DB_LOCK_TIMEOUT_MS`. Clients can
retry both. Persistent 503s mean the pool is too small for the load or a
request is holding a lock for too long.

### Database primary switch and readiness

`DATABASE_URL` should name the database by an address that follows the
primary (a DNS name, a floating IP or a connection proxy), so that after a
standby is promoted new connections reach the new primary. Pooled
connections opened earlier still point at the old server:

- if the old server stopped, its connections break; the plane drops them and
  opens new ones on the next request;
- if the old server is still up but read-only (demoted to a standby, or
  shutting down), the first query that fails with SQLSTATE `25006`
  (read-only transaction), `57P01`/`57P02`/`57P03` (shutdown, cannot connect
  now) or a class `08` connection error makes the plane discard every
  connection opened before it. Idle connections close at once; connections in
  use close when their request releases them. The plane logs `postgres
primary switch detected; discarding pooled connections` once per switch.

Requests that were in flight during the switch can fail once;
retries reach the new primary. No restart is needed.

`GET /readyz` is the readiness probe: unauthenticated, `Cache-Control:
no-store`, it runs `select pg_is_in_recovery()` with a 2 s timeout and answers

| Status | Body                                           | Meaning                                       |
| ------ | ---------------------------------------------- | --------------------------------------------- |
| 200    | `{"ok":true}`                                  | the database is a writable primary            |
| 503    | `{"ok":false,"reason":"database_in_recovery"}` | the database is a standby (not yet promoted)  |
| 503    | `{"ok":false,"reason":"database_unreachable"}` | the query failed (server down, network, auth) |
| 503    | `{"ok":false,"reason":"database_timeout"}`     | no answer within 2 s                          |

`GET /healthz` stays a liveness check and does not query the database: a
replica that cannot reach the database is alive but not ready. Point a load
balancer, or a health check in front of several plane replicas, at
`/readyz`; keep container restarts on `/healthz`, otherwise every replica
restarts during a database switch.

## Git deployment runner service

`apps/git-runner` is the pull-model executor for git deployments. It claims
leased jobs, checks out the pinned commit, builds and verifies the artifact in
the isolated builder boundary, deploys it through the plane, and writes commit
statuses when that integration is enabled.

- `GIT_RUNNER_ID` (required): stable identity of the logical runner. The value
  is written to every claim, heartbeat and terminal mutation, so it must stay
  the same when the runner process or container is recreated. It is read at
  startup, so a deliberate change takes effect only when the runner is
  recreated. Choose an identity that is unique among the runners sharing a
  plane or Docker host; when concurrent runners reuse one identity, the plane
  cannot tell their lease ownership apart and either runner can mutate the
  other's claimed jobs. The shape is an alphanumeric first character
  followed by up to 127 letters, digits, underscores, dots, colons or dashes.
  There is deliberately no hostname/pid fallback: those values change across
  container recreation, so an unset or empty `GIT_RUNNER_ID` fails startup
  instead of splitting the logical runner's ownership scope. A standalone
  runner that previously omitted the variable must therefore be given an
  explicit stable identity before it can start again. The Docker all-in-one
  installer persists the stable default `all-in-one` unless
  `OPENFLARE_GIT_RUNNER_ID` overrides it.
- `PLANE_GIT_RUNNER_TOKEN` or `PLANE_GIT_RUNNER_TOKEN_FILE`: plane-side scoped
  runner credential. When set it must be at least 32 characters and distinct
  from `PLANE_ADMIN_TOKEN`; the file form is preferred in compose or systemd
  secret layouts. Leaving it unset keeps the deprecated `ADMIN_FALLBACK` path
  alive: the plane accepts the master admin token on git-runner endpoints,
  warns at startup, and reports the state as `diagnostics.gitRunnerAuth` on
  `GET /healthz`. `ADMIN_FALLBACK` is scheduled for removal in v0.22.0; after
  that removal an unset plane credential refuses git-runner authentication
  entirely.
- `GIT_RUNNER_TOKEN` or `GIT_RUNNER_TOKEN_FILE`: the runner's copy of that
  scoped plane credential. The admin token is only the deprecated transitional
  fallback for planes that do not yet issue scoped runner tokens; migrate both
  sides to the scoped token before upgrading to v0.22.0.

## Retention

The plane keeps several kinds of operator data, each with a deployment-level
window (set these in the plane's Deployment/env):

| Env                                        | Default        | Data                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------ | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PLANE_LOG_RETENTION_DAYS`                 | `7`            | ingested worker logs (fallback request/error source)                                                                                                                                                                                                                                                                      |
| `PLANE_LOGS_REQUEST_BODY`                  | `allow`        | instance kill switch for opt-in masked request body capture in worker logs: `allow` honours the per-worker setting, `off` strips captured bodies at ingest                                                                                                                                                                |
| `PLANE_OPS_RETENTION_DAYS`                 | `30`           | terminal D1/cell ops — the source of op stats; unexpired `PENDING` is never deleted; expired `PENDING` is reclaimed after a 1-day grace                                                                                                                                                                                   |
| `PLANE_METRICS_RETENTION_DAYS`             | `14`           | DEPRECATED, ignored (warns at startup). Metrics live in the SQLite store under `PLANE_METRICS_DIR`; tune `PLANE_METRICS_<BUCKET>_{RAW_HOURS,5M_DAYS,1H_DAYS,MAX_SERIES}`                                                                                                                                                  |
| `PLANE_ASSET_RETENTION_DAYS`               | `7`            | asset manifests/objects not referenced by a retained version or publication (referenced ones are never deleted)                                                                                                                                                                                                           |
| `PLANE_PUBLICATION_KEEP`                   | `20`           | resolved publications (every status except `PENDING`) per cell; a cell's latest publication and its latest `APPLIED` one are always kept                                                                                                                                                                                  |
| `PLANE_VERSION_KEEP`                       | `20`           | newest non-active version rows per worker; the active version and versions targeted by a non-terminal publication are always kept                                                                                                                                                                                         |
| `PLANE_BUNDLE_RETENTION_DAYS`              | `7`            | grace window for bundle registry rows and bytes no surviving version or retained publication references; `0` disables new expiry decisions, not cleanup already committed. Bytes written by a deploy that fails are reclaimed immediately when nothing references them — the sweep is only the backstop for interruptions |
| `PLANE_TEAM_BUNDLE_QUOTA_BYTES`            | `4294967296`   | per-team ceiling on distinct bundle bytes held in the shared store (4 GiB). A claim ends when bundle GC atomically removes the registry row and those claims; unreachable bytes may finish deleting eventually. `0` disables the check. Direct bundle uploads are bounded separately by `PLANE_STAGED_BUNDLE_QUOTA_BYTES` |
| `PLANE_STAGED_BUNDLE_QUOTA_BYTES`          | `17179869184`  | plane-wide ceiling on staged bundle bytes that no version references yet (16 GiB), which bounds direct bundle `PUT`s before a version charges them to a team; independent of the per-team quota; `0` disables the check                                                                                                   |
| `PLANE_GIT_DEPLOYMENT_KEEP`                | `50`           | newest terminal Git deployment jobs kept per Worker or standalone-app target before the age bound can prune older excess rows; in-flight jobs are never deleted and do not consume this count (events and stage logs cascade with deleted rows)                                                                           |
| `PLANE_GIT_DEPLOYMENT_RETENTION_DAYS`      | `30`           | age bound for terminal Git deployment jobs beyond the keep count; in-flight jobs are never deleted; `0` disables the age bound                                                                                                                                                                                            |
| `PLANE_GIT_WEBHOOK_RETENTION_DAYS`         | `30`           | Git webhook delivery receipts (the redelivery idempotency key)                                                                                                                                                                                                                                                            |
| `PLANE_GIT_WEBHOOK_IGNORED_RETENTION_DAYS` | `7`            | shorter window for ignored and deduplicated delivery receipts                                                                                                                                                                                                                                                             |
| `PLANE_AUDIT_RETENTION_DAYS`               | `365`          | audit log events (`plane_audit_events`, see [security/audit-log.md](security/audit-log.md)); max `3650`, `0` keeps them forever                                                                                                                                                                                           |
| `PLANE_TRAFFIC_MINUTE_HOURS`               | `48`           | per-hostname traffic minute buckets; the current and two previous UTC days are always kept until their daily rollup window closes; max `720`, `0` keeps them forever                                                                                                                                                      |
| `PLANE_TRAFFIC_DAY_DAYS`                   | `400`          | per-hostname traffic daily rollups; max `3650`, `0` keeps them forever                                                                                                                                                                                                                                                    |
| `PLANE_RETENTION_SWEEP_MS`                 | `3600000` (1h) | background sweep interval; `0` disables it. One pass also runs shortly after boot (30s warmup), so a frequently restarted plane still prunes and rolls up traffic days                                                                                                                                                    |
| `PLANE_RETENTION_BUDGET_MS`                | `30000`        | per-table wall-clock budget for one sweep pass (`0` = unbounded, otherwise 1000–600000). Batched deletes continue until no rows qualify or the budget expires; a table that stops on its budget is reported as `truncated` with `truncatedTables` naming the backlog, and the next pass continues                         |

The plane runs the sweep in-process (unref'd timers): one pass 30s after
boot, then one per `PLANE_RETENTION_SWEEP_MS`. A pass that stops on a table
budget logs a `retention sweep` warning naming the backlog tables and
increments `plane_retention_truncated_total` (by table) in the cell metrics
bucket, so a table that cannot keep up with ingest is alertable. The same
policy is available from cron, with per-run overrides:

```sh
DATABASE_URL=... pnpm --filter openflare-plane exec tsx src/maintain.ts \
  --keep 20 --log-days 7 --ops-days 30
```

The command also runs one metrics maintenance round (`PLANE_METRICS_DIR`). The plane runs it itself every `PLANE_METRICS_MAINTAIN_MS` (default 300000). The `plane-metrics` volume is not part of backups.

For external scraping, set `PLANE_PROMETHEUS_TOKEN` (at least 32 characters) and read `GET /metrics` over loopback or a private network. `PLANE_PROMETHEUS_WINDOW_MS` (default 900000) bounds the lookback and `PLANE_PROMETHEUS_MAX_SERIES` (default 5000) bounds the response. The endpoint is disabled when the token is unset. Naming, label handling and a scrape example are in [observability/prometheus.md](observability/prometheus.md).

`POST /api/v1/maintenance/prune` accepts the same overrides for an on-demand
run. It is intentionally API-only operator automation for an exceptional manual
sweep; the normal operator entry points are the in-process sweep and the
`src/maintain.ts` cron command above, and the console does not duplicate that
destructive action. An operator with the master token or an operator API key
carrying `system:write` invokes it explicitly:

```sh
curl -fsS -X POST \
  -H "Authorization: Bearer $PLANE_ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"keepPerCell":20,"logRetentionDays":7,"opsRetentionDays":30}' \
  "$PLANE_URL/api/v1/maintenance/prune"
```

Publication pruning deletes terminal rows beyond the newest N per cell and
never touches `PENDING`/`PARTIAL` rows (the cell may still resolve them).
Reducing a window intentionally deletes older metrics/history; the API returns
counts for each table (`expiredD1OpsDeleted`/`expiredCellOpsDeleted` cover
deadline-passed ops that can never be dispatched;
`browserRunTokensScrubbed` counts Browser Run rows whose sealed runner token was
removed before deletion) so the action is observable.

### Worker activation acknowledgement

`POST /api/v1/cells/{cell}/teams/{team}/workers/{name}/versions/{versionId}/activate`
waits for the cell controller's publication ACK before reporting success.
`PLANE_ACTIVATION_ACK_TIMEOUT_MS` bounds that wait (default `10000`, clamped to
`0`–`60000`; `0` performs one status read without waiting). A cell rejection or
a tenant failure targeting the Worker returns 409 `OF_ACTIVATION_REJECTED`.
A `PARTIAL` ACK sent while pods are still rolling out keeps the request waiting,
and failures that belong only to other Workers do not fail the activation.
When the window expires first the response is 202 with `activated: false` and
the `deploymentState` pointer for the still-pending publication. The pointer
read (`GET .../deployment-state?revision=`) exposes the publication's
`ackStatus`, `ackReason` and targeting `ackTenantFailures`.

### Container build uploads

Image-build upload intake, upload-backed deployment enqueue and runner claims
require the pipeline to be provisioned with `PLANE_IMAGE_BUILDS=1` and the
`imageBuilds` feature to be on. Without provisioning the feature resolves as
unavailable and those admission requests fail closed with
`409 OF_IMAGE_BUILDS_DISABLED`. An explicit feature override hides the
feature-owned management routes with `404 OF_FEATURE_DISABLED` instead. Already
claimed builds retain attempt-fenced access to heartbeat, state, context, logs,
completion and terminal reports so they can finish.
`GET /api/v1/image-builds/settings` reports the effective availability and the
configured upload limits so the console and the CLI can show the disabled state
before packing a context.

- `PLANE_CONTAINER_UPLOAD_DIR` (default `./data/container-uploads`): dedicated,
  plane-private object store for gzip-compressed build contexts, separate from
  static assets and runtime bundles. With `PLANE_OBJECT_STORE=s3` the contexts
  go to the shared bucket instead (see [Plane object store](#plane-object-store)).
- `PLANE_CONTAINER_UPLOAD_MAX_BYTES` (default `104857600`, 100 MiB): maximum
  compressed request body. Declared larger lengths are rejected before streaming
  and the stream is still capped while it is read.
- `PLANE_CONTAINER_UPLOAD_TTL_MS` (default `86400000`, 24 hours): lifetime of
  an upload row/object. The retention sweep expires rows in bounded batches and
  removes their objects plus orphaned upload objects.
- `PLANE_CONTAINER_UPLOAD_STORAGE_BYTES` (default `5368709120`, 5 GiB):
  platform-default upload-storage quota. A team's `uploadStorageBytes` quota
  overrides it; `null` means this default and `0` disables uploads for the team.
  Each stream reserves its bytes before it starts, so concurrent uploads cannot
  overshoot the quota and a declared body that cannot fit is refused before it
  is read.
- `PLANE_IMAGE_STORAGE_BYTES` (default `10737418240`, 10 GiB): platform-default
  image-storage quota. A team's `imageStorageBytes` quota overrides it; `null`
  means this default and `0` disables the plane-side completion check for the
  team (the registry shim's own quota still applies).

The upload bytes are operational data, not static assets. They are not part of
the asset store and are not exposed through the management API. The only download
path is the attempt-fenced internal runner context endpoint described below.

### Image-build runner queue

The pull-model runner endpoints live under `/api/internal/image-builds` and
require a dedicated bearer credential; neither the admin token nor the
git-runner token is accepted. `POST /jobs/claim` is closed while the
`imageBuilds` feature is unavailable or off; the other attempt-fenced endpoints
stay available for builds already leased when new work is disabled.

- `PLANE_BUILD_RUNNER_TOKEN` or `PLANE_BUILD_RUNNER_TOKEN_FILE`: scoped runner
  credential. When set it must be at least 32 characters and distinct from both
  `PLANE_ADMIN_TOKEN` and `PLANE_GIT_RUNNER_TOKEN`; the plane refuses to start
  if either collision is configured. The file form is preferred in compose or
  systemd secret layouts.
- `PLANE_BUILD_RUNNER_LEASE_MS` (default `900000`, 15 minutes): claim lease.
  Heartbeats and state transitions extend it. An expired first attempt is
  requeued exactly once; an expired second attempt fails with
  `BUILD_LEASE_EXPIRED` without changing the active deployment.
- `PLANE_BUILD_CONTEXT_FETCH_TIMEOUT_MS` (default `120000`, 2 minutes; between
  `1000` and `1800000`): deadline for reading one build context from the
  upload store. The object is spooled to a local temporary file while its
  SHA-256 is verified and the read stops as soon as it exceeds the pinned byte
  count, so a stalled or oversized object store fails the fetch with
  `OF_BUILD_CONTEXT_TIMEOUT` or `OF_BUILD_CONTEXT_INTEGRITY` instead of
  hanging the runner until its lease expires.

A claim also respects the team `buildConcurrency` quota: the queue skips teams
whose claimed (`PREPARING`/`BUILDING`/`PUSHING`) builds already fill their
limit, so a busy team never blocks other teams at the head of the queue, and
their queued builds wait until a running build finishes.

When `PLANE_BUILD_REGISTRY_HOST` and
`PLANE_BUILD_REGISTRY_CREDENTIAL_SECRET_FILE` are configured, the plane mints a
hidden per-team read credential (stored in `plane_registry_credentials` and
rendered through `containerRegistry`) and derives a per-team push credential
from the same shared secret for each claim response. Without that configuration
the default push-credential provider returns no credential and
`POST /api/internal/image-builds/jobs/claim` therefore returns no job. This is
deliberate fail-closed behavior: a runner is never leased a build it cannot
push, and push credentials are not read from the admin token, host Docker
configuration or the job row. Stage log captures are
bounded to 2 MiB per `(build, attempt, stage)` and redacted before storage.

`POST /api/internal/image-builds/jobs/:buildId/complete` reports the pushed tag
reference and its `sha256:<64 hex>` digest. The plane accepts only the
`<teamId>/<containerName>` repository and the exact `build-<buildId>` tag, then
resolves that tag with the team's hidden read credential through the injected
manifest verifier. Changing the shared secret rotates that credential by
bumping its `revision` before verification, and completion republishes every
cell whose active container spec names the credential; activation then
republishes the build's own cell so the new fingerprint is rendered. Claims and
stage-log redaction only read the stored revision and never rotate it. A
missing manifest, an authentication
failure or a digest mismatch terminally fails the build without changing the
active deployment or publishing a revision. Successful completion writes the
digest-pinned spec, frozen environment metadata, deployment/container
activation, audit event and one cell publication in a single transaction. A
repeat of the same successful completion returns the recorded result without
publishing again.

Team build quotas live on `plane_team_quotas`. A `null` value uses the platform
default and `0` disables builds for that team:

- `buildConcurrency` (default `2`): non-terminal builds (`QUEUED`, `PREPARING`,
  `BUILDING`, `PUSHING`) admitted at once.
- `buildsMonth` (default `500`): terminal builds finished in the current UTC
  month.
- `buildMinutesMonth` (default `1000`): claimed execution minutes
  (`claimed_at` to `finished_at`) of terminal build rows, plus one estimated
  minute per 10 MiB of compressed context at enqueue. A build superseded or
  canceled before a runner claimed it uses no minutes.
- `imageStorageBytes` (default 10 GiB): unique image blob bytes retained for
  the team, checked at build completion before activation. `null` uses the
  platform default (`PLANE_IMAGE_STORAGE_BYTES`); `0` disables the plane-side
  completion check.

Monthly usage is derived from terminal build rows on every request, so it
survives a plane restart and a lost replica. An over-quota enqueue returns
`429 OF_BUILD_QUOTA_EXCEEDED` and names the limiting dimension.

At completion the plane fetches the pushed manifest and charges only the
declared digests (config, layers, child manifests) the team's retained images
do not already reference in `plane_team_image_blobs` (images the build image
GC collected and images of deleted containers do not count; the GC drops a
collected image's rows); the comparison, the blob insert and
the activation commit in one transaction under the per-team build quota
lock, so a layer shared by two of the team's images is charged once and
concurrent completions cannot spend the same remaining bytes twice. An
over-quota completion fails the build terminally with
`BUILD_STORAGE_QUOTA_EXCEEDED`, answers `429 OF_BUILD_QUOTA_EXCEEDED` naming
`imageStorageBytes`, deletes the pushed manifest by digest (best effort and
skipped when another deployment or succeeded build of the container names the
digest; the registry GC reclaims any leftover), and leaves the previous
deployment active. A completion that adds no new bytes is never refused, so
a lowered quota cannot block a rebuild of an already-stored image. A verifier without declared blob sizes (an injected digest-only
resolver) skips the plane-side check; the registry shim's quota still
applies at push time.

Cancellation and supersede are plane-side fences as well as runner signals.
`POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/deployments/:deploymentId/cancel`
returns `202`: a queued build becomes terminal `CANCELED` atomically, while a
claimed build gets `cancel_requested_at` and the runner reports `CANCELED`
after its next heartbeat. Enqueueing a newer build terminally supersedes older
queued rows and makes an older claimed attempt's heartbeat return
`supersedeRequested: true`; the runner reports `SUPERSEDED`. Completion
re-checks both intents inside the activation transaction, so a canceled or
superseded build cannot change `active_deployment_id` even if its runner
reports success late. Cancellation after activation returns
`409 OF_BUILD_TERMINAL`; rollback is the recovery path. If a signaled runner
disappears, lease expiry terminates the attempt as `CANCELED` or `SUPERSEDED`.
When the plane starts with `PLANE_IMAGE_BUILDS` off, and on later job sweeps,
queued builds are terminally canceled and audited with system actor
`image-builds-disabled`.

Per-build sandbox limits are validated at startup. Each value may be lowered
from the documented default but never raised:

| Variable                         | Default      |
| -------------------------------- | ------------ |
| `PLANE_BUILD_CPU`                | `2`          |
| `PLANE_BUILD_MEMORY_MB`          | `2048`       |
| `PLANE_BUILD_PIDS_LIMIT`         | `512`        |
| `PLANE_BUILD_DISK_MB`            | `10240`      |
| `PLANE_BUILD_TIMEOUT_MS`         | `1200000`    |
| `PLANE_BUILD_OUTPUT_LIMIT_BYTES` | `2097152`    |
| `PLANE_BUILD_MAX_IMAGE_BYTES`    | `5368709120` |

### Image build runner service

`apps/build-runner` is the separate pull-model executor described in
[image-build-pipeline.md](image-build-pipeline.md#31-runner-placement). The
service claims queued builds, supervises the lease, aborts on cancel or
supersede, stores redacted stage captures and reports terminal outcomes. Each
build runs in a hardened rootless BuildKit container: numeric non-root user,
read-only root filesystem, dropped capabilities (only the `SETUID`/`SETGID`
pair the rootless uid-map helpers require is kept), bounded tmpfs scratch, no
Docker socket inside the build and no host mounts — except, in per-owner
cache mode, the build owner's own BuildKit state directory bound read-write
under the cache root. Cache-off builds start a fresh container per build;
cache-enabled builds reuse one worker per cache owner (see
[build-cache.md](build-cache.md)) and stop it after the idle timeout without
deleting its state.
The runner service itself runs as the unprivileged `node` user and is the only
client of the daemon; it needs host container engine access through the
socket's group. On shutdown (`SIGTERM`/`SIGINT`) it stops claiming, lets the
in-flight attempt finish within `BUILD_RUNNER_SHUTDOWN_GRACE_MS`, and then
releases the lease so the plane requeues the build instead of failing it; a
second signal forces the abort. In the all-in-one composition it runs under
the `builds` profile together with the first-party registry (next section);
the compose `stop_grace_period` is 45 s so the default 30 s shutdown grace
plus the lease-release request completes before SIGKILL.

- `BUILD_RUNNER_TOKEN` or `BUILD_RUNNER_TOKEN_FILE`: the dedicated plane
  credential used for `/api/internal/image-builds`. There is no admin or
  git-runner fallback.
- `BUILD_RUNNER_PLANE_URL` (default `PLANE_URL`, then `http://plane:8787`):
  plane base URL.
- `BUILD_RUNNER_ID` (default derived from the host and process id): runner
  identity written to every claim mutation.
- `BUILD_RUNNER_WORKSPACE_ROOT` (default a private temporary directory):
  per-attempt workspace root. It must be a dedicated directory, never
  `/opt/openflare`, `/var/lib/openflare` or the Docker socket path. The root
  must be mode `0700`. It must be owned by the runner user, except when a
  VM-backed Docker bind mount reports the host owner instead: the runner then
  accepts the root if it can create entries there, and otherwise refuses to
  start with an error naming that mapping. Assign the directory to the runner
  user from inside the container, or mount a named volume the image
  initialized for that user.
- `BUILD_RUNNER_DNS_SERVERS` (default a public IPv4/IPv6 resolver set):
  comma-separated resolvers used as the build network's only DNS upstreams.
  Loopback, private, CGNAT, ULA and metadata addresses are refused at startup.
- `BUILD_RUNNER_DENY_CIDRS`: extra comma-separated CIDRs for plane, cell,
  registry or host networks that the build network must also deny.
- `BUILD_RUNNER_REGISTRY_CA_FILE`: absolute path of a PEM CA bundle for a
  first-party registry served with a private-CA certificate. The file must
  exist at the same absolute path inside and outside the runner (the host
  daemon resolves the daemon's bind mount); the runner mounts it read-only
  into the BuildKit daemon and points `SSL_CERT_FILE` at it so pushes
  verify, and adds it to the runner process's own default trust so the
  post-push secret-leak scan can read the pushed manifest. Unset keeps the
  daemon on the system CA bundle. Independently of
  this setting, the runner resolves the claim's push registry host from its
  own network, pins the answers into the daemon (`--add-host`) and allows
  exactly those addresses on the registry port in the build-network
  egress policy (pipeline §5.3), so an in-network registry is reachable by
  the daemon's push without opening any other private destination.
- `BUILD_RUNNER_NETWORK_IMAGE`: explicit image for the idle network-policy
  holder. It defaults to the running runner image, which carries the pinned
  nftables userspace.
- `BUILD_RUNNER_HEARTBEAT_INTERVAL_MS` (default `10000`): runner ceiling for
  the heartbeat cadence. The plane's claim value wins when it is shorter.
- `BUILD_RUNNER_POLL_INTERVAL_MS` (default `2000`), and
  `BUILD_RUNNER_PLANE_TIMEOUT_MS` (default `10000`): claim backoff and plane
  request timeout.
- `BUILD_RUNNER_SHUTDOWN_GRACE_MS` (default `30000`): how long an in-flight
  attempt may finish after a shutdown signal before the runner aborts it and
  releases its lease for requeue. Set the deployment's stop grace above this
  value so the release can complete.
- `BUILD_RUNNER_RUNTIME` (default `auto`): BuildKit daemon runtime policy.
  `runsc` requires gVisor to be registered with dockerd and fails closed with
  `BUILD_INFRASTRUCTURE_FAILED` when it is missing; `auto` prefers `runsc` and
  logs one warning per process before falling back to `runc`; `runc` is an
  explicit no-sandbox choice. The installer renders `runsc` for `shared` trust
  mode and `auto` for `single-owner` when builds are enabled.
- `BUILD_CACHE_MODE` (default `off`): `per-project` enables one reusable
  rootless BuildKit worker per cache owner. A build only uses it when its
  claim also records a `per-project` policy and a complete owner tuple.
- `BUILD_CACHE_ROOT` (default `openflare-build-cache` under the system
  temporary directory; `/cache` in the runner image): dedicated cache root
  holding `state/`, `meta/` and `work/` directories at mode `0700`. It must
  not overlap the workspace root. Mount a persistent volume there to keep
  cache state across runner restarts.
- `BUILD_CACHE_WORKER_IDLE_MS` (default `600000`): stop an idle per-owner
  worker after this long without deleting its state.
- `BUILD_CACHE_MAX_PERCENT` (default `20`) and `BUILD_CACHE_MAX_BYTES`
  (default `0`): hard cap for the cache root, as a share of its filesystem or
  an absolute override. `BUILD_CACHE_MIN_BYTES` (default `2 GiB`) is the floor
  when the percentage is small.
- `BUILD_CACHE_TTL_HOURS` (default `168`) and `BUILD_CACHE_TARGET_PERCENT`
  (default `90`): expire idle state after this age and evict down to this share
  of the cap. `BUILD_CACHE_PER_OWNER_MAX_BYTES` (default `0`) adds an optional
  per-owner byte ceiling. `BUILD_CACHE_PER_OWNER_MAX_ENTRIES` (default `64`)
  bounds how many cache identities one owner may retain; `0` disables the
  count ceiling. Both ceilings evict least-recently-used state first.
- `BUILD_CACHE_EVICTION_INTERVAL_MS` (default `900000`): single-flight periodic
  eviction interval. A pass also runs after every build. Eviction deletes only
  whole owner state directories, never host images, volumes, networks or
  unrelated entries, and never an attached cache; when the protected set fills
  the cap, new cache writes are refused instead.
- `BUILD_CACHE_LEASE_TTL_MS` (default `120000`): protection-lease lifetime
  for an attached cache. The lease is renewed on every plane heartbeat; a
  crashed runner's expired lease is cleared by the startup sweep. Eviction also
  protects every owner in the latest claim's bounded queued-owner snapshot, and
  falls back to leases and running workers only when no snapshot is available.
- `BUILD_CACHE_METRICS_PORT` (default `9496`): loopback-only Prometheus
  endpoint (`127.0.0.1`, `GET /metrics`) with the build-cache series from
  the build-cache design §9.2. Set `0` to disable it.
- `BUILD_CACHE_METRICS_MAX_OWNER_LABELS` (default `100`): owner label sets
  exported individually in `openflare_build_cache_size_bytes`; owners beyond
  the cap aggregate into the `other` label set.

### First-party build registry (builds profile)

The all-in-one composition can run the first-party OCI registry that built
images are pushed to and pulled from ([image-build-pipeline.md](image-build-pipeline.md#7-first-party-registry)).
It is opt-in behind the `builds` compose profile; the default profile is
unchanged and starts none of these services. Three services start together:

- `build-registry-upstream` — digest-pinned Distribution 3.0.0
  (`distribution/distribution:3.0.0@sha256:4ba3…`). It publishes no port and
  joins only the internal `builds-registry` network, so nothing but the shim
  can reach it. Blobs live on the dedicated `build-registry-data` volume.
- `build-registry` — the first-party auth shim (plane image entrypoint
  `dist/buildRegistryProxy.js`). It serves the Distribution token flow,
  enforces the per-team `<teamId>/` repository ACL and the per-team storage
  quota, terminates TLS, and proxies to the upstream without forwarding
  client credentials. It asks the plane's narrow authenticated internal
  endpoint for the hidden credential revision on every verification, so a
  revision bump retires older passwords immediately without mounting a
  control-plane database credential in the shim. It publishes
  `${BUILD_REGISTRY_BIND:-127.0.0.1}:${BUILD_REGISTRY_PORT:-5000}`.
  Inside the container it listens on 5000 and also on 443
  (`BUILD_REGISTRY_ADDITIONAL_LISTEN_PORTS`): the runner, BuildKit and the
  plane dial `PLANE_BUILD_REGISTRY_HOST` through its `builds` network alias,
  and a bare hostname means port 443. Port 443 is never published.
- `build-runner` — the image build executor above, on the `builds` network
  with the plane and the shim.

Required settings (all in the env file; `ofctl doctor`'s `builds` check
validates them):

| Setting                                                                                | Requirement                                                                                                                                                                                                                                                                                                                            |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `COMPOSE_PROFILES`                                                                     | includes `builds` (for example `tls,builds`)                                                                                                                                                                                                                                                                                           |
| `PLANE_IMAGE_BUILDS=1`                                                                 | enables upload/deploy/claim on the plane; without it the profile's runner can never claim                                                                                                                                                                                                                                              |
| `PLANE_BUILD_REGISTRY_HOST`                                                            | registry hostname, for example `registry.example.com` (bare host, no scheme; an explicit `:port` is allowed and used by cells and the push claim); the shim validates the `Host` header against it, compose aliases it to the shim on the `builds` network, and the plane allows private resolution only for this manifest host (§7.4) |
| `PLANE_BUILD_REGISTRY_HOSTNAME`                                                        | bare registry hostname (no port) for the shim's second `builds`-network alias; required when `PLANE_BUILD_REGISTRY_HOST` carries a port, because DNS names never contain the port and the plane/runner resolve the bare name in-network                                                                                                |
| `PLANE_BUILD_REGISTRY_CREDENTIAL_SECRET_FILE`                                          | path to the same shared credential secret the shim reads, normally `/run/secrets/build_registry_credential_secret`; the plane derives the hidden team read credentials and claim push credentials from it. Required with `PLANE_IMAGE_BUILDS=1`                                                                                        |
| `OPENFLARE_BUILD_RUNNER_TOKEN_SOURCE`                                                  | file with the scoped runner token (at least 32 characters, distinct from the admin/git-runner tokens), mode `0600`; compose mounts it as `build_runner_token` and the plane reads it via `PLANE_BUILD_RUNNER_TOKEN_FILE=/run/secrets/build_runner_token`                                                                               |
| `OPENFLARE_BUILD_REGISTRY_CREDENTIAL_SECRET_SOURCE`                                    | file with the shared registry credential secret (at least 32 characters), mode `0600`; team registry passwords are HMACs derived from it (see the pipeline §7.3 contract)                                                                                                                                                              |
| `OPENFLARE_BUILD_REGISTRY_TLS_CERT_SOURCE` / `OPENFLARE_BUILD_REGISTRY_TLS_KEY_SOURCE` | PEM certificate (covering `PLANE_BUILD_REGISTRY_HOST`, trusted by cells) and key files, mode `0600`. Without both files the shim refuses to start unless `BUILD_REGISTRY_ALLOW_INSECURE_HTTP=1` (local development only; doctor warns)                                                                                                 |
| `BUILD_REGISTRY_TEAM_STORAGE_QUOTA_BYTES`                                              | per-team referenced-bytes quota, default `10737418240` (10 GiB); `0` disables the registry-side check                                                                                                                                                                                                                                  |
| `PLANE_BUILD_IMAGE_KEEP`                                                               | build-image GC keep window per container (§12.2), default `10`, at most `1000`; `0` keeps only the active and non-terminal digests. Older tags are deleted on the retention sweep and rollback to a collected digest answers `OF_DEPLOYMENT_IMAGE_GONE`                                                                                |
| `PLANE_BUILD_RETENTION_DAYS`                                                           | terminal build-row retention (§12.3), default `30`; `0` keeps build rows forever. Stage logs are deleted with their build row                                                                                                                                                                                                          |
| `BUILD_RUNNER_RUNTIME`                                                                 | BuildKit daemon runtime policy: `runsc` fails closed without gVisor, `auto` warns once and falls back to `runc`, `runc` is explicit. Generated by `--enable-builds` (`runsc` for `shared`, `auto` for `single-owner`) and checked by `ofctl doctor`                                                                                    |
| `BUILD_RUNNER_REGISTRY_CA_FILE`                                                        | absolute path of a PEM CA bundle when the registry certificate is signed by a private CA. It is not mounted by the stock compose file; add a small read-only override mount at the same absolute path, because both the runner and the host-Docker-started BuildKit daemon must read that path. Empty keeps the system CA bundle       |
| `BUILD_REGISTRY_BIND` / `BUILD_REGISTRY_PORT`                                          | defaults `127.0.0.1` / `5000`; widen the bind only when remote cells must pull, behind a firewall — TLS is still required                                                                                                                                                                                                              |
| `OF_DOCKER_SOCKET_GID`                                                                 | gid owning `/var/run/docker.sock` (`stat -c %g /var/run/docker.sock`), granted to the unprivileged runner supervisor                                                                                                                                                                                                                   |
| `OPENFLARE_BUILD_RUNNER_WORKSPACE_SOURCE` / `OPENFLARE_BUILD_RUNNER_CACHE_SOURCE`      | host directories bind-mounted at the same absolute paths inside the runner (defaults `/var/lib/openflare-buildrunner/workspace` and `/var/lib/openflare-buildrunner/cache`); create them mode `0700` owned by the container `node` user                                                                                                |

On a VM-backed Docker engine a workspace bind mount keeps the host owner
instead of the container user. The runner accepts a foreign-owned workspace
root when it is private (mode `0700`) and the runner can create entries there;
otherwise it refuses to start and names that mapping, so a genuinely
foreign-owned directory on a Linux host still fails closed. Assign the
directory to the runner user from inside the container, or mount a named
volume the image initialized for that user.

The compose file wires `BUILD_REGISTRY_PLANE_URL` to `http://plane:8787`;
operators do not add a new secret or database network. A custom shim deployment
must point that setting at the plane origin and keep the shim on a network that
can reach the plane's internal build-registry revision endpoint. The endpoint
authenticates with a token derived from the shared registry credential secret,
so the raw secret is not transmitted and no control-plane database credential
is mounted in the shim.

Until building is enabled, every secret source defaults to the checked-in
zero-byte placeholder and each consumer fails closed on it. A new one-click
install that gets containers turns building on by default (opt out with
`--disable-builds` or `OPENFLARE_ENABLE_BUILDS=0`); upgrades and
`--reconfigure` keep the stored choice. `ofctl install --enable-builds` adds
the `builds` profile, renders `BUILD_RUNNER_RUNTIME` from the trust mode and
adds `--allow-suid` to an installed `runsc` runtime registration; the remaining
settings below still come from the env file. To enable builds manually: write
the four secret files under the config-root `secrets/` directory, create the
workspace/cache host directories, set the variables above, add `builds` to
`COMPOSE_PROFILES`,
recreate `plane`, `build-registry` and `build-runner`, then run
`ofctl doctor`. Two timing settings must move together: the runner releases
its in-flight lease after `BUILD_RUNNER_SHUTDOWN_GRACE_MS` (default `30000`),
so the compose `stop_grace_period` (45 s) must stay above grace plus the
release request — raise both together.

Credential contract: a team credential is `of1.<pull|push>.<teamId>.<revision>`
as the username with an HMAC-derived password (§7.3). `pull` credentials only
pull, `push` credentials pull/push/delete, each strictly under their own
`<teamId>/` prefix; cross-team push/pull and catalog listing are refused.
The plane mints and stores the hidden pull credential per team and derives the
push credential for each claim from the shared secret; neither appears in the
member-facing credential list or in an audit payload. The stored pull row's
revision is the shim's current revision for that team: after a rotation, older
pull and push passwords and already-issued bearer tokens are refused, while other
teams keep their own current revisions. Image GC remains a follow-up; builds
can be leased, pushed and activated, with registry bytes reclaimed later.

## Cutting a release

1. Land the changes on `main` in the final PR: bump `packages/control`'s
   version to the release version, turn the CHANGELOG `unreleased` entry
   into `— X.Y.Z:`, and update the compose default — `OPENFLARE_IMAGE_TAG`
   in `docker-compose.all-in-one.yml` must name the tag being cut, because
   the prebuilt path is only coherent when the two move together.
2. Cut and verify with the executable checklist:

   ```sh
   node scripts/cut-release.mjs vX.Y.Z # validate everything, tag, push, dispatch
   node scripts/cut-release.mjs vX.Y.Z --verify # after the publish workflow finishes
   ```

   The script refuses to tag unless main is clean and synced, the exact HEAD
   commit already has a completed successful main-branch CI push run, the tag
   is a strict newer semver, the control version and CHANGELOG document it,
   and every compose service defaults to it. It also refuses when the installer
   cannot be packaged for the tag or when the release workflow no longer
   publishes installer assets. The script then dispatches
   `Release images` from `main` with the tag input (a tag push alone
   publishes nothing; see docs/security/release-authorization.md), whose
   reusable security workflow first reruns the
   release-quality checks and the security matrix for the exact tagged
   commit before release coordinates
   are resolved, then publishes every `openflare-*` release-train image
   under that tag (cell images built from the pinned `OPENFLARE_CONTRACT_REV`).
   Once the images are out, the workflow's `release-assets` job publishes the
   self-contained `ofctl`, the `install.sh` compatibility shim, the small
   `install` one-line bootstrap, their `.sha256`/`.sigstore.json` pairs,
   `image-digests.txt` and the hash-pinned `openflare-compose.tar.gz` bundle onto
   the GitHub release — the `ofctl` and `install.sh`
   bundles embed exactly this tag in `OPENFLARE_INSTALLER_RELEASE_TAG`, so
   installer, compose, images and updater expectations cannot drift apart. `image-digests.txt` is
   admission evidence, not just audit output: the installer and updater
   download the exact-tag record and fail closed when post-pull release-train
   digests do not match it. The compose bundle is stamped from that record
   with exact `release-tag@sha256` first-party defaults for the direct-compose
   quickstart, with the tarball sha256 bound into the signed digest record as
   `# compose-sha256:`. Strict rc tags publish the same digest and compose assets
   (without the stable installer bundle) so rc updates follow the same
   enforcement path. Before the release workflow can finish, its final smoke
   step downloads the just-published quickstart assets as a user would,
   verifies the digest record's sigstore bundle with the pinned release-workflow
   identity, checks the exact commit and compose-archive hash bindings, extracts
   the archive only after those checks, compares the stamped compose files with
   a fresh stamping of the tagged checkout, and verifies that the compose
   release tag resolves anonymously to the signed digest on every first-party
   GHCR image.
   The sha256 asset is a transport/TOFU integrity check, not a supply-chain
   signature. See [image-pinning.md](image-pinning.md) for the enforcement
   model, third-party digest inventory and pin-update procedure.
   `release-assets` also publishes `upgrade-fixture.json` for the
   previous-release upgrade e2e. After the workflow completes, the
   **Upgrade e2e** workflow must pass for the new tag (two previous stable
   releases upgrading to it) before the release is considered accepted; see
   [upgrades.md](upgrades.md#previous-release-upgrade-e2e).

3. `--verify` remains the operator's independent post-release check. It
   anonymously checks that every image carries the tag, then checks
   the installer asset contract on the release: `install.sh`, `ofctl` and
   `install` are all present, each published sha256 matches its asset and names
   exactly that asset, the installer's embedded tag equals the release tag, and
   — when the tag's git objects are available locally — byte-identical
   reproduction of the deterministic bundle. Missing or misaligned installer
   assets fail the verification. Finally it prints
   exactly what in-panel update checks will resolve to. This matters most
   for the first release shipping a **new** image repository (e.g.
   `openflare-updater`): the update check is anonymous, so a private package
   breaks it for everyone. If verification reports a registry error, flip
   the package to public under the org's package settings — a one-time step.
   (In the rehearsal, packages pushed from a public repo's workflow were
   anonymously readable immediately, but verify rather than assume.)
4. Every release tag is a multi-platform manifest list for `linux/amd64` and
   `linux/arm64`; the `v*` tag trigger builds and publishes both without a
   manual arm64 dispatch. The post-build verification job pulls and starts a
   release image on a native runner for each platform before release assets are
   published.

## Upgrades

See [upgrades.md](upgrades.md) for the full upgrade architecture, the staged
rollout state machine, interruption windows, rollback semantics, the operator
runbook and the end-to-end upgrade drill.

### Docker all-in-one in-panel upgrades

The console **Settings** page can check GHCR for a newer stable release and
start a one-click upgrade when the optional `update` compose profile is
enabled. New installations generate `OPENFLARE_UPDATER_TOKEN`; enable the
updater through the supported reconfigure path instead of editing the env
file by hand, which the next reconfigure would undo:

```sh
sudo ofctl upgrade --enable-updater        # enable, then start an upgrade job
sudo ofctl install --reconfigure --enable-updater  # enable only
```

`ofctl upgrade --enable-updater` reconfigures the installation with
`--enable-updater` (which also reconciles the stack), then starts the
updater's upgrade job for the newest eligible release. Use `--to TAG` to pin
the target or `--dry-run` to inspect the planned actions.

The update boundary is deliberate: the console never mounts
`/var/run/docker.sock`. It proxies a fixed status/check/start/job API to the
internal `updater` service with a server-side token. Before offering a
release, the updater verifies that the target tag exists for every release
image and that the exact-tag `image-digests.txt` evidence is present,
parseable, and complete. It requires the operator to confirm the exact tag,
dumps Postgres into the `updater-state` volume, checks out the matching
release tag in the deployment checkout, pins `OPENFLARE_IMAGE_TAG`, pulls only
the OpenFlare release-train images, and reconciles the compose services in
stages. It never recreates the updater service halfway through its own job.

### Docker all-in-one tenant scale-to-zero

Scale-to-zero is enabled by default for the Docker all-in-one cell. Idle
tenants hibernate after `OPENFLARE_SCALE_TO_ZERO_IDLE_MS` milliseconds
(default `600000`, ten minutes); HTTP, cron, queue and alarm traffic wakes
them on demand. The runtime remains fail-closed: active requests, pending
`waitUntil` work, unsafe Durable Object alarm state and workflows do not
hibernate, and an open client WebSocket keeps its tenant resident.

New installations persist the policy explicitly as:

```env
OPENFLARE_SCALE_TO_ZERO=1
OPENFLARE_SCALE_TO_ZERO_IDLE_MS=600000
```

Existing installations that predate those keys use the same defaults when the
keys are absent. Console **Settings → Tenant scale-to-zero** can disable or
re-enable the policy on the local all-in-one cell. The console does not mount
Docker or edit `of-host.toml`; it starts an updater job which atomically
writes `OPENFLARE_SCALE_TO_ZERO`, re-runs the reconcile/config render path,
and recreates the of-host runtime chain. Tenant traffic has a brief restart
window. Remote worker nodes are not controlled by this all-in-one switch.

### Staged rollout, interruption windows and rollback

Compose recreation is not transactional: a container whose replacement fails
to start is down, not degraded. The updater therefore orders the rollout to
minimize blast radius and gates each stage on health before proceeding:

1. **control** — plane first. Tenant traffic never touches plane, so a
   control-plane failure here leaves tenants completely unaffected.
2. **runtime** — the of-* chain. This is the only stage with a tenant-facing
   interruption window (seconds, since images are already pulled).
3. **console** — the management UI last.

The console Settings page labels each stage with its real service impact
instead of hiding behind a single progress bar.

If any post-checkout stage fails, the updater attempts **one automatic
rollback**: it first compares the plane schema between the two releases and
refuses — without changing the deployment further and pointing at the
pre-upgrade backup — when the schema changed or cannot be compared; otherwise
it checks out the previous release tag, re-pins `OPENFLARE_IMAGE_TAG`, and
reconciles back to the previous (still local, immutable) images. Rollback is
symmetric because the git checkout restore covers compose file, config
templates and image pin together. Two honest caveats:

- rollback of the plane relies on the project's additive-only schema
  convention (old binary tolerates a newer, strictly additive schema).
  Automatic rollback refuses when `apps/plane/src/schema.sql` differs between
  the releases or when the comparison cannot be made, matching the
  operator-triggered path; a release that breaks the convention must still
  say so in its release notes and disable in-panel upgrades to it.
- if the rollback itself fails, the job says so explicitly and the Postgres
  backup in the `updater-state` volume is the recovery point. A backup is a
  data recovery tool, not an availability mechanism: the correct posture is
  that upgrades are operator-triggered maintenance events.

Existing installations can add only missing generated keys without rotating
the secrets that encrypt plane state. An in-panel update applies the target
release's generated-secret manifest add-only before rollout: it backfills keys
absent from `.env` (for example backup or traffic-analytics tokens on older
installs) and never overwrites an existing assignment, including an explicit
empty opt-out. Secrets protecting existing data are never invented. A manual
compose env, or an install preparing to enable the updater, can perform the
same backfill by running:

```sh
node scripts/all-in-one-setup.mjs --upgrade-env
```

For an installer-managed installation, enable the updater through the
supported reconfigure path (`sudo ofctl upgrade --enable-updater` or
`sudo ofctl install --reconfigure --enable-updater`) so the generated env
file and `COMPOSE_PROFILES` stay consistent.

In-panel updates require a normal git checkout with no tracked local
modifications and a stable `vX.Y.Z` deployment tag. Source builds, custom
registries and dirty checkouts fail closed and must be updated manually. The
database backup is a safety point, not a general downgrade mechanism: rolling
back across schema changes may still require restoring the backup. The core
services converge before the updater sidecar refreshes itself; if that final
self-refresh fails, the completed platform update is still valid and the old
updater can be recreated manually with `docker compose ... up -d updater`.

The plane applies `src/schema.sql` at boot by default
(`PLANE_MIGRATE_ON_BOOT=0` disables it for least-privilege DB roles); the
schema is idempotent (`create table/index if not exists`), and
`pnpm --filter openflare-plane migrate` remains the out-of-band path. Both
paths also run the one-time sealed-secret reseal described in
[Secrets at rest](#secrets-at-rest); the out-of-band command therefore needs
`PLANE_SECRETS_KEY` as well as `DATABASE_URL`.
Upgrading the plane does not restart cells. Upgrading cells is a normal Deployment rollout; a new cell
re-pulls the latest desired snapshot and ACKs it. A revision fence ensures a
restored plane database can never re-sign a revision a cell already applied.

## Plane object store

By default the plane keeps its bytes on local disk: worker bundles in
`PLANE_BUNDLE_DIR`, static assets in `PLANE_ASSET_DIR`, Browser Run artifacts
in `PLANE_BROWSER_ARTIFACT_DIR`, D1 import/export files in
`PLANE_D1_TRANSFER_ARTIFACT_DIR` and container build contexts in
`PLANE_CONTAINER_UPLOAD_DIR`. Set `PLANE_OBJECT_STORE=s3` to keep all of them
in one S3-compatible bucket instead (AWS S3, MinIO, SeaweedFS, Ceph RGW or any
service that speaks path-style S3); the five directories are then not used. A
shared bucket is what lets more than one plane process serve the same
database: a cell that asks any plane for a bundle, a D1 export or an image
build context gets the bytes another plane stored, instead of a 404 the cell
treats as final.

| Variable                                  | Default           | Description                                                                                                               |
| ----------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `PLANE_OBJECT_STORE`                      | `dir`             | `dir` (local directories) or `s3`.                                                                                        |
| `PLANE_OBJECT_STORE_S3_ENDPOINT`          | required for `s3` | Origin of the S3 API, such as `https://s3.us-east-1.amazonaws.com` or `http://minio:9000`. No path, query or credentials. |
| `PLANE_OBJECT_STORE_S3_BUCKET`            | required for `s3` | An existing bucket. Requests use path-style addressing (`<endpoint>/<bucket>/<key>`).                                     |
| `PLANE_OBJECT_STORE_S3_REGION`            | `us-east-1`       | Signing region.                                                                                                           |
| `PLANE_OBJECT_STORE_S3_ACCESS_KEY_ID`     | required for `s3` | Access key. `PLANE_OBJECT_STORE_S3_ACCESS_KEY_ID_FILE` takes precedence.                                                  |
| `PLANE_OBJECT_STORE_S3_SECRET_ACCESS_KEY` | required for `s3` | Secret key. `PLANE_OBJECT_STORE_S3_SECRET_ACCESS_KEY_FILE` takes precedence.                                              |
| `PLANE_OBJECT_STORE_S3_PREFIX`            | empty             | Key prefix inside the bucket, so several installations can share one bucket.                                              |

The settings are read at start; changing them needs a plane restart. A bad
value stops the plane at boot instead of falling back to local disk. The
endpoint may be a loopback or private address (an in-cluster MinIO, for
example); cloud metadata addresses are refused.

The credentials need `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject`,
`s3:ListBucket` and `s3:AbortMultipartUpload` on the bucket. D1 transfer files
and container uploads larger than 8 MiB are streamed as multipart uploads; a
failed or oversized upload is aborted, so no partial object is left behind. To
reclaim parts an interrupted plane never aborted, add a bucket lifecycle rule
that aborts incomplete multipart uploads after a day. Without `s3:ListBucket`, AWS answers a read of
a missing object with 403 instead of 404, and the plane reports it as a
store failure. Any failure other than "not found" is returned to the cell as
a server error, which the cell retries; it never becomes a 404.

Objects keep the directory layout under the prefix:

| Local path                                        | Object key                                        |
| ------------------------------------------------- | ------------------------------------------------- |
| `PLANE_BUNDLE_DIR/<digest>`                       | `<prefix>/bundles/<digest>`                       |
| `PLANE_ASSET_DIR/<team>/manifests/<digest>.json`  | `<prefix>/assets/<team>/manifests/<digest>.json`  |
| `PLANE_ASSET_DIR/<team>/objects/<digest>`         | `<prefix>/assets/<team>/objects/<digest>`         |
| `PLANE_BROWSER_ARTIFACT_DIR/<cell>/<op>.<digest>` | `<prefix>/browser-artifacts/<cell>/<op>.<digest>` |
| `PLANE_D1_TRANSFER_ARTIFACT_DIR/<cell>/<id>`      | `<prefix>/d1-transfer-artifacts/<cell>/<id>`      |
| `PLANE_CONTAINER_UPLOAD_DIR/<upload>`             | `<prefix>/container-uploads/<upload>`             |

To move an existing installation, stop the plane, copy the directories into
the bucket with any S3 sync tool (for example
`aws s3 sync "$PLANE_BUNDLE_DIR" s3://<bucket>/<prefix>/bundles/` and
`aws s3 sync "$PLANE_ASSET_DIR" s3://<bucket>/<prefix>/assets/`), set the
variables and start the plane again. Skip in-progress `.part` and temporary
files; the plane ignores them anyway. The artifact and upload directories hold
short-lived files: copy them the same way to keep in-flight exports and
builds, or let the operations that need them fail and be retried.

Retention does not change. Bundle and asset retention decide from the
database and delete through the store, so with a shared bucket a sweep run by
any plane removes the bytes for all of them. The orphan sweeps list the
bucket and delete only objects the database does not reference that are older
than a grace period (by the object's `LastModified`): 24 hours for assets and
one hour for Browser Run artifacts, D1 transfer files and container uploads.
The grace covers the window between another plane writing an object and
committing the row that references it.

The system backup archives local volumes only. With `PLANE_OBJECT_STORE=s3`
the `plane-bundles` and `plane-assets` volumes stay empty, so back up the
bucket with the object store's own tooling (versioning, replication or a
scheduled sync).

## Backups

- Postgres: a normal `pg_dump` is enough. The plane state is small
  (publications, versions, hostnames, vars/secrets). Worker secrets are
  encrypted at rest, but the database still contains their ciphertext — protect
  the backup like the database itself.
- `PLANE_SECRETS_KEY`: back it up separately. It is independent of the signing
  secret. Losing it means every worker secret must be re-entered; rotating it
  requires re-encrypting the values first.
- Bundles and assets: back up `PLANE_BUNDLE_DIR` and `PLANE_ASSET_DIR`
  (content-addressed; additive), or the bucket when `PLANE_OBJECT_STORE=s3`.
- Signing secret: back it up separately; losing it means re-trusting a new key
  on every cell.

Releases before asynchronous KV/R2 deletion removed the catalog row first, so
an upgraded installation can contain bytes that no management API resource
represents. To clean those pre-fix orphans, first establish the exact owning
team and physical storage id from a database backup or runtime evidence, then
confirm that the current database has no catalog row, version binding, or
pending `STORAGE_PURGE` for that id; never infer the prefix from a mutable KV
title or bucket display name. Quiesce writers (or stop the cell) and use the
storage backend's own tooling to delete only the exact physical scope: KV keys
under `of:kv:<team>:<physical-namespace>:` together with that namespace's
`of:kx`/`of:ke` indexes, or cell-local R2 objects under
`of/<team>/<physical-bucket>/` in the S3-compatible layout (the equivalent
`<tenant>/<bucket>/` directory in the filesystem backend). Remote `ofp-` proxy
prefixes are customer-owned and are never purge targets. If the exact physical
identity cannot be proven, leave the bytes in place and investigate from a
backup rather than deleting a broader prefix.

## Disaster recovery

To take over on a second machine within minutes instead of restoring a backup,
see [Control-plane redundancy](control-plane-redundancy.md): a warm standby of
the database and the bundle/asset stores, promoted with one command. The
restore below is still how that standby gets its installer state.

The installer state (`OPENFLARE_CONFIG_ROOT`, normally `/var/lib/openflare`) and
the postgres named volume (`openflare-all-in-one_plane-db`) are paired. The
database volume stores the credential chosen when postgres first initialized
it; the config root stores the `POSTGRES_PASSWORD` value that all OpenFlare
services use. PostgreSQL does **not** apply `POSTGRES_PASSWORD` again when an
already-initialized volume is restarted, so deleting the config root and then
reinstalling cannot repair the pair by generating a fresh random password.

When an initialized postgres volume exists but neither the config-root `.env`
nor a legacy checkout `.env` contains `POSTGRES_PASSWORD`, the installer now
fails closed with `E_POSTGRES_VOLUME_ORPHAN` before writing replacement state.
It inspects Docker's reported volume mountpoint for `PG_VERSION`; a verifiably
empty volume remains a safe first-install shape, while an unreadable or
ambiguous volume fails closed as `E_POSTGRES_VOLUME_UNKNOWN`. The installer
does not rotate the database password or remove the volume automatically.
Choose one of these operator-visible recovery paths:

1. **Preferred: restore a backup.** Use `scripts/restore.sh` with a backup
   archive and its independently recorded console/API `--sha256` digest on a
   fresh host. The archive contains the original installer state and database
   contents, so the restored password and data match. Do not run a normal
   reinstall first if you intend to restore a backup.
2. **Recover the original state.** If `.env` or the `secrets/` directory was
   preserved outside the lost config root, restore it at the original absolute
   path (mode `0700` for directories and `0600` for secret files) before
   rerunning the installer. This also preserves `PLANE_SECRETS_KEY`; losing
   that key means every encrypted worker secret must be re-entered even if the
   database password is recovered.
3. **Seed the postgres password deliberately.** If you know the database
   password, create the config root and `.env` yourself and include exactly
   `POSTGRES_PASSWORD=<password>` before rerunning the installer. If you do not
   know it but the data matters, a deliberate password reset is possible with
   the database offline:

   ```bash
   docker ps -q --filter label=com.docker.compose.project=openflare-all-in-one | xargs -r docker stop
   NEW_POSTGRES_PASSWORD=$(openssl rand -hex 32)
   docker run --rm -d --name openflare-postgres-recovery \
     -e POSTGRES_PASSWORD=unused-recovery-password \
     -v openflare-all-in-one_plane-db:/var/lib/postgresql/data \
     postgres:16
   until docker exec openflare-postgres-recovery pg_isready -U of >/dev/null 2>&1; do sleep 2; done
   printf "ALTER ROLE of WITH PASSWORD '%s';\n" "$NEW_POSTGRES_PASSWORD" |
     docker exec -i openflare-postgres-recovery psql -U of -d of_plane -v ON_ERROR_STOP=1
   docker stop openflare-postgres-recovery >/dev/null
   umask 077
   mkdir -p /var/lib/openflare
   printf 'POSTGRES_PASSWORD=%s\n' "$NEW_POSTGRES_PASSWORD" >/var/lib/openflare/.env
   chmod 700 /var/lib/openflare
   chmod 600 /var/lib/openflare/.env
   unset NEW_POSTGRES_PASSWORD
   ```

   This relies on the local-socket trust behavior of the official postgres
   image while the application stack is stopped. It is a disaster-recovery
   operation, not routine rotation: it does not recover the other installer
   secrets. After seeding `.env`, rerun the installer and re-enter any secrets
   that cannot be recovered.

4. **Discard the database.** If the postgres data is disposable, stop the
   OpenFlare compose project and remove the volume yourself:

   ```bash
   docker ps -q --filter label=com.docker.compose.project=openflare-all-in-one | xargs -r docker stop
   docker volume rm openflare-all-in-one_plane-db
   ```

   The bundle and asset volumes are independent of postgres authentication;
   remove them only if you intentionally want a completely empty installation.

The config root is dedicated installer state. New installer/updater versions
create missing directories with the required modes, but an existing directory
is validate-only: it must be a real non-symlink directory owned by the
installer/reconcile user and already have the exact mode (`0700` for the root,
secrets, and ACME CA directories; `0755` for generated Traefik config
directories). The tooling deliberately never chmods a pre-existing directory
into compliance. If validation fails, fix ownership/mode yourself or select a
dedicated path; do not point `OPENFLARE_CONFIG_ROOT` at shared system roots such
as `/var/lib` or `/etc`.

## Job terminal-state guarantees

Every job the control plane or the updater tracks ends in a terminal state you
can see, or waits in a non-terminal state that shows why. This holds when the
process that owns the job crashes, the plane restarts, a cell goes offline, or
an edge render fails. No job stays `RUNNING` or `PENDING` forever without a reason.

The plane runs a **job sweeper**. It sweeps once at startup, which recovers
jobs orphaned by a plane restart, and then every `PLANE_JOB_SWEEP_MS` (default
`60000`). Set it to `0` to keep only the startup pass. Each sweep step is
idempotent and checks the row's state before it writes. Overlapping sweeps,
whether from several plane replicas or a sweep racing a claim, are harmless.
The sweeper logs a line only when it changes a row, and it logs failures and
retries them on the next tick.

Container cross-cell migration target preparation, quiesce, data move,
deployment, verification, cutover and rollback have a separate idempotent
reconciler because their evidence arrives through cell-operation
acknowledgements, target-cell publications, runtime status pushes and mediated
exec acknowledgements. The plane scans active migrations in `planned`,
`quiescing`, `moving-data`, `deploying`, `verifying`, `awaiting-cutover`,
`cutover` or `rolling-back` every `PLANE_CONTAINER_MIGRATION_RECONCILE_MS`
(default `5000`, bounded to one minute; `0` disables the periodic scan). Manual
migrations in `awaiting-cutover` are excluded from the scan and advance only
through the operator confirm-cutover API call; migrations created with
`cutoverMode: automatic` are confirmed by the same reconciler. See the
migration runbook below.

PostgreSQL template server certificates rotate through a separate bounded
scan every `PLANE_POSTGRES_TLS_ROTATION_SCAN_MS` (default `60000`; `0`
disables it). The scan evaluates a random batch of PostgreSQL template
containers per pass and reissues the platform-CA leaf when it enters its
renewal window (30 days before expiry), when its SAN inventory no longer
matches the cell public TCP address, or when the stored certificate and key
are missing, damaged or mismatched. Each rotation is an ordinary audited
immutable deployment (`container.postgresTls.rotate`), so instances pick up
the new secret files through the same reconciliation a deploy uses and data
volumes are untouched. Disabling the scan leaves certificates to expire
without replacement, so it is a deliberate operator choice, not a tuning
knob.

| Job (owner)                                   | States                                                                                                                           | Timeouts / reclaim                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Pinned by                                                                                                                                                                          |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Git build / deploy (git-runner)               | `QUEUED` → `CLONING` → `BUILDING` → `UPLOADING` → `DEPLOYING` → `VERIFYING` → `SUCCEEDED`; or `FAILED`, `CANCELED`, `SUPERSEDED` | Runner lease `PLANE_GIT_RUNNER_LEASE_MS` (default 15 min), extended by heartbeats. When a lease expires during `CLONING` or `BUILDING`, the job is requeued, up to 3 claim attempts. During later phases it becomes `FAILED` (`RUNNER_LEASE_EXPIRED`), because those phases may already be externally visible — except `VERIFYING`: activation, `active_version_id`, the signed publication and the job coordinates commit atomically when the job enters `VERIFYING`, so a lease that lapses after that commit reconciles the job to `SUCCEEDED` from the stored coordinates (event step `lease-expired`) instead of marking the live deployment `FAILED`. A pending cancel ends it as `CANCELED`. The plane answers 409 to a late heartbeat, state or fail call from the old attempt; a late complete that re-presents the exact stored coordinates is acknowledged (idempotently once `SUCCEEDED`), because it only confirms an activation that already committed. Verification probes the deployed worker for `GIT_RUNNER_VERIFY_PROBE_WINDOW_MS` (default 60 s), then the job becomes `FAILED` (`DEPLOY_VERIFICATION_FAILED`). | `apps/plane/src/jobTerminalStates.e2e.test.ts` (git build: crash and plane restart), `apps/plane/src/gitDeployRunner.e2e.test.ts` (cell offline during deploy)                     |
| Backup (backup-runner)                        | `pending` → `running` → `succeeded`; or `failed`                                                                                 | A claim with `{ "heartbeat": true }` gets a 5 min lease. The runner heartbeats every lease/5. A legacy claim without heartbeats gets a 6 h lease. A job whose lease lapses is requeued to `pending` while attempts remain (at most 2 claims total, so a heartbeat-lost claim response — the runner never learned the job id — recovers on the next claim instead of burning the scheduled backup); only when the attempt budget is exhausted does it become `failed` with a "stopped heartbeating" error. A `pending` job unclaimed (or un-reclaimed after a requeue) for 24 h becomes `failed` with a "no backup runner claimed" error. A `done` report from a runner that finished during a partition longer than the lease is still recorded inside a 24 h grace window after the requeue/reap, flagged `late` on the job and every upload; heartbeats and `failed` reports from a reaped job keep answering 404 `OF_BACKUP_JOB_NOT_RUNNING`. Enqueueing reaps dead jobs first, so a crashed runner never blocks new backups with `OF_BACKUP_BUSY` once the attempt budget is exhausted.                                         | `apps/plane/src/jobTerminalStates.e2e.test.ts` (backup), `apps/backup-runner/test/heartbeat.test.mjs`                                                                              |
| Cell publication (cell ack)                   | `PENDING` → `APPLIED`, `PARTIAL` or `REJECTED` (with reason); or `EXPIRED` or `SUPERSEDED` (with reason)                         | A publication stays visibly `PENDING`, with its `expiresAt`, while the cell is offline. Once the signature expires (1 h TTL, renewed every 15 min while the plane is up), the sweeper marks it `SUPERSEDED` if the cell already acknowledged a newer revision, and `EXPIRED` otherwise. A genuine late ack still replaces `EXPIRED` or `SUPERSEDED`. An edge render failure is acked as `REJECTED` with the cell's reason, and a sweep never overwrites it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `apps/plane/src/jobTerminalStates.e2e.test.ts` (publication)                                                                                                                       |
| Upgrade / edge mode / scale-to-zero (updater) | `QUEUED` → `RUNNING` (per step) → `SUCCEEDED`; or `FAILED` (at the failed step, with error) or `INTERRUPTED`                     | If the updater restarts while a job is active, the job becomes `INTERRUPTED` and keeps its step, a reason and `finishedAt`. Later mutating jobs are blocked until the operator acknowledges it, and repeated restarts never rewrite that verdict. A reconcile or `cell-init` render failure during an edge-mode switch ends the job as `FAILED` at `reconcile` or `restart`, and no later container is recreated. Reconcile and compose calls have hard exec timeouts.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `apps/updater/test/jobs.test.mjs` ("updater interrupted mid-job ..."), `apps/updater/test/edgeMode.test.mjs` ("edge render failure ...", "cell-init client-IP render failure ...") |

Known follow-ups (not fixed here):

- Publication retention prunes only `APPLIED` and `REJECTED` rows. `EXPIRED`
  and `SUPERSEDED` rows accumulate until retention learns about them.
- Raw meter batches (`plane_meter_batches`) and per-team CPU deltas
  (`plane_team_cpu_usage`) still grow indefinitely. Retention needs per-day
  rollups first, because past-month team usage reads the raw rows directly.
- Backup completion is fenced by job status plus the lease-expiry state
  windows (requeued `pending`, or `failed` with the lease-expired error), not
  by a per-claim lease token. That relies on the single-flight runner model:
  with several backup-runner replicas sharing one token, a stale attempt's
  heartbeat could extend a newer attempt's lease and a per-claim token (the
  way git deployments fence by runner id) would be needed.
- Cell operations and container deployments are outside this guarantee and need
  their own lease and sweep audit.

### Cross-cell container migration runbook

A migration moves one standalone container between cells:
`planned → quiescing → moving-data → deploying → verifying →
awaiting-cutover → cutover → done`, with pre-cutover rollback through
`rolling-back → rolled-back`. `POST .../migrations` validates the frozen
deployment, target capabilities, volume path and rollback planner, then
persists a `planned` migration row and freezes container mutations; a
`callerKey` that already belongs to an existing migration resumes that row.
Read state and per-step evidence with
`GET /api/v1/cells/{cellId}/teams/{teamId}/containers/{name}/migrations/{migrationId}`;
every transition is persisted and audited, and each step is idempotent, so
re-driving after a plane crash resumes instead of duplicating work.

- **Target preparation.** `planned` mints one `CONTAINER_MIGRATION_PREPARE`
  cell operation on the target. The target pulls the exact frozen image digest
  (registry credentials are exposed to the target for the planned migration
  window), proves every target volume is absent or provably empty, and returns
  the public recipient of an ephemeral migration age keypair while keeping the
  private key on the runner. The plane stores only that public recipient and
  rejects malformed, mismatched, unready or conflicted evidence without
  stopping the source; a preparation failure retries with bounded attempts and
  the operator may roll back while the source keeps running. Rollback cancels
  a still-pending preparation operation.

- **Cutover.** Migrations default to `cutoverMode: manual`; confirming
  cutover through the API binds the exact endpoint-diff digest, including
  every planned target host port. Creation can instead set
  `cutoverMode: automatic`, which records the creation-time endpoint digest
  and lets the migration reconciler perform that confirmation when
  `awaiting-cutover` is reached. If the planned public-TCP edge address or
  host-port mapping changes, automatic creation requires
  `acknowledgeEndpointChange: true`, matching the manual confirmation rule.
  `sourceRetentionHours` chooses the source grace window (default 24 hours,
  bounded to 1-168 hours) and is fixed for the migration. Before the cutover
  transaction changes ownership, it recomputes the target allocation under
  the target public-port allocation lock, treating active and cooling-down
  ports as busy. If that exact mapping no longer matches the confirmed
  digest, the transaction writes the refreshed plan, clears the stale
  confirmation, returns the migration to `awaiting-cutover`, and makes no
  ownership, volume, route, source-port-release or target-port-allocation
  change; an old digest then answers
  409 `OF_CONTAINER_MIGRATION_CONFIRMATION_MISMATCH` and the refreshed
  endpoint must be confirmed again. Once the mapping still matches, the same
  transaction moves the container and its live volumes to the target cell,
  releases the source public-TCP ports into a 24h cooldown, allocates target
  exposures (same host port preferred; any change is recorded under
  `endpointChanges` in the `cutover` step output), and arms
  `sourceRetainUntil`. That placement commit is the point of no return.
  Because hostnames stay attached to the container id,
  the edge route index joins them to the new target placement immediately;
  public TCP is likewise absent from the retained source entry. The source
  cell otherwise keeps a byte-for-byte copy of its pre-cutover stopped
  desired workload until the retention deadline. The first later source
  projection marks `sourceCleanupState: cleaned` and omits that shadow;
  source data before the deadline is not deleted by cutover. The migration
  reaches `done` once the target applies the cutover publication; `done`
  does not wait for the longer source-retention window, which remains
  terminal cleanup evidence. If the step fails with
  `MIGRATION_PUBLIC_PORT_POOL_EXHAUSTED`, free ports in the target pool and
  the reconciler retries. After the step's attempts are exhausted the
  migration stays in `cutover` with the error recorded on the migration and
  its step, and needs operator intervention before it can proceed.
- **Rollback.** Request rollback any time before cutover. Entering
  rollback stops the migration's data work: active migration-owned backup
  and staged-restore rows are terminally superseded together with their
  unacknowledged cell operations, so a late ACK cannot validate work from the
  abandoned migration generation. The rollback step output lists those
  identities under `supersededOperations`, and the interrupted origin step
  attempt is terminally marked `ROLLED_BACK`; completed backups/restores
  remain evidence and target volume data is retained. The target shadow
  (once deployed) is removed first: the migration waits for an applied
  target publication that no longer carries the container and for a fresh
  full-cell status report, at that publication revision or newer, with no
  target runtime row (`waiting: target-no-running-evidence` in the step
  output means the target cell has not applied or reported yet). Only
  then is the exact frozen deployment republished on the source through
  the in-place restart mode (`sourceRestartMode: in-place`). Completion
  waits for an applied source publication and a fresh full-cell status
  report showing that deployment non-stopped, desired and ready
  (`waiting: source-runtime` means the source cell has not reported the
  frozen deployment ready). The final output records the target removal
  publication/status revisions and the source publication/status revisions
  used as that evidence. Once the source is proven serving, protection
  that the migration itself placed on completed backups is released
  (`releasedBackupProtections` in the step output) so normal backup
  retention owns those history rows again. Protection an operator
  requested independently is never cleared. Rollback never deletes target
  volume data;
  `targetVolumes: retained` and the volume identities under
  `retainedTargetVolumes` in the step output list that explicitly.
- **Verification failures** on the target roll the migration back
  automatically (the `verifying` step records the failure and moves to
  `rolling-back` in the same transaction).
- **Data move.** `moving-data` first probes every frozen volume and stages
  its final backup through the target cell's non-destructive restore
  prepare operation (`applyMode: require-empty`). A prepare that reports a
  target-volume conflict stops the migration with
  `MIGRATION_TARGET_VOLUME_CONFLICT` before any apply operation exists.
  Only after every volume is staged and validated does the step mint the
  exact-stage apply operations, and each apply depends on the target cell
  re-checking that the volume is absent or provably empty. A terminal apply
  failure is `MIGRATION_RESTORE_APPLY_INCONCLUSIVE`, never a retry: the
  target may be partially written, so an operator must inspect and clean it
  before rolling back or retrying. Restore and op identities are
  deterministic per step attempt, so a plane crash resumes by observing the
  existing prepare/apply instead of writing the target twice. Each final
  backup is sealed to the configured offline age recipients plus the
  target's ephemeral recipient from preparation, and the staged restore uses
  that same recipient so only this target cell can decrypt this migration's
  archive. A cell that does not execute `CONTAINER_VOLUME_RESTORE` keeps the
  step pending until its operation expires; roll back such a migration before
  cutover instead of moving data by hand. The target-volume rule is absolute:
  unknown emptiness is treated as non-empty and stops with a conflict, never
  an overwrite.

#### Console operator flow

The standalone-container detail page has a **Migration** tab at
`/apps/{name}/migration` (the legacy `/containers/s/{name}/migration`
link redirects there). Use it as the operator surface; it calls only the
container-scoped migration API described above.

1. **Plan.** Choose the target cell, cutover mode and source retention
   window. When public TCP exposures exist, review the pre-creation
   source/target edge-endpoint preview; the exact target host port is still
   assigned during cutover. Automatic cutover cannot be armed from the
   console without acknowledging a previewed edge-address change. The
   console keeps one browser-local caller key for the unchanged draft, so
   retrying the same interrupted submission asks the plane to
   resume the same migration rather than creating a duplicate. A successful
   creation returns 201 with a `planned` migration and starts target
   preparation; a caller-key or active-migration conflict is a refusal too.
   Retrying the unchanged draft resumes the migration that caller key
   originally created; for an active-migration conflict, locate the existing
   migration id through audit output or runbook evidence and open it instead
   of planning a duplicate.
2. **Open existing work.** There is no container-scoped migration list
   endpoint. Paste a migration id from audit output, a plane response, or
   the runbook evidence into the **Open migration id** form. Absence of the
   id in the console is not evidence that no migration exists.
3. **Monitor.** The state banner and step table are the authoritative
   migration state machine and executor evidence. The console polls while
   the migration is non-terminal; do not infer progress from cell ops,
   container status, target shadows or volume rows alone. A step in `CONFLICT`
   or non-retryable `FAILED` blocks that migration until the recovery procedure
   below is completed.
4. **Confirm cutover.** In manual mode, confirmation is bound to the exact
   endpoint-diff digest shown by the plane. Review the planned source and
   target edge endpoints before submitting; the target host port is only
   evidence after the cutover allocation. If the public edge address changes,
   the console requires the endpoint-change acknowledgement, matching the
   plane's 400 `OF_CONFIRMATION_REQUIRED` rule. If the target address is
   operator-controlled DNS or an external edge mapping rather than a plane
   edge address, repointing that DNS/configuration is an operator checklist
   item: neither the plane nor the console performs it. Cutover is the point
   of no return.
5. **Finish.** After `done`, inspect the recorded endpoint changes and use
   the target-cell switch to operate the container on its new cell. Source
   data remains until `sourceRetainUntil`; `done` is not evidence that the
   source copy has already been cleaned.

#### Conflict and rollback recovery

Use rollback as the recovery mechanism for a migration blocked before
`cutover`. Do not edit the frozen source deployment, copy data by hand, or
delete target volumes as a substitute for rollback.

- **`MIGRATION_TARGET_VOLUME_CONFLICT`:** the target volume was pre-existing,
  non-empty, or its emptiness was unknown. This happens before any apply
  operation is minted, so the migration did not write that target volume.
  Inspect the conflict details and step error in the console, decide whether
  the target volume may be emptied outside the migration or whether another
  target/volume layout is required, then roll the migration back. Only plan
  a fresh migration after the conflict cause is removed. Unknown emptiness
  is deliberately treated as a conflict; never force or overwrite it.
- **`MIGRATION_RESTORE_APPLY_INCONCLUSIVE`:** an apply operation reached a
  terminal failure after writing may already have started, so the target may
  be partially written. First inspect the named target volume and the cell
  operation/restore evidence. Clean or retire the affected target volume
  outside the migration only after that inspection; rollback intentionally
  retains target volume data and will not clean it. Then request rollback
  from the console with a reason that records the evidence. Do not retry the
  same blocked step and do not delete source data.
- **Rollback verification:** `rolling-back` is not complete merely because
  the target shadow disappeared. Wait for `rolled-back`, which is entered
  only after target absence evidence and a fresh source full-cell status
  report prove the exact frozen deployment is desired, non-stopped and
  ready. Read the rollback step output for the publication/status revisions,
  superseded operation identities, released backup protections and
  `targetVolumes: retained` / `retainedTargetVolumes` evidence. If rollback
  remains in `waiting` evidence, repair the reporting cell rather than
  starting the source manually.
- **After `cutover`:** rollback is unavailable by design. Use forward
  recovery on the target cell and the recorded cutover/step evidence; do not
  attempt to reverse the migration through the rollback API.

## Failure modes

| Symptom                          | Cause                                            | Action                                                                          |
| -------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------- |
| cells report 401                 | token rotated out of sync                        | update `of-secrets` `cell-token`, roll the cell                                 |
| render-inputs 500                | `PLANE_SECRETS_KEY` changed or lost              | restore the key; otherwise re-enter every secret                                |
| desired 404                      | no publication yet                               | run the seed/publish command                                                    |
| ACK 409 `OF_ACK_DIGEST_MISMATCH` | plane re-signed while the cell held an older doc | normal during a publish race; the cell retries                                  |
| ACK 409 `OF_ACK_TERMINAL`        | conflicting verdict for a terminal revision      | investigate; the first verdict stands                                           |
| bundle 404                       | digest not referenced by a retained publication  | check retention/keep-N and the publication history                              |
| snapshots expire on cells        | plane down or renewals stopped                   | restore the plane; check `PLANE_SNAPSHOT_TTL_MS` / `PLANE_PUBLISH_HEARTBEAT_MS` |
