---
title: Local development with of dev
description: Run a worker on your own machine with one command, like wrangler dev. How of dev works, what backs each binding, flags, .dev.vars, file watching, ports, running several sessions, and troubleshooting.
---

`of dev` runs your worker locally in one command. It deploys on start, redeploys when files change, streams worker logs to the terminal and serves the worker on a loopback address. It is the closest equivalent to `wrangler dev`. Run this from your worker's project directory (the one holding its config file), so `.` means that project:

```sh
of dev .
curl http://127.0.0.1:8787/
```

You should see `dev server ready in …` with a `url:` line, then your worker's response (for a `hello`-style worker, its greeting) from the `curl`. Leave `of dev` running in that terminal and use a second terminal for requests; Ctrl+C stops it.

:::note
`of dev` is the **standalone mode** of the `of` binary. It does not use Docker and does not talk to your OpenFlare control plane. Nothing you do in a dev session touches your installed OpenFlare, and the data is not shared with it.
:::

## What it starts

`of dev` creates a `.of/` directory inside the project and supervises these local processes:

| Process | Role |
| --- | --- |
| `of-host` | Runs `workerd` and routes requests to your worker. |
| `of-provider` | Serves binding backends (KV, R2, static assets) to the worker. |
| `of-sql` | Serves D1 databases. |

The `of` process itself acts as a minimal local control plane: it signs the desired state and writes it to disk, and the host picks it up. Pressing Ctrl+C stops every child (SIGTERM, then SIGKILL).

Add `.of/` to your `.gitignore`. Deleting it resets all local data.

## Requirements

`of dev` needs three helper binaries besides `of` itself (plus the facade modules beside them):

- `of-host`, `of-provider` and `of-sql`. With a release `of`, these come from the `of-runtime-*` pack downloaded on first use (see the caution below). `of dev` looks for each in this order: the explicit flag (`--of-host-bin`, `--of-provider-bin`, `--of-sql-bin`), the same directory as the `of` executable, then your `PATH`.
- A `workerd` binary, found through `--workerd <path>`, the `OF_WORKERD` environment variable, the directory of the `of` executable, or your `PATH`.

:::caution[Current limitations]
- **The helpers ship as a runtime pack, downloaded on first `of dev`.** The release workflow builds `of` for Linux (x64, arm64) and macOS (arm64, x64), plus a per-platform `of-runtime-*` pack containing `of-host`, `of-provider`, `of-sql` and the facade modules. Its checksum is baked into `of`, which downloads and verifies the pack on first use, so a single `of` binary is enough. You can still build the helpers from the runtime repository or take them from the Docker images and point at them with `--of-host-bin` and friends.
- **`workerd` must be the OpenFlare build, not stock Cloudflare `workerd`.** The runtime configuration uses `limits` and `maxWorkers` fields that only the OpenFlare fork has. With stock `workerd` the deploy check fails with `config.capnp: Struct has no field named 'limits'` and `of dev` exits.
- **Pinned fork builds exist for Linux and macOS arm64** (`linux-x64`, `linux-arm64`, `darwin-arm64`, in `deploy/docker/workerd.lock`). On a platform without a pinned digest `of dev` stops with `no pinned workerd digest for this platform` unless you pass `--allow-unpinned-workerd`, and even then you need a compatible fork build.

Use `--stub` to exercise the commands without a real runtime.
:::

A real `workerd` is checked against the digest pinned in `deploy/docker/workerd.lock`. A binary that does not match, or a platform without a pinned digest, needs `--allow-unpinned-workerd`.

## Flags

| Flag | Meaning |
| --- | --- |
| `[<worker_dir>]` | Project directory. Default `.`. |
| `--env <name>` | Select a wrangler `[env.<name>]` block. |
| `--listen <ip:port>` | Ingress address. Loopback only. Default `127.0.0.1:8787`. |
| `--no-watch` | Do not redeploy on file changes. |
| `--no-logs` | Do not print worker logs. |
| `--no-color` | Disable ANSI colors in log output. |
| `--workerd <path>` | Path to `workerd`. |
| `--allow-unpinned-workerd` | Skip the `workerd.lock` digest check. |
| `--stub` | Use the dev-stub runtime (`of-stub-workerd`) instead of `workerd`. For smoke tests only: it starts the whole stack but does not run your worker's code. |
| `--of-host-bin`, `--of-provider-bin`, `--of-sql-bin` | Explicit paths to the child binaries. |
| `--verbose` / `-v` | Show the runtime's internal logs, plus the runtime kind and control address on start. |
| `--facade-dist <dir>` | Path to the facade modules directory (default: from the runtime pack or sibling layout). |
| `--var K:V` | Set a var; repeatable, and wins over `.dev.vars` and config values. |
| `--test [--root <dir>]` | Non-interactive test mode: ephemeral port unless `--listen` is set, no file watching, JSON-lines worker logs on stdout, and a fresh temporary state root (or `--root`) removed on shutdown. |

On start it prints the URL, worker name, environment and a table of bindings; the runtime line (`workerd (pinned)`, `workerd (unpinned)` or `of-stub-workerd`) and the control address are printed only with `--verbose`.

## How bindings are backed

Each binding is backed by a real local component, using the same code and configuration as a standalone install. Nothing is mocked.

| Binding | Backend | Local data |
| --- | --- | --- |
| KV | `of-provider`, filesystem backend | `.of/provider/data/kv` |
| R2 | `of-provider`, filesystem backend | `.of/provider/data/r2` |
| D1 | `of-sql`, reached by the provider over loopback with a signed token | `.of/sql/data` and `.of/objstore` |
| Durable Objects | `of-host` | `.of/do`, placement and snapshots in `.of/objstore/do` |
| Static assets | Content-addressed files written at deploy | `.of/provider/data/assets` |
| Vars and secrets | JSON files, re-read on every change | `.of/vars/vars.json`, `.of/secrets/secrets.json` |
| Cache API | In-memory, per tenant | Not persisted |
| Analytics Engine | Spool and Parquet files | `.of/work/ae/` |

