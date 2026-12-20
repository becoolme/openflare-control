---
title: TLS and certificates
description: How the Traefik edge issues wildcard and exact certificates through Cloudflare DNS-01, what it publishes, how renewal and backup work, and how to use a private ACME CA.
---

When you install with TLS, OpenFlare runs a Traefik *edge* (the public entry point that terminates TLS and routes requests) in front of the stack. This page describes what the edge serves, how certificates are issued and stored, and how to verify it. DNS prerequisites are in [DNS and Cloudflare](/docker/dns-cloudflare/).

## What the edge is

Traefik runs under the compose profile `tls`. It is a **file-provider-only** edge:

- It has no Docker socket mount, no container labels, and no API or dashboard.
- It is started with exactly `--configFile=/etc/traefik/traefik.yml` and reads routes from a watched directory.
- It listens on ports 80 and 443. Port 80 permanently redirects to HTTPS. Override the bind address with `OF_TLS_BIND` (default `0.0.0.0` for both ports).
- Platform support is `linux/amd64` and `linux/arm64`. The installer needs ports 80 and 443 free, unless the all-in-one project itself already holds them.

The default image is `traefik:v3.7.20`. Traefik v3.7.0 is the minimum, because OpenFlare relies on wildcard `Host()` rules.

## Rendered configuration files

The installer renders these files; do not edit them by hand, because the next install or reconcile overwrites them.

| File (default location) | Purpose |
|---|---|
| `/var/lib/openflare/config/traefik.yml` | Static config (entry points, ACME resolver, trusted proxies, log level). Read only at startup. |
| `/var/lib/openflare/config/traefik-dynamic/edge-routes.yml` | Routes for the console, plane API and tenant ingress. Watched live. |
| `/var/lib/openflare/config/traefik-dynamic/github-webhook.yml` | Webhook route. Present only when [git push deploy](/docker/git-push-deploy/) is enabled. |
| per-host `custom-tls-<hostname>.yml` files in the same directory | Exact-host routes for verified custom domains (and imported certificates), written live by the `tls-materializer` service — not by the installer. Do not edit or delete them by hand; removal follows the plane's hostname inventory. |

The paths come from `OPENFLARE_CONFIG_ROOT` (default `/var/lib/openflare`), `OPENFLARE_TRAEFIK_STATIC_CONFIG` and `OPENFLARE_TRAEFIK_DYNAMIC_DIR`, recorded in `/var/lib/openflare/.env` (`OPENFLARE_ENV_FILE`).

Both bind mounts are declared with `create_host_path: false`, so if a rendered file is missing, `docker compose up` fails instead of silently creating an empty directory. This needs Docker Engine v23 or newer. Missing Cloudflare token files fail the same way.

A change to the static config requires a Traefik restart. The installer and reconcile compare a content hash and force-recreate the `traefik` service when the static file changed. Dynamic-only changes are picked up live.

The log level is `TRAEFIK_LOG_LEVEL` (default `WARN`; one of `DEBUG`, `INFO`, `WARN`, `ERROR`), set with the installer flag `--traefik-log-level`.

## Certificates

