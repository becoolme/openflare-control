---
title: Configuration reference
description: The main environment variables of the OpenFlare all-in-one Docker stack, grouped by service, plus how secrets are passed to containers as files.
---

All configuration of the Docker stack lives in one env file: `.env` in the compose directory for [manual setups](/docker/manual-compose/), or `<config-root>/.env` (default `/var/lib/openflare/.env`) for the [installer](/docker/one-click-install/). Compose substitutes these values into `docker-compose.all-in-one.yml`. This page covers the variables operators normally touch; the compose file also interpolates additional backup, image-build, advisory-feed and installer-policy variables (for example `OPENFLARE_BACKUP_*`, `PLANE_IMAGE_BUILDS`, `OPENFLARE_SCALE_TO_ZERO`) whose defaults are shown by `docker compose config`.

:::tip
You rarely need to edit most of these. The installer writes the keys it manages; the sections below tell you which are safe to change. After editing, apply changes by running `docker compose up -d` from the directory that holds the compose file and `.env` (or pass `--env-file <path>`); Compose recreates only the affected services, and you should see only those services reported as recreated.
:::

## Secrets as files (_FILE)

OpenFlare services do not take their master secrets as plain environment variables. Instead:

1. Compose defines named **secrets** and mounts each one into the container as a read-only file under `/run/secrets/<name>`.
2. The service receives an environment variable such as `PLANE_ADMIN_TOKEN_FILE=/run/secrets/plane_admin_token`, which points at that file.
3. The application reads the file at start-up.

This keeps secrets out of `docker inspect` environment listings and out of child processes' environments.

Rules applied by the plane when it reads a secret named `<NAME>`:

- `<NAME>_FILE` is preferred. If it is set, the plain `<NAME>` variable is ignored.
- A `_FILE` that cannot be read, or that is empty, is a hard error and the service refuses to start.
- If the `_FILE` is set but empty while the plain variable has a value, that is also an error. It will not silently fall back.
- Values are trimmed of surrounding whitespace, so a trailing newline in the file is fine.

### Where each secret comes from

| Secret (container file) | Source on the host | Used by |
| --- | --- | --- |
| `database_url` | File `<config-root>/secrets/database_url` | plane |
| `postgres_password` | File `<config-root>/secrets/postgres_password` | backup-runner |
| `plane_admin_token` | `PLANE_ADMIN_TOKEN` in `.env` | plane, console, cell-init |
| `plane_signing_secret` | `PLANE_SIGNING_SECRET` in `.env` | plane, cell-init |
| `plane_secrets_key` | `PLANE_SECRETS_KEY` in `.env` | plane |
| `console_auth_password` | `CONSOLE_AUTH_PASSWORD` in `.env` | console |
| `openflare_updater_token` | `OPENFLARE_UPDATER_TOKEN` in `.env` | updater |
| `plane_backup_token` | `PLANE_BACKUP_TOKEN` in `.env` | plane, backup-runner |
| `cloudflare_zone_api_token` | File `<config-root>/secrets/cloudflare_zone_api_token` | traefik |
| `cloudflare_dns_api_token` | File `<config-root>/secrets/cloudflare_dns_api_token` | traefik |
| `github_app_private_key` | File named by `OPENFLARE_GITHUB_APP_PRIVATE_KEY_SOURCE` | git-runner |
| `github_webhook_secret` | File named by `OPENFLARE_GITHUB_WEBHOOK_SECRET_SOURCE` | plane |
| `git_runner_token` | File named by `OPENFLARE_GIT_RUNNER_TOKEN_SOURCE` | plane, git-runner |

The three GitHub push-deploy sources (`github_app_private_key`, `github_webhook_secret`, `git_runner_token`) are optional. When push deploy is off they point at an empty placeholder file shipped in the repository, and the plane treats the feature as disabled.

