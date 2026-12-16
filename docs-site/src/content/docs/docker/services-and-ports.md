---
title: Services and ports
description: Every service in the OpenFlare all-in-one Docker stack, with its image, purpose, networks, volumes, published ports, health checks and dependencies, plus the network isolation model.
---

This page describes every service defined in `docker-compose.all-in-one.yml`. Read it top-down: published ports first, then the always-on services, then the optional profile-gated ones (a Compose *profile* is an opt-in group of services that starts only when the profile is enabled; the *cell* is the runtime that serves workers). Images come from `${OPENFLARE_REGISTRY}` (default `ghcr.io/becoolme`) at tag `${OPENFLARE_IMAGE_TAG}` unless noted; in the verified direct-compose bundle each first-party reference also carries the release digest (`tag@sha256:…`). For the variables mentioned here, see [Configuration](/docker/configuration/).

## Published ports

Only these services publish ports to the host. Everything else is reachable only inside Docker networks.

| Service | Host binding | Container port | Purpose | Default exposure |
| --- | --- | --- | --- | --- |
| `traefik` (profile `tls`) | `${OF_TLS_BIND}:80` and `:443` | 80, 443 | Public HTTPS and certificate challenge handling | `0.0.0.0` (all interfaces) |
| `console` | `${CONSOLE_BIND}:8788` | 8788 | Management console | `127.0.0.1` |
| `plane` | `${PLANE_BIND}:8787` | 8787 | Control plane API | `127.0.0.1` |
| `of-host` | `${OF_BIND}:${OF_PORT}` | 8080 | Edge HTTP listener | `127.0.0.1`, port 8080 |
| `worker-dns` | `127.0.0.1:${WORKERS_DNS_PORT}` (UDP and TCP) | 5353 | Local DNS for `*.<workers-domain>` | loopback, port 15353 |
| `build-registry` (profile `builds`) | `${BUILD_REGISTRY_BIND}:${BUILD_REGISTRY_PORT}` | 5000 | First-party build registry auth shim | `127.0.0.1`, port 5000 |

Not published: `postgres`, `redis`, `silo`, `cell-controller`, `cell-router`, `of-provider`, `of-sql`, `backup-runner`, `tls-materializer`, `build-registry-upstream`, `build-runner`, `updater` and `git-runner`.

In public TLS mode, outside traffic reaches the stack only through Traefik on 80 and 443. The installer's firewall check expects those two ports to be open. Keep the plane, console and edge ports on loopback.

## Always-on control-plane services

### postgres

| | |
| --- | --- |
| Image | `postgres:16` |
| Purpose | The plane's database (`of_plane`, user `of`). |
| Networks | `backend` (internal) |
| Volumes | `plane-db` at `/var/lib/postgresql/data` |
| Health check | `pg_isready -U of -d of_plane` every 2 seconds, up to 30 retries |

### plane

| | |
| --- | --- |
| Image | `openflare-plane` |
| Purpose | Control plane: stores workers, bundles and configuration, runs migrations, serves the management API. |
| Networks | `default`, `backend`, `gitdeploy` |
| Volumes | `plane-bundles` at `/data/bundles`, `plane-assets` at `/data/assets`, `plane-browser-artifacts`, `plane-container-uploads`, `plane-metrics`, `plane-logs`, `backup-data` (read-only at `/backups-ro`) |
| Ports | `${PLANE_BIND}:8787` |
| Depends on | `postgres` (healthy) |
| Health check | HTTP request to `/healthz` on port 8787 every 5 seconds, up to 12 retries |

### console

| | |
| --- | --- |
| Image | `openflare-console` |
| Purpose | Web console for managing workers. Sign in as `admin`. It calls the plane over the internal network and, when enabled, the updater. |
| Networks | `default`, `backend`, `updatectl` |
| Ports | `${CONSOLE_BIND}:8788` |
| Depends on | `plane` (started) |
| Health check | HTTP request to `/console-healthz` on port 8788 every 5 seconds, up to 12 retries |

### backup-runner

| | |
| --- | --- |
| Image | `openflare-backup-runner` |
| Purpose | Pull-model backup execution: claims jobs from the plane queue, dumps Postgres over TCP, archives the content-addressed stores plus installer state, and prunes by retention. Always on, on the `backend` network only; no Docker socket. |
| Networks | `backend` |
| Volumes | `backup-data` at `/backups`, `plane-bundles`/`plane-assets` (read-only), the config root at `/state` (read-only) |
| Depends on | `plane` (healthy), `postgres` (healthy), `storage-init` (completed) |
| Health check | Process-alive check (`test -d /proc/1`) every 30 seconds |
| Runs as | dedicated uid `10003`, group `10002` (state group); group `1000` lets it hand 0640 artifacts to the plane |

