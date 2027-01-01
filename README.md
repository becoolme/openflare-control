# openflare-control

[English](README.md) | [简体中文](README.zh-CN.md)

[![CI](https://github.com/becoolme/openflare-control/actions/workflows/ci.yml/badge.svg)](https://github.com/becoolme/openflare-control/actions/workflows/ci.yml)
[![OpenSSF Scorecard](https://api.securityscorecards.dev/projects/github.com/becoolme/openflare-control/badge)](https://securityscorecards.dev/viewer/?uri=github.com/becoolme/openflare-control)

A self-hostable control plane for [OpenFlare](https://github.com/becoolme/openflare)
(the open-source `workerd` runtime), deployable on Kubernetes or Docker Compose.

OpenFlare runs Workers; this repository is everything around them:

- a **portable plane package** — the signed `compute.desired` contract, the
  desired-state builder and signer, the publish/ACK state machine, the store
  ports and the conformance suite that any store implementation must pass;
- a **reference plane** — a small HTTP service with a Postgres store,
  filesystem bundle store, and a deploy/publish CLI;
- the **Kubernetes deployment layer** — a kustomize base, components and an
  example overlay for a cell (`host` + `provider` + `cell-controller` +
  `sql`).

It is the portable composition of the plane: any product control plane can
implement the same store port, so the wire bytes and the ACK semantics are the
same everywhere.

```
openflare          workerd runtime + cell-controller (Rust, MIT)
openflare-control  this repo: portable plane + reference service + deploy/k8s
```

The control plane is never on the tenant request path. Cells pull a signed
snapshot, serve traffic from it, and keep serving their last accepted snapshot
until it expires (24 h maximum).

## Naming

User-facing components and images are named `openflare-*`. The `of-` prefix
appears in binary and configuration names (`of-host`, `of-provider`,
`of-sql`, `of-cell-controller`, `OF_*` environment variables) and the `ofctl`
operator CLI; keep those names in configuration examples and scripts for
compatibility with existing cells. The developer CLI is `of`.

## Repository layout

| Path               | Role                                                                                                                     |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `packages/control` | Portable plane: wire schemas, desired builder, signer, ports, store conformance suite (published as `openflare-control`) |
| `apps/plane`       | Reference plane: Hono service, Postgres store, filesystem bundle store, migrate/seed/maintain CLI                        |
| `apps/console`     | Web console: generated Nuxt SPA + same-origin API proxy service ([docs/console.md](docs/console.md))                     |
| `deploy/k8s`       | Kustomize base, components and an example overlay for one cell                                                           |
| `scripts`          | Render/invariant gate (`of-k8s-check`), image build, pinned workerd fetch, sanitization and sync gates                   |
| `integrations`     | Thin agent plugin manifests (remote MCP endpoint and metadata) published from this repository                            |
| `docs`             | Internal architecture, Kubernetes, API, operations, conformance and migration notes                                      |
| `docs-site`        | Public documentation source for <https://docs.openflare.app>                                                             |

## Documentation

The public documentation at <https://docs.openflare.app> is generated from
`docs-site/` in this repository; that directory is the documentation source of
truth. The legacy `becoolme/openflare-docs` repository is retired and must not
receive content edits. The `Docs site` workflow builds the exact artifact that
it deploys to `docs.openflare.app` from `main`; the required external GitHub
environment and Cloudflare credential setup is documented in
[CONTRIBUTING.md](CONTRIBUTING.md#documentation-site).

## Try it: the whole platform on one Docker host

Everything — control plane **and** a real workerd cell — on one Docker host,
pulling the published release images (no Rust build, no workerd fetch, no
second checkout). Pin the release tag, verify the signed digest record's
commit binding and the compose bundle hash bound into it, extract the
bundle beside the same-tag checkout, and run Compose with the checkout as its
project directory. The bundle is how direct Compose receives the release-time
image digests: they cannot exist in the git tag because the images are built
after the tag is cut. Its exact sha256 is recorded in the signed
`image-digests.txt`; install `cosign` first because it is the external trust
bootstrap for that release evidence.

```sh
tag=vX.Y.Z   # choose a published release tag
git clone --depth 1 --branch "$tag" https://github.com/becoolme/openflare-control
cd openflare-control
release_dir=../openflare-release-$tag
mkdir -p "$release_dir/compose"
cd "$release_dir"

base="https://github.com/becoolme/openflare-control/releases/download/$tag"
curl -fsSLO "$base/image-digests.txt" "$base/image-digests.txt.sigstore.json" "$base/openflare-compose.tar.gz"
cosign verify-blob --bundle image-digests.txt.sigstore.json \
  --certificate-identity https://github.com/becoolme/openflare-control/.github/workflows/release-images.yml@refs/heads/main \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  image-digests.txt
commit_count=$(grep -c '^# commit: ' image-digests.txt || true)
[ "$commit_count" -eq 1 ] || { echo 'expected exactly one commit binding in image-digests.txt' >&2; exit 1; }
commit=$(sed -n 's/^# commit: //p' image-digests.txt)
printf '%s\n' "$commit" | grep -Eq '^[0-9a-f]{40}$' || { echo 'malformed commit binding in image-digests.txt' >&2; exit 1; }
[ "$(git -C ../openflare-control rev-parse HEAD)" = "$commit" ] || { echo 'release commit binding mismatch' >&2; exit 1; }
compose_count=$(grep -c '^# compose-sha256: ' image-digests.txt || true)
[ "$compose_count" -eq 1 ] || { echo 'expected exactly one compose hash in image-digests.txt' >&2; exit 1; }
compose_sha256=$(sed -n 's/^# compose-sha256: //p' image-digests.txt)
printf '%s\n' "$compose_sha256" | grep -Eq '^[0-9a-f]{64}$' || { echo 'malformed compose hash in image-digests.txt' >&2; exit 1; }
actual=$(node -e 'const c=require("crypto"),f=require("fs");process.stdout.write(c.createHash("sha256").update(f.readFileSync("openflare-compose.tar.gz")).digest("hex"))')
[ "$actual" = "$compose_sha256" ] || { echo 'compose bundle sha256 mismatch' >&2; exit 1; }
tar -xzf openflare-compose.tar.gz -C compose
cd ../openflare-control

node scripts/all-in-one-setup.mjs    # writes .env once (generated secrets)
compose_file=$release_dir/compose/docker-compose.all-in-one.yml
docker compose --project-directory . -f "$compose_file" up -d
```

The extracted files stay outside the git checkout; `--project-directory .`
makes Compose resolve the checkout-relative helper files and `.env` while
reading the digest-stamped compose file. The extracted first-party image
references carry both the exact release tag and the release train's `sha256`
digest. They are stamped from the same signed `image-digests.txt` evidence
that the installer and updater verify before starting or rolling out a
release, and the archive bytes are pinned by that record's
`# compose-sha256:` binding. Do not point `OPENFLARE_IMAGE_TAG` at a
different release in this checkout: the tag in the verified bundle is the
release coordinate and its digest is the pulled content. Use the same
`--project-directory .` and `-f` arguments for every later Compose command in
this direct-compose checkout.

`cell-init` provisions the cell, issues its pull token, renders every config
and seeds the shared secrets — all idempotent. To browse worker hostnames
without per-host `/etc/hosts` entries, install the local per-domain resolver
once after the stack is up:

```sh
node scripts/all-in-one-local-dns.mjs   # sudo on macOS; only *.workers.local
```

This is local-development-only routing: macOS sends just the `workers.local`
suffix to the compose `worker-dns` container on loopback, and that container
answers `127.0.0.1`. It is not a general resolver and does not affect other
domains. See [the all-in-one guide](deploy/docker/all-in-one/README.md#local-worker-hostnames)
for ports, verification, removal and custom-domain setup.

Two or three minutes later:

```sh
node scripts/hello-all-in-one.mjs
```

This runs inside the plane image, so it needs nothing on the host: it
creates a team, worker and hostname, uploads a real bundle, deploys and
publishes it, waits for the cell to apply the signed snapshot, then invokes
the worker through the tenant ingress. You should end with:

```
worker response: hello from openflare: one click works
```

Invoke it yourself — the ingress routes on the Host header. With the local
resolver installed, use the printed hostname directly. The default ingress
port is `8080`; if `.env` sets `OF_PORT`, use that port instead:

```sh
curl http://<hostname-printed-by-hello>:8080/
```

Without the resolver, the same check works through an explicit Host header:

```sh
curl -H "Host: <hostname-printed-by-hello>" http://127.0.0.1:8080/
```

The console is on [http://127.0.0.1:8788](http://127.0.0.1:8788)
(sign in as `admin` with the `CONSOLE_AUTH_PASSWORD` in `.env`); the management API on
`127.0.0.1:8787`. Run the same Compose command with `down -v` to remove
everything including the volumes.

A Chinese quickstart is available at
[docs/quickstart.zh-CN.md](docs/quickstart.zh-CN.md), with the full
[one-click installation guide](docs/one-click-installation.zh-CN.md).

Details:

- **Images** come from `ghcr.io/becoolme/openflare-*`. The direct-compose
  quickstart uses the `openflare-compose.tar.gz` release bundle, whose
  first-party defaults are stamped as exact `release-tag@sha256` references
  and whose archive hash is pinned in signed `image-digests.txt`; the
  installer/updater paths authenticate that same signed evidence after pull.
  The `v*` tag trigger
  publishes the whole release train — cell images build from the _pinned_
  openflare contract revision, so the wire bytes always match the plane.
  Releases are multi-arch manifest lists for **`linux/amd64` and
  `linux/arm64`**, built on native runners and signed per platform. On either
  architecture Compose pulls the matching image automatically; no emulation
  or local build is required. Verify a manifest list with
  `docker buildx imagetools inspect ghcr.io/becoolme/openflare-plane:<tag>`.
- **In-panel updates**: the console has a read/write updater integration,
  but the privileged updater sidecar is opt-in and requires the external
  config contract (`OPENFLARE_ENV_FILE` and `OPENFLARE_CONFIG_ROOT`, normally
  under `/var/lib/openflare`). The console never mounts the Docker socket;
  only the narrow internal updater service does. See
  [docs/upgrades.md](docs/upgrades.md) for setup, upgrades, rollback and
  recovery.
- **Public exposure**: `--profile tls` adds Traefik on :80/:443 as a
  file-provider edge. Routes and Cloudflare DNS-01 certificate configuration
  must be rendered first; see
  [the all-in-one TLS guide](deploy/docker/all-in-one/README.md#tls-file-provider).
  Without it everything stays on loopback (trusted-network dev mode).
- **Building from source** instead of pulling: layer the dev override —
  `docker compose -f docker-compose.all-in-one.yml -f docker-compose.all-in-one.dev.yml up -d --build`
  — which needs the sibling openflare checkout (`OPENFLARE_DIR`) and the
  pinned workerd binary (`node scripts/of-fetch-workerd.mjs --arch linux-x64`).
  CI exercises that path on every PR so it cannot rot.
- The **plane-only** compose (`docker-compose.yml`) is a development and
  smoke-test stack without a cell — snapshots are signed but nothing executes
  them. It requires `POSTGRES_PASSWORD` and ships no database credential.
  Prefer the all-in-one for evaluation.

### Developer CLI vs operator CLI

`of` (in [becoolme/openflare](https://github.com/becoolme/openflare)) is the
developer CLI. It runs on your laptop, embeds a local runtime and deploys
workers; it never drives a production server.

`ofctl` is the operator CLI for a self-hosted Docker all-in-one server. It is
released by this repository, under the same release tag and the same signing
as the images, and runs as root on the server it manages. It installs the
stack, reports status, starts/stops services, streams logs, reads and changes
non-secret configuration, backs up and restores, delegates upgrades and
rollbacks to the updater and removes the stack:

```sh
curl -fsSL https://github.com/becoolme/openflare-control/releases/latest/download/install | sudo -E sh   # installs ofctl, then runs ofctl install
sudo ofctl status
sudo ofctl upgrade
sudo ofctl rollback
```

Run the bootstrap through `sudo -E`: it must be root to write `/usr/local/bin/ofctl`
and to pass the installer's root preflight, and `-E` preserves exported
variables such as the Cloudflare API tokens. The bootstrap installs `ofctl` to
`/usr/local/bin/ofctl` by default; set `OPENFLARE_OFCTL_INSTALL_DIR` (exported
so `sudo -E` keeps it) to choose another destination directory.

The one-liner is trust-on-first-use (TOFU): it executes the bootstrap script
over TLS to GitHub before any signature check can run, because the script
that performs the verification is the payload being executed, and `latest`
moves as new releases publish. Once running, that script verifies the
downloaded `ofctl` (sha256 plus its sigstore bundle with a pin-verified
cosign and the exact release-workflow identity) before installing it. For
the verified path, pin a tag, download the bootstrap with its checksum and
signature assets, verify both before execution, and only then run it:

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

Use a `cosign` obtained independently of the bootstrap script: the sha256
check proves transport integrity against the published checksum, and the
sigstore check proves the release workflow signed these exact bytes. See
[operations](docs/operations.md#operator-cli-ofctl) for the bootstrap
environment invariants.

The historical `install.sh` asset remains as a compatibility shim: it forwards
`install`, `status`, `doctor`, `start`, `stop`, `restart`, `logs`, `upgrade`,
`rollback`, `config`, `backup`, `restore`, `repair-updater`, `ext` and
`uninstall` to `ofctl`, and a flag-only invocation still runs the install flow. See
[operations](docs/operations.md#operator-cli-ofctl) and
[upgrades](docs/upgrades.md#terminal-upgrades-with-ofctl).

## Deploy on Kubernetes

Prerequisites: a K3s/Kubernetes cluster with a shared ingress and wildcard DNS,
an S3-compatible store, Kvrocks, Postgres, and an OpenFlare checkout
(unmodified upstream) at `../openflare` or `$OPENFLARE_DIR`.

```sh
# 1. plane database + service (outside or inside the cluster)
export DATABASE_URL=postgresql://user:pass@host/openflare_plane
export PLANE_ADMIN_TOKEN="$(openssl rand -hex 32)"
export PLANE_SIGNING_SECRET="$(openssl rand -hex 32)"
export PLANE_SECRETS_KEY="$(openssl rand -hex 32)"
export PLANE_BUNDLE_DIR=/var/lib/openflare/bundles
pnpm --filter openflare-plane start        # prints keyId + publicKey

# 2. build and push the cell images (plus the opt-in container-agent) from the pinned workerd fork
OF_REGISTRY=ghcr.io/your-org \
WORKERD_SHA256=$(node scripts/of-fetch-workerd.mjs --arch linux-x64 | sed -n 's/^WORKERD_SHA256=//p') \
  ./scripts/of-build-images.sh --push --tag openflare-$(date +%Y%m%d)

# 3. fill the overlay and apply
$EDITOR deploy/k8s/overlays/example       # every REPLACE_ME_* plus image digests
OPENFLARE_DIR=../openflare node scripts/of-k8s-check.mjs deploy/k8s/overlays/example
kubectl apply -k deploy/k8s/overlays/example
```

The overlay documents every placeholder: control-plane URL, trusted key, cell
id, wildcard TLS secret, storage class, S3/Kvrocks endpoints and the
`of-secrets` keys. The render gate fails on residual placeholders, tag-only
images, or an ingress exposing anything but `:8080`.

See [docs/kubernetes.md](docs/kubernetes.md) for networking, image publishing
and rollout/rollback.

## Workers Cache (Docker and Kubernetes)

The runtime cache is off until a version opts in; the **shared upper tier**
(A4) is the same two-part switch in both install forms:

|         | Docker Compose (all-in-one)                    | Kubernetes                                           |
| ------- | ---------------------------------------------- | ---------------------------------------------------- |
| config  | `deploy/docker/all-in-one/config/of-host.toml` | `deploy/k8s/base/config/of-host.toml` (and overlays) |
| env     | `OF_CACHE_UPPER_URL` on the `of-host` service  | `OF_CACHE_UPPER_URL` on the `of-host` container      |
| backend | the compose `redis` service                    | any Redis/Kvrocks the pod can reach                  |

Enable by uncommenting `[cacheUpper]` **and** setting `OF_CACHE_UPPER_URL`
(use a Secret `valueFrom` when the URL carries credentials). A missing,
unreachable or slow backend degrades to local-only — never a fake hit. The
purge channel (`[cache_purge]` + `OF_CACHE_PURGE_TOKEN`) is separate and is
already wired in both forms. `scripts/of-k8s-check.mjs`
(`cacheUpperFailures`) fails the Kubernetes render when the pair is
half-wired; the all-in-one e2e opts in for the source build.

Per-hostname traffic analytics use the same shape: `[traffic_analytics]` in
`cell-controller.toml` plus `OF_TRAFFIC_ANALYTICS_TOKEN` on both the of-host
and cell-controller containers (of-secrets key `traffic-analytics-token`).
An empty token leaves analytics off; managed upgrades and `--upgrade-env` backfill only a missing token.

## Deploy a worker

```sh
# Secrets come from env so they never land in argv/ps history.
export SEED_SECRET_API_KEY=...
pnpm --filter openflare-plane exec tsx src/seed.ts \
  --cluster prod-cell-1 --team demo --name hello \
  --version ver-1 --digest <sha256-of-bundle> \
  --var GREETING=hello --secret API_KEY \
  --hostname hello.workers.example.com
```

The cell pulls `GET /api/internal/clusters/<cell>/of/desired`, fetches the
bundle by digest, and reports `POST .../desired/ack`. Vars and secret values
are only served through the authenticated `render-inputs` endpoint. The full
cell API is in [docs/api.md](docs/api.md).

## Security model

- **Single trusted owner**, like OpenFlare's standalone mode. This is not a
  hostile multi-tenant boundary; run one plane per trust domain and keep it on
  a private network.
- Every cell endpoint requires that cell's own pull token, compared in
  constant time. Credentials are issued per cell by the management API; only
  their sha256 is stored, so a leaked token cannot read another cell or the
  management API.
- The management API requires a separate, at-least-32-character
  `PLANE_ADMIN_TOKEN`; it never falls back to a cell token, so a leaked cell
  credential cannot become a management credential.
- Browsers sign in to the console on `/sign-in`: the installation
  administrator as `admin` with `CONSOLE_AUTH_PASSWORD` (at least 16
  characters), members with their own login and personal credential (issued
  in Settings → Team members). The plane verifies the credentials and issues
  a revocable session; the console keeps it in an HttpOnly, `SameSite=Strict`
  cookie (`__Host-of_session` over HTTPS) and forwards it to the plane, which
  applies the principal's permissions on each request. Failed sign-ins are
  rate limited, sessions expire after 12 hours idle or 7 days, and sign-out
  or revocation takes effect immediately. The health check is public. See
  [docs/console.md](docs/console.md#sign-in-and-sessions).
- Desired snapshots are Ed25519-signed over canonical JSON v2; the key is
  derived from `PLANE_SIGNING_SECRET` and its public key must be listed in each
  component's `trustedKeys`. Cells reject replayed, tampered, mis-scoped or
  expired envelopes and fail closed.
- Secrets never appear in the desired document — only references do. They are
  encrypted at rest with AES-256-GCM under a dedicated, independent
  `PLANE_SECRETS_KEY`; rotating the signing key does not touch them.
- Bundle bytes are served only for digests referenced by a retained
  publication (no existence oracle), and size-capped.
- Deployment manifests contain no private addresses or credentials, and no
  internal hosts or agent working notes appear in the public tree
  (`pnpm run check:sanitized` enforces both).

The guarantees, explicit non-guarantees, trust boundaries and the test that
supports each claim are in
[docs/security/assurance-case.md](docs/security/assurance-case.md).

Rotating the signing key, retention, backups and failure modes:
[docs/operations.md](docs/operations.md).

## Store contract and conformance

`openflare-control` exports `storeConformanceCases`, a framework-free suite
every `OfControlStore` implementation must pass. Other stores (for example a Prisma-backed one) run it too; `apps/plane` runs the same cases against Postgres:

```sh
DATABASE_URL=postgresql://.../openflare_plane_test pnpm --filter openflare-plane test
```

Adding a store method or changing semantics requires a case there. See
[docs/conformance.md](docs/conformance.md) for a third-party implementation
walkthrough.

## Quality gates

```sh
pnpm --filter openflare-control test        # unit + property + boundary tests
DATABASE_URL=... pnpm --filter openflare-plane test
pnpm lint && pnpm format:check && pnpm run typecheck
pnpm run check:package                      # publint (exports/files)
OPENFLARE_DIR=../openflare pnpm run check:openflare-contract  # checks the pinned runtime revision
pnpm run check:package-consumption          # pack + install + import in an empty project
pnpm run check:sanitized                    # no private refs in public tree
# real container + real Postgres (requires docker compose):
PLANE_ADMIN_TOKEN=... PLANE_SIGNING_SECRET=... PLANE_SECRETS_KEY=... \
  CONSOLE_AUTH_PASSWORD=... pnpm test:e2e:docker
# real kind cluster + Postgres (requires kind/kubectl):
PLANE_ADMIN_TOKEN=... PLANE_SIGNING_SECRET=... PLANE_SECRETS_KEY=... \
  CONSOLE_AUTH_PASSWORD=... pnpm test:e2e:kind
OPENFLARE_DIR=../openflare node scripts/of-k8s-check.mjs --template deploy/k8s/overlays/example
```

CI runs the same gates plus coverage thresholds (currently 79% statements in
the package, 84% in the service), a Postgres conformance job, a container
build, and the kustomize render gate. The test suite covers canonical JSON
(including property tests), signing, the ACK/desired contract (pinned to
OpenFlare's cross-language wire fixtures), hostname/binding validation, publish
eviction and concurrency, HTTP auth/limits/isolation, retention and the shared
store conformance cases.

## Status

- Cell channel: desired, ACK, render-inputs, bundles — implemented.
- Management API (`/api/v1`): cells, workers, versions, vars, secrets,
  hostnames, bundles, publish/publications, teams/quotas, D1/R2/KV/queue/
  workflow/Hyperdrive resources, runtime metrics/report ingest, stats,
  workflow/DO instance listings, D1/cell ops, logs and retention prune —
  implemented
  ([docs/management-api.md](docs/management-api.md)).
- D1, generic cell-op and log channels: implemented (pull/ACK/ingest), not just
  empty shapes.
- Per-worker CPU/cold starts remain explicit `null`s in the pinned runtime:
  the usage series folds optional meter `cpuMs`/`coldStarts` fields and
  distinguishes unreported buckets from zero, pending Runtime measurement.
  Queue `delivered`, workflow per-state counters and DO active-instance counts
  come from Runtime reports when available; instance ids/storage are listed
  from the engine class dirs.
- Console: list pages (workers, D1, R2, KV, queues, workflows, durable objects)
  read the live management API through a same-origin proxy; `/kit/api` lists the
  remaining gaps (metrics, Hyperdrive, queue/D1/R2/DO stats, workflow instances,
  team/quota).
- Multi-cell: one plane serves any number of cells keyed by `cellId`; one cell
  is one pod (see the manifests).

## Project

- [Roadmap](ROADMAP.md)
- [Governance](GOVERNANCE.md)
- [AI declaration](AI-DECLARATION.md)
- [Contributing](CONTRIBUTING.md)
- [Security](SECURITY.md)

License: MIT.

## Roadmap

The roadmap themes and explicit non-goals live in [ROADMAP.md](ROADMAP.md).
The issue tracker is authoritative for individual items and priorities.