Some values are still passed as plain environment variables because the underlying images expect them: `POSTGRES_PASSWORD`, `REDIS_PASSWORD`, `OF_CACHE_PURGE_TOKEN`, `OF_TRAFFIC_ANALYTICS_TOKEN`, `OF_R2_ACCESS_KEY`, `OF_R2_SECRET_KEY`, `OF_R2_BINDING_ACCESS_KEY`, `OF_R2_BINDING_SECRET_KEY`, and `OPENFLARE_UPDATER_TOKEN` for the console. (`PLANE_BACKUP_TOKEN` likewise lives in `.env` as the source of the file-backed `plane_backup_token` secret.) Protect the env file accordingly: mode `0640` with the fixed state group `10002` (never world-readable), never committed, never in a shared location.

### Minimum lengths and format

| Secret | Requirement |
| --- | --- |
| `PLANE_ADMIN_TOKEN` | At least 32 characters |
| `PLANE_SIGNING_SECRET` | At least 32 characters |
| `PLANE_SECRETS_KEY` | At least 32 characters |
| Git runner token | At least 32 characters, and must differ from the admin token |
| `REDIS_PASSWORD` | Only `A-Z a-z 0-9 . _ ~ -`; any other character makes Redis exit at start-up |
| Cloudflare tokens (installer) | 20 to 160 characters from `A-Z a-z 0-9 _ -` |

:::danger
`PLANE_SECRETS_KEY` encrypts secrets stored in the database. Back it up with the database and do not change it on a running installation. Rotating the other generated secrets by hand is not supported, and the installer refuses to do it for you (`E_SECRET_ROTATION`).
:::

## Global and compose-level variables

These are read by Compose itself. They are optional unless stated.

| Variable | Default | Description |
| --- | --- | --- |
| `COMPOSE_PROFILES` | none | Comma-separated profiles (opt-in groups of services) to enable (`tls`, `update`, `gitdeploy`, `builds`). The installer writes `tls[,update][,gitdeploy]` (plus `containers` when Containers support is enabled). |
| `OPENFLARE_REGISTRY` | `ghcr.io/becoolme` | Registry prefix for all OpenFlare images. |
| `OPENFLARE_IMAGE_TAG` | the release the checkout was built for | Tag for all OpenFlare images. The updater edits this key when you upgrade. |
| `OPENFLARE_CONFIG_ROOT` | none (required) | Host directory holding generated config and secret files. |
| `WORKERS_DOMAIN` | `workers.local` | Base domain of worker hostnames. Used by the plane, git-runner and the local DNS service. |
| `PLANE_RESERVED_WORKER_LABELS` | `console,api,www,mail,smtp,imap,pop,auth,admin,status,traefik,dashboard,hooks` | Single-label names workers may not claim. |
| `PLANE_BIND` | `127.0.0.1` | Host address the plane port (8787) binds to. |
| `CONSOLE_BIND` | `127.0.0.1` | Host address the console port (8788) binds to. |
| `OF_BIND` | `127.0.0.1` | Host address the edge HTTP port binds to. |
| `OF_PORT` | `8080` | Host port of the edge HTTP listener (container port stays 8080). |
| `OF_TLS_BIND` | `0.0.0.0` | Host address Traefik binds ports 80 and 443 to. |
| `WORKERS_DNS_PORT` | `15353` | Host port (loopback only) of the local worker DNS service. |
| `OPENFLARE_DNS_COREFILE` | `./contrib/worker-dns/Corefile` | CoreDNS configuration for the worker DNS service. |
| `OF_UID`, `OF_GID` | `10001` | User and group the cell services run as. |
| `OF_NET_SUBNET` | `172.31.42.0/24` | Subnet of the default network. |
| `OF_TRAEFIK_IP` | `172.31.42.250` | Fixed address of Traefik on the default network. |
| `OF_CELL_ROUTER_IP` | `172.31.42.248` | Fixed address of the cell-router on the default network; `cell-init` always adds it to of-host's trusted client-IP CIDRs. |
| `S3_IMAGE` | `pgsty/silo:RELEASE.2026-11-12T00-00-00Z@sha256:c20d112390b9a9ce8c11b8af95ad35bcaa62f4759663c09c936cd8d2b511f329` | Object storage image (tag plus digest pin). |
| `TRAEFIK_IMAGE` | `traefik:v3.7.20@sha256:8301d6f60957a422f98918aacf2b01482abde3e74ead3719aabdb7c64045fe28` | Traefik image (tag plus digest pin). |
| `OPENFLARE_CELL_CONTROLLER_IMAGE`, `OPENFLARE_PROVIDER_IMAGE` | `<registry>/openflare-cell-controller:<tag>` and `<registry>/openflare-provider:<tag>` | Override the cell controller and provider images. |

