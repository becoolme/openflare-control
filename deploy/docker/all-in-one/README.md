# All-in-one Docker deploy

One host, the whole platform: **control plane** (postgres + plane +
console) **and one cell** (vrt-host + cell-controller + vrt-provider +
vrt-sql + redis KV). The management API is the plane's `/api/v1` — the
same code the k8s layout runs — so Docker and k8s expose an identical
management surface; they differ only in orchestration.

```
openflare-system ─────────────────────────────────────────────
 traefik(:443, profile tls) ── console.<host> → console:8788
                            └─ * (catch-all) → vrt-host:8080
 plane:8787 ← cell-controller (pull) ← signed desired → vrt-host
 postgres / plane-bundles      /run/vrt (secrets, delivery, listeners)
```

## Quick start

```sh
# 1. Fetch the pinned workerd into the openflare checkout (one time):
(cd $OPENFLARE_DIR && node scripts/vrt-fetch-workerd.mjs)  # or fetch-workerd.sh
export WORKERD_SHA256=$(node -e "const l=require('$OPENFLARE_DIR/deploy/docker/workerd.lock');const a=l.artifacts[process.arch==='arm64'?'linux-arm64':'linux-x64'];console.log(a.binarySha256)")

# 2. Secrets (all required; generate with `openssl rand -hex 32`; Compose
#    mounts them as files under /run/secrets — not as container env):
export PLANE_ADMIN_TOKEN=...      # ≥32 chars, management API
export PLANE_SIGNING_SECRET=...   # Ed25519 root — derives signing + secrets keys
export PLANE_SECRETS_KEY=...      # ≥32 chars, secrets at rest
export CONSOLE_AUTH_PASSWORD=...  # console Basic auth (user: admin)
export POSTGRES_PASSWORD=...       # control-plane DB (no committed default)
export REDIS_PASSWORD=...          # tenant KV / purge store (M10)
export OPENFLARE_DIR=../openflare # sibling checkout with the cell Dockerfiles

# 3. Dev (loopback only):  console :8788, plane :8787, ingress :8080
docker compose -f docker-compose.all-in-one.yml up --build

# 4. Public (TLS): experimental. Traefik owns :80/:443 and can issue an
#    exact-host Let's Encrypt certificate for the console, but the current
#    worker catch-all router does not support automatic per-SNI issuance.
export CONSOLE_HOST=console.example.com
export VRT_TLS_EMAIL=you@example.com  # optional — LE expiry notices
#    DNS: console.example.com → this host
docker compose -f docker-compose.all-in-one.yml --profile tls up --build
```

`cell-init` runs once on every `up`: creates the cell
(`VRT_CELL_ID`, default `local`), issues its pull token via
`POST /api/v1/cells/:id/token`, renders the four service configs with
the derived signing key, and seeds shared HMAC secrets. Existing files
are never overwritten — re-running `up` never rotates credentials.

## What works / what doesn't (fail closed)

| Capability                                                           | Status                                                                           |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Workers, versions, hostnames, secrets, assets, D1, queue, cron, logs | ✅                                                                               |
| KV                                                                   | ✅ via bundled, **password-protected** `redis` (override `VRT_KVROCKS_URL`; M10) |
| R2                                                                   | ✅ via bundled `silo` (maintained MinIO fork; `VRT_R2_*` → real S3)              |
| Hyperdrive/pg                                                        | ✅ register origin via admin API; worker connects through `pgProxy`              |
| TLS                                                                  | Experimental console exact-host cert; worker wildcard TLS is not yet implemented |

## Hyperdrive

Fully wired, just no origin registered yet:

```sh
curl -X POST $PLANE/api/v1/cells/$VRT_CELL_ID/hyperdrive \
  -H "authorization: Bearer $PLANE_ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"teamId":"<team>","name":"my-db","origin":"postgresql://user:pass@postgres:5432/app"}'
```