## Cell services

The "cell" is the edge: the processes that actually run workers.

### cell-init

| | |
| --- | --- |
| Image | the plane image, run with `node /init/init-cell.mjs` as root |
| Purpose | One-shot job that runs on every `up`. Creates the cell in the plane, issues its pull token, renders the four cell service configurations and seeds shared secrets. It never overwrites existing files. |
| Networks | `backend` |
| Volumes | `cell-run` at `/run/of`, `cell-config` at `/etc/of`, the repository's `deploy/docker/all-in-one` directory (read-only) |
| Depends on | `plane` (healthy) |
| Restart | never (it exits when finished) |

### of-host

| | |
| --- | --- |
| Image | `openflare-host` |
| Purpose | The edge: serves requests for workers on port 8080 and runs the worker runtime. |
| Networks | `default` |
| Volumes | `cell-run`, `cell-config` (read-only), `cell-data` at `/data` |
| Ports | `${OF_BIND}:${OF_PORT}` to 8080 |
| Depends on | `cell-init` (completed successfully), `of-sql` (started) |
| Health check | Confirms that the listener and the worker runtime process are up (every 5 seconds, 20 second start period, 24 retries) |
| Runs as | `${OF_UID}:${OF_GID}` (default 10001), restarts unless stopped |

### cell-controller, of-provider and plane-loopback

These three share the network namespace of `of-host` (`network_mode: service:of-host`). They talk to the host over `127.0.0.1`, so they have no networks or published ports of their own.

| Service | Image | Purpose | Volumes | Depends on |
| --- | --- | --- | --- | --- |
| `cell-controller` | `openflare-cell-controller` | Cell controller; syncs configuration and storage mounts from the plane. | `cell-run`, `cell-config` (read-only), `cell-cc-data`, `cell-vectorize-data`, `cell-data` (read-only) | `of-host` (healthy), `plane-loopback` (started) |
| `of-provider` | `openflare-provider` | Provides object-storage mounts to workers. | `cell-run`, `cell-config` (read-only), `cell-data` (read-only), `cell-vectorize-data` | `of-host` (healthy), `cell-init` (completed) |
| `plane-loopback` | `alpine/socat:1.8.0.3` | Forwards `127.0.0.1:8787` inside the shared namespace to `plane:8787`. | none | `of-host` (healthy) |

All three have health checks (`plane-loopback` probes its loopback listener).

### cell-router

| | |
| --- | --- |
| Image | `openflare-cell-router` |
| Purpose | Tenant data-plane router. Traefik's tenant wildcard terminates here (internal port 8791) instead of on `of-host` directly; it resolves worker hostname → cell → endpoint via the plane's route index and reverse-proxies, holding tenant requests while `of-host` restarts during upgrades. Always on; no host port published in the release topology (the dev override publishes a loopback port for e2e). |
| Networks | `default`, fixed address `${OF_CELL_ROUTER_IP}` (default `172.31.42.248`) |
| Volumes | `edge-secrets` at `/run/edge` (read-only) |
| Depends on | `plane` (healthy), `cell-init` (completed) |
| Health check | `node /app/healthcheck.mjs` (process and listener) every 10 seconds |
| Runs as | `node` (uid 1000) with fixed group `10004` for the edge token |

### of-sql

| | |
| --- | --- |
| Image | `openflare-sql` |
| Purpose | SQL service for workers' SQL bindings. Reachable on the default network as `of-sql.openflare.svc`. |
| Volumes | `cell-run` (read-only), `cell-config` (read-only), `cell-sql-data` at `/data` |
| Depends on | `cell-init` (completed) |
| Health check | TCP listener check |

### redis

| | |
| --- | --- |
| Image | `redis:7-alpine` |
| Purpose | Key-value store for workers, protected by `REDIS_PASSWORD`. Append-only persistence is on and periodic snapshots are off. |
| Volumes | `kv-data` at `/data` |
| Health check | `redis-cli ping` |

### silo and silo-init

| | |
| --- | --- |
| Image | `${S3_IMAGE}` (default `pgsty/silo:RELEASE.2026-11-12T00-00-00Z`) |
| Purpose | S3-compatible object storage for workers' object bindings. Reachable as `silo.openflare.svc` on the default network. |
| Volumes | `r2-data` at `/data` |
| Health check | HTTP request to `/minio/health/live` on port 9000 |

`silo-init` uses the same image, starts after `silo` is healthy, creates the bucket (`OF_R2_BUCKET`, default `of-r2`) and a restricted identity from the `OF_R2_BINDING_*` keys, then exits.

