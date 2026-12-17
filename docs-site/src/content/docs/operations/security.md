---
title: Security
description: The OpenFlare security model for self-hosters, covering trust boundaries, network isolation, secrets handling, the signing key, git-deploy isolation, the Docker socket and vulnerability reporting.
---

This page explains what OpenFlare protects, what it deliberately does not, and what you are responsible for when you run it on your own host.

## Trust model

OpenFlare is a **single trusted owner** platform. It is not a hostile multi-tenant boundary. Run one control plane per trust domain, and keep its management surface on a private network.

Terms used below: a **cell** is a runtime host that runs worker processes and applies the plane's signed **desired state** (the configuration snapshot it keeps serving); a **tenant** is one worker's isolated process on a cell; the **edge** is Traefik, the only component facing the public internet; a **channel** is a cell's private API path to the plane (`/api/internal/clusters/<cellId>/*`).

Within that model the platform enforces these properties:

| Property | How it works |
|---|---|
| Cells only talk to their own channel | Every cell endpoint (`/api/internal/clusters/<cellId>/*`) needs that cell's own bearer token, compared in constant time. Only the SHA-256 of the token is stored, so a leaked database does not leak cell credentials |
| Cell credentials cannot become management credentials | The management API (`/api/v1`) needs a separate `PLANE_ADMIN_TOKEN` of at least 32 characters. It never falls back to a cell token |
| The console has its own login | Browsers sign in on the console's `/sign-in` page (session sign-in verified by the plane, with optional TOTP/passkeys and a break-glass reset). The legacy credential is `admin` with `CONSOLE_AUTH_PASSWORD` (at least 16 characters), used as the sign-in password or — only with the deprecated `CONSOLE_LEGACY_BASIC_AUTH=true` — as an HTTP Basic gate. Administrators can issue personal member credentials (shaped `ofm_` followed by 64 hex characters) in Settings, and members only see the teams they belong to. The console health check is public |
| Console mutations resist cross-site requests | Mutations (session-authenticated, or legacy Basic) need the `X-OpenFlare-Console-Request: 1` header |
| Desired state is signed | Snapshots are Ed25519-signed over canonical JSON. Cells check signature, scope, revision fence, digest and expiry, and reject replayed, tampered, mis-scoped or expired documents |
| Secrets never travel in the signed document | The document holds references only. Values reach the cell through the authenticated render-inputs endpoint |
| No existence oracle for bundles | Bundle bytes are served only for digests referenced by a retained publication, and are size-capped |
| The plane is not on the request path | If the plane is down, cells keep serving the last accepted snapshot for up to 24 hours, then fail closed |

The reference plane has no per-tenant rate limiting and no end-user authentication beyond what is described above, by design.

## Network isolation in the Docker stack

The all-in-one Compose stack uses separate networks so that a compromised tenant cannot reach the control plane.

| Network | Members | Purpose |
|---|---|---|
| `backend` (internal, no outbound traffic) | `postgres`, `plane`, `console`, `cell-init` | Control-plane persistence. The cell data plane cannot reach Postgres, so a tenant that escapes into the host container still cannot touch the database |
| `default` (pinned subnet `OF_NET_SUBNET`, default 172.31.42.0/24) | Traefik, the cell services, Redis, Silo | The data plane. Traefik is pinned to `OF_TRAEFIK_IP` (default 172.31.42.250), and `OF_TRUSTED_CIDR` (default 172.31.42.250/32) limits who may set forwarded-for headers — the cell-router (`172.31.42.248`, `OF_CELL_ROUTER_IP`) is additionally always trusted, since it is `of-host`'s TCP peer on the tenant path |
| `updatectl` | `console`, `updater` | The only path to the updater. No tenant container joins it |
| `gitdeploy` | `plane`, `git-runner` | The only path to the git runner. No tenant container joins it |

Other containment decisions:

- Postgres credentials are required. There is no default user and password.
- Redis requires a password (`REDIS_PASSWORD`), because every tenant KV namespace lives there. Allowed characters are letters, digits and `.`, `_`, `~`, `-`.
- Traefik is configured from files only. It never has access to the Docker socket, directly or through a socket proxy.
- Published host ports bind to loopback by default: `OF_BIND` and `OF_PORT` (127.0.0.1:8080), `CONSOLE_BIND` (127.0.0.1:8788), `PLANE_BIND` (127.0.0.1:8787). Only Traefik's `OF_TLS_BIND` ports 80 and 443 face the network. Setting any `*_BIND` to `0.0.0.0` is an explicit opt-out.

