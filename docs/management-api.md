# Management API

The reference plane exposes two API families:

- **cell API** (`/api/internal/clusters/<cell>/vrt/...`) — the scoped channel a
  cell-controller polls ([api.md](api.md));
- **management API** (`/api/v1/...`) — everything an operator or product
  control plane needs to create/read/update/delete resources and drive
  operations over HTTP.

The management API makes the seed/deploy/maintain CLIs optional: the same
state can be produced and inspected over HTTP.

## Auth and shape

- `Authorization: Bearer <PLANE_ADMIN_TOKEN>` — required at boot and at least
  32 characters. There is no shared cell token: each cell holds its own
  pull credential issued by `POST /api/v1/cells/:cellId/token`.
- Every response is `Cache-Control: no-store`.
- Success: `{"data": ...}`.
- Typed failure: `{"data":null,"error":{"code":"...","message":"..."}}`
  (`400` invalid body, `401` token, `404` unknown resource, `409` conflict,
  `413` size, `500` opaque fault).
- JSON bodies are capped at 1 MiB; bundles at `PLANE_MAX_BUNDLE_BYTES`
  (default 128 MiB).

## Resources

### Cells

| Method | Path                                   | Purpose                                                        |
| ------ | -------------------------------------- | -------------------------------------------------------------- |
| GET    | `/api/v1/cells`                        | list cells + revision, capabilities, worker/publication counts |
| POST   | `/api/v1/cells`                        | `{cellId}` create (idempotent)                                 |
| POST   | `/api/v1/cells/{cellId}/token`         | issue/rotate the cell pull token; plaintext returned once      |
| GET    | `/api/v1/cells/{cellId}`               | cell state, counts, latest publication                         |
| GET    | `/api/v1/cells/{cellId}/render-inputs` | vars/secret values for the cell (management view)              |
| DELETE | `/api/v1/cells/{cellId}`               | delete the cell and all cell-scoped rows                       |

### Teams and quotas

| Method           | Path                     | Purpose                                         |
| ---------------- | ------------------------ | ----------------------------------------------- |
| GET/POST         | `/api/v1/teams`          | list/create teams (default quota row)           |
| GET/PATCH/DELETE | `/api/v1/teams/{teamId}` | read/update plan+quotas; delete only when empty |

Quota fields: `requestsMonth`, `cpuMsMonth`, `workersMax`.

### Workers and versions

Workers are addressed by `(teamId, name)`; the stored id is `teamId:name`.

| Method | Path                                               | Purpose                                                  |
| ------ | -------------------------------------------------- | -------------------------------------------------------- |
| GET    | `/api/v1/cells/{cell}/workers?teamId=`             | list workers                                             |
| POST   | `/api/v1/cells/{cell}/workers`                     | `{teamId,name,entrypoint?,compatibilityDate?}`           |
| GET    | `/api/v1/cells/{cell}/teams/{team}/workers/{name}` | worker + versions + vars + secret keys + hostnames       |
| GET    | `.../workers/{name}/durable-objects`               | active version's exported classes + `DO` bindings        |
| PATCH  | `.../workers/{name}`                               | `{entrypoint?,compatibilityDate?,status?}`               |
| DELETE | `/api/v1/cells/{cell}/teams/{team}/workers/{name}` | delete worker (cascades versions/vars/secrets/hostnames) |
| GET    | `.../versions`                                     | version history                                          |
| POST   | `.../versions`                                     | create a version (see below)                             |
| POST   | `.../versions/{versionId}/activate`                | activate (rollback = activate an older version)          |
| POST   | `.../workers/{name}/deploy`                        | create version + optional activate/publish in one call   |

Version body:

```json
{
  "versionId": "v-42",
  "bundleSha256": "<64 hex>",
  "bundleBytes": 1234,
  "mainModule": "index.js",
  "modules": [],
  "compatibilityDate": "2025-01-01",
  "compatibilityFlags": [],
  "crons": [{ "scheduleId": "c1", "expression": "*/5 * * * *" }],
  "quotas": { "cpuMs": 10000, "memoryMb": 128, "subrequests": 50, "outboundConnections": 16 },
  "vars": { "GREETING": "hi", "COUNT": 3, "CONFIG": { "mode": "x" } },
  "bindings": [],
  "queueConsumers": [{ "queueId": "<26>", "queueName": "jobs", "maxBatchSize": 10 }],
  "tailConsumers": ["demo:log-sink"],
  "streamingTailConsumers": [],
  "versionMetadata": "CF_VERSION_METADATA",
  "observability": {
    "enabled": true,
    "logsEnabled": true,
    "invocationLogs": false,
    "headSamplingRatePpm": 250000
  },
  "cache": {
    "enabled": true,
    "crossVersionCache": false,
    "key": { "includeQuery": ["page", "q"], "excludeQuery": ["utm_source"] }
  },
  "exportedClassNames": ["MyDO"],
  "durableObjectClasses": [{ "className": "MyDO", "enableSql": true }],
  "assetsRouting": null,
  "assetsRunWorkerFirst": []
}
```

