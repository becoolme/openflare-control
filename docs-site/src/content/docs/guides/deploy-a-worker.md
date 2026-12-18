---
title: Deploy a worker
description: End-to-end guide to writing a worker, deploying it with the of CLI, the console, the management API, a scoped token or GitHub, managing secrets, vars and domains, checking rollout status, applying D1 migrations, and rolling back.
---

This guide walks through the full lifecycle of a worker on a self-hosted OpenFlare: write it, deploy it, give it configuration and a hostname, ship updates and roll back.

## Prerequisites

- A running OpenFlare ([Quickstart](/getting-started/quickstart/)).
- The `of` CLI installed and logged in ([CLI reference](/reference/cli/#install)).
- The plane admin token (`PLANE_ADMIN_TOKEN`). The quickstart/loopback Docker install generates it into `.env` in the checkout; a one-click install uses `/var/lib/openflare/.env`.

```sh
# quickstart layout, from the checkout that contains .env
export PLANE_ADMIN_TOKEN="$(sed -n 's/^PLANE_ADMIN_TOKEN=//p' .env)"
# one-click install instead:
# export PLANE_ADMIN_TOKEN="$(sudo sed -n 's/^PLANE_ADMIN_TOKEN=//p' /var/lib/openflare/.env)"
printf '%s' "$PLANE_ADMIN_TOKEN" | of login --url http://127.0.0.1:8787 --team acme
of whoami
```

You should see your saved profile, its plane URL, cell and team. Everything below assumes you run the `of` commands from the worker's project directory (the one containing the config file from step 1), so `.` means that directory.

## 1. Write a worker

Create the project directory and put both files below in it. A worker is an ES module with a default export, as on Cloudflare Workers.

```js title="src/index.js"
export default {
  async fetch(request, env) {
    const count = Number((await env.KV.get("hits")) ?? 0) + 1;
    await env.KV.put("hits", String(count));
    return Response.json({ hello: env.GREETING, count });
  },
};
```

Describe it with a wrangler-style configuration file in the project root. `of` selects the first existing configuration in this order: `cloudflare.config.ts`, `cloudflare.config.js`, `wrangler.config.ts`, `wrangler.config.js`, `wrangler.json`, `wrangler.jsonc`, then `wrangler.toml`; the legacy `of.toml` is read only when none of those exist. Static wrangler files are parsed. `cloudflare.config.*` is evaluated by Cloudflare's official loader, and CLI builds with the embedded wrangler-config loader evaluate `wrangler.config.*` in a restricted Node child process. Programmatic config files are code, so use them only from projects you trust. This walkthrough uses static `wrangler.toml`.

```toml title="wrangler.toml"
name = "hello"
main = "src/index.js"
compatibility_date = "2025-01-01"

[vars]
GREETING = "hello from OpenFlare"

[[kv_namespaces]]
binding = "KV"
```

:::note
Resource ids are minted by OpenFlare. In `wrangler.toml`, a KV `id`, an R2 `bucket_name` or a D1 `database_id` is treated as the resource's display name or id that the plane resolves. A KV binding that omits `id`, an R2 binding that omits `bucket_name`, or a D1 binding that omits `database_id` is auto-provisioned at deploy time under a deterministic name derived from the worker and binding, and a missing queue is created under its configured name. An explicitly declared identifier that does not exist is still an error. See [Bindings](/guides/bindings/).
:::

## 2. Create or provision the resources your bindings need

The example omits the KV `id`, so a CLI with deploy-time provisioning creates the namespace automatically on the first deploy and reuses it on later deploys. No separate creation step is needed for that binding.

Use the explicit-resource path when you want to choose the resource, bind one that already holds data, or share it outside this worker/binding pair. Create it first, then change the earlier binding to name it:

```sh
of kv namespace create hello-kv
```

```toml title="wrangler.toml"
[[kv_namespaces]]
binding = "KV"
id = "hello-kv"
```

An explicit identifier that cannot be resolved fails the deploy before anything changes. You can also create resources in the [console](/guides/console/) or through the [management API](/guides/management-api/).

:::note
`of-v0.1.21` and earlier predate deploy-time resource provisioning: those releases require pre-created explicit resources. `of-v0.1.21` and earlier predate the embedded `wrangler.config.*` loader: those releases reject `wrangler.config.*`. On those releases use a static `wrangler.toml`, `wrangler.json` or `wrangler.jsonc` file and the explicit-resource path above. Check your binary with `of --version` and read the CLI release notes for the behavior of newer releases.
:::

## 3. Build and check offline

```sh
of check .
```

`of check` runs configuration normalization, bundling and validation without contacting the plane, and prints a JSON report. Use it as a CI gate. You should see a successful report naming the worker and its bundle; fix anything it flags before deploying.

Bundling is done by `of-bundler`, a helper (built on rolldown) that is embedded in the `of` binary. It bundles `main` and everything it imports into one ES module. `cloudflare:*` and `node:*` imports stay external, dynamic `import()` is split into extra chunks, and files matched by `rules` ship as separate modules. Setting `no_bundle = true` in config turns bundling off and ships the directory contents instead.

## 4. Deploy

```sh
of deploy .
```

By default, `of deploy` prints a concise human summary led by `✓ Deployed <worker>` and the version id; pass `--json` to print the machine-readable JSON summary. For this example the default output looks like:

```text
✓ Deployed hello
  version    of-...
```

The JSON summary contains the `versionId`, `bundleDigest`, `revision` and counts of uploaded secrets, attached hostnames and so on. Either way, a deploy creates an immutable **version**, activates it and publishes a new signed snapshot. Cells pick the snapshot up and the worker starts serving.

### Check the rollout

Publishing is asynchronous: the plane signs a snapshot with a revision number and the cell acknowledges it. The Deployments tab in the [console](/guides/console/#deployments) shows each version's publication and a rollout banner. The status values are:

| Status | Meaning |
| --- | --- |
| `PENDING` | Published, not yet acknowledged. |
| `PARTIAL` | Applied by some but not all targets. |
| `APPLIED` | The cell applied the revision. |
| `SUPERSEDED` | A newer revision replaced it. |

List publications with `GET /api/v1/cells/{cell}/publications` (parameters `limit` 1 to 200, `workerId`, `before`, `includeSystem`). Publications carry a one-hour expiry, and the plane re-signs each cell automatically in the final third of that window (default sweep every 15 minutes, `PLANE_PUBLISH_HEARTBEAT_MS`). Those renewals appear with source `SYSTEM_RENEWAL` and are hidden unless `includeSystem=true`.

Useful flags:

| Flag | Use |
| --- | --- |
| `--dry-run` | Validate and print a summary, send nothing. |
| `--env <name>` | Deploy an `[env.<name>]` block. Required when the config defines environments. |
| `--name <n>` | Override the worker name. |
| `--tag <t>` | Label the version (at most 128 UTF-16 code units). |
| `--var K:V` | Set a string var for this deploy. |
| `--secrets-file <f\|->` | Upload secrets from a dotenv file or stdin. |
| `--profile <p>` | Use a different saved login. |

See the [CLI reference](/reference/cli/#of-deploy) for the full list and the refusal rules.

:::caution
`of deploy` refuses to overwrite an existing worker whose active version uses control-plane features the CLI cannot reproduce (for example a binding type it does not translate, or a cache setting). Manage such workers in the console or through the API.
:::

## 5. Variables and secrets

**Vars** are plain configuration values. Declare them in `[vars]`, or pass `--var KEY:VALUE` (always a string). Typed values from wrangler config (numbers, booleans, objects, arrays) are preserved as typed JSON vars up to 16 KiB each.

If your config declares no `vars`, a deploy keeps the worker's existing vars, so values edited in the console are not wiped. Once your config declares vars, it is authoritative for the whole set.

**Secrets** are write-only values. Declare the name in config (a `secrets` binding) and supply the value in one of two ways.

```sh
# one-off, value on stdin
printf '%s' "$API_KEY" | of secret put --worker hello API_KEY

# at deploy time, from the environment (CI-friendly)
printf 'API_KEY=%s\n' "$API_KEY" | of deploy --secrets-file - .
```

A declared secret with no value (neither in `--secrets-file` nor already stored) fails the deploy. A name cannot be both a var and a secret. List names with `of secret ls --worker hello`; values are never returned.

### Handling secrets in CI

Keep secrets in your CI system's secret store and pass them through the environment, never through command-line arguments (which are visible in process listings) or committed files:

```sh
printf 'API_KEY=%s\nDB_URL=%s\n' "$API_KEY" "$DB_URL" | of deploy --secrets-file - .
```

The `of login` token is the plane admin token; a CI job with it has full control. For narrower access, create a [worker API token](#deploying-with-a-scoped-worker-token) limited to code deployment for one worker.

## 6. Domains

A worker is reachable on a hostname you attach to it.

```sh
of hostnames add --worker hello hello.example.com
of hostnames ls  --worker hello
```

The `ls` output should list `hello.example.com` as a pending custom hostname. It is not routed yet — you still have to publish the DNS record and verify it (next paragraph).

A custom hostname starts as a **pending claim**. The API returns a verification record: a TXT-style name `_openflare.<hostname>` and a token value that expires after 24 hours. Publish that record in DNS, then verify the hostname from the console or with `POST .../hostnames/{hostname}/verify`. Hostnames must be fully-qualified names with at least two labels, no wildcards, and at most 253 characters. International names are accepted as Unicode IDNA and normalized to punycode by the plane. Managed hostnames must sit under the platform's configured base domain, and reserved labels are refused with `OF_HOSTNAME_NOT_ALLOWED`.

You can also declare hostnames in config (`routes = [{ pattern = "hello.example.com", custom_domain = true }]`). On a first deploy they are attached before the version is activated; on later deploys after. A plain (non-`custom_domain`) route pattern must refer to a hostname that is already attached and verified. `of deploy` never deletes a hostname: a custom hostname on the worker that your config does not list makes the deploy fail until you declare it or run `of hostnames rm`.

For DNS and TLS in the Docker installation see [DNS with Cloudflare](/docker/dns-cloudflare/), [TLS certificates](/docker/tls-certificates/) and [Local hostnames](/docker/local-hostnames/).

## 7. Ship updates and roll back

Every deploy is a new version. List them and activate an older one to roll back:

```sh
of versions list --worker hello
of rollback --worker hello <version_id>
```

`of rollback` activates an existing version and publishes the cell; it does not create a new version, and it does not change secrets or hostnames. Versions are attributed to the member or token that created them.

## 8. D1 migrations

Deploys never apply migrations. Apply them explicitly, before or after the deploy that needs them:

```sh
of d1 migrations apply hello-db --config wrangler.toml
```

With no explicit file list, the CLI reads the database's `migrations_dir` (default `migrations`) from your wrangler config, orders files by their numeric prefix, and sends only those not yet in the plane's ledger, so re-running is safe. You can also pass `--file migrations.json` or repeated `--migration name=path`. Limits: 512 migrations per call, 256 KiB each. See [CLI: D1](/reference/cli/#d1).

## Deploying via the API

Without the CLI, you can deploy by sending module source to the plane, which builds the runtime bundle server side. This assumes `$PLANE`, `$CELL` and `$TEAM` are already set as in the [Management API guide](/guides/management-api/) (`$PLANE` is the plane address, `$CELL` your cell id, `$TEAM` your team id), and that the worker `hello` already exists (see step 3, "Create a worker", there):

```sh
curl -sS -X POST \
  -H "Authorization: Bearer $PLANE_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  "$PLANE/api/v1/cells/$CELL/teams/$TEAM/workers/hello/deploy-source" \
  -d '{
    "mainModule": "index.js",
    "modules": [{"name":"index.js","type":"esModule","text":"export default { fetch() { return new Response(\"ok\") } }"}],
    "activate": true,
    "publish": true
  }'
```

The response contains the new `version`, whether it was `created` and `activated`, the cell `revision`, the `bundleDigest` and, for an activated published deploy, a `deploymentState` readiness pointer. `publish: true` requires the plane to have a signing key; otherwise it returns `501`. Poll `deploymentState.path` after a published deploy: `readiness.hostnameReady` becomes true when the cell has applied a publication containing the Worker and an enabled verified route, and `readiness.versionId` shows which version that publication serves. On a redeploy the old version can already satisfy `hostnameReady`, so treat the rollout as converged only when `readiness.versionId` also matches the new version. Create the worker first with `POST /api/v1/cells/{cell}/workers` (body `{teamId, name, ...}`). Full details are in the [Management API guide](/guides/management-api/).

Send `"activate": false, "publish": false` to save a candidate version without changing what is served; activate it later with `POST .../versions/{id}/activate`. To read a version's modules back, call `GET .../versions/{id}/source`.

A cell without the `jsonBindings` capability cannot serve JSON variables, so the console only saves them as candidates there. The plane answers `OF_CELL_CAPABILITY_MISSING` (`409`) when a request needs a capability the cell does not advertise.

### Deploying from the console

In **Workers**, open a worker and press **Deploy** to paste or edit modules, or use the **Files** tab and **Save & deploy** to edit the current modules. See [Console](/guides/console/#workers).

### Deploying with a scoped worker token

For CI, create a per-worker API token with the `code:deploy` scope (see the [console guide](/guides/console/#settings-and-api-tokens)). Such a token can only call the deploy-source endpoint and a few read endpoints for that one worker, and every deploy must send the `baseVersionId` it was built from — so read the current active version first (the `deployment-state` call below; on a first deploy there is none, so send `"baseVersionId": null`):

```sh
curl -sS -X POST \
  -H "Authorization: Bearer $OFW_TOKEN" -H "Content-Type: application/json" \
  "$PLANE/api/v1/cells/$CELL/teams/$TEAM/workers/hello/deploy-source" \
  -d '{"baseVersionId":"<active version id>","modules":[{"name":"index.js","type":"esModule","text":"..."}],"activate":true}'
```

A token deploy preserves the worker's existing configuration (bindings, vars) and rejects any other fields with `403`. If the active version changed since your base, you get `409`; fetch `.../deployment-state` and retry. A revoked or expired token gets `401`. The deploy response's `deploymentState.path` is also the readiness poll for the new publication.

Read the state to find the base:

```sh
curl -sS -H "Authorization: Bearer $OFW_TOKEN" \
  "$PLANE/api/v1/cells/$CELL/teams/$TEAM/workers/hello/deployment-state"
```

On a worker's first deploy there is no active version, so send `"baseVersionId": null`. Create tokens in the console under the worker's Settings tab.

### Triggering a redeploy from CI (deploy hook)

When CI only needs to redeploy what is already configured — the newest known git commit, or the currently active version — mint a **deploy hook** secret URL for the worker (Settings tab, **Deploy hook** card, or `POST .../workers/{name}/deploy-hooks` with the master token) and call it with no credential:

```sh
curl -sS -X POST "$PLANE/api/v1/deploy-hooks/workers/<hookId>/<secret>/trigger?env=prod&build=latest&cache=0"
```

`build=latest` (default) queues a git redeploy or re-activates the active version; `build=current` republishes exactly what is live. `cache=0` bypasses the build cache for builds the call enqueues. Anyone holding the URL can trigger this one worker, so treat it as a secret and revoke it from the same card when done. Full parameter and error reference: [Trigger a redeploy with a deploy hook](/guides/management-api/#trigger-a-redeploy-with-a-deploy-hook).

## Deploying from GitHub

OpenFlare can build and deploy a worker from a GitHub repository on push. See [Git push deploy](/docker/git-push-deploy/). In the console the flow is:

1. **Settings > GitHub installations > Add installation**, then **Find installations**.
2. **Workers > Create worker**, set the source to **GitHub repository**, and choose **Create and queue build**. Alternatively use **Settings > GitHub deployments > Browse repositories**.
3. Add build variables and secrets with **Add build variable**, or later under the worker's **Settings** in the Git build variables section.

Build jobs and their logs are available at `.../git-deploy/jobs`, `.../jobs/{id}/logs` and `.../jobs/{id}/logs/{attempt}/{stage}`.

## Troubleshooting

- `OF_CONFIG_UNSUPPORTED_FIELD`: your config uses a Cloudflare feature OpenFlare does not implement; see [Compatibility](/reference/compatibility/).
- "does not support --preview": `--preview` is not available for control-plane deploys.
- `409` on activation or deploy: the active version changed under you; re-read state and retry.
- Worker slow on first request after idle: idle workers are frozen and wake on demand; see [Compatibility](/reference/compatibility/#behavior-differences).
- More in [Troubleshooting](/operations/troubleshooting/).