Binding names in your config (a KV `id`, an R2 `bucket_name`, a D1 `database_id`) resolve inside the local `.of` state. You do not need to create resources first, and local data is never copied from Cloudflare or from your OpenFlare.

The standalone server runs a cron scheduler and a queue dispatcher, so cron triggers and Queues consumers are active in `of dev`. The startup table also lists Postgres, service bindings, Workflows and tail consumers; this documentation has not verified how each of them behaves under `of dev`, so test them in a real [deployment](/guides/deploy-a-worker/) before relying on them. `of dev` does not apply D1 migrations for you.

### Dev-only differences from production

- An explicit loopback/`dev.host` allow-list routes to your single worker (`devCatchAll`), so a plain `curl http://127.0.0.1:8787/` works.
- Durable Object state is single-copy and local, and `of-sql` is allowed to keep its object store on the same disk as its database. Neither gives disaster-recovery guarantees.
- Hyperdrive is not enabled by default. Postgres credentials are read from a local file.

## Variables, secrets and .dev.vars

Put a `.dev.vars` file (dotenv format) in the project directory — for example, for a worker that declares the `API_KEY` secret and reads a plain `GREETING` var:

```dotenv
API_KEY=sk-your-key-here
GREETING=hello from dev
```

On each deploy:

- keys that your config declares as secrets fill those secrets;
- all other keys are merged into vars.

Values are not printed. Keep `.dev.vars` out of version control.

:::caution
If your config declares a secret and `.dev.vars` has no value for it, the worker does not start. Requests then return `{"error":{"code":"tenant_unavailable","message":"tenant not ready"}}` instead of a clear message. The host log shows `render: unresolved reference: secretRef`.
:::

## File watching

`of dev` polls the project directory about every 250 ms and redeploys after changes settle for about 300 ms. A failed redeploy (a syntax error or an invalid config) prints the error and keeps serving the previous version. The loop does not exit — so after saving a good change you should see a fresh `dev server ready`-style redeploy in the same terminal, and the next `curl` returns the new behaviour.

## Ports and several sessions

- Only the ingress port is user-visible. The control, SQL and metrics listeners use free ephemeral loopback ports, so sessions in different projects do not collide.
- If the ingress port is in use: an explicit `--listen` or `[dev]` port is a contract and fails before starting anything with `port <addr> in use`, but the default port is a convenience — `of dev` moves to the next free port and says so. Choose a specific one with `--listen 127.0.0.1:8788` or a `[dev]` section in your config (`ip`, `port`, and `host` for an extra route hostname). `--listen` wins over `[dev]`, which wins over the default.
- Find the owner of a port on macOS or Linux with `lsof -nP -iTCP:8787 -sTCP:LISTEN`.
- Two sessions in **different** directories run side by side with separate data. Two sessions in the **same** directory share `.of`, which is protected by a single-writer lock, so the second one is expected to fail.
- A session serves a single worker. Separate sessions have separate state, so they cannot call each other through service bindings and do not share KV or D1. This is inferred from the design and has not been tested.
- Each session runs `workerd` plus three helper processes plus `of` itself. See [Memory use](#memory-use).

## Memory use

Measured on an Apple-silicon Mac with the `hello` example, `--stub` runtime and **debug** builds, about 10 seconds after start (resident set size):

| Process | RSS |
| --- | --- |
| `of` | about 18 MB |
| `of-host` | about 77 MB |
| `of-provider` | about 15 MB |
| `of-sql` | about 11 MB |
| **Total, without `workerd`** | **about 120 MB** |

This excludes `workerd`, which is the largest part of a real session and has not been measured yet. Release builds are typically smaller than debug builds. The Cache API is capped at 128 MiB per tenant and 512 MiB overall, and the GeoIP database (about 100 MB) is downloaded in the background on first start.

## Troubleshooting

| Message | Cause and fix |
| --- | --- |
| `socket path budget: socket path is N bytes (max 100)` | The project path is too deep: the provider socket under `.of/` must fit in 100 bytes. Move the project to a shorter path. |
| `workerd not found` | Pass `--workerd <path>`, set `OF_WORKERD`, or use `--stub` for a smoke test. |
| `workerd digest mismatch vs deploy/docker/workerd.lock` or `no pinned workerd digest for this platform` | Use the pinned build, or pass `--allow-unpinned-workerd` with a compatible OpenFlare `workerd`. |
| `config.capnp: Struct has no field named 'limits'` | You passed stock Cloudflare `workerd`. Use the OpenFlare fork build. |
| `port <addr> in use` | See [Ports and several sessions](#ports-and-several-sessions). |
| `of dev binds loopback only` | `--listen` must be a loopback address such as `127.0.0.1:<port>`. |
| `--listen must be ip:port` | Use `127.0.0.1:8788` or `[::1]:8788`. |
| `OF_CONFIG_UNSUPPORTED_FIELD` | The config uses a Cloudflare feature OpenFlare does not implement. See [Compatibility](/reference/compatibility/). |
| `dev: config reload failed` | The config became invalid while watching. Fix it and save; the previous version keeps serving. |

## See also

- [Deploy a worker](/guides/deploy-a-worker/) to move from local to your OpenFlare.
- [Migrate from Cloudflare Workers](/migrate/from-cloudflare-workers/).
- [CLI reference](/reference/cli/#standalone-mode-commands).