The bundle is the runtime's canonical stored document (produced by
`buildRuntimeBundle` / `vrt`); the object key is the manifest digest, not
sha256(document bytes). The bundle **must already be uploaded** (below). `POST /versions` and
`POST /deploy` fail closed with `409 VRT_BUNDLE_NOT_UPLOADED` when the digest
has no uploaded object, and `409 VRT_BUNDLE_SIZE_MISMATCH` when the claimed
`bundleBytes` differs from the stored size.

`POST /workers/{name}/deploy` accepts the same body plus `activate` (default
`true`) and `publish` (default `false`). It creates the version, activates it,
and optionally publishes the cell, returning
`{version,created,activated,revision}`. The returned `version.versionId` is
authoritative: identical content (bundle + the full runtime-config
fingerprint — bindings, vars, crons, queue consumers, tails, observability,
cache, version metadata, assets routing, quotas) reuses the existing version row
instead of creating a duplicate.

`cache` opts the serving version into the Workers Cache (entrypoint response
cache). `enabled` is the master switch — absent or `false` keeps the snapshot
byte-identical to a cache-less worker, so old cells never see the field.
`crossVersionCache` shares entries across versions (default: the version id is
part of the key and a deploy starts cold); `key.includeQuery`/`excludeQuery`
shape the query-string part of the cache key (`exclude` always wins, empty
`include` means all). Deploying with `enabled: true` requires the cell's
`cache` capability — a pre-cache cell would reject the unknown worker field
and stall the whole publication, so the plane fails closed with
`409 VRT_CELL_CAPABILITY_MISSING` instead. Cache entries are pod-local unless
the host enables the optional shared upper tier (`[cacheUpper]` +
`VRT_CACHE_UPPER_URL`, off by default); the cache-purge endpoint clears both
tiers.

`vars` accepts strings and JSON values. Strings stay worker-scoped and are
served through `render-inputs`; non-strings become version-scoped
`jsonVars` and render as `{"type":"json"}` bindings. Tail consumers must be
existing workers of the same team and cell; the two tail channels cannot
contain the same worker.

`PATCH /workers/{name}` metadata (including `status`) changes the stored row;
call `POST /publish` for it to reach the cell. Only `status='ACTIVE'` workers
are included in `compute.desired`; `SUSPENDED`/`DELETED` workers stop serving
after the next publish.

### Secrets Store

`PUT /api/v1/cells/{cell}/teams/{team}/secrets-store/{storeId}/{secretName}`
with `{value}` stores an encrypted team-level secret; `GET` lists names and
`DELETE` removes one (409 while any retained version references it).
`SECRETS_STORE` bindings carry `storeId`/`secretName`; `render-inputs` exposes
the value under `secrets-store:{storeId}:{secretName}`. The cell must
advertise the `secretsStore` capability. Secret deletion scans versions and
deletes the catalog row under the same per-secret advisory lock used by
version creation, so a concurrent deploy either commits first (DELETE 409)
or observes the deleted secret and fails closed.

### Flagship apps

`GET /api/v1/cells/{cell}/teams/{team}/flagship/apps` lists apps;
`PUT .../apps/{appId}` accepts `{config}` (validated by the portable Flagship
model and stored canonically); `DELETE .../apps/{appId}` removes it. Apps for
teams with workers on the cell ride `compute.desired` as
`tenants[].flagshipApps`, and `FLAGSHIP` bindings must name a declared app.

### Static assets

Upload the provider-format manifest and its objects first:

- `PUT /api/v1/cells/{cell}/teams/{team}/assets/objects/{sha256}` (raw bytes,
  sha256-checked)
- `PUT /api/v1/cells/{cell}/teams/{team}/assets/manifests/{sha256}` (canonical
  manifest JSON, every listed object must already exist)

The reference plane stores the provider-format content-addressed objects
under `PLANE_ASSET_DIR` and serves them to the cell over the authenticated
cell channel:
`GET /api/internal/clusters/{cell}/vrt/assets/{manifests,objects}/{digest}`.
The cell pulls only digests referenced by its retained publications.
`ASSETS` bindings reference the manifest digest, and `assetsRouting` /
`assetsRunWorkerFirst` control assets-first routing. Routing is version-scoped
and requires exactly one `ASSETS` binding; multiple unrouted asset bindings
remain valid. Rule lists are valid only with `ASSETS_FIRST` routing and must
use the runtime grammar (`/` or `!/` prefixes, no duplicates, bounded count
and length). `WORKER_FIRST` already means worker-first for all paths, so it
cannot carry a rule list. Invalid combinations are rejected at version
creation rather than stored as no-op routing state.

