---
title: Compatibility
description: Which Cloudflare Workers APIs and bindings OpenFlare supports, which it does not, which wrangler keys are accepted, and how runtime and REST behavior differs, including cell capabilities and the pinned runtime.
---

OpenFlare runs the real `workerd` runtime (a pinned version) behind signed deployments, so standard Workers code largely runs unchanged. Platform features are re-implemented by OpenFlare, and some are partial.

Terms used below: a **cell** is a runtime host that runs worker processes and applies the plane's signed **desired state** (its configuration snapshot); a **tenant** is one worker's isolated process on a cell; the **edge** is the public entry point (Traefik on your host — there is no global Cloudflare-style edge network).

## Support matrix

| Level | Features |
| --- | --- |
| Drop-in | KV, Cron Triggers, Version metadata |
| Partial | R2, D1, Durable Objects, Queues, Workflows, Cache API, Service bindings, Hyperdrive, Postgres (`pg`), Rate limiting, Static assets, WebSockets, Vars and secrets, Secrets Store, Vectorize, Tail Workers, Analytics Engine, Worker loaders, Unsafe eval, Flagship, Images, `send_email` (outbound only), K2 (produce via worker binding as in Cloudflare; subscriptions/consume via the management API), Browser (not Chromium), Workers AI (chat/embeddings relayed to an operator-configured OpenAI-compatible upstream; vision/audio surfaces fail closed) |
| Experimental | [Containers](/guides/containers/) (digest-pinned images only; the cell must report the `containers` capability — on by default for a new one-click install on a host with gVisor, opt out with `--disable-containers`; manual Compose installs add the containers overlay) |
| Unsupported | AI Search, Pipelines, mTLS certificates, dispatch namespaces, and legacy `wasm_modules`, `text_blobs`, `data_blobs` |

