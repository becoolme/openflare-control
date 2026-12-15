---
title: Containers (experimental)
description: Run a digest-pinned container image behind a Durable Object, what a cell needs before it can run containers, why the feature is off by default, how to check a cell, and what "Cell lacks capabilities containers" means.
---

A Container worker pairs a Durable Object class (a stateful, addressable actor inside the worker) with a container image. The Durable Object starts the container and forwards requests to a port inside it, the same way as Cloudflare Containers (`ctx.container.start()`, `getTcpPort(port).fetch()`). A **cell** is the runtime node that executes this, and a **tenant** is one worker's isolated slice of it; the container processes below run per-tenant.

:::caution[Experimental and off by default]
Containers run tenant images on the cell host. A cell runs them only after an operator turns the feature on for that cell. **A default one-click or all-in-one install does not turn it on.** Enable it with the installer flag `--enable-containers` (see [Enable containers on an all-in-one install](#enable-containers-on-an-all-in-one-install)); there is no console setting for it. On cells without it, the console hides the **Container** template (and a worker's **Containers** tab never appears), and the API refuses Container workers.
:::

## Standalone containers (Apps and Projects)

Separately from Durable Object containers, a cell can run **standalone containers**: long-running services that are not Workers. They appear in the console as **Projects** and **Apps**, shown only when the cell reports the `standaloneContainers` capability. On an all-in-one install they are enabled with the separate installer flag `--enable-standalone-containers` (which requires `--enable-containers`); without it there are no Projects or Apps entries.

A standalone container is declared as a spec, not a Worker:

- **Image** pinned by digest, with optional registry credentials.
- **Ports** (1–16): named `containerPort` entries, each `http` or `tcp`.
- **Env and secrets**: up to 128 entries combined (value at most 32 KiB); secrets are table-backed and never appear in the stored spec.
- **Volumes** (at most 8): named volumes mounted at a path, 1–100 GiB, optionally read-only; volumes require `replicas = 1` and are immutable after create.
- **Replicas** 1–8, plus a restart policy (`always` or `onFailure`) and an optional `stopTimeoutSecs` grace period (1–3600).
- **Instance size**: a preset (`lite`, `basic`, `standard-1` … `standard-4`) or explicit vCPU/memory/disk values within the platform bounds.
- **Command/args** and an optional **health check** (http or tcp) round out the spec; unknown fields are rejected.

The rest of this page covers the platform requirements shared by both kinds of containers, then the Durable Object container flow in Workers. Standalone containers share the same cell sandboxing and runtime constraints, but are managed from Projects/Apps, not from a worker's Containers tab.

## Platform constraints before enabling either feature

Container workers and standalone containers use the same container-capable cell runtime. The supported all-in-one enablement path is the one-click installer on a dedicated Linux host:

| Feature | Installer flags |
| --- | --- |
| Container workers | `--enable-containers` |
| Standalone containers (Projects/Apps) | `--enable-containers --enable-standalone-containers` |

The installer checks that the host is Linux, verifies the Docker runtime and socket, derives the socket's group id, checks the host-network ports and firewall, writes the exact Compose settings and pre-pulls the egress interceptor. It does not install gVisor; install and register `runsc` first as described below.

Do not try to add the containers overlays to the loopback quickstart on macOS, whether Docker is provided by Docker Desktop, OrbStack or another VM-backed Docker service. Those overlays expect the Docker host itself to provide Linux host networking, `NET_ADMIN` control over Docker bridge firewall rules, a Linux `/var/run/docker.sock` group id and, outside the explicit development opt-in, a `runsc` runtime registered in that same Docker host. On macOS those interfaces belong to the Docker service's Linux virtual machine rather than the macOS host, so this is not a supported configuration.

Enabling either feature is a host-level trade-off: of-host, cell-controller and of-provider move into the Docker host network namespace, their control ports become host loopback listeners, and the container agent holds `NET_ADMIN` plus access to the Docker socket. Read [What changes on the host](#what-changes-on-the-host) before enabling it outside the installer.

### Manual Compose overlay on a Linux development host

The installer remains the supported path. For control-plane development on a dedicated Linux Docker host only, the overlay can be layered manually. Put these settings in `.env`:

```bash
OPENFLARE_ENABLE_CONTAINERS=1
OF_CONTAINER_INTERCEPTOR_IMAGE=cloudflare/proxy-everything@sha256:2ad982cde47939c10567677746361c7d5cccd029c75a4ab109860e2323bc7608
OF_DOCKER_SOCKET_GID=<linux-docker-socket-gid>
OF_CONTAINER_RUNTIME=runsc
```

The interceptor coordinate above is the exact digest-pinned default the installer writes. A mutable tag-only reference is rejected. `runsc` must already be registered with dockerd; derive the socket group id on the Linux host with `stat -c '%g' /var/run/docker.sock`. On a single-owner development host without gVisor, set `OF_CONTAINER_RUNTIME=runc` and `OF_CONTAINER_ALLOW_RUNC_DEV=1` instead. That explicit dev opt-in removes the sandbox between tenant images and the host kernel; never use it on a shared host.

Start the full layered Compose project, not only `of-container-agent` or `of-ingress-loopback`. `cell-init` in the base file renders the cell configuration, of-host and its sidecars must be recreated in the host network namespace, and service dependencies span both files:

```bash
docker compose -f docker-compose.all-in-one.yml \
  -f docker-compose.all-in-one.containers.yml \
  --profile containers up -d
```

For standalone containers, also set `OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1` in `.env` and layer the standalone overlay after the containers overlay. Standalone containers have their own runtime setting, `OF_STANDALONE_RUNTIME`, which also defaults to `runsc`. On a single-owner development host without gVisor, set `OF_STANDALONE_RUNTIME=runc` as well and leave `OPENFLARE_TRUST_MODE=single-owner` (the default); shared trust mode forbids `runc` and requires enforced disk quotas.

```bash
docker compose -f docker-compose.all-in-one.yml \
  -f docker-compose.all-in-one.containers.yml \
  -f docker-compose.all-in-one.standalone-containers.yml \
  --profile containers up -d
```

## Why it is off by default

A worker runs inside workerd's V8 isolates. A container is a real process on the host, so the cell needs more before it can run one safely:

- **Docker socket access**, given only to a dedicated agent. workerd and of-host never see the real socket. They get a per-tenant socket from the agent instead.
- **A sandboxed runtime.** Production cells must use gVisor (`runsc`). Plain `runc` is allowed only in development, with an explicit acknowledgement flag.
- **An egress interceptor** in front of every container, pinned by image digest.
- **Host networking for of-host**, because workerd reaches the container's published port on `127.0.0.1`.

If any of these is missing, a deploy that declares containers would produce a worker that cannot start its container. OpenFlare fails closed instead: a cell reports the `containers` capability only when its operator has enabled it, and the control plane refuses Container workers on every other cell.

## Check whether a cell can run containers

Each cell reports its capabilities to the control plane. List them with the [management API](/guides/management-api/) (`$PLANE` and `$AUTH` as set up there):

```sh
curl -sS -H "$AUTH" $PLANE/api/v1/cells | jq '.data.cells[] | {cellId, capabilities}'
```

You should see one entry per cell; a cell ready for Container workers shows `"containers": true` in its capabilities. A cell can run Container workers only if `capabilities.containers` is `true`. A cell that has not reported capabilities yet (`null`) fails closed: every required capability counts as missing until the cell reports it.

## What you see on a cell without containers

| Where | What happens |
| --- | --- |
| Console, worker page | There is no Containers side-nav entry. A worker's **Containers** tab appears only when the selected cell reports `containers: true` and the active version declares `[[containers]]`. |
| Console, **Create worker** | The **Container** template is hidden. Templates that need other missing capabilities (`cron`, `kv`, `d1`) stay visible but disabled, reading `Cell <cell> lacks <capability>`. |
| API, `POST /api/v1/cells/:cell/workers` with the `container` template | `409 OF_CELL_CAPABILITY_MISSING`, `Cell lacks capabilities: containers`. No worker is created. |
| `of deploy` or a version upload with `[[containers]]` | `409 OF_CELL_CAPABILITY_MISSING`. The active version does not change. |

:::note
The console and create-worker rows describe control-plane releases after v0.8.4. In v0.8.4 and earlier the template (and the then-existing Containers menu) are always shown, and the create call returns the error only after the worker has been created (see the next section).
:::

Fix it by deploying to a cell that reports `containers`, by removing `[[containers]]` from the worker, or by [enabling containers](#enable-containers-on-an-all-in-one-install) on the cell.

### A worker that shows starter code instead of its template

In v0.8.4 and earlier, the control plane checked capabilities only when the template was deployed, after the worker had already been created. The console showed `Cell lacks capabilities: containers`, but the worker stayed behind with no version, and its editor showed the default "hello" `main.js` instead of the template. That code never used a container.

To clean up such a worker, delete it, or deploy your own code to it (this replaces the template that never deployed). Later releases show a banner on it, *The Container template has not been deployed, so this Worker has no version yet*, with a **Resume template** button that works once the cell reports `containers`.

## What a cell needs

This is the reference list of what "enabled" means. The all-in-one installer sets all of it up when you pass `--enable-containers` (next section); the list is here for operators running the runtime some other way.

1. **of-host configuration.** `of init --enable-containers --container-egress-interceptor-image <ref>@sha256:<digest>` renders these keys into `of-host.toml`:

   ```toml
   containerAgentDir = "/data/container-agent/sockets"
   containerAgentDescriptorDir = "/data/container-agent/descriptors"
   containerAgentSecretDir = "/data/container-agent/secrets"
   containerRegistryCredentialsFile = "/data/render-inputs/container-registry-credentials.json"
   containerAgentRegistryCredentialDir = "/data/container-agent/registry-credentials"
   containerEgressInterceptorImage = "registry.example.com/proxy@sha256:<64 hex>"
   ```

   The interceptor image must be pinned by digest. A mutable tag-only reference is rejected.
2. **The container agent.** `of-container-agent-supervisor` (shipped in the runtime image) is the only process that mounts `/var/run/docker.sock`. It needs `NET_ADMIN` in the host network namespace to manage per-tenant bridge firewall rules, and the same directories as of-host. It is started with `--policy-runtime runsc` and `--platform-allowed-digest` set to the interceptor's digest.
3. **gVisor (`runsc`)** installed as a Docker runtime on the host. `--policy-runtime runc --allow-runc-dev` is for development only.
4. **of-host on the host network.** The bridge-network topology used by the all-in-one stack cannot run containers.
5. **The capability bit.** `containers = true` in `cell-controller.toml`, so the cell reports `containers` to the control plane. Set it last, after everything above works. The control plane trusts this bit.

## Enable containers on an all-in-one install

From the first control-plane release after v0.8.4, the one-click installer can turn containers on for the built-in cell. It is opt-in, like `--enable-tls` or git deploy: without `--enable-containers` the install is exactly what it was before.

### 1. Install gVisor on the host

The installer does not install the sandbox runtime for you. Install `runsc` and register it with Docker first, following the [gVisor install guide](https://gvisor.dev/docs/user_guide/install/):

```sh
# after installing the runsc and containerd-shim-runsc-v1 binaries
sudo runsc install -- --network=host
sudo systemctl reload docker
docker info --format '{{json .Runtimes}}'   # must list "runsc"
```

The `--network=host` runtime option is required: tenant containers share the network namespace of their egress-interceptor sidecar, and the installer refuses a `runsc` registration without it.

:::caution
Before you continue: enabling containers puts the cell's control ports on host loopback and gives the container agent root-equivalent access to Docker (see [What changes on the host](#what-changes-on-the-host) below). Only do this on a host dedicated to OpenFlare.
:::

### 2. Run the installer with `--enable-containers`

```sh
sudo bash install.sh --enable-containers
```

To turn it on for an existing install without resetting the other inputs, add `--reconfigure` (see [installer options](/docker/installer-options/)):

```sh
sudo bash install.sh --reconfigure --enable-containers
```

| Flag | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `--enable-containers` / `--disable-containers` | `OPENFLARE_ENABLE_CONTAINERS` (`1`/`0`) | off | Turns the feature on or off. |
| `--container-interceptor-image REF` | `OPENFLARE_CONTAINER_INTERCEPTOR_IMAGE` | `cloudflare/proxy-everything@sha256:2ad982cde47939c10567677746361c7d5cccd029c75a4ab109860e2323bc7608` | The egress interceptor placed in front of every tenant container. Must be `name@sha256:<64 hex>`; a mutable tag-only reference is rejected. The same digest is passed to of-host and to the agent's `--platform-allowed-digest`. |
| `--container-runtime RUNTIME` | `OPENFLARE_CONTAINER_RUNTIME` | `runsc` | The Docker runtime for tenant containers. `runsc` is the only production value. |
| `--container-allow-runc-dev` | `OPENFLARE_CONTAINER_ALLOW_RUNC_DEV=1` | off | **Development only.** Required together with `--container-runtime runc`, which runs tenant containers without a sandbox. Any other runtime (for example `kata`) is refused. |

The choices are saved in the install's `.env`. Re-running the installer with `--reconfigure` and the updater keep them, so a later update keeps containers on.

### 3. Check the preflight

With containers enabled, the installer stops before changing anything if one of these fails:

| Error | Cause and fix |
| --- | --- |
| `E_CONTAINERS_RUNTIME` | Docker is missing, or the chosen runtime is not registered. Install gVisor, run `runsc install -- --network=host` and reload Docker. |
| `E_CONTAINERS_DOCKER_SOCKET` | `/var/run/docker.sock` is missing or its group cannot be read. The agent needs the local Docker socket. |
| `E_PORT_BUSY` | One of tcp/9090, 9091, 9493, 9494, 9495, 19543 or 18080 is already used on the host (see below). |
| `E_PREFLIGHT_FIREWALL` | ufw is active and does not let the Compose bridge reach the cell ingress. Run `ufw allow from 172.31.42.0/24 to any port 18080 proto tcp`, then re-run the installer. |

After the install, the cell reports the capability within a minute or so. [Check it](#check-whether-a-cell-can-run-containers), then create a worker from the **Container** template. Its first request pulls nginx and starts it under gVisor, which can take a while on a cold host.

### What changes on the host

Containers add a Compose overlay (`docker-compose.all-in-one.containers.yml`) and the `containers` profile on top of the normal stack:

- **of-host, cell-controller and of-provider move to the host network.** workerd reaches each tenant container's published port on `127.0.0.1`, so of-host cannot stay on the Compose bridge. Their internal ports (9090, 9091, 9493–9495, 19543) are bound on host loopback, and the cell ingress listens on `172.31.42.1:18080`, the gateway of the Compose bridge. Traefik and the plane reach the cell through that address, and nothing on these ports is published on the public interface.
- **One new service, `of-container-agent`,** is the only container that mounts `/var/run/docker.sock` and the only one with `NET_ADMIN`. It runs on the host network so it can manage per-tenant bridge firewall rules, and it starts with `--policy-runtime runsc` (or `runc` only with the dev flag).
- **A small loopback forwarder** carries the cell's ingress port from the host network to the bridge address above.
- **The cell's data-plane addresses on the Compose bridge are fixed**, so host-network services can reach Postgres and the other bridge services by address.

These trade-offs are the reason the feature is opt-in: the cell's control ports share the host's loopback, and the agent has root-equivalent access to Docker. Do not enable containers on a host that runs other workloads on those ports, or where you do not trust the cell operators with Docker.

### Turning it off

Re-run with `--reconfigure --disable-containers`. The installer removes the agent and forwarder containers and returns the cell to the bridge network. The cell stops reporting `containers`, and Container workers on it stop deploying. Tenant containers that are still running are not deleted automatically; remove them with `docker ps` / `docker rm` if needed.

Downgrading to a release that does not have the Containers overlay while the feature is on fails closed: the installer and updater refuse to start the stack without it. Disable containers first.

## Try it locally (standalone runtime)

The runtime repository has a development overlay that sets up all of the above on one Docker host, using `runc`. It runs the standalone runtime (`of deploy` straight to the cell), not the control plane and console. This runtime-only path is for Container workers; it does not enable control-plane standalone containers (Projects/Apps), and the all-in-one containers overlays remain unsupported on macOS.

```sh
git clone https://github.com/becoolme/openflare
cd openflare
OF_CONTAINER_INTERCEPTOR_IMAGE=cloudflare/proxy-everything@sha256:2ad982cde47939c10567677746361c7d5cccd029c75a4ab109860e2323bc7608 \
docker compose \
  -f deploy/standalone/docker-compose.yml \
  -f deploy/standalone/docker-compose.containers.yml \
  up --build
```

You should see the stack come up with the ingress listening on `OF_PORT` (default `8080`) — that is where the example worker below is served.

- `OF_CONTAINER_INTERCEPTOR_IMAGE` is required and must be digest-pinned. The value above is the same pinned default the installer uses; substitute your own digest-pinned interceptor only when you maintain one.
- On Linux, set `OF_DOCKER_SOCKET_GID` to the group id of the host's Docker socket. The default (`0`) matches Docker Desktop and OrbStack.
- Set `OF_CONTAINER_RUNTIME=runsc` only on a host where gVisor is installed.
- The ingress listens directly on `OF_PORT` (default `8080`) because of-host uses host networking.

`examples/standalone-container` in that repository is a working Container worker (digest-pinned nginx). `deploy/standalone/e2e-containers.sh` builds the stack, deploys it and checks it end to end.

## Worker configuration

OpenFlare accepts a strict subset of Cloudflare's `[[containers]]`:

```toml
name = "container-demo"
main = "main.js"
compatibility_date = "2026-04-01"

[durable_objects]
bindings = [{ name = "CONTAINER_ACTOR", class_name = "ContainerActor" }]

[[migrations]]
tag = "v1"
new_sqlite_classes = ["ContainerActor"]

[[containers]]
class_name = "ContainerActor"
image = "nginx@sha256:7fc0fb4af7bf006aeb31aea88069976060f8f0a0a86b667126742cc17f4e31ae"
max_instances = 1
```

| Rule | Detail |
| --- | --- |
| Image | Must be a registry reference pinned by digest (`name@sha256:…`). Dockerfile paths and mutable tags are rejected. |
| Accepted keys | `class_name`, `image`, `images`, `max_instances`, `instance_type`, `scheduling_policy` (`default` or `durable_object`). |
| Rejected keys | `name`, `image_build_context`, `image_vars`, `rollout`, `constraints`, `ssh`, with `OF_CONFIG_UNSUPPORTED_FIELD`. |
| Compatibility | `compatibility_date` `2026-04-01` or later (or the `containers_pid_namespace` flag). The older host-PID-namespace shape is rejected at deploy. |
| `max_instances` | Enforced per cell. Extra Durable Object actors are refused before their container reaches Docker. |
| Capability | The target cell must report `containers`, otherwise the deploy is refused with `OF_CELL_CAPABILITY_MISSING`. |

Deploy it from the directory containing this config with `of deploy .`; on a containers-capable cell you should see the deploy succeed and the worker's **Containers** tab appear in the console. Before that first deploy, [check the cell](#check-whether-a-cell-can-run-containers) — if it lacks `containers`, the deploy is refused (see [What you see on a cell without containers](#what-you-see-on-a-cell-without-containers)).

**Next:** [Deploy a worker](/guides/deploy-a-worker/) for the general deploy flow, and [Bindings](/guides/bindings/#durable-objects) for how the Durable Object class above is declared.