:::caution
Binding `PLANE_BIND`, `CONSOLE_BIND` or `OF_BIND` to a non-loopback address exposes an unencrypted port. The console sign-in is protected only by its password. On a public host, keep them on loopback and use the TLS profile. See [Security](/operations/security/).
:::

The installer's env file does not contain the bind, port, subnet or Traefik IP variables; they are optional overrides you can add yourself. If you change `OF_TRAEFIK_IP`, `OF_CELL_ROUTER_IP` or `OF_NET_SUBNET`, also review `OF_TRUSTED_CIDR` (below), whose default is the default Traefik address — `cell-init` always adds the cell-router address alongside it.

## Service resource limits

Every Compose service caps its own CPU, memory and process count with
`deploy.resources.limits`. Override a limit with
`OPENFLARE_<SERVICE>_{CPUS,MEMORY,PIDS_LIMIT}` in `.env` (or through
`ofctl config set KEY VALUE` / an installer `--config` answer file), using the
Compose service name uppercased with dashes replaced by underscores. For
example `OPENFLARE_PLANE_MEMORY=2G` raises the plane to 2 GiB and
`OPENFLARE_OF_HOST_PIDS_LIMIT=1024` changes the runtime process limit. The
defaults are deliberately conservative so one runaway service cannot starve
the host. A CPU or memory value of `0` means no limit; `of-host` defaults to
`0` for both because it runs every tenant Worker and Durable Object, and a
container memory cap would OOM-kill all tenants at once while the host still
has free memory. Set `OPENFLARE_OF_HOST_MEMORY` (for example `6G`) to cap it
on a shared host:

| Service | CPUs | Memory | PIDs |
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

These are container limits, not tenant quotas: build containers use the
`GIT_BUILDER_*` limits described under [Git push deploy](/docker/git-push-deploy/),
and each app/container template sets its own limits. After changing a value,
recreate the affected service (`docker compose up -d <service>` or the
installer/`ofctl` reconfigure path).

`of-host` also watches the memory of each tenant process. Above 512 MiB, a
tenant keeps running while the machine has free memory. It restarts when it
passes 2 GiB, or earlier when less than 512 MiB of memory is available. These
values are `maxRssBytes` and `[limits.rssBurst]` in
`deploy/docker/all-in-one/config/of-host.toml`. If you set
`OPENFLARE_OF_HOST_MEMORY`, the room left in the container counts as well.

## Database and queue (postgres, redis)

| Variable | Required | Description |
| --- | --- | --- |
| `POSTGRES_PASSWORD` | yes | Password of the `of` database user. Must match the password inside the `database_url` and `postgres_password` secret files. |
| `REDIS_PASSWORD` | yes | Password for Redis. Restricted character set, see above. |

The database user is `of` and the database is `of_plane`. These names are fixed.

## Plane