### Transport security

The plane and console speak plain HTTP internally. The render-inputs channel carries worker secrets in cleartext by design, because cells must inject them as bindings. So:

- Loopback and Compose-internal hops are fine without TLS.
- In the default loopback Compose install the published ports bind `127.0.0.1`, but a host request still reaches the console container from the Docker bridge gateway (`172.31.42.1` with the default `OF_NET_SUBNET` of `172.31.42.0/24`), so session and audit records show that bridge address rather than `127.0.0.1` — read it as loopback-published traffic, and expect the per-address sign-in and second-factor limits to key on that one shared address (the per-login and account-wide ceilings still apply).
- Any hop that leaves the host must be TLS-terminated: a reverse proxy, ingress or service mesh in front of it. Never expose a bearer-, session- or Basic-authenticated endpoint over plain HTTP to a shared network.

### Edge containment of the API surface

Public traffic enters through Traefik on ports 80 and 443 with certificates issued over ACME DNS-01. See [TLS certificates](/docker/tls-certificates/).

- The console is served at your console host over HTTPS.
- The management API (`/api/v1`) is **not** published at the edge. The installer checks that `/api/v1` returns 404 publicly. Reach it over loopback (`PLANE_BIND`, for example through an SSH tunnel) or behind your own allowlist or mTLS proxy.
- For remote cells you can opt in to publishing the cell channel with `OPENFLARE_API_HOST`. That route exposes **only** `/api/internal/*` and never `/api/v1`.
- The installer's TLS post-checks verify console HTTPS, a probe worker, the unknown-host behavior and that the API is not public. See [Troubleshooting](/operations/troubleshooting/) if one of them fails.

:::tip
If the host sits behind a cloud firewall, allow only 80 and 443 inbound. Keep SSH restricted to your own addresses.
:::

## Secrets handling

### Master secrets

| Secret | Purpose | Minimum |
|---|---|---|
| `PLANE_ADMIN_TOKEN` | Management API credential | 32 characters |
| `PLANE_SIGNING_SECRET` | Derives the Ed25519 snapshot-signing key | 32 characters |
| `PLANE_SECRETS_KEY` | AES-256-GCM key for secrets at rest | 32 characters |
| `CONSOLE_AUTH_PASSWORD` | Console administrator password | 16 characters |
| `OPENFLARE_UPDATER_TOKEN` | Console to updater bearer token (only with the `update` profile) | n/a |
| `POSTGRES_PASSWORD`, `REDIS_PASSWORD` | Database and KV passwords | n/a |
| `OF_R2_ACCESS_KEY`, `OF_R2_SECRET_KEY` | Silo root credentials | n/a |

The installer generates all of these. The plane's master secrets are mounted into containers as **files** through Compose secrets (the `<NAME>_FILE` convention), not as environment variables, so they do not appear in `docker inspect` output or in `/proc/1/environ`. A missing value fails closed at startup. Env exceptions remain where an upstream image requires them: `POSTGRES_PASSWORD` (postgres), `REDIS_PASSWORD` (redis), the Silo root credentials `OF_R2_ACCESS_KEY`/`OF_R2_SECRET_KEY`, and the console's plain-env `OPENFLARE_UPDATER_TOKEN` (deliberate, so pre-updater installs still start). `backup-runner` reads the Postgres password from the `postgres_password` file secret through `BACKUP_PG_PASSWORD_FILE`; it is passed only to `pg_dump`'s child environment.

On disk:

- The authoritative env file is `/var/lib/openflare/.env`, mode `0640` (owner plus the fixed state group `10002`), never world-readable.
- Secret files live under `/var/lib/openflare/secrets/`, mode `0640` (directory `0750`, group `10002`). The database URL file is owned by uid 1000 because the plane runs as that user. Cloudflare tokens are `secrets/cloudflare_zone_api_token` and `secrets/cloudflare_dns_api_token`, read by Traefik through `CF_ZONE_API_TOKEN_FILE` and `CF_DNS_API_TOKEN_FILE`. `secrets/postgres_password` is the `pg_dump` credential consumed by `backup-runner` through `BACKUP_PG_PASSWORD_FILE`.
- Redis and Postgres receive their passwords as environment variables, which is the accepted tradeoff of their upstream images. `/proc/<pid>/environ` is readable only by the owner.

