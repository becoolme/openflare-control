# Management API

The reference plane exposes two API families:

- **cell API** (`/api/internal/clusters/<cell>/of/...`) — the scoped channel a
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
- Typed failure: `{"data":null,"error":{"code":"...","message":"..."},"errorId":"err_..."}`
  (`400` invalid body, `401` token, `404` unknown resource, `409` conflict,
  `413` size, `500` opaque fault). The plane-owned `errorId` identifies the
  structured error report operators can find in the plane logs.
- JSON bodies are capped at 1 MiB; bundles at `PLANE_MAX_BUNDLE_BYTES`
  (default 128 MiB).
- Object request input schemas named `*Input`, `*Body` or `*Patch` reject
  unknown fields with a `400` (`unrecognized key(s)`) instead of silently
  stripping them. They use `z.object(...).strict()`, `z.strictObject(...)`, or
  a union whose members are strict; aliases and re-exports are resolved when
  the check runs. Primitive or array field helpers with the same suffix are
  not object schemas and are unaffected. `pnpm check:input-schemas` enforces
  this in CI; reviewed exceptions live in
  [`scripts/input-schema-strictness-baseline.json`](../scripts/input-schema-strictness-baseline.json)
  and currently cover only the WebAuthn browser payloads.

## Error codes

Every `OF_*` error code that can appear in an error envelope is tracked in
[`contract/error-codes.v1.json`](../contract/error-codes.v1.json). SDK, CLI
and integration authors can read the registry as the authoritative list of
codes instead of scraping throw sites or tests.

Each entry carries a stability classification:

- `contract` — consumers may branch on the code. Its meaning must not change,
  and it must not be retired without a deprecation path.
- `internal` — implementation detail; it may be renamed, split or merged
  without notice.
- `undecided` — not yet classified; treat it as internal until promoted.

New `OF_*` literals fail the contract gate unless they are added to the
registry with a non-empty `meaning` and a stability value. Existing entries
with an empty meaning are grandfathered legacy blanks and may be filled in over
time. The check also warns when a new code's stem uses both `*_UNKNOWN` and
`*_NOT_FOUND` for the same resource family. Operation-level error-code lists
in the OpenAPI document are a later step; the registry is the current contract
surface.

A `409 OF_CELL_CAPABILITY_MISSING` error has two machine-readable fields in
addition to `code` and `message`: `missing` is the array of cell capability
keys the operation requires, and `cellId` is the target cell identity. Clients
must branch on those fields rather than parsing the message. A cell that has
not reported its inventory yet is treated as missing every required key; that
case is retryable after the cell controller acknowledges a publication.

A `410 OF_WATCH_CURSOR_EXPIRED` error carries `cursor` and `headCursor`
fields in the error object so a watcher can resume from the head cursor.

For MCP clients, the plane also exposes an OAuth-protected meta-tool endpoint
(`search`, `execute` and `access-request`) plus versioned task guides at `/mcp`;
see [mcp.md](mcp.md).

## Event watch

`GET /api/v1/watch` is the cursor-based change feed for controllers. It
requires the `events:read` API-key scope (members and member API keys need the
same scope; team-scoped principals only read events whose `team_id` is one of
their current team grants, never platform-wide events).

Query parameters:

- `kinds` — optional comma-separated event kinds (`publication.created`,
  `publication.acked`, `cell.status.changed`, `cell.capabilities.changed`,
  `cell_op.state_changed`, `d1_op.state_changed`). Omit to receive every kind.
- `since` — return events with `seq` greater than this cursor. Omit to start at
  the current head cursor.
- `wait` — long-poll seconds, clamped to 0-30 (default 0).

The response is `{"data":{"events":[{"seq","kind","resourceKind","resourceId","teamId","payload","createdAt"}],"cursor":N}}`.
Pass `cursor` as the next `since`; events are delivered once in ascending `seq`
order with no duplicates. Each page carries at most 200 events. `seq` is
assigned in commit order at transaction commit for every writer (application
calls and SQL triggers alike), so a returned cursor never passes an earlier
transaction that has not committed yet. Rollbacks can leave gaps in `seq`;
`since` pages over them without treating them as events.

Retention keeps the last 24 hours or the newest 1,000,000 events, whichever is
smaller, swept by the background retention job. A cursor older than the
retained range answers `410 OF_WATCH_CURSOR_EXPIRED`; the error object carries
`cursor` and `headCursor` (the current head), which the client can pass as the
next `since` after relisting. Events are written in the same transaction as
the state change they describe.

## Pagination

Every `GET /api/v1/...` operation has one pagination decision in
`apps/plane/src/openapi/pagination.ts`; documented operations publish it in
OpenAPI as `x-openflare-pagination`:

- **Cursor or page continuation** — when a collection can plausibly exceed one
  page. Follow `nextCursor` (or `nextPage`) until it is `null`; do not infer
  completeness from a short page.
- **Capped** — a fixed row limit with an explicit truncation signal. The response
  carries `truncated: true` when more matching rows exist (or, for legacy fixed
  caps below, the documented cap and no signal). Consumers must check
  `truncated`, not only the array length.
- **Complete** — every matching row is returned without pagination. This is
  only for collections inherently bounded by resource quotas, team grants or
  configuration limits and within the scale envelope below.
- **Single / stream** — the operation returns one resource, aggregate, opaque
  download, capability view or an event stream rather than a finite collection.

### Scale envelope

The management API and the console are designed for a listing scope — a cell,
a team, the system for operator-global lists, or a single owning resource such
as a Worker, database or queue — of **up to 2,000 rows**, with a full-return
response expected to stay within **5 MiB of encoded JSON**. Complete
(full-return) list endpoints and console pages that fetch the full list and
filter, sort or paginate in the browser are supported only within that
envelope. At the low hundreds of rows this is the preferred pattern because
browser-side filtering is instant and costs milliseconds; a page that returns
larger JSON or renders thousands of DOM rows is outside the supported envelope.

Above 2,000 rows or 5 MiB in one listing scope, server-side pagination is
required: the endpoint must use cursor or page continuation (or a documented cap
with an explicit truncation signal), and the console must page, filter and sort
server-side. Existing complete endpoints that can cross the envelope must move
to continuation before deployments of that size are supported. New endpoints
and console pages must not rely on full-return beyond the envelope.

Some collections are inherently unbounded even when their current table is
small — logs, audit events, operations, invocations, deployment and build
history, and notification deliveries. They must be cursor-paginated from the
first release, regardless of the envelope.