Asset retention is version-safe: a manifest is live while any retained
publication or any retained version row references it, and objects are live
while a remaining manifest for the same team lists them. Uploads, version
creation/activation and retention deletion serialize on the per-team assets
advisory lock. Because rollback is activation of an older version, inactive
versions continue to pin their referenced assets instead of being silently
invalidated by the sweep.

### Durable Object classes

`GET/POST/DELETE .../workers/{name}/durable-object-classes[/{className}]`
manages the classes a worker declares. POST accepts
`{className, enableSql?, transferFromWorkerId?}`; `enableSql` defaults to true.
A class's storage mode is immutable once declared: repeating the same mode is
idempotent and preserves the server-minted `uniqueKey`, while a different mode
is rejected with 409 rather than rewriting the namespace. When
`transferFromWorkerId` is supplied, POST moves the same-named class row from
that source worker instead of minting a fresh key; it preserves `uniqueKey` and
`enableSql`, records the source lineage, and is idempotent on repeat.

`POST .../durable-object-classes/migrations` applies `{newClasses?,
newSqliteClasses?, renamedClasses?, deletedClasses?}` in one transaction under
the same rule. `transferredClasses` entries use the explicit lifecycle shape
`{from, fromScript, to}` and must be submitted in a dedicated transfer
migration rather than mixed with additive/rename/delete operations. `fromScript`
is the source worker's deployment name in the same team/cell; the plane resolves
the authoritative worker id server-side. Each transfer atomically moves the
existing catalog row from `(sourceWorker, from)` to `(destinationWorker, to)`,
preserving `uniqueKey` and `enableSql` and setting `transferFromWorkerId` to the
source worker id. It never deletes and recreates the row. A transfer fails
closed when the source worker or class does not exist, the destination class
already exists, the source class already has transfer lineage, or any active
version still references the source class. Operators must first deploy/remove
those active references; inactive historical versions do not block, and trying
to activate one after the move fails closed at activation reference validation.
Declared classes are emitted as `durableObjectClasses[]` in `compute.desired`,
with lineage emitted as `fromWorkerId`, and DO bindings must target a declared
class in the same team/cell. A binding to another worker additionally requires
that target worker to be ACTIVE with an active version; self bindings may be
created before the declaring worker's first activation.

Version creation also accepts additive `durableObjectClasses` entries of the
form `{className, enableSql}`. They declare missing classes for the version's
own worker without changing any existing row's `uniqueKey` or storage mode.
This is the deploy-oriented subset of migrations: additive declarations can be
validated and written with the version boundary, while rename/delete/transfer
remain explicit lifecycle operations rather than being replayed implicitly by
every deploy. Version creation/activation and class delete/rename/mutation
serialize on per-class PostgreSQL advisory locks, so they cannot interleave
into an activatable version that references a deleted class.

Explicit class deletion (direct DELETE or `deletedClasses`) and worker deletion
mint signed DO deletion tombstones atomically with the same cell publication.
The tombstone names the tenant, worker and server-minted `uniqueKey` rather than
the mutable class name, so cell-side destruction cannot be misdirected by a later
rename or re-create. When the row has transfer lineage, deletion mints exact
class-key tombstones for both the current worker and the recorded source worker:
the cell may already have moved the directory, or the source copy may still be
the only physical copy, and the random `uniqueKey` makes both scopes safe.
Worker deletion emits one tombstone per class. It deliberately does not emit a
worker-scope tombstone because reference-plane worker ids are deterministic and
can be reused by a later same-named worker; the empty directory shell and stray
marker files are retained instead of risking a new incarnation's storage.
Tombstones ride `compute.desired.deletions` for a bounded retention window;
they are the only authority under which a cell may destroy local DO storage. A
mutation path that cannot publish does not pretend otherwise: the catalog
mutation and tombstone write remain atomic, and a later signed publication
carries the tombstone.
Deleting a class referenced by an active version returns 409. Inactive
historical versions do not block deletion; trying to activate one afterwards
fails closed at activation reference validation. Deleting a worker is rejected
while another worker's active version references one of its DO classes, while
it is a transfer source, or while workflow/tail references still depend on it.
That active-dependent check is repeated inside the same cell transaction as the
worker delete, so a concurrent activation cannot slip between the check and the
catalog mutation.

### Vars, secrets, hostnames

| Method         | Path                       | Purpose                                                                   |
| -------------- | -------------------------- | ------------------------------------------------------------------------- |
| GET/PUT/DELETE | `.../vars[/{key}]`         | plain vars (`{value}` on PUT)                                             |
| GET            | `.../secrets`              | secret **names only**                                                     |
| PUT/DELETE     | `.../secrets/{key}`        | set/remove a secret value                                                 |
| POST           | `.../hostnames`            | `{hostname}` lowercase FQDN, labels ≤63 chars; global uniqueness enforced |
| DELETE         | `.../hostnames/{hostname}` | remove a hostname                                                         |

