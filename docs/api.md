# Cell API

This is the scoped cell channel. For operator/product CRUD (cells, workers,
versions, vars/secrets/hostnames, bundles, publish, ops, logs) see
[management-api.md](management-api.md).

All routes are under `/api/internal/clusters/<cellId>/of` and require
`Authorization: Bearer <cell-token>` — the per-cell credential issued by
`POST /api/v1/cells/:cellId/token` (admin-only, returned once, only its
sha256 is stored). Responses are
`Cache-Control: no-store`. Typed errors use
`{"data":null,"error":{"code":"...","message":"..."}}`.
`<cellId>` must equal the cell id configured on the cell (`OF_CELL_ID`); it is
never taken from a request body.

| Method | Path                | Purpose                                                             |
| ------ | ------------------- | ------------------------------------------------------------------- |
| GET    | `/healthz`          | liveness (no auth)                                                  |
| GET    | `/desired`          | latest signed `compute.desired` envelope                            |
| POST   | `/desired/ack`      | record the cell's verdict for one revision                          |
| GET    | `/render-inputs`    | vars and secret values for this cell                                |
| GET    | `/bundles/{sha256}` | bundle bytes (only if a retained publication references the digest) |
| GET    | `/d1-ops`           | pending D1 ops (reference plane: empty)                             |
| POST   | `/d1-ops/ack`       | D1 op results (reference plane: accepted, none applied)             |
| GET    | `/cell-ops`         | pending generic cell ops (reference plane: empty)                   |
| POST   | `/cell-ops/ack`     | cell-op results (reference plane: accepted, none applied)           |
| POST   | `/logs`             | worker log batches (accepted, dropped, optional fastDrain)          |

## `GET /healthz`

The unauthenticated liveness response also carries ingest queue state and a
small sanitized authentication diagnostic. `diagnostics.gitRunnerAuth` reports
whether a scoped git-runner token is configured, whether the deprecated
`ADMIN_FALLBACK` path is active, the fallback removal version, and an operator
warning when action is required. It never includes either credential.

## `GET /desired`

Returns the stored signed envelope verbatim (the cell verifies these exact
bytes). `404 OF_DESIRED_NOT_FOUND` when the cell has never been published to.

```json
{
  "version": 1,
  "canonicalVersion": 1,
  "kind": "compute.desired",
  "scope": "cell:prod-cell-1",
  "revision": 42,
  "issuedAt": "2026-11-21T00:00:00.000Z",
  "expiresAt": "2026-11-21T01:00:00.000Z",
  "keyId": "0123456789abcdef01234567",
  "payloadDigest": "<sha256 of canonical payload>",
  "payload": { "schemaVersion": 1, "cellId": "prod-cell-1", "revision": 42, "tenants": [] },
  "signature": "<base64 Ed25519>"
}
```

## `POST /desired/ack`

Body (`.strict()`, unknown fields are a malformed ack):

```json
{
  "revision": 42,
  "payloadDigest": "<64 hex>",
  "envelopeDigest": "<64 hex over the canonical signed envelope>",
  "fenceRevision": 42,
  "status": "APPLIED",
  "reason": "tenant-failed",
  "capabilities": { "cron": true, "assets": true, "kv": true },
  "tenantFailures": [{ "tenant": "t1", "workerIds": ["w1"], "code": "switch-failed" }],
  "podsApplied": true
}
```

- `payloadDigest`/`envelopeDigest` must match the stored publication →
  otherwise `409 OF_ACK_DIGEST_MISMATCH`.
- Unknown revision → `404 OF_ACK_UNKNOWN_REVISION`.
- Terminal revisions accept an identical replay (`200`) and refuse a different
  verdict (`409 OF_ACK_TERMINAL`).
- `capabilities` replaces the stored set (absent leaves it untouched).
- `tenantFailures` are diagnostics, bounded and sanitized; they never carry
  authority by themselves.

Response: `{"data":{"revision":42,"ackStatus":"APPLIED","ackedAt":"..."}}`.

## `GET /render-inputs`

```json
{
  "fingerprint": "<sha256 of the tenant map>",
  "tenants": { "t1": { "vars": { "GREETING": "hi" }, "secrets": { "API_KEY": "..." } } }
}
```

Only tenants with a serving OF worker on this cell appear, and standalone
container secrets render only for containers inside the cell's serving
projection (`ACTIVE`/`STOPPED` containers whose active deployment is live) —
a container that is building, in error, or whose deployment is gone is not
served here, so its decrypted secrets are not distributed either. Values
leave the plane only over the authenticated channel; they are never part of
`desired`.

The response carries `ETag` (derived from `fingerprint`). A request with a
matching `If-None-Match` receives `304` with an empty body. The plane caches
the rendered snapshot per cell and invalidates it through the database
watermark `plane_render_inputs_dirty`, which triggers advance on writes to
workers, vars, secrets (worker, container, and secrets-store), containers and
deployments, migrations, publications, hyperdrive and PostgreSQL credentials,
and registry credentials affecting the cell.

## `GET /bundles/{sha256}`

Serves `application/octet-stream` for a digest referenced by one of the cell's
retained publications. Unreferenced and absent digests are both `404` (no
existence oracle). Bundles above `PLANE_MAX_BUNDLE_BYTES` (default 128 MiB) are
refused with `413`.

## `POST /logs`

Body:

```json
{
  "podId": "pod-1",
  "bootId": "boot-1",
  "records": [
    {
      "workerId": "team:worker",
      "seq": 1,
      "tsMs": 1780000000000,
      "level": "info",
      "kind": "log",
      "message": "request completed",
      "invocationId": "optional-invocation",
      "meta": { "trigger": "http", "method": "GET", "url": "https://example.test/" },
      "fields": { "cacheStatus": "HIT" }
    }
  ]
}
```

`invocationId`, `meta` and `fields` are optional. `meta` carries invocation
metadata such as trigger, method, URL, status, outcome, CPU/wall time, script
version, client IP and geo data; URL query values are redacted and headers are
limited to a fixed allowlist before storage. `fields` is the structured-log
object. Records are idempotent on `(cell, worker, boot, seq)`; malformed or
unknown-worker records are dropped without rejecting the whole batch.

Response:

```json
{ "data": { "accepted": 1, "dropped": 0, "fastDrain": ["team:worker"] } }
```

`fastDrain` is optional and lists pushed workers with an active live-tail
subscription. Cells that support it may shorten their drain interval for those
workers; older cells can ignore the field.

## Status codes

| Code | Meaning                                                  |
| ---- | -------------------------------------------------------- |
| 400  | malformed JSON / schema                                  |
| 401  | missing or wrong bearer token                            |
| 404  | unknown cluster, revision, digest, or no publication yet |
| 409  | digest mismatch or terminal ACK conflict                 |
| 413  | payload or bundle over the configured limit              |
| 500  | plane fault (logged; body stays opaque)                  |
| 501  | a port method the reference plane does not implement yet |