| Variable | Default | Description |
| --- | --- | --- |
| `PLANE_ADMIN_TOKEN` | required | Admin API token (32+ characters). Delivered as a file. |
| `PLANE_SIGNING_SECRET` | required | Signing secret (32+ characters). Delivered as a file. |
| `PLANE_SECRETS_KEY` | required | Encryption key for stored secrets (32+ characters). Delivered as a file. |
| `DATABASE_URL_FILE` | `/run/secrets/database_url` | Database connection string file. Required. |
| `PORT` | `8787` | Listen port (1 to 65535). Set by compose. |
| `PLANE_ASSET_DIR` | `/data/assets` in the container | Where worker assets are stored (volume `plane-assets`). |
| `PLANE_BUNDLE_DIR` | `/data/bundles` in the container | Where worker bundles are stored (volume `plane-bundles`). |
| `PLANE_DEFAULT_WORKER_DOMAIN` | `${WORKERS_DOMAIN}` | Default hostname suffix for new workers. |
| `PLANE_RESERVED_WORKER_LABELS` | see global table | Names that cannot be used for workers. |
| `GITHUB_WEBHOOK_SECRET_FILE` | empty | Webhook secret file. Without it the webhook endpoint is disabled. |
| `PLANE_GIT_RUNNER_TOKEN_FILE` | empty | Token shared with the git runner. |
| `PLANE_GIT_CATALOG_URL` | `http://git-runner:8791/catalog` | Where the plane reads the runner's catalog. Set by compose. |

The plane application also understands the settings below, but the all-in-one compose file does **not** pass them through, so setting them in `.env` has no effect unless you add them to the service's environment yourself (for example with a Compose override file):

| Variable | Default | Description |
| --- | --- | --- |
| `PLANE_MAX_BUNDLE_BYTES` | `134217728` (128 MiB) | Maximum upload size of a bundle. |
| `PLANE_OBJECT_STORE` | `dir` | `s3` keeps bundles, assets, Browser Run artifacts, D1 transfer files and container build uploads in an S3-compatible bucket instead of the plane's local volumes, so several plane processes can share them. Also set `PLANE_OBJECT_STORE_S3_{ENDPOINT,BUCKET,REGION,PREFIX}` and the `PLANE_OBJECT_STORE_S3_{ACCESS_KEY_ID,SECRET_ACCESS_KEY}` credentials (or their `_FILE` variants). See the operations guide's object store section. |
| `PLANE_MIGRATE_ON_BOOT` | `1` | Set to `0` to skip running database migrations at start. |
| `PLANE_LOG_RETENTION_DAYS` | `7` | Log retention (maximum 365). |
| `PLANE_OPS_RETENTION_DAYS` | `30` | Operations history retention (maximum 3650). |
| `PLANE_METRICS_RETENTION_DAYS` | `14` | Deprecated and ignored; metrics retention is set per bucket. Kept only so old env files do not break boot. |
| `PLANE_ASSET_RETENTION_DAYS` | `7` | Retention of unreferenced assets (maximum 3650). |
| `PLANE_PUBLICATION_KEEP` | `20` | Publications kept per worker (maximum 10000). |
| `PLANE_RETENTION_SWEEP_MS` | `3600000` | Interval of the retention sweep (1 h); `0` disables it, otherwise at least `60000`. |

## Console

| Variable | Default | Description |
| --- | --- | --- |
| `PLANE_URL` | `http://plane:8787` | Internal plane address. Set by compose. |
| `PLANE_ADMIN_TOKEN_FILE` | `/run/secrets/plane_admin_token` | Token the console uses to call the plane. |
| `CONSOLE_AUTH_PASSWORD_FILE` | `/run/secrets/console_auth_password` | Console login password. The user name is `admin`. |
| `OPENFLARE_UPDATER_URL` | `http://updater:8790` | Updater address, used by the upgrade feature. |
| `OPENFLARE_UPDATER_TOKEN` | empty | Token for the updater, passed as an environment variable. |
| `PORT` | `8788` | Listen port. Set by compose. |

## Cell services

### cell-init

