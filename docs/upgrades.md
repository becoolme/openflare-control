# Docker all-in-one upgrades

How the in-panel upgrade system works, what it guarantees, what it honestly
does not, and how to recover when something goes wrong.

## Security advisories

Release notes describe what changed; signed release advisories describe whether
the version you run is affected by a known issue. The console shows banner/modal
advisories and Settings lists them beside the upgrade action, including the
release that fixes them. A missing, stale or invalid signed feed is reported as
"advisory feed unavailable" and never blocks an upgrade.

Publishing, schema and key rotation are documented in
[`docs/security/release-advisories.md`](security/release-advisories.md).

## Authentication removals

- **v0.22.0 — git-runner admin fallback removed.** A plane without
  `PLANE_GIT_RUNNER_TOKEN` no longer accepts the master admin token on the
  git-runner queue: the deprecated `ADMIN_FALLBACK` transition path is gone and
  every git-runner request is refused until the scoped token is configured.
  The runner also refuses to start without `GIT_RUNNER_TOKEN` and no longer
  falls back to `PLANE_ADMIN_TOKEN`. Custom deployments must configure the same
  scoped credential as `PLANE_GIT_RUNNER_TOKEN` on the plane and
  `GIT_RUNNER_TOKEN` on the runner, distinct from the master admin token,
  before upgrading; all-in-one installations already generate and mount that
  pair. Check `diagnostics.gitRunnerAuth.scopedTokenConfigured` on
  `GET /healthz` before upgrading: it must be `true` wherever git deployments
  are used.

## Remote worker nodes

Remote worker nodes are upgraded from the management plane instead of by
re-running `install-node.sh` by hand. The node runs an opt-in updater
container behind the `update` Compose profile:

```sh
sudo ./scripts/install-node.sh --with-updater \
  --plane-url https://api.example.com --trusted-cidr 203.0.113.10/32
```

`--with-updater` copies the node compose project with the `update` profile,
persists `COMPOSE_PROFILES=update` in the node env file and starts the
`updater` service. That container publishes no port, mounts the Docker socket
and the node state root, and only makes outbound HTTPS calls to the plane with
the node's existing cell credential. On start and after each upgrade it reports
the node's release train as `capabilities.trainVersion` and the
`capabilities.nodeUpdater` bit. Those two keys belong to the updater: the cell
controller's desired-state ACK replaces its own capability bits but keeps
them.

The installer pins the stack's Compose project as `COMPOSE_PROJECT_NAME` in
the node env file: an existing value there wins, then a
`COMPOSE_PROJECT_NAME` in the installer's environment, then the name Compose
derives from the state root (`openflare-node` for the default
`/var/lib/openflare-node`). The updater runs every compose call, rollback
included, with `-p <that name>`. If the pin is missing it falls back to its
own container's `com.docker.compose.project` label. A pin that disagrees
with that label, an invalid name, or no name at all fails the upgrade
before anything is pulled.

The plane admits a node upgrade through:

```sh
POST /api/v1/cells/<cell-id>/upgrade
{ "version": "vX.Y.Z" }
```

The call needs `cells:write` and is audited. A fresh upgrade is refused with
`409 OF_CELL_LOST` while the cell is `LOST`. It is also refused unless the
plane itself runs that exact release version, the cell reports `nodeUpdater`,
and no other node upgrade is pending on the cell. Intentional manual upgrades
may omit any status condition and remain allowed on `ACTIVE` and `DRAINING`
cells. Callers whose upgrade relies on observing a specific lifecycle state,
for example a `DRAINING` cell at a particular `statusGeneration`, add an
`ifStatus` precondition:

```json
{ "version": "vX.Y.Z", "ifStatus": { "status": "DRAINING", "generation": 12 } }
```

The status and generation are compared with the cell row under the same lock
as insertion; a stale observation — including an old `DRAINING` generation
after the cell returned to `ACTIVE` and drained again — is refused with
`409 OF_CELL_STATUS_CHANGED`. A retained `Idempotency-Key` replay returns the
original operation before the status and capability checks, so retrying a
lost response is safe and never enqueues a second op. It enqueues one
`NODE_UPGRADE` cell op carrying only the target version; progress is read
through the normal cell op endpoints (`GET /api/v1/cells/<cell-id>/ops/<op-id>`).
The console Cells list shows each node's `trainVersion`, its latest upgrade
result and an "Upgrade to vX" action targeting the plane's running version.

The node updater pulls only `NODE_UPGRADE` ops and derives every image
reference locally from the node compose model. It fetches that tag's
`image-digests.txt`, verifies the release-evidence signature with the same
pinned verifier and fail-closed checks as the management-node updater, requires
entries for all five node images (`openflare-host`, `openflare-provider`,
`openflare-sql`, `openflare-cell-controller`, `openflare-updater`) and checks
every pulled image's digest against that evidence. A missing entry, tampered or unsigned evidence,
or a digest mismatch fails the op before any rollout. Because `of-provider` and
`cell-controller` share `of-host`'s network namespace, the updater stops those two
dependents before replacing `of-host`, then recreates `of-sql`, `of-host`,
`of-provider` and `cell-controller` in that dependency order with
`docker compose up -d --wait --no-deps --pull never`, always force-recreating
`of-provider` and `cell-controller` after of-host so they join its current network
namespace, verifies the running image identities, waits for the cell-controller's
loopback `/readyz/converged` inside the shared network namespace, and reports the
result through the op ACK (`DONE` with the new `trainVersion`, or
`FAILED` with the failing step). On any failure after it changed the release
pin, it restores the previous pin and recreates the previous release, then
reports the rollback outcome.

**Nodes whose updater runs v0.20.0.** The v0.20.0 node updater treats the
empty `OPENFLARE_RELEASE_IMAGE_DIGESTS_URL_TEMPLATE` that the node compose
file passes through as a malformed template, so every API upgrade fails in
`preflight` with `OPENFLARE_RELEASE_IMAGE_DIGESTS_URL_TEMPLATE must contain
exactly one {tag}` before anything is pulled. Updaters from later releases
treat an empty value as unset. The updater never recreates its own container,
so a node installed at v0.20.0 keeps that updater until the operator recreates
it. On such a node, set the canonical template once in the node env file and
recreate only the updater before the first plane-driven upgrade:

```sh
cd /var/lib/openflare-node
echo 'OPENFLARE_RELEASE_IMAGE_DIGESTS_URL_TEMPLATE=https://github.com/becoolme/openflare-control/releases/download/{tag}/image-digests.txt' \
  | sudo tee -a .env
sudo docker compose -p "$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' .env)" --profile update \
  --project-directory . --env-file .env -f docker-compose.yml up -d --no-deps updater
```

This keeps signature verification on: the value is the same URL the updater
uses by default. Re-running `install-node.sh` with a newer
`OPENFLARE_IMAGE_TAG` also replaces the updater.

### Private plane CA

A remote node reaches the plane's internal API over HTTPS and verifies its
certificate. By default it trusts only the public roots bundled in the cell
images. When the plane's certificate chains to a private CA, install the node
with `--plane-ca`:

```sh
sudo -E bash ./scripts/install-node.sh \
  --plane-url 'https://<plane internal API host>' \
  --trusted-cidr '<management/edge egress cidr>' \
  --plane-ca ./plane-ca.pem
```

- Pass the CA that issued the plane's certificate (a PEM bundle may hold
  intermediates and the root). A leaf certificate is not a trust anchor, and
  the installer refuses a file that holds a private key.
- The installer copies the file to `<config-root>/config/plane-ca.pem` and
  writes `OF_TLS_EXTRA_CA_FILE=/etc/of/plane-ca.pem` to `.env`. The node
  compose passes that variable to `of-host` and `cell-controller`, which read
  the file through their existing read-only `/etc/of` mount.
- The CA is trusted in addition to the bundled public roots, never instead of
  them. Certificate verification stays on: there is no option to skip it.
- A bad file stops the cell services at startup instead of falling back to
  the public roots only, so a typo cannot silently drop the anchor.
- The cell images honor `OF_TLS_EXTRA_CA_FILE` from the first runtime release
  that carries it. Older images ignore the variable and keep the public roots
  only.
- The node updater keeps the anchor across upgrades: it only re-pins image
  digests in the node's `docker-compose.yml`, so the variable, `.env` and the
  CA file are untouched when it recreates `of-host`. A node installed by an
  older `install-node.sh` has no such entry in its compose file; re-run a
  newer `install-node.sh` with `--plane-ca` to add it.
- To rotate the CA, re-run `install-node.sh` with the new file. It replaces
  `plane-ca.pem`; recreate `of-host` and `cell-controller` to load it. To
  trust both CAs during a rotation, pass one PEM file that holds both.

### Version skew gate