### worker-dns

| | |
| --- | --- |
| Image | `coredns/coredns:1.12.2` |
| Purpose | Answers `*.<WORKERS_DOMAIN>` with `127.0.0.1` for local use. See [Local hostnames](/docker/local-hostnames/). |
| Config | `OPENFLARE_DNS_COREFILE` (default `./contrib/worker-dns/Corefile`), mounted read-only |
| Ports | `127.0.0.1:${WORKERS_DNS_PORT}` (UDP and TCP) |

## Optional services

### traefik (profile `tls`)

| | |
| --- | --- |
| Image | `${TRAEFIK_IMAGE}` (default `traefik:v3.7.20`) |
| Purpose | Public HTTPS entry point. Terminates TLS using certificates obtained over Cloudflare DNS challenge, and routes to the console, the optional API host, the webhook host (when enabled) and the edge. See [TLS certificates](/docker/tls-certificates/). |
| Networks | `default`, fixed address `${OF_TRAEFIK_IP}` (default `172.31.42.250`) |
| Volumes | Rendered static config (read-only), rendered dynamic directory (read-only), `${OPENFLARE_CONFIG_ROOT}/acme-ca` (read-only), `traefik-acme` at `/acme` |
| Ports | `${OF_TLS_BIND}:80` and `:443` |
| Depends on | `console` (started), `of-host` (started) |
| Health check | Both entrypoint listeners (80 and 443) accept connections, checked every 5 seconds |

Traefik only reads configuration files (no Docker provider) and does not have the Docker socket. The host-path mounts are not auto-created; if a rendered file is missing, `up` fails rather than starting without TLS.

### storage-init

| | |
| --- | --- |
| Image | `openflare-updater` with entrypoint `node /init/storage-init.mjs` |
| Purpose | One-shot, networkless root helper that normalizes ownership and modes of the host config root, release checkout, git workspace and updater/backup volumes for the unprivileged runtime services. It never reads or writes file contents. |
| Networks | none (`network_mode: none`) |
| Volumes | config root, release checkout, git workspace, `updater-state`, `backup-data`, `plane-bundles`, `plane-assets`, `edge-secrets` |
| Depends on | none |
| Restart | never (it exits when finished) |

### tls-materializer (profile `tls`)

| | |
| --- | --- |
| Image | the plane image (`openflare-plane`), entrypoint `node /app/dist/tlsMaterializer.js`, runs as root |
| Purpose | Convergent writer of exact-host Traefik routes for verified custom hostnames (HTTP-01 certificates via the `le-http` resolver) and of imported-certificate routes. Polls the plane's hostname inventory; writes atomically into the shared Traefik dynamic directory, which Traefik mounts read-only. Never touches the installer-rendered `edge-routes.yml`. |
| Volumes | The Traefik dynamic directory (read-write at `/dynamic-out`) |
| Depends on | `plane` (started) |
| Health check | Writes a failure marker when a convergence pass fails; healthy while the marker is absent |

### updater (profile `update`)

| | |
| --- | --- |
| Image | `openflare-updater` |
| Purpose | Performs upgrades requested from the console: checks the release requirements, rewrites `OPENFLARE_IMAGE_TAG`, and restarts the stack. See [Upgrades](/operations/upgrades/). |
| Networks | `updatectl` (shared only with the console) |
| Volumes | Docker socket, the compose directory at its absolute host path (read-write), the config root at the same absolute path, `updater-state` at `/state` |
| Ports | none |
| Health check | HTTP request to `/healthz` on port 8790 |
| Runs as | `node` (uid 1000) with the Docker socket group and fixed state group `10002`; the narrow ofctl/self-refresh one-shot helpers explicitly request root for their host bind-mount operations |

The Docker socket gives this container control over the host's Docker. Enable it only if you want in-console upgrades.

### git-runner (profile `gitdeploy`)

| | |
| --- | --- |
| Image | `openflare-git-runner` |
| Purpose | Receives build jobs from the plane, clones repositories using the GitHub App, builds them in short-lived containers started through the Docker socket, and reports results. See [Git push deploy](/docker/git-push-deploy/). |
| Networks | `gitdeploy` (shared only with the plane) |
| Volumes | Docker socket, the workspace directory (host path `OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE`, mounted at the same path) |
| Limits | 1 CPU, 512 MB memory, 256 processes |
| Depends on | `plane` (healthy), `storage-init` (completed) |
| Ports | none |
| Runs as | `node` (uid 1000) with the Docker socket group and fixed state group `10002`; the default builder user is `1000:1000`, matching the runner |

