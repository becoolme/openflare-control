# All-in-one Docker deploy

One host, the whole platform: **control plane** (postgres + plane +
console) **and one cell** (of-host + cell-controller + of-provider +
of-sql + redis KV). The management API is the plane's `/api/v1` — the
same code the k8s layout runs — so Docker and k8s expose an identical
management surface; they differ only in orchestration.

```
openflare-system ─────────────────────────────────────────────
 traefik(:443, profile tls) ── console.<base-domain>  → console:8788
                            ├─ api.<base-domain>      → plane:8787  (opt-in, /api/internal/ only)
                            └─ *.<worker-base-domain> → of-host:8080
 plane:8787 ← cell-controller (pull) ← signed desired → of-host
 postgres / plane-bundles      /run/of (secrets, delivery, listeners)
```

All Traefik routes above are generated file-provider configuration — there
is no catch-all, no Docker API service discovery and no per-SNI magic. See
**TLS (file provider)** below.

## Quick start

The checked-in base compose file keeps `${OPENFLARE_IMAGE_TAG}` defaults so a
source build can replace them. That tag-only form is not a release-authenticated
artifact. For the **prebuilt release image set**, follow the root
[README quickstart](../../../README.md) (or the
[Chinese quickstart](../../../README.zh-CN.md)). It clones the exact tag,
verifies the signed digest record, commit binding and compose bundle hash, and
extracts digest-stamped compose files beside the checkout. Continue in that
shell, where `compose_file` points at the verified bundle:

```sh
# 1. Generate .env once — every required secret is random-generated
#    (PLANE_ADMIN_TOKEN, PLANE_SIGNING_SECRET, PLANE_SECRETS_KEY,
#    CONSOLE_AUTH_PASSWORD, POSTGRES_PASSWORD, REDIS_PASSWORD).
#    Idempotent: refuses to overwrite an existing .env.
node scripts/all-in-one-setup.mjs

# 2. Dev (loopback only):  console :8788, plane :8787, ingress :8080
docker compose --project-directory . -f "$compose_file" up -d

# 3. Public (TLS): render the edge configuration FIRST — the tls profile
#    bind-mounts rendered files and fails closed when they are absent.
#    See "TLS (file provider)" below; the one-click installer renders
#    and validates everything for you.
docker compose --project-directory . --env-file /var/lib/openflare/.env \
  -f "$compose_file" --profile tls up -d
```

For a production host, prefer the one-click installer (release asset
`install.sh`), which performs preflight, secrets, edge rendering and
post-checks — see `docs/one-click-installation.zh-CN.md`. The source-build
section below uses the checkout's own compose files deliberately.

### Building from source (development)

The base file never builds images. To build everything from source
instead, clone the openflare checkout pinned in `OPENFLARE_CONTRACT_REV`
as a sibling, fetch the pinned workerd into it, and layer the dev
override:

```sh
git clone https://github.com/becoolme/openflare.git ../openflare
git -C ../openflare checkout "$(cat OPENFLARE_CONTRACT_REV)"
export OPENFLARE_DIR=../openflare   # default; only needed for other paths
node scripts/of-fetch-workerd.mjs --arch linux-x64   # or linux-arm64
export WORKERD_SHA256=<value printed by the fetch script>

docker compose -f docker-compose.all-in-one.yml \
  -f docker-compose.all-in-one.dev.yml up -d --build
```

or export `COMPOSE_FILE=docker-compose.all-in-one.yml:docker-compose.all-in-one.dev.yml`
and use plain compose unchanged. CI exercises this path so a source build
can never rot while users ride the prebuilt one.

`cell-init` runs once on every `up`: creates the cell
(`OF_CELL_ID`, default `local`), issues its pull token via
`POST /api/v1/cells/:id/token`, renders the four service configs with
the derived signing key, and seeds shared HMAC secrets. Existing files
are never overwritten — re-running `up` never rotates credentials.

## What works / what doesn't (fail closed)