"Partial" means the main use cases work with the documented differences below. Details per binding are in [Bindings](/guides/bindings/). If a deploy fails with `409 OF_CELL_CAPABILITY_MISSING`, your target cell does not advertise the capability that feature needs (see [Cell capabilities](#cell-capabilities) below) — that is an install/cell configuration problem, not a code problem.

Secrets Store is **Partial**, not Unsupported: the binding type, plane routes, CLI commands and console management exist, and shared-secret rotation across workers has been verified. It needs a cell that advertises the `secretsStore` capability. See [Bindings](/guides/bindings/#secrets-store).

### Cell capabilities

Some features depend on what the cell advertises. A request for an unadvertised feature returns `409` with `OF_CELL_CAPABILITY_MISSING`. This table is not exhaustive — binding rendering also gates on feature-specific capabilities such as `ai`, `browser`, `containers` (and its instance/registry-credential variants), `tailConsumers`, `streamingTailConsumers`, `observability`, `cache`, `serviceEntrypoint`, `serviceProps`, `queueDeliveryDelay`, `versionMetadata`, `analyticsEngine`, `unsafeEval` and `workerLoader` where applicable.

| Capability | Gates |
| --- | --- |
| `cachePurge` | Cache purge |
| `secretsStore` | Secrets Store |
| `workflows`, `workflowsCrossWorker`, `workflowsQueueAdmission` | Workflows, cross-worker workflows, and queued admission with queue depth limits |
| `quotas`, `quotasOutboundConnections` | Execution limits, and the outbound connections limit |
| `storagePurge`, `vectorizePurge` | Storage purge and Vectorize purge operations |
| `jsonBindings` | Typed JSON variables served to the worker |
| `ai`, `browser` | Workers AI and Browser Rendering bindings |
| `containers`, `containerInstanceTypes`, `containerMaxInstances`, `containerRegistryCredentials` | Container declarations and their instance/registry options |

### Pinned runtime

`GET /api/v1/worker-compatibility` returns the pinned `workerd` version, the newest accepted `compatibility_date` (`maxDate`), the maximum number of explicit flags per version (`maxFlags`) and the list of supported flags. A version with an invalid date, too many flags, an unsupported flag or conflicting flags is rejected with `OF_COMPATIBILITY_DATE_INVALID`, `OF_COMPATIBILITY_FLAGS_LIMIT`, `OF_COMPATIBILITY_FLAG_UNSUPPORTED` or `COMPAT_FLAG_CONFLICT`. Query the endpoint on your installation for the current values:

```bash
curl -s -H "Authorization: Bearer $PLANE_ADMIN_TOKEN" http://127.0.0.1:8787/api/v1/worker-compatibility
# you should see a JSON object with the workerd version, maxDate, maxFlags and the supported-flag list
```

## Wrangler configuration

`of` selects the first existing configuration in this order: `cloudflare.config.ts`, `cloudflare.config.js`, `wrangler.config.ts`, `wrangler.config.js`, `wrangler.json`, `wrangler.jsonc`, then `wrangler.toml`; the legacy `of.toml` is read only when none of those exist. Static wrangler files are parsed. `cloudflare.config.ts`/`.js` is evaluated by Cloudflare's official loader, and `wrangler.config.ts`/`.js` is evaluated in a restricted Node child process (default-export object or async function, erasable TypeScript syntax only). A KV binding that omits `id`, an R2 binding that omits `bucket_name`, or a D1 binding that omits `database_id` is auto-provisioned at deploy time under a deterministic name derived from the worker and binding, and a missing queue is created under its configured name. An explicitly declared identifier that does not exist is still an error.

:::note
`of-v0.1.21` and earlier predate deploy-time resource provisioning: those releases require pre-created explicit resources. `of-v0.1.21` and earlier predate the embedded `wrangler.config.*` loader: those releases reject `wrangler.config.*`. Check your binary with `of --version` and read the CLI release notes for the behavior of newer releases.
:::

Supported keys include `name`, `main`, `compatibility_date`, `compatibility_flags`, `vars`, `kv_namespaces`, `d1_databases`, `hyperdrive`, `ratelimits`, `r2_buckets`, `services`, `worker_loaders`, `analytics_engine_datasets`, `pg`, `ai`, `k2`, `queues`, `observability`, `flagship`, `images`, `send_email`, `secrets_store_secrets`, `version_metadata`, `browser`, `durable_objects`, `migrations`, `triggers.crons`, `route`/`routes`, `assets`, `workflows`, `tail_consumers`, `streaming_tail_consumers`, `limits` (`cpu_ms` and `subrequests` only), `env`, `rules`, `base_dir`, `find_additional_modules`, `keep_names`, `jsx_factory`/`jsx_fragment`, `dev`, `no_bundle`, `minify`, `define`, and `unsafe` (`unsafe_eval` only).

Accepted and ignored: `account_id`, `workers_dev`, `send_metrics`, `keep_vars`, `build`, `alias`, `tsconfig`, `preserve_file_names`, `upload_source_maps`, `cwd`, `config`, `placement`.

Rejected with `OF_CONFIG_UNSUPPORTED_FIELD`: `ai_search`, `ai_search_namespaces`, `mtls_certificates`, `pipelines`, `dispatch_namespaces`, `wasm_modules`, `text_blobs`, `data_blobs`, `logpush`, `site`, `node_compat`, and wildcard `custom_domain` routes. `[[containers]]` is accepted only in the subset described in [Containers](/guides/containers/#worker-configuration).

## Behavior differences

### Resources and ids

Resource ids are minted by the server. Values like `database_id` or `bucket_name` in config are used to look up resources you created.

### Scale to zero

Idle workers are frozen and the first request pays a wake-up cost. Durable Object and Workflow tenants never freeze.

### No edge network

There is no global edge network, no Smart Placement and no edge cache tier (`cacheTtl`). Service bindings and `script_name` targets are single-tenant.

### `request.cf`

Only a whitelist is populated: `country`, `colo`, `httpProtocol`, `asn`, `asOrganization`, `city`, `continent`, `region`, `regionCode`, `metroCode`, `postalCode`, `timezone`, `latitude`, `longitude`, `isEUCountry`. `botManagement` and `tls*` fields are absent.

### WebSockets

HTTP/1.1 upgrades only; 300 s idle timeout, 4 h maximum; hibernation is not emulated.

### Cache API

Per host, in memory, non-persistent. `ignoreMethod`, `ignoreSearch`, `ignoreVary` and `cacheName` are not implemented.

### Rate limiting

A fixed window per process.

### R2

`jurisdiction` and `storage_class` are rejected in worker config. `onlyIf` depends on the storage backend. SSE-C works on the S3 backend only. Buckets can be stored locally or proxied to Cloudflare R2 or Amazon S3; see [R2 storage backends](/guides/r2-storage/). Plane object operations cover list, head, get, put and delete only.

### REST API shape

The management API lives under `/api/v1`, not Cloudflare's API paths. Data operations for KV, R2 and D1 are asynchronous: the plane returns `202` with an `opId`, and you read the result with `GET /api/v1/cells/{cell}/ops/{opId}`. See [Management API](/guides/management-api/).

### Secrets Store

A read-only handle in the worker. Partial; see above.

### D1

Migrations are applied explicitly (`of d1 migrations apply`), never by deploy. `migrations_table` is not supported. Time travel is not an online API or console feature; it is available online through `of d1 time-travel` and as an offline restore tool against the runtime.

### Vars

Control-plane deploys preserve typed JSON vars (up to 16 KiB per key) when the cell has `jsonBindings`. In standalone mode non-string vars arrive JSON-encoded.

### Static assets

Four `html_handling` modes. Limits differ from Cloudflare; see [Limits](/reference/limits/).

### Other

Worker loaders allow 32 live workers each. Tail consumers (at most 16, same tenant) are best effort. Analytics Engine writes Parquet files per tenant and has no hosted SQL endpoint. Queue messages are at most 128 KiB.


## Related

[Bindings](/guides/bindings/), [Limits](/reference/limits/), [CLI reference](/reference/cli/).