Do not commit the env file or the secrets directory anywhere. Do not paste them into tickets or chat. Installer failure diagnostics redact secrets, but your own copies do not.

### Secrets at rest

**Before you rotate anything in this section:** back up the current `PLANE_SECRETS_KEY` (and `PLANE_SIGNING_SECRET`) to your password manager/vault, separately from the database backup — see [Backups](/operations/backups/). With that copy you can always restore the old key; without it, a mistake here is unrecoverable.

Worker secrets, Secrets Store values, Hyperdrive passwords and Postgres tenant tokens are encrypted in the database with AES-256-GCM under `PLANE_SECRETS_KEY`. Consequences:

- The database backup contains ciphertext and is protected by that key. Back the key up separately. See [Backups](/operations/backups/).
- The key is independent of the signing secret. Rotating the signing key does not affect stored secrets.
- Do not simply change `PLANE_SECRETS_KEY`. Existing values become unreadable and the cell channel's render-inputs call fails closed with a 500. Rotating it requires re-encrypting every encrypted value first, so the practical approach is to restore the old key, or re-enter every secret.

### Cell tokens

Issue or rotate a cell token with the management API (`POST /api/v1/cells/:cellId/token`) — you need a management credential (`PLANE_ADMIN_TOKEN`, ≥32 characters) and the cell must already exist (cells are infrastructure; tokens never create one). A rotation takes effect immediately on the plane. A cell that still holds the old token receives 401 until it is updated, so update the cell in the same maintenance step. You should see the cell recover on its next fetch: `cell-controller` logs stop showing 401s. In the Docker stack `cell-init` stores the issued token for the cell in its run volume and only requests a new one when none is usable.

### Cloudflare tokens

Use the narrowest tokens that work, scoped to the zones you use: together they need Zone Read, DNS Write/Edit, SSL and Certificates Read, and Zone Settings Read (the installer reads zone SSL mode and Universal SSL state in preflight). Certificates are issued with DNS-01 only. See [DNS and Cloudflare](/docker/dns-cloudflare/).

### Deploy-hook secret URLs

A deploy-hook secret URL is a capability credential: whoever holds it can trigger a redeploy of the one Worker or app it was minted for, with no other authentication. The plane stores only the secret's SHA-256 hash, shows the plaintext once at creation, rate-limits triggers per hook (30 per minute), and audits every attempt — successful, denied, and failed — under the `deploy_hook` actor with the hook id (the secret itself is never written to the audit log). Minting and revoking tokens requires the master token; scoped API keys cannot. Store hook URLs in your CI secret store, never in git, and revoke a hook as soon as a leaked URL is suspected — revocation takes effect immediately. See [Trigger a redeploy with a deploy hook](/guides/management-api/#trigger-a-redeploy-with-a-deploy-hook).

## Signing key

The Ed25519 key is derived from `PLANE_SIGNING_SECRET` with HKDF. The plane prints the key id and public key at startup. Every cell must trust that public key. In the Docker stack the `cell-init` one-shot container derives the public key from the same secret and renders it into the cell's configuration each time it runs. To see your current key, read the plane boot log: `docker compose … logs plane | grep trustedKeys` — the line reads `trustedKeys: keyId=… publicKey=…`, which is the value every cell must have in its trusted set.

Operational rules:

- Never remove a key that signed a snapshot a cell may still hold. A cell accepts only the keys in its own configuration, and an unknown key fails closed.
- Changing `PLANE_SIGNING_SECRET` changes the public key. Cells must learn the new key before they can verify new snapshots. The overlap procedure in the upstream operations guide is written for Kubernetes ConfigMaps (add the new key to the trusted set, roll the cells, switch the secret, publish, then remove the old key).
- On the single-host Docker stack the trusted key is rendered by `cell-init` from the current secret, so a rotation needs a plan that rerenders the cell configuration and restarts the cell services. Do this in a maintenance window, rehearse it on a throwaway install first, and keep a backup of the previous secret until the new revision is acknowledged by the cell.

## Isolation of git deploy and builds

Git-push deployment is an opt-in profile (`gitdeploy`). Its design keeps builds away from your credentials:

