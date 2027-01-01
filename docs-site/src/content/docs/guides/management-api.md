---
title: Management API
description: A practical guide to the OpenFlare plane management API, with authentication, conventions, errors, a route reference by area, and worked curl examples.
---

The **plane** (the control-plane API server) exposes a JSON HTTP API under `/api/v1`. The console and the `of` CLI both use it. This guide covers the conventions and the routes you are most likely to script. A **cell** is one runtime node the plane manages, and a **team** owns the workers on it; most routes name both, as in `/cells/{cell}/teams/{team}/…`.

The examples assume:

```sh
export PLANE=http://127.0.0.1:8787   # plane address (loopback by default)
export TOKEN=...                     # PLANE_ADMIN_TOKEN
export CELL=default TEAM=acme
AUTH="Authorization: Bearer $TOKEN"
```

:::note
Replace `default` with your cell id; `GET /api/v1/cells` lists them.
:::

## Authentication

| Caller | Credential |
| --- | --- |
| Administrator | `Authorization: Bearer <PLANE_ADMIN_TOKEN>` |
| Team member | A member credential (`ofm_...`) as a bearer token; roles are `viewer` and `deployer` |
| Worker automation | A worker API token (`ofw_...`) with scopes `logs:read`, `metrics:read`, `code:deploy` |

Worker tokens can call only a few routes for their own worker: logs (including `/api/v1/observability/*` reads), metrics and usage series reads, `deployment-state`, `deploy-source`, and the authenticated deploy-hook trigger (`POST .../workers/{name}/deploy-hook`). Anything else returns `403`; an invalid token returns `401`.

The console serves the API behind session sign-in (HTTP Basic auth is a deprecated legacy mode, enabled only with `CONSOLE_LEGACY_BASIC_AUTH=true`) and a proxy; mutating requests from the console need the header `X-OpenFlare-Console-Request: 1`. Scripts should talk to the plane directly with a bearer token, and the plane should be reachable only from trusted networks ([Security](/operations/security/)).

## Conventions

- Responses are `Cache-Control: no-store`.
- Success: `{"data": ...}`.
- Error: `{"data": null, "error": {"code": "...", "message": "..."}}`.
- JSON request bodies are limited to 1 MiB (code-source requests have a larger limit); bundle uploads to `PLANE_MAX_BUNDLE_BYTES` (default 128 MiB).
- A worker is identified by `team:name`. Worker routes live under `/api/v1/cells/{cell}/teams/{team}/workers/{name}/...`.

| Status | Meaning |
| --- | --- |
| 400 | Malformed request |
| 401 | Missing or invalid credential |
| 403 | Authenticated but not allowed |
| 404 | Not found |
| 409 | Conflict (for example the active version changed, or a resource is referenced) |
| 413 | Body too large |
| 422 | Validation failed |
| 500 | Server error |
| 501 | Not available (for example publishing without a signing key) |

## Resource overview

All paths are under `/api/v1`. `{w}` stands for `/cells/{cell}/teams/{team}/workers/{name}`.