`PUT .../vars` updates the worker-level var table immediately. Activating a
version replaces the whole worker var set with that version's `vars` (CF
version semantics), so direct PUT writes are for bootstrap/pre-version edits;
put versioned configuration in the version body. Env names must be unique
across vars, secrets, bindings, `jsonVars`, and `versionMetadata`.

The reference plane encrypts secret values in Postgres with AES-256-GCM
(`enc:v1:<iv>:<tag>:<ciphertext>`) under the dedicated `PLANE_SECRETS_KEY`.
Values written before encryption are re-sealed on their first read. The port
still keeps values out of `desired` and out of secret-name reads; only
`render-inputs` reveals them.

### Bundles

| Method | Path                                    | Purpose                                                                                                                                                                                           |
| ------ | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PUT    | `/api/v1/cells/{cell}/bundles/{digest}` | runtime stored document; `digest` is sha256(canonical manifest) and the inner `digest` is re-verified. Legacy raw bytes whose sha256 equals the path are accepted for control-plane-only fixtures |
| GET    | `/api/v1/cells/{cell}/bundles/{sha256}` | download (content-addressed)                                                                                                                                                                      |

### Service resources

Each service has a resource table plus a data channel. Data operations are
asynchronous cell-ops, so they return `{opId, channel}` (`202`) and the caller
polls `GET /api/v1/cells/{cell}/ops/{opId}?waitMs=`.

| Service    | Resource endpoints                                                               | Data/ops                                                                                                                                          |
| ---------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1         | `GET/POST /d1/databases`, `GET/DELETE /d1/databases/{id}`, `GET .../promotions`  | `POST .../query {sql,params?}`, `POST/GET .../migrations`, `GET .../migrations/status`, `POST .../promote`, `POST .../time-travel`, `GET .../ops` |
| R2         | `GET/POST /r2/buckets`, `DELETE /r2/buckets/{name}`                              | `POST .../ops {kind,payload}` for `R2_LIST/HEAD/GET/PUT/DELETE`; `GET .../ops`                                                                    |
| KV         | `GET/POST /kv/namespaces`, `DELETE /kv/namespaces/{id}`                          | `POST .../ops {kind,payload}` for `KV_GET/PUT/DELETE/LIST/BULK_PUT/BULK_DELETE`; `GET .../ops`                                                    |
| Queues     | `GET/POST /queues`, `PATCH/DELETE /queues/{id}`                                  | `POST .../messages`; producers/consumers are worker bindings                                                                                      |
| K2         | `GET/POST /k2/streams`, `GET/DELETE /k2/streams/{id}`                            | `GET .../{id}/binding`; produce stays on the worker binding data plane                                                                            |
| Workflows  | `GET/POST/DELETE .../workers/{name}/workflows[/{wf}]`                            | `POST .../workflows/{wf}/ops` for `WF_CREATE/GET/ACTION/EVENT/DELETE`; `GET .../ops`                                                              |
| Vectorize  | `GET/POST /vectorize/indexes`, `DELETE /vectorize/indexes/{id}`                  | `GET .../{id}/binding`; DELETE queues `STORAGE_PURGE` and returns `202 {opId}`                                                                    |
| Hyperdrive | `GET/POST /hyperdrive`, `GET/DELETE /hyperdrive/{id}`, `PUT .../{id}/credential` | `GET .../{id}/binding`; credentials are write-only and delivered only through cell render-inputs                                                  |
| PG         | `GET/POST /pg`, `GET/PATCH/DELETE /pg/{id}`, `PUT .../{id}/credential`           | `GET .../{id}/binding`; tokens are write-only and delivered only through cell render-inputs                                                       |

K2 streams are cell/team-scoped ownership records. The wrangler-facing
stream name is display-only; version bindings must carry the server-minted
32-hex `stream_id`, and missing or cross-team/cell references fail version
creation. Creating an already-existing stream name is idempotent and returns
the existing row. Delete submits a generic-cell `DROP` op with payload kind
`k2`; the row remains until the DONE ack, repeated deletes reuse the same
pending op, new version bindings are rejected while purge is pending, and
re-create after completion mints a fresh random id. Version creation, purge enqueueing and ACK-time catalog retirement serialize on a per-stream PostgreSQL advisory lock, so a
concurrent deploy/delete cannot leave a version pointing at purged storage:
either the version commits first and delete returns 409, or the delete wins
and the version fails closed. Only a DONE ack whose vrt-sql result is
successful retires the catalog row; a contradictory DONE+failure ack leaves
the row in place so deletion can be retried. A FAILED purge likewise leaves
the row in place. Cells without the generic D1 op channel return 409 rather
than silently orphaning storage. Deleting a stream referenced by any version
returns 409.