then bind it on the worker (`hyperdrive` binding). Plane carries the
credential in render-inputs `tenants.<team>.pg`; cell-controller writes
it to `pg-credentials.json` (0600, provider-side only — it never enters
an isolate's env), and `vrt-provider`'s `[pg]`/`[pgProxy]` listener
(`127.0.0.1:19543` inside the pod) tunnels worker connections to the
origin. The origin just needs to be reachable from the `vrt-provider`
container — the bundled `postgres`, another compose service, or an
external database.

## Ports

| Service                 | Default                                        |
| ----------------------- | ---------------------------------------------- |
| traefik (profile `tls`) | `0.0.0.0:80/443` (`VRT_TLS_BIND`)              |
| console                 | `127.0.0.1:8788` (`CONSOLE_BIND`)              |
| plane                   | `127.0.0.1:8787` (`PLANE_BIND`)                |
| vrt-host ingress        | `127.0.0.1:8080` (`VRT_BIND` + `VRT_PORT`)     |
| worker-dns              | `127.0.0.1:15353` udp/tcp (`WORKERS_DNS_PORT`) |
| postgres                | unpublished (internal only)                    |

## Local worker hostnames

The all-in-one can resolve every local worker hostname as a wildcard without
editing `/etc/hosts` for each worker. `worker-dns` is a zone-scoped CoreDNS
sidecar: it listens only on loopback (`127.0.0.1:15353` by default), answers
`*.${WORKERS_DOMAIN:-workers.local}` as `127.0.0.1`, and returns no useful
answer for anything else. It is deliberately not a general resolver.

On macOS, install the per-domain resolver once after the stack is up:

```sh
node scripts/all-in-one-local-dns.mjs
```

The script writes `/etc/resolver/workers.local` (or
`/etc/resolver/<your-domain>`) through sudo. macOS then sends only that
domain suffix to `127.0.0.1:15353`; all other DNS traffic keeps using the
normal system resolver. Do not move the service to UDP/TCP `5353`: macOS
`mDNSResponder` owns that port.

Verify both the system-resolver integration and the container directly:

```sh
dscacheutil -q host -a name probe.workers.local
dig @127.0.0.1 -p 15353 probe.workers.local +short
```

Both should report `127.0.0.1`. DNS only chooses the destination address —
the worker is still selected by the HTTP Host header and the ingress port is
independent. Use the port from `.env` (`VRT_PORT`, default `8080`):

```text
http://<worker>.workers.local:<VRT_PORT>/
```

For example, with the default port:

```sh
curl http://hello.workers.local:8080/
```

If `VRT_PORT=18080` in `.env` (for example to avoid a standalone stack on
`8080`), the URL is `http://hello.workers.local:18080/` instead. Without
the resolver, the equivalent explicit-Host check is:

```sh
curl -H 'Host: hello.workers.local' http://127.0.0.1:8080/
```

To disable the local wildcard on macOS, remove the resolver file:

```sh
sudo rm /etc/resolver/workers.local
```

The per-domain route normally disappears immediately. If the OS still has a
stale answer, flush the local DNS caches:

```sh
sudo dscacheutil -flushcache
sudo killall -HUP mDNSResponder
```

To use a different local suffix or DNS port, set the same values for compose
and the resolver script, then recreate the stack:

```sh
# .env
WORKERS_DOMAIN=workers.test
WORKERS_DNS_PORT=15353
VRT_PORT=8080

# recreate first so worker-dns serves the new zone, then install the resolver;
# pass the flags explicitly because the setup script does not read .env itself
docker compose -f docker-compose.all-in-one.yml up -d
node scripts/all-in-one-local-dns.mjs --domain workers.test --port 15353
```

`WORKERS_DOMAIN` is also the plane's default worker domain
(`PLANE_DEFAULT_WORKER_DOMAIN`), so newly created workers receive
`<name>.<WORKERS_DOMAIN>` hostnames. Existing worker hostnames are not
rewritten by changing the domain. On Linux the script prints the equivalent
`systemd-resolved` drop-in instead of writing `/etc/resolver`.

Remote cells (outside this host) reach the control plane over TLS via a
dedicated opt-in router: `export PLANE_API_HOST=api.example.com` (DNS →
this host, tls profile up) gives plane its own `Host()` route + LE
cert — the tenant catch-all does not cover it. On the remote cell point
`control_plane_url`, `bundles.baseUrl` and `assets.baseUrl` at
`https://api.example.com`.

**Only `/api/internal/*` is published on that router (M11).** The management
API (`/api/v1`) is never exposed publicly: use the loopback `PLANE_BIND`
(`127.0.0.1:8787`) over SSH, or front it with your own allowlist/mTLS proxy.
Unset `PLANE_API_HOST` publishes no route at all.

## Isolation (C1/H3/M10)

- **C1**: the control-plane Postgres lives on an `internal` `backend` network
  shared only with `plane`, `console` and `cell-init`. The cell data-plane
  (`default`) cannot reach it, so a tenant escaping to the host container
  cannot touch the control-plane database. Credentials are required (no
  `vrt/vrt` default).
- **H3**: Traefik never mounts the raw Docker socket. It talks to a
  read-only, filtered `docker-socket-proxy` on an internal network restricted
  to GET endpoints (no POST/exec).
- **M10**: Redis requires a password; the cell gets
  `redis://:<REDIS_PASSWORD>@redis:6379`.
- **M9**: the master secrets (`PLANE_ADMIN_TOKEN`, `PLANE_SIGNING_SECRET`,
  `PLANE_SECRETS_KEY`, `CONSOLE_AUTH_PASSWORD`) are mounted as **files** via
  Compose `secrets` (`<NAME>_FILE`), never as container environment, so they
  are absent from `docker inspect` / `/proc/1/environ`. A missing env still
  fails closed in the app at startup.

## vs standalone (`openflare/deploy/standalone`)

Standalone is the no-control-plane mode: `of` CLI writes signed
desired-state to `/data` directly. All-in-one is the full platform on
one host — same `/api/v1` + console as k8s. Pick standalone for
air-gapped/minimal nodes; all-in-one for a self-hosted control plane.
