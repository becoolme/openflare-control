---
title: "`of` CLI reference"
description: Every command, subcommand, flag and environment variable of the of command-line tool that is relevant to deploying and operating workers on a self-hosted OpenFlare.
---

`of` is the OpenFlare command-line tool. It reads a Cloudflare-style worker project (`wrangler.toml`, `wrangler.json`, `wrangler.jsonc`, or `cloudflare.config.ts`/`.js`), bundles it, and deploys it to an OpenFlare control plane. It also manages the data resources that workers bind to (KV, R2, D1, Queues, and others).

On OpenFlare main, `of` selects the first existing configuration in this order: `cloudflare.config.ts`, `cloudflare.config.js`, `wrangler.config.ts`, `wrangler.config.js`, `wrangler.json`, `wrangler.jsonc`, then `wrangler.toml`; the legacy `of.toml` is read only when none of those exist. A KV binding that omits `id`, an R2 binding that omits `bucket_name`, or a D1 binding that omits `database_id` is auto-provisioned at deploy time under a deterministic name derived from the worker and binding, and a missing queue is created under its configured name. An explicitly declared identifier that does not exist is still an error.

:::caution[Features not yet in a numbered CLI release]
This page tracks the CLI implementation on OpenFlare main. Items marked **unreleased CLI** are merged there but are absent from numbered release `of-v0.1.21`. In particular, `of-v0.1.21` rejects `wrangler.config.ts`/`.js`, requires every KV/R2/D1 binding to name an existing resource, does not create missing queues, and offers only `of k2 list|create|get|delete`. Run `of --version` and `of <command> --help`; with `of-v0.1.21`, use `wrangler.toml`/JSON/JSONC or `cloudflare.config.*`, create resources explicitly before deploying, and use the management API for K2 consumption.
:::

:::note
`of-v0.1.21` and earlier predate deploy-time resource provisioning: those releases require pre-created explicit resources. `of-v0.1.21` and earlier predate the embedded `wrangler.config.*` loader: those releases reject `wrangler.config.*`. Check your binary with `of --version` and read the CLI release notes for the behavior of newer releases.
:::

