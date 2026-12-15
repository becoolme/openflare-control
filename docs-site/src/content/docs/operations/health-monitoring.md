---
title: Health and monitoring
description: Health endpoints, container healthchecks, logs, per-resource statistics and the signals worth alerting on for a self-hosted OpenFlare install.
---

This page describes what you can observe on a running Docker install, what each health signal means, and what to alert on.

Terms used below: a **cell** is the runtime host that runs worker processes; a **tenant** is one worker's isolated process on a cell; **desired state** is the signed configuration snapshot the plane pushes to a cell; the **edge** is Traefik, where public HTTPS traffic enters.

:::note
The all-in-one Compose stack does not ship a Prometheus server or alert rules. The plane stores metrics in its own SQLite store (the `plane-metrics` volume) and can optionally expose them to your own scraper: set `PLANE_PROMETHEUS_TOKEN` (at least 32 characters) and the plane serves `GET /metrics` on port 8787 over loopback or a private network, bounded by `PLANE_PROMETHEUS_WINDOW_MS` (default 900000) and `PLANE_PROMETHEUS_MAX_SERIES` (default 5000); with the token unset the endpoint does not exist. Otherwise observability comes from container healthchecks, container logs and the usage and statistics APIs that the console and management API expose. Alerting is something you wire up yourself on top of the signals below.
:::

All commands below assume you run them from the install checkout and pass the authoritative env file:

```bash
cd /opt/openflare
docker compose --env-file /var/lib/openflare/.env -f docker-compose.all-in-one.yml ps
```

## Health endpoints

**Before you use the `/metrics` row:** the endpoint exists only when `PLANE_PROMETHEUS_TOKEN` (≥32 characters) is set in the env file and the `plane` service has been recreated to pick it up (`docker compose … up -d plane`). Without the token there is nothing to scrape — the other rows below work with no setup.

| Service | Endpoint | Auth | Healthy response |
|---|---|---|---|
| Control plane | `GET /healthz` on port 8787 | none | `{"ok":true}` |
| Console | `GET /console-healthz` on port 8788 (and over HTTPS at your console host) | none | `{"ok":true}` |
| Updater (optional `update` profile) | `GET /healthz` on port 8790 | none | success status; reachable only on the private `updatectl` network |
| Control plane (optional, only when `PLANE_PROMETHEUS_TOKEN` is set) | `GET /metrics` on port 8787 | `Authorization: Bearer <PLANE_PROMETHEUS_TOKEN>` (≥32 characters) | Prometheus text exposition; scrape over loopback/private network only |

By default the plane and the console are bound to loopback (`PLANE_BIND` 127.0.0.1:8787 and `CONSOLE_BIND` 127.0.0.1:8788). From the host:

```bash
curl -fsS http://127.0.0.1:8787/healthz
curl -fsS http://127.0.0.1:8788/console-healthz
# Optional, only when PLANE_PROMETHEUS_TOKEN is set (see above):
curl -fsS -H "Authorization: Bearer $PLANE_PROMETHEUS_TOKEN" http://127.0.0.1:8787/metrics | head
```

You should see `{"ok":true}` printed by each health command, and Prometheus text lines (for example `plane_table_rows{...}`) from the scrape example. A connection error or non-200 means that service is down — check `$DC ps` below.

The console health endpoint is also published at the console host through Traefik, so an external uptime monitor can poll `https://<console-host>/console-healthz`. The management API (`/api/v1`) must never be reachable from the public internet. A healthy external monitor therefore checks the console URL only. See [Security](/operations/security/).

`/healthz` on the plane only proves that the process is up and serving. It does not prove that cells are acknowledging publications. Use the cell signals in the sections below for that.

## Container healthchecks

Compose defines healthchecks for the long-running services. Read them with `docker compose ps`, which shows `healthy`, `unhealthy` or `starting` per service.

| Service | What the healthcheck verifies |
|---|---|
| `postgres` | `pg_isready -U of -d of_plane` |
| `plane` | The process answers `/healthz` |
| `updater` | The process answers `:8790/healthz` |
| `of-host` | PID 1 is alive and its metrics socket on 127.0.0.1:9494 is listening (start period 20 s, up to 24 retries). Deliberately no `workerd` check: `workerd` only appears after the first desired envelope, which the controller can only deliver once this check passes |
| `cell-controller` | Its health listener on 127.0.0.1:9090 answers (it shares the network namespace of `of-host`) |
| `of-provider` | Its Postgres-protocol proxy listener on 127.0.0.1:19543 answers |
| `of-sql` | The D1 data-plane service listens on port 8082 |
| `redis` | `redis-cli ping` |
| `silo` | `curl -fs http://127.0.0.1:9000/minio/health/live` |
| `cell-router` | The edge router process is alive and its listener is open (`node /app/healthcheck.mjs`; there is deliberately no HTTP health endpoint) |
| `backup-runner` | Process-alive check only (`test -d /proc/1`); a wedged backup loop shows up as missing backups, not as unhealthy |
| `git-runner` (profile `gitdeploy`) | Any HTTP response (including 401) from the catalog API on 127.0.0.1:8791 proves the event loop runs |
| `build-runner` (profile `builds`) | The runner's `server.mjs` is still PID 1's command (`grep server.mjs /proc/1/cmdline`) |
| `tls-materializer` (profile `tls`) | PID 1 alive and no failure marker file — a failed route render makes it unhealthy; plane poll failures keep last-good routes |

