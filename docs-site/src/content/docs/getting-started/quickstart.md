---
title: Quickstart
description: Run the whole OpenFlare platform on one Docker host in loopback-only mode, prove it works with a hello worker, log in to the console, and deploy your first worker.
---

This page runs the complete platform — the control plane (the `plane` API plus the console) plus one runtime cell (the instance that serves your workers) — on a single Docker host, bound to `127.0.0.1` only. It is the fastest way to evaluate OpenFlare. Nothing is exposed to the network and no domain, DNS or TLS setup is needed.

:::note
This is the **loopback development path**. For a server reachable from the internet, with wildcard TLS certificates, use the [one-click install](/docker/one-click-install/) instead. See [Deploy with Docker](/docker/overview/) to choose between them.
:::

:::caution[Containers are not part of the macOS loopback path]
Container support in this all-in-one control-plane stack is an opt-in Linux capability. Use the one-click installer on a dedicated Linux host instead: `--enable-containers` for Container workers; long-running standalone containers (Projects/Apps) additionally require `--enable-standalone-containers`. The macOS loopback/dev path is not a supported configuration for the containers overlays: on macOS/Docker Desktop, OrbStack, or another VM-backed Docker service, the container runtime cannot provide the Linux host networking, `NET_ADMIN` control of Docker bridge firewall rules, the Linux group id of `/var/run/docker.sock`, or — outside the explicit dev opt-in — the gVisor registration the overlays require. A manual Linux development host must either register gVisor or use the explicit, unsandboxed `runc` opt-in documented in the complete [manual Containers, Apps and image-builds contract](/guides/containers/#manual-compose-containers-apps-and-image-builds); read those constraints before attempting the Compose overlay.
:::

## Prerequisites

- A host with Docker Engine and the Compose v2.20 or newer plugin (the `docker compose` command). (Engine v23 or newer is additionally required for the public TLS profile — see [Host requirements](/docker/overview/#host-requirements).)
- Node.js (any currently supported release), to run the setup and proof scripts (they are plain `.mjs` files with no dependencies to install).
- `git`.
- `cosign`, to verify the signed release evidence before running the Compose files.
- A `linux/amd64` or `linux/arm64` host. Release images are published for both architectures.

## 1. Get the authenticated release files

Choose the exact published release tag you want to run. The shipped Compose files that reference first-party release images are published as `openflare-compose.tar.gz`, whose image references carry the release-time digests. The archive does not ship its own cosign bundle; instead, the sigstore-signed `image-digests.txt` record pins both the release commit and the archive's exact sha256. Verify both before extracting anything:

```bash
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
compose_file=$release_dir/compose/docker-compose.all-in-one.yml
```

The extracted files stay outside the git checkout. The Compose commands below pass `--project-directory .` so checkout-relative helper files and `.env` still resolve in the checkout while the digest-stamped compose file is read from the verified bundle. Use the same `--project-directory .` and `-f` arguments for every later Compose command in this checkout.

## 2. Generate configuration

Run this from the repository root (the `openflare-control` directory from step 1):

```bash
node scripts/all-in-one-setup.mjs
```

You should see three `wrote … (mode 0600)` lines (for `.env`, the `database_url` secret file and the `postgres_password` secret file) followed by "next:" hints.

This creates a `.env` file in the checkout with generated secrets, and a `.aio-config/` directory holding the file-backed Compose secrets. Existing files are not overwritten, so re-running the script does not rotate credentials.

The generated `.env` contains the console password (`CONSOLE_AUTH_PASSWORD`), which you need in step 5.

:::tip[Image pinning]
The verified bundle already pins every first-party image as `<release-tag>@sha256:<digest>`. Do not use `OPENFLARE_IMAGE_TAG` to select a different release in this checkout; repeat step 1 for the release you want. See [Release images](/reference/release-images/).
:::

## 3. Start the stack

```bash
docker compose --project-directory . -f "$compose_file" up -d
```

The first run pulls images and runs a one-shot `cell-init` service that creates the cell record, issues its pull token and renders the runtime configuration. When it finishes, check the services:

```bash
docker compose --project-directory . -f "$compose_file" ps -a
```

`ps -a` includes stopped one-shot services. You should see the long-running services `Up` (or `healthy` where they define a health check) and the one-shot `cell-init` as `Exited (0)` — that is success, not a failure.

## 4. Prove it works

From the repository root, with the stack from step 3 still running:

```bash
node scripts/hello-all-in-one.mjs
```

The script creates a team and a hello worker through the management API, deploys it to the local cell, waits for the cell to ACK the publication, and sends a request to the cell. On success it prints:

```text
worker response: hello from openflare: one click works
```

If you see that line, the full path works: plane, signed desired state, cell pull and apply, and the runtime serving your worker.

## What is running

| Port | Service | Binding | Purpose |
| --- | --- | --- | --- |
| 8788 | Console | `127.0.0.1` | Web UI; also proxies `/api/v1` to the plane. |
| 8787 | Plane | `127.0.0.1` | Management API (`/api/v1`) and the cell channel. |
| 8080 | `of-host` | `127.0.0.1` | Worker ingress. Requests are routed by the `Host` header. |

Ports are bound to loopback by default; to reach them from another machine, use the public install rather than changing the bindings. See [Services and ports](/docker/services-and-ports/) for the variables that control binding.

## 5. Log in to the console

Open <http://127.0.0.1:8788>. Sign in on the sign-in form with:

- User: `admin`
- Password: the `CONSOLE_AUTH_PASSWORD` value in `.env`

```bash
grep CONSOLE_AUTH_PASSWORD .env
```

The plane verifies that password and issues a console session, so the browser never handles the admin token. See [The console](/guides/console/).

## 6. Send a request to your worker

Ingress routes by `Host` header, so you can test without any DNS by supplying the header yourself:

```bash
curl -H 'Host: hello-<suffix>.workers.local' http://127.0.0.1:8080/
```

Use the `hello-<suffix>.workers.local` hostname that the hello script printed (the worker name carries a random suffix, for example `hello-a1b2c3.workers.local`) or that the console shows for the worker; the example above assumes the default `workers.local` domain (`WORKERS_DOMAIN`). You should see the response body `hello from openflare: one click works`.

To resolve `*.workers.local` in a browser, see [Local hostnames](/docker/local-hostnames/).

## 7. Deploy your own worker

In the console:

1. Open **Workers** and choose **Create worker**.
2. Choose a source: start from the Hello World template or connect a GitHub repository, then deploy it and wait for the publication to show as applied (`APPLIED` in the Deployments list).
3. To deploy your own code instead, open the worker's **Files** tab to edit the deployed modules and use **Save & deploy**, or use **Deploy** on the worker page to add modules with the deploy dialog. See [The console](/guides/console/#deploy-dialog).

A fresh install has no team until one exists. Running the hello script in step 4 creates one. Otherwise create one through the API with the admin token (see [Management API](/guides/management-api/)) before using **Create worker**.

For wrangler-style projects, bindings and variables, continue with [Deploy a worker](/guides/deploy-a-worker/) and [Bindings](/guides/bindings/).

## Stop or reset

:::caution
Read this before the second command below: `down -v` permanently deletes every volume, including the control-plane database. The `.env` and `.aio-config/` files remain, but all workers and teams are gone, and there is no undo. Stop with plain `down` if you might want the data back.
:::

```bash
# stop, keep data
docker compose --project-directory . -f "$compose_file" down

# stop and delete all data (database, bundles, KV, R2, certificates) — irreversible
docker compose --project-directory . -f "$compose_file" down -v
```

## Going public

For a real deployment with your own domain, automatic wildcard TLS through Cloudflare DNS-01, and an installer that sets everything up under `/var/lib/openflare`, follow [One-click install](/docker/one-click-install/). To understand what you just started, read [Architecture](/getting-started/architecture/).