| Variable | Default | Description |
| --- | --- | --- |
| `OF_CELL_ID` | `local` | Identifier of the cell created in the plane. |
| `OF_TRUSTED_CIDR` | `172.31.42.250/32` | Address range treated as the trusted proxy (the default Traefik address). The cell-router address (`OF_CELL_ROUTER_IP`) is always added alongside it. |
| `OF_CELL_ROUTER_IP` | `172.31.42.248` | Fixed cell-router address inside `OF_NET_SUBNET`. |
| `OPENFLARE_SCALE_TO_ZERO` / `OPENFLARE_SCALE_TO_ZERO_IDLE_MS` | `1` / `600000` | Scale-to-zero policy rendered into the cell config: hibernate idle tenants after the idle interval. |
| `OPENFLARE_CLOUDFLARE_EDGE_MODE` | `dns-only` | `dns-only`, `proxied` or `mixed`. Controls whether Cloudflare's proxy sits in front of the edge. |
| `OPENFLARE_TRAEFIK_TRUSTED_IPS` | empty | Cloudflare address ranges Traefik trusts for forwarded headers. Must be empty in `dns-only` and set in `proxied` or `mixed`. |
| `OF_R2_BUCKET` | `of-r2` | Name of the object-storage bucket. |

### Edge host, controller and provider

| Variable | Default | Description |
| --- | --- | --- |
| `OF_CACHE_PURGE_TOKEN` | required | Token authorising cache purge calls. |
| `OF_CACHE_UPPER_URL` | empty | Optional upstream cache URL for the edge host. |
| `OF_KVROCKS_URL` | `redis://:${REDIS_PASSWORD}@redis:6379` | Key-value store URL used by the controller and provider. |
| `OF_R2_BINDING_ACCESS_KEY` | required | Access key given to workers' object-storage bindings. |
| `OF_R2_BINDING_SECRET_KEY` | required | Secret key for the same bucket identity. |

### Object storage (silo)

| Variable | Required | Description |
| --- | --- | --- |
| `OF_R2_ACCESS_KEY` | yes | Root access key of the storage service. |
| `OF_R2_SECRET_KEY` | yes | Root secret key of the storage service. |
| `OF_R2_BUCKET` | no (`of-r2`) | Bucket created at start-up. |
| `S3_IMAGE` | no | Image override. |

The two `OF_R2_BINDING_*` keys are a separate, restricted identity created by `silo-init`. Keep them different from the root keys.

## Edge (Traefik, public TLS)

These apply to the `tls` profile and are written by the installer.

| Variable | Description |
| --- | --- |
| `OPENFLARE_TRAEFIK_STATIC_CONFIG` | Host path of the rendered Traefik static config. |
| `OPENFLARE_TRAEFIK_DYNAMIC_DIR` | Host directory of the rendered routes and certificates configuration. |
| `OPENFLARE_BASE_DOMAIN` | Base domain. |
| `OPENFLARE_WORKER_BASE_DOMAIN` | Worker base domain (same value as `WORKERS_DOMAIN`). |
| `OPENFLARE_CONSOLE_HOST`, `CONSOLE_HOST` | Console hostname (same value in both keys). |
| `CONSOLE_PUBLIC_ORIGIN` | Console origin as browsers open it, used for passkeys and emailed links. Default `https://<OPENFLARE_CONSOLE_HOST>`; set it only when browsers use another address. Changing it invalidates registered passkeys. |
| `OPENFLARE_API_HOST`, `PLANE_API_HOST` | Optional API hostname. |
| `OPENFLARE_PUBLIC_IPV4` | Public IPv4 address detected or supplied. |
| `OPENFLARE_ACME_EMAIL`, `OF_TLS_EMAIL` | Certificate contact address. |
| `OPENFLARE_ACME_CA_SERVER` | ACME directory URL. |
| `OPENFLARE_ACME_CA_CERTIFICATES`, `OPENFLARE_ACME_CA_SERVER_NAME` | Optional, for a private ACME server. |
| `TRAEFIK_LOG_LEVEL` | `DEBUG`, `INFO`, `WARN` or `ERROR`. |
| `OPENFLARE_CREATE_DNS_RECORDS` | Whether the installer may create the wildcard record. |
| `CF_ZONE_API_TOKEN_FILE`, `CF_DNS_API_TOKEN_FILE` | In-container paths of the Cloudflare token files (`/run/secrets/...`). |

Details on certificates and DNS are on the [TLS certificates](/docker/tls-certificates/) and [DNS and Cloudflare](/docker/dns-cloudflare/) pages.

