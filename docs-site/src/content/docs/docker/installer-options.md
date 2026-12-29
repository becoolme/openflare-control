---
title: Installer options
description: Complete reference for every install.sh flag and environment variable, with types, defaults, requirements, exit codes and error codes.
---

This page is the full reference for `install.sh`. For a guided walkthrough, see [One-click install](/docker/one-click-install/).

## How inputs are resolved

- Every option can be given as a command-line flag, and most also as an environment variable. **Flags override environment variables.**
- The two Cloudflare tokens are the exception: they are accepted **only** as environment variables (or the hidden interactive prompt). Passing them as flags is refused with `E_CLI`.
- Unknown options fail with `E_CLI` (`unknown option`). Positional arguments are rejected.
- Boolean environment variables must be exactly `0` or `1`; anything else fails with `E_BOOL`.
- Because the installer runs as root, use `sudo -E` so your exported variables survive.

Usage:

```text
install.sh --release-tag vX.Y.Z --base-domain example.com --acme-email admin@example.com [options]
```

Concrete example (replace the domain and email with yours):

```sh
sudo -E bash install.sh --release-tag v0.17.0 --base-domain example.com --acme-email admin@example.com
```

## Required inputs

In non-interactive mode all of these must be supplied. In interactive mode, missing values are prompted for. A missing required input in non-interactive mode fails with `E_INPUT_REQUIRED` (exit 66).

| Flag | Environment variable | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `--release-tag TAG` (alias `--openflare-version`) | `OPENFLARE_VERSION` | string | none | The stable release to install, `vMAJOR.MINOR.PATCH`, at most 128 characters. Installer assets are published only for stable tags (no pre-release suffix), and the tag must equal the tag the `install.sh` asset was built for. |
| `--base-domain DOMAIN` | `OPENFLARE_BASE_DOMAIN` | hostname | none | Your base domain, for example `example.com`. Must be a fully qualified, lowercase name (not `localhost`). |
| `--acme-email EMAIL` | `OPENFLARE_ACME_EMAIL` | email | none | Contact address for certificate registration. The interactive prompt suggests `admin@<base-domain>`. |
| none | `OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN` | secret | none | Cloudflare token with **Zone Read**. Environment or hidden prompt only. |
| none | `OPENFLARE_CLOUDFLARE_DNS_API_TOKEN` | secret | none | Cloudflare token with **DNS Edit**. Environment or hidden prompt only. |

Both Cloudflare tokens must be 20 to 160 characters from `A-Z a-z 0-9 _ -`. They are stored as `0640` files under `<config-root>/secrets/`. See [DNS and Cloudflare](/docker/dns-cloudflare/) for how to create them.

## Domains and hostnames

| Flag | Environment variable | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `--worker-base-domain DOMAIN` | `OPENFLARE_WORKER_BASE_DOMAIN` | hostname | the base domain | Zone under which worker hostnames live. Workers get `<name>.<worker-base-domain>`, covered by one wildcard certificate. |
| `--console-host HOST` | `OPENFLARE_CONSOLE_HOST` | hostname | `console.<base-domain>` | Public hostname of the console. Must not equal the base domain apex or the worker base domain. |
| `--api-host HOST` | `OPENFLARE_API_HOST` | hostname | none (no API route) | Public hostname for the plane's `/api/internal/` path, used by remote cells. When unset, no API route exists at all. |
| `--no-api-host` | none | flag | n/a | Explicitly clears the API host, including one loaded from an existing env file. |
| `--public-ipv4 IP` | `OPENFLARE_PUBLIC_IPV4` | IPv4 address | auto-detected | Overrides public IP detection. Must still be a public address that the host owns locally. |

Hostname rules enforced by validation:

- Console, API and webhook hostnames must all be different from one another and must not be the apex or the worker base domain.
- A console, API or webhook name that sits one label under the worker base domain (for example `console.example.com` under `example.com`) is automatically added to the reserved worker labels so that no worker can take it.
- Names two or more labels deep under the worker base domain are rejected with `E_HOST_CONFLICT`.

## Paths