This page covers the commands you use against a **control plane** (the Docker-based OpenFlare you install in this documentation). The same binary also has a *standalone* mode (`--root <dir>`, `of init`, `of serve`, `of dev`) that runs a single-machine stack without a control plane; those commands are listed briefly [at the end](#standalone-mode-commands).

:::note
The command set below is taken from the `of` usage text and its implementation. The CLI is under active development, and the project states that the wire formats and CLI may still change. Run `of` with no arguments to print the usage text of your installed version.
:::

## Install

Prebuilt binaries exist for linux-x64, linux-arm64, macOS x64 and macOS arm64. The runtime repository ([becoolme/openflare](https://github.com/becoolme/openflare)) ships an installer script that detects the platform, downloads the matching asset and its `.sha256`, refuses a checksum mismatch, and installs to `/usr/local/bin/of` (override the prefix with `OF_PREFIX`):

```sh
curl -fsSL https://raw.githubusercontent.com/becoolme/openflare/main/scripts/install-of.sh -o install-of.sh
sh install-of.sh            # latest release
sh install-of.sh of-vX.Y.Z  # a specific release tag
of --version
```

You can also build from source with Rust stable:

```sh
cargo build --release -p of-local --bin of
install -m0755 target/release/of /usr/local/bin/of
```

`of --version` (also `-V` and `version`) prints `of <release tag>`. An installed binary updates itself with `of upgrade [of-vX.Y.Z] [--check] [--force]` (alias `of update`).

The CLI is Unix-only: credential files must have Unix mode `0600`.

## Connect to a control plane

Control-plane commands use a **profile**: a saved URL, token, cell and team. Here a **cell** is the runtime host your workers run on, and a **team** is the ownership group the worker is deployed under. You create a profile with `of login`, then check it with `of whoami` before deploying.

### `of login`

```text
of login [--url <url> | --site <url>] [--profile <name>] [--token-file <path>] [--cell <id>] [--team <id>]
of login --browser --console-url <console origin> [--url <plane api> | --site <plane api>] [--profile <name>]
```

| Flag | Meaning |
| --- | --- |
| `--url` / `--site` | Plane API origin (`--site` is the target-site alias for `--url`; giving both with different values is an error). Falls back to the `OF_PLANE_URL` environment variable, then — for `--browser` only — to the console origin, then to `http://127.0.0.1:8787`. |
| `--profile` | Profile name to save. Default `default`. 1-63 characters: ASCII alphanumeric first, then letters, digits, `.`, `_` or `-`. |
| `--token-file` | File that contains the plane token. It must have mode `0600`. If you omit the flag, the token is read from **standard input**. |
| `--browser` | Sign in through your browser instead of pasting a token (see below). |
| `--console-url` | Console origin that serves the approval page. With `--browser` only. Falls back to `OF_CONSOLE_URL`. |
| `--cell` | Cell to deploy to. Required when the plane has more than one cell. |
| `--team` | Team to deploy under. Required when the plane has more than one team. |

What it does:

1. Validates the URL. It must be the API origin only (no path, query, fragment or user info). Plain `http://` is accepted only for loopback hosts (`localhost`, `*.localhost`, `127.0.0.1`, `::1`); every other host must use `https://`, so the bearer token is never sent in plaintext across a network.
2. Validates the token: 32-256 printable ASCII characters, no whitespace.
3. Verifies the credential against the plane's identity introspection (any credential kind works — master token, scoped API key or member credential — not just `PLANE_ADMIN_TOKEN`). A wrong token or unreachable plane fails here, before anything is saved.
4. Picks the cell and team. A single cell or team is chosen automatically. If you pass `--cell`, it must already exist (cells are infrastructure and are never created implicitly). If you pass a `--team` that does not exist, `of login` creates it. If the plane has no teams and you pass none, it creates a team named `local`.
5. Saves the profile and makes it the current profile. It prints a JSON summary (`profile`, `url`, `cellId`, `teamId`, `createdTeam`, `identity`, `credentialShape`, `config`).

**Before you run it:** you need a plane credential of 32–256 printable ASCII characters with no whitespace (for example the `PLANE_ADMIN_TOKEN` master token); a token file must have mode `0600` (`chmod 600 <file>`); and `--url` must be `https://…` unless it names a loopback host. You should see a JSON summary printed (`profile`, `url`, `cellId`, `teamId`, …) and nothing saved if validation fails.

```sh
# the plane admin token (PLANE_ADMIN_TOKEN) is read from stdin
printf '%s' "$PLANE_ADMIN_TOKEN" | of login --url https://plane.example.com --team acme
of whoami   # prints your profile with credential.valid: true when the login worked
```

### Browser login

```sh
of login --browser --console-url https://console.example.com --url https://plane.example.com
```

`of` starts a one-shot listener on `127.0.0.1`, opens the console's approval page and waits (5 minutes). After you click **Approve**, the browser returns to your terminal and the CLI receives a new API key. You should see the same JSON summary as token login printed in the terminal, with your profile now current. The flow uses PKCE: the approval code is single-use, lives two minutes, and is useless without a verifier that never leaves the CLI process.

The key has full access (`*` scope), expires after 90 days and appears under **API keys** in the console, where you can revoke it. Only an admin signed in to the console can approve. `--url`/`--site` is still the plane API origin when given — but in browser mode it defaults to the console origin when neither `--url` nor `OF_PLANE_URL` is set, since console and plane API usually share one site.

With a token file or stdin, the credential may be any plane credential the identity probe accepts (the `PLANE_ADMIN_TOKEN` master token, or a scoped/member API key). Treat the saved profile like a password. See [Security](/operations/security/).

### Profile commands

| Command | What it does |
| --- | --- |
| `of profiles` | Lists saved profiles, one per line: `*` marks the current one, followed by URL, cell and team. |
| `of whoami [--profile <name>]` | Probes the profile's credential identity and prints `{profile, url, cellId, teamId, credential: {kind, valid, identity, introspection, key}, cells}`. Exits 1 when the credential is invalid or cannot be verified. Use it to check that credentials still work. |
| `of logout [--profile <name>]` | Removes a profile from the config file. |

### Where profiles are stored

The config file is `config.json`, located by the first match of:

1. `$OF_CONFIG_HOME/config.json`
2. `$XDG_CONFIG_HOME/openflare/config.json`
3. `$HOME/.config/openflare/config.json`

The file must have mode `0600`, otherwise `of` refuses to use it and tells you to `chmod 600` it.

### Profile selection

Every control-plane command accepts `--profile <name>`. If you omit it, `of` uses the `OF_PROFILE` environment variable, then the profile that `of login` last set as current.

## Environment variables

| Variable | Used by | Meaning |
| --- | --- | --- |
| `OF_PLANE_URL` | `of login` | Default for `--url`. |
| `OF_PROFILE` | all control-plane commands | Profile to use when `--profile` is absent. |
| `OF_CONFIG_HOME` | all control-plane commands | Directory that holds `config.json`. |
| `XDG_CONFIG_HOME`, `HOME` | config lookup | Fallback config locations (see above). |
| `OF_PREFIX` | `install-of.sh` | Install prefix for the binary. |
| `OF_BUNDLER` | `of deploy`, `of check`, `of build` | Explicit path to the `of-bundler` helper. Normally not needed: release binaries embed the bundler. |
| `OF_NODE_BIN` | config loading | Node.js binary used to evaluate `cloudflare.config.ts`/`.js` and `wrangler.config.ts`/`.js` (default: `node` on `PATH`). |
| `OF_WORKERD_BIN` | `--config-sandbox worker` | Path to a `workerd` binary used to evaluate config. |
| `OF_WORKERD` | `of dev` | Path to the `workerd` binary (the `--workerd` flag wins). |
| `OF_CONSOLE_URL` | `of login --browser` | Default for `--console-url`. |
| `OF_NO_UPDATE_CHECK` | all | Disables the startup update check. |
| `OF_STUB_WORKERD` | `of dev --stub` | Path to `of-stub-workerd`. |
| `OF_CF_CONFIG_LOADER` | config loading | Override path to the `cloudflare.config.*` loader script. |
| `OF_WRANGLER_CONFIG_LOADER` | config loading | Override path to the `wrangler.config.*` loader script. Normally not needed in binaries with programmatic-wrangler support: they embed the matching loader. |
| `OF_CF_CONFIG_LOADER_TIMEOUT_MS` | config loading | Loader deadline (default 60000 ms, bounded to 100-600000). |
| `OF_CF_CONFIG_SANDBOX_TIMEOUT_MS` | `--config-sandbox worker` | Sandbox deadline (default 5000 ms, bounded to 100-30000). |
| `RUST_LOG` | all | Log filter for the CLI's own logging (default `info`). |

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | The command succeeded. |
| `1` | Any failure. The message is printed to standard error as `of: <message>`. Running `of` with no command (or `--help`) prints the usage text and exits with `0`. |

`of doctor` exits `1` when a check fails (with `--strict`, warnings count as failures). The CLI has no other distinct exit codes.

## Build, check and deploy

### `of check` and `of build`

```text
of check [--env <name>] [--var KEY:VALUE]... [--tag <t>] [--config-sandbox node|worker] [--json] [<worker_dir>]
of build [same flags] [<worker_dir>]
of build --format openflare-artifact --output <dir> [--env <name>] [--var KEY:VALUE]... [--tag <t>]
         [--name <n>] [--config-sandbox node|worker] [<worker_dir>]
```

`<worker_dir>` is optional and defaults to the current directory.

`of check` is an offline gate. It runs the same configuration normalization, bundling and validation that a real deploy runs, writes nothing, and needs no connection. It prints a JSON report and exits `0` on success. Checks that depend on server state (service-binding targets, secret values, cell capabilities) are left to the server.

`of build` without `--format` is the same as `of check`. With `--format openflare-artifact --output <dir>` it writes a verifiable deployment artifact directory. `--output` is only valid with `--format`, and `openflare-artifact` is the only supported format.

```text
of artifact verify [--json] <artifact-dir>
```

Verifies an artifact directory and prints a summary (`bundleDigest`, `modules`, asset manifest and object counts), or JSON with `--json`.

### `of deploy`

```text
of deploy [--profile <name>] [--site <plane-api>] [--token-file <path>] [--cell <id>] [--team <id>] [--json]
          [--env <name>] [--secrets-file <file|->] [--var KEY:VALUE]...
          [--name <n>] [--tag <t>] [--config-sandbox node|worker] [--dry-run] [<worker_dir>]
```

With no `--root` and no `--url`, `of deploy` deploys through the control plane selected by the profile.

| Flag | Meaning |
| --- | --- |
| `<worker_dir>` | Optional; defaults to the current directory. Holds the worker configuration. |
| `--profile` | Control-plane profile to use. |
| `--site` / `--token-file` / `--cell` / `--team` | One-shot plane target override instead of a saved profile (the `--site` alias of login's `--url`; `--cell`/`--team` select the deploy cell/team). |
| `--json` | Print the deploy summary as JSON only. |
| `--env <name>` | Select a named environment from the config (`[env.<name>]`). If the config defines environments and you omit `--env`, the command fails and lists the available names. |
| `--secrets-file <file\|->` | A dotenv-style file of `KEY=VALUE` lines (`#` comments allowed) with secret values; `-` reads standard input. Each key is uploaded as a secret before the version is created. |
| `--var KEY:VALUE` | Override or add a variable. Repeatable. The value is always a string. The key must not be empty. |
| `--name <n>` | Override the worker name from the config. Must be a valid worker name (lowercase letters, digits and `-`, 1-63 characters, starting with a letter or digit). |
| `--tag <t>` | Attach a human-readable tag to the version (at most 128 UTF-16 code units). Visible to the worker through the version-metadata binding. An empty tag means untagged. |
| `--config-sandbox node\|worker` | How executable configuration is evaluated. `node` (default; a restricted child process, not a sandbox) evaluates `cloudflare.config.*` and `wrangler.config.*`; `worker` (a workerd dynamic worker with no host filesystem or network; needs `OF_WORKERD_BIN`) supports only `cloudflare.config.*` and rejects `wrangler.config.*`. |
| `--dry-run` | Gather and validate the project and print a JSON summary; nothing is sent. |

`--preview` is accepted by the parser, but a control-plane deploy rejects it (`control-plane deploy does not support --preview yet`).

**Before you deploy:** log in and verify the profile (`of whoami` should report `credential.valid: true`), create every pre-existing resource your bindings reference (KV namespaces, buckets, D1 databases, service targets, Hyperdrive configurations, …), and make sure every declared secret already has a value (`--secrets-file` or a prior `of secret put`). The automatic cases are the KV/R2/D1 omissions and missing queues described below; `of-v0.1.21` and earlier require pre-created explicit resources for those bindings too.

The deploy runs these steps:

1. Reads and normalizes the configuration, then bundles `main` and its import graph into one ES module with the bundled `of-bundler` (rolldown). `cloudflare:*` and `node:*` imports stay external.
2. Resolves every binding against the plane (KV namespaces, R2 buckets, D1 databases, queues, service targets, Hyperdrive, Secrets Store, Vectorize, Durable Object classes, and so on). A KV binding that omits `id`, an R2 binding that omits `bucket_name`, or a D1 binding that omits `database_id` is auto-provisioned at deploy time under a deterministic name derived from the worker and binding, and a missing queue is created under its configured name. An explicitly declared identifier that does not exist is still an error. Outside those automatic cases, a missing resource reference fails the deploy before anything is changed.
3. Creates the worker if it does not exist, upserts workflow declarations, uploads static-asset objects and the manifest, and uploads secret values from `--secrets-file`.
4. Submits the version with `activate: true` and `publish: true` to `POST .../workers/{name}/deploy-source`.
5. Attaches hostnames declared in config (see [Hostnames](#hostnames)).

By default, `of deploy` prints a concise human summary led by `✓ Deployed <worker>` and the version id; pass `--json` to print the machine-readable JSON summary. With `--json`, the output is (`"activated": true` means the new version is live; `"revision"` is the published revision number):

```json
{
  "worker": "hello",
  "cellId": "default",
  "teamId": "acme",
  "versionId": "of-...",
  "bundleDigest": "...",
  "activated": true,
  "revision": 12,
  "secretsUploaded": 1,
  "flagshipAppsSynced": 0,
  "workflowsSynced": 0,
  "durableObjectClassesDeclared": 0,
  "assetManifest": null,
  "assetObjects": null,
  "hostnamesAttached": 0
}
```

Rules and refusals worth knowing:

- A declared secret binding must have a value, either in `--secrets-file` or already stored for that worker (`of secret put`). Otherwise the deploy fails before creating a new worker.
- A secret name must not collide with a var, and all binding names must be unique across vars, secrets, bindings, workflows and version metadata. At most 64 bindings are accepted.
- Module files must be non-empty UTF-8 text.
- If the active version of an existing worker uses features the CLI cannot reproduce (a binding type outside the translated set, or a `cache` setting), the deploy refuses with `existing worker has control-plane features this CLI cannot reproduce yet; refusing to replace them`. Use the console or the API for those workers.
- Wrangler `[vars]` keep their types: strings stay plain vars, while numbers, booleans, null, arrays and objects become typed JSON variables (at most 16 KiB each when encoded).
- If a worker config declares no `vars`, the version inherits the vars currently stored for the worker (so values set in the console are not wiped). Once the config declares vars, the config is authoritative for the whole set.

Cloudflare configuration keys that OpenFlare does not implement fail the deploy with `OF_CONFIG_UNSUPPORTED_FIELD`; see [Compatibility](/reference/compatibility/).

### Hostnames

```text
of hostnames ls  [--profile <name>] --worker <name>
of hostnames add [--profile <name>] --worker <name> <hostname>
of hostnames rm  [--profile <name>] --worker <name> <hostname>
```

`ls` prints the worker's hostnames. `add` claims a custom hostname and `rm` releases it. During `of deploy`, hostnames from `routes` with `custom_domain = true` (and native `hostnames`) are claimed automatically, and plain pattern routes must refer to a hostname already attached and verified on the worker. `of deploy` never deletes hostname rows; a custom hostname that exists on the worker but not in config makes the deploy fail before it changes anything, so either declare it in config or remove it with `of hostnames rm`.

### Versions, rollback, status, logs, delete

| Command | What it does |
| --- | --- |
| `of versions list [--profile <name>] --worker <name>` | Prints the worker's version records as JSON. (`of versions` is an alias for `list` in standalone mode.) |
| `of rollback [--profile <name>] --worker <name> <version_id>` | Activates an existing version (`POST .../versions/{version}/activate`) and publishes the cell. It does not create a new version. |
| `of status [--profile <name>] --worker <name>` | Prints the worker detail: metadata, active version, versions, vars, secret key names (never values) and hostnames. |
| `of logs [--profile <name>] --worker <name> [--limit <n>]` | Prints a bounded snapshot of recent logs. `--limit` is clamped to 1-1000 (default 100). `--follow`, `--since` and `--level` are rejected in control-plane mode. |
| `of tail [--profile <name>] <worker> [--format json\|pretty] [--status <status>] [--search <text>] [--level <lvl>]` | Live-tails control-plane logs for a worker (the follow-capable counterpart of `of logs`). |
| `of delete [--profile <name>] --worker <name>` | Deletes the worker and publishes the cell. The plane refuses while the worker is still referenced as a tail consumer, a workflow target, or a Durable Object transfer source. |

### Secrets

Secret values are read from standard input or a file, never from command-line arguments.

```text
of secret put  [--profile <name>] --worker <name> <KEY>      # value on stdin
of secret bulk [--profile <name>] --worker <name> [file|-] [--format json|dotenv]
of secret rm   [--profile <name>] --worker <name> <KEY>
of secret ls   [--profile <name>] --worker <name>             # names only
```

`of secret bulk` takes a JSON object (`{"KEY":"value"}`, where `null` deletes a key) or a dotenv file, from a file or standard input. Secret writes and deletes are published as configuration revisions and reach the cell asynchronously.

```sh
printf '%s' "$DB_PASSWORD" | of secret put --worker api DB_PASSWORD
of secret ls --worker api   # you should see DB_PASSWORD listed (names only, never values)
```

## Data resources

All of these use the profile's cell and team. Resource commands that submit work to the cell wait for the result; `--wait-ms <n>` sets how long (default 10000, maximum 30000). A timeout means the outcome is unknown, not that the operation failed. A write may still complete later, so check before you retry.

### KV

```text
of kv namespace list|create|delete [args]
of kv key list (--namespace-id <id> | --namespace <title|id>) [--prefix <p>] [--cursor <c>] [--limit <n>]
of kv key get|delete <key> (--namespace-id <id> | --namespace <title|id>)
of kv key put <key> [value] (--namespace-id <id> | --namespace <title|id>) [--path <file|->]
              [--expiration <unix-s>] [--expiration-ttl <s>] [--metadata <json>]
of kv bulk put|delete [json-file|-] (--namespace-id <id> | --namespace <title|id>)
```

- `--namespace` resolves a unique title or id and fails when it is ambiguous. `--namespace-id` uses the id directly.
- `put` takes an inline value, `--path <file>` or `--path -`, or standard input when neither is given. A UTF-8 value can contain up to 1 MiB before JSON encoding. `--expiration-ttl` must be at least 60 seconds, `--expiration` must be at least 60 seconds in the future, and they cannot be combined.
- `get` returns a UTF-8 `value` view and a lossless `valueBase64`.
- `bulk put` reads a JSON array of 1-1000 objects with string `key` and `value` (plus optional expiration and metadata); `bulk delete` reads 1-1000 keys. The CLI reads up to 8 MiB of bulk JSON input including whitespace. Each decoded value is limited to 1 MiB and the decoded total to 8 MiB. Duplicate keys are rejected up front. Batches are validated as a whole, but they are not atomic once writes start.
- Single and bulk KV operations must fit in a **1 MiB serialized JSON request**, including keys, metadata, escaping and the operation envelope. Even a single 1 MiB value exceeds this limit. Split large batches before submission.
- Every command also accepts `--wait-ms` and `--profile`.

### R2

```text
of r2 bucket list|create|delete [args]
of r2 object list --bucket <name> [--prefix <p>] [--cursor <c>] [--limit <n>] [--delimiter <d>]
of r2 object head <key> --bucket <name>
of r2 object get <key> --bucket <name> [--output <file|->]
of r2 object put <key> [body] --bucket <name> [--file <file|->] [--content-type <type>] [--metadata <json>]
of r2 object delete <key> [key...] --bucket <name>
```

- `put` takes a small inline body, `--file <path>` or `--file -`, or standard input. File and stdin bodies are binary-safe. `--metadata` must be a JSON object whose values are strings.
- `get` prints JSON including `bodyBase64`. With `--output <path>` the exact bytes are written (mode `0600`) and the body fields are omitted from the JSON; `--output -` writes only the raw bytes to standard output.
- `delete` accepts up to 1000 keys.
- Object uploads accept up to **4 MiB of raw bytes**. The R2 operation endpoint allows **6 MiB of serialized JSON**, including the base64 body, key and metadata. Use the S3-compatible API for larger uploads.

### D1

```text
of d1 list|create|delete [args]
of d1 query|execute (<name|database-id> | --database-id <id>) [--sql <sql> | --command <sql> | --file <file|->] [--params <json-array>]
of d1 migrations list|status|apply (<name|database-id> | --database-id <id>)
                 [--file <json|->] [--migration <name=path>]... [--config <wrangler-file>] [--env <name>]
of d1 migrations create <name|binding> <message> [--config <wrangler-file>] [--env <name>]
of d1 promote (<name|database-id> | --database-id <id>) [--expected-epoch <n> --expected-lsn <n>]
                 [--generation <gen-hex.sqlite>] [--writer-addr <url>] [--reason <text>]
of d1 promotions|stats|info (<name|database-id> | --database-id <id>)
of d1 export (<name|database-id> | --database-id <id>) [--mode full|schema|data] [--table <t>]... [--output <path|->]
of d1 import (<name|database-id> | --database-id <id>) --file <path|-> [--format sql|csv] [--table <t>] [--null-value <s>|--null-empty]
```

- `d1 create <name>` creates a database (the name is a display name; the real id is generated by the platform). `d1 delete` is refused with a conflict while a version references the database; otherwise it submits an asynchronous drop and waits.
- `query` takes SQL from `--sql`, `--file`, or standard input, limited to 100 KiB. `--params` is a JSON array of at most 100 values.
- `migrations apply` accepts a JSON array (`--file`) or repeated `--migration name=path` entries (at most 512 migrations, each SQL body at most 256 KiB). With no explicit input it reads the database's migration directory from the wrangler config (`--config`, `--env`): `migrations_dir` defaults to `migrations`, `migrations_pattern` can select nested layouts, names are paths relative to `migrations_dir`, and ordering follows Cloudflare's numeric-prefix comparator. Already-applied migrations are filtered by the plane's ledger, so re-running is safe. `migrations_table` is not supported.
- `migrations create` is local scaffolding: it creates the directory if missing and writes the next numbered `.sql` file.
- Deploys never apply migrations automatically. Run `of d1 migrations apply` explicitly.
- `promote` needs `--expected-epoch` and `--expected-lsn` together when either is given. `promotions` and `stats` are plain reads.

`export` dumps a database (full/schema/data mode, optionally per-table) and `import` loads a `.sql`/`.csv` file back. The CLI usage text also lists `of d1 time-travel` (`--at <unix-ms>`, `--timestamp <unix-s|rfc3339>` or `--bookmark <bm>`, with `--dry-run`). Run through the control plane it is an online CLI restore; it is also available offline against the runtime. The OpenFlare console does not expose Time Travel. See [Compatibility](/reference/compatibility/#d1) for the D1 support notes.

### Queues

```text
of queues list|create|delete [args]
of queues update <name|queue-id> (--delivery-delay-seconds|--delivery-delay-secs) <n>
of queues send <name|queue-id> [body] [--file <file|->] [--content-type text|json|bytes] [--delay-secs <n>]
of queues stats <name|queue-id>
of queues consumer http add <name|id> [--max-retries <n>|--message-retries <n>] [--dead-letter-queue <name>]
of queues consumer http remove <name|id>
of queues pull <name|id> [--batch-size <n>] [--visibility-timeout-ms <n>]
of queues ack <name|id> --file <json|->
```

`send` publishes one UTF-8 message (1 byte to 128 KiB); non-UTF-8 input is rejected. `delete` follows the same purge lifecycle as D1 (blocked while referenced). `pull`/`ack` drive HTTP pull consumers, and `consumer http add|remove` manages them.

### Other resources

These commands exist in the usage text and manage control-plane rows. They follow the same `list|create|get|delete` pattern, and secret-like values are read from standard input only.

| Command | Manages |
| --- | --- |
| `of hyperdrive list\|create\|get\|delete\|credential` | Hyperdrive configurations. `--origin` must be a credential-less `postgres://host[:port]/db` URL; the password is read from stdin. Delete is refused while a version references the resource. |
| `of pg list\|create\|get\|update\|delete\|credential` | Postgres tenants. |
| `of k2 list\|create\|get\|delete` | K2 event-log streams (`--wait-ms` supported). |
| `of k2 subscribe\|subscriptions\|unsubscribe` | **Unreleased CLI.** Manage consumption subscriptions (`--start-at earliest\|latest` on subscribe). |
| `of k2 consume` | **Unreleased CLI.** Lease a batch: `consume <stream> <subscription-id> --worker <id> [--max-records <n>]`. |
| `of k2 ack\|nack\|extend` | **Unreleased CLI.** Settle or renew a batch: `ack\|nack <stream> <subscription-id> <batch-id> [--worker <id>]`, `extend … --worker <id>`. |
| `of k2 config\|configure` | **Unreleased CLI.** Read retention, or set it with `--retention-seconds <n>`. |
| `of vectorize list\|create\|delete` | Vectorize indexes. |
| `of features list\|impact\|enable\|disable\|reset [<feature-id>] [--scope team\|instance] [--team <team-id>]` | **Unreleased CLI.** Platform feature switches for a team (default) or the installation. See [Features](/operations/features/). |
| `of flagship list\|get\|put\|delete\|publish` | Feature-flag apps. Successful writes are published; `publish` is the manual recovery step. |
| `of secrets-store list\|put\|delete\|publish` | Secrets Store secrets (values on stdin). |
| `of workflows list\|upsert\|delete\|stats\|instances` | Workflow declarations and instances. |
| `of wfop --worker <name> --workflow <name> --op <create\|get\|action\|delete\|sendEvent> [--instance <id>] [--action <pause\|resume\|restart\|terminate>] [--params <json>] [--event-type <t>] [--payload <json>]` | Workflow instance operations; waits for the terminal result. |
| `of durable-objects list\|transfer\|rename\|delete\|stats\|instances` | Durable Object classes. `transfer`, `rename` and `delete` are explicit lifecycle commands, never replayed by deploy. |
| `of analytics query <dataset> [--sql <sql> \| --file <file\|->] [--wait-ms <n>]` | Queries an Analytics Engine dataset (`ae` is an alias for `analytics`). |

### Containers

```text
of containers list|info|templates [--profile <name>]
of containers create <name> --image <ref> --port <name:port[:http|tcp]>... [--env K=V]... [--var K=V]...
                       [--secret-file <path|->] [--instance <preset>] [--replicas <n>]
                       [--volume <name:mount:sizeGb[:ro]>]... [--project <slug>] [--environment <slug>]
                       [--restart-policy always|onFailure] [--auto-domain] [--credential <ref>]
                       (or: of containers create <name> --file <json|->)
of containers delete <name> [--purge-volumes] [--profile <name>]
of containers restart <name>
of containers rollback <name> --deployment <id>
of containers deployments <name>
of containers logs <name> [--limit <n>] [--level <lvl>] [--q <text>]
of containers builds <name> [--limit <n>]
of containers builds logs <name> <build-id> [--follow]
of containers build-env list|set|delete <name> ...        (values via KEY=VALUE, secrets via --secret on stdin)
of containers source show|connect|disconnect <name> ...   (Git-backed container source)
```

`container` is an alias for `containers`. Containers require a cell reporting the `containers` capability (opt-in install, see [Compatibility](/reference/compatibility/)). Destructive commands ask for confirmation unless `--yes` is given.

Durable Object lifecycle examples:

```sh
of durable-objects list --worker api
of durable-objects rename --worker api --from OldClass --to NewClass
of durable-objects delete --worker api --class OldClass
of durable-objects transfer --worker dest --from-script source --from SourceClass --to DestClass
```

Rename keeps the same storage identity. Delete returns 404 if the class is absent and 409 while an active version still references it. Transfer fails if the destination class exists, the source class already has transfer lineage, or an active version still references the source class.

Flag details for these families vary; run the command with no arguments to see its usage.

## Standalone-mode commands

These commands operate on a local runtime directory (`--root <dir>`) rather than a control plane. They are not needed for a Docker-based OpenFlare installation, which uses the control-plane commands above. Prerequisite for every `--root` command: the directory must already be initialized with `of init --root <dir> --cell <id> --tenant <id>` (or created by `of dev`); pointing a command at an uninitialized directory fails immediately.

| Command | Purpose |
| --- | --- |
| `of init --root <dir> --cell <id> --tenant <id> [--mode capnp\|stub] ...` | Initialize a standalone root. |
| `of serve --root <dir> [--supervise] ...` | Run the standalone control plane and host. |
| `of dev [<worker_dir>] [--env <name>] [--listen <addr>] [--no-watch] [--no-color] [--no-logs] [--stub] ...` | Local development loop with file watching. See [Local development](/guides/local-development/). |
| `of deploy --root <dir> ...`, `of deploy --url <http://host:port> --token-file <path> ...` | Deploy to a standalone root or to a standalone management listener. |
| `of upgrade [of-vX.Y.Z] [--check] [--force]` (alias `of update`) | Self-update the `of` binary from GitHub releases. |
| `of promote`, `of rollback --root`, `of hostnames --root`, `of secret --root`, `of status --root`, `of versions --root`, `of versions prune\|retention\|share`, `of renew`, `of key`, `of health`, `of probe`, `of logs --root`, `of doctor`, `of worker-id`, `of do-key`, `of do-snapshot`, `of do-migrate`, `of do-failover-fence`, `of metrics --root`, `of queue-metrics --root`, `of workflows --root` | Standalone operations and diagnostics. |

`of logs --root <dir> <worker>` supports `--follow`, `--since <dur>`, `--level debug|info|log|warn|error|platform` and `--json`. `of doctor [--root <dir>] [--env <name>] [--json] [--strict]` checks the local runtime setup.

## Related pages

- [Deploy a worker](/guides/deploy-a-worker/)
- [Bindings](/guides/bindings/)
- [Management API](/guides/management-api/)
- [Limits](/reference/limits/)