- The `git-runner` has no published port. It sits on the private `gitdeploy` network with the plane. It holds the Docker socket and is resource-limited (1 CPU, 512 MB of memory, 256 processes).
- The plane authenticates the runner with a **scoped** runner token (`PLANE_GIT_RUNNER_TOKEN_FILE`) rather than the admin token. The GitHub webhook secret and the GitHub App private key are mounted as files.
- Each build runs in an **ephemeral builder container** that has no Docker socket and no plane or GitHub credentials, a read-only root filesystem, and internal-only network egress by default.
- Builder limits are configurable: `GIT_BUILDER_EGRESS` (default internal), `GIT_BUILDER_CPUS` (default 1), `GIT_BUILDER_MEMORY` (default 512m), `GIT_BUILDER_PIDS_LIMIT` (default 128), `GIT_BUILDER_TIMEOUT_MS` (default 600000).
- The runner workspace is under `/var/lib/openflare-gitrunner/workspace`, mode `0700`, owned by the runner uid `1000`.
- At the edge, the webhook host accepts only POST to one exact path.

Allowing builders outbound network access (a non-default `GIT_BUILDER_EGRESS`) lets build scripts reach the internet, which is useful for package installs and risky for untrusted repositories. Only grant it for repositories you trust. See [Git push deploy](/docker/git-push-deploy/).

## The updater and the Docker socket

Anything holding `/var/run/docker.sock` can control the host. OpenFlare confines that power:

- Four opt-in services ever mount the socket: the `updater` (the `update` profile), the `git-runner` (the `gitdeploy` profile), the `build-runner` (the `builds` profile), and the `of-container-agent` (the `containers` profile, which additionally needs `NET_ADMIN` for its per-tenant bridges). Each profile is independent, and enabling one does not enable the other. None is on by default. These services run as unprivileged users and receive the Docker socket's group through `group_add`; the updater's two fixed-purpose one-shot helper containers explicitly run as root only to replace the host CLI and drive the self-refresh recreate.
- None is internet-facing. The updater is never published on a host port, listens on its own `updatectl` network and accepts a fixed API with no endpoint that runs a command or takes an arbitrary image or Compose file.
- The console, which is internet-facing, never has the socket. It proxies the updater's fixed endpoints (status, check, start, job polling, operator/channel switches and rollback) with a server-side token that the browser never sees.
- The updater only upgrades to complete, sigstore-verified release trains in the deployment's channel (stable, or rc in the opt-in rc channel) and fails closed on a dirty checkout or a non-default registry.

If you do not want any component with socket access, leave all of these profiles off and upgrade manually. See [Upgrades](/operations/upgrades/).

## Supply chain

Release images are published to `ghcr.io/becoolme` under exact release tags, with immutable digest verification around every supported consumption path. Every image digest and manifest list is keyless-signed with cosign under the release workflow's identity, and each release publishes a signed `image-digests.txt` (sigstore bundle) so you can compare digests; the installer writes the digest list it pulled to `/var/lib/openflare/image-digests.txt` and verifies the record's signature before trusting it. The same signed record pins the sha256 of `openflare-compose.tar.gz`, the direct-compose bundle whose first-party image references are stamped as exact `release-tag@sha256` references. The `install.sh.sha256`-style checksum files detect corruption or a mismatched download — an integrity check, not a signature; the authenticity proof is the accompanying sigstore bundle (and GitHub build-provenance attestation) for each asset. See [Release images](/reference/release-images/).

## Reporting vulnerabilities

Report vulnerabilities **privately** through GitHub Security Advisories on the project repository. Do not open a public issue. Include:

- The affected version or commit.
- A minimal reproduction: route, input, observed and expected behavior.
- Whether a cell token or the signing secret is required to exploit it.

Do not include real tenant data, tokens or signing keys. The target is to acknowledge within 72 hours.

## Hardening summary

- [ ] Management API not reachable from the internet (404 at the public host)
- [ ] Console password long and unique, member credentials issued per person
- [ ] All `*_BIND` values left on loopback unless a TLS terminator is in front
- [ ] Env file and secrets directory mode 0640/0750 with fixed state group 10002, never copied to shared locations or made world-readable
- [ ] `PLANE_SECRETS_KEY` and `PLANE_SIGNING_SECRET` backed up separately from the database
- [ ] Docker-socket profiles (updater, git-runner, build-runner, container-agent) enabled only if you need them
- [ ] Cloudflare tokens scoped to one zone
- [ ] Host firewall allows only 80 and 443 inbound

Continue with the [Production checklist](/operations/production-checklist/).