The build image (`openflare-git-builder`) is not a Compose service; the runner starts it on demand with the limits from `GIT_BUILDER_*`.

### Image builds (profile `builds`)

| | |
| --- | --- |
| Services | `build-registry-upstream` (`distribution/distribution:3.0.0`, no published port, internal `builds-registry` network only), `build-registry` (plane-image auth shim; publishes `${BUILD_REGISTRY_BIND}:${BUILD_REGISTRY_PORT}`, default `127.0.0.1:5000`), `build-runner` (`openflare-build-runner`; mounts the Docker socket, no published port) |
| Networks | `builds`, `builds-registry` |
| Volumes | `build-registry-data` on the upstream service |

The shim is the sole path to the registry storage: it enforces per-team ACLs and storage quotas and proxies to the upstream without forwarding client credentials.

### of-sql-follower (profile `failover`)

A second SQL instance used by the project's own failover tests. It is not for self-hosting and is not enabled by the installer.

## Networks and isolation

| Network | Type | Members | Purpose |
| --- | --- | --- | --- |
| `default` | bridge, subnet `${OF_NET_SUBNET}` (default `172.31.42.0/24`) | plane, console, cell services (including `cell-router`), traefik, silo, redis, worker-dns | Application traffic and the edge |
| `backend` | **internal** (no outside access) | postgres, plane, console, cell-init, backup-runner | Reaching the database |
| `updatectl` | bridge | console, updater | Upgrade requests, only when `update` is on |
| `gitdeploy` | bridge | plane, git-runner | Build jobs, only when `gitdeploy` is on |
| `builds` | bridge | plane, build-runner, build-registry | Image builds, only when `builds` is on |
| `builds-registry` | **internal**, two members | build-registry, build-registry-upstream | Registry shim to upstream, only when `builds` is on |

What this gives you:

- **The database is unreachable from the cell.** Postgres is only on the internal `backend` network, which none of the cell services join.
- **Traefik has no Docker access.** It reads static files and nothing else.
- **The Docker socket is mounted in exactly three optional containers**, the updater, the git runner and (under `builds`) the build runner, each on a private network shared with only a small set of control services.
- **Master secrets are files**, not environment variables, in the containers that use them. See [Secrets as files](/docker/configuration/#secrets-as-files-_file).
- **Redis requires a password.**
- **Only `/api/internal/*` is meant to be exposed** on the optional API hostname; the management API is never published.

See [Security](/operations/security/) for hardening advice.

## Named volumes

Deleting a volume deletes its data. `docker compose down` keeps them; `down -v` removes them. See [Backups](/operations/backups/).

| Volume | Mounted by | Contents |
| --- | --- | --- |
| `plane-db` | postgres | The plane database: teams, workers, publications, settings. |
| `plane-bundles` | plane | Uploaded worker bundles. |
| `plane-assets` | plane | Static assets of workers. |
| `plane-browser-artifacts` | plane | Browser-run artifacts. |
| `plane-container-uploads` | plane | Container image uploads. |
| `plane-metrics` | plane | SQLite metrics store (derived; excluded from backups). |
| `plane-logs` | plane | Plane log store. |
| `cell-run` | cell-init, of-host, cell-controller, of-provider, of-sql | Runtime sockets and state under `/run/of`. |
| `cell-config` | cell-init (writes), of-host/cell-controller/of-provider/of-sql (read-only) | Rendered cell configuration and shared secrets under `/etc/of`. |
| `cell-data` | of-host, of-provider (read-only) | Edge runtime data and cached assets. |
| `cell-cc-data` | cell-controller | Cell controller state. |
| `cell-sql-data` | of-sql | Data of workers' SQL databases. |
| `cell-vectorize-data` | of-provider, cell-controller | Vectorize index files. |
| `edge-secrets` | cell-init, cell-router | Edge token (`/run/edge`). |
| `kv-data` | redis | Data of workers' key-value storage. |
| `r2-data` | silo | Object storage contents. |
| `traefik-acme` | traefik | Certificate storage (`/acme`). |
| `updater-state` | updater | Updater state. |
| `backup-data` | backup-runner, plane (read-only) | Sealed system-backup artifacts. |
| `build-registry-data` | build-registry-upstream | First-party build registry storage (`builds` profile). |

Data you must keep consistent when restoring: `plane-db` together with the `PLANE_SECRETS_KEY` that encrypted its secrets, and the `cell-config` volume together with `cell-sql-data`, `kv-data` and `r2-data`.

## Related pages

- [Docker overview](/docker/overview/)
- [Manual Compose setup](/docker/manual-compose/)
- [Configuration](/docker/configuration/)
- [Health monitoring](/operations/health-monitoring/)