Certificates for the platform zones are issued by ACME (the automated certificate protocol Traefik speaks to the CA) using the **DNS-01** challenge (proof of domain control via a DNS TXT record) through the Cloudflare provider. DNS-01 is what works when records are proxied and needs no inbound validation traffic, so it covers the wildcard and the exact console/API/webhook hosts. Verified **custom hostnames** are the exception: the `tls-materializer` service writes an exact-host router per hostname carrying the HTTP-01 resolver (`le-http`), so those certificates are issued by HTTP-01 on first handshake. Credentials for DNS-01 come from the two Cloudflare tokens described in [DNS and Cloudflare](/docker/dns-cloudflare/#cloudflare-api-tokens).

| Certificate | Covers | Used by |
|---|---|---|
| Wildcard | `*.<worker-base>` only (not the apex) | Tenant worker traffic |
| Console | exact console host | Console |
| API | exact API host, if set | Remote cell traffic |
| Webhook | exact webhook host, when git deploy is on | GitHub webhooks |
| Custom hostname | exact verified custom hostname (HTTP-01) | Tenant traffic on customer domains, routed by `tls-materializer` |
| Imported | hostnames in an existing Traefik `acme.json` passed with `--import-acme-json` | Materialized by `tls-materializer` until normal renewal takes the names over |

Console, API and webhook hosts use their own exact certificates rather than reusing the wildcard. If the worker base domain is in a different zone from the console, it gets its own wildcard certificate.

The DNS-01 ACME resolver is named `le`; the HTTP-01 resolver for custom hostnames is named `le-http`. Their email is the one you gave the installer (the compose variable `OF_TLS_EMAIL` is a legacy alias for it). Storage is `/acme/acme.json`.

## What the edge publishes

| Route | Matches | Backend |
|---|---|---|
| `console` | `Host(console)` | `console:8788` |
| `plane-api` (only when an API host is set) | `Host(api)` and `PathPrefix(/api/internal/)` | `plane:8787` |
| `tenant-ingress` | `Host(*.<worker-base>)` except the console, API, webhook and each reserved-label host | `cell-router:8791` (priority 1), which proxies to the serving cell's `of-host:8080` |
| `github-webhook` (only with git deploy) | `Host(hooks)`, `Path(/api/integrations/github/webhook)`, `POST` | `plane:8787` |

### API surface containment

The public API host exposes **only** `/api/internal/`, which remote cells use to pull desired state. The management API (`/api/v1`) is never published through the edge. It stays on the loopback address `127.0.0.1:8787` (`PLANE_BIND`). To use it remotely, tunnel over SSH or put your own allowlist or mTLS reverse proxy in front. See [Management API](/guides/management-api/).

The webhook host exposes a single path and method, nothing else.

### Unknown hosts

A request for a host that is not in any route (for example a name not under your wildcard) is not served by a dedicated certificate. A name under the wildcard handshakes with the wildcard certificate, and Traefik does not request a new certificate for it. The tenant route passes it through the `cell-router` to `of-host`, which answers with an error status for unknown workers. The exact status is determined by the worker runtime.

## Renewal and backup

Certificates and the ACME account key live in the Docker volume `traefik-acme` (`/acme/acme.json`, mode `0600`). Traefik renews automatically.

:::caution
Never delete the `traefik-acme` volume during an upgrade. Losing it means certificates are re-issued and counts against your CA's rate limits. Back it up regularly, since it contains the account key and all certificates.
:::

One way to take a copy:

```bash
docker run --rm -v traefik-acme:/acme -v "$PWD":/backup alpine \
  cp /acme/acme.json /backup/acme.json.bak
```

Docker may prefix the volume name with the compose project name, so confirm the exact name first — for example with `docker volume ls | grep traefik-acme` — and use the full name it prints in the copy command above.

## Private and test ACME CAs

Use these options for Let's Encrypt staging or a private CA such as Pebble. Each is available as a flag and an environment variable.

| Flag | Env | Default | Notes |
|---|---|---|---|
| `--acme-ca-server` | `OPENFLARE_ACME_CA_SERVER` | `https://acme-v02.api.letsencrypt.org/directory` | Must be an HTTPS URL |
| `--acme-ca-certificates` | `OPENFLARE_ACME_CA_CERTIFICATES` | none | Comma-separated host paths of PEM files to trust |
| `--acme-ca-server-name` | `OPENFLARE_ACME_CA_SERVER_NAME` | none | TLS server name to use when talking to the CA |

The Let's Encrypt staging directory is a valid value. The installer's CAA check recognizes both the production and staging Let's Encrypt hosts.

PEM files are validated strictly: they must exist, be readable, not be symlinks, use absolute paths without whitespace, parse as certificate bundles, and contain no private key. The installer copies them to `$OPENFLARE_CONFIG_ROOT/acme-ca/ca-<n>.pem` (directory `0750`, files `0640`), and Traefik mounts them read-only at `/acme-ca`. Later runs reuse those copies. If a copy is deleted, provide the host PEM again.

:::caution
Browsers do not trust staging or private CAs. Use them to rehearse an install, then re-install with the production CA.
:::

## Verifying

Run these from any machine that can reach the host on port 443, replacing `example.com` with your own base domain:

```bash
# Certificate presented for the console host
openssl s_client -connect console.example.com:443 -servername console.example.com </dev/null 2>/dev/null \
  | openssl x509 -noout -subject -issuer -dates -ext subjectAltName

# Wildcard certificate for a worker host
openssl s_client -connect demo.example.com:443 -servername demo.example.com </dev/null 2>/dev/null \
  | openssl x509 -noout -ext subjectAltName

# Edge health through the console
curl -fsS https://console.example.com/console-healthz
```

The wildcard certificate should list `*.example.com` and not the apex. The installer runs equivalent checks at the end of an install, including that the API host does not expose `/api/v1`, and that ACME storage exists.

Check Traefik's own logs with `docker compose --env-file /var/lib/openflare/.env -f docker-compose.all-in-one.yml --profile tls logs traefik`. Raise `TRAEFIK_LOG_LEVEL` to `DEBUG` while diagnosing ACME problems.

## Next steps

- [DNS and Cloudflare](/docker/dns-cloudflare/)
- [Services and ports](/docker/services-and-ports/)
- [Manual compose](/docker/manual-compose/)