Notes:

- `cell-init` and `silo-init` are one-shot containers. They are expected to be in the `exited (0)` state after a successful start. An exit code other than 0 is a failure.
- `traefik` has a Compose healthcheck that verifies its TCP 80 and 443 listeners are bound (there is deliberately no public Traefik API/dashboard to probe; a wedged ACME renewal is caught by certificate-expiry monitoring instead). The installer additionally verifies the edge by probing it over HTTPS (see [TLS certificates](/docker/tls-certificates/)).
- `plane-loopback` is a small socat relay that shares the network namespace of `of-host`. If it is down, the cell cannot reach the plane on loopback.

Quick overall check:

```bash
docker compose --env-file /var/lib/openflare/.env -f docker-compose.all-in-one.yml ps --format 'table {{.Service}}\t{{.State}}\t{{.Health}}'
```

You should see every long-running service in state `running` with health `healthy` (one-shot `cell-init`/`silo-init` show `exited (0)`). Anything `unhealthy`, `restarting` or stuck in `starting` is the service to investigate in the table above.

For service roles and ports, see [Services and ports](/docker/services-and-ports/).

## Logs

Every service logs to stdout and stderr, so use Compose:

```bash
# Follow everything
docker compose --env-file /var/lib/openflare/.env -f docker-compose.all-in-one.yml logs -f --tail=100

# One service
docker compose --env-file /var/lib/openflare/.env -f docker-compose.all-in-one.yml logs --tail=200 plane
docker compose --env-file /var/lib/openflare/.env -f docker-compose.all-in-one.yml logs --tail=200 of-host cell-controller
```

Services most useful during an incident:

| Service | What its log tells you |
|---|---|
| `plane` | Boot (schema apply, signing key id and public key), cell channel requests, publication and retention activity |
| `cell-controller` | Whether the cell fetches desired state, applies it and acknowledges it, and the metrics push |
| `of-host` | Per-request platform errors for tenant workers |
| `traefik` | TLS and routing problems at the edge, ACME activity |
| `cell-init` | One-time cell bootstrap output, including rendering the trusted signing key |
| `updater` | Upgrade job progress (the same lines the console Settings page shows) |

Compose does not rotate logs by itself. Configure the Docker daemon's default log driver options (for example `max-size` and `max-file` for the `json-file` driver in `/etc/docker/daemon.json`) so that container logs cannot fill the disk.

### Platform error codes

Requests to tenant workers that fail inside the runtime are logged by `of-host` with a platform code. Use them to tell platform faults from application faults.

| Code | HTTP status | Meaning |
|---|---|---|
| `upstream_connect` | 502 | The runtime could not connect to the worker process |
| `upstream_timeout` | 504 | The worker process did not answer in time |
| `upstream_error` | 502 | The worker process returned a malformed or aborted response |
| `worker_unavailable` | 503 | The worker is not loaded or not ready |
| `tenant_unavailable` | 503 | The tenant process is not available |
| `tenant_circuit_open` | 503 | The tenant process kept failing and its circuit breaker is open |
| `tenant_wake_timeout` | 503 | A hibernated tenant did not wake in time |
| `tenant_wake_failed` | 503 | A hibernated tenant failed to wake |
| `wake_capacity` | 503 | Too many concurrent wake-ups |
| `ws_capacity` | 503 | WebSocket session capacity reached |
| `internal` | 500 | Internal runtime error |
| `route_index_*` | 503 | Routing index not ready or unavailable |
| `can_fetch_*` | 503 | The worker-to-worker fetch permission check failed |
| `logs_rate_limited` | n/a | Worker log ingestion is being rate limited |

## Metrics and statistics

### What the cell collects

The `cell-controller` collects a report every 30 seconds by default. It scrapes the runtime's loopback Prometheus metrics, asks the SQL service for D1 and queue statistics, lists Workflow and Durable Object instances, and pushes one document to the plane. The plane stores it idempotently, so a retried push never double counts. The console reads these stored reports.

The runtime's own Prometheus endpoints (`of-host` on port 9494, `of-provider` on 9493, `of-sql` on 9492) are internal to the cell. In the all-in-one Compose stack they are not published to the host. You can scrape them only by joining your own container to the cell's network or by running a scraper inside that network. This is not a supported turnkey setup.