D1 databases and queues are cell/team-scoped ownership records. Create is
idempotent by `(team, cell, name)` and mints a random per-incarnation id, so
delete + re-create never reopens physical storage while tombstones or purge
work are still converging. Version write boundaries validate producer
bindings, queue consumers and dead-letter queues against same-team/cell
catalog rows; missing, cross-team/cell, or purge-pending references fail
closed. DELETE scans every version for producer bindings and queue
consumer/DLQ references and returns 409 while referenced. Otherwise it
submits a generic-cell `DROP` op whose payload kind is `d1` or `queue` and
returns `202 {opId, seq, channel:"cell", status:"PURGE_PENDING"}`. Repeated
deletes reuse the pending op. The catalog row is retired only when the DONE
ack carries a successful vrt-sql drop result; DONE+failure or FAILED leaves
the row so a later DELETE can submit a fresh purge op. Version creation, purge enqueueing and ACK-time catalog retirement serialize on per-resource PostgreSQL advisory locks
(`d1:<id>`, `queue:<id>`), including indirect queue consumer and DLQ
references, so a concurrent deploy/delete cannot both succeed and leave a
version pointing at purged storage.

D1 migrations are idempotent control-plane operations rather than bare SQL
batches. `POST .../d1/databases/{id}/migrations` filters names already present
in the plane migration ledger before enqueueing `MIGRATIONS_APPLY`. If nothing
remains it returns `200 {status:"NOOP", alreadyApplied}` and no op; otherwise it
returns `202 {opId, seq, alreadyApplied, reused}`. While an unexpired migration
op is pending for the same database, a retry of the same pending migration set
reuses that op (`reused:true`) and a different set returns 409 instead of
interleaving two migration chains. The ledger filter, in-flight check and op
insert are one transaction serialized on the database row lock.

`GET .../migrations` returns applied ledger entries; `GET .../migrations/status`
returns those entries plus pending migration ops. DONE and FAILED migration
acks both record the committed prefix reported in `result.applied`, because the
cell executes migrations in payload order and stops at the first failure.
Reports outside the op payload or after the first unreported name are dropped
fail-closed, so a contradictory cell cannot make unapplied migrations vanish
from future retries.

Hyperdrive rows are cell/team-scoped. Creation is not idempotent: a duplicate
name returns 409 because the write-only credential cannot prove whether a
resubmitted password was applied; use the credential endpoint intentionally
for rotation. Credential-bearing TCP origins must be plain
`postgres://host[:port]/database` URLs: query strings and fragments are
rejected rather than silently ignored. Credential rotation also refuses a
legacy row whose stored origin is not a valid postgres TCP URL, because such
a credential could never be rendered to the cell. A version binding must reference `vrtdb:<server-minted-id>`
owned by the same team and cell, and the resource must already have a
write-only credential; missing, cross-team, or credential-less references
fail version creation. Deleting a Hyperdrive row referenced by any version
returns 409. Hyperdrive has no cell storage purge because the origin is
external, but the reference scan and catalog delete still serialize with
version creation on `hyperdrive:vrtdb:<id>`; a concurrent deploy/delete
either makes the version first (delete 409) or deletes first (version 400).
Credential rotation increments `credential_version` and is
reflected only in cell render-inputs, never in desired state or admin reads.

PG tenant rows are cell/team-scoped catalog entries for the vrt-native HTTP
Postgres binding. `endpoint` and `tenantSlug` are non-secret connection
metadata; the token is write-only, encrypted at rest, never returned by admin
reads, and delivered only through the provider-only `pg` map in cell
render-inputs. Creation is not idempotent for the same reason as Hyperdrive:
a duplicate name cannot prove whether a resubmitted write-only token was
applied, so rotation must use `PUT .../{id}/credential`. `PATCH .../{id}`
changes endpoint, tenantSlug, or readOnly intentionally; token rotation and
connection-affecting PATCHes increment `credential_version` so cells observe a
new credential generation.

A version `PG` binding must reference `vrtpg:<server-minted-id>` owned by the
same team and cell, and the tenant must already have a credential; malformed,
missing, cross-team/cell, or credential-less references fail version creation
closed. Deleting a tenant referenced by any retained version returns 409. PG
has no cell storage purge because the endpoint is external/platform database
infrastructure rather than cell-local storage, but the reference scan and
catalog delete serialize with version creation on `pg:vrtpg:<id>`; a
concurrent deploy/delete either makes the version first (delete 409) or
deletes first (version 400). The render-input credential payload is
`{token, endpoint, tenantSlug, credentialVersion, readOnly}` under
`vrtpgcred:<tenantId>`; no TCP login is implied by a PG tenant row.

Vectorize indexes are cell/team-scoped; `GET .../{id}/binding` returns a
ready binding. `index_id` includes a per-incarnation component, so deleting
and re-creating an index never reopens the previous physical index. DELETE
requires the cell to claim both `storagePurge` and `vectorizePurge`, queues a
`STORAGE_PURGE {storage:"vectorize", storageId, tenantId}` cell op, and returns
`202 {opId, channel:"cell", status:"PURGE_PENDING"}`. The index row is removed
only when the cell ACKs a complete purge; an incomplete bounded pass is
redispatched, and FAILED/EXPIRED leaves the row for the caller to retry.
New version bindings are rejected while purge is pending. Version creation, purge enqueueing and ACK-time catalog retirement serialize on `vectorize:<id>`, so deploy/delete is
linearizable in the same way as the vrt-sql resources.
Deploying a `VECTORIZE` binding requires a cell new enough to parse the
vectorize wire variant.