| Area | Routes |
| --- | --- |
| Cells | `GET/POST /cells`, `GET /cells/{id}`, `POST /cells/{id}/token`, `GET /cells/{id}/render-inputs`, `DELETE /cells/{id}` |
| Identity | `GET /identity`, `GET /identity/workers` |
| Teams and members | `GET/POST /members`, `POST /members/{login}/rotate`, `DELETE /members/{login}`, `PUT/DELETE /teams/{teamId}/members/{login}` |
| Workers | `POST /cells/{cell}/workers`, `{w}`, `{w}/dependencies`, `PATCH /workers/{workerId}/labels` |
| Versions | `{w}/deploy`, `{w}/deploy-source`, `{w}/versions/{id}/activate`, `{w}/versions/{id}/source`, `{w}/deployment-state` |
| Deploy hooks | `{w}/deploy-hook` (authenticated trigger), `{w}/deploy-hooks` (secret-token management), `POST /deploy-hooks/workers/{hookId}/{secret}/trigger`; container equivalents under `/cells/{cell}/teams/{team}/containers/{name}/…` and `/deploy-hooks/containers/{hookId}/{secret}/trigger` — see [Trigger a redeploy with a deploy hook](#trigger-a-redeploy-with-a-deploy-hook) |
| Config | `{w}/vars[/{key}]`, `{w}/secrets[/{key}]`, `{w}/json-vars`, `{w}/environment`, `GET /worker-compatibility` |
| Hostnames | `{w}/hostnames`, `{w}/hostnames/{hostname}/verify`, `{w}/default-hostname` |
| API tokens | `{w}/api-tokens` |
| Static assets | Upload routes for objects and manifests, per worker |
| Publishing | `POST /cells/{cell}/publish`, `GET /cells/{cell}/publications` |
| Operations | `GET /cells/{cell}/ops/{opId}?waitMs=`, `d1-ops`, `cell-ops` |
| Usage and limits | `{w}/usage/series`, `{w}/metrics`, `{w}/limits`, `GET /teams/{teamId}/usage?month=YYYY-MM` |
| Cache | `POST /cells/{cell}/teams/{team}/cache/purge`, `GET .../cache/purges` |
| Secrets Store | `GET /cells/{cell}/teams/{team}/secrets-store`, `PUT/DELETE .../secrets-store/{storeId}/{secretName}`, `.../{secretName}/references` |
| R2 | `GET/POST /cells/{cell}/r2/buckets`, `POST /cells/{cell}/r2/backend-tests`, `POST .../r2/buckets/{name}/probe`, `DELETE .../r2/buckets/{name}`, `.../r2/buckets/{name}/ops` |

Resources such as KV, D1, queues and Hyperdrive have their own team-scoped routes; the CLI (`of kv`, `of d1`, and others) is the most convenient client for them. KV and R2 data operations, D1 queries, queue sends, workflow operations and cache purges are asynchronous: the plane returns `202` with an `opId`, a `channel`, and a relative `statusUrl` (for example `/api/v1/cells/$CELL/ops/<opId>`). Poll that URL — `GET $PLANE<statusUrl>?waitMs=10000`, with the same credentials — for the terminal result, instead of constructing the ops path yourself. See [Follow an asynchronous operation](#12-follow-an-asynchronous-operation).

### Capabilities

Some routes need the cell to advertise a capability and otherwise return `409` with `OF_CELL_CAPABILITY_MISSING` (cache purge returns `409` when `cachePurge` is missing). Capabilities include, for example, `cachePurge`, `secretsStore`, `workflows`, `workflowsCrossWorker`, `quotas`, `quotasOutboundConnections`, `storagePurge`, `vectorizePurge` and `jsonBindings`; this list is not exhaustive — a cell reports the full set in its capability inventory.

### Publishing

`POST /cells/{cell}/publish` takes an optional `{cause, workerId, versionId}` and returns `201 {revision}`. It returns `501` when the plane has no signing key. Publications have a one-hour expiry and are renewed automatically; `GET /cells/{cell}/publications` lists them (`limit` 1 to 200, `workerId`, `before`, `includeSystem=true` to include `SYSTEM_RENEWAL` rows). Acknowledgement statuses are `PENDING`, `PARTIAL`, `APPLIED` and `SUPERSEDED`.

### Version body

`deploy` and `deploy-source` accept version fields such as `bundleSha256`, `bundleBytes`, `mainModule`, `modules`, `compatibilityDate`, `compatibilityFlags`, `crons`, `quotas`, `vars`, `bindings`, `queueConsumers`, `tailConsumers`, `streamingTailConsumers`, `versionMetadata`, `observability`, `cache`, `exportedClassNames`, `durableObjectClasses`, `assetsRouting` and `assetsRunWorkerFirst`. Errors you may see include `OF_BUNDLE_NOT_UPLOADED` and `OF_BUNDLE_SIZE_MISMATCH` (`409`), `OF_COMPATIBILITY_DATE_INVALID`, `OF_COMPATIBILITY_FLAGS_LIMIT`, `OF_COMPATIBILITY_FLAG_UNSUPPORTED` and `COMPAT_FLAG_CONFLICT`. `GET /worker-compatibility` returns the pinned runtime's `workerdVersion`, `maxDate`, `maxFlags`, `flags` and `conflicts`.

Version rows distinguish the user-visible `versionId` from the immutable `rowId` UUID (`id` remains as a legacy alias of `rowId`). Worker detail and version-list responses mark the serving row with `isActive` (false while the worker itself is suspended or deleted); activation accepts either identifier and always returns the canonical `versionId`.

### Variables

`PUT {w}/vars/{key}` and `{w}/secrets/{key}` take `{value}` and publish; `DELETE` on the same paths takes no body. For bulk imports, `PUT {w}/vars` and `PUT {w}/secrets` take `{entries: [{key, value}]}` (at most 128 entries, no duplicate keys) and apply the whole batch in one transaction with a single publication, or none when an entry is invalid or conflicts; standalone containers expose the same batch shape under their own paths. `POST {w}/json-vars` takes `baseVersionId` (either identifier form), `jsonVars` and `activate`; each key is at most 16 KiB and the cell needs `jsonBindings`. A string value submitted to `json-vars` is rejected with a message naming `PUT {w}/vars/{key}` as the endpoint for text values. `PUT {w}/default-hostname` takes `{hostname, enabled}`.

### Usage and limits

- `GET {w}/usage/series?metric=latency&windowMs=` returns points with `count`, `sampledAtMs`, `meanMs`, `p50Ms`, `p99Ms` and `largestBoundMs`, at intervals of 1 minute, 1 hour or 1 day for the 1 hour, 24 hour and 7 day windows.
- `GET {w}/limits` covers CPU, memory, subrequests and outbound connections (the last needs `quotasOutboundConnections`).
- `GET /teams/{teamId}/usage?month=YYYY-MM` reports `requests`, `cpuMs` and `currentWorkers`, each as `{used, limit, status}` against the team's `requestsMonth`/`cpuMsMonth`/`workersMax` thresholds, with status `below`, `near` (80 percent or more), `at_limit` or `over`.
- Resource stats routes (D1, queues, Durable Objects, workflows, R2) accept `?history=1h|24h|7d`.

### R2 buckets and backends

`POST /cells/{cell}/r2/buckets` takes `{teamId, bucketName, backend?}`; omit `backend` for local storage. See [R2 storage backends](/guides/r2-storage/).

### Secrets Store

`PUT .../secrets-store/{storeId}/{secretName}` creates or rotates a secret. A stale `If-Match` or a conflicting `If-None-Match` returns `412`. The cell needs the `secretsStore` capability.

## Worked examples

### 1. List cells

```sh
curl -sS -H "$AUTH" $PLANE/api/v1/cells
```

You should see `{"data":{"cells":[…]}}` — pick your cell's `cellId` from this list and use it as `$CELL` below (for example, `default`).

### 2. Check who you are

```sh
curl -sS -H "$AUTH" $PLANE/api/v1/identity
# {"data":{"login":"admin"}}
```

### 3. Create a worker

```sh
curl -sS -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  $PLANE/api/v1/cells/$CELL/workers \
  -d '{"teamId":"'$TEAM'","name":"hello","compatibilityDate":"2025-01-01"}'
```

The body is strict (unknown fields are rejected). Unlike worker-scoped routes, the team is in the body as `teamId`. Optional fields include `entrypoint`, `template` (`hello`, `json-api`, `redirect`, `cron`, `durable-object`, `container`, `kv-d1`, `analytics-engine`, `r2`, `workflow`, `queue` — every template requires a client-generated `creationKey` UUID used for create idempotency) and `git`. A worker id that already exists in another cell returns `409`. A template create leaves the worker at status `PENDING_TEMPLATE`; its `pendingTemplate.deploy` object is the exact template-deployment call required to finish it.

### 4. Deploy module source

```sh
curl -sS -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  $PLANE/api/v1/cells/$CELL/teams/$TEAM/workers/hello/deploy-source \
  -d '{"mainModule":"index.js","modules":[{"name":"index.js","type":"esModule","text":"export default { fetch: () => new Response(\"hi\") }"}],"activate":true,"publish":true}'
```

Returns `{version, created, activated, revision, bundleDigest, deploymentState}` with status `201` if a version was created. When `deploymentState` is present, poll its `path`; `readiness.hostnameReady` becomes true after the cell applies a publication containing the Worker and an enabled verified route. `readiness.versionId` identifies the served version and `readiness.routeCount` distinguishes a Worker with no ingress route from one still converging. On a redeploy, wait for both `hostnameReady` and a `versionId` match with the new version: the old version can already be ready.

### 5. Activate (roll back to) a version

```sh
curl -sS -X POST -H "$AUTH" \
  $PLANE/api/v1/cells/$CELL/teams/$TEAM/workers/hello/versions/$VERSION/activate
# {"data":{"workerId":"acme:hello","versionId":"...","activated":true,"revision":13,"deploymentState":{"revision":13,"path":"/api/v1/cells/<cell>/teams/<team>/workers/hello/deployment-state?revision=13"}}}
```

### 6. Claim a hostname

```sh
curl -sS -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  $PLANE/api/v1/cells/$CELL/teams/$TEAM/workers/hello/hostnames \
  -d '{"hostname":"hello.example.com"}'
```

Returns `201` with the pending claim and a `verification` object (`name: _openflare.<hostname>`, `value`, `expiresAt` 24 hours out). After publishing the DNS record:

```sh
curl -sS -X POST -H "$AUTH" \
  $PLANE/api/v1/cells/$CELL/teams/$TEAM/workers/hello/hostnames/hello.example.com/verify
```

### 7. Create a scoped worker token

```sh
curl -sS -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  $PLANE/api/v1/cells/$CELL/teams/$TEAM/workers/hello/api-tokens \
  -d '{"label":"ci","scopes":["code:deploy","logs:read"],"expiresAt":"2027-01-01T00:00:00Z"}'
```

Returns `201 {token, record}`. The token value is shown only once. Revoke with `DELETE .../api-tokens/{tokenId}`.

### 8. Deploy with a worker token

First read the active version to use as `$ACTIVE` (`GET .../workers/hello/deployment-state` with the token; on a first deploy there is none, so send `"baseVersionId": null` instead):

```sh
curl -sS -X POST -H "Authorization: Bearer $OFW_TOKEN" -H 'Content-Type: application/json' \
  $PLANE/api/v1/cells/$CELL/teams/$TEAM/workers/hello/deploy-source \
  -d '{"baseVersionId":"'$ACTIVE'","modules":[{"name":"index.js","type":"esModule","text":"..."}],"activate":true}'
```

Only `baseVersionId`, `mainModule`, `modules`, `changeNote`, `activate` and `publish` are accepted from a token or member; other fields return `403`. A stale `baseVersionId` returns `409`.

### Trigger a redeploy with a deploy hook

A deploy hook redeploys an already-configured Worker or app with one request — no code or image upload. Parameters travel in the query string of each request, so the same hook can be driven differently per call:

| Parameter | Values | Meaning |
| --- | --- | --- |
| `env` | environment slug | Selects the project environment when the same Worker name exists in several (missing `env` with several candidates is `409 OF_DEPLOY_HOOK_ENV_REQUIRED`; a non-matching `env` is `409 OF_DEPLOY_HOOK_ENV_MISMATCH`). For apps, whose names are unique per team and cell, `env` is a guard: a mismatch is the same 409. |
| `build` | `latest` (default), `current` | `latest` redeploys the newest available source: the newest commit already known for a git binding (the branch head is not fetched again), a rebuild of an app's last build context, a re-resolution of a direct image reference, or re-activation of the active Worker version. `current` redeploys exactly what is active now, without fetching or building anything new. |
| `cache` | `1`/`true` (default), `0`/`false` | `0` records an image-build cache policy of `off` for any build the hook enqueues, instead of the default per-project policy. It has no effect when no build runs. |

Unknown or repeated parameters are `400 OF_DEPLOY_HOOK_PARAM_INVALID`, naming the key. There are two ways to call a hook, sharing the same execution:

**Secret URL (Cloudflare-style, no other credential).** Mint a token per target with the master token — the response carries the plaintext secret exactly once (only its SHA-256 hash is stored), and the returned `path` is ready to call:

```sh
curl -sS -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  $PLANE/api/v1/cells/$CELL/teams/$TEAM/workers/hello/deploy-hooks \
  -d '{"label":"ci"}'
# {"data":{"hook":{...},"secret":"dhk_...","path":"/api/v1/deploy-hooks/workers/dh_.../dhk_.../trigger"}}

# From CI — no Authorization header needed; the URL is the credential:
curl -sS -X POST "$PLANE<path-from-the-response>?env=prod&build=latest&cache=0"
```

List tokens with `GET .../deploy-hooks` (metadata only — never the secret) and revoke with `DELETE .../deploy-hooks/{hookId}`; revocation kills the URL immediately. Unknown, wrong, and revoked secrets all return the same `401 OF_DEPLOY_HOOK_INVALID`. Triggers are rate-limited per hook (30 per minute, then `429 OF_DEPLOY_HOOK_RATE_LIMITED`) and audited under the `deploy_hook` actor. Treat the URL like a password: anyone holding it can redeploy that one target.

**Authenticated alias.** The same trigger under the target's own path, for management-API callers and the console's in-page button:

```sh
curl -sS -X POST -H "$AUTH" \
  "$PLANE/api/v1/cells/$CELL/teams/$TEAM/workers/hello/deploy-hook?build=latest&cache=0"
curl -sS -X POST -H "$AUTH" \
  "$PLANE/api/v1/cells/$CELL/teams/$TEAM/containers/my-app/deploy-hook?build=current"
```

Use a scoped API key (`workers:write` / `containers:write`), a Worker token with `code:deploy` (bound to its own Worker), or a session. Token management stays master-token-only even for scoped keys. Responses echo the normalized `hook: {env, build, cache}` plus the `action` taken (`git-redeploy`, `rebuild`, `image-redeploy`, `redeploy-current`, `reactivate`) and whether a build was enqueued (`built`); image-build enqueues return `202`, immediate deployments/jobs `201`. Other errors you may see: `409 OF_DEPLOY_HOOK_NO_ACTIVE_VERSION` (nothing deployed yet), `409 OF_DEPLOY_HOOK_CONTEXT_EXPIRED` (an app's last build context is gone — upload again or deploy via the deployments API), and the usual git-binding errors (`OF_GIT_BINDING_DISABLED`, `OF_GIT_REDEPLOY_COMMIT_UNKNOWN`) on git-bound targets. Both settings pages also offer the card directly: open the Worker or app **Settings** tab, choose env/build/cache, copy the URL or curl, or press **Trigger deploy**.

### Consume K2 records

K2 streams produce through the worker binding; consumption is subscription-based over this API (reads need `k2:read`, lease operations need `k2:write`). Create a subscription, lease a batch, then ack/nack/extend it:

```sh
curl -sS -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  $PLANE/api/v1/cells/$CELL/k2/streams/<stream-id>/subscriptions \
  -d '{"name":"ingest","startAt":"earliest"}'

curl -sS -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  $PLANE/api/v1/cells/$CELL/k2/streams/<stream-id>/subscriptions/<subscription-id>/consume \
  -d '{"workerId":"consumer-1","maxRecords":100}'
# {"data":{"batchId":"...","leasedUntilMs":...,"records":[{"seq":1,"timestampMs":...,"content":"<base64>","headers":{}}]}}

curl -sS -X POST -H "$AUTH" \
  $PLANE/api/v1/cells/$CELL/k2/streams/<stream-id>/subscriptions/<subscription-id>/batches/<batch-id>/ack
```

A lease lasts five minutes per `workerId`; re-consuming as the holder replays the same batch. `nack` releases it for redelivery, `extend` (holder only) renews it, and ack is idempotent. Handlers wait briefly server-side (`?waitMs=0..10000`) and otherwise return `202 {opId, statusUrl}` like other cell ops. Retention is read with `GET .../k2/streams/{id}/config` and set with `PUT .../config {"retentionSeconds":3600..2592000}`. The `of k2` CLI wraps the same calls.

### 9. Purge cache for a worker

```sh
curl -sS -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  $PLANE/api/v1/cells/$CELL/teams/$TEAM/cache/purge -d '{"workerName":"hello"}'
```

Send exactly one of `workerName`, `tags`, `pathPrefix`, `all`.

### 10. Create a team member

```sh
curl -sS -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  $PLANE/api/v1/members -d '{"login":"alice","teamId":"'$TEAM'","role":"deployer"}'
```

The body is `{login, teamId, role}` with `role` of `viewer` or `deployer`. The member credential (`ofm_...`) is returned once; rotate with `POST /members/alice/rotate`. To change a role on a team, use `PUT /teams/$TEAM/members/alice` with `{"role":"viewer"}`; remove with `DELETE`.

### 11. Create an R2 bucket backed by S3

The remote bucket `my-aws-bucket` must already exist in your AWS account; replace the `...` credential values with a real access key pair scoped to it before running this:

```sh
curl -sS -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  $PLANE/api/v1/cells/$CELL/r2/buckets \
  -d '{"teamId":"'$TEAM'","bucketName":"uploads","backend":{"type":"s3","bucket":"my-aws-bucket","region":"us-east-1","credentials":{"accessKeyId":"...","secretAccessKey":"..."}}}'
```

You should get `201` with the bucket and its `backend_state` (`pending` until the first successful probe — see [R2 storage backends](/guides/r2-storage/)).

### 12. Follow an asynchronous operation

Long operations (KV/R2 data ops, D1 queries, queue sends, workflow operations, cache purges) are accepted (`202`) first and finish later. The acceptance response carries everything you need to read the result — the `opId` and a relative `statusUrl` — so you never have to construct the ops path yourself. Sending queue messages shows the whole submit -> poll -> result sequence (set `$QUEUE` to a queue id from `GET /api/v1/cells/$CELL/queues?teamId=$TEAM`):

```sh
# Submit: the body is an envelope, not a bare message. "idempotencyKey" (or
# the Idempotency-Key header) makes a retry replay this same op instead of
# delivering the messages twice.
curl -sS -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  $PLANE/api/v1/cells/$CELL/queues/$QUEUE/messages \
  -d '{"messages":[{"body":"hello","delaySecs":0}],"idempotencyKey":"send-hello-1"}'
# {"data":{"opId":"<id>","channel":"cell","messages":1,"statusUrl":"/api/v1/cells/<cell>/ops/<id>"}}
```

```sh
# Poll the returned statusUrl (append ?waitMs= to long-poll).
curl -sS -H "$AUTH" "$PLANE<statusUrl-from-the-response>?waitMs=10000"
```

`waitMs` holds the poll open up to that long (30 seconds maximum). The response wraps the operation as `{channel, op}`: `op.status` moves from `PENDING` to a terminal state (`DONE`, `FAILED` or `EXPIRED` — an op the cell never received before its expiry reads `EXPIRED`), with the result in `op.result` and any failure in `op.error`. The same `statusUrl` pattern applies to every asynchronous operation in this guide — D1 `query` returns `{opId, channel: "d1", statusUrl}` the same way.

## Related

[Deploy a worker](/guides/deploy-a-worker/), [CLI reference](/reference/cli/), [Limits](/reference/limits/).