| Capability                                                           | Status                                                                                                                |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Workers, versions, hostnames, secrets, assets, D1, queue, cron, logs | ✅                                                                                                                    |
| KV                                                                   | ✅ via bundled, **password-protected** `redis` (override `OF_KVROCKS_URL`; M10)                                       |
| R2                                                                   | ✅ via bundled `silo` (maintained MinIO fork; `OF_R2_*` → real S3)                                                    |
| Hyperdrive/pg                                                        | ✅ register origin via admin API; worker connects through `pgProxy`                                                   |
| TLS                                                                  | File-provider edge: exact console cert + worker wildcard cert via Cloudflare DNS-01; requires rendered config (below) |

## TLS (file provider)

`--profile tls` runs Traefik (`traefik:v3.7.20` by default — v3.7.0 is the
first release whose `Host()` matcher supports the single-level wildcard the
tenant router needs) as a **pure file-provider edge**. Compared with a
Docker-provider setup the attack surface is gone entirely: no Docker socket
in the proxy, no socket-proxy sidecar, no container labels — nothing in
this file grants Traefik any container-runtime access.

All edge configuration is **rendered beforehand onto the host**; the
compose file only bind-mounts the results read-only:

| Host path (default)                                        | Container path                           | Content                              |
| ---------------------------------------------------------- | ---------------------------------------- | ------------------------------------ |
| `$OPENFLARE_TRAEFIK_STATIC_CONFIG`                         | `/etc/traefik/traefik.yml`               | rendered static config (single file) |
| `$OPENFLARE_TRAEFIK_DYNAMIC_DIR`                           | `/dynamic`                               | rendered routing directory (watched) |
| `$OPENFLARE_CONFIG_ROOT/secrets/cloudflare_zone_api_token` | `/run/secrets/cloudflare_zone_api_token` | Cloudflare Zone-read token (0600)    |
| `$OPENFLARE_CONFIG_ROOT/secrets/cloudflare_dns_api_token`  | `/run/secrets/cloudflare_dns_api_token`  | Cloudflare DNS-edit token (0600)     |

Defaults: `OPENFLARE_CONFIG_ROOT=/var/lib/openflare`,
`OPENFLARE_TRAEFIK_STATIC_CONFIG=/var/lib/openflare/config/traefik.yml`,
`OPENFLARE_TRAEFIK_DYNAMIC_DIR=/var/lib/openflare/config/traefik-dynamic`.
The defaults exist so the compose file always renders; they are **not** a
working configuration. Render the templates in `traefik/` first — the
one-click installer does this — because starting the profile without the
files fails closed:

- both config mounts use `create_host_path: false`, so a missing render
  stops `compose up` with `bind source path does not exist` instead of
  silently creating empty host directories (honoring the flag needs
  Docker Engine v23+);
- the Cloudflare tokens are file-backed compose secrets, so a missing
  token file fails the same way. Token values never pass through
  environment interpolation and never appear in `docker compose config`
  output — only their host paths do. Inside the container lego reads
  `CF_ZONE_API_TOKEN_FILE` / `CF_DNS_API_TOKEN_FILE` (verified against
  `traefik:v3.7.20`, lego v5).

The static config is the only configuration input — Traefik starts with
exactly `--configFile=/etc/traefik/traefik.yml`, and entrypoints, the ACME
resolver (`le`, Cloudflare DNS-01), trusted proxy CIDRs and the log level
all live in the rendered file. The rendered dynamic routes are:

- `Host(console.<base-domain>)` → `console:8788` — exact certificate;
- `Host(api.<base-domain>) && PathPrefix(/api/internal/)` → `plane:8787` —
  present **only** when the render enables the remote-cell API
  (`OPENFLARE_API_HOST`); never exposes `/api/v1`;
- `Host(*.<worker-base-domain>)` minus console/api/reserved-label
  exclusions → `of-host:8080` — one wildcard certificate covering every
  one-label worker hostname.

Certificates resolve through Cloudflare DNS-01 into the persistent
`traefik-acme` volume (`/acme/acme.json`, created mode 0600 on first boot).
Never delete that volume on upgrade — reissuance is possible but burns CA
rate limit. Traefik renews automatically. Renewal and wildcard issuance
work behind a Cloudflare-proxied wildcard record, which is exactly why
DNS-01 is the only challenge type here.