### Analytics Engine SQL query

| Method | Path                                      | Purpose                                                                                                     |
| ------ | ----------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| POST   | `/api/v1/cells/:cell/analytics/query`     | enqueue an `AE_QUERY` cell op — body `{teamId, dataset, sql}` (dataset `[A-Za-z0-9_]{1,256}`, sql ≤ 16 KiB) |
| GET    | `/api/v1/cells/:cell/analytics/ops/:opId` | single query-op readback (status/result/error)                                                              |
| GET    | `/api/v1/cells/:cell/analytics/ops`       | recent query ops, `?teamId=` filter                                                                         |

The result arrives inline in the op outcome (`rowsJson`, `rows`,
`truncated`); clients normally poll the generic `/ops/:opId?waitMs=`
long-poll rather than these endpoints. Isolation is structural:
datasets are write-created, so the tenant prefix itself is the
boundary — a team may query any dataset name but only ever reads its
own prefix. Queries are pure reads: not journaled cell-side, and cells
without `[objstore]` leave them PENDING (fail closed).

## Stats, metrics and instance observability

The cell controller periodically reports a resource sample (per-resource
instance counts, storage bytes, D1 page/table statistics) and the plane keeps
the latest sample per cell. Read-only observability endpoints serve that
sample merged with control-plane ledger counts. Every runtime-derived value
trails real time by one collection interval — `sampledAt` says how old the
sample is, and until the first sample arrives those fields are `null` with a
`note` explaining the state while the ledger-derived counts are already real.
All endpoints are read-only and never mutate state.

