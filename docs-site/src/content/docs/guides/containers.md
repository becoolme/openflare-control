---
title: Containers (experimental)
description: Run a digest-pinned container image behind a Durable Object, what a cell needs before it can run containers, when the installer turns the feature on, how to check a cell, and what "Cell lacks capabilities containers" means.
---

A Container worker pairs a Durable Object class (a stateful, addressable actor inside the worker) with a container image. The Durable Object starts the container and forwards requests to a port inside it, the same way as Cloudflare Containers (`ctx.container.start()`, `getTcpPort(port).fetch()`). A **cell** is the runtime node that executes this, and a **tenant** is one worker's isolated slice of it; the container processes below run per-tenant.

:::caution[Experimental]
Containers run tenant images on the cell host. A cell runs them only when the feature is on for that cell. **A new one-click install turns it on by default** (together with Standalone containers and image builds) when gVisor `runsc` is installed on the host; without gVisor the installer leaves the whole bundle off and prints how to enable it later. Opt out with `--disable-containers`, and turn it on for an existing install with `--reconfigure --enable-containers` (see [Enable containers on an all-in-one install](#enable-containers-on-an-all-in-one-install)); there is no console setting for it. Upgrades and `--reconfigure` never turn it on by themselves. On cells without it, the console hides the **Container** template (and a worker's **Containers** tab never appears), and the API refuses Container workers.
:::

## Standalone containers (Apps and Projects)

Separately from Durable Object containers, a cell can run **standalone containers**: long-running services that are not Workers. They appear in the console as **Projects** and **Apps**, shown only when the cell reports the `standaloneContainers` capability. On an all-in-one install they are controlled by the separate installer flag `--enable-standalone-containers` / `--disable-standalone-containers` (which requires `--enable-containers`). A new `single-owner` install turns them on together with containers; `shared` trust mode and existing installs keep them off until enabled. Without them there are no Projects or Apps entries.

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
| First-party image builds (GitHub import, Dockerfile builds) | `--enable-builds --build-registry-host registry.example.com` |

The installer checks that the host is Linux, verifies the Docker runtime and socket, derives the socket's group id, checks the host-network ports and firewall, writes the exact Compose settings and pre-pulls the egress interceptor. It does not install gVisor; install and register `runsc` first as described below.

Do not try to add the containers overlays to the loopback quickstart on macOS, whether Docker is provided by Docker Desktop, OrbStack or another VM-backed Docker service. Those overlays expect the Docker host itself to provide Linux host networking, `NET_ADMIN` control over Docker bridge firewall rules, a Linux `/var/run/docker.sock` group id and, outside the explicit development opt-in, a `runsc` runtime registered in that same Docker host. On macOS those interfaces belong to the Docker service's Linux virtual machine rather than the macOS host, so this is not a supported configuration.

Enabling either feature is a host-level trade-off: of-host, cell-controller and of-provider move into the Docker host network namespace, their control ports become host loopback listeners, and the container agent holds `NET_ADMIN` plus access to the Docker socket. Read [What changes on the host](#what-changes-on-the-host) before enabling it outside the installer.

### Manual Compose overlay on a Linux development host

The installer remains the supported path. For control-plane development on a dedicated Linux Docker host only, follow the complete [Manual Compose contract](#manual-compose-containers-apps-and-image-builds) below. It covers the exact overlay order, both enable switches and their raw-Compose limits, the exact interceptor image coordinate, host-network ports/firewall, gVisor registration, trust/runtime/quota choices, image-build secrets and private-registry trust. Do not infer those values from installer scripts or stop after adding `--profile containers`/`--profile builds`.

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

## Manual Compose: containers, Apps, and image builds

:::caution[Linux only]
The control-plane all-in-one Containers and Standalone Containers overlays are supported on a Linux host running a rootful Docker daemon. They are not supported on the macOS/Docker Desktop loopback path, OrbStack, or another VM-backed Docker service: the overlays move the cell into the host network namespace, expect host loopback semantics, grant `NET_ADMIN` to the container supervisors, use the host Docker socket group, and normally use a gVisor runtime registered with host networking (or the explicit unsandboxed `runc` development opt-in). The base loopback quickstart still works on macOS, but Container workers and Apps are effectively unavailable there. Use a Linux host for these features; the installer is the supported production path.
:::

The installer normally assembles these pieces. This section is the complete manual contract for a single Linux host, including the parts that otherwise fail one container at a time. Run its commands from the control-repository checkout root. The examples use the compose files in that checkout because this is the control-plane development path. When running published release images instead, first follow the [verified compose bundle steps](/docker/manual-compose/#get-the-verified-compose-bundle) and use the matching stamped base and overlay copies from that bundle in place of the release-owned `-f` arguments (with `--project-directory .` as that page shows); do not mix a checkout base file with overlay files from another release. The Containers overlay requires Docker Compose v2.24.4 or newer because it uses `!reset`/`!override` merge semantics, even though the base manual stack accepts Compose v2.20. The image-build example uses the test registry name `registry.openflare.test:5000` and the manual-setup config root `<checkout>/.aio-config`; replace `<checkout>` with the absolute path of that checkout.

Start from a checkout whose base manual Compose configuration has been generated but not necessarily started yet. If `.env` does not exist yet, generate it:

```bash
node scripts/all-in-one-setup.mjs
```

That writes the base `.env`, generates the base secrets under `.aio-config/secrets` and pins `OPENFLARE_CONFIG_ROOT` to the absolute config-root path. Do not start the base stack yet; add the feature settings below first. If `.env` already exists, do not rerun the generator over it: keep its existing secrets and merge these keys rather than rotating them. If the base stack is already running, stop it before the combined start with `docker compose --env-file .env -f docker-compose.all-in-one.yml down` (do not pass `-v`; the volumes hold the deployment's data). The Containers overlay changes network namespaces and retires `plane-loopback`, so hot-adding it to the old bridge topology is not a supported migration. When merging into an older `.env`, also keep or add `OPENFLARE_CONFIG_ROOT=<checkout>/.aio-config`; the secret source paths below must agree with that root.

### 1. Prepare the Linux host

Install gVisor following the [gVisor install guide](https://gvisor.dev/docs/user_guide/install/), then register `runsc` with Docker before touching Compose. For the combined containers+builds host, include `--allow-suid`: the build runner detects `runsc` and runs its rootless BuildKit daemon under it, and rootlesskit needs the setuid `newuidmap`/`newgidmap` helpers inside the sandbox. For containers without image builds, `--network=host` alone is sufficient.

```bash
sudo runsc install -- --network=host --allow-suid
sudo systemctl reload docker
docker info --format '{{json .Runtimes}}'
```

The output must contain `runsc`, `--network=host`, and (for image builds) `--allow-suid`.

Read the Docker socket's numeric group; you put it in `.env` below:

```bash
stat -c %g /var/run/docker.sock
```

Because the cell services move to the host network, tcp/9090, 9091, 9493, 9494, 9495, 19543 and 18080 must be free on the host. The forwarder also keeps the base ingress on host loopback at `OF_PORT` (default tcp/8080), and the builds profile publishes the registry at `127.0.0.1:5000` by default; keep those ports free or set their documented overrides before starting. If `ufw` is active, allow the Compose bridge to reach the cell ingress before starting:

```bash
sudo ufw allow from 172.31.42.0/24 to any port 18080 proto tcp
```

Adjust the source CIDR and target port when `OF_NET_SUBNET`, `OF_CONTAINERS_HOST_ADDR` or `OF_CONTAINERS_HOST_PORT` are overridden.

### 2. Write the feature settings in `.env`

Standalone containers reuse the `containers` profile; there is no separate `standalone` profile. The example below enables the complete containers+Apps+builds combination. If `COMPOSE_PROFILES` is already set, edit that line to add `containers` and `builds` to the profiles you already use (such as `tls` or `update`) rather than adding a duplicate key.

```ini
COMPOSE_PROFILES=containers,builds

# Two separate feature switches. Raw Compose does not read these user
# values: the overlays hard-code them into cell-init. Record them here for
# installer/updater/reconcile parity. The switches do not select the
# overlays by themselves, and setting them to 0 does not disable an overlay
# that is still passed.
OPENFLARE_ENABLE_CONTAINERS=1
OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1

# Durable Object containers. Use the printed gid from step 1, not this example.
OF_CONTAINER_INTERCEPTOR_IMAGE=cloudflare/proxy-everything@sha256:2ad982cde47939c10567677746361c7d5cccd029c75a4ab109860e2323bc7608
OF_DOCKER_SOCKET_GID=998
OF_CONTAINER_RUNTIME=runsc

# Standalone containers (Apps). shared mode requires runsc and quota=1.
OPENFLARE_TRUST_MODE=single-owner
OF_STANDALONE_RUNTIME=runsc
OF_STANDALONE_ENFORCE_DISK_QUOTA=0

# First-party image builds.
PLANE_IMAGE_BUILDS=1
PLANE_BUILD_REGISTRY_HOST=registry.openflare.test:5000
PLANE_BUILD_REGISTRY_HOSTNAME=registry.openflare.test
PLANE_BUILD_RUNNER_TOKEN_FILE=/run/secrets/build_runner_token
PLANE_BUILD_REGISTRY_CREDENTIAL_SECRET_FILE=/run/secrets/build_registry_credential_secret
OPENFLARE_BUILD_RUNNER_TOKEN_SOURCE=<checkout>/.aio-config/secrets/build_runner_token
OPENFLARE_BUILD_REGISTRY_CREDENTIAL_SECRET_SOURCE=<checkout>/.aio-config/secrets/build_registry_credential_secret
OPENFLARE_BUILD_REGISTRY_TLS_CERT_SOURCE=<checkout>/.aio-config/secrets/build_registry_tls_cert
OPENFLARE_BUILD_REGISTRY_TLS_KEY_SOURCE=<checkout>/.aio-config/secrets/build_registry_tls_key
OPENFLARE_BUILD_RUNNER_WORKSPACE_SOURCE=<checkout>/.aio-config/build-runner-workspace
OPENFLARE_BUILD_RUNNER_CACHE_SOURCE=<checkout>/.aio-config/build-runner-cache
```

The interceptor coordinate is the exact installer default. It is not `ghcr.io/becoolme/openflare-container-interceptor`; no such first-party release image exists. Do not replace the digest with a tag.

`OPENFLARE_TRUST_MODE` is a security boundary, not a label:

- `single-owner` is for a host controlled by one operator. `runsc` remains the default. `OF_STANDALONE_RUNTIME=runc` is an explicit no-sandbox choice for that kind of host only.
- `shared` is for untrusted or multi-tenant deployers. It requires `OF_STANDALONE_RUNTIME=runsc` and `OF_STANDALONE_ENFORCE_DISK_QUOTA=1`.
- Write `OF_STANDALONE_ENFORCE_DISK_QUOTA=1` only when the Docker data root really is XFS mounted with project quotas (`pquota` or `prjquota`). The runner treats the value as proof and passes `--enforce-disk-quota`; `shared` fails closed without it. Check the fact rather than guessing:

  ```bash
  root=$(docker info --format '{{.DockerRootDir}}')
  findmnt -T "$root" -o TARGET,FSTYPE,OPTIONS
  ```

  The output must be `xfs` and contain `pquota` or `prjquota` on the mount covering that root.

- For Durable Object containers, `OF_CONTAINER_RUNTIME=runc` is accepted only together with `OF_CONTAINER_ALLOW_RUNC_DEV=1`. That is a development acknowledgment that tenant containers have no sandbox from the host kernel; do not use it in production or shared mode. Standalone containers use `OF_STANDALONE_RUNTIME` instead and do not honor that Durable Object escape hatch.

If tenants need direct public TCP ports, also set `OF_STANDALONE_PUBLIC_TCP_ADDRESS` to the address they dial and optionally narrow `OF_STANDALONE_PUBLIC_TCP_PORTS` (default `20000-20999`), then keep that pool free and open it in the host firewall. Leave the address unset/`off` when Apps are HTTP-only; do not advertise an address that is not routed to this host.

`OF_DOCKER_SOCKET_GID` grants the unprivileged container-agent, standalone runner and build-runner access to the host Docker socket through its group. Do not work around a wrong gid by running those services as root.

### 3. Create the build secret files and runner directories

The four secret `OPENFLARE_*_SOURCE` variables are host file paths Compose mounts as named secrets; the two runner workspace/cache `OPENFLARE_*_SOURCE` variables are same-path bind mounts, not secrets. The two `PLANE_*_FILE` variables tell the plane where the token and credential-secret mounts appear inside its container. For the token and credential secret, the `_SOURCE` and `PLANE_*_FILE` wires are separate and both are required. The registry shim's three file paths (`/run/secrets/build_registry_credential_secret`, `/run/secrets/build_registry_tls_cert` and `/run/secrets/build_registry_tls_key`) are fixed in the compose file, so TLS needs only the two `_SOURCE` variables.

Create non-empty files (the token and credential secret must both be at least 32 characters) and the runner directories:

```bash
install -d -m 0700 .aio-config/secrets
openssl rand -hex 32 | tr -d '\n' > .aio-config/secrets/build_runner_token
openssl rand -hex 32 | tr -d '\n' > .aio-config/secrets/build_registry_credential_secret
chmod 0600 .aio-config/secrets/build_runner_token .aio-config/secrets/build_registry_credential_secret

install -d -m 0700 .aio-config/build-runner-workspace .aio-config/build-runner-cache
```

The workspace and cache roots must be distinct and must not contain one another. The runner also rejects commas in the workspace, cache and registry-CA paths; keep the checkout path comma-free.

The plane, registry shim and build-runner run as uid 1000. On Linux, make the `0600` secret files readable by that uid and the runner directories writable by it, without widening either one; ownership is the simplest arrangement. Run this when they are root-owned or owned by any other uid that is not 1000 (skip it only when they already belong to uid 1000):

```bash
sudo chown 1000:1000 .aio-config/secrets/build_runner_token .aio-config/secrets/build_registry_credential_secret
sudo chown -R 1000:1000 .aio-config/build-runner-workspace .aio-config/build-runner-cache
```

Never substitute the token or credential secret as plain environment values. Even where a consumer has a plaintext fallback for non-Compose embedding, this compose model intentionally wires file mounts; setting only the plain variable, or only the `_SOURCE` variable, leaves one of the plane, shim or runner failing closed. Generate fresh independent values for the two files; do not reuse any existing plane token (`PLANE_ADMIN_TOKEN`, `PLANE_GIT_RUNNER_TOKEN` or `PLANE_BACKUP_TOKEN`), and do not use the same value for both files.

### 4. Give the build registry a trusted certificate

`PLANE_BUILD_REGISTRY_HOST` is a bare `host[:port]` with no scheme. The certificate's SAN covers the bare host (`registry.openflare.test` here; certificates do not contain ports). `PLANE_BUILD_REGISTRY_HOSTNAME` must be that bare host whenever `PLANE_BUILD_REGISTRY_HOST` carries a port, because a DNS name never contains the port.

For a production-style setup with a certificate already trusted by the host and container system roots, place the certificate and key in the two TLS source files, make the registry name resolve to the Docker host, and skip the private-CA override below. The shim publishes `127.0.0.1:5000` by default. If the registry name resolves to a non-loopback interface — including the host's public address, even when the only cell is local — set `BUILD_REGISTRY_BIND` to that interface address and firewall the port; remote cells require the same treatment.

For a loopback single-host test, use a private test name and CA. Generate the CA and server certificate:

```bash
work=$(mktemp -d)
openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout "$work/ca.key" -out .aio-config/build-registry-ca.crt \
  -days 365 -subj "/CN=openflare-local-build-registry-ca" \
  -addext "basicConstraints=critical,CA:TRUE" \
  -addext "keyUsage=critical,digitalSignature,keyCertSign,cRLSign"
openssl req -newkey rsa:2048 -nodes \
  -keyout .aio-config/secrets/build_registry_tls_key \
  -out "$work/server.csr" -subj "/CN=registry.openflare.test"
printf '%s\n' 'subjectAltName=DNS:registry.openflare.test' 'extendedKeyUsage=serverAuth' 'keyUsage=digitalSignature,keyEncipherment' > "$work/san.ext"
openssl x509 -req -in "$work/server.csr" \
  -CA .aio-config/build-registry-ca.crt -CAkey "$work/ca.key" \
  -CAserial "$work/ca.srl" -CAcreateserial \
  -out .aio-config/secrets/build_registry_tls_cert \
  -days 365 -extfile "$work/san.ext"
rm -rf "$work"
chmod 0644 .aio-config/build-registry-ca.crt
chmod 0600 .aio-config/secrets/build_registry_tls_key \
  .aio-config/secrets/build_registry_tls_cert
sudo chown 1000:1000 .aio-config/secrets/build_registry_tls_key \
  .aio-config/secrets/build_registry_tls_cert
```

The host Docker daemon pulls the built images, so it must both resolve the test name and trust the CA. This example keeps the shim on its loopback default and resolves the name there:

```bash
grep -qxF '127.0.0.1 registry.openflare.test' /etc/hosts || echo '127.0.0.1 registry.openflare.test' | sudo tee -a /etc/hosts
sudo install -d -m 0755 /etc/docker/certs.d/registry.openflare.test:5000
sudo cp .aio-config/build-registry-ca.crt \
  /etc/docker/certs.d/registry.openflare.test:5000/ca.crt
sudo systemctl restart docker
```

The plane and build-runner containers also need the private CA. The stock compose file has no CA mount, so create a small local override named for example `docker-compose.build-ca.local.yml` (do not commit it):

```yaml
services:
  plane:
    environment:
      NODE_EXTRA_CA_CERTS: ${BUILD_RUNNER_REGISTRY_CA_FILE}
    volumes:
      - ${BUILD_RUNNER_REGISTRY_CA_FILE}:${BUILD_RUNNER_REGISTRY_CA_FILE}:ro
  build-runner:
    volumes:
      - ${BUILD_RUNNER_REGISTRY_CA_FILE}:${BUILD_RUNNER_REGISTRY_CA_FILE}:ro
```

Add the absolute CA path to `.env`. The stock compose file already passes this variable into the runner; the local override supplies the matching file mounts and reuses it as the plane's extra Node CA file:

```ini
BUILD_RUNNER_REGISTRY_CA_FILE=<checkout>/.aio-config/build-registry-ca.crt
```

The same absolute path is deliberately used inside the containers: the runner hands that path to the host Docker daemon when it starts a BuildKit daemon, so a container-only `/run/secrets` path would not exist on the host. This override is needed only for a private/untrusted CA. Do not use `BUILD_REGISTRY_ALLOW_INSECURE_HTTP=1` for the complete build path; the plane's registry verification uses HTTPS.

### 5. Start the exact overlay stack

With `COMPOSE_PROFILES=containers,builds` in `.env`, the manual invocation is:

```bash
docker compose --env-file .env \
  -f docker-compose.all-in-one.yml \
  -f docker-compose.all-in-one.containers.yml \
  -f docker-compose.all-in-one.standalone-containers.yml \
  -f docker-compose.build-ca.local.yml \
  up -d
```

Omit `docker-compose.build-ca.local.yml` when the registry certificate is already publicly trusted. If you do not set `COMPOSE_PROFILES` in `.env`, pass `--profile containers --profile builds` instead. The overlay order matters: base, Containers, Standalone Containers, then any local override. If you use the source-build overlay too, layer `docker-compose.all-in-one.dev.yml` after the standalone overlay and set `OPENFLARE_CONTAINER_AGENT_IMAGE=openflare-container-agent:local` so the standalone runner, gateway and TCP ingress use the locally built agent image.

For Durable Object containers without Apps, omit the standalone overlay and the `OPENFLARE_ENABLE_STANDALONE_CONTAINERS`, `OPENFLARE_TRUST_MODE` and `OF_STANDALONE_*` lines. For Apps without image builds, omit the `builds` profile, every `PLANE_IMAGE_BUILDS`/`PLANE_BUILD_*`/`OPENFLARE_BUILD_*` line, the private-CA override and `BUILD_RUNNER_REGISTRY_CA_FILE`.

### 6. Verify the result

```bash
docker compose --env-file .env \
  -f docker-compose.all-in-one.yml \
  -f docker-compose.all-in-one.containers.yml \
  -f docker-compose.all-in-one.standalone-containers.yml \
  -f docker-compose.build-ca.local.yml \
  ps --all
```

`cell-init` should have exited with status 0; long-running services should be up or healthy. Then [check the cell capabilities](#check-whether-a-cell-can-run-containers): the combined stack should report both `containers` and `standaloneContainers`. If a service exits immediately, inspect that service's logs rather than widening permissions or disabling the TLS/secret checks:

```bash
docker compose --env-file .env \
  -f docker-compose.all-in-one.yml \
  -f docker-compose.all-in-one.containers.yml \
  -f docker-compose.all-in-one.standalone-containers.yml \
  -f docker-compose.build-ca.local.yml \
  logs --tail=100 plane build-registry build-runner of-container-agent of-container-runner
```

## Enable containers on an all-in-one install

The one-click installer turns containers on for the built-in cell. On a **new install** (no existing `.env`, no `--reconfigure`) Containers, Standalone containers (`single-owner` trust mode only) and image builds are on by default; each one has an explicit opt-out:

```sh
sudo bash install.sh --disable-containers          # no Containers, Standalone containers or image builds
sudo bash install.sh --disable-builds              # Containers without image builds
sudo bash install.sh --disable-standalone-containers
# or, non-interactively: OPENFLARE_ENABLE_CONTAINERS=0 / OPENFLARE_ENABLE_BUILDS=0 / OPENFLARE_ENABLE_STANDALONE_CONTAINERS=0
```

An existing install keeps its stored choice: upgrades and `--reconfigure` never turn these features on by themselves, so an install made before this default stays exactly as it was until you pass `--enable-containers`.

If gVisor `runsc` is not installed (or Docker is installed by the same run), a defaulted install leaves the whole bundle off, warns, and prints the `--reconfigure` command to run once gVisor is in place. An explicit `--enable-containers` instead stops with `E_CONTAINERS_RUNTIME`.

### 1. Install gVisor on the host

The installer does not download or install the sandbox runtime for you. Install the `runsc` binaries following the [gVisor install guide](https://gvisor.dev/docs/user_guide/install/). When `runsc` is installed, the installer registers it with Docker itself: it adds the `runsc` runtime to `/etc/docker/daemon.json` with the runtime options the enabled features need (`--network=host` for containers, `--allow-suid` for image builds), keeping every other key, saving a timestamped `daemon.json.openflare-backup-*` copy first, and reloading (not restarting) Docker. A registration that already carries those options is left untouched. To register it by hand instead:

```sh
# after installing the runsc and containerd-shim-runsc-v1 binaries
sudo runsc install -- --network=host
sudo systemctl reload docker
docker info --format '{{json .Runtimes}}'   # must list "runsc"
```

The `--network=host` runtime option is required: tenant containers share the network namespace of their egress-interceptor sidecar, and the installer adds it to an existing `runsc` registration that lacks it. Image builds also need `--allow-suid` (see [Image builds](#image-builds-on-an-all-in-one-install)).

:::caution
Before you continue: enabling containers puts the cell's control ports on host loopback and gives the container agent root-equivalent access to Docker (see [What changes on the host](#what-changes-on-the-host) below). Only do this on a host dedicated to OpenFlare.
:::

### 2. Run the installer

A new install needs no flag (`--enable-containers` makes the choice explicit, so a missing gVisor fails the install instead of leaving containers off):

```sh
sudo bash install.sh --enable-containers
```

To turn it on for an existing install without resetting the other inputs, add `--reconfigure` (see [installer options](/docker/installer-options/)):

```sh
sudo bash install.sh --reconfigure --enable-containers
```

| Flag | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `--enable-containers` / `--disable-containers` | `OPENFLARE_ENABLE_CONTAINERS` (`1`/`0`) | on for a new install, otherwise the stored value | Turns the feature on or off. Turning it off on a new install also leaves Standalone containers and image builds off unless you enable them explicitly. |
| `--container-interceptor-image REF` | `OPENFLARE_CONTAINER_INTERCEPTOR_IMAGE` | `cloudflare/proxy-everything@sha256:2ad982cde47939c10567677746361c7d5cccd029c75a4ab109860e2323bc7608` | The egress interceptor placed in front of every tenant container. Must be `name@sha256:<64 hex>`; a mutable tag-only reference is rejected. The same digest is passed to of-host and to the agent's `--platform-allowed-digest`. |
| `--container-runtime RUNTIME` | `OPENFLARE_CONTAINER_RUNTIME` | `runsc` | The Docker runtime for tenant containers. `runsc` is the only production value. |
| `--container-allow-runc-dev` | `OPENFLARE_CONTAINER_ALLOW_RUNC_DEV=1` | off | **Development only.** Required together with `--container-runtime runc`, which runs tenant containers without a sandbox. Any other runtime (for example `kata`) is refused. |

The choices are saved in the install's `.env`. Re-running the installer with `--reconfigure` and the updater keep them, so a later update keeps containers on.

### 3. Check the preflight

With containers enabled, the installer stops before changing anything if one of these fails:

| Error | Cause and fix |
| --- | --- |
| `E_CONTAINERS_RUNTIME` | Docker is missing, the chosen runtime is not registered and `runsc` is not installed, or `/etc/docker/daemon.json` is not a JSON object the installer can edit. Install gVisor (the installer then registers it), or run `runsc install -- --network=host` and reload Docker. |
| `E_CONTAINERS_DOCKER_SOCKET` | `/var/run/docker.sock` is missing or its group cannot be read. The agent needs the local Docker socket. |
| `E_PORT_BUSY` | One of tcp/9090, 9091, 9493, 9494, 9495, 19543 or 18080 is already used on the host (see below). |
| `E_PREFLIGHT_FIREWALL` | ufw is active and does not let the Compose bridge reach the cell ingress. Run `ufw allow from 172.31.42.0/24 to any port 18080 proto tcp`, then re-run the installer. |

After the install, the cell reports the capability within a minute or so. [Check it](#check-whether-a-cell-can-run-containers), then create a worker from the **Container** template. Its first request pulls nginx and starts it under gVisor, which can take a while on a cold host.

### Image builds on an all-in-one install

First-party image builds (the **Import from GitHub** and Dockerfile paths on the **New app** page) are on by default for a new install that also gets containers, with the registry at `registry.<worker-base-domain>`. Choose another registry name, or make the choice explicit, with:

```sh
sudo bash install.sh --enable-builds --build-registry-host registry.example.com
```

or, on an existing install, keeping every other setting:

```sh
sudo bash install.sh --reconfigure --enable-builds --build-registry-host registry.example.com
```

The registry host must be its own bare hostname (no port): the registry API lives at `/v2/` on the root of that host, so it cannot share the console or API names. Remote cells reach it through the HTTPS edge on port 443 with the same kind of exact-host certificate as the console; the local build-runner uses the same name on the internal Compose network, so on a single-host install nothing extra is needed beyond the flag pair.

That single command is the complete setup. The installer:

- generates the build-runner token and the registry credential secret into `<config-root>/secrets/` (mode `0640`, state group) — re-running keeps existing secrets, so credentials survive `--reconfigure` and updates;
- writes `PLANE_IMAGE_BUILDS=1`, the registry host and the secret wiring into the install's `.env`;
- checks that the registry hostname is a valid, conflict-free name and that its Cloudflare record resolves to this host before changing anything, and stops with a preflight error otherwise;
- renders the exact-host edge route for the registry, restricted to the `/v2` registry API, and waits for the registry's TLS material before finishing — a failure there fails the install instead of leaving a broken stack.

`install.sh doctor` then reports the `builds` profile green. `sudo bash install.sh --reconfigure --disable-builds` turns image builds off again: it removes the profile and the edge route but leaves the generated secrets in place, so re-enabling later keeps the same registry credentials. In-flight builds drain through the attempt-fenced endpoints.

On `shared` trust mode the build runner runs its BuildKit daemon under gVisor, which needs `runsc` registered with `--allow-suid`; `single-owner` mode uses `auto` detection and uses gVisor when it is registered. When builds are on and `runsc` is installed, the installer adds `--allow-suid` to the `runsc` registration itself (see [Install gVisor on the host](#1-install-gvisor-on-the-host); the [manual contract](#1-prepare-the-linux-host) shows the equivalent `runsc install` invocation). Builds do not require `--enable-containers` when enabled explicitly; the new-install default turns them on only together with containers, and `--disable-builds` keeps them off.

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

## Redeploying a standalone app from CI (deploy hook)

Standalone apps (the **Apps** surface) accept the same per-request deploy hook as Workers. Mint a secret URL under the app's **Settings > Deploy hook** card — or with the master token via `POST /api/v1/cells/{cell}/teams/{team}/containers/{name}/deploy-hooks` — and trigger it credential-free:

```sh
curl -sS -X POST "$PLANE/api/v1/deploy-hooks/containers/<hookId>/<secret>/trigger?build=latest&cache=0"
```

With `build=latest` (default) the plane queues a git redeploy for apps with an active git binding, rebuilds a build-backed app from its last build context, or re-resolves a direct image reference; `build=current` redeploys the active spec unchanged. `?env=` must match the app's environment when given, and `cache=0` bypasses the image-build cache for builds the call enqueues. The secret is shown once at creation (only its hash is stored); revoke it from the same card to kill the URL. Parameters and errors: [Trigger a redeploy with a deploy hook](/guides/management-api/#trigger-a-redeploy-with-a-deploy-hook).

**Next:** [Deploy a worker](/guides/deploy-a-worker/) for the general deploy flow, and [Bindings](/guides/bindings/#durable-objects) for how the Durable Object class above is declared.