The control plane allows cells at its own release or up to one minor release
behind. A cell whose reported `trainVersion` is newer than the plane's, or
more than one minor behind, receives no new placements (Workers, previews,
standalone containers and container migration targets); existing workloads
keep serving. The cells list API and console show the reported version and the
gate reason. Upgrade the plane first when a cell is ahead, or upgrade the cell
when it has fallen more than one minor behind.

## Architecture

```
browser ──HTTPS + session──▶ console ──internal network + token──▶ updater ──▶ docker.sock
                                    (no docker socket)               (never published)
```

The design deliberately does **not** follow the common pattern of mounting
`/var/run/docker.sock` into the management UI:

- the **console** never touches Docker. It serves the Settings page and
  proxies a fixed small API (`status` / `check` / `start` / job polling /
  operator mode or channel switches) to the updater, injecting a server-side token the browser never sees.
  Mutations additionally require a custom header, so a cross-site form cannot
  fire them with the ambient session cookie (which is also `SameSite=Strict`).
  Only an administrator session may use them;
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

During an upgrade the updater edits exactly one version pin:
`OPENFLARE_IMAGE_TAG`. Separately, the explicit operator-only channel switch
writes `OPENFLARE_UPDATE_CHANNEL` (`stable` or `rc`) through the same atomic
file protocol; it is not a rollout job and never changes the image pin. Every
replacement is a same-directory temporary file,
fsync, atomic rename, and best-effort directory fsync. Unrelated keys,
comments and secrets are preserved byte-for-byte; mode and ownership are
preserved as far as the filesystem permits. Duplicate active assignments fail
closed instead of letting the updater guess which one Compose would use.

The env file must be exposed through a **directory** bind mount. Bind-mounting
the file itself is incorrect: atomic rename creates a new inode and a file
bind mount would continue to show the old inode.

### Upgrade backup timeout

Before changing the release checkout, the updater streams a whole-database
`pg_dump` into the updater state volume (age-encrypted when
`OPENFLARE_BACKUP_AGE_RECIPIENTS` is configured). The dump remains bounded so
a wedged child cannot block every future update, but the bound is no longer a
short healthy-operation target: it defaults to one hour
(`3600000` milliseconds). Large installations can set
`OPENFLARE_UPDATE_PG_DUMP_TIMEOUT_MS` in the authoritative env file to a
positive integer between 1000 and 86400000 milliseconds. Invalid values fail
preflight before any mutating step. The job log records the dump duration and
the timeout actually used, which shows whether the installation is approaching
its configured bound.

## Terminal upgrades with ofctl

`ofctl upgrade` is the terminal path to the same updater job the console uses.
It does not implement a second upgrade: it starts a job through the updater's
narrow API inside the updater container and streams the job log.

```sh
sudo ofctl upgrade                      # newest eligible release
sudo ofctl upgrade --to vX.Y.Z          # explicit target
sudo ofctl upgrade --channel rc         # switch channel, then upgrade
sudo ofctl upgrade --enable-updater     # enable the update profile first
sudo ofctl upgrade --keep-images        # keep old release images after the upgrade
sudo ofctl rollback                     # previous release of the latest update
sudo ofctl rollback --to vX.Y.Z         # assert the recorded target explicitly
```

`ofctl rollback` is the terminal path to the operator-triggered rollback job
described below. It reads the updater's read-only admission preview
(`GET /v1/rollback`) under the installer lock and the updater-exclusion check,
prints the only admitted target, and then starts `POST /v1/rollback` with that
target and its confirmation. `--to` must equal the recorded previous release;
any other tag is refused before a job starts. Admission refusals — no
succeeded update job, an active job, an unresolved interrupted job, a moved
plane schema that requires the pre-upgrade backup, or an unreadable current
release — are printed unchanged and exit non-zero. `--dry-run` runs the same
read-only preview and prints the planned action without creating a job. A job
that ends `FAILED` or `INTERRUPTED` exits non-zero.

The updater's own admission, backup, required-config reconcile, digest
verification and rollback semantics apply unchanged. If a console-triggered
job is already active, the terminal request is refused with a clear message;
if both start at once, the updater's start mutex leaves exactly one running.
The command exits non-zero when the job ends `FAILED` or `INTERRUPTED`.

After every service is healthy on the new release, the updater removes local
first-party release images (`${OPENFLARE_REGISTRY:-ghcr.io/becoolme}/openflare-*:vX.Y.Z`,
including rc tags) whose tag is older than the release it upgraded from. The
target and previous release tags remain so an offline rollback still works.
Untagged images, tenant and application images, third-party images and
non-release tags are never touched. Removal is never forced: an image still
referenced by a container is skipped, and a failed or rolled-back upgrade
never prunes anything. The job log, the job result (`imagePrune`) and the final
`done:` summary report the bytes reclaimed, and `ofctl upgrade` prints them
after `succeeded`. Pass `--keep-images` to skip pruning for one upgrade; the
same request is available as `keepImages: true` on the updater's
`POST /v1/update` API. `ofctl doctor` includes a read-only dry-run listing of
the release images the next upgrade would remove under its `release-images`
check.

The updater also runs the same cleanup once a day (first pass 15 minutes after
it starts), so images left behind by an older updater, a skipped prune or a
manual pull do not wait for the next upgrade. The daily sweep uses the latest
succeeded upgrade job as its evidence: it keeps that job's target and previous
release, and it does nothing while an update job is running, when the
deployment is no longer on that job's target, or when that upgrade was run
with `--keep-images`. Sweep results go to the updater container log.

The updater remains opt-in behind the `update` profile. Without it, `ofctl
upgrade` explains how to enable it rather than inventing a direct-compose
upgrade. After a successful upgrade, the installation is pinned to the target
tag and the updater replaces the installed CLI with that tag's `ofctl` asset:
it verifies the published sha256, requires the binary to match the
`# ofctl-sha256:` binding in that tag's signed digest evidence, and verifies
the signed sigstore bundle with the pinned cosign verifier, then atomically
renames the verified bytes over the host file through a dedicated mount.
Releases that publish no CLI asset (rc releases do not) are skipped.

If replacement fails, the platform upgrade still succeeds and the reason is
written to the job log. `ofctl --version` then reports the old embedded tag,
and `ofctl upgrade` keeps its existing mismatch notice as the fallback until
an operator installs the matching CLI. The path is recorded as
`OPENFLARE_OFCTL_PATH` in the deployment env (default
`/usr/local/bin/ofctl`). The unsigned-release escape hatch never applies to
this replacement: the CLI runs as root on the host, so it is only replaced
with a verified signature.

