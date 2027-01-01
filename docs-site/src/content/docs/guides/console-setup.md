---
title: Console setup
description: Operator settings behind console pages that report a feature is not enabled, including host metrics, Analytics Engine, client IP logs, image builds, containers, cells, passkeys and GitHub installations.
---

Some console pages say a feature is not enabled on this installation or cell. Those pages depend on deployment settings, cell capabilities, or scripts run by an operator on the server. Tenant users cannot change them; the instructions live here.

## Host metrics

Cells report host metrics every minute. The plane host reports its own metrics only when `PLANE_HOST_METRICS=on` is set in the plane environment. After editing the plane environment, recreate the `plane` service so the setting takes effect.

## Analytics Engine

The Analytics Engine page requires the active cell to report the `analyticsEngine` capability (`analyticsEngine=true`). Check the cell's reported capabilities with the [management API](/guides/management-api/):

```sh
curl -sS -H "$AUTH" $PLANE/api/v1/cells | jq '.data.cells[] | {cellId, capabilities}'
```

If the capability is absent, update the cell runtime to a build that supports Analytics Engine and deploy it with its cell configuration rendered by `of init`/`cell-init`.

## Logs client IP

IP and country fields require an `[ingress.clientIp]` section in the cell's `of-host.toml`. On a one-click install, `cell-init` renders this section from the edge mode and trusted proxy addresses; for a manual Compose setup, set it in the cell configuration and restart the cell. Values may still be privacy-truncated by the plane.

## Image builds

The console shows `OF_IMAGE_BUILDS_DISABLED` and refuses upload and GitHub builds when the plane-wide build flag is off. On a one-click install, enable the build plane and recreate the stack with:

```sh
sudo bash install.sh --reconfigure --enable-builds
```

See [Containers and image builds](/guides/containers/#image-builds-on-an-all-in-one-install) for the registry host, gVisor and build-runner requirements.

## Standalone containers

Apps and Projects require the `standaloneContainers` capability. On a one-click install, enable it with a command that includes container worker support:

```sh
sudo bash install.sh --reconfigure --enable-containers --enable-standalone-containers
```

Worker containers declared with `[[containers]]` are separate from standalone containers and live on a worker's **Containers** tab. See [Containers](/guides/containers/#enable-containers-on-an-all-in-one-install).

## Container workers

A worker's **Containers** tab appears only when the active cell reports the `containers` capability. Enable container workers on an all-in-one install with:

```sh
sudo bash install.sh --reconfigure --enable-containers
```

## Public TCP

Standalone containers offer no public TCP endpoint until the cell host is given a public address for it. On a one-click install, run:

```sh
sudo bash install.sh --reconfigure --standalone-public-tcp-address <address>
```

Then reload the app page. Recreating the stack keeps existing data. See [Installer options](/docker/installer-options/#optional-features).

## Worker templates and cell capabilities

Each worker template requires one or more cell capabilities (`cron`, `kv`, `d1`, `r2`, `queue`, `workflows`, `containers`, or `analyticsEngine`). A cell reports a capability once its runtime is configured for it. Check the capabilities with the management API as shown under [Analytics Engine](#analytics-engine). The Container template stays hidden on a cell without `containers`; other templates stay visible but disabled with the missing capability list in the operator details.

## Cells

A cell is one server's runtime. Provision a new server from the management node with `scripts/enroll-node.sh`, then run `scripts/install-node.sh` on the new node with the environment it prints:

```sh
./scripts/enroll-node.sh cell-east 10.8.0.12:8080
sudo ./scripts/install-node.sh --plane-url https://api.example.com --trusted-cidr 203.0.113.10/32
```

The management node needs `PLANE_ADMIN_TOKEN` (or `PLANE_ADMIN_TOKEN_FILE`) and `PLANE_URL` (default `http://127.0.0.1:8787`). The enrollment script creates the cell and registers its edge endpoints.

## Passkeys

Passkeys are off when the control plane does not know the console's public origin. Add the console origin as `CONSOLE_PUBLIC_ORIGIN` in the plane environment and recreate the `plane` container:

```sh
CONSOLE_PUBLIC_ORIGIN=https://console.example.com
```

The default is `https://<OPENFLARE_CONSOLE_HOST>`. Changing it changes the WebAuthn relying party, so existing passkeys stop working. See [Configuration](/docker/configuration/#edge-traefik-public-tls).

## GitHub installations

Prefer creating or connecting a GitHub App in **Settings → GitHub App**; the plane seals and validates its credentials. When you register a GitHub installation manually, the private key and webhook secret fields are secret references rather than secret values: `file:/path` names a file on the server, and `env-file:NAME` names an environment-sourced file. The values are read from the control plane host and never pasted into the console. See [Git push deploy](/docker/git-push-deploy/).

## Request body capture

When the plane environment sets `PLANE_LOGS_REQUEST_BODY=off`, Workers cannot opt into request body capture. Remove that setting or set it to `allow`, then recreate the `plane` container, to let Workers enable masked capture from their observability settings.