| Endpoint                                                                          | Response highlights                                                                                                                                                                                                              |
| --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/cells/{cell}/d1/databases/{id}/stats`                                | op ledger counts (`ops`/`pendingOps`/`failedOps`/`pendingMigrations`, `lastOpAt`) plus runtime `sizeBytes`, `pageCount`/`pageSize`, `tableCount`/`tables`, `indexCount`, `userVersion`                                           |
| `GET /api/v1/cells/{cell}/r2/buckets/{bucket}/stats`                              | op counts with 24 h class-A/class-B split; object count/size are collected on demand through a `R2_STATS` cell op, cached for a TTL — `?refresh=1&waitMs=` forces a fresh sample (no-op when the cell lacks the `r2` capability) |
| `GET /api/v1/cells/{cell}/queues/{id}/stats`                                      | op ledger counts plus runtime queue depth/backlog gauges when sampled                                                                                                                                                            |
| `GET /api/v1/cells/{cell}/teams/{team}/workers/{name}/workflows/{wf}/stats`       | workflow op ledger counts plus `instances`/`storageBytes`/`truncated` from the engine class dir; per-state counters (`runningInstances` etc.) are currently `null` — they need engine status indexing                            |
| `GET /api/v1/cells/{cell}/workflows/{name}/instances`                             | engine-reported instance ids, bytes and owning worker ids for the workflow name, aggregated cell-wide                                                                                                                            |
| `GET /api/v1/cells/{cell}/durable-objects/{className}/stats`                      | binding reference count plus aggregated `instances`/`storageBytes` across the ACTIVE workers declaring the class                                                                                                                 |
| `GET /api/v1/cells/{cell}/durable-objects/{className}/instances`                  | engine-reported instance ids, bytes and owning worker ids for the class                                                                                                                                                          |
| `GET /api/v1/cells/{cell}/metrics`, `GET .../teams/{team}/workers/{name}/metrics` | cell/worker time-series counters over `?windowMs=`                                                                                                                                                                               |
| `GET /api/v1/cells/{cell}/usage?windowMs=&teamId=`                                | metered usage rollup (requests, errors, bytes, cron invocations, subrequest split) aggregated from meter batches over the window, optionally filtered to one team                                                                |
| `GET /api/v1/cells/{cell}/do-alarms`                                              | the cell's latest Durable Object alarm snapshot (`404` until the first one arrives)                                                                                                                                              |

Scoping follows the resource topology rather than a uniform shape. Workflow
instance data is keyed by the workflow **name** cell-wide and Durable Object
instance data by the **class name** cell-wide, because the engine class dirs
are not worker-path-scoped in the sample; the workflow stats endpoint is the
worker-scoped exception (`.../workers/{name}/workflows/{wf}/stats`). A name
that no ACTIVE declaration owns returns `404`. Instance ids are the engine
class-dir file stems — stable for the instance lifetime but not
machine-minted resource ids.

### Workers Cache purge

`POST /api/v1/cells/{cell}/teams/{team}/cache/purge` invalidates Workers Cache
entries cell-wide. The body carries exactly one mode — `workerName` (one
worker's entries, by name; the worker need not still exist), `tags` (1-1000),
`pathPrefix` (leading `/`) or `all: true` — validated with the vrt-host wire
rules. `tenantId` is server-injected from the verified team, so a purge can
never reach another tenant's entries. The endpoint returns
`202 {opId, channel:"cell", status:"PURGE_PENDING"}` and is fail-closed `409`
unless the cell reports the `cachePurge` capability (its controller is wired
with `[cache_purge]`): the op fans out to every pod's loopback purge endpoint
because entries are pod-local. Poll with the generic cell-ops endpoints.

Workflow declarations and Durable Object classes are **worker-scoped** in the
reference plane, not snapshot-version-scoped: activating or rolling back a
version does not restore the declaration rowset. Re-POST the desired
declarations/migrations when rolling back across a declaration change. The
portable store contract supports version-scoped application
(`applyWorkflowDeclarations` / `applyDoClasses`) for product control planes such
as OpenFlare; the minimal reference plane intentionally keeps them worker-level.

Workflow declarations are worker-scoped in the reference plane: POST accepts
`{name, className, binding?, limitsSteps?, scriptName?, defaultRetention?, concurrencyLimit?}`.
A POST is a full replacement: omitted `binding` resets to `name` (which must
itself be a valid JS identifier, so hyphenated names need an explicit binding),
and omitted `scriptName` makes the declaration same-worker. `scriptName` must
name an active same-team/cell VRT worker. Declarations are published in the next
`compute.desired`; activating an older version does not roll the declaration
rowset back. The cell must advertise `workflows` (and `workflowsCrossWorker`
for cross-worker declarations); the write is rejected with
`409 VRT_CELL_CAPABILITY_MISSING` otherwise.

`defaultRetention` accepts `{successRetention?, errorRetention?}` as whole
milliseconds or duration strings such as `"3 days"` (max 30 days) and cannot be
combined with `scriptName`. `concurrencyLimit` lowers the per-Workflow active
instance cap (1–4,500; default 4,500). Both are emitted into the signed
workflow declaration; older cells reject unknown fields, so only target cells
with matching runtime support.

`GET /api/v1/cells/{cell}/services` returns every resource with a ready-to-paste
canonical `VrtBindingRecord` (uppercase `type`, `resourceId`, permissions), plus
workflow metadata.

R2/KV payload scope (`tenantId`, physical `bucketId`/`namespaceId`) is resolved
server-side and injected; a client-supplied scope is rejected. `R2_DELETE` takes
`{keys: [...]}`; `R2_PUT` takes `{key, bodyBase64, contentType?}`; KV values use
`valueBase64` (see the runtime cell-op shapes).

### Publish and publications

| Method | Path                                           | Purpose                                           |
| ------ | ---------------------------------------------- | ------------------------------------------------- |
| POST   | `/api/v1/cells/{cell}/publish`                 | `{cause?,workerId?,versionId?}` → signed revision |
| GET    | `/api/v1/cells/{cell}/publications?limit=`     | recent revisions + ACK status                     |
| GET    | `/api/v1/cells/{cell}/publications/{revision}` | envelope, digests, ACK details                    |

The publish route needs a signing key (`PLANE_SIGNING_SECRET`); without one it
returns `501`.

### Operations

| Method   | Path                                         | Purpose                                                                                                                |
| -------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| POST/GET | `/api/v1/cells/{cell}/d1-ops[?status=]`      | enqueue/list D1 ops (`EXECUTE`, `MIGRATIONS_APPLY`, `PROMOTE`; destructive DROP is only the resource DELETE lifecycle) |
| POST/GET | `/api/v1/cells/{cell}/cell-ops[?status=]`    | enqueue/list workflow ops (`WF_*`); R2/KV/D1 ops go through the per-resource `.../ops` endpoints                       |
| GET      | `/api/v1/cells/{cell}/ops/{opId}?waitMs=`    | unified op lookup/long-poll (D1 or cell channel)                                                                       |
| GET      | `/api/v1/cells/{cell}/logs?workerId=&limit=` | query ingested worker logs                                                                                             |
| POST     | `/api/v1/maintenance/prune`                  | `{keepPerCell}` retention prune                                                                                        |

`POST .../d1/databases/{id}/promote` queues a manual writer promotion
(`{expectedEpoch?, expectedLsn?, generation?, writerAddr?, reason?, expiresAt?}`;
epoch/lsn must be supplied together). The cell executes it through
`[d1sql].promoteEndpoint` on the follower and ACKs the promoted epoch/lsn.
On a `DONE` ACK the plane monotonic-CASes `writer_epoch`/`writer_addr` on
`plane_d1_databases`, allocates a new revision and republishes the signed
desired document; the provider switches writes to `writerAddr` on the next
snapshot pull. `writerAddr` is supplied by the operator (the runtime cannot
know the serving address).

`GET .../d1/databases/{id}/promotions` returns the current writer tuple
(`epoch`, `addr`, `lsn`, `updatedAt`) plus the latest 50 `PROMOTE` ops with
their status/result/error — the read model for a console writer/promotion
panel.

`POST .../d1/databases/{id}/time-travel` queues a database restore to a
historical commit (`{atMs}` xor `{bookmark}`, optional `dryRun`, `expiresAt`).
The cell drives the writer-internal restore endpoint: the writer quiesces the
database (reads and writes fail closed as retryable during the window),
rebuilds the historical image, and republishes it as a new commit — the
restored content becomes the new head at `previousLsn + 1` under a fresh
epoch, so the manifest sequence never rewinds and failover/fencing semantics
are unchanged. `dryRun` only resolves the target against the persisted
timeline and reports what would be restored. The endpoint rejects with
`VRT_D1_OPS_PENDING` while any op is pending on the database: a restore
discards every commit after the target and must never race migrations in
flight. Terminal outcomes (including `previousBookmark` — the undo path) are
visible through the database ops listing and the unified op lookup. Requires
`timeTravelRetentionMs` on the writer persistence config; targets outside the
retention window fail closed.

The cell channel pulls pending ops and ACKs them by `seq`:

- `GET /api/internal/clusters/{cell}/vrt/d1-ops` / `POST .../d1-ops/ack`
  (`{acks:[{seq,status,result?,error?}]}`, status `DONE` / `FAILED` / `EXPIRED`;
  the response also reports `published` when a PROMOTE caused a new desired
  revision);
- `POST /api/internal/clusters/{cell}/vrt/d1-writer` (`{databaseId, epoch,
lsn?, writerAddr?, cause?}`) — the cell's automatic-failover report; applies
  the monotonic writer CAS and republishes the signed desired document;
- `GET /api/internal/clusters/{cell}/vrt/cell-ops` / `POST .../cell-ops/ack`;
- `POST /api/internal/clusters/{cell}/vrt/logs` dedupes by
  `(workerId,bootId,seq)` and stores the batch for the management log query.

Ops are returned `PENDING` + unexpired in SERIAL order. A cell may re-pull
in-flight ops; dedup is the cell's id/seq contract, unchanged from the runtime
side.

## E2E coverage

`apps/plane/src/api.e2e.test.ts` (Postgres in CI) drives the whole lifecycle:

1. create cell + worker;
2. upload a digest-checked bundle, set a var/secret/hostname;
3. create and activate a version;
4. publish, fetch the cell `desired` and `render-inputs`;
5. ACK the revision and read the publication back;
6. enqueue/pull/ACK a D1 op and a generic cell op;
7. push and query logs;
8. update/delete var, hostname, worker and cell.

`apps/plane/src/services.e2e.test.ts` separately exercises D1 query/migrations,
R2/KV ops (scope injection rejection), queue delay updates, workflow
declarations + instance ops, the service catalog, unified op polling, and
validation/missing-resource branches.

These two files call Hono's `app.request()` in-process against a real Postgres
(CI `plane` job) — they are API/integration tests, not deployment tests.

## Real deployment e2e (Docker)

`scripts/e2e-docker.mjs` talks to the **built `openflare-plane` container over
HTTP** with a real Postgres behind it:

```sh
PLANE_ADMIN_TOKEN=... PLANE_SIGNING_SECRET=... PLANE_SECRETS_KEY=... \
  CONSOLE_AUTH_PASSWORD=... docker compose up -d --build