**Rule for new list endpoints.** Full-return (`complete`) is acceptable only
inside the scale envelope above (at most 2,000 rows and 5 MiB of JSON per
listing scope) and only for a collection bounded by quotas, grants or
configuration. Any inherently unbounded collection (logs, audit events,
operations and the other examples above) must use cursor pagination from birth;
this restates the new-endpoint rule from
[#2069](https://github.com/becoolme/openflare-control/issues/2069) as contract
text. Choose cursor pagination once a collection can plausibly
exceed the envelope or one page. If a hard cap is genuinely required, document
the cap here and return a truncation signal (`truncated: true` and/or a
continuation cursor); never return a silently truncated list. A new GET
operation without a decision in `pagination.ts` fails the OpenAPI
generation/check and the surface audit, just like a route that is neither in
the OpenAPI document nor explicitly excluded.

### Cursor and page pagination

| Endpoint                                                                                                                                                                                                  | Request parameters                                                  | Default / max                         | Continuation                                                                                                           |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/audit-events`                                                                                                                                                                                | `limit`, `cursor`                                                   | 100 / 1000                            | `data.nextCursor` (event id; `null` at end). `format=csv\|json` streams an export of every match up to 1,000,000 rows. |
| `GET /api/v1/observability/logs`                                                                                                                                                                          | `before` or `after`, `limit`                                        | 100 / 1000                            | `data.hasMore`, `data.nextCursor`                                                                                      |
| `GET /api/v1/observability/invocations`                                                                                                                                                                   | `cursor`, `limit`                                                   | 100 / 1000                            | `data.hasMore`, `data.nextCursor`                                                                                      |
| `GET /api/v1/observability/operations`                                                                                                                                                                    | `before`, `limit`                                                   | 100 / 500                             | `data.hasMore`, `data.nextCursor` (`<createdMicros>:<uuid>`)                                                           |
| `GET /api/v1/cells/{cell}/logs`                                                                                                                                                                           | `before` or `afterId`, `limit`                                      | 100 / 1000 (clamped)                  | `data.hasMore`, `data.nextCursor`                                                                                      |
| `GET /api/v1/cells/{cell}/teams/{team}/workers/{name}/logs`                                                                                                                                               | same as cell logs (owner pinned to the Worker)                      | 100 / 1000                            | `data.hasMore`, `data.nextCursor`                                                                                      |
| `GET /api/v1/cells/{cell}/teams/{team}/containers/{name}/logs`                                                                                                                                            | same as cell logs                                                   | 100 / 1000                            | `data.hasMore`, `data.nextCursor`                                                                                      |
| `GET /api/v1/cells/{cell}/publications`                                                                                                                                                                   | `limit`, `before`                                                   | 50 / 200 (clamped)                    | `data.nextCursor` (revision)                                                                                           |
| `GET /api/v1/cells/{cell}/git-deploy/bindings`                                                                                                                                                            | `limit` (1–500), `before`, filters `installationId`, `connectionId` | 500 / 500                             | `data.nextCursor` (binding id)                                                                                         |
| `GET /api/v1/cells/{cell}/hostnames/external`                                                                                                                                                             | `limit` (1–500), `cursor`                                           | all rows when unpaged; 500 when paged | `data.nextCursor` when paged                                                                                           |
| `GET /api/v1/cells/{cell}/teams/{team}/workers/{name}/git-deploy/jobs`                                                                                                                                    | `limit` (1–100), `before`, filters `commit`, `status`               | 20 / 100                              | `data.nextCursor` (deployment id)                                                                                      |
| `GET /api/v1/cells/{cell}/teams/{team}/workers/{name}/durable-object-classes/migrations`                                                                                                                  | `before`                                                            | 50 / 50                               | `data.nextCursor` (migration id)                                                                                       |
| `GET /api/v1/backups/volumes/{volumeId}/history`                                                                                                                                                          | `limit` (1–1000), `cursor`, `filter`                                | 100 / 1000                            | `data.nextCursor` (stable `(created_at desc, id desc)` cursor; `null` at end)                                          |
| `GET /api/v1/system/extensions`                                                                                                                                                                           | `limit` (1–500), `cursor`                                           | 100 / 500                             | `data.hasMore`, `data.nextCursor` (extension id; `null` at end)                                                        |
| `GET /api/v1/git-deploy/available-installations`, `GET /api/v1/git-deploy/installations/{installationId}/catalog`, and the two team-scoped `.../containers/git-deploy/installations[/.../catalog]` routes | `page`                                                              | page 1; 100 rows per page             | `data.nextPage` (`null` at end)                                                                                        |

### Capped collections with a truncation signal

| Endpoint                                                                                                                                                                                                                                                                                                | Cap                                                                                       | Signal                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------ |
| `GET /api/v1/cells/{cell}/cell-ops`, `GET /api/v1/cells/{cell}/d1-ops`                                                                                                                                                                                                                                  | 200 rows, oldest first                                                                    | `data.truncated`         |
| `GET /api/v1/cells/{cell}/kv/namespaces/{namespaceId}/ops`, `GET /api/v1/cells/{cell}/r2/buckets/{bucketName}/ops`, `GET /api/v1/cells/{cell}/d1/databases/{databaseId}/ops`, `GET /api/v1/cells/{cell}/teams/{team}/workers/{name}/workflows/{workflow}/ops`, `GET /api/v1/cells/{cell}/analytics/ops` | 100 rows, newest first                                                                    | `data.truncated`         |
| `GET /api/v1/cells/{cell}/d1/databases/{databaseId}/promotions`, `GET /api/v1/cells/{cell}/teams/{team}/browser-run/runs`, `GET /api/v1/cells/{cell}/teams/{team}/containers/{name}/exec`                                                                                                               | 50 rows, newest first                                                                     | `data.truncated`         |
| `GET /api/v1/cells/{cell}/teams/{team}/cache/purges`                                                                                                                                                                                                                                                    | 20 rows, newest first                                                                     | `data.truncated`         |
| `GET /api/v1/cells/{cell}/teams/{team}/workers/{name}/workflows/{workflow}/instances`                                                                                                                                                                                                                   | 100 rows, newest first                                                                    | `data.truncated`         |
| `GET /api/v1/cells/{cell}/teams/{team}/workers/{name}/versions`                                                                                                                                                                                                                                         | 100 newest versions, plus the active version when outside that window                     | `data.truncated`         |
| `GET /api/v1/cells/{cell}/teams/{team}/workers/{name}`                                                                                                                                                                                                                                                  | embedded `versions` capped at 50 newest, plus the active version when outside that window | `data.versionsTruncated` |
| `GET /api/v1/backups/volumes`                                                                                                                                                                                                                                                                           | 2000 volumes and, independently, 2000 orphan archives                                     | `data.truncated`         |
| `GET /api/v1/backups/volumes/{volumeId}/history`                                                                                                                                                                                                                                                        | cursor paginated (see above)                                                              | `data.nextCursor`        |
| `GET /api/v1/backups/volumes/{volumeId}/restores`                                                                                                                                                                                                                                                       | 100 rows, newest first                                                                    | `data.truncated`         |
| `GET /api/v1/system/extensions/{id}/credentials`                                                                                                                                                                                                                                                        | 200 rows, newest first, revoked included                                                  | `data.truncated`         |
| `GET /api/v1/extensions/nav`                                                                                                                                                                                                                                                                            | 200 live registrations, ascending extension id; offline and stale rows excluded first     | `data.truncated`         |

`GET /api/v1/backups/volumes` also accepts `volumeIds`, a comma-separated exact
lookup of at most 200 volume IDs. The lookup filters both the volume list and
orphan-archive list before their caps, so a detail page can inspect volumes
that are outside the first 2,000 rows of the global inventory.

### Existing fixed caps without a truncation signal

These older endpoints have fixed caps but no `truncated`/continuation marker yet;
callers must treat a result at the cap as potentially incomplete. They are
registered as `capped` with `signal: "unreported"` in the pagination registry and
are candidates for cursor pagination or a truncation marker:

- 200 rows: `GET /api/v1/api-keys`, `GET /api/v1/auth/member-api-keys`,
  `GET /api/v1/invites`, `GET /api/v1/backups`.
- 500 rows: `GET /api/v1/member-api-keys`.
- 100 rows: `GET /api/v1/auth/sessions`, `GET /api/v1/backup-destinations`,
  `GET /api/v1/cells/{cell}/teams/{team}/containers/{name}/deployments`.
- 200 rows: `GET /api/v1/cells/{cell}/teams/{team}/workers/{name}/git-deploy/previews`,
  `GET /api/v1/cells/{cell}/teams/{team}/containers/{name}/git-deploy/previews`,
  `GET /api/v1/cells/{cell}/teams/{team}/workers/{name}/version-previews`.
- 50 rows: notification delivery histories
  (`GET /api/v1/notifications/channels/{channelId}/deliveries` and the team-scoped
  sibling).
- 10000 applied rows: `GET /api/v1/cells/{cell}/d1/databases/{databaseId}/migrations`;
  `GET .../migrations/status` caps applied at 10000 and pending/failed at 50 each.
- Caller-selected limits: `GET .../d1/databases/{databaseId}/insights` (`limit`
  default 50, max 100) and `GET /api/v1/teams/{team}/analytics` (`top` max 50).
- Embedded legacy caps: container declaration history 20 rows on
  `GET /api/v1/cells/{cell}/containers/{className}`; git deployment job events
  500 rows on `GET .../git-deploy/jobs/{jobId}`; invocation logs 1000 rows on
  `GET /api/v1/observability/invocations/{id}`; edge-security event sample 200
  rows on `GET /api/v1/teams/{team}/edge-security`.

### Complete collections

Resource lists whose cardinality is bounded by team quotas, resource limits or
configuration and fits within the scale envelope (for example cells, teams,
workers, KV namespaces, queues, D1 databases, R2 buckets, worker hostnames,
vars/secrets key lists, workflow declarations, route catalogs and worker
API-token inventories) return every matching row without a `limit` or cursor.
Adding a new collection of this kind requires a `complete` decision with a
reason; it must be revisited if its cardinality stops being bounded or can
exceed 2,000 rows or 5 MiB in one listing scope, at which point it must move to
cursor pagination. Inherently unbounded collections never qualify as `complete`;
see the scale envelope above.

## OpenAPI document

[`docs/openapi.json`](openapi.json) is an OpenAPI 3.1 description of every
stable `/api/v1` operation. The running plane serves the same bytes at
`GET /api/v1/openapi.json` while every optional feature is enabled. Operations
owned by an explicitly disabled feature are omitted from the runtime document
until the feature is re-enabled; core operations remain documented.

- **Source.** It is generated from the live Hono route table, so a registered
  route cannot be missing from it. The request bodies of the typed operations
  (`x-openflare-typed: true`) are the zod validators that the handlers run.
  Their response schemas sit in `apps/plane/src/openapi/schemas.ts`,
  `apps/plane/src/openapi/resourceSchemas.ts` and the per-domain contract
  modules under `apps/plane/src/openapi/contracts/`, composed by
  `apps/plane/src/openapi/registry.ts` and kept next to the route modules'
  mappers. The other operations document only their path,
  parameters, auth and scope, with a generic `{data}` envelope. Text in this
  file stays the reference for behaviour.
- **Scope.** The scope comes from `staticScopeRequirement`, the classifier
  that `authorizeApiKey` enforces. Two extensions carry it:
  - `x-openflare-scope` lists the alternative API-key scopes for the
    operation.
  - `x-openflare-scope-check` says how they apply: `scope`, `deferred`,
    `op-kind` (see the operation table below), `any-key` or `master-only`.

  The `master-only` operations, mainly `/api/v1/api-keys*` and cell/node
  administration, also carry `x-openflare-master-only: true`. Their `security`
  lists only the `adminToken` scheme. Other operations accept `adminToken` or
  `apiKey` (`ofk_…`). Member API keys (`ofp_…`) use a subset of the resource scope vocabulary (see [Member API keys](#member-api-keys)) and remain constrained to the owning member's current teams and roles.

- **Exclusions.** Only `/api/v1` is described, so `/api/internal/*` is out:
  that covers the cell API ([api.md](api.md)) and the git-runner queue
  (`/api/internal/git-deploy/*`), as are the forge webhook receivers under
  `/api/integrations/*`. Three `/api/v1` routes are also left out, each
  listed in `OPENAPI_EXCLUSIONS` with its reason:
  - `DELETE /api/v1/cli-auth/pending` (bulk revocation incident response for
    the `of login` handshake; the pending-request, approve and exchange routes
    are documented)
  - `GET /api/v1/cells/{cellId}/render-inputs` (the cell-controller's
    decrypted inputs)
  - `GET /api/v1/cells/{cellId}/certificates` (cell-side certificate material,
    including private keys)

  `apps/plane/src/openapi.unit.test.ts` fails when an `/api/v1` route is in
  neither the document nor the exclusion list.

- **Auth decision.** `GET /api/v1/openapi.json` sits behind the normal
  `/api/v1` authentication rather than being public, the same as the surface
  it describes. The master token, a console member credential, a valid member API key and any valid
  operator API key can read it, however narrow the key's scopes (as with
  `/api/v1/identity`). Per-worker `ofw_` tokens cannot. The document holds no
  tenant data. It is still gated because it maps the whole admin surface of a
  deployment, including operator-only routes, and an anonymous caller has no
  use for that.
- **Checks.**
  - `pnpm sync:openapi` regenerates the file.
  - `pnpm check:openapi` (CI quality lane) fails when the committed file has
    drifted from the routes.
  - On pull requests, `scripts/openapi-diff.mjs` compares the head file with
    the base branch's committed copy. It fails on:
    - removed operations or 2xx responses
    - removed response fields, or fields that are no longer required
    - newly required request fields, parameters or bodies
    - fields dropped from a request schema that rejects unknown fields

    Additions pass. To ship an intentional break, label the PR `api-breaking`.
    Run the check locally with `pnpm check:openapi-breaking --base-ref
origin/main`.

The spec can feed other consumers:

- **`of` CLI (Rust, `becool/openflare`).** It can fetch
  `GET /api/v1/openapi.json` with its stored credential, or vendor the file at
  a pinned plane revision. With the file it can do three things:
  - generate request and response types, for example with `progenitor` or
    `openapi-generator`'s Rust client
  - check that a command's route still exists before calling it
  - explain a 403 by showing the operation's `x-openflare-scope` next to
    `GET /api/v1/identity`'s `key.scopes`
- **MCP.** The `/mcp` `search` catalog is still built from the same route
  table (`apps/plane/src/mcp/catalog.ts` and `operationId`/`tags` share code
  with the document). It can embed the OpenAPI `requestBody`/`responses` for
  the typed operations and `x-openflare-scope`, so `execute` code can build
  valid bodies and skip calls its delegated key would be refused. Any
  external MCP or agent client can load the served document directly.

## Resources

### Resume a template deployment

Administrators can add `template` and a UUID `creationKey` to `POST /api/v1/cells/{cell}/workers`. The templates are `hello`, `json-api`, `redirect`, `cron`, `durable-object`, `container`, `kv-d1`, `analytics-engine`, `r2`, `workflow` and `queue`. The `cron` template deploys a `scheduled()` handler with an `every-5-min` cron trigger (`*/5 * * * *`). The `durable-object` template declares a `Counter` class and binds it as `COUNTER`. The `analytics-engine` template binds `ANALYTICS` to a dataset named after the Worker (hyphens become underscores); datasets are created on first write, so nothing is provisioned. The `r2` template binds `BUCKET` to a bucket named `<worker-name>-bucket`, provisioned when the template deploys. The `workflow` template declares an `OrderWorkflow` workflow (binding `ORDER_WORKFLOW`) whose first version starts instances from `POST /start` and reports them at `GET /status?id=`; the declaration is provisioned when the template deploys. The `queue` template binds `QUEUE` to a queue named `<worker-name>-queue` and registers the same Worker as its consumer on the first version: `POST /enqueue` sends the request body, and the `queue()` handler logs and acknowledges each message. A cell without the capabilities a template needs (`workflows` for `workflow`; `d1` and `queue` for `queue`) refuses the create before any Worker row exists. Worker creation snapshots the source, entrypoint and compatibility date. Unlike the worker-scoped routes, the create route carries the team in the body as `teamId`; `creationKey` is a client-generated UUID used only for create idempotency. A Worker with an unfinished template reports status `PENDING_TEMPLATE` and exposes `pendingTemplate` in the Worker list, details and create response. In addition to `name` and the server-issued `attemptId`, it includes `deploy` with the exact `{method, path, body}` needed to resume from another client.

`POST /api/v1/cells/{cell}/teams/{team}/workers/{name}/template-deployment` accepts `{"attemptId":"<uuid>"}`. Success returns the original `versionId` and signed publication `revision`, with 201 on creation and 200 on replay. It also returns `deploymentState.path`, the revisioned readiness poll for that publication. The transaction provisions KV/D1/R2/queues and workflow declarations when needed, activates the version and records the receipt. A failed publication rolls back the resource declarations and activation. An existing resource with the template's proposed name gives 409. A separate first deployment or replacement Worker also gives 409 on an unfinished attempt. Replaying an already completed attempt leaves subsequent deployments intact. Git imports use their existing job workflow.

Deploy, deploy-source, activate and template-deployment responses use the same `deploymentState` shape: `{revision, path}`. It is present whenever the mutation activated a version and published that cell revision (activation without a configured signing key has no publication to poll); poll `path` (a `GET` on `.../deployment-state?revision=<revision>`). `POST .../versions/{versionId}/activate` waits up to a bounded window (`PLANE_ACTIVATION_ACK_TIMEOUT_MS`, default 10 seconds; at most 60 seconds) for the cell controller to acknowledge the publication. It returns 200 with `activated: true` only after the cell reports `APPLIED` without a tenant failure targeting that Worker; a cell rejection or targeting tenant failure returns 409 `OF_ACTIVATION_REJECTED` with the failure code and detail in the error message. When the window expires first, it returns 202 with `activated: false`, the current ACK state in `publication`, and the same `deploymentState` pointer. Rollback uses the same activation route and behavior; the status pointer reports the publication's `ackStatus`, `ackReason` and targeting `ackTenantFailures`. In the deployment-state response, `publication` reports the control-plane publication state for the queried revision, while `readiness.hostnameReady` becomes true only after the newest applied cell publication contains the Worker with at least one enabled verified route and reports no failure targeting it; `readiness.routeCount` is the number of enabled verified routes in that applied publication, so a Worker with no ingress route is distinguishable from one still waiting for its route to converge. `readiness` always describes the newest applied publication for the cell, independent of the queried revision. `readiness.versionId` is the Worker version in that publication. Because `hostnameReady` can already be true for an earlier version, a specific rollout is converged only when `readiness.hostnameReady` is true and `readiness.versionId` matches the deployed `versionId`. Without `revision`, `publication` remains null, preserving the endpoint's original shape.

### Worker dependencies

`GET /api/v1/cells/{cell}/teams/{team}/workers/{name}/dependencies` lists direct references in both directions within that team and cell. Service and Durable Object bindings follow the selected version. Cross-Worker Workflow declarations are independent of version selection. Each entry includes the related Worker, direction, kind, binding, entrypoint or class, and the declaring version ID when applicable. An omitted service entrypoint selects the default export. Service props are private to deployment configuration. Selecting another version changes the references immediately. Pausing or deleting a referenced service target returns 409.

### Worker latency and execution limits

Both routes use `/api/v1/cells/{cell}/teams/{team}/workers/{name}` and allow scoped team readers.

- `GET …/usage/series?metric=latency&windowMs=86400000` returns UTC intervals with `count`, `sampledAtMs`, `meanMs`, `p50Ms`, `p99Ms` and `largestBoundMs`. For 1h, 24h and 7d windows the intervals are respectively one minute, one hour and one day. Reports enter by their sampling timestamp. The mean uses total wall seconds divided by total observed durations. Quantiles are finite upper bounds shared across all contributing pod histograms. With a positive count and a largest common bound, a null quantile exceeds that bound. A null count indicates no report for this Worker. A zero count records a reported empty histogram. Missing or expired reports cannot supply history. Samples from before the team's creation are never returned, so a recycled team id cannot read a previous incarnation's latency; the per-worker `metrics` aggregate clamps its window the same way. Omitting `metric` retains the traffic response.
- Traffic series points also carry `cpuMs` and `coldStarts` from per-worker meter entries. `cpuMs` is the worker's CPU time in milliseconds in that bucket; `coldStarts` counts generation launches that had no warm generation. A null value means no contributing meter entry reported the measurement (for example an older Runtime); a reported zero stays `0`. Larger steps sum only reported values, and a step with no reported measurement stays `null`.
- `GET …/limits` returns `activeVersionId`, `workerStatus`, four dimension records and the latest publication targeting that exact Worker/version pair, when available. Each record has its accepted range, platform default, recorded value, source, required capabilities and last reported capability support. A configured zero on the two count dimensions declares no workerd budget. A value matching the platform default emits no explicit runtime limit. No active version or missing historical data yields an unrecorded value. Upload or activate a version to change limits. A cell with reported capabilities must advertise `quotas` for positive overrides and `quotasOutboundConnections` for any non-default outbound value. Cells that have never reported capabilities retain legacy admission. The Worker endpoint does not measure individual limit trips.

### Monthly team usage

`GET /api/v1/teams/{teamId}/usage?month=YYYY-MM` returns one UTC calendar month across all cells. The default is the current month. Administrators and members with a current grant for the team can read it. Administrators can update thresholds through the existing team PATCH endpoint.

- `start` is inclusive and `end` exclusive. Entries are assigned by meter window start for requests and cell report timestamp for CPU. A window that straddles midnight belongs to one month. `asOf` bounds observations for the current month.
- `requests` and `cpuMs` contain `used`, the current `limit`, and the first and last reported sample times. Counters are decimal strings to preserve precision. Missing input returns null. Tenant CPU deltas across pods are summed before rounding to milliseconds. Gaps count only the usage actually reported.
- `currentWorkers` counts the team's current catalog entries across cells, including when viewing an older month. `workers` breaks down observed traffic by cell and Worker. `subrequests` contains the kinds published by the meter. Individual Worker CPU and cold starts are exposed in the usage series when Runtime meter entries report them; the pinned Runtime does not yet emit those measurements.
- For comparable measures, `status` is `below`, `near` (at least 80%), `at_limit`, or `over`. Missing measurements or limits have a null status. Historical request and CPU totals have no threshold status because old quota settings are not versioned. The request and CPU thresholds are advisory and compute no charges; `workersMax` and `previewsMax` are enforced limits.
- The metrics sweep preserves each team's CPU delta, cell and sample timestamp when it expires a raw pod report. These accounting rows survive raw retention and are removed on team deletion. Reports already purged before upgrade cannot be reconstructed. Replayed windows contribute once.

### Traffic analytics

Per-hostname traffic analytics are collected by the cell runtime and stored by
the plane. The cell counts completed responses in memory and pushes minute
snapshots to `POST /api/internal/clusters/{cell}/of/traffic` with its cell
token. That endpoint is the runtime channel, not an operator API.

The collector runs in the cell-controller (`[traffic_analytics]` in
`cell-controller.toml`) and drains the of-host loopback
`/internal/traffic/collect` endpoint. Both containers read the same
`OF_TRAFFIC_ANALYTICS_TOKEN` (Kubernetes: of-secrets key
`traffic-analytics-token`); when it is unset, of-host mounts no route and the
collector stays off. Installs that predate the key get it add-only during an
in-panel upgrade, from `node scripts/all-in-one-setup.mjs --upgrade-env`, or
from a re-run of the installer; an explicitly empty value remains an opt-out.

| Method | Path                                        | Purpose                                             |
| ------ | ------------------------------------------- | --------------------------------------------------- |
| GET    | `/api/v1/teams/{teamId}/analytics`          | time series plus top paths/countries/status/methods |
| GET    | `/api/v1/teams/{teamId}/analytics/settings` | Top Paths setting of each project                   |
| PUT    | `/api/v1/teams/{teamId}/analytics/settings` | turn Top Paths on or off for one project            |

`GET …/analytics` accepts `hostname`, `from`, `to` (epoch milliseconds),
`granularity` (`minute`, `hour` or `day`) and `top` (1–50, default 10). The
range defaults to the last 24 hours. Minute and hour granularity read the
48-hour minute retention and are limited to a 48-hour range; every total and
dimension comes from those same aligned minute buckets, including when a
completed day's rollup already exists. Day granularity reads daily rollups
and can cover 400 days; today is answered from the current minute buckets.
Ranges are aligned outward to whole buckets. When
`hostname` is omitted, the fan-out is limited to 100 attached hostnames;
above that cap the request is rejected and a hostname must be selected.

`data.totals` contains `requests`, `bytesIn`, `bytesOut`, `visitors`,
`requestsByStatus` and `requestsByMethod`. `points`, `hosts`, `topPaths` and
`topCountries` carry the same dimensions per bucket, host and top-N row. The
request is refused when the hostname is not currently attached to the team.
Analytics belong to one hostname claim rather than to the DNS name forever:
deleting or releasing the claim deletes its minute and daily rows, a later
claim starts with empty analytics, and a late cell snapshot whose bucket
predates that claim is dropped instead of being attributed to the new owner.

- `approximate` is true when the runtime hit a cardinality or memory cap and
  folded low-volume keys into `other`. It is never hidden as exact data.
- Paths are normalized by the runtime: numeric, UUID, hash-like and long
  opaque segments become `:id`, queries are dropped, and at most 2000 distinct
  paths per host-minute are kept.
- Visitors are salted hashes. The salt rotates every UTC day and is never
  persisted, so a visitor is distinct per day and cannot be correlated across
  days. Raw client addresses are never sent to the plane.
- Country data comes from the runtime's vendored GeoIP database. Lookup
  failures are reported as `unknown`.

Top Paths is on by default and set per project, on the Worker's **Analytics**
page or under **Project settings** in the console. A project with no setting row
is on; a hostname whose Worker or container belongs to no project never stores
paths. Turning it off stops storing the path dimension and deletes that
project's stored path rows instead of only hiding them; the PUT response reports
the deleted count.

Retention is controlled by `PLANE_TRAFFIC_MINUTE_HOURS` (default 48) and
`PLANE_TRAFFIC_DAY_DAYS` (default 400), or `0` to keep the data. Minute rows
in the current and two previous UTC days are always retained until their
daily rollup window has closed; buckets before the start of yesterday are
dropped at ingest because their complete minute set may already have been
pruned. The retention sweep first recomputes completed host-days that need a
rollup, then prunes old minutes and daily rows. Re-sending the same snapshot
is idempotent: minute rows are replaced and daily rollups are recomputed,
never added.

### Resource metric history

Add `?history=1h`, `24h`, or `7d` to a resource's GET stats endpoint. The window ends at request time. Within each UTC interval the API returns the latest observation, with a 5-minute, 1-hour, or 6-hour interval respectively. For a Durable Object class with multiple declaring Workers, supply `workerId`.

| Path relative to `/api/v1/cells/{cell}`                     | Gauges                                                                                                                                  |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `/d1/databases/{id}/stats`                                  | Size in bytes, page count, page size, table and index counts                                                                            |
| `/queues/{id}/stats`                                        | Backlog count and bytes, visible, in flight, delayed, dead letters, oldest message age and effective message retention at sampling time |
| `/durable-objects/{class}/stats`                            | Observed instance count and storage bytes for one class                                                                                 |
| `/teams/{team}/workers/{worker}/workflows/{workflow}/stats` | Observed instance count and storage bytes for one workflow                                                                              |
| `/r2/buckets/{name}/stats`                                  | Object count and size in bytes from completed bucket scans                                                                              |

`data` contains `period`, `sinceMs`, `untilMs`, `intervalMs` and ascending `points`. Each point includes `startMs`, `sampledAtMs`, `values` and `partial`. The last three fields are null for an empty interval. An individual gauge may be null if unavailable. A measured zero is retained. A partial sample means the cell capped that scan. The first and last intervals may cover part of a UTC interval.

Report-based history starts on upgrade and is kept in the plane's SQLite metrics store and follows the per-bucket retention settings (`PLANE_METRICS_<BUCKET>_RAW_HOURS`, `_5M_DAYS`, `_1H_DAYS`; defaults 48 hours, 30 days and 365 days). `PLANE_METRICS_RETENTION_DAYS` is deprecated and ignored. R2 history reads completed operations retained under `PLANE_OPS_RETENTION_DAYS`, including earlier scans. For older scan results without a sample timestamp, it uses the operation creation time. Reading R2 history does not enqueue an operation.

### Personal access

Instance administrators manage team memberships under Settings → Team members,
and a team owner can manage the memberships of its own team. A login can
hold different roles in different teams. The credential is shown once at creation
or rotation and is not recoverable later. If that response is lost, an operator
must rotate the member credential again and capture that response: rotation
revokes the member's sessions and personal API keys, so the second
operator-mediated rotation is the documented lockout recovery path.
Use it with the login to sign in to the console, or as a Bearer
token against the management API. Console-session (and deprecated Basic-auth)
mutations require `X-OpenFlare-Console-Request: 1`.

| Method       | Path                                           | Request or result                                                               |
| ------------ | ---------------------------------------------- | ------------------------------------------------------------------------------- |
| GET / POST   | `/api/v1/members`                              | List accounts and grants, or create with `{login, teamId, role}`                |
| POST         | `/api/v1/members/{login}/rotate`               | Replace the credential and return the new value                                 |
| DELETE       | `/api/v1/members/{login}`                      | Revoke all access and reserve the audit identity                                |
| GET          | `/api/v1/teams/{team}/members`                 | List the memberships of one team                                                |
| PUT / DELETE | `/api/v1/teams/{team}/members/{login}`         | Grant or change `{role}`, or remove the membership                              |
| DELETE       | `/api/v1/members/{login}/mfa`                  | Clear the member's second factors (app, passkeys, recovery codes), end sessions |
| GET          | `/api/v1/identity`, `/api/v1/identity/workers` | Introspect the caller's credential, or list the Workers visible to that member  |

A `viewer` can read team Worker logs, metrics and deployment state. A `deployer`
can also read Worker source and deploy code with the current configuration. A
team `owner` inherits every deployer capability in that team and can also list
and change that team's memberships and its member container-deploy policy.
Team owners cannot create, rotate or revoke member accounts, manage console
users, or change team quotas/plans; those stay with the instance owner/admin.
See [the authorization inventory](security/authorization-inventory.md) for the full permission matrix,
first-owner upgrade rule and ownership-transfer/last-owner rules. Versions and
publications attribute member deployments to `member:<login>`. A role change
applies to subsequent requests. Publication also checks the credential and role
inside its transaction.

### Second factor

Console principals (the admin and members) can add a TOTP authenticator app
and passkeys (WebAuthn). Enrolling, removing, renaming and regenerating need a
console session (`Authorization: Session <ofs_…>`, sent by the console
server); Bearer callers get `403 OF_CONSOLE_SESSION_REQUIRED`.
A proof goes in the body as `{method: "totp" | "recovery", code}` or
`{method: "passkey", response}`, where `response` is the browser's WebAuthn
assertion for a challenge from `POST /api/v1/auth/verify/options`.

| Method | Path                                | Request or result                                                                                                                      |
| ------ | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/v1/auth/mfa`                  | `{totp: {enrolled, confirmedAt, pendingExpiresAt}, passkeys: {available, rpId, origin, unavailableReason, max, items}, recoveryCodes}` |
| POST   | `/api/v1/auth/mfa/totp`             | `{password}`: start enrollment, returns `{secret, otpauthUri, expiresAt}` (pending for 10 minutes; 409 when a factor is confirmed)     |
| POST   | `/api/v1/auth/mfa/totp/confirm`     | `{code}`: confirm, return `recoveryCodes` once (10 for the first factor, else none) and a new `token` for an `aal: 2` session          |
| DELETE | `/api/v1/auth/mfa/totp`             | proof: remove the app; when it was the last factor, also the recovery codes and the principal's other sessions (`sessionsRevoked`)     |
| POST   | `/api/v1/auth/mfa/passkeys/options` | `{password}`: registration options (challenge valid for 5 minutes); `409 OF_PASSKEYS_UNAVAILABLE` without `CONSOLE_PUBLIC_ORIGIN`      |
| POST   | `/api/v1/auth/mfa/passkeys`         | `{nickname, response}`: register; returns the `passkey`, `recoveryCodes` (first factor only) and a new `token` for an `aal: 2` session |
| PATCH  | `/api/v1/auth/mfa/passkeys/{id}`    | `{nickname}`: rename                                                                                                                   |
| DELETE | `/api/v1/auth/mfa/passkeys/{id}`    | proof: remove one passkey; the last factor also clears recovery codes and other sessions, as for the app                               |
| POST   | `/api/v1/auth/mfa/recovery-codes`   | proof: replace the recovery codes and return the new ones once                                                                         |
| POST   | `/api/v1/auth/verify/options`       | `{purpose: "sign_in" \| "step_up"}`: assertion options for the principal's passkeys (challenge valid for 5 minutes)                    |
| POST   | `/api/v1/auth/verify`               | proof on a pending session: returns a new `token` for an `aal: 2` session; the pending one is revoked                                  |

Passkeys need `CONSOLE_PUBLIC_ORIGIN` on the plane (see
[console.md](console.md#passkeys-and-console_public_origin)): its host is
the relying party ID and it is the only accepted origin. Registration and
every assertion require user verification; attestation is `none`. A
challenge is bound to the session and purpose that asked for it, and is
deleted when a response presents it, whether or not that response holds.
Nicknames are required (1–64 characters) and unique per principal, ignoring
case; a principal holds at most 20 passkeys. A passkey whose signature counter
goes backwards is refused (`401 OF_SECOND_FACTOR_INVALID`) unless the
authenticator always reports zero. Registration errors: an expired or reused
challenge is `409 OF_PASSKEY_CHALLENGE_INVALID`, a response that does not
verify is `400 OF_PASSKEY_REGISTRATION_FAILED`, and `409` with
`OF_PASSKEY_LIMIT`, `OF_PASSKEY_ALREADY_REGISTERED` or
`OF_PASSKEY_NICKNAME_TAKEN` for the limits above.

**Passwordless sign-in.** A principal whose passkey is discoverable can
sign in with it alone, without a login or password:

| Method | Path                           | Body / response                                                                                                                    |
| ------ | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| POST   | `/api/v1/auth/passkey/options` | `{}`: `{options, pendingId, expiresAt}`: usernameless request options (no `allowCredentials`), valid for 5 minutes                 |
| POST   | `/api/v1/auth/passkey/sign-in` | `{pendingId, response}`: the same envelope as `POST /api/v1/auth/sign-in`, for an `aal: 2` session (`secondFactorRequired: false`) |

Both need no credential and refuse any `Authorization` header but the master
bearer (`403 OF_SIGN_IN_AUTHORIZATION_REFUSED`), and both answer
`409 OF_PASSKEYS_UNAVAILABLE` without `CONSOLE_PUBLIC_ORIGIN`. The challenge
works once and only with its `pendingId`: a used, expired or foreign one is
`401 OF_PASSKEY_SIGN_IN_EXPIRED`. Any other refusal (unknown passkey, wrong
or missing user handle, no user verification, counter regression, disabled
user) is `401 OF_PASSKEY_SIGN_IN_FAILED`; the reason is only in the audit
log. Failures count against the password sign-in limits and lockout
(`429 OF_SIGN_IN_RATE_LIMITED`). A passkey that the authenticator did not
store as discoverable is never offered by the browser; such a principal signs
in with its password and the passkey as the second step.

After a password sign-in, `POST /api/v1/auth/sign-in` and
`GET /api/v1/auth/session` report `secondFactorRequired: true` while the
session still needs verifying, with `secondFactorMethods` listing what the
principal can use (`passkey`, `totp`, `recovery`); until then every other route answers
`403 OF_SECOND_FACTOR_REQUIRED`. Enrollment (app or passkey) needs the current password (for a
member, its `ofm_` credential); a wrong one is `401 OF_REAUTH_FAILED`. Wrong
codes and passkey responses get `401 OF_SECOND_FACTOR_INVALID`. Attempts are counted before they are
checked, per principal and client address (five in five minutes) and per
principal across all addresses (50 in an hour, then a lock from 15 minutes
doubling to a day, which locks every address and sends the
`auth.second_factor.locked` notification); past either, `429
OF_SECOND_FACTOR_RATE_LIMITED` with `Retry-After`. A member's or a Basic-authenticated admin's legacy Basic
credential stops working once that principal has a factor
(`401 OF_BASIC_AUTH_DISABLED`).

Once a member has a confirmed second factor, its `ofm_` credential only signs
in to the console. As a Bearer token (directly or through the console) it gets
`403 OF_MEMBER_CREDENTIAL_REQUIRES_SESSION`, audited as
`auth.member_credential.refused`, and the MCP OAuth authorize page refuses it
too. Confirming the factor also revokes the member's MCP OAuth tokens and
unredeemed codes made from the credential, and removing the factor (by the
member or a master reset) revokes them again and makes the credential usable
once more. Before a member turns on two-factor authentication, scripts that
use its `ofm_` credential can move to a member API key (`ofp_`) created by the
member in the console security settings. Members without a factor are
unaffected. The admin token and API keys are
not asked for a second factor. See
[security/authorization-inventory.md](security/authorization-inventory.md#second-factor).

#### Step-up

A verified console session can be asked to confirm its second factor again
before a protected action. The policy chooses, per catalog action, `off`,
`grace` (a confirmation within the last `graceMinutes`, 1–60, default 5,
covers it) or `always` (each request needs its own confirmation).

| Method | Path                           | Request or result                                                                                               |
| ------ | ------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/v1/auth/step-up/actions` | the action catalog by category: `id`, `label`, `risk`, `recommended`, `alwaysProtected`                         |
| GET    | `/api/v1/auth/step-up/policy`  | `{preset, requireEnrollment, signInRequired, graceMinutes, memberBearerAllowed, actions, updatedAt, updatedBy}` |
| PUT    | `/api/v1/auth/step-up/policy`  | `{preset}` to reset every action, or a partial update of the fields above; always protected, audited            |

The policy routes need the master token or the admin's console session
(`403 OF_STEP_UP_MASTER_ONLY` otherwise); always-protected actions cannot be
set to `off` (`400 OF_STEP_UP_ALWAYS_PROTECTED`). With no policy stored the
`recommended` preset applies; it protects CLI login approval, API key
creation and MCP consent among others.

A request that needs a confirmation gets `403 OF_STEP_UP_REQUIRED` with
`action`, `label`, `mode`, `resource` and `methods` (`passkey`, `totp`,
`recovery`; empty when the credential cannot confirm, such as a member's
`ofm_` credential unless `memberBearerAllowed`). Confirm with
`POST /api/v1/auth/verify` and `{purpose: "step_up", action, resource}` plus
a proof as above; a passkey answers a challenge from
`POST /api/v1/auth/verify/options` asked with the same purpose, action and
resource. The session keeps its token. For an `always` action the answer
carries `stepUpToken` (`ofsu_…`): send it once as `x-openflare-step-up` on
the retried request, within two minutes; it is bound to the session, the
action and the request path. The console does all of this through its
"Confirm it's you" dialog. The master token, API keys, worker tokens and MCP
calls are not asked.

With `requireEnrollment` (`admin` or `everyone`), a session whose principal
has no factor can only manage its sessions and enroll one; anything else is
`403 OF_ENROLLMENT_REQUIRED`, and `GET /api/v1/auth/session` reports
`enrollmentRequired: true`. See
[security/authorization-inventory.md](security/authorization-inventory.md#step-up).

### Operator API keys and scopes

`GET/POST /api/v1/api-keys` and `PATCH/DELETE /api/v1/api-keys/{id}` manage
plural operator credentials. Key management always requires the master admin
token, including for a key with `*` scope. The same holds for every other
credential-issuing route: the cell pull token (`POST /api/v1/cells/{cellId}/token`),
edge-router tokens (`/api/v1/edge/tokens*`) and per-worker `ofw_` tokens
(`.../workers/{name}/api-tokens*`) answer 403 `OF_CREDENTIAL_MASTER_ONLY` to
any API key, member or worker token. Extension credential administration
(`/api/v1/system/extensions*`) is likewise master-only. Plaintext is returned only by the
create call; the plane stores only its SHA-256. Keys can carry any combination
of `<resource>:read` and `<resource>:write` scopes for `workers`, `kv`, `d1`,
`r2`, `queues`, `k2`, `hyperdrive`, `pg`, `workflows`, `durable-objects`,
`domains`, `cells`, `teams`, `backups`, `edge`, `git-deploy`, `assets`, `projects`,
`containers`, `browser-run`, `notifications`, `log-exports`, `observability`, `vectorize`, `flagship`,
`features` and `system`, or `*`
for full resource access. The scope each operation needs is published per
operation in the [OpenAPI document](#openapi-document) as `x-openflare-scope`. Write does not imply read.
`system` covers plane-wide system administration (`/api/v1/system/settings` and
`/api/v1/maintenance/prune`), but not opaque extension configuration under
`/api/v1/system/extensions/*/config/*`, which stays owner/admin-master-only;
read-only helpers map to the resource they serve
(`/api/v1/cron/preview` and `/api/v1/worker-compatibility` need `workers:read`,
`/api/v1/metrics/host` needs `observability:read`, and
`/api/v1/enrollment-info` needs `system:read`), and
`/api/v1/backup-destinations` belongs to the `backups` resource. `GET
/api/v1/features` uses `features:read`; writes under `/api/v1/system/features`
are installation policy and stay master-only even for `features:write` or `*`.
`GET /api/v1/teams/{teamId}/features` is the scoped effective-state read and
also uses `features:read`; its impact preview and override write are team
governance, not API-key operations. The master-only set and its classification are in
[security/authorization-inventory.md](security/authorization-inventory.md#master-only-classification).

### Extension credentials and registry

Out-of-process plane extensions authenticate with ordinary `ofk_` API keys
that are bound to one extension id. The binding is attribution, not extra
power: on `/api/v1` the key passes the same resource-scope matrix above, it
cannot use credential-issuing or master-only routes even with `*`, and it is
never shown or mutable through `/api/v1/api-keys*`. Every registration
channel endpoint under `/api/internal/extensions` accepts only a bound
credential for the same extension id.

| Method | Path                                                        | Purpose                                                                           |
| ------ | ----------------------------------------------------------- | --------------------------------------------------------------------------------- |
| GET    | `/api/v1/system/extensions`                                 | master-only inventory, cursor-paginated by extension id; includes `identityKeyId` |
| DELETE | `/api/v1/system/extensions/{id}`                            | master-only deregistration; revokes every bound credential atomically             |
| GET    | `/api/v1/system/extensions/{id}/credentials`                | master-only credential inventory; metadata only, never the token or its hash      |
| POST   | `/api/v1/system/extensions/{id}/credentials`                | master-only credential mint; plaintext `token` is returned once                   |
| DELETE | `/api/v1/system/extensions/{id}/credentials/{credentialId}` | master-only revocation of one credential                                          |

Credential creation uses the operator-key input `{label, scopes, expiresAt?}`;
`scopes` are chosen from the `<resource>:read` / `<resource>:write` values
listed above (or `*` for ordinary resource access). Creation and revocation
are the high-risk step-up action `system.extensions.credentials`;
deregistration is `system.extensions.deregister`. Extension credentials do
not themselves receive step-up challenges because machine credentials are
outside interactive step-up enforcement.

Deregistration always revokes the extension's live credentials, including
credentials minted for an id that never registered: credentials are
provisioned before the first registration, and one that leaks before then must
not survive deregistration. The response is `{deregistered, credentialsRevoked}`;
`deregistered` is `false` when no registration existed. It answers `404
OF_EXTENSION_NOT_FOUND` only when there was neither a registration nor a live
credential.

`GET /api/v1/system/extensions/{id}/credentials` is the only inventory of
extension credentials, which `/api/v1/api-keys` never lists. It returns
`{credentials, truncated}`, newest first and revoked rows included, at most 200
rows. Each entry carries `id`, `extensionId`, `label`, `scopes`, `createdAt`,
`expiresAt`, `lastUsedAt`, `revoked` and `revokedAt`; the plaintext token and
its hash are never returned. Like the inventory, it is a metadata read without
a step-up action.

`POST /api/internal/extensions/register` is idempotent. Its strict v1 body is
`{id, displayName, version, extensionApi, manifest}`; `manifest` may declare
`features`, `navItems` and `ui.basePath`, rejects unknown fields at every
level, and rejects ids reserved by core features. Each feature is
`{id, stage, name, description, navItems?, consoleRoutes?}`: `id` is the local
feature name, exposed in the feature registry as `ext.<extensionId>.<id>`;
`stage` is `beta` or `labs`; `name` and `description` are maps from locale tag
to non-empty text; `navItems` references manifest nav item ids; and every
`consoleRoutes` entry must live under `/ext/<extensionId>/`. The credential
must belong to `id`. An unsupported extension API major answers `409
OF_EXTENSION_API_UNSUPPORTED` with `details.supportedRange` (`minMajor` and
`maxMajor`). A successful response returns `{installationId, extensionApi}`
plus the stored extension record, so the extension does not need an owner-only
installation read.

Extension features are merged into the resolved feature list at read time,
default off, and use the unchanged `plane_feature_overrides` table for
instance overrides. They are beta or labs, instance-scoped, and cannot shadow
core feature ids. An enabled extension feature is `unavailable` with reason
`extension_missing` when the extension is not registered, `offline` or
`unhealthy`; a `degraded` extension keeps its features available and exposes
its `statusReason` alongside the extension metadata. Extensions read the
effective state of their own features with `GET /api/internal/extensions/features`,
which is scoped by the bound credential. Removing an extension drops its
features from resolution but keeps override rows, so re-registering the same
extension restores the previous overrides.

`POST /api/internal/extensions/heartbeat` accepts `{status, statusReason?}`
where status is `healthy`, `degraded`, `unhealthy` or `offline`, and updates
`lastSeenAt` and `lastHeartbeatAt`. Registration refreshes `lastSeenAt` while
keeping health status, status reason and `lastHeartbeatAt`, so an upgrade wait
requires a healthy heartbeat newer than the stopped container's last seen
time. Inventory reads derive `offline` when no heartbeat or registration
arrived for 90 seconds, regardless of the last stored status.
Registration, deregistration and credential create/revoke are audited as
`extension.register`, `extension.deregister`, `extension.credential.create`
and `extension.credential.revoke`; audited requests made with an extension
credential use actor kind `extension` and the extension id as actor id.

### Member API keys

Member API keys are personal automation credentials with the `ofp_` prefix
(48 lowercase hex characters after it). A member creates them under console
security settings; they are not console sign-in credentials, are not accepted
for MCP OAuth authorization, and cannot use `/api/v1/auth/*` or any
credential-issuing/master-only route. Creation requires a verified member
console session: `aal=2` when the member has a second factor (including any
step-up required by policy), or the current member credential in the request
body when it has none.

| Method | Path                                | Purpose                                                                         |
| ------ | ----------------------------------- | ------------------------------------------------------------------------------- |
| GET    | `/api/v1/auth/member-api-keys`      | list the calling member's keys, policy and whether password re-auth is required |
| POST   | `/api/v1/auth/member-api-keys`      | create a key; plaintext `token` is returned once                                |
| DELETE | `/api/v1/auth/member-api-keys/{id}` | revoke one of the calling member's keys                                         |
| GET    | `/api/v1/member-api-keys`           | master-only list, optional `login` filter                                       |
| DELETE | `/api/v1/member-api-keys/{id}`      | master-only revocation                                                          |
| GET    | `/api/v1/member-api-keys/policy`    | master-only policy read                                                         |
| PUT    | `/api/v1/member-api-keys/policy`    | master-only policy update: `enabled`, `maxExpiryDays`, `maxKeysPerMember`       |

Create input is `{label, expiresAt, teamIds?, scopes?, password?}`. Expiry is
required and capped by the operator policy (90 days by default); active keys
per member are capped (10 by default). `teamIds` may narrow the key to teams
the member currently belongs to. The plane stores only the SHA-256 hash and a
display prefix.

`scopes` defaults to `*`, which means every scope a member key can actually
use (the member route allow-list still bounds the key). Only the following
scopes are meaningful for an `ofp_` key; any other operator-key scope is
rejected at creation with `400 OF_MEMBER_API_KEY_SCOPE_UNSUPPORTED` naming the
rejected values, because member keys are confined by the member route
allow-list and cannot reach those resources regardless of scope (the scope
list is fixed at creation — keys have no update route):

| Scope                                       | Member surface                                                                                                                           |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `workers:read`, `workers:write`             | worker metrics/usage/deployment state/version source and `GET /api/v1/identity/workers`; deploy-source, cron run and deploy-hook actions |
| `containers:read`, `containers:write`       | team containers and registry credentials (writes add the deployer role and the team's `allow_member_container_deploy` check)             |
| `teams:read`, `teams:write`                 | team usage, traffic analytics and analytics settings (team-owner membership/team-policy governance is outside every member-key scope)    |
| `projects:read`, `projects:write`           | team projects and project environments                                                                                                   |
| `notifications:read`, `notifications:write` | metric alerts, alert rules, notification event types and team notification channels                                                      |
| `log-exports:read`, `log-exports:write`     | team worker-log export configuration and delivery state                                                                                  |
| `observability:read`                        | observability logs, invocations, fields, operations and tail (no write surface)                                                          |

The other operator-key resources (`kv`, `d1`, `r2`, `queues`, `k2`,
`hyperdrive`, `pg`, `workflows`, `durable-objects`, `domains`, `cells`,
`backups`, `edge`, `git-deploy`, `assets`, `browser-run`, `vectorize`,
`flagship`, and the write half of `observability`) are unavailable to member
keys. Keys minted before this restriction keep their stored scope entries,
but those entries remain inert. `GET /api/v1/auth/member-api-keys` also returns
`availableScopes` (the exact accepted values above), and the console scope
picker is driven by that list rather than a separate copy.

Authorization is evaluated on every request as: the member's current
teams/roles, intersected with the key's team subset, intersected with the
key's scopes. Team removal, demotion, member revocation, key revocation,
expiry, or disabling the feature in policy therefore takes effect immediately.
Resetting a member's second factor also revokes that member's keys. Creation
is audited as `member_api_key.create`, revocation as `member_api_key.revoke`,
and key refusals carry only the key id/prefix in audit details; the
`auth.member_api_key.created` notification records the same non-secret metadata.

Ordinary management endpoints are classified by resource path and HTTP method.
Asynchronous data operations are different because submission is always POST
and completion is always read through a GET. For those endpoints the stored
operation kind is the authorization boundary:

| Operation kind                                                               | Required scope              |
| ---------------------------------------------------------------------------- | --------------------------- |
| `KV_GET`, `KV_LIST`                                                          | `kv:read`                   |
| `KV_PUT`, `KV_DELETE`, `KV_BULK_PUT`, `KV_BULK_DELETE`                       | `kv:write`                  |
| `R2_LIST`, `R2_HEAD`, `R2_GET`, `R2_STATS`                                   | `r2:read`                   |
| `R2_PUT`, `R2_DELETE`, `R2_PROXY_PROBE`, `R2_PROXY_DETACH`                   | `r2:write`                  |
| `EXECUTE`, `MIGRATIONS_APPLY`, `PROMOTE`, `TAKEOVER`, `TIME_TRAVEL`          | `d1:write`                  |
| `QUEUE_SEND`, `QUEUE_PULL`, `QUEUE_ACK`, `QUEUE_HTTP_CONFIG`, `QUEUE_CONFIG` | `queues:write`              |
| `WF_GET`                                                                     | `workflows:read`            |
| `WF_CREATE`, `WF_ACTION`, `WF_EVENT`, `WF_DELETE`                            | `workflows:write`           |
| `CRON_RUN`                                                                   | `workers:write`             |
| `CACHE_PURGE`                                                                | `teams:write`               |
| `AE_QUERY`                                                                   | `cells:read`                |
| `DROP` with server-minted payload kind `d1` / `queue`                        | `d1:write` / `queues:write` |
| `DROP` with server-minted payload kind `k2`                                  | `k2:write`                  |
| `STORAGE_PURGE` with server-minted payload storage `vectorize`               | `vectorize:write`           |

The conservative classifications are deliberate. D1 `EXECUTE` is write-scoped
even for a SELECT because SQL parsing is not an authorization boundary.
`QUEUE_PULL` leases messages and is therefore a mutation even though it returns
them. K2 has its own first-class API-key resource, so its purge lifecycle
needs `k2:write`. Vectorize has its own `vectorize` resource: reads need
`vectorize:read` and writes — including index creation and the storage
purge — need `vectorize:write`, not the containing `cells` scope.

`GET /api/v1/cells/{cell}/ops/{opId}` has no resource path of its own. For an
API-key caller the plane reads the stored op row first and requires the exact
scope implied by the originating channel, kind and (for the server-only
`DROP`/`STORAGE_PURGE` families) server-minted payload discriminator.
`cells:read` is not a fallback into KV/R2/D1/queue/workflow results. A scoped
key that cannot classify the id in the addressed cell receives 403. A `*` key
retains the operator view and reaches the ordinary 404 for a missing id; the
master token is outside the API-key matrix and is unchanged.

Scopes are installation-wide resource-type grants, not per-object or
per-creator capabilities. Consequently any key with the required resource and
read/write scope may poll an op in the addressed cell, whether or not that key
submitted it; a key cannot use the id through another cell path. Raw op history
endpoints (`GET .../kv/.../ops`, `GET .../r2/.../ops`, workflow op history and
the low-level `/cell-ops`/`/d1-ops` ledgers) admit callers with a relevant
resource scope and then filter rows by this same per-op rule, so they cannot be
used as a cross-resource or cross-kind readback bypass. Unknown future op kinds
are visible only to `*` keys and master-token callers until the plane's
authorization table is updated.

The generic `POST /cell-ops` endpoint accepts only workflow/cron kinds and is
classified by the same operation table. Resource-scoped kinds remain rejected
there: callers cannot forge a KV/R2/queue authorization carrier by supplying a
kind, `resourceKey`, or scope payload fields themselves. Dedicated resource
endpoints validate the target row and inject tenant/physical identity
server-side.

### Credential introspection

`GET /api/v1/identity` reports who the caller is, by credential kind. Every
response carries `login` — the principal's display identity — and `authType`
(`master`, `member`, `api-key` or `member-key`) for consumers that need more than a display
string:

- Master token: `{login: "admin", authType: "master"}`.
- Member credential: `{login: "<login>", authType: "member"}`.
- Scoped API key: `{login: "api-key:<label>", authType: "api-key", key: {...}}`
  where `key` is the caller's own row minus the hash — `id`, `label`,
  `scopes`, `createdAt`, `expiresAt` and `lastUsedAt`, the same shape the
  master-only key-management listing returns.
- Member API key: `{login: "member-key:<login>", authType: "member-key", key: {...}}`
  with that key's id, label, prefix, scopes, team subset and timestamps. `lastUsedAt` is the value at
  authentication time, so it predates the introspection request itself.

The composite `api-key:<label>` display identity cannot collide with `admin`
or a member login — neither may contain a colon — so clients reading only
`login` never mistake a scoped key for the master token. Introspection is
read-only self-knowledge: any authenticated key is admitted however narrow
its scopes, and the response never carries secret material or another key's
metadata. Key management itself (`/api/v1/api-keys*`) stays master-only —
introspection does not weaken that gate. Revoked and expired keys fail
authentication exactly as before (401); an absent or malformed token is
unchanged as well. `/api/v1/identity/workers` remains member-grant surface:
keys hold no team memberships, so a key broad enough to pass its
`workers:read` path classification reads honestly empty lists.

### CLI browser login

The CLI registers its pending login request before it opens the browser. `POST /api/v1/cli-auth/requests {challenge, port, label}` is unauthenticated: it records the PKCE S256 challenge, the loopback port the CLI listens on and the API key label, and returns a short-lived `id` (300 seconds) as `data.id`. Registration grants nothing; a challenge can be registered once (409 `OF_CLI_AUTH_REQUEST_EXISTS`). Registration is limited per client address (IPv6 grouped by /64) and process-wide; past either bound the answer is 429 `OF_CLI_AUTH_RATE_LIMITED` with `Retry-After`, before the body is parsed. The CLI opens `/cli-auth?id=<id>&state=<nonce>`, and the approval page reads `GET /api/v1/cli-auth/requests/{id}` (master token or admin console session) for the port and label it displays. An unknown id answers 404 `OF_CLI_AUTH_UNKNOWN`, an expired one 410 `OF_CLI_AUTH_EXPIRED` and an approved one 409 `OF_CLI_AUTH_USED`.

`POST /api/v1/cli-auth/requests/{id}/approve` (master token or admin console session) approves exactly that stored request and returns a one-time `code` valid for 120 seconds for the challenge and label it recorded; only the code's hash is stored. The registration is single-use, with the same 404/410/409 answers as the read. `POST /api/v1/cli-auth/exchange {code, verifier}` is unauthenticated: it consumes the code once and, if `verifier` matches the challenge, returns a new `ofk_` key (`*` scope, 90 days) as `data.token`. Exchanges are limited per client address (IPv6 grouped by /64) and process-wide; past either bound the answer is 429 `OF_CLI_AUTH_RATE_LIMITED` with `Retry-After`, before the code is looked up or consumed. Used by `of login --browser` and the console `/cli-auth` page.

`POST /api/v1/cli-auth/approve {challenge, label}` is deprecated: it approves a challenge supplied by the approval URL, for CLI releases that predate request registration. It remains until those clients register, is marked `deprecated` in the OpenAPI document, and is not bound to a stored request. New clients must register and approve by id.

The approval is only as live as the principal that granted it. A code approved through an admin console session is scoped to that session: at exchange the plane re-checks that the session is still unrevoked, unexpired and bound to the current console credential fingerprint, and revoking admin sessions (`revoke-others`, member/admin revocation paths) deletes the pending rows outright. A code approved directly with the master bearer token is scoped to the master credential family instead: rotating the admin token or the console password voids it at exchange. `DELETE /api/v1/cli-auth/pending` (master token or admin console session) drops every still-redeemable code and every not-yet-approved registration at once for incident response; it is step-up exempt because, like session revocation, it only removes access. Rows approved before approver tracking existed carry no identity and fail closed — the operator simply reruns `of login`.

### Audit log

`GET /api/v1/audit-events` (master token only) lists audit events newest first, filtered by `since`, `until`, `team`, `action` (exact or `prefix.*`), `actor` (`kind:id`, kind, or id), `actorKind`, `resource` (`kind` or `kind:id`) and `outcome`, paginated with `limit` (max 1000) and `cursor` (`data.nextCursor`); `format=csv|json` streams an export of every match. `POST /api/v1/audit-events {action, outcome?, actorId?, sourceIp?, details?}` records console-side events (`console.*` / `update.*` only; master bearer token only — console sessions are refused). Every `/api/v1` response carries `x-request-id`. See [security/audit-log.md](security/audit-log.md).

### Installation identity

`GET /api/v1/system/installation` (platform owner/admin principals only; 403 `OF_INSTALLATION_ADMIN_ONLY`) returns the stable installation identity `{id, createdAt, version}`. The id is an `inst_`-prefixed random UUID minted once by the schema migration in the single-row `plane_installation` table; it never changes afterwards, a backup restore carries it forward, and a fresh install mints a new one. `version` is the running plane release, or null in source-tree development. Scoped API keys, member credentials and member sessions are refused, and console sessions answer the `installation.identity.read` step-up challenge for this sensitive read.

### Release advisories

`GET /api/v1/system/advisories` evaluates the signed release-advisory feed against the installed version and optional image digests and returns `status: "ok" | "unavailable"`, the accepted feed metadata and affecting advisories. `POST`/`DELETE /api/v1/system/advisories/:id/dismiss` record or clear an acknowledgement for the acting administrator only. A stale, expired or invalid feed is neutral and never blocks other operations; see [security/release-advisories.md](security/release-advisories.md).

### Cells

| Method | Path                                   | Purpose                                                                                                                                                                                                                                          |
| ------ | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| GET    | `/api/v1/cells`                        | list cells + revision, capabilities, counts, poll/report liveness, reported `trainVersion` and placement-gate reason                                                                                                                             |
| POST   | `/api/v1/cells`                        | `{cellId}` create (idempotent)                                                                                                                                                                                                                   |
| POST   | `/api/v1/cells/{cellId}/token`         | issue/rotate the cell pull token (master token only); plaintext returned once                                                                                                                                                                    |
| GET    | `/api/v1/cells/{cellId}`               | cell state, counts, poll/report liveness, latest publication                                                                                                                                                                                     |
| PUT    | `/api/v1/cells/{cellId}/endpoint`      | `{endpoints: ["host:port", ...]}` edge-registry write (1-8 validated entries, bracketed IPv6 allowed)                                                                                                                                            |
| DELETE | `/api/v1/cells/{cellId}/endpoint`      | remove the cell from the edge registry                                                                                                                                                                                                           |
| PUT    | `/api/v1/cells/{cellId}/status`        | `{status: "ACTIVE" \| "DRAINING"}` — DRAINING refuses new worker placement (409 `OF_CELL_DRAINING`); refused with 409 `OF_CELL_DRAIN_BLOCKED` while an active D1 takeover reserves the cell as its target                                        |
| POST   | `/api/v1/cells/{cellId}/declare-lost`  | `{expectLastPollBefore, reason}` declare disaster loss; audited, freshness-fenced and critical step-up                                                                                                                                           |
| POST   | `/api/v1/cells/{cellId}/upgrade`       | `{version, ifStatus?}` node upgrade (needs `cells:write`, audited; 409 unless the plane runs that version, the cell reports `nodeUpdater`, the cell is not LOST, any `ifStatus` matches the locked status generation, and no upgrade is pending) |
| GET    | `/api/v1/cells/{cellId}/render-inputs` | vars/secret values for the cell (management view)                                                                                                                                                                                                |
| DELETE | `/api/v1/cells/{cellId}`               | delete the cell and all cell-scoped rows                                                                                                                                                                                                         |

`GET /api/v1/cells` and `GET /api/v1/cells/{cellId}` include `enrolledAt` (ISO 8601), the time the cell first enrolled. For cells that already existed when the column was introduced, the backfill is approximate: it uses the earliest available evidence (the cell token, the first publication, or upgrade time).

`GET /api/v1/cells` and `GET /api/v1/cells/{cellId}` also expose
`doPlacementStore`, the Durable Object placement-store descriptor the cell
last reported in its desired-state ACK capabilities. It is either `null` (the
cell uses local placement, has not reported it, or reported a malformed value)
or `{fingerprint, snapshotsEnabled, walEnabled}`. `fingerprint` is opaque
lowercase hexadecimal derived only from non-secret store coordinates such as
the bucket and prefix; credentials are never part of it. Equal non-null
fingerprints mean the cells share the same placement authority, which is the
admission precondition for cross-cell Durable Object failover.
`snapshotsEnabled` and `walEnabled` describe the durability mechanisms the
reporting cell writes to that store.

`GET /api/v1/cells` and `GET /api/v1/cells/{cellId}` include `lastPollAt`, the
ISO 8601 time of the cell controller's last successful authenticated desired
state poll (`GET /api/internal/clusters/{cellId}/of/desired`, counting both
`200` and `304` responses), or `null` before the first poll. Polls update the
stored timestamp at most once every 5 seconds, so the value can lag the latest
poll by up to that interval.

`POST /api/v1/cells/{cellId}/declare-lost` is the disaster declaration used
when the host must no longer be trusted. `expectLastPollBefore` is the
operator's freshness fence: a recorded desired-state poll after it refuses the
mutation with `409 OF_CELL_LOST_FRESHNESS_MISMATCH`, and a fence later than the
control-plane clock is refused with `400 OF_CELL_LOST_FENCE_IN_FUTURE`. The
comparison uses the millisecond precision exposed as `lastPollAt`, so the exact
value read back can be reused as an equality fence. A lost
cell refuses new placements, receives an empty complete desired-state
replacement, and retains `lostReason`, `lostDeclaredBy` and `lostDeclaredAt` in
cell reads. Setting a `LOST` cell `ACTIVE` again clears those fields,
republishes the real projection, and writes a `cell.clear_lost` audit event
with the principal, original loss reason and publication revision. Setting it
`DRAINING` first also republishes the real projection but keeps the metadata;
the later `ACTIVE` transition clears it and writes the same audit without
another publication. See [Cell operations](cells.md#declare-a-cell-lost-and-restore-containers-elsewhere)
for the required out-of-band loss confirmation procedure.

They also include telemetry liveness: `lastHeartbeatAt` is the sample time of
the newest periodic cell report ingested into plane metrics (`null` before the
first report), and `health` is `healthy`, `stale` or `silent`. The observed
reporting period is the newest report's own window, then the spacing of the
newest two pre-upgrade reports, then a 60-second fallback when neither has
been recorded yet. `healthy` means the newest report is within that period,
`stale` means the next report is overdue, and `silent` means the configured
`cellSilentPeriods` missed-report threshold used by the `cell_silent` alert has
been exceeded. A registered cell that has never reported is `silent` in this
API even though the alert rule only starts evaluating silence after a first
report.

Cells additionally report `trainVersion`, the evaluated `placementGate`
(`allowed` and its `reason`), the plane's `upgradeTargetVersion`, whether the
cell reports `nodeUpdater`, and the latest node upgrade result. A cell whose
reported train version is ahead of the plane or more than one minor release
behind refuses new placements with 409 `OF_CELL_VERSION_SKEW`. API keys with
`cells:read` can read these fields. The operator enrollment, verification,
draining and removal workflow is in [Cell operations](cells.md).

### Edge routing (multi-server)

| Method | Path                              | Purpose                                                                |
| ------ | --------------------------------- | ---------------------------------------------------------------------- |
| POST   | `/api/v1/edge/tokens`             | mint a cell-router credential; plaintext returned once, hash stored    |
| GET    | `/api/v1/edge/tokens`             | list token hashes + creation times (rotation inventory)                |
| DELETE | `/api/v1/edge/tokens/{tokenHash}` | revoke by hash (rotation overlap: mint successor, deploy, revoke)      |
| GET    | `/api/v1/enrollment-info`         | signing key id + public key for node bootstrap (verification material) |

Token creation is consumed by the all-in-one node bootstrap. Rotation inventory
and revocation are intentionally API-only master-token operator automation: the
console never handles the master token, so it is not the intended client. The
rotation sequence is mint the successor, deploy it to the router, list token
hashes, then revoke the predecessor by hash.

The data-plane read served to routers is `GET /api/internal/edge/route-index`
(edge-token scope, not the admin bearer): hostname → cell → endpoints, with a
content-digest `version` so pollers skip unchanged tables. Responses carry a
strong `ETag` for the route-input revision; a router can send it as
`If-None-Match` and receive `304 Not Modified` without the plane rescanning the
route tables. The revision keeps one counter per route-input table, so writers
to different tables never queue on one hot counter row, and it includes a
database epoch that the plane rotates at every boot. A restore therefore
cannot move the counters back to a value that was already served with
different content: the new epoch produces a new `ETag` and routers refetch
instead of trusting a stale `304`. See [Multi-server operations](multi-server.md)
for operator failure semantics and `docs/multi-server.zh-CN.md` for the full
design and as-built record.

### Teams and quotas

| Method           | Path                     | Purpose                                         |
| ---------------- | ------------------------ | ----------------------------------------------- |
| GET/POST         | `/api/v1/teams`          | list/create teams (default quota row)           |
| GET/PATCH/DELETE | `/api/v1/teams/{teamId}` | read/update plan+quotas; delete only when empty |

Team creation is strict: a duplicate `teamId` returns 409 `OF_TEAM_EXISTS` and
leaves the existing team unchanged. Use PATCH to update its name, plan or
quotas. The console renames and deletes teams under Settings → Team.

A team that still has Workers or containers cannot be deleted: the request
returns 409 `OF_TEAM_NOT_EMPTY`. Otherwise deletion is permanent and also removes
the team's R2 buckets, KV namespaces, D1 and Postgres databases, queues, K2
streams, Hyperdrive and Vectorize configurations, feature flag apps, static
assets, secrets, certificates, projects, retained volumes, logs, usage and
alerts. Audit events are kept.

Quota fields: `requestsMonth` and `cpuMsMonth` are advisory monthly usage
thresholds for reporting and notifications and never reject a request.
`workersMax` is a hard limit on the team's Worker catalog across cells
(default 100; `null` means unlimited), enforced on every Worker creation path,
including previews and platform-managed Workers. A direct create that would
exceed it returns 409 `OF_TEAM_QUOTA_WORKERS`; a preview is marked
`QUOTA_BLOCKED` instead. `previewsMax` is a hard limit on concurrent live pull
request previews per team (default 10).

### Workers and versions

Workers are addressed by `(teamId, name)`; the stored id is `teamId:name`.
Workers may carry up to 32 plane-only `labels` (`key=value` strings) that are
returned by detail and list reads and never sent to cells. Update them with
`PATCH /api/v1/workers/{workerId}/labels` (`{set?,remove?}`); keys are
Kubernetes-style with an optional `prefix/`, values are at most 63 characters,
and the `openflare.app/` prefix is reserved for the system. Lists accept
repeatable `label=key=value` filters combined with AND.

| Method | Path                                               | Purpose                                                                                          |
| ------ | -------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| GET    | `/api/v1/cells/{cell}/workers?teamId=`             | list workers                                                                                     |
| POST   | `/api/v1/cells/{cell}/workers`                     | `{teamId,name,entrypoint?,compatibilityDate?}`                                                   |
| GET    | `/api/v1/cells/{cell}/teams/{team}/workers/{name}` | worker + versions + vars + secret keys + hostnames                                               |
| GET    | `.../workers/{name}/durable-objects`               | active version's exported classes + `DO` bindings                                                |
| PATCH  | `.../workers/{name}`                               | `{entrypoint?,compatibilityDate?,status?}`                                                       |
| PATCH  | `/api/v1/workers/{workerId}/labels`                | `{set?,remove?}` operator labels (`workerId` is `team:name`; audited as `worker.labels.updated`) |
| DELETE | `/api/v1/cells/{cell}/teams/{team}/workers/{name}` | delete worker (cascades versions/vars/secrets/hostnames; purges logs and metrics)                |
| GET    | `.../versions`                                     | version history                                                                                  |
| POST   | `.../versions`                                     | create a version (see below)                                                                     |
| POST   | `.../versions/{versionId}/activate`                | activate (rollback = activate an older version)                                                  |
| POST   | `.../workers/{name}/deploy`                        | create version + optional activate/publish in one call                                           |

Version rows expose two immutable identifiers: `versionId` is the user-visible
identifier normally generated as `v-<hex>`, while `rowId` is the UUID row
identifier (`id` remains as a legacy alias of `rowId`). Worker detail and
version-list responses also carry `isActive` on every row, so clients do not
need to compare `versionId` with `activeVersionId` to find the serving row.
`isActive` is false while the worker itself is suspended or deleted, even when
`activeVersionId` still records the selected version.
The activate path accepts either `versionId` or `rowId` and always returns the
canonical `versionId`; `baseVersionId` on `deploy-source` and `json-vars`
accepts either form as well.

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
  "keepVars": true,
  "expectedVarsRevision": 7,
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
`buildRuntimeBundle` / `of`); the object key is the manifest digest, not
sha256(document bytes). The bundle **must already be uploaded** (below). `POST /versions` and
`POST /deploy` fail closed with `409 OF_BUNDLE_NOT_UPLOADED` when the digest
has no uploaded object, and `409 OF_BUNDLE_SIZE_MISMATCH` when the claimed
`bundleBytes` differs from the stored size.

`POST /workers/{name}/deploy` accepts the same body plus `activate` (default
`true`) and `publish` (default `false`). It creates the version, activates it,
and optionally publishes the cell, returning
`{version,created,activated,revision}`. The returned `version.versionId` is
authoritative: identical content (bundle + the full runtime-config
fingerprint — bindings, vars, crons, queue consumers, tails, observability,
cache, version metadata, assets routing, quotas, and a true `keepVars`) reuses
the existing version row instead of creating a duplicate.

`keepVars` is optional and defaults to false. With the default, activation keeps
the existing replacement semantics: the worker-level text-var table becomes
exactly the version's string vars. With `keepVars: true`, activation merges by
name instead: string vars in the deploy upsert, and live text vars not named by
any text or JSON var in the deploy survive. A same-name deploy value wins,
including when the deploy changes the name from a remote text var to a JSON var
or the reverse. Remote JSON vars not named in the deploy are carried forward
into the new immutable version when the version is created; text vars are merged
later at activation. The merged environment is validated again at activation for
the 128-entry budget and for name collisions across vars, secrets, bindings,
`jsonVars`, `versionMetadata` and workflow bindings. A collision returns 409
`OF_WORKER_ENV_NAME_CONFLICT` and rolls the activation back.

Worker detail returns `varsRevision`, a worker-scoped generation counter for the
variable state. Direct text-var writes and version activation increment it;
secret writes do not. Version creation accepts `expectedVarsRevision`. When it
is present, the stored revision is checked before the version write and a
mismatch returns 409 `OF_WORKER_VARS_REVISION_CONFLICT` without creating or
activating anything. For versions created with `keepVars: false`, the
expected revision is recorded with the version and re-checked at activation
before the version's text variables replace the worker's variable table, so a
concurrent `PUT /vars/{key}` between creation and activation returns the same
409 instead of being overwritten. `keepVars: true` versions merge live text
variables at activation and do not pin the creation-time revision. Clients
that render a remote-vars diff can reread the worker detail and retry with the
new revision.

`cache` opts the serving version into the Workers Cache (entrypoint response
cache). `enabled` is the master switch — absent or `false` keeps the snapshot
byte-identical to a cache-less worker, so old cells never see the field.
`crossVersionCache` shares entries across versions (default: the version id is
part of the key and a deploy starts cold); `key.includeQuery`/`excludeQuery`
shape the query-string part of the cache key (`exclude` always wins, empty
`include` means all). Deploying with `enabled: true` requires the cell's
`cache` capability — a pre-cache cell would reject the unknown worker field
and stall the whole publication, so the plane fails closed with
`409 OF_CELL_CAPABILITY_MISSING` instead. Cache entries are pod-local unless
the host enables the optional shared upper tier (`[cacheUpper]` +
`OF_CACHE_UPPER_URL`, off by default); the cache-purge endpoint clears both
tiers.

`vars` accepts strings and JSON values. Strings stay worker-scoped and are
served through `render-inputs`. Non-strings become version-scoped `jsonVars`,
held to the JSON variable limits below (400 on violation).
Activation requires the cell to explicitly advertise `jsonBindings: true`.
The pinned cell can store candidates in the plane and rejects activation before publication. Tail consumers must be
existing workers of the same team and cell; the two tail channels cannot
contain the same worker.

`PATCH /workers/{name}` metadata (including `status`) changes the stored row;
call `POST /publish` for it to reach the cell. Only `status='ACTIVE'` workers
are included in `compute.desired`; `SUSPENDED`/`DELETED` workers stop serving
after the next publish.

### Worker moves between cells

A Worker's placement is normally fixed at creation, but a **stateless** Worker
can be moved to another cell without recreating it or dropping its identity.
Stateful cell-local resources block the move: KV, D1, R2, queues, Durable
Objects, containers/volumes, Workflows, same-cell Service bindings, tail
consumers and other cell-scoped bindings. The report is computed from the
Worker's active version — including every member of a traffic split — and the
target cell.

| Method | Path                                                                                   | Purpose                                                                                                               |
| ------ | -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/transferability?target={cellId}` | Report `{transferable, blockers:[{code,binding?,detail}]}`                                                            |
| POST   | `/api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/move`                            | Start a move (`{targetCellId, dryRun?, moveId?}`); requires `Idempotency-Key: ...` or `moveId` for idempotent retries |
| GET    | `/api/v1/worker-moves/{moveId}`                                                        | Read/advance move status `{moveId,state,sourceCellId,targetCellId,reason}`                                            |

`GET .../transferability` accepts an optional `target`. Without it, only
target-independent blockers are returned so the console and API clients can
answer "can this Worker move at all?". Target blockers are `TARGET_NOT_ACTIVE`
(missing or not ACTIVE), `TARGET_VERSION_SKEW` (using the same release-train
gate as Worker creation, so a cell without a reported `trainVersion` stays
allowed), `TARGET_CAPABILITY_MISSING` (using the same required
cell capabilities as version creation, including `cron`, `assets`, `jsonBindings`,
`versionTrafficSplits` and container capabilities), `NAME_TAKEN`, and
`TARGET_SAME_CELL`. Resource blockers include `KV_CELL_LOCAL`,
`D1_CELL_LOCAL`, `R2_CELL_LOCAL`, `QUEUE_CELL_LOCAL`, `DO_CELL_LOCAL`,
`CONTAINER_CELL_LOCAL`, `VOLUME_CELL_LOCAL`, `SERVICE_CELL_LOCAL`,
`TAIL_CONSUMER_CELL_LOCAL`, `WORKFLOW_CELL_LOCAL`, `PG_CELL_LOCAL`,
`HYPERDRIVE_CELL_LOCAL`, `VECTORIZE_CELL_LOCAL`, `ANALYTICS_ENGINE_CELL_LOCAL`,
`K2_CELL_LOCAL` and `CROSS_WORKER_DEPENDENCY_CELL_LOCAL`. A Git repository
binding or any Git deployment record (both are keyed to the Worker's cell)
blocks with `GIT_BINDING_CELL_LOCAL`, and a live Git or version preview that
uses the Worker as base or preview blocks with `PREVIEW_CELL_LOCAL`. Unknown binding types
fail closed with `UNKNOWN_BINDING_CELL_LOCAL`; a Worker with no active version
is blocked by `NO_ACTIVE_VERSION` (or `WORKER_NOT_ACTIVE` when suspended; a non-OF
runtime is blocked by `WORKER_RUNTIME_UNSUPPORTED`), and
a second concurrent move is blocked by `MOVE_IN_PROGRESS`.

`POST .../move` runs the same transferability check in the same transaction as
the move row and target desired-state publication. Any blocker returns `409
OF_WORKER_MOVE_BLOCKED` with the full `blockers` array in the error envelope.
`dryRun: true` returns `{dryRun:true, report, plannedPublications}` and writes
nothing (also returning 409 when blocked). A successful move returns `200`
with `{moveId,state,sourceCellId,targetCellId,reason}` where `state` starts
`PENDING`. The move is idempotent: retrying the same `Idempotency-Key` header
(or the same client-supplied body `moveId`) with the same source Worker and
target returns the existing move, including after it is finished; reusing the
id/key with different inputs answers `409 OF_WORKER_MOVE_IDEMPOTENCY_CONFLICT`.
Unknown move ids answer `404 OF_WORKER_MOVE_NOT_FOUND`.

Cutover is **make-before-break**:

1. `PENDING`: the target cell's signed desired state carries the Worker with
   its hostnames, bindings, assets, versions, vars and secrets; its render
   inputs include the Worker's secret values. During this overlap the target
   runs the Worker with **cron triggers suppressed** (`crons: []`) — cron
   ownership moves at step 3. The source keeps serving traffic and crons.
2. The target cell acknowledges that publication as `APPLIED` (`TARGET_APPLIED`);
   if it rejects, the publication expires, or the Worker is no longer
   transferable, the move ends `FAILED` with `reason` and routing never leaves
   the source. If the target's version moves outside the release-train window
   while the move is `PENDING` or `TARGET_APPLIED`, reconciliation fails the move
   the same way. The same transaction publishes a target cleanup revision (cause
   `WORKER_MOVE_ABORT:{moveId}`) that drops the overlap replica from the target,
   reconciling any publication already sent.
3. `DONE`: the plane atomically moves `plane_workers.cluster_id` (which also
   updates the edge route index, placement history and Worker tokens/deploy
   hooks), publishes source removal, and publishes a target revision with
   cron triggers enabled. If the source is unreachable, the move still completes
   and its removal publication takes effect when the source next polls.
   Concurrent edits while the move is pending trigger a fresh target
   publication and re-wait for `APPLIED` before cutover.

When the source cell is `LOST`, the source publication is the empty complete
replacement produced by the loss projection. Source removal and target cutover
are still written in the same transaction as the placement flip, and the state
machine never waits for a source acknowledgement: only the target overlap
`APPLIED` acknowledgement gates `DONE`. This is the evacuation path for a
stateless Worker whose source host is gone; moves from an active or draining
source use the same make-before-break ordering.

After cutover the old cell path `/api/v1/cells/{sourceCellId}/...` answers `404`
(the Worker moved); clients should follow `GET /api/v1/worker-moves/{moveId}`
and use the target cell path. The move is audited as `worker.move` with
`sourceCellId`, `targetCellId` and the transferability `report` in the details;
meter usage after cutover is attributed to the target through
`plane_worker_placements`.

API-key scopes use the existing `workers` resource: reading the report or move
status needs `workers:read`; starting a move needs `workers:write` (there is no
per-cell scope, so the same scope covers source and target cell operations).
Stateful Workers remain refused with blockers and are out of scope.

### Durable Object failover off a lost cell

A Worker with Durable Object classes cannot use the plain move: its objects
live in the cell's placement store. When a cell is declared lost
(`POST /api/v1/cells/{cellId}/declare-lost`) and another cell shares the same
Durable Object placement store, the Worker can be failed over to that cell.

| Method | Path                                                               | Purpose                                                         |
| ------ | ------------------------------------------------------------------ | --------------------------------------------------------------- |
| POST   | `/api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/do-failover` | Start a failover (`{targetCellId, failoverId?}`)                |
| GET    | `/api/v1/do-failovers/{failoverId}`                                | Read/advance the run `{failoverId,state,moveId,classes,reason}` |

Starting a failover is the critical step-up action `workers.do_failover`
(destructive category, Recommended policy `grace`, like `cells.declare_lost`).

Preconditions, all checked before a run exists:

- the path cell is `LOST` (`409 OF_DO_FAILOVER_SOURCE_NOT_LOST`) and the
  target is `ACTIVE`;
- both cells report the same non-null `doPlacementStore.fingerprint`
  (`409 OF_DO_PLACEMENT_STORE_MISMATCH`) and the target reports the
  `doFailoverFence` capability;
- the Worker declares Durable Object classes (`409 OF_DO_FAILOVER_NOT_NEEDED`
  otherwise; move it instead);
- no other move blocker applies (`409 OF_WORKER_MOVE_BLOCKED`). The Worker's
  own classes and its bindings to them do not block; classes transferred from
  or to another Worker and bindings to another Worker's class still do;
- the plane has its signing key (`503 OF_WORKER_MOVE_SIGNING_UNAVAILABLE`).

The run then drives an ordinary [worker move](#worker-moves-between-cells)
(`moveId` in the response):

1. `MOVING`: the target installs the Worker. Once the lost cell's placement
   leases expire, the target acquires every class, restores its committed
   state and acknowledges the publication `APPLIED`; the move cuts over and
   the run ends `DONE` with no fence.
2. `FENCING`: if the target acknowledges the failover's own move-target
   publication `PARTIAL` because a Durable Object placement lease is still
   unavailable, the plane sends one `DO_FAILOVER_FENCE` cell op per class in
   that signed publication to the target. The evidence must be a
   `launch-failed` tenant failure whose detail is exactly
   `do-placement-unavailable` and must be attributable to the moved Worker
   (either its `workerIds` names the Worker, or the publication has only one
   Durable Object owning Worker in the tenant). A `PARTIAL` acknowledgement of
   an unrelated or newer publication, a generic tenant failure, or an
   unattributed failure when several sibling Workers own classes does not
   create fences. The target fences the lost cell's lease in the shared store,
   so the old holder cannot renew it, and reserves the next epoch for itself;
   it then takes the classes over and re-acknowledges `APPLIED`, and the run
   ends `DONE`. A fence answered `precondition: record is held by another cell`
   means the target already holds that class and does not fail the run.
3. `FAILED`: the move failed, or a fence was refused or not run before it
   expired. A failed fence also fails the move (its cleanup publication drops
   the Worker from the target), sets `failedClass` and `reason`, and leaves
   the Worker on the lost cell. A new run may be started afterwards.

The fence does not shorten the wait for the old lease to expire; it only stops
a lost cell that can still reach the store from keeping its leases. Each entry
of `classes` reports one fence: `opId`, `status`, `fencedEpoch`, `targetEpoch`,
`alreadyFenced`, `noRecord` and `error`.

Readmitting the source cell is serialized with the run. Setting the source
`ACTIVE` or `DRAINING` atomically withdraws an active failover move, publishes
the target cleanup revision, expires undelivered fence operations and ends the
run (normally `FAILED` with `Source cell was readmitted before the failover
completed`). A copy of a fence operation already delivered to the target cannot
be recalled, so readmission is refused with
`409 OF_CELL_DO_FAILOVER_FENCE_ACTIVE` until that operation's deadline plus its
execution grace has passed or the target has answered it. Each loss declaration
carries a monotonically increasing generation; a run admitted for an earlier
declaration cannot fence after the cell is declared lost again. Reconciliation
withdraws the stale move and fails the run instead.

Runs are idempotent through `Idempotency-Key` or body `failoverId`; reusing one
with different inputs answers `409 OF_DO_FAILOVER_IDEMPOTENCY_CONFLICT`, and a
Worker may have one active run (`409 OF_DO_FAILOVER_ACTIVE`). The job sweeper
advances active runs, like moves. Starting a run needs `workers:write`;
reading one needs `workers:read`. The start is audited as `worker.do_failover`.

### Cron triggers: manual "Run now" (test-scheduled)

| Method | Path                               | Purpose                                                                           |
| ------ | ---------------------------------- | --------------------------------------------------------------------------------- |
| POST   | `.../workers/{name}/cron/run`      | manually fire one `scheduled()` invocation → `202 {opId, channel:"cell"}`         |
| GET    | `/api/v1/cron/preview?expression=` | next fire times of a cron expression (validation/preview helper, no worker state) |

The run body carries exactly one selector, never identity material:

- `{"scheduleId": "<id>"}` — fire a trigger configured on the worker's ACTIVE
  version (`404` when the schedule is not configured there);
- `{"expression": "<cron>"}` — the arbitrary test-scheduled escape hatch: any
  well-formed cron expression, valid even for a worker with no configured
  triggers. The event's `cron` field is this expression.

Both modes require an active version (`409` otherwise). A manual run is an
independent, intentional execution: it never consumes, and is never shadowed
by, the automatic schedule's `(workerId, versionId, scheduleId,
scheduledTime)` idempotency slot — the cell keys it per-op instead. "Run now"
is time-sensitive, so the op is enqueued with a 10-minute expiry by default
(`expiresAt`, epoch seconds, overrides it): a trigger the cell cannot serve
inside the window never fires retroactively.

The execution itself is a cell-side op executor (kind `CRON_RUN`, payload the
selector verbatim, `worker_id`/`resource_key` on the op row). Like every op
executor it resolves worker, active version and schedule authority from the
installed signed `compute.desired` — never from the op — and fails closed on
a mismatch. The terminal ack surfaces through the unified op lookup: `DONE`
with `{delivered, outcome, cron, scheduledTime}` (the run is a delivered
trigger even when the handler throws — `outcome: "exception"` is a truthful
result, not a transport failure), `FAILED` with a bounded error
(`worker.undeployed`, `schedule.not-configured`, a delivery failure), or
`EXPIRED` past the deadline. The invocation lands in the worker's
`kind=cron` logs exactly like an automatic firing, so the Cron events page
and the log filter need no special case.

Two delivery boundaries are inherent to the runtime architecture and are part
of this contract, not accidents: the executor mints the trigger's idempotency
identity per op (never the canonical automatic minute of the same schedule —
a manual run must neither consume the automatic slot nor be deduped against a
sibling manual run), and the pod-side cron facade socket
(`sock-cron-<workerId>`) is assembled unconditionally for every active
worker, regardless of whether its signed desired carries cron triggers.
A `scheduleId` run is therefore deliverable by construction — its schedule
being present in the desired is exactly the fail-closed condition — and an
adhoc `expression` run is equally deliverable on a worker with zero
configured triggers, because the delivery path no longer depends on the
desired's cron configuration.

### Git build history and logs

Under `/api/v1/cells/{cell}/teams/{team}/workers/{name}/git-deploy`, the following
management endpoints expose retained build diagnostics.

| Method | Path                                             | Result                                                                                            |
| ------ | ------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| GET    | `/jobs?commit={prefix}&limit=25&before={cursor}` | Newest jobs first and `nextCursor`. Filters are optional. Commit accepts 4–40 hexadecimal digits. |
| GET    | `/jobs/{id}/logs`                                | Available stages per attempt, creation time, stored bytes and truncation flag.                    |
| GET    | `/jobs/{id}/logs/{attempt}/{stage}`              | Redacted stdout and stderr for one finished command or operation.                                 |

Git commands and the artifact verifier capture their own output. Installation,
repository build and artifact packaging run in one Docker process and share the
`build` capture. Upload, activation and verification report their results.
The runner removes terminal escapes and masks registered credentials before
sending logs. An interrupted output-limit capture is marked truncated and its
partial streams are withheld. Each stage stores up to 4 MiB after redaction.
`PLANE_LOG_RETENTION_DAYS` controls expiry. Older jobs can have only legacy
events or build tails. Failed log delivery leaves those channels available.

`GET /jobs/{id}` also returns `commitStatuses` (one row per forge status target
with its delivery `status`, attempts and last error) and
`commitStatusSummary` counts, so a provider outage that is still retrying is
visible next to the deployment events.

Changed-file routing for monorepos records `SKIPPED` jobs in this history. See
`docs/git-monorepo-routing.md` for `rootDirectory`, `watchPaths`, root build
inputs, the compare-API fallback and the `[redeploy-all]` commit tag.

### Pull request previews

Under `/api/v1/cells/{cell}/teams/{team}/workers/{name}/git-deploy`:

| Method  | Path                               | Purpose                                                                      |
| ------- | ---------------------------------- | ---------------------------------------------------------------------------- |
| GET/PUT | `/preview-settings`                | Opt-in, TTL, approval label, access mode, resource opt-in, preview variables |
| GET     | `/previews?state=live\|all&limit=` | Previews of this project, newest first                                       |
| GET     | `/previews/{previewId}`            | One preview                                                                  |
| POST    | `/previews/{previewId}/approve`    | `{headSha}`: approve a fork head or retry a blocked preview                  |
| POST    | `/previews/{previewId}/link`       | Share URL carrying the preview access token                                  |
| DELETE  | `/previews/{previewId}`            | Tear down now                                                                |

Preview Workers (`pr-<n>--<worker>`) are excluded from Worker lists and
refuse Worker `PATCH`/`DELETE` with `403 OF_PREVIEW_MANAGED`. See
`docs/previews.md` for the lifecycle and safety model.

### Saved Worker version previews

Under `/api/v1/cells/{cell}/teams/{team}/workers/{name}` (`workers:read` for
reads, `workers:write` for mutations):

| Method | Path                                       | Purpose                                                                                               |
| ------ | ------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| GET    | `/version-previews?state=live\|all&limit=` | Saved-version previews of this Worker                                                                 |
| GET    | `/version-previews/{previewId}`            | One preview                                                                                           |
| POST   | `/versions/{versionId}/preview`            | Clone a saved version into a preview Worker (`ttlSeconds`, `accessMode`, `confirmProductionExposure`) |
| POST   | `/version-previews/{previewId}/link`       | Share URL; carries the preview access token for `TOKEN` previews                                      |
| DELETE | `/version-previews/{previewId}`            | Tear down a preview and revoke access                                                                 |

The preview URL is `https://vp-<version-slug>-<digest>-<worker>.<preview zone>/`,
with the digest covering the team, the Worker name and the version id.
Creating a preview never changes production traffic. `ttlSeconds` defaults to
24 hours (5 minutes to 30 days); `accessMode` defaults to `TOKEN`. `PUBLIC`
makes the URL unauthenticated while the preview runs with copied production
secrets and shared bindings, so the create call requires the explicit
`confirmProductionExposure: true` acknowledgement and otherwise fails with
`400 OF_CONFIRMATION_REQUIRED`. The preview shares the team `previewsMax` quota
with pull request previews and its Worker counts toward `workersMax`. Preview
Workers are hidden and refuse general Worker mutations with
`403 OF_PREVIEW_MANAGED`.

Minting a share link is a sensitive-read step-up action
(`workers.version_preview.link`, Recommended `grace`): for `TOKEN` previews
the link carries the decrypted preview access token, so a console session must
have confirmed its second factor within the grace window before the token is revealed. A
`PUBLIC` preview's URL is also returned by the preview reads themselves and
needs no link minting from the console.

### Deploy hooks

A deploy hook is a per-request redeploy trigger for external callers (CI,
chatops, uptime tooling), addressed like a Cloudflare deploy hook but with
its parameters in the query string of each request instead of stored hook
configuration:

```http
POST /api/v1/cells/{cell}/teams/{team}/workers/{name}/deploy-hook?env=prod&build=latest&cache=0
POST /api/v1/cells/{cell}/teams/{team}/containers/{name}/deploy-hook?env=prod&build=latest&cache=0
```

| Method | Path                                                              | Auth              | Purpose                                                                                                    |
| ------ | ----------------------------------------------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------- |
| POST   | `/api/v1/deploy-hooks/workers/{hookId}/{secret}/trigger`          | secret URL only   | Trigger the Worker hook the secret was minted for.                                                         |
| POST   | `/api/v1/deploy-hooks/containers/{hookId}/{secret}/trigger`       | secret URL only   | Trigger the container app hook the secret was minted for.                                                  |
| GET    | `.../workers/{name}/deploy-hooks` (and container equivalent)      | master token only | List hook token metadata (label, creation, last use, revocation); never a secret.                          |
| POST   | `.../workers/{name}/deploy-hooks` (and container equivalent)      | master token only | Mint a token from `{label}`; returns `{hook, secret, path}` once — only the SHA-256 hash is stored.        |
| DELETE | `.../workers/{name}/deploy-hooks/{hookId}` (and container equiv.) | master token only | Revoke a token; its URL stops working immediately. Unknown/revoked ids are `404 OF_DEPLOY_HOOK_NOT_FOUND`. |
| POST   | `.../workers/{name}/deploy-hook` (and container equivalent)       | management API    | Authenticated alias of the trigger (scoped API key, Worker token `code:deploy`, session, or master token). |

Secret-URL triggers are rate-limited per hook (30/minute, then
`429 OF_DEPLOY_HOOK_RATE_LIMITED`), return an indistinguishable
`401 OF_DEPLOY_HOOK_INVALID` for unknown/wrong/revoked secrets, update the
token's `lastUsedAt`, and are audited under the `deploy_hook` actor kind
(the secret itself is never written to the audit log).

| Parameter | Values                            | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `env`     | environment slug                  | Selects the project environment when the same Worker name exists in several (missing `env` with several candidates is `409 OF_DEPLOY_HOOK_ENV_REQUIRED`; a non-matching `env` is `409 OF_DEPLOY_HOOK_ENV_MISMATCH`). For containers, whose names are unique per team and cell, `env` is a guard: a mismatch is the same 409 instead of deploying the wrong environment.                                                                                                                                                                                             |
| `build`   | `latest` (default), `current`     | `latest` redeploys the newest available source: for git-bound targets the newest commit already known for the binding (the branch head is not fetched again, exactly like `git-deploy/redeploy`); for a build-backed container a rebuild from its last build context; for a direct-image container a re-resolution of its image reference; for a Worker without a git binding a fresh publication of its active version. `current` redeploys exactly what is active now (active Worker version or active container spec) without fetching or building anything new. |
| `cache`   | `1`/`true` (default), `0`/`false` | `0` records an image-build cache policy of `off` for any build the hook enqueues (including the git-to-image-build handoff for apps), instead of the default per-project policy. It has no effect when no build runs.                                                                                                                                                                                                                                                                                                                                               |

For a Worker, `build=current` and the no-git-binding `build=latest` publish
the version that is still active when the hook mutation is serialized. They do
not restore the version's original text-var snapshot: live additions, edits,
and deletions remain. Explicit version activation still restores the version
snapshot. If concurrent activations keep changing the selected version, the
hook returns `409 OF_DEPLOY_HOOK_ACTIVE_VERSION_CHANGED`; retry the trigger.

Unknown or repeated parameters are a `400 OF_DEPLOY_HOOK_PARAM_INVALID`
naming the key. The same trigger is also reachable through the ordinary
management API authentication (a scoped API key with `workers:write` or
`containers:write`, or a Worker token with the `code:deploy` scope limited
to its own Worker), which is what the console's in-page Trigger button
uses.

For credential-free external callers, mint a secret URL instead (master
token only, like Worker API tokens):

```http
POST   /api/v1/cells/{cell}/teams/{team}/workers/{name}/deploy-hooks   {"label":"ci"}
POST   /api/v1/cells/{cell}/teams/{team}/containers/{name}/deploy-hooks
GET    .../deploy-hooks            (metadata only; never the secret)
DELETE .../deploy-hooks/{hookId}   (revoke; the URL dies immediately)
```

Creation returns `{hook, secret, path}` once — only the secret's SHA-256
hash is stored. Triggering needs no header or session, because the URL
itself is the credential, scoped to the one target it was minted for:

```http
POST /api/v1/deploy-hooks/workers/{hookId}/{secret}/trigger?env=prod&build=latest&cache=0
POST /api/v1/deploy-hooks/containers/{hookId}/{secret}/trigger?env=prod&build=latest&cache=0
```

Unknown, wrong, or revoked secrets are an indistinguishable
`401 OF_DEPLOY_HOOK_INVALID`; triggers are rate-limited per hook
(30/minute, then `429 OF_DEPLOY_HOOK_RATE_LIMITED`) and audited under the
`deploy_hook` actor. The response echoes the normalized
`hook: {env, build, cache}` plus an `action` (`git-redeploy`, `rebuild`,
`image-redeploy`, `redeploy-current`, `reactivate`) and `built`, and
returns `202` when an image build was enqueued, `201` when a deployment or
git job was queued immediately. A build-backed container whose last build
context has expired fails `build=latest` with
`409 OF_DEPLOY_HOOK_CONTEXT_EXPIRED`; upload a new context or use the
deployments API to build again.

### Secrets Store

`PUT /api/v1/cells/{cell}/teams/{team}/secrets-store/{storeId}/{secretName}`
with `{value}` stores an encrypted team-level secret; `GET` lists names and
`DELETE` removes one (409 while any retained version references it).
These routes are master-only: the values are consumed by the team's Workers,
so scoped API keys, member keys and worker tokens are refused even with the
`teams:read`/`teams:write` or `*` scope.
`SECRETS_STORE` bindings carry `storeId`/`secretName`; `render-inputs` exposes
the value under `secrets-store:{storeId}:{secretName}`. The cell must
advertise the `secretsStore` capability. Secret deletion scans versions and
deletes the catalog row under the same per-secret advisory lock used by
version creation, so a concurrent deploy either commits first (DELETE 409)
or observes the deleted secret and fails closed.

Append `/references` to a secret path to read `{etag, workers}`. Each Worker entry contains `workerId`, `name`, `cellId`, `status`, `selected` and `versionCount`. The scope is the owning team across cells. Saved versions count even if never activated. Multiple binding names in one version count once. A suspended Worker can still have a selected version. Render inputs load shared secret values only for enabled Workers on the requesting cell.

Create with `If-None-Match: *` to avoid replacing an existing secret. Rotate or delete with `If-Match: "<etag>"` from the reference response. A stale condition returns 412. Clients omitting these headers retain unconditional PUT semantics and the existing deletion reference guard. PUT returns a fresh opaque `etag`. This acknowledges the catalog write. Workers pick up the value when their cells refresh render inputs. Two bindings in one Worker may alias the same item. Mapping the same secret name from two different stores in one Worker returns `422 OF_SECRETS_STORE_NAME_CONFLICT`.

### Flagship apps

`GET /api/v1/cells/{cell}/teams/{team}/flagship/apps` lists apps;
`PUT .../apps/{appId}` accepts `{config}` (validated by the portable Flagship
model and stored canonically); `DELETE .../apps/{appId}` removes it. The
resource has its own API-key scope: reads need `flagship:read` and mutations
need `flagship:write`, while `teams:*` does not reach flagship configuration.
Apps for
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
`GET /api/internal/clusters/{cell}/of/assets/{manifests,objects}/{digest}`.
The cell pulls only digests referenced by its retained publications.
`ASSETS` bindings reference the manifest digest, and `assetsRouting` /
`assetsRunWorkerFirst` control assets-first routing. Routing is version-scoped
and requires exactly one `ASSETS` binding; multiple unrouted asset bindings
remain valid. Rule lists are valid only with `ASSETS_FIRST` routing and must
use the runtime grammar (`/` or `!/` prefixes, no duplicates, bounded count
and length). `WORKER_FIRST` already means worker-first for all paths, so it
cannot carry a rule list. Invalid combinations are rejected at version
creation rather than stored as no-op routing state.

The deployment form reads an existing team-owned manifest at `GET …/teams/{team}/workers/{worker}/assets/manifests/{digest}`. It returns the file paths, object digests, byte sizes, MIME types and optional HTML and fallback settings. Changing only the handling policy uploads a new manifest that reuses the existing objects. Multiple binding-only asset manifests may coexist in one version. Setting `assetsBasePath` on a routed binding mounts it at a canonical directory such as `/docs/`.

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

### Durable Object pre-deploy snapshots and restore

When a deploy replaces a live Durable Object generation, the runtime can pin a
pre-deploy snapshot of that class's storage. The snapshot is tied to the
server-minted class storage key, not to the mutable class name. It is a
pre-switch copy, not a quiesced backup: the old generation may keep writing
while the switch is prepared. Writes after `snapshotAtMs` are therefore absent
from the snapshot whether they happened immediately before the switch or after
the new generation started. Pins are retention-bounded and expire; the active
list is an operational recovery surface, not a long-term backup archive.

`POST .../workers/{name}/durable-object-classes/{className}/pre-deploy-snapshots`
mints an asynchronous `DO_PRE_DEPLOY_SNAPSHOT_LIST` cell operation and returns the
shared `{opId,channel,statusUrl}` acknowledgement. Its payload contains only the
class storage key; the cell derives tenant, worker and pod placement from the
signed desired state. The optional `expiresAt` body field is the control-plane
operation expiry in epoch seconds, not a snapshot-retention setting. Poll
`statusUrl`; a DONE result has
`{snapshots:[{epoch,seq,manifest,files,bytes,snapshotAtMs,pinnedAtMs,expiresAtMs,
replacedVersion,version,writesLostMs,writesLostMsAtMs}]}`. `writesLostMs` is the
cell's write-loss estimate for that snapshot and `writesLostMsAtMs` is when the
cell generated the list answer. Writes continue until a confirmed restore
fences the class, so treat the duration as a lower-bound estimate rather than a
guarantee. Because this POST mints a bounded operation result rather than
reading an unbounded plane-side collection, the list-pagination rules for GET
collections do not apply; the relay accepts at most 32 entries, matching the
runtime's pin bound.

`POST .../workers/{name}/durable-object-classes/{className}/pre-deploy-restore`
is the two-step destructive operation. First submit `{epoch,seq}` without
`confirm:true`: the cell only estimates the loss and the DONE result is
`{confirmationRequired:true,writesLostMs,snapshotAtMs,replacedVersion,version}`.
Then submit the same snapshot identity with `confirm:true`; that operation's
DONE receipt is `{epoch,seq,manifest,writesLostMs,replacedVersion,version,
fencedEpoch,resumedEpoch,backupKept}`. The runtime omits `resumedEpoch` when
the class did not resume under a new placement epoch, and `backupKept` is a
boolean report rather than a success flag. The receipt's `writesLostMs` is the
pre-fence estimate and therefore a lower bound, not an exact measurement of
the writes discarded by the completed restore. A missing or expired pin,
generation mismatch or fencing precondition is an honest FAILED operation
rather than a successful empty restore. The confirmed restore rewrites the
class storage to the snapshot and discards writes after `snapshotAtMs`; the
replaced generation remains as a host-local backup only when `backupKept` is
true. Restore submissions are audited with the class storage key, snapshot
identity and confirmation bit. A confirmed restore is not safely repeatable as
a new operation, so the plane accepts at most one pending confirmed restore
for a class; an overlapping confirmed submission fails with `409` until the
earlier operation reaches a terminal state or expires before its first
delivery.

For a confirmed restore, `expiresAt` remains the cell's dispatch deadline. A
delivered operation is nevertheless not reclaimed at expiry: the plane keeps
it PENDING and redeliverable so the controller can replay a durably journaled
terminal outcome without driving the host restore a second time. If no
journaled outcome exists, the runtime answers the redelivery according to its
own expiry contract. Expiry alone is never proof that a delivered restore did
not run; when no terminal acknowledgement arrives the outcome remains unknown,
so inspect the cell and operation rather than bypassing the guard with another
control-plane or host-local restore. The relay also fails a confirmed restore
terminally when the transport outcome is ambiguous, because re-driving the
same snapshot could discard writes made after an unacknowledged first restore.
Such a FAILED operation is not by itself proof that the host changed nothing;
only an explicit pre-check error (for example a missing or expired pin) is a
safe precondition failure.

Both endpoints fail closed with `409 OF_CELL_CAPABILITY_MISSING` before minting
an operation unless the selected cell reports `doPreDeployRestore`. Listing
uses the `durable-objects:read` API-key scope; restore uses
`durable-objects:write` and is a critical step-up action.

Rollback and restore are independent operations. Activating an older Worker
version rolls back code and configuration only; it does not restore Durable
Object data, and restoring data does not roll back the code. To recover from a
bad deploy that corrupted data, activate the known-good version when needed and
separately restore the intended pre-deploy snapshot, using its
`replacedVersion`/`version` pair and `snapshotAtMs` to choose the boundary.

### Durable Object export

`POST .../workers/{name}/durable-objects/{className}/exports` exports one
object's SQLite database from cold storage as a ZIP (`of durable-objects
export`). The body names exactly one object: `{name}` (the `idFromName` input)
or `{id}` (a 64-hex id that must be valid for the class namespace, otherwise
`400 OF_DO_EXPORT_INVALID_ID`). The plane derives the storage id itself, so
raw names are never sent to the cell or stored; the audit event
`durable_object.export` records the id and whether a name or id was given.
KV-only classes answer `403 OF_DO_EXPORT_UNSUPPORTED`, and an unknown class
`404`. Each team may have 2 exports in flight and submit 10 per rolling
minute; beyond that the plane answers `429 OF_RATE_LIMITED` with
`Retry-After`.

The operation is asynchronous; poll `GET /api/v1/cells/{cellId}/ops/{opId}`.
Its DONE result is `{bytes,sha256,incomplete,stop,snapshot:{epoch,seq},
replayedThroughLsn,artifactRef}`. `incomplete:true` means the latest
cold-storage state could not be fully replayed and the archive holds the
newest consistent point. The plane checks the digest and size against the
uploaded artifact before it accepts the result. Then
`POST .../exports/{opId}/download-url` mints a signed path, audited as
`durable_object.export_download`. The artifact counts against the team
transfer quota and expires one hour after upload; signed URLs never outlive
it. Both endpoints need the `durable-objects:write` scope, are high step-up
actions, and fail with `409 OF_CELL_CAPABILITY_MISSING` unless the cell
reports `doExport`.

### Vars, secrets, hostnames

| Method         | Path                                 | Purpose                                                                   |
| -------------- | ------------------------------------ | ------------------------------------------------------------------------- |
| GET/PUT/DELETE | `.../vars[/{key}]`                   | plain vars (`{value}` on PUT)                                             |
| PUT            | `.../vars`                           | batch-set plain vars from `{entries: [{key, value}]}`                     |
| GET            | `.../secrets`                        | secret **names only**                                                     |
| PUT            | `.../secrets`                        | batch-set secrets from `{entries: [{key, value}]}`                        |
| PUT/DELETE     | `.../secrets/{key}`                  | set/remove a secret value                                                 |
| GET            | `.../hostnames`                      | list the worker's hostnames (same entries the worker detail embeds)       |
| POST           | `.../hostnames`                      | `{hostname}` lowercase FQDN, labels ≤63 chars; global uniqueness enforced |
| DELETE         | `.../hostnames/{hostname}`           | remove a hostname                                                         |
| POST           | `.../hostnames/{hostname}/tls-check` | on-demand TLS probe of a verified custom hostname                         |

A pending custom claim is not proof of ownership. When another Worker or standalone container attaches a hostname whose existing rows are all unverified pending custom claims, the attach endpoint still returns 201 with `preemption: true` and a TXT challenge belonging to the caller. Worker detail, the `GET .../hostnames` collection and standalone-container hostname/domain readbacks include that live challenge as a pending custom entry marked `preemption: true`, with its TXT name, value and expiry but without identifying the other claimant. If the competing claim is abandoned first, the caller's challenge remains visible and actionable as an ordinary pending entry. The entry is not routable; it disappears when the challenge expires, when the caller deletes it, when another claimant wins the race, or when verification turns it into the caller's ordinary verified claim. Verified or managed occupancy still refuses the challenger with 409.

**TLS verification lifecycle.** Once a custom hostname is DNS-verified, the plane actively probes it: it resolves the hostname (optionally through `PLANE_TLS_PROBE_DNS_SERVERS`), opens a TLS handshake to port 443 with the hostname as SNI, validates the certificate chain (system roots plus the optional `PLANE_TLS_PROBE_CA_FILE` bundle for private/staging ACME) and verifies the certificate actually covers the hostname. Because the hostname's DNS answers are tenant-controlled, the probe dials only globally routable resolved addresses: a hostname that resolves only to private, loopback, link-local or cloud-metadata addresses is refused without connecting (`blocked`, a `FAILED` verdict). Private test lanes and split-horizon deployments whose edge legitimately answers on a private network can opt in with `PLANE_TLS_PROBE_ALLOW_PRIVATE_ADDRESSES=1`, which widens the guard to private-network addresses while loopback, link-local and metadata addresses stay blocked; never enable it where tenants control the probed DNS answers. The probe distinguishes the edge serving its fallback certificate — the unambiguous "ACME issuance has not completed" signal — from expired, name-mismatched and untrusted certificates, DNS failures, refused/timed-out connections and TLS-layer errors. Worker detail hostnames carry the verdict as `tlsStatus` (`PENDING`/`ACTIVE`/`FAILED`), `tlsError` (the probe's factual error string), `tlsErrorKind` (`dns`/`connect`/`timeout`/`tls`/`no-cert`/`cert-expired`/`cert-mismatch`/`cert-untrusted`/`blocked`/`other`), `tlsCheckedAt`, `certExpiresAt`, `tlsActionRequired`, `tlsNextRetryAt` and `tlsStale` (true when the sweep is overdue by more than 3× its interval). A hostname never probed serializes none of these fields — untested is the absence of a verdict, never a claim. `PENDING` means the hostname was verified inside `PLANE_TLS_PROBE_PENDING_MS` (default 30 minutes) and issuance is still expected; past that window the same observations become `FAILED`. The background sweep re-probes verified custom hostnames every `PLANE_TLS_PROBE_INTERVAL_MS` (default 10 minutes; `0` disables the sweep for deployments where the plane cannot reach its own edge, e.g. NAT without hairpinning — the console then honestly shows hostnames as untested). Each pass claims every never-probed or interval-overdue hostname rather than a fixed-size batch, oldest first, under a soft wall-clock budget; a budget-limited pass leaves the remaining oldest hostnames to the next pass and logs the deferred backlog. The on-demand endpoint returns the persisted verdict when it is fresh and not actionable; otherwise it probes synchronously, persisting the result, so an operator-visible "retry now" really runs a new handshake; it answers 409 for managed hostnames (covered by the platform wildcard — there is no per-hostname lifecycle) and for unverified hostnames (the edge never routes them, so there is nothing to probe). Probe execution is tri-state at the persistence boundary: a completed handshake persists `ACTIVE`/`PENDING`/`FAILED`, while an inconclusive failure returns 503 `OF_TLS_CHECK_UNKNOWN` and leaves every stored field unchanged. Inconclusive covers probe-runner errors and failures local to the plane: resolver timeouts, SERVFAIL/refused answers and `EAI_*` lookup errors, and local network errors such as `ENETUNREACH`/`ENETDOWN`/`EADDRNOTAVAIL`. NXDOMAIN/no-data answers, certificate and TLS errors, and remote connection failures remain verdicts. The sweep, manual retry and post-deploy audits share one PostgreSQL advisory lock per hostname, because the first handshake is also what triggers exact-host ACME issuance at the edge. The lock is taken with a non-blocking try-lock and the whole critical section (re-read, probe, update, notification) runs on the connection that holds it, so contention never parks pool connections: a manual retry that finds the lock held answers 409 `OF_TLS_CHECK_IN_PROGRESS` (the running check persists its verdict shortly), and the sweep and post-deploy audits skip that hostname for this round. Probe sessions are also bounded process-wide, because a probe keeps its pooled connection for the whole outbound handshake: at most four handshakes run at once per plane process, and a team may run at most one on-demand check at a time. The slot is reserved before a probe asks the pool for a connection, so a manual check that finds the bound full answers 429 `OF_TLS_CHECK_THROTTLED` before taking a connection and leaves the stored verdict untouched; the sweep and post-deploy audits wait for a slot instead of skipping, and the sweep keeps the process-wide bound only so a single-team fleet still drains its backlog in one pass. Inside the lock, a hostname whose stored verdict is younger than 30 seconds is not probed again, even when that verdict is actionable; the manual endpoint returns it with `cached: true`. **Vantage-point honesty:** the probe runs from the plane, so `ACTIVE` proves the edge serves a valid certificate for the hostname as seen from inside the deployment network — it does not by itself prove public reachability end-to-end, and `connect`/`timeout` failures can reflect the plane's own egress rather than the edge. Operators should read failure remediation hints with that in mind.

Standalone container custom domains are budgeted: a container may hold at most 32 and a team at most 256 across its containers, enforced against the stored hostname rows on every create path and on the incremental bind route (`409 OF_CUSTOM_DOMAIN_LIMIT` past either cap; re-claiming a hostname the container already owns allocates nothing and stays allowed). The bind route is also rate-limited per team (20 attempts per minute, then `429 OF_CUSTOM_DOMAIN_RATE_LIMITED` with `Retry-After`). Standalone container custom domains use the same verdict fields and the same sweep. `POST /api/v1/cells/{cellId}/teams/{teamId}/containers/{name}/domains/{hostname}/tls-check` is the manual retry endpoint. Container create, redeploy and rollback responses are decided by the workload deployment transaction only; afterwards the plane asynchronously probes every verified custom domain of the container and records the resulting tri-state evidence object as `tlsAudit` on the immutable deployment row. Post-deploy audits run through a process-wide queue (at most two at a time, and never two for the same container); a newer audit request for a container still waiting in the queue replaces the older one, and a hostname whose lock is held elsewhere is recorded as `UNKNOWN` (skipped). Routing, DNS or certificate failure can therefore mark the domain and audit as requiring action, but cannot roll back an otherwise healthy workload deployment.

**A create with an HTTP port but no hostname is flagged.** A standalone container create that declares an `http` port but ends up with no hostname — no `autoDomain`, no `domains`, or a template that assigns none — succeeds with an ACTIVE deployment that no route reaches; the container is reachable only from its environment network. The create response (image, template, upload and GitHub sources alike) then carries `warnings: [{code: "container_no_hostname", message: "..."}]`, and a stack template create repeats the warning on each affected service. The warning is advisory: it never blocks or changes the create, and a container without an HTTP port is not warned about because it is internal by design. To fix an affected container without deleting it, attach a custom domain with `POST /api/v1/cells/{cellId}/teams/{teamId}/containers/{name}/domains`; the platform-managed hostname is create-time only, so that path requires recreating the container with `autoDomain: true`.

**Version-scoped JSON variables.** Admin clients can call `POST .../json-vars` with the active `baseVersionId` (either its `versionId` or its `rowId` UUID), the complete `jsonVars` object, and optional `activate` (default true). Each key accepts an object, array, number, boolean or null up to 16 KiB of serialized UTF-8, nested at most 64 arrays/objects deep, with finite numbers only and well-formed UTF-16 in every string and key (no lone surrogates). These limits keep values within what the runtime's JSON parser accepts; the same checks apply to non-string `vars` and to the `jsonVars` patch on `deploy-source`, and a violation returns 400 before anything is stored. Omit a key to remove it. Text variables and secrets have their own endpoints; a string value submitted here is rejected with a message naming the text-variable endpoint (`PUT .../vars/{key}`). The plane copies the original bundle and version settings, reads the latest text variables under the Worker lock, validates names and storage references, and returns `{versionId, activated, revision}`. Use `activate:false` to save a candidate with a null revision. Concurrent edits based on an obsolete selection return 409. Selecting a version with JSON values on a cell with a missing or false `jsonBindings` bit returns `409 OF_CELL_CAPABILITY_MISSING`. Removing all JSON values can restore a compatible version.

**Compatibility policy.** Authenticated `GET /api/v1/worker-compatibility` returns `data: {workerdVersion, maxDate, maxFlags, flags, conflicts}`. Each conflict is a pair of mutually exclusive flag names. The ceiling follows the workerd release pinned by this plane. Worker defaults require a valid calendar date. Source deployments validate the effective settings before storing the bundle, including when staging a candidate. Version creation and activation also validate the settings. Policy violations return 422 with `OF_COMPATIBILITY_DATE_INVALID`, `OF_COMPATIBILITY_FLAGS_LIMIT`, `OF_COMPATIBILITY_FLAG_UNSUPPORTED` or `COMPAT_FLAG_CONFLICT`. A rejected activation preserves the current selection.

**Active compatibility and metadata.** Worker detail returns `activeCompatibility` with `date` and `flags`, or null before first selection. A version declaring `versionMetadata` emits the native `{type:"versionMetadata",name}` binding. The cell constructs `{id,tag,timestamp}` from the selected version. The timestamp is the same UTC creation time shown by the versions API.

`PUT .../default-hostname` accepts a hostname and boolean `enabled`. Disabling an attached managed hostname keeps the unique claim and removes only its route from the desired state. Enabling can also restore the installation's configured default if its row is missing. Another owner's claim returns 409. Responses contain the requested state and its publication revision, or null without a publication. Repeating the same setting keeps the prior revision. In the Worker detail, `defaultHostname` is the eligible configured name or null. Disabled rows carry `routeEnabled: false` alongside their original verification status. A stored `routeRevision` can be used to look up the cell ACK after a reload. The existing DELETE endpoint releases the claim.

Worker text vars, JSON vars and secrets share one environment budget: at
most 128 entries per Worker, and each text var or secret value is at most 5
KiB of UTF-8. The budget is enforced both by the direct config endpoints and
before version activation so many small writes cannot amplify the cell
render-inputs payload.

`PUT .../vars/{key}` updates the worker-level var table immediately, and
`PUT .../vars` / `PUT .../secrets` do the same for a whole batch: every entry
(upserted by key, at most 128, no duplicate keys) is validated and applied in
one transaction with a single publication, so bulk imports are all-or-nothing
instead of one revision per key. Standalone containers expose the same batch
shape (`PUT .../containers/{name}/vars|secrets`, secrets entries may carry
`asFile`), applied as one redeploy. Activating a version replaces the whole
worker var set with that version's `vars` (CF version semantics) unless the
version was created with `keepVars: true`, in which case remote-only text vars
survive and same-name deploy values win. Env names must be unique across vars,
secrets, bindings, `jsonVars`, and `versionMetadata`.

Wire-level `varRef` and `secretRef` in new publications are scoped to the owning Worker, including explicitly declared aliases. Resolve them against the matching tenant map in `render-inputs`. The public Worker API still accepts the original logical key. During upgrade the plane serves unambiguous bare keys used by retained legacy generations until the scoped revision is applied. An ambiguous legacy key is withheld. Publish the cell and check its ACK before relying on same-named keys across Workers on upgraded installations.

The reference plane encrypts secret values in Postgres with AES-256-GCM
(`enc:v2:<iv>:<tag>:<ciphertext>`) under the dedicated `PLANE_SECRETS_KEY`.
Each ciphertext is additionally authenticated against its owning table,
primary-key coordinates, and column. A boot-time migration reseals legacy
`enc:v1` and pre-encryption plaintext rows; after it completes, runtime reads
accept only `enc:v2`. The port still keeps values out of `desired` and out of
secret-name reads; only `render-inputs` reveals them.

**Imported ACME certificates.** `POST /api/v1/certificates/import` accepts a
Traefik `acme.json` document as the raw request body, with optional
`?dryRun=1` and repeated `hostname=` (or one comma-separated `hostnames=`)
parameters for names that are being configured but have no stored row yet.
Valid entries that cover a configured hostname are stored; the response
separates `imported`, `skipped` and `invalid` entries with safe reasons, and
never echoes key material. `GET /api/v1/certificates` lists metadata only.
Both routes are master-token-only and intentionally API-only. Their intended
client is migration automation run by an operator with the master token; the
installer uses the equivalent in-plane importer so the source file can be
streamed without exposing the API credential. Imported private keys are sealed with
`PLANE_SECRETS_KEY`; the `tls-materializer` loads the certificates into
Traefik's file provider and removes them when they enter the renewal takeover
window (`PLANE_CERT_RENEWAL_TAKEOVER_DAYS`, default 7), so the normal resolvers
renew before expiry. See [acme-json-import.md](acme-json-import.md).

**Team mTLS client certificates.** `POST /api/v1/teams/{team}/mtls-certificates`
accepts `name`, `certificatePem` and `privateKeyPem`. The chain must contain
only PEM certificate blocks in leaf-first order, each certificate signed by the
next; the leaf must be unexpired and the private key must match its public key.
A team may store at most 100 certificates, and duplicate names or duplicate leaf
material conflict. `GET /api/v1/teams/{team}/mtls-certificates` and
`GET .../mtls-certificates/{certificateId}` return metadata only: fingerprint,
subject, issuer, serial number, chain length, validity times, `status`
(`not-yet-valid`, `active` or `expired`), revision and timestamps. Certificate
PEM bodies and private keys are never returned. `PUT .../{certificateId}`
rotates name and material under the stable certificate id and bumps `revision`;
`DELETE .../{certificateId}` removes both. The private key is sealed with
`PLANE_SECRETS_KEY` under the row-bound `enc:v2` format, rotation and deletion
are audited without key material, and every route in this family is
master-token-only.

Worker versions bind a certificate with a `MTLS_CERTIFICATE` binding
(`{type, name, resourceId: certificateId}`). Admission fails closed unless the
cell reported the `mtlsCertificates` capability bit, and the certificate must
exist in the deploying team. The signed snapshot carries only the certificate
reference plus the storing row's `revision` as a rotation fence; the chain and
private key travel solely through the internal render-inputs channel. Rotation
republishes every serving worker that references the certificate with the new
revision — no redeploy — and deletion is refused with
`OF_MTLS_CERTIFICATE_IN_USE` while an active version still references the
certificate. Cells report support through the `mtlsCertificates` ACK
capability, which the runtime does not emit yet (becoolme/openflare#1292);
until a pinned runtime reports it, every admission of the binding fails
closed, and the pinned runtime itself gains the binding implementation
through the runtime pin bump (#2238).

### Bundles

| Method | Path                                    | Purpose                                                                                                                                                                                           |
| ------ | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PUT    | `/api/v1/cells/{cell}/bundles/{digest}` | runtime stored document; `digest` is sha256(canonical manifest) and the inner `digest` is re-verified. Legacy raw bytes whose sha256 equals the path are accepted for control-plane-only fixtures |
| GET    | `/api/v1/cells/{cell}/bundles/{sha256}` | download (content-addressed)                                                                                                                                                                      |

### Service resources

Each service has a resource table plus a data channel. Data operations are
asynchronous cell-ops, so they return `{opId, channel, statusUrl}` (`202`) and
the caller polls `statusUrl` — a relative URL like
`/api/v1/cells/{cell}/ops/{opId}` — as `GET <statusUrl>?waitMs=`. The full
submit -> poll -> result sequence is:

```sh
curl -sS -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  "$PLANE/api/v1/cells/$CELL/d1/databases/<database-id>/query" \
  -d '{"sql":"select 1"}'
# {"data":{"opId":"<id>","channel":"d1","statusUrl":"/api/v1/cells/<cell>/ops/<id>"}}
curl -sS -H "$AUTH" "$PLANE<statusUrl-from-the-response>?waitMs=10000"
# {"data":{"channel":"d1","op":{"id":"<id>","status":"DONE","result":[...],"bookmark":"<bm>","error":null,...}}}
```

An op that passes its
`expiresAt` before the cell ever received it reads `EXPIRED` (the job sweeper
writes the same transition); an op the cell did receive stays `PENDING` so a
late ack can still land. The per-resource `GET .../ops` routes stay collection
reads (recent ops for that resource); there is no per-resource GET-by-id alias
— poll the returned `statusUrl` for one operation.

| Service    | Resource endpoints                                                                    | Data/ops                                                                                                                                                                                                                                                                                                                                           |
| ---------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1         | `GET/POST /d1/databases`, `GET/PATCH/DELETE /d1/databases/{id}`, `GET .../promotions` | `POST .../query {sql,params?,session?,idempotencyKey?}` (a retried POST with the same key replays the original op; the same key with a different payload is a 409), `POST/GET .../migrations`, `GET .../migrations/status`, `POST .../promote`, `POST .../takeover`, `POST .../time-travel`, transfer export/import endpoints below, `GET .../ops` |
| R2         | `GET/POST /r2/buckets`, `DELETE /r2/buckets/{name}`                                   | `POST .../ops {kind,payload}` for `R2_LIST/HEAD/GET/PUT/DELETE`; `GET .../ops`; cell-local DELETE queues `STORAGE_PURGE` and returns `202 {opId}`; S3-compatible endpoint (`/s3/...` or root path style) with team token routes `GET/POST/DELETE /api/v1/teams/{teamId}/r2/tokens`                                                                 |
| KV         | `GET/POST /kv/namespaces`, `DELETE /kv/namespaces/{id}`                               | `POST .../ops {kind,payload}` for `KV_GET/PUT/DELETE/LIST/BULK_PUT/BULK_DELETE`; `GET .../ops`; DELETE queues `STORAGE_PURGE` and returns `202 {opId}`                                                                                                                                                                                             |
| Queues     | `GET/POST /queues`, `PATCH/DELETE /queues/{id}`                                       | `POST .../messages` with `{"messages":[{"body","contentType"?,"encoding"?,"delaySecs"?}],"idempotencyKey"?}` (see [Sending messages](#queues-http-pull-consumers)); producers/consumers are worker bindings                                                                                                                                        |
| K2         | `GET/POST /k2/streams`, `GET/PATCH/DELETE /k2/streams/{id}`                           | `GET .../{id}/binding`; produce stays on the worker binding data plane; subscriptions + consume/ack/nack/extend/config below                                                                                                                                                                                                                       |
| Workflows  | `GET/POST/DELETE .../workers/{name}/workflows[/{wf}]`                                 | `POST .../workflows/{wf}/ops` for `WF_CREATE/GET/ACTION/EVENT/DELETE`; `GET .../ops`                                                                                                                                                                                                                                                               |
| Vectorize  | `GET/POST /vectorize/indexes`, `DELETE /vectorize/indexes/{id}`                       | `GET .../{id}/binding`; DELETE queues `STORAGE_PURGE` and returns `202 {opId}`                                                                                                                                                                                                                                                                     |
| Hyperdrive | `GET/POST /hyperdrive`, `GET/DELETE /hyperdrive/{id}`, `PUT .../{id}/credential`      | `GET .../{id}/binding`; credentials are write-only and delivered only through cell render-inputs                                                                                                                                                                                                                                                   |
| PG         | `GET/POST /pg`, `GET/PATCH/DELETE /pg/{id}`, `PUT .../{id}/credential`                | `GET .../{id}/binding`; tokens are write-only and delivered only through cell render-inputs                                                                                                                                                                                                                                                        |

KV namespace responses (`GET` list and `POST` create) use camelCase fields
(`namespaceId`, `physicalId`, `teamId`, `clusterId`, `title`, `sharedStorage`,
`createdAt`), matching the rest of the management API.

`PATCH /d1/databases/{id}` and `PATCH /k2/streams/{id}` rename the catalog
record in place (`{name}`, validated exactly like create). The `database_id` /
`stream_id`, bound Workers and stored data are unchanged, so no delete +
recreate is needed to rename. The new name must be free in the owning team on
that cell (409 otherwise), and a rename while a storage purge is pending is
rejected with 409. Deployments that reference a database or stream by name
must be updated to the new name; references by id are unaffected.

### D1 sessions and replica-aware reads

`POST .../d1/databases/{id}/query` accepts an optional `session` string that
selects the D1 session consistency for that statement. The value is one of:

- `first-primary` — start or continue a session on the writer;
- `first-unconstrained` — start a session without a primary requirement;
- a bookmark returned by an earlier query operation — pin the read to at least
  that commit.

The terminal operation returned by `GET /api/v1/cells/{cell}/ops/{opId}` (and
the D1 op listings) carries a `bookmark` field when the cell reports one. To
get read-your-writes semantics within a session, wait for the write operation
to reach `DONE`, read its `bookmark`, and pass that bookmark as `session` on
later reads. A read pinned to a bookmark is served at or after that commit:
the runtime routes eligible reads to a read replica only when its watermark
covers the bookmark and otherwise uses the writer. `first-primary` always uses
the writer. Bookmarks are opaque signed commit positions scoped to one
database; they are not credentials. The `session` field is included in the
idempotency payload comparison, so reusing an `idempotencyKey` with a different
session answers `409`.

Cells on the pinned runtime (`OPENFLARE_CONTRACT_REV`, which includes
becoolme/openflare#1290) forward `session` to the writer and report the
commit bookmark on every `DONE` op. Plane query operations always execute on
the writer, so a bookmark-pinned plane read returns the committed rows and a
bookmark at or after the one it was given. Read replicas (`of-sql follower`)
serve read-only traffic inside the cell and enforce the same contract: a
replica answers a bookmark it covers, refuses a newer one with `409
OF_REPLICA_STALE` so the caller falls back to the writer, refuses
`first-primary` with `409 OF_REPLICA_PRIMARY_REQUIRED`, and rejects forged or
foreign bookmarks with `409 OF_REPLICA_BOOKMARK_INVALID`. Cells older than
that runtime ignore `session` and report `bookmark: null`; the reads still
execute on the writer.

`scripts/e2e-d1-sessions.mjs` proves read-your-writes end to end against a
replicated test database: it runs the plane, a cell-controller, an `of-sql`
writer and an `of-sql` follower from the pinned runtime, writes through the
plane, pins reads to the returned bookmarks on both the plane and the replica,
holds the replica behind the writer to show it refuses the newer bookmark
instead of serving stale rows, and checks the replica serves that bookmark
once it catches up. The `e2e-fullstack` CI job runs it on every pull request;
see [fullstack-e2e.md](fullstack-e2e.md#d1-sessions-read-your-writes) for the
local invocation.

### S3-compatible R2 endpoint

The plane exposes a path-style S3 API for R2 buckets on the plane origin. Use
`--endpoint-url https://<plane>/s3` (or the plane origin directly); only
`GET/HEAD/PUT/DELETE` (plus `POST ?delete` for DeleteObjects) are accepted and every request must be signed with AWS
Signature Version 4 over the `s3` service. The credential scope region is
accepted as signed (`auto` works for AWS CLI with `--region auto`). Supported
operations are ListBuckets (`GET /`), HeadBucket (`HEAD /{bucket}`),
GetBucketLocation (`GET /{bucket}?location`), ListObjectsV2
(`GET /{bucket}?list-type=2`), Get/Head/Put/Delete object, and DeleteObjects
(`POST /{bucket}?delete`). Presigned query-string URLs generated by AWS SDK
presigners are accepted; header-signed requests allow 15 minutes of clock skew,
presigned URLs expire at `X-Amz-Date + X-Amz-Expires` (maximum 7 days), and
incoming request bodies are capped at the same 4 MiB inline cell-op limit as
the management R2 operations. Multipart uploads and CreateBucket/DeleteBucket
are not implemented in this phase and return `501 NotImplemented`.

Create, list and revoke S3 API credentials on the console's R2 page, under
**S3 API tokens**, or with the token routes (master token or an administrator's
console session):

| Request                                             | Behavior                                                                                                                                                                                                                                                                                              |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/teams/{teamId}/r2/tokens`              | List up to 200 newest token records (`truncated` true when older rows exist). Secrets are never returned.                                                                                                                                                                                             |
| `POST /api/v1/teams/{teamId}/r2/tokens`             | Create `{label, bucketName?, expiresAt?}`. Returns `{token:{accessKeyId, secretAccessKey, ...}}` once; the secret is sealed at rest. Omit `bucketName` for team-wide access or pin the token to one bucket (resolved to its physical bucket ID, so recreating a bucket does not revive an old token). |
| `DELETE /api/v1/teams/{teamId}/r2/tokens/{tokenId}` | Revoke the token idempotently; the next S3 request fails with `InvalidAccessKeyId`.                                                                                                                                                                                                                   |

S3 requests authenticate as the owning token, are restricted to the token's
team (and optional bucket) with no caller-supplied scope fields, and are
recorded in the audit log under actor kind `r2_token`. Cross-team bucket names
return `NoSuchBucket` and never create a cell operation. Token creation and
revocation are audited as `r2.s3_token.create` / `r2.s3_token.revoke`.

Per-bucket R2 proxies accept an optional `backend` on creation. The supported types are `cloudflare-r2` and `s3`. Use `POST /r2/backend-tests` for preflight and `POST /r2/buckets/{name}/probe` for a retry or credential rotation. A ready proxy detaches asynchronously and preserves remote objects. [Request examples and operation results](r2-proxy-backends.zh-CN.md)

`PUT /r2/buckets/{name}/public-access` turns on read-only HTTP serving and
assigns the automatic platform-managed hostname `<bucket>.<default worker
domain>`. `POST/DELETE /r2/buckets/{name}/domains` attach or remove a custom
hostname. Only the automatic name is `VERIFIED` without a DNS proof: an
operator-supplied name is claimed `PENDING/CUSTOM` and the response carries a
`verification` object with the `_openflare.<host>` TXT record. It starts serving
only after `POST /r2/buckets/{name}/domains/{hostname}/verify` finds that
record. Claims recorded before this proof was required are downgraded to
`PENDING/CUSTOM` by the control plane; re-post the same hostname to retrieve a
fresh challenge, then verify it.

New catalog KV namespaces and R2 buckets return `shared_storage: true`. Use
the logical `namespace_id` or `bucket_name` in a Worker binding. Each new
version pins the matching physical address used by cell operations in the
same team and cell. Recreating a resource allocates a fresh physical ID.
Deleting a resource referenced by a selected version or reactivating a
version pinned to a retired resource returns 409. Version creation carrying
an R2 binding requires the cell's `r2` capability bit — the bit is reported
only when the cell has an R2 backend wired — and returns
`409 OF_CELL_CAPABILITY_MISSING` otherwise, the same gate KV (`kv`) and D1
(`d1`) bindings already apply.

Version creation positively resolves KV and R2 targets before admitting a
version. A KV binding must name a catalog `namespace_id` owned by the
Worker's team and cell. An R2 binding for a shared-storage bucket may use
either the logical `bucket_name` or the current physical `bucket_id` (both
are the spellings version insertion resolves); a missing target or one owned
by another team or cell fails with 400 (`KV namespace is not declared` or
`R2 bucket is not declared`). A target whose shared incarnation was deleted
keeps the stronger 409 (`... no longer exists`) instead of collapsing into
the never-declared case.

Version activation repeats the same catalog validation for KV, D1, queue,
hyperdrive, and R2 binding targets before re-signing a version. A target
deleted or retired since admission fails rollback with 409 naming the binding
and target, and the Worker keeps serving its current version. Shared-storage
KV/R2 activation validates the version's pinned physical incarnation, so a
same-name replacement is never substituted for the deleted resource.

Deleting a cell-local KV namespace or R2 bucket is asynchronous. After the
reference check the plane submits `STORAGE_PURGE` for the server-minted
physical id and returns `202 {opId, seq, channel:"cell",
status:"PURGE_PENDING", statusUrl}`. Repeated deletes reuse the pending op.
The catalog row stays visible until the cell reports `complete:true`, but it
is already retired: pending data operations are canceled once, new data
operations and new bindings are rejected, and activation of an inactive
version that points at the resource fails closed. An incomplete purge ack is
requeued with backoff; a failed, expired, or permanently incomplete purge
leaves the catalog row so a later DELETE can submit a fresh pass. A cell
without both `storagePurge` and the relevant `kv`/`r2` backend capability
returns 409 and leaves the resource intact. R2 proxy buckets remain the
exception documented above: detaching the OpenFlare mapping never deletes
objects in the remote bucket.

Legacy rows return `shared_storage: false`. Existing versions keep their
original addresses, and the compatibility identity is narrower than the
shared-storage one: a legacy KV binding is valid only by its logical
`namespace_id`, and a legacy R2 binding only by its `bucket_name` — their
physical ids are not catalog aliases. Legacy rows are not tombstoned when
deleted, so a later deploy to one takes the same 400 never-declared path
rather than the shared-storage 409. A name-based R2 binding or a logical
KV binding can contain different data from the management browser. Inspect
both stores before migrating. Because one legacy catalog row can represent
both keyspaces while `STORAGE_PURGE` can attest only the physical one,
deleting such a KV namespace or cell-local R2 bucket returns 409 rather than
pretending the whole resource was removed. [Migration design](workers-api-parity.zh-CN.md#6-需要上游配合的实施方案)

K2 streams are cell/team-scoped ownership records. The stream routes have
their own API-key scope: reads need `k2:read` and mutations (create,
delete/purge) need `k2:write`. Consumption runs through subscriptions,
executed on the cell as `K2_OP` cell ops (`POST .../k2/streams/{id}/subscriptions`
with `{name, startAt: earliest|latest}`, `GET .../subscriptions[/{subscriptionId}]`,
`DELETE .../subscriptions/{subscriptionId}`, `POST .../subscriptions/{id}/consume`
with `{workerId, maxRecords?}` leasing a batch for five minutes,
`POST .../subscriptions/{id}/batches/{batchId}/ack|nack|extend`, and
`GET/PUT .../k2/streams/{id}/config` for retention). Handlers wait briefly
server-side (`?waitMs=` 0–10000, default 5000) and otherwise return the
standard `202 {opId, channel, statusUrl}`; consume responses carry
worker-facing base64 record content. Subscription/config reads need
`k2:read`; subscribe/unsubscribe/configure and the lease operations need
`k2:write` (consume leases, like queue pull). Typed backend failures keep
their codes (`OF_K2_CONFLICT` 422, `OF_K2_SLOTS_FULL` 429,
`OF_K2_LEASE_LOST` 409, `OF_K2_SUBSCRIPTION_NOT_FOUND` 404). The wrangler-facing
stream name is display-only; version bindings must carry the server-minted
32-hex `stream_id`, and missing or cross-team/cell references fail version
creation. Creating an already-existing stream name is idempotent and returns
the existing row. Delete submits a generic-cell `DROP` op with payload kind
`k2`; the row remains until the DONE ack, repeated deletes reuse the same
pending op, new version bindings are rejected while purge is pending, and
re-create after completion mints a fresh random id. Version creation, purge enqueueing and ACK-time catalog retirement serialize on a per-stream PostgreSQL advisory lock, so a
concurrent deploy/delete cannot leave a version pointing at purged storage:
either the version commits first and delete returns 409, or the delete wins
and the version fails closed. Only a DONE ack whose of-sql result is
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
returns `202 {opId, seq, channel:"cell", status:"PURGE_PENDING", statusUrl}`. Repeated
deletes reuse the pending op. The catalog row is retired only when the DONE
ack carries a successful of-sql drop result; DONE+failure or FAILED leaves
the row so a later DELETE can submit a fresh purge op. A queue DROP is held to
the stricter result shape: `success:true` must also carry a boolean `dropped`.
`dropped:true` retires the row. `dropped:false` is accepted as an idempotent
no-op only when the control plane has no evidence that the queue was used; the
stored result then carries `reason:"not-found"` so the no-op is explicit. An
unexpired pending or completed `QUEUE_SEND`, `QUEUE_PULL`, `QUEUE_ACK` or
`QUEUE_HTTP_CONFIG` op, or a queue record in the cell's resource history, is
such evidence: the ack is recorded as FAILED with an error naming the
contradiction, and the catalog row stays in place for a retry. A cell-supplied
non-empty `reason` on `dropped:false` is also accepted, which lets a newer
runtime report an idempotent replay without a control-plane change. Version creation, purge enqueueing and ACK-time catalog retirement serialize on per-resource PostgreSQL advisory locks
(`d1:<id>`, `queue:<id>`), including indirect queue consumer and DLQ
references, so a concurrent deploy/delete cannot both succeed and leave a
version pointing at purged storage.

D1 migrations are idempotent control-plane operations rather than bare SQL
batches. `POST .../d1/databases/{id}/migrations` filters names already present
in the plane migration ledger before enqueueing `MIGRATIONS_APPLY`. If nothing
remains it returns `200 {status:"NOOP", alreadyApplied}` and no op; otherwise it
returns `202 {opId, seq, channel:"d1", status:"PENDING", reused, alreadyApplied, statusUrl}`. While an unexpired migration
op is pending for the same database, a retry of the same pending migration set
reuses that op (`reused:true`) and a different set returns 409 instead of
interleaving two migration chains. The ledger filter, in-flight check and op
insert are one transaction serialized on the database row lock.

`GET .../migrations` returns applied ledger entries in the same numeric-aware
path order used by runtime migration discovery (`9_...` before `10_...`;
numerically equal prefixes fall back to lexicographic order).
`GET .../migrations/status` returns those entries plus pending migration ops. DONE
and FAILED migration acks both record the committed prefix reported in
`result.applied`, because the cell executes migrations in payload order and stops
at the first failure.
Reports outside the op payload or after the first unreported name are dropped
fail-closed, so a contradictory cell cannot make unapplied migrations vanish
from future retries.

Hyperdrive rows are cell/team-scoped. Creation is not idempotent: a duplicate
name returns 409 because the write-only credential cannot prove whether a
resubmitted password was applied; use the credential endpoint intentionally
for rotation. Credential-bearing TCP origins are
`postgres://host[:port]/database` URLs and may carry the libpq connection
parameters the runtime implements: `?sslmode=` (exactly one of
`disable`/`allow`/`prefer`/`require`/`verify-ca`/`verify-full`, case-sensitive)
and `?sslrootcert=` (percent-encoded PEM certificate content — the runtime has
no client filesystem, so a file path is rejected). Both are stored in the
origin and threaded verbatim into the tcp credential in cell render-inputs;
an origin without them renders no `sslmode`/`sslrootcert` keys at all, which
the runtime reads as its default `prefer` posture. Any other query parameter
(`connect_timeout`, `application_name`, …), a duplicated parameter, an unknown
sslmode value and fragments are rejected at creation rather than silently
ignored — a TLS posture must never be dropped or reinterpreted between the
stored origin and the rendered credential. Creation and connection replacement
also resolve the origin host and require every answer to be globally routable;
unresolvable names and mixed public/private answer sets are rejected. The cell
provider applies the same public-only policy at connect time and dials only
the vetted answers, so later DNS rebinding cannot redirect an accepted origin
to loopback, private, link-local or metadata addresses. For an intentionally
private origin in a trusted deployment, set `OF_ALLOW_PRIVATE_PG_ORIGIN=1` on
both the plane and the provider. Credential rotation re-resolves the stored
origin under the same rule before `credential_version` increments, and refuses
a legacy row whose stored origin is not a valid postgres TCP URL, because such
a credential could never be rendered to the cell. A version binding must reference `ofdb:<server-minted-id>`
owned by the same team and cell, and the resource must already have a
write-only credential; missing, cross-team, or credential-less references
fail version creation. Deleting a Hyperdrive row referenced by any version
returns 409. Hyperdrive has no cell storage purge because the origin is
external, but the reference scan and catalog delete still serialize with
version creation on `hyperdrive:ofdb:<id>`; a concurrent deploy/delete
either makes the version first (delete 409) or deletes first (version 400).
Credential rotation increments `credential_version` and is
reflected only in cell render-inputs, never in desired state or admin reads.

PG tenant rows are cell/team-scoped catalog entries for the of-native HTTP
Postgres binding. The resource has its own API-key scope, mirroring
Hyperdrive: reads need `pg:read` and mutations (create, PATCH, credential
rotation, delete) need `pg:write`, while `cells:*` does not reach the PG
catalog. `endpoint` and `tenantSlug` are non-secret connection
metadata; the token is write-only, encrypted at rest, never returned by admin
reads, and delivered only through the provider-only `pg` map in cell
render-inputs. Creation is not idempotent for the same reason as Hyperdrive:
a duplicate name cannot prove whether a resubmitted write-only token was
applied, so rotation must use `PUT .../{id}/credential`. Endpoint writes
resolve the host and require every answer to be globally routable. For an
intentionally internal platform tenant gateway, `OF_ALLOW_PRIVATE_PG_ORIGIN=1`
lets the plane store and rotate that endpoint, and the provider must
additionally pin the exact base URL in its `tenantGatewayEndpoint` setting;
unlike Hyperdrive there is no provider process-wide private-endpoint bypass.
A PATCH that leaves the endpoint unchanged revalidates the stored endpoint
because it still advances the credential generation, and credential rotation
does the same before replacing the token. The provider also resolves under
the public-only policy at connect time, follows no redirects, and uses no
ambient proxy. `PATCH .../{id}` intentionally changes endpoint, tenantSlug,
or readOnly. Token rotation and every PATCH increment `credential_version` so
cells observe a new credential generation.

A version `PG` binding must reference `ofpg:<server-minted-id>` owned by the
same team and cell, and the tenant must already have a credential; malformed,
missing, cross-team/cell, or credential-less references fail version creation
closed. Deleting a tenant referenced by any retained version returns 409. PG
has no cell storage purge because the endpoint is external/platform database
infrastructure rather than cell-local storage, but the reference scan and
catalog delete serialize with version creation on `pg:ofpg:<id>`; a
concurrent deploy/delete either makes the version first (delete 409) or
deletes first (version 400). The render-input credential payload is
`{token, endpoint, tenantSlug, credentialVersion, readOnly}` under
`ofpgcred:<tenantId>`; no TCP login is implied by a PG tenant row.

Vectorize indexes are cell/team-scoped; `GET .../{id}/binding` returns a
ready binding. For API keys, reads need `vectorize:read` and creation or
deletion needs `vectorize:write`. `index_id` includes a per-incarnation component, so deleting
and re-creating an index never reopens the previous physical index. DELETE
requires the cell to claim both `storagePurge` and `vectorizePurge`, queues a
`STORAGE_PURGE {storage:"vectorize", storageId, tenantId}` cell op, and returns
`202 {opId, channel:"cell", status:"PURGE_PENDING"}`. The index row is removed
only when the cell ACKs a complete purge; an incomplete bounded pass is
redispatched with exponential backoff, and after a fixed attempt cap the plane
stops retrying and leaves the row in place for the caller to retry.
FAILED/EXPIRED leaves the row for the caller to retry.
New version bindings are rejected while purge is pending. Version creation, purge enqueueing and ACK-time catalog retirement serialize on `vectorize:<id>`, so deploy/delete is
linearizable in the same way as the of-sql resources.
Deploying a `VECTORIZE` binding requires a cell new enough to parse the
vectorize wire variant.

### Analytics Engine SQL query

| Method | Path                                             | Purpose                                                                                                         |
| ------ | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| POST   | `/api/v1/cells/:cell/analytics/query`            | enqueue an `AE_QUERY` cell op — body `{teamId, dataset, sql}` (dataset `[A-Za-z0-9_]{1,256}`, sql ≤ 16 KiB)     |
| GET    | `/api/v1/cells/:cell/analytics/ops/:opId`        | single query-op readback (status/result/error)                                                                  |
| GET    | `/api/v1/cells/:cell/analytics/datasets?teamId=` | datasets declared by the team's `ANALYTICS_ENGINE` bindings on active worker versions, with the binding workers |
| GET    | `/api/v1/cells/:cell/analytics/ops`              | recent query ops, `?teamId=` filter                                                                             |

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

Sampling freshness uses one vocabulary on the metrics, usage-series and
queue-stats payloads: `sampledAt` is when the newest contributing sample was
taken, `sampleIntervalMs` is the source's observed cadence (the newest cell
report's own window for runtime sources; the per-minute bucket interval for
the metered traffic series), and `nextExpectedSampleAt` is
`sampledAt + sampleIntervalMs`. A `null` interval or due time means the
cadence is not yet observed (for example a first report), never a fabricated
default. The two measurement systems behind worker traffic — the meter
pipeline (`source: "meter"`) and runtime cell reports (`source: "runtime"`)
— therefore state their own freshness, so a runtime zero read shortly after
traffic can be told apart from a report that has not landed yet.

| Endpoint                                                                          | Response highlights                                                                                                                                                                                                                |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/cells/{cell}/d1/databases/{id}/stats`                                | op ledger counts (`ops`/`pendingOps`/`failedOps`/`pendingMigrations`, `lastOpAt`) plus runtime `sizeBytes`, `pageCount`/`pageSize`, `tableCount`/`tables`, `indexCount`, `userVersion`                                             |
| `GET /api/v1/cells/{cell}/r2/buckets/{bucket}/stats`                              | op counts with 24 h class-A/class-B split; object count/size are collected on demand through a `R2_STATS` cell op, cached for a TTL — `?refresh=1&waitMs=` forces a fresh sample (no-op when the cell lacks the `r2` capability)   |
| `GET /api/v1/cells/{cell}/queues/{id}/stats`                                      | op ledger counts plus runtime queue depth/backlog gauges when sampled                                                                                                                                                              |
| `GET /api/v1/cells/{cell}/teams/{team}/workers/{name}/workflows/{wf}/stats`       | workflow op ledger counts plus `instances`/`storageBytes`/`truncated` from the engine class dir; per-state counters (`runningInstances` etc.) read committed engine states; absent facts from older Runtime versions remain `null` |
| `GET /api/v1/cells/{cell}/workflows/{name}/instances`                             | engine-reported instance ids, bytes and owning worker ids for the workflow name, aggregated cell-wide; instance status includes `queued`                                                                                           |
| `GET /api/v1/cells/{cell}/durable-objects/{className}/stats`                      | binding reference count plus aggregated `instances`/`storageBytes` across the ACTIVE workers declaring the class                                                                                                                   |
| `GET /api/v1/cells/{cell}/durable-objects/{className}/instances`                  | engine-reported instance ids, bytes and owning worker ids for the class                                                                                                                                                            |
| `GET /api/v1/cells/{cell}/metrics`, `GET .../teams/{team}/workers/{name}/metrics` | cell/worker time-series counters over `?windowMs=`                                                                                                                                                                                 |
| `GET /api/v1/cells/{cell}/usage?windowMs=&teamId=`                                | metered usage rollup (requests, errors, bytes, cron invocations, subrequest split) aggregated from meter batches over the window, optionally filtered to one team                                                                  |
| `GET /api/v1/cells/{cell}/do-alarms`                                              | the cell's latest Durable Object alarm snapshot (`404` until the first one arrives)                                                                                                                                                |

A bucket stored under a pre-rename physical id cannot be scanned by the current
cell runtime. Its stats response reports that migration gap in `error` and the
plane enqueues no scan operation for it.

The cell metrics read also accepts `?teamId=`, which narrows worker traffic
and tenant CPU to that team. Pod/cell-scoped wakes, launches and hibernated
tenant counts are `null` on team-scoped reads because the runtime does not
attribute them to one team.

Scoping follows the resource topology rather than a uniform shape. Workflow
instance data is keyed by the workflow **name** cell-wide and Durable Object
instance data by the **class name** cell-wide, because the engine class dirs
are not worker-path-scoped in the sample; the workflow stats endpoint is the
worker-scoped exception (`.../workers/{name}/workflows/{wf}/stats`). A name
that no ACTIVE declaration owns returns `404`. Instance ids are the engine
class-dir file stems — stable for the instance lifetime but not
machine-minted resource ids.

### Observability logs

Worker log batches are stored in the plane-local SQLite observability store,
not in the control-plane PostgreSQL database. The store writes one database
per UTC day under `PLANE_LOGS_DIR` (default
`/var/lib/openflare/plane-logs`), uses write-ahead logging, and is deliberately
outside the system backup set like the metrics store. Rows are idempotent on
`(cell, worker, boot, seq)` and carry the owning `team_id` resolved at ingest.
`PLANE_LOG_RETENTION_DAYS` (default 7, maximum 365) deletes expired day files;
log records timestamped before that retention window are refused at ingest.
Deleting a team also purges its log rows immediately in both stores — log rows
key on the deterministic worker id (`team:name`), so without the purge a
recreated team id with a same-named worker would inherit the dead tenant's
retained logs. Deleting a worker (including preview teardown) purges that
worker's log rows in both stores for the same reason: a worker recreated with
the same name starts with a clean log view instead of interleaving the dead
instance's retained entries.
A single ingest batch may open at most 8 day files (the newest days win) and
the store keeps at most 16 day databases open at once, evicting the
least-recently-used handle.
`PLANE_LOGS_MAX_BYTES` (default 1 GiB, `0` disables the cap) deletes the
oldest day files when the store exceeds the cap. `PLANE_LOGS_MAINTAIN_MS`
(default 300000) controls the maintenance cadence. Client IP handling is
controlled by `PLANE_LOGS_CLIENT_IP=full|truncate|off` (default `full`);
`truncate` writes IPv4 `/24` and IPv6 `/48` prefixes. The mode also covers the
same address in `meta.clientIp` and in the allowlisted `cf-connecting-ip`,
`x-real-ip` and `x-forwarded-for` request headers: `truncate` rewrites each
value, and `off` drops them. IP and country fields are present only when the
cell ingress forwards them.

A worker may opt in to masked request body capture with the version setting
`observability.requestBodyCapture` (default off, with optional
`observability.requestBodyMaxBytes` between 1 and 16384 and
`observability.requestBodyMaskContact`). The runtime masks bodies on the
host before the outcome record leaves the worker and attaches the result as
`meta.requestBody` (`{contentType, size, truncated, captured, masked, body}`
when captured, or `{contentType, size, captured: false, reason}` when not).
At ingest the plane validates that shape, enforces the 16 KiB body cap, and
re-runs the masking pass server-side before storing, so an unmasked secret
never persists even if a record arrives unmasked; unknown shapes are
dropped. The instance-wide kill switch `PLANE_LOGS_REQUEST_BODY=off|allow`
(default `allow`) overrides every worker setting at ingest. Toggling the
per-worker setting writes a `worker.request_body_capture.set` audit event.
`GET /api/v1/observability/settings` returns the read-only instance values
(`requestBody`, `logRetentionDays`) the console surfaces.

The stable query surface is under `/api/v1/observability`:

| Endpoint                                     | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /api/v1/observability/logs`             | Cross-worker log search. Filters include `team`, `workers`, `apps`, `level`, `kind`, `status` (`200` or a class such as `5xx`), `trigger`, `version`, `country`, `clientIp`, `q`, `since`/`until` in milliseconds and cursor pagination.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `GET /api/v1/observability/invocations`      | Invocation summaries with trigger, method, URL, status/outcome, CPU/wall time, client IP/geo and log counts.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `GET /api/v1/observability/invocations/{id}` | Every stored record for one invocation in chronological order.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `GET /api/v1/observability/logs/stats`       | Time-bucketed counts with `groupBy` (including `fields.<path>`) and `interval`; the top 20 groups are retained and the rest fold into `_other`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `GET /api/v1/observability/fields`           | Structured-field keys observed in the last `hours` (maximum 7 days), sampled from at most 10,000 rows.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `GET /api/v1/observability/operations`       | Cross-resource management operation history for KV, R2, D1 and queues. Filters include `team`, `cell`, `resource`, `kind`, `status`, `apiKey`, `since`/`until` in milliseconds and cursor pagination. Rows include submitter identity, completion latency and error state. Payload values, message bodies and SQL text are never returned; errors are reduced to stable machine codes or redacted failure messages so engine and upstream detail cannot carry those values. Key/object names appear only when the caller also holds the corresponding `kv:read` or `r2:read` scope. Terminal rows age out under the existing operation retention (`PLANE_OPS_RETENTION_DAYS`, default 30 days), and expired pending rows are reclaimed after the existing one-day grace. |
| `GET /api/v1/observability/settings`         | Read-only instance observability settings: the `PLANE_LOGS_REQUEST_BODY` kill switch (`allow`/`off`) and `logRetentionDays`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `GET /api/v1/observability/tail`             | Server-sent event live tail with server-side `workers`, `level` and `q` filters. Events are `log` and `dropped`; the per-connection limit is 200 records/second, each team may hold at most 5 connections, and `Last-Event-ID` resumes after the referenced row when it is still retained. The presenting credential is re-authorized on every heartbeat (15 seconds): the stream closes when the session, member credential, member/operator API key or worker token is revoked or expires, member API keys are disabled by policy, or the captured team scope is no longer granted (for member keys, intersected with the key's team subset).                                                                                                                          |

`R2_STATS` background scans are included in the operation list as health
telemetry. A repeated failure is collapsed to the newest row per bucket, and a
later successful scan clears it. `ofctl doctor` reports unresolved R2 stats
failures and legacy bucket ids.

Structured filters use repeated or comma-separated `where` values in the form
`<key> <op> [value]`, where `op` is `=`, `!=`, `>`, `<`, `contains` or
`exists`. Keys are exported column names (for example `workerId`, `status`,
`cpuMs`, `scriptVersion`, `clientIp`) or `fields.<path>`. Every comparison is
parameterized; raw SQL fragments are rejected. Request URL query-string
values in log metadata are redacted before storage, and request headers are
limited to a fixed allowlist.

Internal runtime poll rows (the platform's own wait-until and Durable Object
usage probes) are stored under the distinct kind `internal` and excluded by
default from the log listings, invocation summaries, log stats and the live
tail. Ask for `kind=internal` to list only those rows, or pass
`includeInternal=true` to include them mixed with application rows; the same
parameters select the same views on the tail (`kind`, `includeInternal`).

`invocations` and `logs/stats` aggregate matching rows, so they default to
the last 24 hours when `since` is absent and reject windows older or wider
than 7 days. Invocations are selected with a per-day SQL limit before the
exact per-invocation aggregation runs for the returned page. `logs/stats`
also rejects a range wider than 10,000 buckets at the requested `interval`,
and requests whose grouped rows exceed 100,000 or whose distinct `groupBy`
values exceed 1,000; narrow the time range or filters, or choose a
lower-cardinality `groupBy` (such as `level` or `country`).

Tenant isolation is enforced in the query layer rather than by trusting
`workerId`: member credentials are restricted to their team grants, worker
`ofw_` tokens are restricted to their own worker, and master-token callers
may pass `team=`. The routes use the `observability:read` API-key scope.
The legacy `GET /api/v1/cells/{cell}/logs` response shape is unchanged, but
it reads the same store and requires the same `observability:read` API-key
scope. New log batches are no longer written to the legacy PostgreSQL
`plane_logs` table; the table remains for this release.

### Batched worker-log exports

`GET/POST /api/v1/teams/{teamId}/log-exports` and
`GET/PATCH/DELETE /api/v1/teams/{teamId}/log-exports/{exportId}` manage
team-owned batched NDJSON exports of the retained worker logs. An export is
scoped either to one worker or to the whole team (including later-created
workers) and delivers at least once to a signed HTTPS webhook or an
S3-compatible object store.

The create and patch bodies carry destination credential material, but list
and read responses never return webhook signing secrets or object-store
secret keys. A generated webhook signing secret is returned once by the write
that generated it. Operator API keys use `log-exports:read` /
`log-exports:write`; member API keys use the same scope names. Members need a
deployer grant for writes, while any team grant can read masked destination
metadata and delivery state. Create, update and delete are step-up actions
and audited.

Delivery state on the read response (`consecutiveFailures`, `lastError`,
`nextAttemptAt`, `lastSuccessAt`, `lastDeliveryId`, `lastBatchRecords` and
`lastBatchBytes`) is the primary failure-observability surface. Watermarks
move only after destination acknowledgement; the retained logstore is the
bounded outage spool and export does not extend retention. Delivery format,
object keys, signature verification, retry and deletion semantics are covered
in [log-exports.md](log-exports.md).

### User-defined metric alert rules

`GET/POST /api/v1/metrics/alert-rules` and `PATCH/DELETE
/api/v1/metrics/alert-rules/{ruleId}` manage threshold rules over any metrics
bucket, alongside the compile-time built-ins (`disk_full`, `disk_critical`, `mem_low`,
`container_mem`, `cell_silent`). A rule tests a metric — or the ratio
`metric / denominatorMetric` — against `comparison`/`threshold` sustained for
`forMs`. Rules are evaluated on every metrics maintenance round
(`PLANE_METRICS_MAINTAIN_MS`, default 300000 ms) with the same one-minute slot
semantics as the built-ins: every one-minute slot in the window must breach. `match` pins series labels, `groupBy` fans the evaluation out into
one independently-firing subject per label combination, and `rate: true`
tests the per-second difference of a counter instead of its level (counter
resets carry no rate and never produce negative spikes).

Scoping: platform-global rules (`teamId: null`) need the master admin token.
Team rules are written by team deployers, are limited to the `container` and
`tenant` buckets, and have the team label forced into `match` server-side so
a member can neither escape to another team nor evaluate cell-wide. Every
create and update re-applies that label (an update that omits it is
normalized, one that names another team answers `400`), and evaluation forces
it again so a stored row cannot read across teams. Members
read their own teams' rules, the admin token reads all of them, and API keys
are refused like the rest of the metrics surface. Rule identity —
`bucket`/`metric`/`denominatorMetric` — is immutable after creation (`400`);
delete and recreate the rule to change what it measures. Invisible rules
answer `404` so their existence does not leak across teams.

Firing and resolution emit the `alert.firing` / `alert.resolved`
notification events; disabling or deleting a rule resolves its open alerts
on the next evaluation round.

Limits: a team holds at most 50 rules (platform-global rules count as one
scope); creating one more answers `409 OF_ALERT_RULE_LIMIT`. One rule yields
at most 200 subjects per round, and one round evaluates at most 5000 subjects
across all rules within a 5-second budget, starting at a rotating rule so the
same rules are not always the ones skipped. A rule that throws, is truncated
at its subject cap or is skipped for budget is logged and keeps its previous
alert state for that round instead of resolving; the built-in alerts are
evaluated regardless.

### Workers Cache purge

`POST /api/v1/cells/{cell}/teams/{team}/cache/purge` invalidates Workers Cache
entries cell-wide. The body carries exactly one mode — `workerName` (one
worker's entries, by name; the worker need not still exist), `tags` (1-1000),
`pathPrefix` (leading `/`) or `all: true` — validated with the of-host wire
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
(`applyWorkflowDeclarations` / `applyDoClasses`) for product control planes; the minimal reference plane intentionally keeps them worker-level.

Workflow declarations are worker-scoped in the reference plane: POST accepts
`{name, className, binding?, limitsSteps?, scriptName?, defaultRetention?, concurrencyLimit?, admissionMode?, queueDepthLimit?}`.
A POST is a full replacement: omitted `binding` resets to `name` (which must
itself be a valid JS identifier, so hyphenated names need an explicit binding),
and omitted `scriptName` makes the declaration same-worker. `scriptName` must
name an active same-team/cell OF worker. Declarations are published in the next
`compute.desired`; activating an older version does not roll the declaration
rowset back. The cell must advertise `workflows` (and `workflowsCrossWorker`
for cross-worker declarations); the write is rejected with
`409 OF_CELL_CAPABILITY_MISSING` otherwise.

`defaultRetention` accepts `{successRetention?, errorRetention?}` as whole
milliseconds or duration strings such as `"3 days"` (max 30 days) and cannot be
combined with `scriptName`. `concurrencyLimit` lowers the per-Workflow active
instance cap (1–4,500; default 4,500). `admissionMode` is `reject` (default) or
`queue`; with `queue`, instances over the concurrency limit are created with
status `queued` and started in FIFO order when a slot releases. `queueDepthLimit`
bounds newly queued instances (1–100,000; default 10,000); a create beyond the
bound fails with the typed engine error `workflow.queue_full`. Both fields are
omitted from the signed declaration when not configured, so declarations that
predate them stay byte-identical. A cell must report `workflowsQueueAdmission`
to accept or publish either field; older cells reject the unknown workflow
fields and refuse the whole snapshot, so the write and every publication fail
closed with `409 OF_CELL_CAPABILITY_MISSING` until the cell claims the bit.

Workflow operation records expose the engine error code as `errorCode` when the
cell fails with a typed code (for example `workflow.queue_full` or
`workflow.concurrency_limit`), alongside the human-readable `error` string.
`GET .../workflows/{workflow}/instances` returns the observed engine status,
including `queued`, and accepts `?status=queued`.

`GET /api/v1/cells/{cell}/services` returns every resource with a ready-to-paste
canonical `OfBindingRecord` (uppercase `type`, `resourceId`, permissions), plus
workflow metadata.

R2/KV payload scope (`tenantId`, physical `bucketId`/`namespaceId`) is resolved
server-side and injected; a client-supplied scope is rejected. `R2_DELETE` takes
`{keys: [...]}`; `R2_PUT` takes `{key, bodyBase64, contentType?}` — `bodyBase64`
is standard padded base64 as returned by `R2_GET`; unpadded standard base64 and
base64url input are also accepted and normalized, and anything else is rejected
with a message naming the expected encoding; KV values use
`valueBase64` (see the runtime cell-op shapes).

### Publish and publications

| Method | Path                                           | Purpose                                           |
| ------ | ---------------------------------------------- | ------------------------------------------------- |
| POST   | `/api/v1/cells/{cell}/publish`                 | `{cause?,workerId?,versionId?}` → signed revision |
| GET    | `/api/v1/cells/{cell}/publications?limit=`     | recent revisions + ACK status                     |
| GET    | `/api/v1/cells/{cell}/publications/{revision}` | envelope, digests, ACK details                    |

The publish route needs a signing key (`PLANE_SIGNING_SECRET`); without one it
returns `501`.

### Notifications

Webhook (HMAC-SHA256 signed), Slack, Discord, Gotify and email channels for deploy, backup,
certificate, cell and quota events, either installation-wide or per team:

- `GET /api/v1/notifications/event-types` lists the event catalog and
  `smtpConfigured`;
- `GET/POST /api/v1/notifications/channels` and
  `GET/POST /api/v1/teams/{teamId}/notifications/channels` list and create
  channels;
- `GET/PATCH/DELETE .../channels/{channelId}` read, update and delete one;
- channel create, update, delete, secret rotation and secret reveal are audited
  in the platform log; audit details identify the action but never include the
  secret value;
- `POST .../{channelId}/rotate-secret` issues a new generic-webhook signing
  secret (Slack, Discord and Gotify channels are rotated by patching a
  replacement webhook URL);
- `POST .../{channelId}/reveal-secret` is the audited recovery read of the
  current generic-webhook signing secret when the create/rotate response was
  lost;
- `POST .../{channelId}/test` sends a synchronous test delivery, at most 5
  per minute;
- `GET .../{channelId}/deliveries` returns the last 50 outbox rows.

Scope: `notifications:read` / `notifications:write`. Team members read their
team's channels and, as `deployer`, manage them. For an interactive console
session, creating a channel and `rotate-secret` are step-up actions in both
scopes (`notifications.channel.create` / `.rotate_secret` installation-wide,
`teams.notification_channel.create` / `.rotate_secret` per team), Recommended
`grace` because the generic-webhook forms return the signing secret.
`reveal-secret` is a separate critical sensitive-read step-up action
(`notifications.channel.reveal_secret` /
`teams.notification_channel.reveal_secret`) and is unavailable through the MCP
bridge. Payload format, signature
verification, Slack/Discord/Gotify rendering, SSRF policy, SMTP settings and retry
semantics are covered in [notifications.md](notifications.md).

### D1 query insights

Query Insights is an **opt-in per-database** aggregation of literal-free
normalized query shapes. It answers "which query shapes cost time/rows" for
one database over a 1h/24h/7d window.

| Method | Path                                                                           | Purpose                                                                                     |
| ------ | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| GET    | `/api/v1/cells/{cell}/d1/databases/{id}/insights?window=&sort=&limit=&source=` | aggregated shape rows, freshness and approximation metadata                                 |
| PUT    | `/api/v1/cells/{cell}/d1/databases/{id}/insights/settings`                     | `{enabled}` — flip the opt-in and publish a signed desired revision in the same transaction |

Exact semantics:

- Capture starts only after `enabled: true` propagates through signed desired
  state (`queryInsights` on the database's active worker bindings) and the
  cell renews it inside a report tick. It is never retroactive. Because the
  renewal rides bindings, a database with no ACTIVE worker binding is never
  captured — console-op-only databases included.
- Statement literals and bound parameters are replaced by `?` in the data
  plane before anything leaves it, and simple `IN (?, ...)` lists are
  collapsed. Shape text can still reveal schema identifiers (table and column
  names), which is why capture is opt-in rather than ambient.
- Disabling stops renewal; runtime capture expires within minutes and the
  retained shape text is deleted data-plane-side. Already-stored control-plane
  rows age out after a fixed 8-day retention (7d product window plus a
  finalization margin), independent of the ops-log retention settings.
- Rows aggregate per UTC minute and are keyed by `(shape hash, source)`;
  `source` is one of `worker` (binding traffic), `console` (the query op
  channel), `migration`, `internal`, `unknown`. Minute buckets are upserted
  idempotently, so report retries never double-count.
- Response metadata is honest about quality: `partial` is true while any
  minute bucket in the window can still change (the live minute);
  `approximate`/`droppedStatements` report high-cardinality overflow (statements
  whose shape was not retained because a minute's bounded shape table was
  full); `p99Ms` is a fixed-bucket histogram approximation capped by the
  observed maximum, and both it and `avgDurationMs` are null when every
  observation errored (errored statements carry no latency sample).
- Insights rows are keyed by the reporting cell. A database failed over to
  another cell starts a fresh series there.

### D1 transfer export/import

D1 export and import share a byte-artifact side channel plus the ordinary
database op ledger. Artifact bytes never travel inside a cell-op payload: an
asset is uploaded first, the plane records the server-observed sha256 and byte
count, and `POST .../d1/databases/{id}/import` binds that asset id to exactly
one IMPORT op. The cell downloads the artifact digest-verified and of-sql
executes it through the same idempotent writer path as other D1 writes. Both
the input upload and the stored artifact are bounded by the transfer cap
(default 256 MiB). Import and export artifacts also share one per-team budget
for live artifact rows (default 1 GiB and 64 artifacts, set by the deployment
hard limits `PLANE_D1_TRANSFER_TEAM_QUOTA_BYTES` and
`PLANE_D1_TRANSFER_TEAM_MAX_ARTIFACTS`). An upload or export ingest that would
exceed that budget is refused before its bytes are stored; retention pruning
releases the budget held by expired rows.

| Method | Path                                                                 | Purpose                                                                                                                   |
| ------ | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| POST   | `/api/v1/cells/{cell}/d1/databases/{id}/export`                      | enqueue an EXPORT op (`{mode?, tables?}`) producing a SQLite SQL artifact                                                 |
| POST   | `/api/v1/cells/{cell}/d1/databases/{id}/exports/{opId}/download-url` | mint a short-lived signed artifact download URL for a DONE export                                                         |
| POST   | `/api/v1/cells/{cell}/d1/databases/{id}/import-assets`               | upload raw SQL bytes as an import artifact; response attests `assetId`, `sha256`, `bytes`                                 |
| POST   | `/api/v1/cells/{cell}/d1/databases/{id}/import-assets/csv?table=...` | stream UTF-8 CSV, convert it server-side into a SQL artifact, and return the same asset reference plus input attestations |
| POST   | `/api/v1/cells/{cell}/d1/databases/{id}/import`                      | `{assetId}` — dispatch the unchanged IMPORT op path                                                                       |
| GET    | `/api/v1/cells/{cell}/d1/databases/{id}/ops`                         | inspect pending/terminal transfer ops                                                                                     |

For an interactive console session, creating an export and minting its
download URL are the sensitive-read step-up actions `d1.database.export` and
`d1.database.export.download` (Recommended `grace`). The signed artifact
download URL itself is a short-lived bearer capability outside `/api/v1` and
is not step-up checked; the control is on minting it.

CSV import targets an **existing table only**. There is no create-table mode
and no data-dependent type inference. The first record is required as a header
and supplies the exact column list used in generated `INSERT` statements.
Malformed headers, duplicate/empty column names, row arity mismatches,
unterminated or misplaced quoting, non-UTF-8 bytes, and unsupported declared
charsets are typed `400` conversion failures. RFC 4180 quoting, CRLF/LF
record endings, embedded commas/newlines, doubled quotes and a leading UTF-8
BOM are supported.

The converter emits one explicit-column `INSERT` per data row. It emits no
`BEGIN`/`COMMIT`: of-sql already executes the whole generated script in one
transaction, so schema mismatches and constraint violations abort atomically.
Every non-NULL field is emitted as a correctly escaped SQL text literal;
SQLite column affinity then applies exactly as it would for ordinary INSERTs
into the pre-created table. Because CSV has no standard NULL literal, empty
fields remain empty text unless a marker is configured. `nullValue=` (the
empty value) maps empty fields to NULL; any other `nullValue` must be a whole,
exact field value and matches even when that field was quoted. The plane
cannot validate the live cell-side schema at conversion time, but the explicit
column list makes unknown/missing columns fail immediately during execution
rather than guessing positions.

The CSV conversion response includes `rows`, `table`, `columns`, the generated
artifact `sha256`/`bytes`, and `inputSha256`/`inputBytes` for the raw CSV
bytes the plane consumed. Clients that upload CSV must verify the input
attestation against the bytes they sent before dispatching `/import`; a
mismatch means the input was torn in transit and must never execute. The
generated artifact is otherwise indistinguishable from a SQL import artifact:
same-team/cell ownership, one-shot binding, pending-work serialization,
transfer-cap enforcement, retention pruning and capability gating all apply.
Because SQL generation expands input data, a CSV below the input cap can still
produce an over-cap artifact; that typed failure (`OF_D1_CSV_SQL_TOO_LARGE`)
means chunk the input rather than bypassing the cap.

### Rotate a shared value of an app stack

Services installed together from a template can share generated values, such as
a database password. `GET /api/v1/cells/{cellId}/teams/{teamId}/containers`
lists them per service as `stack.sharedValues`. Rotate one from the Services tab
of the app, or with:

```http
POST /api/v1/cells/{cellId}/teams/{teamId}/container-stacks/{stackId}/shared-values/{valueId}/rotate
{"confirm": true, "value": "optional replacement"}
```

Without `value` the plane generates one and returns it once. Every service that
uses the value is redeployed, dependencies first.

Rotation only rewrites the variables and secrets of the services. A database
that is already initialized keeps its old password, so change the password in
the database first and pass that same password as `value`.

The request returns 409 `OF_STACK_VALUE_REFERENCE_CHANGED` when a service no
longer uses the shared value, and 409 `OF_STACK_VALUE_NOT_ROTATABLE` when the
value is combined with another generated value. If a redeploy fails, the previous
value is restored; 500 `OF_STACK_VALUE_ROTATION_PARTIAL` means some services
could not be restored.

### Mediated standalone-container exec

`POST /api/v1/cells/{cellId}/teams/{teamId}/containers/{name}/exec` starts a mediated read-only exec operation; `GET .../exec` lists the 50 most recent operations without their output and `GET .../exec/{execId}` returns one operation's status and output. The request body is a fixed command template (`{"type":"readFile","path":"/..."}`, `{"type":"listDirectory","path":"/..."}` or `{"type":"postgresDump","database":"...","user":"..."}`), optional `replica` (0–7) and optional `timeoutMs` (1–120 seconds). There is intentionally no shell string or arbitrary argv. Cells opt in with `[standalone] exec = true`; cell-init rendering is a runtime-pin follow-up because old runners reject unknown config keys.

The plane authorizes the normal containers resource (`containers:write` for creation, read scopes for status; team deployers only when member container deploys are enabled), requires the cell `containerExec` capability, enforces per-container/per-cell active-operation limits, writes a generic `CONTAINER_EXEC` cell op, and audits `container.exec`. Results are plane-mediated only: stdout/stderr are base64, capped at 512 KiB/64 KiB, and carry exact byte counts plus truncation flags. A non-zero `exitCode` is still `DONE` because it is truthful command output; mediation/transport failures are `FAILED`, and undelivered operations become `EXPIRED` at the op deadline.

Paths are absolute normalized paths and reject traversal, shell metacharacters, `/proc`, `/sys`, `/dev` and `/run/secrets`. Output can contain sensitive application data (including database contents for `postgresDump`), just like container logs; scope API keys accordingly. Starting an operation and reading its output are the `containers.exec` step-up action. An operation row, including its output, is deleted together with its cell op when op retention prunes it.

### Operations

| Method   | Path                                                    | Purpose                                                                                                                            |
| -------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| POST/GET | `/api/v1/cells/{cell}/d1-ops[?status=]`                 | enqueue/list D1 ops (`EXECUTE`, `MIGRATIONS_APPLY`, `PROMOTE`; destructive DROP is only the resource DELETE lifecycle)             |
| POST/GET | `/api/v1/cells/{cell}/cell-ops[?status=]`               | enqueue/list workflow ops (`WF_*`) and manual cron runs (`CRON_RUN`); R2/KV/D1 ops go through the per-resource `.../ops` endpoints |
| GET      | `/api/v1/cells/{cell}/ops/{opId}?waitMs=`               | unified op lookup/long-poll (D1 or cell channel)                                                                                   |
| GET      | `/api/v1/cells/{cell}/logs?workerId=&limit=`            | query ingested worker logs                                                                                                         |
| GET      | `/api/v1/cells/{cell}/teams/{team}/workers/{name}/logs` | query one worker's ingested logs (owner pinned by the path; a `logs:read` worker token may read its own worker here)               |
| POST     | `/api/v1/maintenance/prune`                             | `{keepPerCell}` retention prune                                                                                                    |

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

#### D1 database takeover off a LOST cell

When a cell is `LOST`, its D1 databases cannot use follower promotion because
there may be no follower. If another cell's writer reaches the same
object-store persistence location, that cell can rebuild the writer from the
newest committed snapshot plus segment tail and take the database over:

- `POST /api/v1/cells/{lostCell}/d1/databases/{databaseId}/takeover` with
  `{targetCellId, callerKey, reason?}` creates a durable takeover and a
  `TAKEOVER` op on the target cell with `expectedEpoch` equal to the
  database's current `writer_epoch` and the target's writer address (when its
  `d1Store` capability reports one). The source must be `LOST`
  (`409 OF_D1_TAKEOVER_SOURCE_NOT_LOST`), the target `ACTIVE`
  (`409 OF_CELL_NOT_ACTIVE`) and report `d1Takeover` (`409 OF_CELL_CAPABILITY_MISSING`
  with `cellId`). When both cells report a `d1Store` fingerprint they must
  match (`409 OF_D1_STORE_MISMATCH`). The destination name is reserved on the
  target cell while the takeover is active: an existing database with the same
  team and name on the target, another active takeover reserving that
  destination name, or a conflicting concurrent create or rename answers
  `409 OF_D1_TAKEOVER_NAME_CONFLICT` before the target can pull the op. Create,
  rename and takeover for the same destination name are serialized. Pending D1
  work or another active takeover on the same database is refused with
  `409 OF_D1_TAKEOVER_ACTIVE`. `callerKey` is idempotent within the database:
  retrying the same key returns the same takeover; a different key while one
  is active is refused. Requires `d1:write`.
- While the takeover is `PENDING` or `RUNNING`, the target cell is reserved:
  changing it to `DRAINING` is refused with `409 OF_CELL_DRAIN_BLOCKED` and
  `error.blockingOperations` lists each active takeover (`kind`, `takeoverId`,
  `databaseId`, `sourceCellId`, `state`). Drain attempts do not change the cell
  status or record an audit event. After `DONE`, the target may drain; the
  committed database placement and publication remain on the target, and a
  Worker move that depends on it is blocked only by the draining target status
  until the cell is set `ACTIVE` again.
- `GET /api/v1/d1-takeovers/{takeoverId}` returns
  `{takeoverId, databaseId, sourceCellId, targetCellId, state, epoch, lsn, errorCode, errorMessage, createdAt, updatedAt}`,
  where `state` is `PENDING`, `RUNNING`, `DONE` or `FAILED`. Requires `d1:read`.

The target cell pulls the `TAKEOVER` op through its D1 ops channel and
reports the new epoch and LSN. Only a `DONE` ack whose epoch is
`expectedEpoch + 1` and that carries an `lsn` advances the takeover: in one
transaction the database's `cluster_id` moves to the target cell, its writer
epoch/LSN/address are applied with the same monotonic epoch compare-and-set as
`PROMOTE`, and the target cell is published with the new writer. A `DONE` ack
for a target that is not `ACTIVE` (for example a cell left draining before
upgrade) is refused without consuming the operation, so the acknowledged
promotion can be retried after the target is reactivated. Replaying the ack is
idempotent and publishes exactly once. If a destination-name conflict
somehow appears after the target reported a successful promotion, the active
takeover keeps the promoted `epoch`/`lsn` (and records
`D1_TAKEOVER_NAME_CONFLICT`) and reconciliation on status reads and sweeps
retries the move and publication after the conflicting target database is
renamed or deleted and the target is `ACTIVE`; duplicate acknowledgements never
publish twice.

Expiry is not proof of non-execution after the target has pulled the op: the
writer-side takeover job is asynchronous and can outlive the cell controller
or its acknowledgement. Delivered takeover ops therefore remain redeliverable
after their original deadline, with the deadline rolled forward on each offer,
so a restarted controller can replay its durable outcome or safely resume the
manifest-marked promotion. The job sweeper reconciles this in the background
even when nobody reads the takeover status. It retains every op/result in the
takeover chain until the takeover is terminal. A lost acknowledgement whose op
is still pending is redelivered under the same op id; after an unknown terminal
outcome it mints another `TAKEOVER` op with the same expected epoch. That
consultation is the target/manifest check required
before another promotion may be considered, so a fresh `callerKey` remains
refused with `409 OF_D1_TAKEOVER_ACTIVE` while reconciliation is active. A
retained well-formed `DONE` result is applied by the sweep through the same
move-and-publish step as the acknowledgement, including the `ACTIVE` target
rule and the late-conflict preservation above.

A `FAILED` or `EXPIRED` outcome marks the takeover `FAILED` only when it
proves no attempt in the chain started writer-side promotion work (for
example the first op expired undelivered, the payload was refused before
dispatch, or a fresh consultation found a manifest state incompatible with a
promotion commit). A stale epoch that loses the control-plane compare-and-set
also fails the takeover and changes nothing; a retry starts a new takeover
after the previous one is terminal. Unknown outcomes — transport loss, a
writer-side job lost across restart, a malformed/untrustworthy outcome body, a
poll deadline, or a CAS/adoption error — stay `RUNNING` while reconciliation
retries. A Worker bound to a taken-over database may then be moved off the
`LOST` source cell to the target cell while the target is `ACTIVE`; a binding
to a database still on the lost cell keeps the `D1_CELL_LOCAL` blocker.

RPO: the target rebuilds from the object-store head, and every acknowledged
writer commit is uploaded before the writer acknowledges it, so takeover
keeps acknowledged writes (assuming the configured object store preserves
committed objects). Only writes that were in flight and never acknowledged
may be absent.

`POST .../d1/databases/{id}/time-travel` queues a database restore to a
historical commit (`{atMs}` xor `{bookmark}`, optional `dryRun`, `expiresAt`).
The cell drives the writer-internal restore endpoint: the writer quiesces the
database (reads and writes fail closed as retryable during the window),
rebuilds the historical image, and republishes it as a new commit — the
restored content becomes the new head at `previousLsn + 1` under a fresh
epoch, so the manifest sequence never rewinds and failover/fencing semantics
are unchanged. `dryRun` only resolves the target against the persisted
timeline and reports what would be restored. The endpoint rejects with
`OF_D1_OPS_PENDING` while any op is pending on the database: a restore
discards every commit after the target and must never race migrations in
flight. Terminal outcomes (including `previousBookmark` — the undo path) are
visible through the database ops listing and the unified op lookup. Requires
`timeTravelRetentionMs` on the writer persistence config; targets outside the
retention window fail closed.

In the database ops listing (`GET .../d1/databases/{id}/ops`), TIME_TRAVEL
rows additionally carry their enqueue `payload` (`atMs`/`bookmark`/`dryRun` —
server-validated target metadata, never user data) so a restore history can
show the target of pending/failed ops that have no outcome yet. Other kinds
omit it: EXECUTE/MIGRATIONS_APPLY payloads carry user SQL and stay
server-side.

The cell channel pulls pending ops and ACKs them by `seq`:

- `GET /api/internal/clusters/{cell}/of/d1-ops` / `POST .../d1-ops/ack`
  (`{acks:[{seq,status,result?,error?,bookmark?}]}`, status `DONE` / `FAILED` /
  `EXPIRED`; a DONE `EXECUTE` ack may include the signed session `bookmark`,
  which is persisted on the op row and exposed by the op poll/listing
  endpoints; malformed bookmarks are rejected before the ack commits. The
  response also reports `published` when a PROMOTE caused a new desired
  revision);
- `POST /api/internal/clusters/{cell}/of/d1-writer` (`{databaseId, epoch,
lsn?, writerAddr?, cause?}`) — the cell's automatic-failover report; applies
  the monotonic writer CAS and republishes the signed desired document;
- `GET /api/internal/clusters/{cell}/of/cell-ops` / `POST .../cell-ops/ack`;
- `POST /api/internal/clusters/{cell}/of/logs` dedupes by
  `(cell,workerId,bootId,seq)`, validates optional `invocationId`, `meta` and
  structured `fields`, stores the batch in the plane-local observability
  store, and may return `fastDrain` worker ids for cells to drain quickly.

Ops are returned `PENDING` and normally unexpired, each page sorted by `seq`.
The exception is a delivered confirmed Durable Object pre-deploy restore, which
stays redeliverable after its dispatch deadline as described in the pre-deploy
restore section. Both pull endpoints accept `?limit=`: it defaults to 64, accepts 1..100, clamps values
above 100 to the hard cap, and rejects non-integer or non-positive values
with 400. On the generic cell-ops pull the plane also tracks delivery per
op: never-delivered ops (first claims) reserve the majority of each page
(three quarters at the cell's page size of 64) and are picked round-robin
by op kind and resource, while re-checks of
already-delivered ops rotate least-recently delivered first into the
remaining slots, so a page of still-waiting ops (a running volume archive,
a deferred executor, an unacked outcome) cannot hide new work for unrelated
resources. Per-resource order is preserved: the picker never places a later
op for a resource ahead of an earlier pending op for that resource in the
same page. A cell may re-pull in-flight ops; dedup is the
cell's id/seq contract, unchanged from the runtime side.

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
  CONSOLE_AUTH_PASSWORD=... POSTGRES_PASSWORD=... docker compose up -d --build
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
a render gate (`k8s` job) plus `of-k8s-check`.

### Queues HTTP pull consumers

Sending messages (the producer side) is
`POST /api/v1/cells/{cellId}/queues/{queueId}/messages` with a body of the
form `{"messages":[{"body":"...","contentType":"text","delaySecs":0}],"idempotencyKey":"..."}`.
`messages` is required: a non-empty array of 1-100 entries, each with a
`body` string (1 byte to 128 KiB; aggregate at most 256 KiB), an optional
`contentType` (`text` default, `json`, or `bytes`), an optional `encoding`
(`utf8` default, or `base64` for `bytes` bodies), and an optional `delaySecs`
(integer 0-86,400). A bare `{"body":"..."}` POST is rejected with an error
naming this envelope. `idempotencyKey` (1-256 characters, in the body or as
the `Idempotency-Key` header — sending both with different values is a 400)
makes a retried POST safe: the same key with the same payload replays the
original op (same `opId`, no duplicate delivery), and the same key with a
different payload is a `409`. Without a key every POST is a new send. The
response is `202 {opId, channel:"cell", messages:<count>, statusUrl}`; poll
`statusUrl` for the terminal result.

Cells advertise `queueHttpPull`. A queue can have either a Worker consumer or
an HTTP pull consumer. Conflicting configuration returns 409.

| Method | Queue-relative path | Body                                                                           |
| ------ | ------------------- | ------------------------------------------------------------------------------ |
| POST   | `/consumer/http`    | `{enabled, max_retries?: 3, dead_letter_queue?: "failed-jobs"}`, retries 0–100 |
| POST   | `/messages/pull`    | `{batch_size?: 5, visibility_timeout_ms?: 30000}`                              |
| POST   | `/messages/ack`     | `{acks?: [{lease_id}], retries?: [{lease_id, delay_seconds?: 0}]}`             |

Paths are under `/api/v1/cells/{cellId}/queues/{queueId}`. Each returns
202 with `{data:{opId,channel:"cell",statusUrl}}`. Read the terminal result
through `GET <statusUrl>?waitMs=12000` (the unified
`GET /api/v1/cells/{cellId}/ops/{opId}` read). A pull result contains
`messages` and `message_backlog_count`. Each message includes `id`, an opaque
`lease_id`, `timestamp_ms`, `attempts`, `body`, and content-type metadata.
Text bodies are plain UTF-8. JSON and byte bodies are base64 encoded.

Batch size is 1–100, visibility timeout is 1–43,200,000 milliseconds, retry
delay is 0–86,400 seconds. Pull uses short polling against the queue and
returns an empty batch when no messages are eligible. Unsettled messages
are redelivered after visibility expires. Acknowledgements are permissive:
a stale receipt returns success while leaving a newer delivery untouched.
Each message has its own receipt. Duplicate delivery of a control-plane
operation replays its durable result.

The console supports enable/disable, pull, acknowledge, and retry. The Rust
CLI uses the configured profile through `of queues consumer http add|remove`,
`of queues pull`, and `of queues ack --file`. Set `--dead-letter-queue <name>`
when adding or updating an HTTP consumer. The target is resolved within the
source team and cell, and created automatically when missing. Self-targeting
is rejected. Configured and pending transfer targets are protected from deletion.

Dead-letter configuration requires `queueHttpDlq`. The background runtime
forwards exhausted messages after visibility expiry, including after restart.
Explicit retry at the retry limit also schedules forwarding. Destination
failures preserve a durable source outbox and retry automatically. The target
persists a receipt alongside the message before the source is removed.
A repeated transfer cannot enqueue the message again after target consumption.
Without a dead-letter queue, exhausted messages enter the local audit table.

## Browser Run

Browser Rendering follows Cloudflare's binding model: a Worker gets at most one
`BROWSER` binding whose `resourceId` is the account-local sentinel `browser`.
The control plane manages that binding by cloning the serving immutable Worker
version, activating the clone and publishing the cell in one transaction; a
failed publication never leaves a half-applied binding edit.

- `GET /api/v1/cells/:cell/browser-run` — capability and active-version binding
  inventory. `capability` is serving support (`browser`); quick actions are
  separately gated on the cell-reported `browserRun` bridge capability.
- `POST /api/v1/cells/:cell/teams/:team/workers/:name/browser-binding` — body
  `{action:'upsert'|'remove', name?, activate?, publish?}`. Repeating the same
  upsert/remove is a no-op. This route is governed by the existing
  `workers:write` scope because it changes the Worker's immutable serving
  configuration.
- `POST /api/v1/cells/:cell/teams/:team/browser-run/runner` — provisions the
  reserved per-team system worker `sys-browser-run-runner`, its singleton
  `BROWSER` binding, its encrypted runner token secret, and the deterministic
  internal route `br-<first 16 hex chars of sha256(worker-id)>.browser-run.internal`.
- `POST /api/v1/cells/:cell/teams/:team/browser-run/quick-actions/:action` —
  `action` is `content`, `screenshot`, or `pdf`; input must contain exactly one
  of an HTTP(S) `url` or bounded inline `html`. The plane server-injects the
  runner host and token and returns a `BROWSER_RUN` cell op id. Execute/poll
  authorization is `browser-run:write`; `browser-run:read` covers the inventory
  endpoint below. `workers:*` does not imply browser execution.
- `GET /api/v1/cells/:cell/teams/:team/browser-run/runs` — recent
  control-plane quick actions. The inventory deliberately summarizes inputs and
  omits result bodies; fetch the op itself for the bounded whitelisted result.

The runner token is stored encrypted in `plane_secrets`, never as a plaintext
Worker var. The token necessarily exists in the PENDING op payload because the
loopback cell executor must pass it to tenant ingress, so the stored field is
sealed with the same secrets key. The plane decrypts it only in the
authenticated cell-op pull response, removes `payload.token` when the cell
acknowledges the terminal op, and scrubs it from an expired unacknowledged op
on the next retention pass. Caller-selected `expiresAt` values are capped at
five minutes. Op API responses do not expose op payloads at all.

Browser Run quick actions are navigation-capable code execution against a
tenant browser session, but their network access is restricted to public egress.
The control plane rejects loopback, link-local, private/internal, cloud-metadata,
unqualified and cluster-service URL hosts before minting an op, including hostnames
whose DNS answers are non-public. The runner repeats the host policy before
navigation and uses request-stage interception for redirects and page-initiated
HTTP and WebSocket subrequests; inline HTML renders have network access disabled.
The browser engine's public-only outbound path validates resolved addresses at
connect time. Because this enforcement is embedded in the platform-managed runner,
quick actions refuse a runner whose bundle predates the current control plane;
reprovision it with the runner endpoint after an upgrade. Quick actions are
intentionally not exposed through the generic `/cell-ops`
submission route; only the dedicated route can mint the server-derived host/token
payload.

Queue `delivered` counts accepted ACKs committed with message deletion. DO
`activeInstances` counts distinct stores open in the serving workerd, including
idle open stores. Workflow state counts read committed engine storage without
waking instances. See [Runtime statistic semantics](runtime-live-statistics.md)
for upgrade boundaries and unknown values.
