---
title: Manual Compose setup
description: Run the OpenFlare all-in-one stack by hand with Docker Compose, generate the .env file, pin image tags, use profiles, or build the images from source.
---

The [one-click installer](/docker/one-click-install/) is the recommended path for a public, TLS-enabled server. If you only want to try OpenFlare on your own machine, or you want full control over every file, you can run the same Compose stack directly.

The stack is defined in `docker-compose.all-in-one.yml` in the control repository. Its Compose project name is fixed to `openflare-all-in-one`.

:::note
Without any profile, the stack runs in **loopback mode**: every published port binds to `127.0.0.1`, there is no TLS and no public hostname. For a public server with certificates, use the installer, or follow [Public TLS by hand](#public-tls-by-hand) below.
:::

## Prerequisites

- Docker Engine with the Compose v2.20 or newer plugin, `git`, and `cosign` (for verifying the signed release compose bundle). (Engine v23 or newer is additionally required if you enable the `tls` profile, for its `create_host_path: false` bind mounts.)
- Node.js (any currently supported release), only to run the helper scripts (`all-in-one-setup.mjs`, `all-in-one-local-dns.mjs`, `hello-all-in-one.mjs`) and to fetch `workerd` for a source build.
- A checkout of the control repository at the release you want to run.
- Release images are published for **linux/amd64 and linux/arm64**, so no emulation or platform pinning is needed on either architecture. Other architectures need [a source build](#building-from-source).

## Get the verified compose bundle

When you run published release images (the default), do not use the mutable tag-only compose defaults directly. Follow step 1 of the [Quickstart](/getting-started/quickstart/), then return here. That step clones the exact release tag, verifies the sigstore-signed digest record and commit binding, verifies the `openflare-compose.tar.gz` sha256 bound into that record, and extracts the stamped files under `../openflare-release-<release-tag>/compose` beside the checkout.

The rest of this page uses this shell variable for the verified base compose file:

```bash
release_tag=vX.Y.Z   # the exact tag verified in Quickstart step 1
compose_file=../openflare-release-$release_tag/compose/docker-compose.all-in-one.yml
```

Run Compose from the checkout root and pass `--project-directory .` with `-f "$compose_file"`. The project-directory argument is required because relative helper paths and `.env` belong to the checkout, while the compose file itself lives in the verified bundle directory. Use the same two arguments for every Compose command. When you layer an overlay, use the matching stamped copy from the same directory (for example `../openflare-release-$release_tag/compose/docker-compose.all-in-one.containers.yml`).

The source-build section below is the exception: its development overlay intentionally replaces the published images with locally built `:local` images.

## Step 1: generate the .env file

From the checkout:

```bash
node scripts/all-in-one-setup.mjs
```

You should see three `wrote … (mode 0600)` lines (for `.env`, the `database_url` secret file and the `postgres_password` secret file), followed by "next:" hints.

This writes `.env` in the checkout root with mode `0600`; the `--project-directory .` Compose argument makes it the interpolation input even though the verified compose file is stored beside the checkout. It refuses to overwrite an existing `.env` (it exits with an error) unless you pass `--force`.

The script generates random values for the secrets:

| Variable | Random bytes (hex-encoded) |
| --- | --- |
| `PLANE_ADMIN_TOKEN` | 32 |
| `PLANE_SIGNING_SECRET` | 32 |
| `PLANE_SECRETS_KEY` | 32 |
| `CONSOLE_AUTH_PASSWORD` | 16 |
| `POSTGRES_PASSWORD` | 16 |
| `REDIS_PASSWORD` | 16 |
| `OPENFLARE_UPDATER_TOKEN` | 32 |
| `PLANE_BACKUP_TOKEN` | 32 |
| `OF_CACHE_PURGE_TOKEN` | 32 |
| `OF_TRAFFIC_ANALYTICS_TOKEN` | 32 |
| `OF_R2_ACCESS_KEY` | 16 |
| `OF_R2_SECRET_KEY` | 32 |
| `OF_R2_BINDING_ACCESS_KEY` | 16 |
| `OF_R2_BINDING_SECRET_KEY` | 32 |

It also:

- sets `OPENFLARE_CONFIG_ROOT` to `.aio-config` inside the checkout;
- writes `.aio-config/secrets/database_url` (`postgresql://of:<password>@postgres:5432/of_plane`) and `.aio-config/secrets/postgres_password` (the same password for `backup-runner`), both mode `0600` in a `0700` directory and chowned to `1000:1000` when run as root;
- adds commented hints for optional settings such as `COMPOSE_PROFILES`, `OPENFLARE_REGISTRY`, `OPENFLARE_IMAGE_TAG`, `OF_BIND`, `CONSOLE_HOST` and `OF_TLS_EMAIL`.

The generated `.env` contains every secret in plain text. Do not commit it. See [Configuration](/docker/configuration/) for every variable.

### Upgrading an older .env

```bash
node scripts/all-in-one-setup.mjs --upgrade-env
```

`--upgrade-env` reads the release manifest's `generatedSecrets` list and adds exactly those keys when your file lacks them: `PLANE_ADMIN_TOKEN`, `CONSOLE_AUTH_PASSWORD`, `REDIS_PASSWORD`, `OPENFLARE_UPDATER_TOKEN`, `PLANE_BACKUP_TOKEN`, `OF_CACHE_PURGE_TOKEN`, `OF_TRAFFIC_ANALYTICS_TOKEN` and the four `OF_R2_*` object-storage keys. It also adds missing deployment paths (`OPENFLARE_CONFIG_ROOT` and `OPENFLARE_INSTALL_DIR`) and a commented `COMPOSE_PROFILES` hint. Existing assignments are never overwritten — including an explicitly empty `OF_TRAFFIC_ANALYTICS_TOKEN`, which remains a supported analytics opt-out — and data-protecting secrets such as `POSTGRES_PASSWORD`, `PLANE_SIGNING_SECRET` and `PLANE_SECRETS_KEY` are never invented. It regenerates the `database_url` and `postgres_password` secret files from your existing `POSTGRES_PASSWORD`, and fails if that variable is missing.

## Step 2: understand the image pin

The verified compose bundle already renders first-party images as `<release-tag>@sha256:<digest>` references. The exact tag remains readable as the release coordinate, while the digest is the immutable content that Docker pulls. Do not use `OPENFLARE_IMAGE_TAG` to point this checkout at a different release: repeat the verified download and extraction for that release instead. If you set the variable at all, it must remain the same exact tag named by the checkout and bundle.

Images come from `${OPENFLARE_REGISTRY}` (default `ghcr.io/becoolme`). Keep that default if you want the release evidence to apply; a mirror is an advanced manual configuration and must serve exactly the same digests.

Third-party images (`postgres:16`, `redis:7-alpine`, `coredns/coredns:1.12.2`, `alpine/socat:1.8.0.3`, and — under the `builds` profile — `distribution/distribution:3.0.0`) are fixed in the compose file, each pinned by digest as well as tag. The object-storage image and Traefik can be overridden with `S3_IMAGE` and `TRAEFIK_IMAGE`, and the cell controller and provider with `OPENFLARE_CELL_CONTROLLER_IMAGE` and `OPENFLARE_PROVIDER_IMAGE`. See [Services and ports](/docker/services-and-ports/).

## Step 3: choose profiles

Optional parts of the stack are Compose *profiles* (opt-in groups of services: a profile's services start only when the profile is enabled). Set them in `.env` or on the command line:

| Profile | Adds | Notes |
| --- | --- | --- |
| `tls` | `traefik` | Public HTTPS on ports 80 and 443. Needs rendered Traefik files and Cloudflare token files, see [Public TLS by hand](#public-tls-by-hand). |
| `update` | `updater` | The in-console upgrader. Mounts the Docker socket; it expects the installer-managed external env-file layout, not the quickstart `.env`-in-checkout layout. |
| `gitdeploy` | `git-runner` | GitHub push deploy. Mounts the Docker socket and launches build containers. See [Git push deploy](/docker/git-push-deploy/). |
| `builds` | `build-registry`, `build-registry-upstream`, `build-runner` | First-party image builds. `build-registry` publishes a loopback port (default `127.0.0.1:5000`); `build-runner` mounts the Docker socket. This profile is not sufficient by itself: it also needs `PLANE_IMAGE_BUILDS=1`, a registry host and file-backed secret/TLS wiring. See [Containers, Apps and image builds](#containers-apps-and-image-builds). |

```bash
# in .env
COMPOSE_PROFILES=update
# or per command
docker compose --project-directory . -f "$compose_file" --profile update up -d
```

The compose file also defines a `failover` profile (a second SQL service used by the project's own CI). It is not intended for self-hosters; leave it off.

### Containers, Apps and image builds

Container workers and standalone containers (Projects/Apps) are **not** profile-only optional services. They need the Containers overlay, Docker Compose v2.24.4 or newer, host networking, `NET_ADMIN` in the container supervisors, the host Docker socket group, a digest-pinned egress interceptor and normally gVisor. Standalone containers need a second overlay, which carries their own enable switch into `cell-init`; image builds independently need the `builds` profile plus the registry hostname and file-backed token, credential-secret and TLS wiring.

:::caution[Containers overlays are Linux-only]
The control-plane all-in-one Containers/Standalone overlays are supported on Linux with a rootful Docker daemon. They are not supported on macOS Docker services — including the macOS/Docker Desktop loopback path and OrbStack or another VM-backed Docker service — even though the base manual-compose stack itself works there. Use a Linux host (the installer is the supported production path) when you need Container workers or Apps.
:::

Before enabling any of these, follow the complete manual contract in [Containers: Manual Compose, Apps and image builds](/guides/containers/#manual-compose-containers-apps-and-image-builds). It gives the exact overlay order, both enable switches, the exact interceptor image coordinate, the trust-mode/runtime requirements, the three file-backed build secret families and the private-CA/host-trust steps. Do not infer those values from installer scripts or stop after adding `--profile builds`/`--profile containers`.

## Step 4: start the stack

Run from the repository root:

```bash
docker compose --project-directory . -f "$compose_file" up -d
```

You should see containers being created and started (the first run also pulls images, so it can take a few minutes); step 5 below confirms everything is healthy. Without `--env-file`, Compose reads `.env` from the project directory (the checkout root in these commands). Compose resolves dependencies for you, so the order is:

1. `postgres`, `redis`, `silo` start and become healthy; `silo-init` creates the bucket and its policy and user, then exits.
2. `plane` starts once Postgres is healthy.
3. `console` starts once the plane has started.
4. `cell-init` runs once the plane is healthy. It creates the cell, issues its pull token, renders the cell configuration and exits.
5. `of-sql` and `of-host` start after `cell-init` completes.
6. `cell-controller`, `plane-loopback` and `of-provider` attach to the host's network namespace and start after `of-host` is healthy.
7. `cell-router` starts once the plane is healthy and `cell-init` has completed; `backup-runner` starts once the plane and Postgres are healthy.
8. With profiles: `traefik` after the console and host have started, plus `tls-materializer` after the plane has started; `updater`; `git-runner` after the plane is healthy; the `builds` services after the plane is healthy.

`cell-init` runs on every `up`. It never overwrites existing files, so rerunning is safe, but it also means shared secrets are not rotated by re-running.

## Step 5: verify

```bash
docker compose --project-directory . -f "$compose_file" ps
```

Services with health checks should report `healthy`; `cell-init` and `silo-init` exit after finishing (that is normal).

Open the console at `http://127.0.0.1:8788` and sign in on the sign-in form. The user name is `admin`; the password is `CONSOLE_AUTH_PASSWORD` from `.env`.

To check the edge end to end, deploy a worker in the console and request it with a `Host` header, using that worker's hostname:

```bash
curl -H "Host: <worker-hostname>" http://127.0.0.1:8080/
# concrete example, for a worker named demo with the default domain:
curl -H "Host: demo.workers.local" http://127.0.0.1:8080/
```

You should see your worker's response body (not a 404).

The repository also includes helper scripts. `scripts/all-in-one-local-dns.mjs` prepares local name resolution (see [Local hostnames](/docker/local-hostnames/)) and `scripts/hello-all-in-one.mjs` deploys a sample worker and checks its response with an explicit `Host` header, so the proof needs no DNS setup.

## Public TLS by hand

Enabling the `tls` profile starts Traefik, which is deliberately strict: it needs files that the installer normally renders, and fails to start without them.

- The static config (`OPENFLARE_TRAEFIK_STATIC_CONFIG`, default `/var/lib/openflare/config/traefik.yml`) and the dynamic directory (`OPENFLARE_TRAEFIK_DYNAMIC_DIR`) must already exist on the host. They are mounted read-only and Compose will not create them.
- `${OPENFLARE_CONFIG_ROOT}/acme-ca` must exist (it is mounted read-only).
- The two Cloudflare token files must exist under `${OPENFLARE_CONFIG_ROOT}/secrets/` as `cloudflare_zone_api_token` and `cloudflare_dns_api_token`.
- `.env` must define the hostnames and ACME settings the rendered files refer to.

Producing all of this by hand means reproducing the installer's rendering. Unless you have a specific reason, run the installer instead, optionally with `--configure-only` or `--dry-run` first. See [One-click install](/docker/one-click-install/), [TLS certificates](/docker/tls-certificates/) and [DNS and Cloudflare](/docker/dns-cloudflare/).

## Building from source

A second compose file, `docker-compose.all-in-one.dev.yml`, replaces the published images with locally built ones. All of them are tagged `:local` and are never pulled.

| Service | Local image | Built from |
| --- | --- | --- |
| `plane`, `cell-init` | `openflare-plane:local`, `openflare-cell-init:local` | the control repository |
| `console` | `openflare-console:local` | the control repository |
| `updater` | `openflare-updater:local` | the control repository |
| `of-host` | `openflare-cell-host:local` | the runtime repository |
| `cell-controller` | `openflare-cell-controller:local` | the runtime repository |
| `of-provider` | `openflare-cell-provider:local` | the runtime repository |
| `of-sql`, `of-sql-follower` | `openflare-cell-sql:local` | the runtime repository |
| `cell-router` | `openflare-cell-router:local` | the control repository |
| `backup-runner` | `openflare-backup-runner:local` | the control repository |
| `tls-materializer`, `build-registry` | `openflare-tls-materializer:local`, `openflare-build-registry:local` (plane image) | the control repository |
| `build-runner` | `openflare-build-runner:local` | the control repository |
| `git-runner` | `openflare-git-runner:local` | the control repository |

The runtime (Rust) images build from a second repository checked out next to the control repository (override the location with `OPENFLARE_DIR`, default `../openflare`). Run this from the control repository root; `of-fetch-workerd.mjs` downloads the pinned `workerd` binary and prints its path and SHA-256 checksum (the value you export on the next line):

```bash
git clone https://github.com/becoolme/openflare.git ../openflare
git -C ../openflare checkout "$(cat OPENFLARE_CONTRACT_REV)"
node scripts/of-fetch-workerd.mjs --arch linux-x64     # or linux-arm64
export WORKERD_SHA256=<value printed by the previous command>
docker compose -f docker-compose.all-in-one.yml \
  -f docker-compose.all-in-one.dev.yml up -d --build
```

`of-fetch-workerd.mjs` prints the checksum of the downloaded `workerd` binary; export it as `WORKERD_SHA256` before building. Instead of repeating `-f` flags, you can set `COMPOSE_FILE=docker-compose.all-in-one.yml:docker-compose.all-in-one.dev.yml` in your shell.

## Stopping and removing

:::caution
Read the table below before running anything: the last row, `down -v`, is irreversible — it deletes every named volume (database, bundles, assets, cell state, KV, object storage, certificates). Back up first if the data matters; see [Backups](/operations/backups/).
:::

| Command | Effect |
| --- | --- |
| `docker compose --project-directory . -f "$compose_file" stop` | Stops containers; keeps containers and all data. |
| `docker compose --project-directory . -f "$compose_file" down` | Removes containers and networks; **keeps** the named volumes (database, bundles, assets, cell state, object storage). |
| `docker compose --project-directory . -f "$compose_file" down -v` | Also deletes the named volumes. This destroys all data. |

The volumes and what they hold are listed in [Services and ports](/docker/services-and-ports/#named-volumes).

Files outside Docker (`.env`, the `.aio-config` directory, and for the installer `/var/lib/openflare`) are not touched by `down -v`.

## Related pages

- [Configuration](/docker/configuration/)
- [Services and ports](/docker/services-and-ports/)
- [Upgrades](/operations/upgrades/)
- [Troubleshooting](/operations/troubleshooting/)