### Console and API views

| Data | Where |
|---|---|
| Request, error, latency, CPU, cold-start views | Console, backed by cell reports |
| D1, queue, Workflow, Durable Object and R2 statistics | Console, and the management API `.../stats` endpoints (add `?history=1h`, `24h` or `7d` for history) |
| Worker latency series | `GET .../usage/series?metric=latency&windowMs=...` |
| Monthly usage per team | `GET /api/v1/teams/{teamId}/usage?month=YYYY-MM` |

See [Management API](/guides/management-api/) for authentication and exact paths. Some numbers are intentionally empty rather than invented, for example per-worker CPU, queue delivered counts and Durable Object active-instance counts.

### Runtime metric names worth knowing

If you do scrape the runtime, these series are the most useful:

| Metric | Meaning |
|---|---|
| `of_host_hibernate_total` | Tenant processes hibernated |
| `of_host_wake_total{source}` | Wake-ups by source |
| `of_host_wake_seconds` | Wake latency histogram |
| `of_host_ws_session_end_total{reason}` | WebSocket session ends by reason (`closed`, `idle_timeout`, `max_duration`, `going_away`, `error`; `error` is the fault signal) |
| `of_cell_d1_promote_total{outcome}` | D1 promotion results (`failed` is a fault) |
| `of_cell_do_alarm_wake_total{outcome}` | Durable Object alarm wake results |

## Retention of observability data

The plane prunes stored data on a timer, so monitoring history is bounded. Defaults:

| Env | Default | Data pruned |
|---|---|---|
| `PLANE_LOG_RETENTION_DAYS` | 7 | Ingested worker logs |
| `PLANE_OPS_RETENTION_DAYS` | 30 | Terminal D1 and cell operations |
| `PLANE_METRICS_RETENTION_DAYS` | — (deprecated, ignored) | No effect; metrics retention is per bucket via `PLANE_METRICS_<BUCKET>_{RAW_HOURS,5M_DAYS,1H_DAYS}` in the SQLite metrics store |
| `PLANE_ASSET_RETENTION_DAYS` | 7 | Unreferenced asset manifests and objects |
| `PLANE_PUBLICATION_KEEP` | 20 | Acknowledged publications kept per cell |
| `PLANE_RETENTION_SWEEP_MS` | 3600000 (1 hour) | Sweep interval (first pass 30s after boot); `0` disables the sweep |

See [Configuration](/docker/configuration/) for how to set these in the env file.

## What to alert on

These are the conditions that matter for an operator. Build them with whatever uptime or metrics tool you already use.

| Condition | How to detect | Why it matters |
|---|---|---|
| Console unreachable | External check of `https://<console-host>/console-healthz` | Operators and the upgrade flow lose access |
| Plane unhealthy | `docker compose ps` shows `plane` not healthy, or `/healthz` fails | No new publications, cells cannot renew snapshots |
| Plane down for a long time | Plane down approaching 24 hours | Cells serve the last accepted snapshot for up to 24 hours and then fail closed. The plane is not on the tenant request path, but it must come back inside that window |
| `of-host` or `cell-controller` unhealthy or restarting | Compose health state, restart count | Tenant traffic is affected |
| Edge certificate expiry | Certificate `notAfter` on the console host and a tenant host | A failed ACME renewal breaks HTTPS. Traefik renews automatically, so an expiry alert means renewal is failing |
| Disk space on the Docker data directory | Host disk monitoring | Postgres, volumes and logs all live there |
| Postgres unhealthy | `postgres` healthcheck | Control plane cannot work |
| Repeated 5xx with platform codes | `of-host` logs | See the error code table above |
| Backup age | Your backup job | See [Backups](/operations/backups/) |
| Cell not acknowledging | `cell-controller` and `plane` logs, or a stuck deployment | See [Troubleshooting](/operations/troubleshooting/) |

## Recommended: monitor from outside with OpenUptime

Run your external checks from somewhere that does not share fate with the OpenFlare host. [OpenUptime](https://openuptime.app) is an open source uptime monitor with status pages, built by the same team as OpenFlare. It is a good fit for the two probes in the tip below:

- an HTTPS check on `https://<console-host>/console-healthz`;
- an HTTPS check on a real worker hostname that returns a known body.

Point it at public URLs only. Do not expose the management API (`/api/v1`) or the plane port to a monitor; see [Security](/operations/security/). Host-level signals such as disk space, container restarts and backup age still need your own host monitoring, because an HTTP probe cannot see them.

:::tip
The most valuable single check combines two probes: the public console health URL and a request to one real worker hostname that returns a known body. The first proves the edge and console, the second proves the whole data path through the cell.
:::

Before go-live, walk through the [Production checklist](/operations/production-checklist/).