## Installer bookkeeping keys

Also written by the installer: `OPENFLARE_INSTALL_DIR`, `OPENFLARE_ENV_FILE`, `OPENFLARE_ENABLE_UPDATER` and `OPENFLARE_ENABLE_GIT_DEPLOY`. These record the installation paths and your choices so that `--reconfigure` can read them back. See [Installer options](/docker/installer-options/).

## Updater

| Variable | Default | Description |
| --- | --- | --- |
| `OPENFLARE_UPDATER_TOKEN` | required with the `update` profile | Shared token between console and updater. Delivered to the updater as a file. |
| `UPDATER_PORT` | `8790` | Listen port inside the network. Not published. |
| `OPENFLARE_REGISTRY` | see global table | Registry the updater pulls from. |
| `OPENFLARE_REPO_DIR` | install directory (`/opt/openflare`; `/openflare` when unset) | Mount point of the compose directory in the container; the installer sets it to the absolute checkout path so compose bind sources resolve identically on the client and daemon. |
| `OPENFLARE_STATE_DIR` | `/state` | State directory (volume `updater-state`). |
| `OPENFLARE_ENV_FILE` | `/var/lib/openflare/.env` | Env file the updater edits. |
| `OPENFLARE_CONFIG_ROOT` | from `.env` | Config root, bind-mounted at the same absolute path. |

The updater changes only the `OPENFLARE_IMAGE_TAG` key, atomically. Because of that, the env file must be reachable through a directory bind mount. See [Upgrades](/operations/upgrades/).

## Git runner (push deploy)

| Variable | Default | Description |
| --- | --- | --- |
| `OPENFLARE_GITHUB_APP_ID` | required | Numeric GitHub App ID. |
| `OPENFLARE_GITHUB_WEBHOOK_HOST` | `hooks.<base-domain>` | Hostname receiving GitHub webhooks. |
| `GITHUB_APP_PRIVATE_KEY_FILE` | `/run/secrets/github_app_private_key` | Private key file. |
| `GIT_RUNNER_TOKEN_FILE` | `/run/secrets/git_runner_token` | Token for talking to the plane. |
| `GIT_RUNNER_ID` | `all-in-one` | Stable logical runner identity. Keep it unchanged across runner recreation and unique among concurrent runners sharing the plane or Docker host. |
| `GIT_RUNNER_WORKSPACE_ROOT` | `/var/lib/openflare-gitrunner/workspace` | Build checkout directory. Mounted from the same path on the host (`OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE`). |
| `GIT_BUILDER_EGRESS` | `internal` | `internal` or `bridge`. |
| `GIT_BUILDER_CPUS` | `1` | CPU limit per build. |
| `GIT_BUILDER_MEMORY` | `512m` | Memory limit per build. |
| `GIT_BUILDER_PIDS_LIMIT` | `128` | Process limit per build. |
| `GIT_BUILDER_TIMEOUT_MS` | `600000` | Build timeout. |
| `GIT_RUNNER_VERIFY_PROBE` | `public` | `public` or `off`. |
| `GIT_RUNNER_COMMIT_STATUS` | `1` | Whether commit status is reported back to GitHub. |
| `GIT_RUNNER_CATALOG_PORT` | `8791` | Internal catalog port. |
| `CONSOLE_BASE_URL` | `https://<console-host>` | Link target used in status reports. |

The runner container itself defaults to 1 CPU, 512 MB of memory and 256 processes (`OPENFLARE_GIT_RUNNER_CPUS`, `OPENFLARE_GIT_RUNNER_MEMORY`, `OPENFLARE_GIT_RUNNER_PIDS_LIMIT`). Build containers are separate and use the `GIT_BUILDER_*` limits. See [Git push deploy](/docker/git-push-deploy/).

## Related pages

- [Installer options](/docker/installer-options/)
- [Manual Compose setup](/docker/manual-compose/)
- [Services and ports](/docker/services-and-ports/)
- [Security](/operations/security/)