In Cloudflare `proxied`/`mixed` edge mode `cell-init` renders of-host's
`[ingress.clientIp]` as `mode = "cloudflare"` with the same persisted
Cloudflare edge CIDRs (`OPENFLARE_TRAEFIK_TRUSTED_IPS`) that Traefik trusts.
Only a verified Cloudflare adjacent XFF hop can supply `cf-connecting-ip`;
direct mixed-mode traffic falls back to the XFF-derived client. DNS-only
mode renders `trusted-xff` without trusting upstream `cf-*` identity, and the
edge explicitly renders `forwardedHeaders.trustedIPs: []` so Traefik trusts no
upstream forwarding proxy by omission or default.

The static file is read only at Traefik startup. The reconcile hook compares
the previous and rendered static-content hashes and force-recreates only the
`traefik` service when they differ; dynamic-only route changes are picked up
by the file provider and never cause that recreation.

Because routes are fixed at render time, `CONSOLE_HOST`/`PLANE_API_HOST`
are **not** compose variables: the console host comes from
`OPENFLARE_CONSOLE_HOST` at render time (no `localhost` fallback) and the
API route simply does not exist unless `OPENFLARE_API_HOST` was set when
rendering (no `api.invalid` placeholder). Re-render and re-create the
traefik service to change them. The worker base domain is the one value
shared with the rest of the stack: the installer writes
`WORKERS_DOMAIN=<OPENFLARE_WORKER_BASE_DOMAIN>` into the env file, and
compose feeds it to both `PLANE_DEFAULT_WORKER_DOMAIN` and `worker-dns`,
keeping the wildcard route, the plane default hostnames and local DNS in
the same zone.

The non-TLS loopback development mode is unaffected: without the profile
none of the files above need to exist, and console/plane/ingress stay on
their loopback `${*_BIND}` ports.

## Hyperdrive

Fully wired, just no origin registered yet:

```sh
curl -X POST $PLANE/api/v1/cells/$OF_CELL_ID/hyperdrive \
  -H "authorization: Bearer $PLANE_ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"teamId":"<team>","name":"my-db","origin":"postgresql://user:pass@postgres:5432/app"}'
```

