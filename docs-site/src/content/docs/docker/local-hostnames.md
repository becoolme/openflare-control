---
title: Local hostnames
description: Resolve worker hostnames on your own machine for development using the worker-dns sidecar and a one-time resolver install.
---

For local development you do not need public DNS or certificates. The all-in-one compose stack includes a small DNS sidecar, `worker-dns`, and a helper script that points your operating system at it.

:::note
This page is for a local or development stack. For a public install, see [DNS and Cloudflare](/docker/dns-cloudflare/).
:::

## How it works

- `worker-dns` is a zone-scoped CoreDNS container listening on `127.0.0.1:15353` (UDP and TCP). Change the port with `WORKERS_DNS_PORT`.
- It answers `*.<zone>` with `127.0.0.1`. The zone is `WORKERS_DOMAIN`, default `workers.local`. It is **not** a general resolver.
- Worker traffic enters the stack on `127.0.0.1:8080` (`OF_PORT`). The console is on `127.0.0.1:8788` and the plane on `127.0.0.1:8787`.
- Do not use port 5353; macOS mDNSResponder owns it and the script refuses it.

## Install the resolver

Before this step you need: the all-in-one stack running (see the [Quickstart](/getting-started/quickstart/), steps 1–3), Node.js to run the helper script, and a terminal in the repository root. Then run:

```bash
node scripts/all-in-one-local-dns.mjs --domain workers.local --port 15353
```

What to expect: on macOS the script prints `installed /etc/resolver/workers.local` and then a `verified: probe-… → 127.0.0.1` line. On Linux it only *prints* the drop-in file content and the restart command — it writes nothing itself, so you still create the file and restart `systemd-resolved` as shown in the table below.

The script reads its defaults from the `WORKERS_DOMAIN` and `WORKERS_DNS_PORT` environment variables, **not** from `.env`, so pass the flags explicitly if you changed them. The domain must contain a dot and match `^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$`. The port must be 1 to 65535.

| OS | What the script does |
|---|---|
| macOS | With `sudo`, writes `/etc/resolver/<domain>` containing `nameserver 127.0.0.1` and `port <port>`, then self-verifies with `dscacheutil`. |
| Linux | Prints a systemd-resolved drop-in (`/etc/systemd/resolved.conf.d/workers-local.conf` with `DNS=127.0.0.1:<port>` and `Domains=~<domain>`) and the command `sudo systemctl restart systemd-resolved`. |
| Other | Prints a manual instruction. |

:::caution
The Linux path has not been tested on every distribution. If your system does not use systemd-resolved, configure a per-domain forwarder to `127.0.0.1:<port>` yourself.
:::

## Verify

```bash
dscacheutil -q host -a name probe.workers.local     # macOS, expect 127.0.0.1
dig @127.0.0.1 -p 15353 probe.workers.local +short  # any OS, expect 127.0.0.1
```

Then open a worker at `http://<worker>.workers.local:8080/`. Without the resolver you can still reach it by sending the Host header:

```bash
curl -H 'Host: hello-<suffix>.workers.local' http://127.0.0.1:8080/
```

Use the worker's actual hostname (the hello script's worker carries a random suffix, e.g. `hello-a1b2c3.workers.local`).

## Change the zone

1. Set `WORKERS_DOMAIN`, `WORKERS_DNS_PORT` and `OF_PORT` in `.env`.
2. Recreate the stack with the same `--project-directory . -f "$compose_file"` arguments used in the Quickstart: `docker compose --project-directory . -f "$compose_file" up -d`.
3. Re-run the script, for example `node scripts/all-in-one-local-dns.mjs --domain workers.test --port 15353`.

`WORKERS_DOMAIN` also becomes the default worker domain, so new workers are named `<name>.<WORKERS_DOMAIN>`. Existing hostnames are not rewritten.

## Disable

On macOS:

```bash
sudo rm /etc/resolver/workers.local
sudo dscacheutil -flushcache; sudo killall -HUP mDNSResponder
```

On Linux, remove the drop-in file the script printed for you and restart the resolver:

```bash
sudo rm /etc/systemd/resolved.conf.d/workers-local.conf
sudo systemctl restart systemd-resolved
```

## Caveats

- Local hostnames are plain HTTP on `OF_PORT`; there is no TLS.
- In TLS installs the installer sets `WORKERS_DOMAIN` to your worker base domain, so do not mix this guide with a public install.
- Use `.test` or `workers.local`-style names that you do not own publicly.
- `<name>.localhost` is not an alternative worker zone here: browser resolution only chooses loopback as the destination, while the plane cannot verify that reserved suffix through public DNS. Use the worker's `<name>.<WORKERS_DOMAIN>` hostname.

Next: [Services and ports](/docker/services-and-ports/) lists every port in the stack, and [Configuration](/docker/configuration/) lists the variables (such as `WORKERS_DOMAIN`) behind this page.