PLANE_ADMIN_TOKEN=... PLANE_SECRETS_KEY=... CONSOLE_AUTH_PASSWORD=... \
  pnpm test:e2e:docker
```

The plane applies the idempotent schema at boot (`PLANE_MIGRATE_ON_BOOT=0`
opts out for least-privilege DB roles). CI's `e2e-docker` job runs exactly
that sequence (compose up, script, logs on failure, compose down). It covers
the same lifecycle plus a real
content-addressed bundle volume, real HTTP routing and the signed publish path.

## Real Kubernetes e2e (kind)

`scripts/e2e-kind.sh` creates (or reuses) a kind cluster, builds and loads the
plane image, applies `deploy/k8s/e2e/plane.yaml` (Postgres + plane + Secret),
waits for rollout (the plane applies the schema at boot), port-forwards the
Service and executes the same HTTP lifecycle as the Docker e2e.

```sh
PLANE_ADMIN_TOKEN=... PLANE_SIGNING_SECRET=... PLANE_SECRETS_KEY=... \
  CONSOLE_AUTH_PASSWORD=... pnpm test:e2e:kind
```

CI's `e2e-kind` job runs this on `ubuntu-24.04` with `helm/kind-action`. Scope:
the **plane** on real Kubernetes networking. It does not deploy the four
openflare runtime images or a workerd cell; the production cell overlay remains
a render gate (`k8s` job) plus `vrt-k8s-check`.