One first-hop failure is expected when the upgrade crosses from `v0.18.x` or
earlier into `v0.19.x`: the old updater invokes the target image's helper
without `--user 0:0`, while the target updater image runs as the unprivileged
`node` user by default. The platform upgrade is still valid, but that one
helper cannot write beside the root-owned host CLI, so `ofctl` stays at the
old release. Later hops use the corrected updater and refresh it normally.
To close that one gap, either install the matching CLI through the verified
bootstrap flow in [operations](operations.md#operator-cli-ofctl), or rerun
exactly the fixed helper as root after the upgrade (substitute the upgraded
target tag, registry and configured CLI directory/name when they differ):

```sh
docker run --rm --pull never --user 0:0 --entrypoint node \
  -v /usr/local/bin:/run/openflare-ofctl \
  -e OPENFLARE_OFCTL_TARGET=v0.21.0 \
  -e OPENFLARE_OFCTL_MOUNT=/run/openflare-ofctl \
  -e OPENFLARE_OFCTL_DESTINATION=ofctl \
  ghcr.io/becoolme/openflare-updater:v0.21.0 \
  /app/lib/ofctlRefreshHelper.mjs
```

The helper still downloads the release asset over HTTPS, checks the sha256,
verifies the signed sigstore bundle, and atomically replaces only the named
CLI. `--pull never` deliberately restricts the root helper to the target
image the upgrade already pulled and verified; if that image is absent, use
the verified bootstrap flow instead of pulling a mutable tag by hand.
Installations using the updater helper's air-gap overrides must repeat any
configured `OPENFLARE_COSIGN_BIN`, `OPENFLARE_COSIGN_URL`,
`OPENFLARE_COSIGN_SHA256`, `OPENFLARE_SIGSTORE_TRUSTED_ROOT` or
`OPENFLARE_RELEASE_IMAGE_DIGESTS_URL_TEMPLATE` value with `-e`, and
bind-mount any referenced verifier or trusted-root file read-only at the
same path.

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
  "generatedSecrets": [{ "key": "OF_EXAMPLE_FEATURE_TOKEN", "length": 64 }],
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
- `requiredEnv[].aliases` (schema v1 additive extension) lists legacy env keys
  accepted in place of the primary key, mirroring the reconcile hook's
  aliased-env contract: satisfying the requirement through any single alias is
  valid, but defining disagreeing values under two names is a conflict error.
  Aliases must be upper-case environment keys, must not repeat the primary
  key, and must not duplicate each other.
- `requiredEnv[].when` (schema v1 additive extension) makes a requirement
  conditional: `{ "key": "SOME_KEY", "in": ["value-a", "value-b"] }` requires
  the entry only while `SOME_KEY`'s active value is one of the listed strings
  — for example trusted-proxy CIDRs that apply only in `proxied`/`mixed` edge
  modes. The condition key must itself be a required key in the same manifest
  (and may not be the conditional key itself), because an absent or optional
  condition could silently disable the check. `in` must be a non-empty array
  of distinct non-empty strings.
- `generatedSecrets` (schema v1 additive extension) declares shared secret
  keys that the updater may backfill itself. `length` is the exact number of
  lowercase hexadecimal characters to generate and must be an even integer
  from 32 through 512; `profiles` has the same meaning as on `requiredEnv`.
  Generation is strictly add-only: if the key (or, for a required key with
  aliases, any alias in its group) already has an active assignment, including
  an explicit empty assignment, the updater never overwrites it. An explicit
  empty required value therefore still fails preflight instead of being
  silently repaired. A generated key may be a required primary key or an
  optional non-required feature secret, but it may not be another key's
  legacy alias.
- When a generated secret is absent, preflight treats the declared addition as
  planned so a newly required key does not block the upgrade. After the backup
  and checkout, the updater appends fresh random values and changes
  `OPENFLARE_IMAGE_TAG` in the same atomic env-file replacement, before
  reconcile, pull, or any container recreate. The update log records only the
  key names and declared lengths, never the values; post-reconcile validation
  checks the real env file again. Rollback uses the same add-only backfill
  when restoring a release whose manifest declares generated secrets.
- Because unknown manifest fields fail closed, an updater older than this
  schema extension refuses a release that declares `generatedSecrets`. A
  release should introduce its first declaration only after the preceding
  release train carries updater support for the field; otherwise the operator
  must first repair/refresh the updater with the release installer.
- `requiredFiles` entries are regular files or directories. Relative paths are
  below `OPENFLARE_CONFIG_ROOT`. A `${KEY}` placeholder is expanded only from
  the authoritative env file, which keeps custom generated-config locations
  deterministic. Secret files must additionally be non-empty. Symlinks are
  rejected. For the Cloudflare token files this is only a presence/non-empty
  check: it does not prove that the tokens still carry the install-time zone
  permissions (`Zone Read`, `DNS Write/Edit`, `SSL and Certificates Read`,
  `Zone Settings Read` for every involved zone), and it does not re-check
  Cloudflare SSL/TLS mode or Universal SSL state.
- Active profiles come from `COMPOSE_PROFILES` in the authoritative env file,
  plus inference from already-running optional containers for legacy CLI-only
  `--profile` use. Unknown future profiles present in the env file are carried
  through unchanged.
- The one-click installer reads `generatedSecrets` from the checked-out release
  manifest and generates each missing key with its declared length when the
  entry's profiles are active. Generation is add-only: an existing assignment,
  including an explicitly empty one, is never overwritten. This keeps a fresh
  install aligned with the updater's add-only backfill after an upgrade; the
  installer validates the same key, length and profile rules as the updater so
  the two paths cannot disagree about a shared secret.

### Upgrade-source classification

`scripts/upgrade/env-sources.json` is the reviewable census of every env key
the installer writes or recognizes as carried-forward input. Each key has
exactly one upgrade source:

- `required`: already required by the release manifest because every supported
  install carries it, or because inventing it would endanger existing data;
- `generated`: a manifest `generatedSecrets` entry the updater backfills
  add-only;
- `derived`: host state derived and persisted by reconcile;
- `default`: absent on an old install and safe because every consumer keeps
  the correct default;
- `feature`: meaningful only while its declared opt-in feature switch is on;
- `installer`: installer/ofctl bookkeeping that neither compose nor reconcile
  consumes.

`node --test scripts/test/upgrade-env-sources.test.mjs` runs in the script
test lane and fails when a key is undeclared or stale, when the declaration
contradicts the manifest, compose interpolation, reconcile or installer render
logic, or when an installer-generated secret is neither required nor generated.
Data-protecting secrets (`POSTGRES_PASSWORD`, `PLANE_SIGNING_SECRET` and
`PLANE_SECRETS_KEY`) stay required and are never generated during an upgrade
because a new random value would diverge from the existing database or make
encrypted state unreadable.

Before backup or checkout, the updater fetches the target tag and reads the
manifest directly with `git show refs/tags/<target>:apps/updater/release-requirements.json`.
If the manifest is absent/invalid, or any active requirement is missing, the
job fails in `preflight` with each missing key/path enumerated. It does not
start the database backup, checkout, env write, pull or service recreate.
Secret values are never printed.

After the signed target image evidence is verified, preflight also evaluates
`CONSOLE_AUTH_PASSWORD` with the target plane image's own boot validator. The
updater pulls the signed plane digest from the registry mirror already used by
the installation, runs the validator in a network-isolated read-only container,
and passes the password only on stdin. A rejection names
`CONSOLE_AUTH_PASSWORD` and explains how to replace it, but never prints the
current value. This happens before the backup, checkout, env mutation and every
service recreate; the only Docker-visible change is the pulled target plane
image itself. Installations without a console password skip the probe. Older updaters
cannot perform this check retroactively: use the release notes for the target
version and repair a weak password before upgrading, then let subsequent
upgrades be protected by the newer updater.

A release that introduces a new required compose input must update this
manifest in the same release commit. Otherwise the gate cannot protect that
input.

### Host state on existing installs

Docker creates a missing short-form bind source as an empty root-owned
directory, but it refuses to start a service whose long-form bind uses
`create_host_path: false` or whose `file:` secret is missing. Those host paths
are state an upgrade must either find or create, so
`scripts/upgrade/host-state.json` declares every one of them in
`docker-compose.all-in-one.yml` and its overlays, with exactly one source:

- `required`: written by every supported install and listed in the manifest's
  `requiredFiles`, so preflight stops the upgrade before any change when it is
  missing (the static and dynamic Traefik config, `database_url` and both
  Cloudflare tokens, the gitdeploy runner token);
- `reconcile`: created by the reconcile hook before the first service recreate
  (`acme-ca` at `0750`, add-only; `secrets/postgres_password` from the existing
  `POSTGRES_PASSWORD`);
- `feature`: only mounted while the named opt-in switch is on; while it is off
  the compose default points at a checked-in placeholder.

The census lives beside the manifest rather than in
`release-requirements.json` because the updater parses the target manifest
with an exact key set, and a new key there would make every older updater
reject the release. `node --test scripts/test/upgrade-host-state.test.mjs`
fails when a compose path is undeclared or stale, when a `required` path is
not in the manifest, when a `reconcile` path is not converged by
`scripts/lib/all-in-one-reconcile-host-state.mjs`, when a `feature` path
disagrees with `env-sources.json`, or when `ofctl doctor` does not check a
non-feature path.

`ofctl doctor` reports the same paths as `host-state`. A missing `reconcile`
path is fixed by the next `ofctl upgrade`; a missing `required` path has to be
restored from a backup of the config root or rewritten with
`ofctl install --reconfigure`. Doctor never creates either.

### Feature defaults on existing installs

New installs turn on Containers, Standalone containers (single-owner trust
mode only) and image builds when gVisor (`runsc`) is present. An upgrade does
not: it keeps whatever the install stored, so an install made before those
defaults existed stays with them off. Turning them on needs gVisor on the host
and a registry for builds, which an upgrade cannot set up unattended.

`scripts/upgrade/feature-defaults.json` declares this per switch: the
new-install default (`freshInstall`), what an upgrade does (`upgrade`: `keep`
or `enable`), and the installer option that enables it. Every switch the
installer turns on for new installs, and every switch another key names as
`enabledBy` in `env-sources.json`, needs an entry.
`node --test scripts/test/upgrade-feature-defaults.test.mjs` fails when an
entry is missing or disagrees with `installer_apply_fresh_install_feature_defaults`,
when that function stops skipping existing installs, when a kept feature's
enable option is not a real installer option, or when doctor or the console
stops naming it. `enable` is refused until reconcile or the updater turns the
switch on, marked with an `upgrade-enables: <KEY>` comment where it does.

`install.sh --doctor` reports the gap as an `INFO` line, which never fails doctor:

```text
INFO  features         Containers, Standalone containers and image builds off on this install (new installs turn them on; upgrades keep them off)
                       -> Containers need gVisor (runsc); enable with: install.sh --reconfigure --enable-containers --enable-standalone-containers --enable-builds
```

The console shows the matching command where the feature would be: the
Standalone containers list, a worker's Containers tab and the image build
step of a new container.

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
updater first treats "a tag that exists on every one of the twelve current
release image repositories" as a necessary candidate condition. A tag missing
from any single image — a half-failed release publish — is reported as
incomplete and never installed.

That mutable-tag intersection is **not sufficient** release evidence. Image
tags become visible while the release workflow is still building later train
legs, while `image-digests.txt` is published only after every image job and
digest assembly succeeds. Before a candidate can become the offered
`latestVersion`, the updater therefore downloads that exact tag's
`image-digests.txt`, requires the strict line-oriented record to parse, and
requires entries for every train image known to this updater:
`openflare-host`, `openflare-provider`, `openflare-sql`,
`openflare-cell-controller`, `openflare-container-agent`, `openflare-plane`,
`openflare-console`, `openflare-updater`, `openflare-git-builder`,
`openflare-git-runner`, `openflare-cell-router` and `openflare-backup-runner`.
Extra entries are allowed so a newer release can grow the train. Candidates
are tested newest-first, so a broken newer publish does not hide an older
release whose evidence is complete.

Missing evidence, a malformed record, a record missing any required train
member, or even a transient evidence-download failure makes that candidate
incomplete/invisible rather than installable. This is deliberately
fail-closed backwards compatibility: releases cut before the digest asset
existed are not offered by this updater version merely because their mutable
tags happen to intersect. The newest visible partial or evidence-incomplete
tag is surfaced as `incompleteVersion`; it is never the offered train.

The update check queries GHCR anonymously, paginating the full tag list of
every release image (`?n=100` pages, following `rel="next"` Link headers or
the `last` cursor), filters the selected channel's strict release vocabulary,
sorts numerically, and intersects across all image repositories before the
evidence gate above. The default stable channel accepts only `vX.Y.Z`. The
explicit opt-in rc channel also accepts immutable `vX.Y.Z-rc.N` tags with
numeric prerelease ordering (`rc.9` before `rc.10`), but discovery follows
the current deployment's track: stable current versions are offered stable
trains only, and rc current versions are offered rc trains only. Stable/rc
crossing is never an in-panel update path. Pagination fails closed: a
looping/duplicate page, an off-host continuation link, or more than 50 pages
errors the check rather than silently truncating it — a truncated list would
make newer releases permanently invisible. Before a mutation starts, the
target is re-verified against the registry and evidence — a stale UI can
never start a half-release. Cached checks written by pre-evidence updater
versions are ignored for the same reason.

When a newer complete train is found, the updater also fetches the target
tag's `CHANGELOG.md` from the canonical GitHub repository and extracts every
versioned section on the target release train newer than the current deployment
through the target. The
result is cached with the check and exposed through `/v1/status` so the
console can render the confirmation dialog without the browser contacting
GitHub — important for airgapped or egress-restricted deployments. Release
notes are informational only: fetch/parse failure is stored as unavailable,
the dialog falls back to the version number alone, and neither the check nor
the upgrade is blocked.

## Update channel policy

`OPENFLARE_UPDATE_CHANNEL` defaults to `stable`, including for existing
installations where the key is absent. The rc channel is therefore always an
explicit operator choice. Console Settings shows the effective channel and can
switch it only after the operator types the exact target channel. The switch is
a durable atomic env-file write, is refused while any update/edge-mode job is
active, and takes effect without recreating the updater because status and
checks reread the authoritative env file.

Invalid channel values fail closed: in-panel mutation is reported unsupported
rather than silently treating the deployment as either channel. A check cached
under one channel is not reused as an offer after switching channels. Even in
rc mode, a stable-pin deployment is never auto-suggested an rc target; rc mode
exists for dogfooding rc-to-rc release trains. Mixed stable/rc transitions,
downgrades, partial trains and floating tags remain refused.

## Cell scale-to-zero switches

`OPENFLARE_SCALE_TO_ZERO` is durable host runtime policy for the Docker
all-in-one cell. It defaults to enabled when absent; the installer writes it
explicitly for new installations. Console Settings exposes a local-cell switch
only when the updater sidecar is available. The mutation uses the same job
store and interruption gate as release updates, but it is not a release
upgrade: it does not checkout, pull, back up or roll back a release train.

The fixed sequence is:

1. validate the boolean target and exact confirmation;
2. atomically write `OPENFLARE_SCALE_TO_ZERO=1|0` to the authoritative env
   file;
3. run `scripts/all-in-one-reconcile.mjs` for the same release;
4. run one-shot `cell-init` in the foreground, which re-renders
   `of-host.toml` from `OPENFLARE_SCALE_TO_ZERO` and
   `OPENFLARE_SCALE_TO_ZERO_IDLE_MS` and fails the job before any runtime
   restart if rendering fails;
5. recreate `of-host`, `cell-controller`, `of-provider` and, outside the
   Containers host-network overlay, `plane-loopback`.

The last step is a tenant-traffic interruption window. If the job fails after
the env write, the job record is authoritative about the incomplete
convergence: the stored intent may differ from the still-running runtime until
the operator repairs and retries. Remote worker nodes are not part of this management-node compose
reconcile; their own compose project and `of-host.toml` are handled by the
node updater described under [Remote worker nodes](#remote-worker-nodes).

## The upgrade state machine

| step        | what happens                                                                                                                                                                                                                                                                                                                                                                                                             | service impact                                                                     |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| `preflight` | docker-in-docker path translation, external env/config validation, git cleanliness, tag fetch, active profile detection, target manifest preflight, target release digest-evidence download/signature verification, target-plane console-password boot validation (pulling only the signed target plane digest), rollback digest evidence (pulling a missing pull-only evidence image such as git-builder when required) | none                                                                               |
| `backup`    | `pg_dump` of the plane database into the `updater-state` volume, streamed through age when `OPENFLARE_BACKUP_AGE_RECIPIENTS` is set                                                                                                                                                                                                                                                                                      | none                                                                               |
| `checkout`  | git checkout of the target release tag — compose file, templates and manifest move together                                                                                                                                                                                                                                                                                                                              | none                                                                               |
| `env`       | only `OPENFLARE_IMAGE_TAG` pinned in the external env file atomically                                                                                                                                                                                                                                                                                                                                                    | none                                                                               |
| `reconcile` | release reconcile hook runs when present; env tag and required config are revalidated                                                                                                                                                                                                                                                                                                                                    | none                                                                               |
| `plan`      | compute the reconciliation set: base + already-active optional services, never the updater itself                                                                                                                                                                                                                                                                                                                        | none                                                                               |
| `pull`      | pull only the OpenFlare release-train images, then fail closed unless post-pull digests match the target release asset (third-party images are never blindly upgraded)                                                                                                                                                                                                                                                   | none                                                                               |
| `control`   | recreate **plane alone**, gate on healthy and stable across a short restart-count/start-time window                                                                                                                                                                                                                                                                                                                      | management API only — **tenants unaffected**                                       |
| `edge`      | recreate cell-router alone, gate on healthy; Traefik retries the dial meanwhile (`tenant-upgrade-hold`, 30s cap)                                                                                                                                                                                                                                                                                                         | tenant requests **held** at Traefik, not failed (seconds)                          |
| `runtime`   | recreate the of-* chain, gate on healthy; cell-router holds new requests until of-host listens (`EDGE_UPSTREAM_HOLD_MS`)                                                                                                                                                                                                                                                                                                 | **tenant traffic interruption window** — new requests held, in-flight requests cut |
| `console`   | recreate console, gate on healthy                                                                                                                                                                                                                                                                                                                                                                                        | management UI only                                                                 |
| `verify`    | confirm configured version                                                                                                                                                                                                                                                                                                                                                                                               | none                                                                               |
| —           | updater self-refresh via a detached helper container                                                                                                                                                                                                                                                                                                                                                                     | updater only                                                                       |

The Settings page labels the live stage with these exact impact levels rather
than hiding behind a single opaque progress bar.

### Failure diagnostics

When a stage fails, the updater appends the failing command's captured stderr
and the last 50 log lines of every exited or restarting service in that stage
to the job log before automatic rollback starts. The output passes through the
existing env-file secret redaction, is capped at 120 lines and 64 KiB, and puts
failed or restarting containers before cleanly completed one-shots. That keeps
the diagnostics, the rollback section and the failure verdict together inside
the 500-line job journal instead of letting compose's progress output or a
noisy init task evict the useful evidence.

### Release digest admission

The exact release tag is only the update coordinate. Before mutation the
updater downloads `image-digests.txt` for that exact tag from the canonical
GitHub release. Stable and strict rc releases both carry the asset; absence or
malformed/empty content is a preflight failure. Discovery additionally applies
the twelve-member completeness gate described above. That gate is deliberately
an updater-version baseline: extra evidence entries are valid so newer releases
can add train images, but retiring one of the current twelve is a train-shape
migration that needs a deliberately transitioned updater. An old updater cannot
distinguish intentional retirement from evidence truncated exactly at a line
boundary and therefore fails closed.

After the target images are pulled, Docker's local `RepoDigests` must contain
the digest required by the release record for every first-party image in the
target pull/evidence set. This post-pull check remains target-driven rather
than an exact inventory match, so evidence for newly added train members can be
consumed by the target release's own compose model. A missing or conflicting
same-name digest stops the job before any container is recreated. The target
compose model is also checked before rollout: first-party images must carry
the exact target tag, optionally with the target release's stamped digest, and
every third-party service image must be digest-pinned.
See [image-pinning.md](image-pinning.md) for the complete pinning contract.

### Why this stage order

Compose recreation is **not transactional**: a container whose replacement
fails to start is down, not degraded. The order exploits the dependency graph
(plane sits upstream of the whole runtime chain):

- if the new control plane cannot boot, the runtime is never touched — the
  failure costs zero tenant impact;
- the tenant-facing window is compressed into stages whose images are
  already pulled, typically seconds;
- cell-router is replaced in its own `edge` stage **before** the of-* chain,
  so it is already running while of-host restarts and can hold new tenant
  requests (only the upstream connect is retried, with backoff; the request
  body is not read until a connect succeeds, so a request is never delivered
  twice) instead of turning the window into 502s. The hold is bounded by
  `EDGE_UPSTREAM_HOLD_MS` (default 60000, max 300000, `0` disables) and
  `EDGE_UPSTREAM_HOLD_MAX_REQUESTS` (default 2000); past either limit the
  client gets `503` with `Retry-After: 5`. Requests already in flight on the
  old of-host when it stops are still cut;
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

### Verifying the handoff

Nobody waits for the helper: the job is already `SUCCEEDED` when it starts,
and the process that launched it is exactly the container being replaced.
Because an unverified handoff would mean the panel update surface could
silently die (or stay on the old version) while the job claims success, the
handoff carries evidence:

1. **Before** launching the helper, the job durably records
   `updaterRefresh: { state: "pending", markerFile, ... }`. A crash between
   launch and recreate can therefore never look like a verified handoff.
2. The helper runs `/app/lib/selfRefreshHelper.mjs` from the updater image.
   It performs the compose recreate and then writes a completion marker
   (`<job-id>-self-refresh.json`) into the shared `updater-state` volume —
   **on failure as well as success**, with exit code and bounded output. If
   `docker run` itself fails, the job instead records `state: "start-failed"`
   immediately.
3. The next updater process evaluates the marker against the pending record
   and surfaces the verdict in `GET /v1/status` as `updaterSelfRefresh`:

   | state          | meaning                                                                                                                   |
   | -------------- | ------------------------------------------------------------------------------------------------------------------------- |
   | `verified`     | the helper completed the recreate successfully                                                                            |
   | `failed`       | the helper ran but the recreate failed — exit code/output included; the running updater may still be the previous version |
   | `start-failed` | the helper container never even launched; the updater is still the previous version                                       |
   | `pending`      | inside a generous 10-minute completion window, no marker yet — usually the handoff simply completing                      |
   | `missing`      | the window passed with no marker; the recreate most likely did not complete — treat the updater as unverified             |

   A corrupt/unreadable marker is reported as `failed` with an explicit
   "outcome unknown" note. Deployments whose state directory is not a mounted
   volume record no pending state at all — job state itself cannot survive
   there, so claiming verifiability would be a lie; the job log says so.

There is deliberately **no automated recovery**: surfacing the truth is the
feature. The repair is a one-line operator action (see the runbook), and it
is safe precisely because the recreate is idempotent — `compose up -d
updater` either converges the service or reports why not.

## Desired vs observed: the version truth contract

`OPENFLARE_IMAGE_TAG` in the authoritative env file is a **desired-state
declaration, not a description of what runs**. The updater pins the target
tag at the `env` step — before pulling and before recreating a single
container. A crash anywhere between that pin and convergence leaves the pin
**ahead** of the running containers: the install is stranded, and naive
version detection (read the pin) would lie about it. The updater therefore
keeps the two notions strictly separate:

- **desired** — the env pin (or compose default fallback): what the
  deployment is declared to converge to;
- **observed** — what the release-train containers actually run, inspected
  directly from the Docker daemon at preflight time: project-scoped
  `compose ps` plus `docker inspect` of each container's creation image,
  restricted to the release-train services (postgres/redis/traefik do not
  share the train tag, and the updater itself is excluded because its
  best-effort self-refresh may legitimately lag the train).

The contract:

1. **The rollback point is always the observed running version** when it can
   be determined — never the pin. Rolling back "to the pin" could restore a
   version that never ran. When no release-train containers exist at all
   (the fresh disaster-recovery reinstall shape: checkout/env/config
   restored, stack not yet started) observation is impossible and the env
   pin is the only truth left; the fallback is logged honestly in the job
   log.
2. **Mixed observed versions fail preflight** with `OBSERVED_VERSION_MIXED`,
   naming each service's tag. A half-applied rollout has no single running
   version and therefore no honest rollback point; the updater refuses to
   guess, even for the recovery resume below. The recovery is to converge
   the deployment onto one version manually first.
3. **A container image without a stable tag** (digest-pin, image id, dev
   build) fails preflight with `OBSERVED_VERSION_UNREADABLE` — there is no
   version the updater could roll back to.
4. **Divergence with stranded job evidence blocks new targets.** The server
   cannot inspect containers itself (project-scoped observation is preflight
   machinery), but it carries durable proof of the stranded shape: a newest
   job that is `INTERRUPTED` or `FAILED` _and whose target equals the
   current pin_ means the pin was driven forward and never re-pinned
   backward — convergence is at best unproven. In that state
   `POST /v1/update` for any _different_ target fails with
   `409 DESIRED_OBSERVED_VERSION_MISMATCH` and operator guidance. This
   evidence cannot false-positive on a healthy deployment: a successful
   rollback always re-pins backward, and pre-checkout failures never move
   the pin, so in both the job target differs from the pin.
5. **The recovery resume.** In that same stranded state, retrying **the
   pinned target itself** is admitted despite being "not newer" — it is not
   a new upgrade at all but the resumption of the convergence the
   interrupted job never reached, and compose convergence is idempotent.
   The complete-release-train registry validation still applies (the target
   must exist on every release image), but it need not be the _newest_
   train — newer releases may have been published since. The interruption
   acknowledgment gate applies unchanged: the resume is only reachable after
   the operator has acknowledged the interruption. The retry's rollback
   point is the observed running version, so a second failure restores what
   actually ran — and since that rollback re-pins the env backward, a
   further retry then becomes an ordinary newer-target upgrade again.
6. **Residual divergences the job evidence cannot see** — a manually edited
   pin, a disaster-recovered env file — cannot be refused at admission time
   because there is no evidence of them. They are still safe: preflight
   observes the running version, logs the divergence loudly as a warning,
   and sets the rollback point to the observed version. Worst case, the
   rollback restores exactly what ran before.

## Failure handling and automatic rollback

If any post-checkout stage fails, the updater performs **one** best-effort
automatic rollback:

1. compare the plane schema between the previous release and the failed
   target; a changed schema, or a failed comparison, refuses the rollback
   with the same message the operator-triggered rollback uses and points at
   the pre-upgrade backup;
2. git checkout of the previous release tag (the rollback point captured in
   preflight — the **observed** running container version, not the env pin;
   upgrades refuse to start without one);
3. external env re-pinned to the previous version, again atomically;
4. a root one-shot restores the legacy config ownership/modes when needed,
   then the previous release reconcile hook and requirements are validated;
5. reconcile onto the previous images, which are immutable local tags;
   release image pruning only runs after a fully successful upgrade and keeps
   the previous release tag, so a failed upgrade has pruned nothing.

The job ends `FAILED` either way (the upgrade did fail), but its error text
and log state explicitly whether the rollback completed:

- `rollback to vX.Y.Z requested` — services are back on the old release;
  verify health before resuming normal use;
- `ROLLBACK REFUSED` — the plane schema changed or could not be compared, so
  no rollback was attempted and the deployment remains at the failed target
  state; restore the pre-upgrade backup only into a database of the matching
  version and repair the deployment manually;
- `ROLLBACK FAILED` — manual intervention required; the Postgres backup in
  the `updater-state` volume is the data recovery point.

### Honest caveats

- **Schema direction.** Plane schema changes are additive-only by project
  convention, which is what makes running the old binary on the
  already-migrated database often safe. Automatic and operator-triggered
  rollback now refuse whenever `apps/plane/src/schema.sql` differs between
  the two releases, or when the comparison cannot be made; the pre-upgrade
  backup is the recovery point. A release that breaks the additive
  convention must still say so in its release notes — and in-panel upgrades
  to it must not be offered.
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

## Operator-triggered rollback

The automatic rollback above runs only inside a failed upgrade job. An
operator can also roll back an already-completed upgrade through the same
updater job machinery. The endpoint requires the same bearer token as every
other updater endpoint and is never published on a host port:

```text
POST /v1/rollback
{
  "targetVersion": "vX.Y.Z",
  "confirmTarget": "vX.Y.Z"
}
```

A read-only `GET /v1/rollback` runs the same gates and returns
`{targetVersion, fromVersion, sourceJobId, backupFile}` when the rollback is
admitted, or the same error document a POST would return. It never creates a
job. `ofctl rollback` uses it to learn the recorded target and to show the
same refusals under `--dry-run`.

This is deliberately not a general downgrade channel. Admission is:

- the target must be the release recorded by the **latest succeeded update
  job** as its previous version — the updater never accepts an arbitrary older
  tag, and the version must be one the update job itself upgraded from;
- the deployment must still be pinned to that update job's target version.
  After an operator rollback, or after a manual move to another release, the
  recorded rollback point no longer describes the deployment and the request
  is refused;
- `confirmTarget` must exactly match `targetVersion`;
- another update, rollback or configuration job must not be active, and an
  unacknowledged interrupted newest job blocks the request exactly as it
  blocks an upgrade;
- the plane schema must not have moved. The plane applies
  `apps/plane/src/schema.sql` idempotently at boot, so the updater compares
  that file between the two release tags. If it changed, the newer plane
  applied database migrations after the previous release ran and the older
  binary may not be schema-compatible: the request fails with
  `ROLLBACK_REQUIRES_BACKUP` and points at the update job's pre-upgrade
  Postgres dump (`<job-id>-postgres.sql.age`, or the plaintext
  `<job-id>-postgres.sql` when age recipients are not configured). If the
  tags cannot be compared, the request fails closed with
  `ROLLBACK_SCHEMA_UNVERIFIED`.

The request returns `202` with a `rollback` job. The job re-validates the same
recorded evidence, re-pins `OPENFLARE_IMAGE_TAG` to the previous release,
checks out that release tag, runs its reconcile hook, and recreates the
control/edge/runtime/console stages through the same stage helper and convergence
gates as an upgrade. The previous release's job-scoped image digest evidence
is restored to the canonical config-root record only after all services
converge.

Data is **never** restored automatically by this endpoint. The pre-upgrade
backup exists for manual recovery: restore it only into a database of the
matching version, as described in the runbook below. A failed rollback ends
`FAILED` with `rollback.verified=false`, a step of `rollback`, and the backup
location in its error; the job record remains authoritative about the
incomplete convergence.

The updater sidecar itself is not recreated by a rollback, matching automatic
rollback's behavior. It keeps running the newer updater image while the rest
of the deployment returns to the previous release; the image pin and the
running sidecar therefore disagree until the updater is recreated manually or
on a later release. The console action is a later slice.

## Extensions as Compose services

The updater installs, upgrades and removes out-of-process extensions as extra
Compose services through the same job engine. Each mutation is an updater job
(`extension.install`, `extension.upgrade` or `extension.remove`) behind the
existing bearer token and active/interrupted job gates:

```text
POST /v1/extensions/install   { id, image, scopes, registryAuth?, env? }
POST /v1/extensions/upgrade   { id, image, registryAuth? }
POST /v1/extensions/remove    { id, purge? }
GET  /v1/extensions
```

`image` must be digest-only (`repo@sha256:<64 hex>`); mutable tags are refused.
The generated override for `ext-<id>` runs on the internal `extensions` network
(no egress, no host ports), drops all capabilities, sets `no-new-privileges`,
uses a read-only root filesystem with a bounded `/tmp` tmpfs and resource
limits, carries no Docker socket or bind mounts, and leaves the image's own
HEALTHCHECK in effect. The extension credential is mounted as a per-extension
Compose secret file (inside the container at
`/run/secrets/extension_credential`) rather than an environment value or the
override file; on the host it sits in a root-only directory, and the file is
readable by any container user so non-root images work. Override values are
written with `$` escaped, so Compose never interpolates stack variables into
operator-supplied env values. `env` values are stored in plain text in the
extension's `state.json` and override; put secrets in the extension's own
configuration store instead. Optional per-extension registry credentials are
encrypted at rest in the updater state volume and never appear in job records
or logs.

`ofctl ext install|upgrade|remove|list` is the terminal front end, and the
console's **Extensions** page drives the same updater endpoints with
install, upgrade and remove actions, a confirmation before removal, and the
progress and failure reason of the last extension job. `ofctl ext list`
merges the plane's registration status (health, last seen, version and the
identity key id that registered or heartbeated) with the updater's install
records (digest-pinned image and reported version), so an extension that is
installed but never registered, or registered but not installed by the
updater, is shown as such. The updater mints the credential through the
plane's `POST /api/v1/system/extensions/<id>/credentials` route, labelled
`updater:ext-<id>`. A failed install stops and removes the service, deletes the
override, credential file and stored registry auth, and revokes the credential
along with any other live key carrying that label (a create call that timed
out may still have committed). A failed revoke leaves `cleanupPending` in the
extension state so `ext remove` can finish it.

An upgrade stops the old container before it reads the plane's `lastSeenAt` for
the extension, then waits for a healthy heartbeat with `lastHeartbeatAt` newer
than that, so neither the old container nor a re-registration that keeps its
stale healthy status can satisfy the health wait without a fresh report. A
failed upgrade restores the previous override and re-creates the previous
service. Removing an extension
deregisters it from the plane (which revokes all of its credentials), keeps
the extension directory unless `--purge` is passed, and leaves its stored
plane configuration values untouched. Core release upgrades only reconcile
base Compose services, so installed extension containers are preserved;
`GET /api/v1/system/extensions` reports each extension's status after a core
upgrade, including an extension API version the new core no longer serves.
The extension lifecycle e2e (`scripts/e2e-extensions.mjs`, run by the
`e2e-docker` CI lane against real plane, updater and console images plus a
local Distribution registry) installs the reference extension, checks plane
registration and the identity key document, upgrades it to a second digest,
and removes it while proving its credentials and files are cleaned up.

## Interrupted jobs and the acknowledgment gate

If the updater process dies while a job is active — host reboot, daemon
restart, container removal, OOM — the job's compose command may or may not
have completed. Nothing can know from inside, so on the next boot the updater
marks the job `INTERRUPTED` rather than silently resuming a possibly
half-applied release train.

An unacknowledged `INTERRUPTED` newest job **blocks every new update**:
`POST /v1/update` fails with `409 INTERRUPTED_JOB_UNRESOLVED` naming the
blocking job. This is deliberate fail-closed behavior — starting a second
mutating update on top of a half-applied one is how installations become
unrecoverable.

The resolution is a deliberate operator act, not automation:

```text
POST /v1/jobs/<job-id>/acknowledge-interrupted
{ "confirmJobId": "<job-id>" }
```

Semantics, exactly:

- the endpoint requires the same bearer token as every other updater
  endpoint, and `confirmJobId` must exactly match the interrupted job's id —
  the operator cannot acknowledge "whatever is blocking" blindly;
- by acknowledging, the operator **asserts that they have manually inspected
  the deployment and repaired or verified its state** — the updater does not
  and cannot verify that assertion. There is no automatic resume and no
  automatic rollback of the interrupted job;
- the job keeps its `INTERRUPTED` status forever — history stays truthful.
  Only the blocking effect is lifted, recorded as
  `interruptionAcknowledgedAt` on the job;
- only the **newest** job gates. Older interrupted jobs are superseded
  history: a newer job could only have been started after the newest
  interruption was resolved.

What "inspected and repaired" means concretely: check which step the job
reached in its log, then verify the deployment matches either the old or the
new release — checkout revision, `OPENFLARE_IMAGE_TAG` pin, running container
versions and health — and repair divergences with the manual recovery
procedure below before acknowledging.

There is one deliberate exception to "repair first": when the job was
interrupted **after pinning but before convergence** — the pin already
declares the target while containers still run the old version — the correct
repair is usually not manual restoration but **resuming the convergence**.
After acknowledgment, retrying that same target is admitted as the recovery
resume described in the desired-vs-observed contract above, even though it
is not newer than the pin. Its rollback point is the observed running
version, so a second failure cannot strand the install on a version that
never ran. Starting any _different_ target in that state is refused with
`DESIRED_OBSERVED_VERSION_MISMATCH` until the divergence is resolved.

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

### Containers overlay updater bootstrap

Updaters before `v0.10.1` could not upgrade a Containers-enabled all-in-one:
their first service-discovery Compose query cleared `COMPOSE_PROFILES`, while
`docker-compose.all-in-one.containers.yml` makes the always-active `of-host`
depend on the profile-gated `of-container-agent`. Compose therefore failed
before discovery with:

```text
service "of-host" depends on undefined service "of-container-agent": invalid compose project
```

That failure happens before backup, checkout, env mutation, pull or recreate,
so no rollback is needed — but the old updater cannot repair itself. Use the
release-packaged installer's updater-only repair mode once, then use the
normal in-panel update path:

```sh
curl -fsSLO https://github.com/becoolme/openflare-control/releases/latest/download/install.sh
sudo -E bash install.sh --repair-updater
```

That download-then-run form is trust-on-first-use for `install.sh` itself
unless it is verified first. For a pinned release, download `install.sh`,
`install.sh.sha256` and `install.sh.sigstore.json` from
`https://github.com/becoolme/openflare-control/releases/download/<tag>/`,
run `sha256sum -c install.sh.sha256` and `cosign verify-blob --bundle
install.sh.sigstore.json --certificate-identity
https://github.com/becoolme/openflare-control/.github/workflows/release-images.yml@refs/heads/main
--certificate-oidc-issuer https://token.actions.githubusercontent.com
install.sh` with an independently obtained cosign, and only then run
`sudo -E bash install.sh --repair-updater`. See the verified bootstrap flow in
[operations](operations.md#operator-cli-ofctl).

The repair mode reads the existing external env, infers the Containers and
Standalone Containers overlays, refuses to run while an updater job is active
or interrupted, downloads the release digest evidence, and verifies the pulled
updater image digest. Before recreating anything it runs the target updater
image's offline storage normalizer once, as root in a container without a
network or Docker socket, over exactly the config root, release checkout and
`updater-state` volume. This hands the legacy root-owned state to the
unprivileged updater user and grants the fixed state group the access the
repair compose model needs. The repair compose invocations also use a
temporary override — never an edit to the installed checkout — so the
recreated updater mounts the checkout at the same absolute path the Docker
daemon uses and receives the Docker socket/state groups. Only then does the
installer recreate the updater service and wait for it to become healthy. It
does not edit the release checkout or the authoritative `OPENFLARE_IMAGE_TAG`
env pin.

Use an installer and target updater image from a release that ships this
repair helper. The already-published `v0.19.0` through `v0.19.2` updater
images do not contain it, so they cannot be successful repair targets for a
pre-`v0.19.0` installation. When one is selected anyway, a repair-aware
installer detects the missing helper before recreating the updater rather
than leaving it crash-looping on the root-owned state volume.

For releases before installer repair mode existed, the emergency manual
fallback is below. Do **not** edit the checkout or `OPENFLARE_IMAGE_TAG`
manually; the exported variable only overrides image interpolation for these
two Compose commands and leaves the authoritative env pin unchanged:

```sh
cd /opt/openflare
export OPENFLARE_IMAGE_TAG=v0.10.1

overlay_args=(-f /opt/openflare/docker-compose.all-in-one.containers.yml)
if grep -q '^OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1' /var/lib/openflare/.env; then
  overlay_args+=(-f /opt/openflare/docker-compose.all-in-one.standalone-containers.yml)
fi

compose=(
  docker compose
  --project-directory /opt/openflare
  --env-file /var/lib/openflare/.env
  -f /opt/openflare/docker-compose.all-in-one.yml
  "${overlay_args[@]}"
  --profile update
  --profile containers
)

"${compose[@]}" pull updater
"${compose[@]}" up -d --force-recreate --no-deps updater
unset OPENFLARE_IMAGE_TAG
```

Verify that only the updater moved forward:

```sh
docker inspect --format '{{.Config.Image}}' openflare-all-in-one-updater-1
# ghcr.io/becoolme/openflare-updater:v0.10.1
```

Then start the upgrade to `v0.10.1` from Console → Settings. The fixed updater
performs the normal checked-out release, env pin, pull, staged rollout,
rollback and digest-evidence path for the rest of the train.

## Installer/update mutual exclusion

The installer refuses to mutate a deployment while the updater is mutating it.
Because updater job records intentionally live in the container-internal
`/state` volume rather than the host config root, the installer cannot inspect
those files directly. When the fixed `openflare-all-in-one` updater container
is running, the installer instead executes a narrow localhost `/v1/status`
probe inside that container; the probe reads the bearer token from the
container secret and never places the token in host command-line arguments.

An active (`QUEUED`/`RUNNING` or future non-terminal) job fails the installer
with `E_UPDATER_ACTIVE`. An unacknowledged `INTERRUPTED` newest job fails with
`E_UPDATER_INTERRUPTED` until the operator performs the documented inspection
and acknowledgment. If the container is running but the probe cannot be
classified — restarting container, unreachable API, malformed response — the
installer fails closed with `E_UPDATER_STATE_UNKNOWN`; there is no interactive
override for unknown updater state.

This is deliberately a point-in-time exclusion, not a true distributed mutex:
the updater does not yet participate in the installer's `.install.lock`, so a
job can still be started immediately after a successful probe. Operators must
therefore start updates through the console/updater and must not launch an
installer rerun concurrently. The probe narrows the dangerous window and
prevents the common case of an installer starting while a job is already
active, but it does not claim perfect mutual exclusion.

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
- another update job is active, or the newest job is `INTERRUPTED` (updater
  restarted mid-job) and not yet acknowledged — interrupted jobs are never
  silently resumed, and the block lifts only through the explicit operator
  acknowledgment described above;
- the newest job pinned the deployment to its target but never converged
  (stranded desired-vs-observed evidence) and the request is for a different
  target — the recovery is the same-target resume or manual repair, never a
  second forward target on top;
- the running release-train containers disagree about their version
  (half-applied rollout — no honest rollback point exists) or carry no
  stable tag at all;
- the confirmation does not exactly match the target version.

## Operator runbook

**Enable:** use the supported reconfigure path instead of editing the env file
by hand (the installer treats `OPENFLARE_ENABLE_UPDATER` as the source of
truth, so the next reconfigure would revert a manual `COMPOSE_PROFILES` edit):

```sh
sudo ofctl upgrade --enable-updater                # enable, then start an upgrade
sudo ofctl install --reconfigure --enable-updater  # enable only
```

`ofctl upgrade --enable-updater` also reconciles the stack; if `ofctl` is not
installed on an older deployment, install the matching release's verified
`ofctl` asset first (see [operations](operations.md#operator-cli-ofctl)).

**Upgrade:** Console → Settings → Check for updates → review the included
release entries when available → type the exact target version to confirm. The
console may disconnect briefly while it is recreated; the page polls through
that window.

**If preflight reports missing required configuration:** do not edit files in
`/opt/openflare`. Run the release's installer/reconcile command or repair the
named key/file below `/var/lib/openflare`, then retry. The job intentionally
made no mutation.

**If preflight rejects `CONSOLE_AUTH_PASSWORD`:** replace only that value in
`/var/lib/openflare/.env` with a unique random password at least 16 characters
long, for example `openssl rand -hex 16`, and keep it different from
`PLANE_ADMIN_TOKEN`. Then retry the upgrade; its recreate applies the new value
to plane and console. If the current installation must use the new password
before the upgrade, recreate those two services after editing. The updater does
not print the old value.

**If the job fails with rollback succeeded:** services are on the old
release. Read the job log in the UI, fix the cause (often environmental —
disk, network), and retry when ready.

**If the updater restarted mid-job (job `INTERRUPTED`, updates blocked):**
inspect before acknowledging. Check which step the job reached, then verify
the checkout (`git -C /opt/openflare describe --tags`), the
`OPENFLARE_IMAGE_TAG` pin in `/var/lib/openflare/.env` and the actually
running container images/health tell one consistent story:

```sh
docker inspect --format '{{.Config.Image}}' $(docker compose   --project-directory /opt/openflare   --env-file /var/lib/openflare/.env   -f /opt/openflare/docker-compose.all-in-one.yml   ps -aq) 2>/dev/null | sort -u
```

If the pin is ahead of the running containers (pinned to the target, containers
still on the old version), the usual repair is simply to **acknowledge and
retry the same target** — the updater admits it as the recovery resume and
drives the deployment to convergence, with the rollback point set to the
observed running version. If instead the containers are _mixed_ (some old,
some new), preflight will refuse even the resume: converge everything onto
one version manually first — either `up -d` with the current pin or restore
the older pin/checkout — because there is no single version an automatic
rollback could return to. Only then acknowledge the interruption, asserting
you did that inspection:

```sh
docker compose \
  --project-directory /opt/openflare \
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

**If `updaterSelfRefresh` in the status payload is not `verified`:** the core
platform is fine — this is only about the updater sidecar itself. Confirm
what is running with
`docker inspect --format '{{.Image}}' $(docker compose --project-directory /opt/openflare -f /opt/openflare/docker-compose.all-in-one.yml ps -q updater)`.
Then recreate it manually — the operation is idempotent:

```sh
docker compose \
  --project-directory /opt/openflare \
  --env-file /var/lib/openflare/.env \
  -f /opt/openflare/docker-compose.all-in-one.yml \
  up -d updater
```

If `up -d` reports an error, the `failed` state's captured output in the
status payload is the starting point; the updater-state volume's
`<job-id>-self-refresh.json` marker carries the same evidence.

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
`<job-id>-postgres.sql.age` when `OPENFLARE_BACKUP_AGE_RECIPIENTS` is set
(the same public recipients that seal backup-runner artifacts), or as a
plaintext `<job-id>-postgres.sql` (mode 0600) when it is not. Without
recipients the update job log and `ofctl status` warn that the dump is
unencrypted; configure public recipients with
`sudo ofctl config set OPENFLARE_BACKUP_AGE_RECIPIENTS age1...` (or
`install.sh --reconfigure --backup-age-recipients age1...`) and keep the
identity offline. Restore it only into a consistent database of the matching
version. An encrypted dump needs the offline identity:

```sh
age -d -i openflare-backup.agekey <job-id>-postgres.sql.age \
  | docker compose ... exec -T postgres psql -U of of_plane
```

The updater never needs that identity: automatic rollback restores images,
the checkout and the env pin, and never reads the dump.

**Manual update without the panel** (or for unsupported deployments):
fetch tags, inspect the target release's
`apps/updater/release-requirements.json`, satisfy it outside the checkout,
checkout the target release, run its reconcile hook when present, pin
`OPENFLARE_IMAGE_TAG`, then `docker compose --env-file ... pull && up -d` —
the updater automates exactly this sequence with gates around it.

## Verifying the mechanism: the upgrade drill

`scripts/updater-drill.sh` rehearses the entire mechanism end-to-end against
real Docker — no mocks for the machinery under test:

- a local registry hosts tiny node-based images tagged as four fake releases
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
- scenario 2 upgrades to `v1.2.0` whose of-host image crashes on boot, and
  asserts: job `FAILED` at runtime, automatic rollback restoring `v1.1.0`
  content/health/env pin, and rollback reconcile restoring generated state;
- scenario 3 retries `v1.2.0` with a console password the target plane's real
  boot validator rejects, and asserts the preflight refusal names the setting
  and remediation without the value, with no backup, checkout, env write or
  running-service mutation;
- scenario 4 makes `v1.3.0` declare a missing required env key and config
  file, and asserts preflight failure with no backup, checkout, env write,
  generated-file creation or running-service mutation.

Everything is namespaced `updater-drill*`; a real deployment on the same
host is never touched. Run it after changing anything in
`apps/updater/lib/`:

```sh
docker build -f apps/updater/Dockerfile -t openflare-updater:test .
bash scripts/updater-drill.sh
```

## Previous-release upgrade e2e

The drill above proves the updater mechanics against synthetic releases. The
previous-release suite proves the stack an operator actually runs survives a
real release-to-release upgrade:

```sh
node scripts/e2e-upgrade.mjs --baseline <previous-tag> --candidate <candidate-tag>
node scripts/e2e-upgrade.mjs --baseline <previous-tag> --candidate <candidate-tag> --rollback
node scripts/e2e-upgrade.mjs --baseline <oldest-tag> --via <intermediate-tag> --candidate <candidate-tag>
node scripts/e2e-upgrade.mjs --baseline <oldest-tag> --via <intermediate-tag> --candidate <candidate-tag> --state-diff
```

It installs the baseline release from its published images, seeds data only
through the public management API, then starts the upgrade through the real
updater HTTP API and waits for the job to finish. With `--via`, the same
installation is upgraded through each intermediate release in ascending order
before the candidate, modelling a long-lived install that accumulated generated
configuration, secrets and volume state over several upgrades. Intermediate
hops use the updater's durable job engine directly: update admission correctly
refuses a target that is no longer the newest published train, but that target
was newest when the historical install originally passed through it. Those
hops still use the same job record, backup, checkout, reconcile, rollout and
self-refresh code and are polled through the job API. Every successful hop waits
for the detached updater self-refresh to verify before the next hop starts; the
final candidate hop starts through `POST /v1/update` like a direct upgrade:

- team, team member credential and a scoped API key;
- a Worker with a variable, a worker secret, and KV, D1 and R2 bindings;
- a custom hostname row;
- D1 and object-store probe rows written through the cell.

Before and after the upgrade it captures the same stable snapshot and fails
with an explicit diff when anything did not survive: API resources, the member
and API-key credentials, secret ciphertext, KV/D1/R2 values, the Worker ingress
response, row counts/checksums of the seeded tables, and audit-log continuity.
It also asserts that every release-train container converged to the candidate
image digest and that the updater left a Postgres backup/rollback point under
its `/state/backups` volume. With `--rollback`, it then requests the operator
rollback through `POST /v1/rollback`, waits for the rollback job to converge,
re-checks the seeded-data snapshot, baseline image digests and restored
legacy config permissions when the baseline predates #2000, and verifies the
rollback survived without data loss. If the plane schema changed between the
two releases, it records the intentional `ROLLBACK_REQUIRES_BACKUP` refusal
instead of treating the rollback as available.

With `--state-diff` (#2283), after the upgrade checks the harness renders a
fresh install of the candidate beside the upgraded one: the candidate env
template, the candidate reconcile hook and the candidate `storage-init` in a
separate compose project that starts no other service. A throwaway root
container with no network then snapshots both installs read-only, so no env
or secret value leaves it, and `scripts/upgrade/state-diff.mjs` fails on:

- an env key a fresh install writes that the upgraded `.env` lacks or leaves
  empty, classified by the candidate's `scripts/upgrade/env-sources.json`:
  consumer defaults, installer bookkeeping and keys of an opt-in feature
  that is off may be absent; an explicit empty generated key is an operator
  opt-out;
- a config-root file or directory that is missing, or differs in type,
  permission bits or group (the owner uid records which process wrote it and
  is not compared), and rendered `config/` content that differs after
  replacing every env value with its key name;
- a named volume root whose owner, group or mode differs;
- an effective compose service, image, secret, mount or non-empty service env
  value of a fresh install that the upgraded model lacks, which is how a
  missing generated key turns into a silently disabled feature.

Extra keys, files and services on the upgraded side are logged as legitimate
differences. Known-bad inputs for every comparator live in
`scripts/test/upgrade-state-diff.test.mjs`.

Every release publishes `upgrade-fixture.json` next to `image-digests.txt`, so
a replay uses the exact compose model, configuration manifest, env template and
digest evidence from that tag. Older tags without the asset are resolved from
the tagged checkout plus `image-digests.txt`; see
[`tests/upgrade/README.md`](../tests/upgrade/README.md).

`.github/workflows/upgrade-e2e.yml` runs on successful release publication and
nightly on `main`, upgrading the two previous stable releases directly to the
newest stable release. When two baselines are available it also runs a long-hop
leg from the older baseline through the newer one to the candidate, plus one
`--rollback` leg from the closest previous release. The long-hop leg (or the
only baseline leg when one baseline exists) runs with `--state-diff`.
Releases are read from the GitHub releases API: only published,
non-draft, non-prerelease releases that carry `image-digests.txt` are candidates
or baselines, so an unpublished tag never becomes a test leg. Release-image runs
for rc tags or branch builds are skipped. It never publishes. The survival comparator has a known-bad
self-check in `scripts/test/upgrade-survival.test.mjs`: a dropped row, changed
secret, missing object or reset audit log must fail the suite. The same step
runs `scripts/test/upgrade-state-diff.test.mjs`, so the fresh-install state
diff is proven to fail on known-bad drift before the real upgrade runs.

Still outside this first slice: container workloads with volumes, public TCP
ports, Traefik routers and issued certificates for custom domains, scheduled
backups and notification channels. Those resource families need their own
public-API seed and survival assertions before they can be added to the same
snapshot.

## Current integration boundary

This document describes the updater-side contract implemented in
`apps/updater`. The compose file and one-click installer now pass and mount
`OPENFLARE_ENV_FILE` and `OPENFLARE_CONFIG_ROOT`, migrate supported legacy
checkout env files, render generated Traefik configuration, and ship
`scripts/all-in-one-reconcile.mjs`. Future integration pieces must extend the
manifest whenever they introduce new required inputs or release-train images
(including the future gitdeploy services).