| Flag | Environment variable | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `--install-dir PATH` | `OPENFLARE_INSTALL_DIR` | absolute path | `/opt/openflare` | Where the release checkout is placed. |
| `--config-root PATH` | `OPENFLARE_CONFIG_ROOT` | absolute path | `/var/lib/openflare` | Root of generated configuration and secrets. Must be outside the checkout. |
| `--env-file PATH` | `OPENFLARE_ENV_FILE` | absolute path | `<config-root>/.env` | The Compose env file. Must be inside the config root. |
| `--traefik-static-config PATH` | `OPENFLARE_TRAEFIK_STATIC_CONFIG` | absolute path | `<config-root>/config/traefik.yml` | Where the rendered Traefik static configuration is written. |
| `--traefik-dynamic-dir PATH` | `OPENFLARE_TRAEFIK_DYNAMIC_DIR` | absolute path | `<config-root>/config/traefik-dynamic` | Where the rendered Traefik routes are written. |

The install directory, config root and env file must not be `/` and must not be symbolic links.

## DNS behavior

| Flag | Environment variable | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `--create-dns`, `--create-dns-records` | `OPENFLARE_CREATE_DNS_RECORDS=1` | boolean | `0` | Let the installer create the wildcard A record in Cloudflare when it is missing or wrong. It asks you to type `yes` first. It does not modify the exact console, API or webhook records. |
| `--no-create-dns-records` | `OPENFLARE_CREATE_DNS_RECORDS=0` | boolean | n/a | Turn record creation off. |
| `--skip-dns-check` | `OPENFLARE_SKIP_DNS_CHECK` | boolean | `0` | Skip the DNS record check. The final summary then contains `DNS_CHECK_SKIPPED`. |
| `--edge-mode MODE` | `OPENFLARE_CLOUDFLARE_EDGE_MODE` | `proxied` or `dns-only` | `proxied` | Proxy state for a wildcard record the installer creates. Pre-existing records always keep their state. |
| `--skip-cloudflare-ssl-check` | none | flag | n/a | Operator attestation for reconfigure/recovery when the token cannot read Cloudflare SSL state; skips the Universal SSL / Full (strict) check. |
| `--yes`, `--assume-yes` | `OPENFLARE_INSTALLER_ASSUME_YES` | boolean | `0` | Answer confirmation prompts with yes. In non-interactive mode, `--create-dns` requires `--yes`, otherwise the run fails with `E_DNS_CONFIRMATION`. |

DNS requirements and the meaning of the record checks are in [DNS and Cloudflare](/docker/dns-cloudflare/).

## Optional features

A Compose *profile* is an opt-in group of services: enabling a profile adds its services to the stack, and leaving it off keeps them out. The flags below switch profiles (and related behaviour) on and off.

