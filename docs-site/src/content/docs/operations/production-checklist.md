---
title: Production checklist
description: A go-live checklist for a self-hosted OpenFlare Docker install, covering host, DNS, TLS, secrets, network exposure, backups, monitoring and upgrade readiness.
---

Work through this list before you send real traffic to a new install, and revisit it after major changes. Each item links to the page that explains it.

:::note
OpenFlare is a single trusted owner platform. This checklist assumes one install per trust domain. See [Security](/operations/security/).
:::

## Host

*Outcome: a Linux host sized for the install, with Docker running and only 80/443 (plus your SSH) reachable.*

- [ ] Linux amd64 or arm64 host. Release images are published for exactly `linux/amd64,linux/arm64`.
- [ ] At least 2 GiB of RAM (the installer's hard minimum is 1 GiB) and at least 10 GiB of free disk, more for tenant data and logs.
- [ ] Docker with Compose v2.20 or newer, running and enabled at boot.
- [ ] Clock synchronized (the installer rejects more than 300 seconds of skew).
- [ ] Docker daemon log rotation configured, so container logs cannot fill the disk.
- [ ] Host firewall allows inbound tcp/80 and tcp/443 only (plus SSH from your own addresses).
- [ ] Ports 80 and 443 are not used by any other service.

## Install and release pinning

*Outcome: one exact release tag pinned everywhere, so every image and the checkout move together — and you have decided about the optional updater.*

- [ ] Installed from a **stable** release (`vX.Y.Z`) unless you are deliberately testing a prerelease. See [Release images](/reference/release-images/).
- [ ] `OPENFLARE_IMAGE_TAG` in `/var/lib/openflare/.env` names an exact tag. There is no moving `latest`.
- [ ] The installer script's checksum was verified against `install.sh.sha256`. See [One-click install](/docker/one-click-install/).
- [ ] `/opt/openflare` has no tracked modifications. Keep your configuration under `/var/lib/openflare`.
- [ ] Decide whether to enable the in-panel updater (`--enable-updater`). The stable channel needs a stable pin and the opt-in rc channel a strict rc pin (never mixed); anything else upgrades by hand. See [Upgrades](/operations/upgrades/).
- [ ] Decide whether to enable git-push deploy. It is a separate opt-in. See [Git push deploy](/docker/git-push-deploy/).

## DNS and TLS

*Outcome: public DNS lands on this host only, and HTTPS works at the console host and on a real worker hostname.*

- [ ] Wildcard A record (IPv4 only) for the worker base domain points at the host, and exact A records exist for the console host (and API host if used). See [DNS and Cloudflare](/docker/dns-cloudflare/).
- [ ] No AAAA records for these hosts.
- [ ] Cloudflare tokens are scoped to the zone and together carry Zone Read, DNS Write/Edit, SSL and Certificates Read, and Zone Settings Read (the installer preflight-proves DNS Write and reads SSL state; missing Read permissions fail closed).
- [ ] Zone SSL/TLS mode is Full (strict), in DNS-only mode too, so switching a record to proxied later is a one-step change.
- [ ] If the zone is proxied: Universal SSL is active, and Cloudflare ranges can reach 80 and 443. See [TLS certificates](/docker/tls-certificates/).
- [ ] CAA records, if any, authorize your ACME certificate authority.
- [ ] `https://<console-host>/console-healthz` returns `{"ok":true}` with a valid certificate.
- [ ] A test worker answers over HTTPS on a real worker hostname with a valid wildcard certificate.
- [ ] A hostname with no worker does not serve anything unexpected.
- [ ] The `traefik-acme` volume is included in your backups and is never deleted.

## Secrets and access

*Outcome: every master secret exists at full length, the env file and secret files are owner-only, and the two keys that unlock your data are backed up outside the host.*

- [ ] `PLANE_ADMIN_TOKEN`, `PLANE_SIGNING_SECRET`, `PLANE_SECRETS_KEY` generated and at least 32 characters. `CONSOLE_AUTH_PASSWORD` at least 16 characters.
- [ ] `PLANE_SECRETS_KEY` and `PLANE_SIGNING_SECRET` stored in a password manager or vault, **separately** from database backups.
- [ ] `/var/lib/openflare/.env` and everything under `/var/lib/openflare/secrets/` are mode `0640` (group `10002`), never world-readable.
- [ ] Administrator credential stored safely. Each person has their own member credential rather than a shared admin password.
- [ ] Cloudflare tokens stored in the vault as well as on the host.

## Network exposure

*Outcome: only Traefik faces the network; the management API answers 404 publicly, and databases publish no host ports.*

- [ ] `PLANE_BIND`, `CONSOLE_BIND` and `OF_BIND` are still on 127.0.0.1, unless a TLS terminator sits in front.
- [ ] `https://<any-host>/api/v1` returns 404 from the public internet.
- [ ] If you publish the cell channel for remote cells (`OPENFLARE_API_HOST`), only `/api/internal/*` is reachable and you have restricted it by IP where possible.
- [ ] Postgres, Redis and Silo have no published host ports.
- [ ] Management API access is over SSH tunnel, VPN or your own allowlist or mTLS proxy.

## Backups

*Outcome: a current off-host system backup exists, its age identity is safe, and a restore from backups alone has actually been rehearsed.*

- [ ] System backups running (shipped `backup-runner`, daily by default) and stored off the host. `OPENFLARE_BACKUP_AGE_RECIPIENTS` is set — without it (or the explicit `OPENFLARE_BACKUP_ALLOW_PLAINTEXT=1` opt-out) every backup job fails closed — and the age identity is kept off this host.
- [ ] Configuration root (`/var/lib/openflare`) archived after every change.
- [ ] `plane-bundles`, `plane-assets` and `traefik-acme` archived. Remember the system backup excludes cell-local state (D1, KV, R2) — cover it separately.
- [ ] D1, KV and R2 data covered by a plan that matches how much tenant data matters.
- [ ] **A restore has been rehearsed** on a scratch host with `scripts/restore.sh`, from backups only.
- [ ] Retention settings reviewed (`PLANE_LOG_RETENTION_DAYS`, `PLANE_OPS_RETENTION_DAYS`, `PLANE_METRICS_<BUCKET>_{RAW_HOURS,5M_DAYS,1H_DAYS}`, `PLANE_ASSET_RETENTION_DAYS`, `PLANE_PUBLICATION_KEEP`).

## Monitoring

*Outcome: an off-host monitor watches the console and a real worker, and someone is paged for the failures it cannot see.*

- [ ] External uptime check on `https://<console-host>/console-healthz`, from a monitor that runs outside this host (we recommend [OpenUptime](https://openuptime.app), an open source uptime monitor).
- [ ] A second check on a real worker hostname that returns a known response.
- [ ] Alerts for: unhealthy services, restart loops, disk space, certificate expiry, backup age. See [Health and monitoring](/operations/health-monitoring/).
- [ ] You know where to read logs (`docker compose logs`), and who gets paged.
- [ ] A plane outage runbook exists. Cells survive a plane outage for 24 hours, then fail closed.

## First deploy and verification

*Outcome: a real worker serves traffic end to end, its bindings work, and the whole stack survives a host reboot unaided.*

- [ ] Deploy a sample worker end to end. See [Deploy a worker](/guides/deploy-a-worker/).
- [ ] If you use bindings, test each type you rely on (KV, D1, R2, queues). See [Bindings](/guides/bindings/).
- [ ] Confirm the console shows request statistics for the test worker.
- [ ] Confirm the cell acknowledged the publication.
- [ ] Reboot the host once and confirm everything comes back healthy without manual steps.

## Upgrade readiness

*Outcome: the next upgrade is a rehearsed maintenance window, not an improvisation — backup taken, rollback known, notes read.*

- [ ] Subscribe to release announcements and read the release notes before each upgrade.
- [ ] You know the manual rollback command and where the pre-upgrade dump is stored. See [Upgrades](/operations/upgrades/).
- [ ] Upgrades are scheduled as maintenance windows (the runtime restart interrupts tenant traffic for seconds).
- [ ] Review [Troubleshooting](/operations/troubleshooting/) once so the failure tables are familiar before you need them.

When every box is checked, the install is ready for real traffic — keep the list and re-walk it after major changes, and see [Health and monitoring](/operations/health-monitoring/) for the day-2 signals.
