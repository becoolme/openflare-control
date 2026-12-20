---
title: Bindings and platform features
description: How to configure and create KV, D1, R2, Durable Objects, Hyperdrive, cache, static assets, Secrets Store, Analytics Engine, Queues, Cron and Workflows on a self-hosted OpenFlare, with limits and caveats.
---

A **binding** gives a worker access to a platform resource (KV, D1, R2, …) through its `env` object — the second argument to `fetch(request, env)`. (A **cell** is one self-hosted runtime node that runs workers.) In OpenFlare you declare a binding in your wrangler-style config, create the underlying resource through the console, the `of` CLI or the [management API](/guides/management-api/), and `of deploy` resolves each binding name to the platform resource. The `of`/`of deploy` commands below assume you are signed in with a saved profile — see [Deploy a worker](/guides/deploy-a-worker/#prerequisites).

:::note
Resource ids are minted by the platform. An explicit `id`, `database_id` or `bucket_name` in your config is used to look up the resource that you created. A KV binding that omits `id`, an R2 binding that omits `bucket_name`, or a D1 binding that omits `database_id` is auto-provisioned at deploy time under a deterministic name derived from the worker and binding, and a missing queue is created under its configured name. An explicitly declared identifier that does not exist is still an error.

`of-v0.1.21` and earlier predate deploy-time resource provisioning: those releases require pre-created explicit resources. On those releases create the resources first and reference them explicitly.
:::

A worker may have at most 64 bindings. Binding names must be unique across vars, secrets, bindings, version metadata and workflows.

## Variables, JSON variables and secrets

Variables and secrets are exposed on `env` but are not resource bindings; they share the namespace of binding names.

| Kind | Where to set it | Notes |
| --- | --- | --- |
| Variable (string) | `[vars]`, `of deploy --var K:V`, console Variables tab, `PUT .../vars/{key}` | Key matches `^[A-Za-z_][A-Za-z0-9_]{0,127}$` in the console. |
| JSON variable | `[vars]` with a typed value, console JSON variables editor, `.../json-vars` | Up to 16 KiB per key. Scoped to a version. Requires the cell `jsonBindings` capability. |
| Secret | `of secret put`, `--secrets-file`, console Secrets section, `PUT .../secrets/{key}` | Write-only. Encrypted with AES-256-GCM under `PLANE_SECRETS_KEY`. |

If a cell does not advertise `jsonBindings`, the console only lets you save JSON variables as a candidate version (it shows "This cell supports saving JSON variables as a candidate only."). Writes through the vars and secrets routes publish immediately and return a revision; see [Console](/guides/console/#variables-and-secrets).

## Workers KV

- **Config:** `[[kv_namespaces]]` with `binding` and `id`.
- **Create:** `of kv namespace create <title>`, the console resources area, or the API.
- **Data operations:** `of kv key list|get|put|delete`, `of kv bulk put|delete`.
- **Limits:** control-plane values up to 1 MiB; `expirationTtl` at least 60 s and `expiration` at least 60 s in the future, not combined with each other; bulk 1-1000 items, 8 MiB total, not atomic.

Together that looks like this — create the namespace first, then reference its title as the `id`:

```toml
[[kv_namespaces]]
binding = "KV"
id = "hello-kv"
```

```sh
of kv namespace create hello-kv
of deploy .
```

You should see the namespace created, and then a successful deploy; the worker can now call `env.KV.get("hits")`.

KV is the closest to drop-in compatibility with Cloudflare.

## D1

- **Config:** `[[d1_databases]]` with `binding`, `database_name`/`database_id`, and optionally `migrations_dir` and `migrations_pattern`.
- **Create:** `of d1 create <name>`, the console, or the API.
- **Operate:** `of d1 query`, `of d1 migrations list|status|apply|create`, `of d1 stats|info|promote|promotions`, `of d1 time-travel`.
- **Migrations** are never applied by a deploy; run `of d1 migrations apply`.
- **Caveats:** `migrations_table` is not supported. Deleting a database is refused while a version references it. The D1 page has a Time Travel tab for time-travel restores; follower restore remains a CLI/API-only operation.

## R2

- **Config:** `[[r2_buckets]]` with `binding` and `bucket_name`.
- **Create:** `of r2 bucket create <name>`, the console, or the API.
- **Operate:** `of r2 object list|head|get|put|delete`.
- **Caveats:** `jurisdiction` and `storage_class` are rejected. Conditional requests (`onlyIf`) depend on the storage backend. Control-plane object operations are small (4 MiB object cap at the cell, with a 6 MiB JSON envelope limit on the ops route); use the binding from a worker for larger objects.

### Storage backends

A bucket is stored either on the cell's local storage or proxied to Cloudflare R2 or Amazon S3. Pick the backend when you create the bucket. See [R2 storage backends](/guides/r2-storage/) for the fields, connection test, credential rotation and detach flow.

In the console, the R2 page is under **Storage & Databases > R2 Object Storage**. A worker's Bindings tab links an R2 binding to the bucket's object browser.

## Durable Objects

- **Config:** `[durable_objects]` bindings and `[[migrations]]` declaring classes.
- **Lifecycle:** `of durable-objects list|transfer|rename|delete|stats|instances`. These are explicit commands that deploy never replays.
- **Rules:** deleting a class returns `409` while an active version references it. Transfer fails if the destination class exists or the source has transfer lineage. `transferred_classes` in migrations is rejected.
- **Caveats:** DO tenants never freeze (no scale to zero) and do not hibernate.

## Hyperdrive

- **Config:** `[[hyperdrive]]` with `binding` and `id`; OpenFlare adds a `database_tenant` extension.
- **Create:** `of hyperdrive create` with a credential-less `postgres://host[:port]/db` origin; the password is read from stdin only.
- **Caveat:** deletion is refused while a version references it. Hyperdrive is a partial implementation.

Concretely (the password is prompted from stdin, never put it in the origin URL or on the command line):

```sh
printf '%s' "$DB_PASSWORD" | of hyperdrive create my-pg --origin postgres://db.internal:5432/app --user app
```

You should see the configuration created; reference its id in `[[hyperdrive]]` as usual.

## Workers Cache and purge

- **Cache API:** per host, in memory and not persistent. `ignoreMethod`, `ignoreSearch`, `ignoreVary` and `cacheName` are not implemented. There is no edge `cacheTtl` tier.
- **Purge:** `POST /api/v1/cells/{cell}/teams/{team}/cache/purge` with exactly one of `workerName`, `tags` (1-1000), `pathPrefix` (starts with `/`) or `all: true`. List recent purges with `GET .../cache/purges`. It needs a cell with the `cachePurge` capability (otherwise `409`) and entries are pod-local. Purge operations expire after one hour.

## Static assets

- **Config:** `[assets]` with `directory` and `binding`, plus `html_handling` (four modes) and routing options.
- **Deploy:** `of deploy` uploads files by digest and a manifest, then references them from the version.
- **Limits:** 20,000 files, 25 MiB per file, 512 MiB total at runtime; through the plane 8192 files, 8 MiB per object, 512 MiB team quota. See [Limits](/reference/limits/).

## Secrets Store

Status: **Partial**. Secrets Store is implemented (a `SECRETS_STORE` binding type, plane routes, CLI commands and a console page), but it is not a full copy of Cloudflare's product.

- **Config:** `[[secrets_store_secrets]]`.
- **Manage:** `of secrets-store list|put|delete|publish` (values on stdin).
- **API:** `PUT` and `DELETE` on `.../secrets-store/{storeId}/{secretName}`, `GET .../secrets-store` to list secrets, and `GET .../{secretName}/references` to see which workers use a secret. There is no single-secret GET. Updates use `If-Match` and `If-None-Match` entity tags; a stale tag returns `412`.
- **Cell requirement:** the cell must advertise the `secretsStore` capability, otherwise the plane refuses with `OF_CELL_CAPABILITY_MISSING` (`409`).
- **Console:** secret references appear on the Binding resources page.

## Analytics Engine

- **Config:** `[[analytics_engine_datasets]]`.
- **Behavior:** data points are written as Parquet per tenant. There is no hosted SQL API; query with `of analytics query <dataset>` or external tools such as DuckDB.

## Queues

- **Config:** `[[queues.producers]]` and consumers.
- **Manage:** `of queues list|create|update|send|stats|delete`. Messages are UTF-8, 1 byte to 128 KiB.

## Cron Triggers

- **Config:** `[triggers] crons = ["*/5 * * * *"]`. Cron is listed as drop-in compatible.

## Workflows

- **Config:** `[[workflows]]`; `of deploy` upserts declarations.
- **Manage:** `of workflows list|upsert|delete|stats|instances`, `of wfop`.
- **Limits:** `limits.steps` at most 100,000. `admission_mode = "queue"` (default `reject`) queues instances over `concurrency_limit` up to `queue_depth_limit` (1–100,000; default 10,000); queue-full creates fail with `workflow.queue_full`. Cells must report `workflowsQueueAdmission` for either admission field. Workflow tenants never freeze.

## Other bindings

Vectorize, Secrets Store and Flagship resources are managed from the console's **Binding resources** page as well as the CLI and API.

Service bindings (with `entrypoint` and `props`), worker loaders, version metadata, rate limiting (per-process fixed window), Vectorize, Flagship, Images, outbound `send_email`, Browser, PG (Postgres), AI and Tail Workers exist in partial form. See [Compatibility](/reference/compatibility/) for the matrix, including features that are not supported.

## K2

Streams are created with `of k2 create <stream>`. Workers produce through the `k2` binding (`env.STREAM.send(records)`), exactly as on Cloudflare. Consumption is subscription-based through the management API. **Unreleased CLI:** the corresponding convenience commands below are merged on OpenFlare main but are not in `of-v0.1.21` (which only has `of k2 list|create|get|delete`):

```sh
of k2 subscribe orders ingest --start-at earliest
of k2 subscriptions orders
of k2 consume orders <subscription-id> --worker consumer-1 --max-records 100
of k2 ack orders <subscription-id> <batch-id>
```

`consume` leases a batch to `--worker` for five minutes (at-least-once: `nack` or lease expiry redelivers with a new batch id). Use `of k2 nack …` to release a batch early and `of k2 extend … --worker <id>` to renew a lease. `of k2 config <stream>` reads retention; `of k2 configure <stream> --retention-seconds <n>` sets it (1 hour to 30 days). Record content in consume responses is base64, matching Cloudflare. Until those commands appear in a numbered `of` release, use the equivalent `POST|GET|DELETE .../k2/streams/{id}/subscriptions…` and `.../batches/{batchId}/ack|nack|extend` operations in the [Management API](/guides/management-api/#trigger-a-redeploy-with-a-deploy-hook).

## Next steps

- [Deploy a worker](/guides/deploy-a-worker/) — put these bindings to work in a real deploy.
- [R2 storage backends](/guides/r2-storage/) — choose where R2 objects actually live.
- [Console](/guides/console/) — manage the same resources from the web UI.