| Flag | Environment variable | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `--enable-updater` | `OPENFLARE_ENABLE_UPDATER=1` | boolean | `0` | Enables the `update` Compose profile (the in-console updater). Mounts the Docker socket into the updater container. |
| `--disable-updater` | `OPENFLARE_ENABLE_UPDATER=0` | boolean | n/a | Turns the updater off. |
| `--enable-git-deploy` | `OPENFLARE_ENABLE_GIT_DEPLOY=1` | boolean | `0` | Enables the `gitdeploy` profile (GitHub push deploy). The GitHub App inputs below are optional (see that section). |
| `--disable-git-deploy` | `OPENFLARE_ENABLE_GIT_DEPLOY=0` | boolean | n/a | Turns push deploy off. |
| `--enable-containers` | `OPENFLARE_ENABLE_CONTAINERS=1` | boolean | `1` on a new install, else stored | Container template support (needs gVisor `runsc`; an installed `runsc` is registered with dockerd automatically). Without gVisor a new install leaves Containers, Standalone containers and image builds off with a warning; the explicit flag fails closed instead. Layers `docker-compose.all-in-one.containers.yml` onto the stack. |
| `--disable-containers` | `OPENFLARE_ENABLE_CONTAINERS=0` | boolean | n/a | Turns Containers support off. On a new install it also keeps the defaulted Standalone containers and image builds off. Refuses with `E_CONTAINERS_ROLLBACK_WORKERS` while active worker versions still declare containers. |
| `--disable-containers-with-active-workers` | `OPENFLARE_ALLOW_DISABLE_CONTAINERS_WITH_ACTIVE_WORKERS=1` | boolean | `0` | Disaster-recovery override for `--disable-containers` / `--reconfigure`: allow disabling Containers even when active worker versions still declare containers (or the plane cannot confirm that none do). Disabling can stop every worker in the affected team, so use it only when you deliberately accept that outage. |
| `--enable-builds` | `OPENFLARE_ENABLE_BUILDS=1` | boolean | follows Containers on a new install, else stored | Enables the `builds` profile (first-party image-build registry and build-runner) and bootstraps it end to end: generates the build-runner token and registry credential secret, renders the public registry route, and waits for the registry TLS material before finishing. Renders `BUILD_RUNNER_RUNTIME=runsc` for `shared` trust mode or `auto` for `single-owner`. The registry host defaults to `registry.<worker-base-domain>`; pass `--build-registry-host` to choose another. Adds `--allow-suid` to an installed `runsc` runtime registration. |
| `--disable-builds` | `OPENFLARE_ENABLE_BUILDS=0` | boolean | n/a | Turns image builds off and removes the `builds` profile. |
| `--enable-standalone-containers` | `OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1` | boolean | follows Containers on a new `single-owner` install, else stored | Long-running Standalone containers with their own domains. Requires `--enable-containers`; layers `docker-compose.all-in-one.standalone-containers.yml`. |
| `--disable-standalone-containers` | `OPENFLARE_ENABLE_STANDALONE_CONTAINERS=0` | boolean | n/a | Turns Standalone containers off. |
| `--trust-mode MODE` | `OPENFLARE_TRUST_MODE` | `single-owner` or `shared` | `single-owner` | `shared` keeps Standalone containers fail-closed on gVisor with enforced disk quotas. |
| `--standalone-runtime RUNTIME` | `OPENFLARE_STANDALONE_RUNTIME` | `runsc` or `runc` | `runsc` | `runc` has no sandbox and is for single-owner hosts only. |
| `--standalone-public-tcp-address ADDR` | `OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS` | IPv4 address, host name, or `off` | detected public IPv4 on a fresh install | Public TCP endpoints tenants dial for Standalone containers. `off` disables them; `--reconfigure` keeps the stored value. |
| `--standalone-public-tcp-ports MIN-MAX` | `OPENFLARE_STANDALONE_PUBLIC_TCP_PORTS` | port range, minimum ≥ 1024 | `20000-20999` | Host port pool for Standalone public TCP. |
| `--tcp-ingress-ports MIN-MAX` | `OPENFLARE_TCP_INGRESS_PORTS` | port range (minimum ≥ 1024, at most 8192 ports) or `off` | off | Host port range for [inbound TCP for Workers](/guides/worker-tcp-routes/). Renders `OF_TCP_INGRESS_PORTS` and the `tcpingress` profile (the `worker-tcp-ingress` service). Must not overlap the Standalone public TCP pool. `off` turns it off; `--reconfigure` keeps the stored value. |
| `--container-interceptor-image REF` | `OPENFLARE_CONTAINER_INTERCEPTOR_IMAGE` | digest-pinned `repo@sha256:…` | digest-pinned default | Egress interceptor image fronting tenant containers when Containers is enabled. |
| `--container-runtime RUNTIME` | `OPENFLARE_CONTAINER_RUNTIME` | `runsc` or `runc` | `runsc` | Runtime for Containers. |
| `--container-allow-runc-dev` | `OPENFLARE_CONTAINER_ALLOW_RUNC_DEV=1` | boolean | `0` | Dev only: permit `runc` (no sandbox) for Containers. |
| none | `OPENFLARE_UPDATE_CHANNEL` | `stable` or `rc` | `stable` | Update-discovery channel written to the env file for the in-console updater. Environment only. |