then bind it on the worker (`hyperdrive` binding). Plane carries the
credential in render-inputs `tenants.<team>.pg`; cell-controller writes
it to `pg-credentials.json` (0600, provider-side only — it never enters
an isolate's env), and `of-provider`'s `[pg]`/`[pgProxy]` listener
(`127.0.0.1:19543` inside the pod) tunnels worker connections to the
origin. The origin just needs to be reachable from the `of-provider`
container — the bundled `postgres`, another compose service, or an
external database.

## Ports

| Service                 | Default                                                                                                                             |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| traefik (profile `tls`) | `0.0.0.0:80/443` (`OF_TLS_BIND`; the installer writes the host's primary local IPv4 instead when Standalone containers are enabled) |
| console                 | `127.0.0.1:8788` (`CONSOLE_BIND`)                                                                                                   |
| plane                   | `127.0.0.1:8787` (`PLANE_BIND`)                                                                                                     |
| of-host ingress         | `127.0.0.1:8080` (`OF_BIND` + `OF_PORT`)                                                                                            |
| worker-dns              | `127.0.0.1:15353` udp/tcp (`WORKERS_DNS_PORT`)                                                                                      |
| postgres                | unpublished (internal only)                                                                                                         |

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
independent. Use the port from `.env` (`OF_PORT`, default `8080`):

```text
http://<worker>.workers.local:<OF_PORT>/
```

For example, with the default port:

```sh
curl http://hello.workers.local:8080/
```

If `OF_PORT=18080` in `.env` (for example to avoid a standalone stack on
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
OF_PORT=8080

# recreate first so worker-dns serves the new zone, then install the resolver;
# pass the flags explicitly because the setup script does not read .env itself
docker compose --project-directory . -f "$compose_file" up -d
node scripts/all-in-one-local-dns.mjs --domain workers.test --port 15353
```

`WORKERS_DOMAIN` is also the plane's default worker domain
(`PLANE_DEFAULT_WORKER_DOMAIN`), so newly created workers receive
`<name>.<WORKERS_DOMAIN>` hostnames. Existing worker hostnames are not
rewritten by changing the domain. On Linux the script prints the equivalent
`systemd-resolved` drop-in instead of writing `/etc/resolver`.

Remote cells (outside this host) reach the control plane over TLS via a
dedicated opt-in router: setting `OPENFLARE_API_HOST=api.example.com` at
render time generates an exact-host file-provider route with its own
certificate (DNS → this host, tls profile up). Without it no API route
exists at all. On the remote cell point `control_plane_url`,
`bundles.baseUrl` and `assets.baseUrl` at `https://api.example.com`.

**Only `/api/internal/*` is published on that router (M11).** The management
API (`/api/v1`) is never exposed publicly: use the loopback `PLANE_BIND`
(`127.0.0.1:8787`) over SSH, or front it with your own allowlist/mTLS proxy.

## Isolation (C1/H3/M10)

- **C1**: the control-plane Postgres lives on an `internal` `backend` network
  shared only with `plane`, `console` and `cell-init`. The cell data-plane
  (`default`) cannot reach it, so a tenant escaping to the host container
  cannot touch the control-plane database. Credentials are required (no
  `of/of` default).
- **H3**: Traefik has no Docker API access at all — edge routing is
  file-provider only, so neither the raw socket nor a filtering
  socket-proxy sidecar exists. Docker-socket access is limited to two
  independent, explicitly opt-in high-privilege profiles: the `update`
  profile's updater (compose control for release rollout) and the
  `gitdeploy` profile's git-runner (ephemeral build containers). Neither
  is enabled by default, neither implies the other, and no
  internet-facing service mounts the socket.
- **M10**: Redis requires a password; the cell gets
  `redis://:<REDIS_PASSWORD>@redis:6379`.
- **M9**: the master secrets (`PLANE_ADMIN_TOKEN`, `PLANE_SIGNING_SECRET`,
  `PLANE_SECRETS_KEY`, `CONSOLE_AUTH_PASSWORD`) are mounted as **files** via
  Compose `secrets` (`<NAME>_FILE`), never as container environment, so they
  are absent from `docker inspect` / `/proc/1/environ`. A missing env still
  fails closed in the app at startup. The plane also reads
  `CONSOLE_AUTH_PASSWORD`: it verifies the administrator's console sign-in.
- **Console sign-in**: browsers sign in on `/sign-in` (`admin` with
  `CONSOLE_AUTH_PASSWORD`, or a member login and credential) and get a
  revocable session in an HttpOnly, `SameSite=Strict` cookie. Behind the tls
  profile's Traefik edge the cookie is `__Host-of_session` and `Secure`
  (`CONSOLE_TRUST_PROXY` defaults to `true` here; set it to `false` if you
  publish the console port another way). On the loopback dev port it is a
  plain `of_session` cookie. Sign-in throttling and the per-address
  second-factor attempt limits key on the client address taken from
  `X-Forwarded-For` when `CONSOLE_TRUST_PROXY` (or, on the plane,
  `PLANE_TRUST_PROXY` / `PLANE_MCP_TRUST_PROXY`) is on; enable them only
  behind a proxy that overwrites that header, as Traefik does here.
  Passkeys as a second factor need the console's origin as browsers open it.
  It defaults to `https://<OPENFLARE_CONSOLE_HOST>`; set
  `CONSOLE_PUBLIC_ORIGIN` in `.env` when browsers use another address. With
  neither set, Settings shows the line to add and the authenticator app
  remains. Passkeys stay bound to that origin, so changing
  the console host means registering them again.
  `CONSOLE_LEGACY_BASIC_AUTH=true` restores the
  deprecated HTTP Basic gate for one transition period. See
  [docs/console.md](../../../docs/console.md#sign-in-and-sessions).

## vs standalone (`openflare/deploy/standalone`)

Standalone is the no-control-plane mode: `of` CLI writes signed
desired-state to `/data` directly. All-in-one is the full platform on
one host — same `/api/v1` + console as k8s. Pick standalone for
air-gapped/minimal nodes; all-in-one for a self-hosted control plane.
