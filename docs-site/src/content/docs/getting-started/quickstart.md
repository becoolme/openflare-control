---
title: Quickstart
description: Run the whole OpenFlare platform on one Docker host in loopback-only mode, prove it works with a hello worker, log in to the console, and deploy your first worker.
---

This page runs the complete platform (control plane plus one runtime cell) on a single Docker host, bound to `127.0.0.1` only. It is the fastest way to evaluate OpenFlare. Nothing is exposed to the network and no domain, DNS or TLS setup is needed.

:::note
This is the **loopback development path**. For a server reachable from the internet, with wildcard TLS certificates, use the [one-click install](/docker/one-click-install/) instead. See [Deploy with Docker](/docker/overview/) to choose between them.
:::

## Prerequisites

- A host with Docker and Docker Compose v2 (the `docker compose` command).
- Node.js, to run the setup and proof scripts (they are plain `.mjs` files with no dependencies to install).
- `git`.
- A `linux/amd64` or `linux/arm64` host. Release images are published for both architectures.

## 1. Get the code

```bash
git clone https://github.com/becoolme/openflare-control
cd openflare-control
```

## 2. Generate configuration

```bash
node scripts/all-in-one-setup.mjs
```

This creates a `.env` file in the checkout with generated secrets, and a `.aio-config/` directory holding the file-backed Compose secrets. Existing files are not overwritten, so re-running the script does not rotate credentials.

The generated `.env` contains the console password (`CONSOLE_AUTH_PASSWORD`), which you need in step 5.

:::tip[Pin the image tag]
The compose file defaults to the `v0.17.0` release images. To pin a specific release, set `OPENFLARE_IMAGE_TAG` in `.env` before starting. See [Release images](/reference/release-images/).
:::

## 3. Start the stack

```bash
docker compose -f docker-compose.all-in-one.yml up -d
```

The first run pulls images and runs a one-shot `cell-init` service that creates the cell record, issues its pull token and renders the runtime configuration. When it finishes, check the services:

```bash
docker compose -f docker-compose.all-in-one.yml ps
```

## 4. Prove it works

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

Use the `hello-<suffix>.workers.local` hostname that the hello script printed (the worker name carries a random suffix, for example `hello-a1b2c3.workers.local`) or that the console shows for the worker; the example above assumes the default `workers.local` domain (`WORKERS_DOMAIN`).

To resolve `*.workers.local` in a browser, see [Local hostnames](/docker/local-hostnames/).

## 7. Deploy your own worker

In the console:

1. Open **Workers** and choose **Create worker**.
2. Start from the Hello World template, or upload your own bundle.
3. Deploy it and wait for the publication to show as applied.

A fresh install has no team until one exists. Running the hello script in step 4 creates one. Otherwise create one through the API with the admin token (see [Management API](/guides/management-api/)) before using **Create worker**.

For wrangler-style projects, bindings and variables, continue with [Deploy a worker](/guides/deploy-a-worker/) and [Bindings](/guides/bindings/).

## Stop or reset

```bash
# stop, keep data
docker compose -f docker-compose.all-in-one.yml down

# stop and delete all data (database, bundles, KV, R2, certificates)
docker compose -f docker-compose.all-in-one.yml down -v
```

:::caution
`down -v` permanently deletes every volume, including the control-plane database. If you ran `down -v`, regenerate nothing by hand: the `.env` and `.aio-config/` files remain, but all workers and teams are gone.
:::

## Going public

For a real deployment with your own domain, automatic wildcard TLS through Cloudflare DNS-01, and an installer that sets everything up under `/var/lib/openflare`, follow [One-click install](/docker/one-click-install/). To understand what you just started, read [Architecture](/getting-started/architecture/).