The installer translates these into the `COMPOSE_PROFILES` value in the env file: always `tls`, plus `update`, `gitdeploy`, `containers` and `builds` when enabled.

## Image build inputs

These apply only when image builds are on.

| Flag | Environment variable | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `--build-registry-host HOST` | `PLANE_BUILD_REGISTRY_HOST` | bare hostname | `registry.<worker-base-domain>` | Public hostname of the image-build registry. Must differ from the base domain apex, worker base domain and the console, API and webhook hosts. No port: remote cells reach the registry through the HTTPS edge on port 443, while the local build-runner uses the same name on the internal network. On `--reconfigure` the stored value is kept. |

The registry host gets its own exact-host certificate and edge route serving only the `/v2` registry API. Builds are off by default; [`--disable-builds`](#optional-features) turns them off again and leaves the generated secrets in place so re-enabling keeps the same credentials.

## GitHub push deploy inputs

These apply only with `--enable-git-deploy`. The GitHub App setup is described in [Git push deploy](/docker/git-push-deploy/).

| Flag | Environment variable | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `--github-webhook-host HOST` | `OPENFLARE_GITHUB_WEBHOOK_HOST` | hostname | `hooks.<base-domain>` | Public hostname that receives GitHub webhooks. |
| `--github-app-id ID` | `OPENFLARE_GITHUB_APP_ID` | number | none | Numeric GitHub App ID (legacy installer-supplied App). Optional: omit all three App inputs and create/connect the App in the console instead. If any one is supplied, all three are required. |
| `--github-app-private-key-path PATH` | `OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH` | file path | none | Host path to the App's private key PEM (legacy installer-supplied App only — see the App ID row above). Copied into the secrets directory. |
| `--github-webhook-secret-path PATH` | `OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH` | file path | none | Host path to a file holding the webhook secret (legacy installer-supplied App only — see the App ID row above). Copied into the secrets directory. |
| none | `OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE` | absolute path | `/var/lib/openflare-gitrunner/workspace` | Host directory for build checkouts. Must be outside `/opt/openflare` and `/var/lib/openflare` and contain no commas. If it already exists it must be owned by the runner uid `1000` (or legacy root) with mode `0700`. Environment only. |
| `--git-builder-egress MODE` | `OPENFLARE_GIT_BUILDER_EGRESS` | `internal` or `bridge` | `internal` | Network access for build containers. `internal` has no outbound access; `bridge` allows it. |
| `--git-builder-cpus N` | `OPENFLARE_GIT_BUILDER_CPUS` | positive decimal, at most 16 | `1` | CPU limit for a build container. |
| `--git-builder-memory SIZE` | `OPENFLARE_GIT_BUILDER_MEMORY` | integer plus `b`, `k`, `m` or `g` | `512m` | Memory limit for a build container. |
| `--git-builder-pids-limit N` | `OPENFLARE_GIT_BUILDER_PIDS_LIMIT` | integer 32 to 4096 | `128` | Process limit for a build container. |
| `--git-builder-timeout-ms N` | `OPENFLARE_GIT_BUILDER_TIMEOUT_MS` | integer 1000 to 3600000 | `600000` | Maximum build time in milliseconds. |
| `--git-verify-probe MODE` | `OPENFLARE_GIT_VERIFY_PROBE` | `public` or `off` | `public` | Whether the runner verifies a deployment by requesting the worker's public URL. |

These are saved to the env file as `GIT_BUILDER_*`, `GIT_RUNNER_VERIFY_PROBE` and related keys. See [Configuration](/docker/configuration/).

## Certificates and Traefik

| Flag | Environment variable | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `--acme-ca-server URL` | `OPENFLARE_ACME_CA_SERVER` | HTTPS URL | `https://acme-v02.api.letsencrypt.org/directory` | ACME directory to use. Point it at a staging or private CA for testing. |
| `--acme-ca-certificates LIST` | `OPENFLARE_ACME_CA_CERTIFICATES` | comma-separated host file paths | none | PEM files of CA certificates to trust for a private ACME server. Copied to `<config-root>/acme-ca/` and mounted read-only into Traefik. |
| `--acme-ca-server-name NAME` | `OPENFLARE_ACME_CA_SERVER_NAME` | string | none | TLS server name to use when contacting the ACME server. |
| `--import-acme-json PATH` | `OPENFLARE_IMPORT_ACME_JSON` | absolute file path | none | Import certificates from an existing Traefik `acme.json` after a successful install (install stage only). The input file is read-only and never modified. |
| `--import-acme-json-dry-run` | `OPENFLARE_IMPORT_ACME_JSON_DRY_RUN=1` | boolean | `0` | Report what `--import-acme-json` would import without storing certificates. Requires `--import-acme-json`. |
| `--no-import-acme-json-dry-run` | `OPENFLARE_IMPORT_ACME_JSON_DRY_RUN=0` | boolean | `0` | Turns off a dry run enabled through `OPENFLARE_IMPORT_ACME_JSON_DRY_RUN=1`. |
| `--traefik-log-level LEVEL` | `TRAEFIK_LOG_LEVEL` | `DEBUG`, `INFO`, `WARN`, `ERROR` | `WARN` | Traefik log verbosity. |
| `--reserved-worker-labels LIST` | `PLANE_RESERVED_WORKER_LABELS` | comma-separated labels | `console,api,www,mail,smtp,imap,pop,auth,admin,status,traefik,dashboard,hooks` | One-label names that workers may not claim under the worker base domain. |

See [TLS certificates](/docker/tls-certificates/) for how certificates are issued and renewed.

## Source and Docker

| Flag | Environment variable | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `--repo-url URL` | `OPENFLARE_REPO_URL` | URL or path | `https://github.com/becoolme/openflare-control.git` | Git repository to clone the release from. HTTPS, SSH, `file://` or an absolute path. Embedded credentials are rejected. An existing checkout's `origin` must match it. |
| `--install-docker` | `OPENFLARE_INSTALL_DOCKER=1` | boolean | `0` | Install Docker from Docker's apt repository when it is missing. Debian and Ubuntu only; the repository key is accepted only when its primary fingerprint matches the pinned Docker publishing key. |
| `--no-install-docker` | `OPENFLARE_INSTALL_DOCKER=0` | boolean | n/a | Never install Docker. |

## Run control

| Flag | Environment variable | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `--stage STAGE` | `OPENFLARE_INSTALLER_STAGE` | `preflight`, `checkout`, `configure`, `install` | `install` | Stop successfully after the named stage. See [stages](/docker/one-click-install/#stopping-early-with-stages). |
| `--preflight-only` | none | flag | n/a | Same as `--stage preflight`. |
| `--configure-only` | none | flag | n/a | Same as `--stage configure`. |
| `--dry-run` | `OPENFLARE_INSTALLER_DRY_RUN` | boolean | `0` | Validate and report without changing the host. |
| `--reconfigure` | `OPENFLARE_RECONFIGURE` | boolean | `0` | Load existing non-secret settings from the env file, so you only pass changes. Cannot change the release version. |
| `--non-interactive` | `OPENFLARE_INSTALLER_NON_INTERACTIVE` | boolean | `0` | Never prompt. Interactive mode otherwise requires a terminal at `/dev/tty`. |
| `--verbose`, `-v` | `OPENFLARE_INSTALLER_VERBOSE` | boolean | `0` | Print extra `debug:` lines. |
| `--installer-version` | none | flag | n/a | Print the installer's build identifier and exit. |
| `--help`, `-h` | none | flag | n/a | Print usage and exit. |
| `--host-change-backup MODE` | `OPENFLARE_HOST_CHANGE_BACKUP_MODE` | `stop` or `live` | `stop` | Back up Standalone container volumes before a host-level change (trust-mode/runtime switch): with the app stopped at rest, or live. |
| `--skip-host-change-backup` | `OPENFLARE_SKIP_HOST_CHANGE_BACKUP=1` | boolean | `0` | Skip that backup; requires confirmation and is called out in the final summary. |
| `--config FILE` | none | file path | none | Replay non-secret answers from a dotenv-syntax file. Secrets in the file are refused; supply them via environment or prompt. |
| `--repair-updater` | none | flag | n/a | Repair only the updater container using this installer's embedded release tag, then exit. |
| `doctor`, `--doctor` | none | subcommand/flag | n/a | Read-only post-install health report (DNS, TLS, edge/cell/plane links, backups, clock, disk, memory, containers); exits 1 on FAIL. Takes `--install-dir`, `--config-root`, `--env-file`. |
| `--backup-age-recipients LIST` | `OPENFLARE_BACKUP_AGE_RECIPIENTS` | comma-separated public keys | none | `age1…` (or `ssh-ed25519`/`ssh-rsa`) recipients backups are sealed to. Keep the identity offline. Empty disables encrypted backups. |

## Tuning environment variables

These have no flags.

| Environment variable | Type | Default | Description |
| --- | --- | --- | --- |
| `COMPOSE_WAIT_TIMEOUT_SECONDS` | integer 30 to 3600 | `300` | How long to wait for the stack to become healthy after `up`. |
| `INSTALLER_EDGE_POST_CHECK_ATTEMPTS` | integer 1 to 120 | `18` | Attempts of the public HTTPS console check. |
| `INSTALLER_EDGE_POST_CHECK_INTERVAL_SECONDS` | integer 0 to 30 | `5` | Seconds between those attempts. |
| `OF_PORT` | integer | `8080` | Loopback `of-host` port. |
| `WORKERS_DNS_PORT` | integer | `15353` | Loopback `worker-dns` port. |
| `OF_TLS_BIND` | IPv4 address | auto-detected with Standalone containers | Traefik 80/443 bind address; with Standalone containers this must be a specific local IPv4. |
| `CONSOLE_PUBLIC_ORIGIN` | `https://` origin | `https://<console host>` | Console origin for passkeys and emailed links; set it only when browsers open the console at another address. |
| `OPENFLARE_SCALE_TO_ZERO` | `0` or `1` | `1` | Hibernate idle tenants (scale-to-zero). |
| `OPENFLARE_SCALE_TO_ZERO_IDLE_MS` | integer | `600000` | Idle milliseconds before hibernation. |
| `OPENFLARE_BACKUP_ALLOW_PLAINTEXT` | `0` or `1` | `0` | Explicitly accept unencrypted backup artifacts. Only `1` is accepted; leave unset for encrypted backups. |
| `OPENFLARE_BACKUP_PG_DUMP_TIMEOUT_MS` | integer | `3600000` | `pg_dump` wedge bound in milliseconds. |
| `OPENFLARE_BACKUP_ARCHIVE_TIMEOUT_MS` | integer | `21600000` | Archive wedge bound in milliseconds. |
| `OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS` | integer | `30000` | Postgres connect timeout in milliseconds. |
| `OPENFLARE_BACKUP_PG_LOCK_TIMEOUT_MS` | integer | `300000` | Postgres lock timeout in milliseconds. |
| `OPENFLARE_BACKUP_JOB_TIMEOUT_MS` | integer | `28800000` | Whole local backup job bound in milliseconds. |

### Service resource limits

Every Compose service in the base file and the Containers/Standalone overlays
declares a conservative `deploy.resources.limits` set (`cpus`, `memory`,
`pids`). Each value is overridable through the matching env key:
`OPENFLARE_<SERVICE>_{CPUS,MEMORY,PIDS_LIMIT}`, where `<SERVICE>` is the
Compose service name uppercased with dashes replaced by underscores (for
example `OPENFLARE_OF_HOST_MEMORY`). Supply the override in the environment or
a `--config FILE` answer file before install/reconfigure, or change it later
with `ofctl config set KEY VALUE`; the installer persists it in `.env` and
Compose recreates the affected service. A CPU or memory value of `0` means no
limit. `of-host` defaults to `0` for both: it runs every tenant Worker and
Durable Object, so a container memory cap would OOM-kill all tenants at once
while the host still has free memory. Set `OPENFLARE_OF_HOST_CPUS` and
`OPENFLARE_OF_HOST_MEMORY` to cap it on a shared host. The defaults are:

| Service | CPUs (`_CPUS`) | Memory (`_MEMORY`) | PIDs (`_PIDS_LIMIT`) |
| --- | --- | --- | --- |
| `postgres` | `1.0` | `1G` | `512` |
| `plane` | `1.5` | `1G` | `512` |
| `console` | `1.0` | `512M` | `256` |
| `git-runner` | `1.0` | `512M` | `256` |
| `build-registry-upstream` | `0.5` | `256M` | `128` |
| `build-registry` | `1.0` | `512M` | `256` |
| `build-runner` | `1.0` | `512M` | `256` |
| `storage-init` | `0.5` | `256M` | `128` |
| `updater` | `1.0` | `512M` | `256` |
| `cell-init` | `0.5` | `512M` | `256` |
| `of-host` | `0` (no limit) | `0` (no limit) | `1024` |
| `cell-controller` | `1.0` | `512M` | `512` |
| `plane-loopback` | `0.25` | `64M` | `64` |
| `of-provider` | `1.0` | `512M` | `512` |
| `of-sql` | `1.0` | `1G` | `512` |
| `of-sql-follower` | `1.0` | `512M` | `512` |
| `worker-dns` | `0.25` | `128M` | `128` |
| `redis` | `1.0` | `512M` | `256` |
| `silo` | `1.0` | `1G` | `512` |
| `silo-init` | `0.5` | `256M` | `128` |
| `cell-router` | `1.0` | `512M` | `512` |
| `backup-runner` | `1.0` | `512M` | `256` |
| `tls-materializer` | `0.5` | `256M` | `256` |
| `traefik` | `1.0` | `512M` | `512` |
| `of-ingress-loopback` | `0.25` | `64M` | `64` |
| `of-container-agent` | `1.0` | `512M` | `512` |
| `of-container-runner` | `1.0` | `512M` | `512` |
| `of-container-gateway` | `0.5` | `256M` | `256` |
| `of-tcp-ingress` | `0.5` | `256M` | `256` |

These limits cover the service containers themselves. Build containers are
separate and remain bounded by `GIT_BUILDER_CPUS`, `GIT_BUILDER_MEMORY` and
`GIT_BUILDER_PIDS_LIMIT`; container templates have their own per-container
limits.

## What gets written to the env file

After a run, `<config-root>/.env` contains the resolved options under these names, so a later `--reconfigure` can read them back:

| Installer option | Key in the env file |
| --- | --- |
| `--release-tag` | `OPENFLARE_IMAGE_TAG` (the key the updater changes on upgrade) |
| `--worker-base-domain` | `OPENFLARE_WORKER_BASE_DOMAIN` and `WORKERS_DOMAIN` |
| `--console-host` | `OPENFLARE_CONSOLE_HOST` and `CONSOLE_HOST` |
| `--api-host` | `OPENFLARE_API_HOST` and `PLANE_API_HOST` |
| `--acme-email` | `OPENFLARE_ACME_EMAIL` and `OF_TLS_EMAIL` |
| `--enable-updater`, `--enable-git-deploy`, `--enable-builds` | `OPENFLARE_ENABLE_UPDATER`, `OPENFLARE_ENABLE_GIT_DEPLOY`, `OPENFLARE_ENABLE_BUILDS`, `BUILD_RUNNER_RUNTIME` and `COMPOSE_PROFILES` |
| `--git-builder-*` | `GIT_BUILDER_*` |
| `--git-verify-probe` | `GIT_RUNNER_VERIFY_PROBE` |

The installer also detects whether your DNS records are proxied by Cloudflare and records the result as `OPENFLARE_CLOUDFLARE_EDGE_MODE` (`dns-only`, `proxied` or `mixed`), with `OPENFLARE_TRAEFIK_TRUSTED_IPS` holding the Cloudflare address ranges Traefik should trust in the proxied modes. These two have no flags. The full list of keys is in [Configuration](/docker/configuration/).

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Success, or an early `--stage` or `--dry-run` finished cleanly. |
| `64` | Usage error (bad flag or value). |
| `65` | Invalid data or configuration found in your inputs or existing files. |
| `66` | A required input is missing. |
| `69` | A service or resource was unavailable (network, Docker, Cloudflare API, a timed-out wait). |
| `78` | Configuration error. |

Errors are printed to standard error as `error[E_CODE]: message`. Informational lines start with `info:`, warnings with `warn:`, and `--verbose` adds `debug:` lines.

## Common error codes

| Code | Meaning |
| --- | --- |
| `E_CLI` | Unknown option, unexpected argument, or a Cloudflare token passed as a flag. |
| `E_BOOL` | A boolean environment variable was not `0` or `1`. |
| `E_INPUT_REQUIRED` | A required input is missing in non-interactive mode. |
| `E_HOST_CONFLICT` | Console, API or webhook hostnames collide with each other, with the apex, or sit too deep under the worker base domain. |
| `E_PREFLIGHT_OS`, `E_PREFLIGHT_ARCH`, `E_PREFLIGHT_ROOT` | Not Linux, not amd64 or arm64, or not root. |
| `E_PREFLIGHT_RESOURCE` | Not enough memory or disk. |
| `E_PREFLIGHT_NETWORK`, `E_PREFLIGHT_CLOCK`, `E_PREFLIGHT_FIREWALL` | A required HTTPS destination is unreachable, the clock is off by more than 300 seconds, or the firewall blocks ports 80 or 443. |
| `E_DOCKER`, `E_DOCKER_COMPOSE`, `E_DOCKER_INSTALL` | Docker missing or inaccessible, Compose too old, or automatic Docker installation failed or is unsupported. |
| `E_PORT_BUSY` | Port 80 or 443 is in use. |
| `E_PUBLIC_IP`, `E_IPV4` | Public IP detection failed, or the address is not a usable public IPv4. |
| `E_IPV6_UNSUPPORTED` | An IPv6 record exists where only IPv4 is supported. |
| `E_CLOUDFLARE_TOKEN`, `E_CLOUDFLARE_PERMISSION`, `E_CLOUDFLARE_ZONE`, `E_CLOUDFLARE_DNS`, `E_CLOUDFLARE_CAA`, `E_CLOUDFLARE_SSL`, `E_CLOUDFLARE_API` | Cloudflare validation failures. See [DNS and Cloudflare](/docker/dns-cloudflare/). |
| `E_DNS_CONFIRMATION` | A DNS change was not confirmed, or `--create-dns` was used non-interactively without `--yes`. |
| `E_CHECKOUT_DIRTY` | Tracked files in the install directory were modified. |
| `E_ENV_FILE`, `E_LEGACY_ENV`, `E_ENV_RENDER` | Problems reading, migrating or rendering the env file. |
| `E_CONFIG_PATH`, `E_CONFIG_WRITE` | Unsafe path (root, symlink, wrong location) or a write failure. |
| `E_SECRET_FILE`, `E_SECRET_ROTATION`, `E_SECRET` | A secret file is unreadable, or exists with different content and would have to be rotated. |
| `E_GITDEPLOY_INPUT` | A push deploy input is missing or invalid. |
| `E_INSTALL_LOCK` | Another installer run holds the lock. |
| `E_COMPOSE_CONFIG`, `E_COMPOSE_PULL`, `E_COMPOSE_UP`, `E_IMAGE_DIGEST` | Compose validation, image pull, start-up or digest recording failed. |
| `E_CELL_INIT`, `E_SERVICE_HEALTH` | The cell init job failed, or a core service is not healthy. |
| `E_EDGE_POST_CHECK` | The public edge check failed. |
| `E_INTEGRATION_GAP` | The plan cannot be completed as requested, for example a dry-run plan with unimplemented integrations. |
| `E_RELEASE_UPGRADE_BYPASS` | A rerun targets a different release than the stored one. Installer reruns never upgrade/downgrade; use the updater. |

## Next

- Back to the guided flow: [One-click install](/docker/one-click-install/).
- The env-file keys these options write are listed in [Configuration](/docker/configuration/).
