# Batched worker-log exports

Teams can export the worker logs retained by the plane to operator-controlled
storage in batches. The first format is newline-delimited JSON (NDJSON), with
the same per-record projection the observability query API returns. Export is
a batch/archive mechanism; live streaming remains the job of log tailing.

An export belongs to one team and is scoped either to one worker or to the
whole team. A team-wide export covers workers created after the export as well
as current workers. The scope is immutable after creation.

## Configuration API

Manage exports under `/api/v1/teams/{teamId}/log-exports`:

| Operation                                              | Purpose                                          |
| ------------------------------------------------------ | ------------------------------------------------ |
| `GET /api/v1/teams/{teamId}/log-exports`               | List every export owned by the team.             |
| `POST /api/v1/teams/{teamId}/log-exports`              | Create an export.                                |
| `GET /api/v1/teams/{teamId}/log-exports/{exportId}`    | Read one export and its delivery state.          |
| `PATCH /api/v1/teams/{teamId}/log-exports/{exportId}`  | Change name, enablement, cadence or destination. |
| `DELETE /api/v1/teams/{teamId}/log-exports/{exportId}` | Stop and delete the export.                      |

The create body has this shape:

```json
{
  "name": "compliance-archive",
  "workerName": "api",
  "format": "ndjson",
  "destination": {
    "type": "s3",
    "endpoint": "https://s3.example.com",
    "bucket": "worker-logs",
    "accessKeyId": "…",
    "secretAccessKey": "…",
    "region": "auto",
    "prefix": "openflare"
  },
  "batchIntervalMs": 60000,
  "batchSize": 100,
  "enabled": true,
  "startAtMs": 1760000000000
}
```

Omit `workerName` for a team-wide export. A team may configure at most 20
exports. `batchIntervalMs` may be 5 seconds to 1 hour and defaults to 60
seconds. `batchSize` may be 1 to 500 records and defaults to 100. `startAtMs`
defaults to creation time; setting an earlier time exports retained rows back
to that event time, subject to log retention.

Destination credentials are encrypted at rest. Secret keys and webhook signing
secrets are never returned by list or read responses. For a webhook
destination, omitting `secret` makes the plane generate a signing secret and
return it once as `webhookSigningSecret` in the create response. When a webhook
destination is patched without `secret`, the existing secret is preserved;
changing from S3 to webhook without a secret generates and returns one once.
A complete destination replacement also repairs an unreadable sealed value;
if the old webhook secret cannot be read, the plane generates a new secret
instead of failing the repair.

Webhook destinations must be HTTPS and resolve only to public addresses.
Plain HTTP is accepted only when `PLANE_LOG_EXPORT_ALLOW_HTTP=1` is set for a
development or test installation. S3-compatible endpoints may be HTTP or
HTTPS because self-hosted object stores commonly live on private networks;
loopback, link-local and cloud metadata endpoints are still rejected, and DNS
is revalidated when the connection is made.

Mutating export configuration is a step-up-protected operation because it can
redirect copies of team logs and changes destination credential material.
Members need a deployer grant for writes; any team grant can read public
destination metadata and delivery state. Operator API keys use the
`log-exports` resource, and member API keys use `log-exports:read` or
`log-exports:write`.

## Batch format

Every line is one complete JSON object. Batches never split a record. The
fields are the observability query API fields, including `id`, `cursor`,
`cellId`, `workerId`, `teamId`, `bootId`, `seq`, `tsMs`, `level`, `kind`,
`message`, invocation metadata and request/execution metadata. Internal
platform polling rows are not exported, matching the default query API view.

Rows are ordered by ingestion inside each UTC day file and by day across
files, not strictly by event timestamp. This is deliberate: a row can arrive
late with an older event timestamp, and ingestion order is the order that
provides completeness. Consumers that need event-time order should sort by
`tsMs` after receipt.

A batch ends at the first of:

- `batchSize` records;
- 4 MiB of serialized NDJSON; or
- the current end of the retained logstore.

The byte cap always keeps whole records. Backlogged batches are delivered
back-to-back without waiting for `batchIntervalMs`; the interval applies once
the export has caught up.

## Webhook delivery

A webhook export POSTs the NDJSON body with:

- `content-type: application/x-ndjson`
- `x-openflare-event: openflare.logs`
- `x-openflare-delivery: logexp_<sha256-prefix>`
- `x-openflare-timestamp: <unix seconds>`
- `x-openflare-signature: v1=<hex HMAC-SHA256>`

The signature is computed over `<timestamp>.<raw body>` with the webhook
secret, the same scheme used by notification webhooks. Receivers should use
the delivery id for batch-level idempotency and should reject old timestamps
according to their own replay policy.

Only 2xx responses acknowledge delivery. Redirects are not followed. A 4xx,
5xx, timeout or connection failure leaves the watermark unchanged and the
batch is retried with exponential backoff.

## S3-compatible delivery

An S3 export writes one object per batch with a single `PutObject`. Object
keys are deterministic:

```text
<prefix>/<team>/<worker-or-team>/<yyyy>/<mm>/<dd>/<export-id>-<payload-sha256>.ndjson
```

`worker-or-team` is the worker id with `:` replaced by `-` for a
worker-scoped export, and `team` for a team-wide export. Because the key
includes the payload digest, retrying an identical batch overwrites the same
object instead of creating another copy.
If a write was acknowledged remotely but the plane did not observe the
response, and more rows arrive before the retry, the retried batch can have a
different digest and therefore a different object key; consumers must tolerate
duplicate records across objects.

## Delivery semantics, lag bound and spooling

Delivery is **at least once**. The plane persists per-UTC-day ingestion-order
watermarks in PostgreSQL and advances them only after the destination accepts
a batch. If the plane crashes, a replica fails over, or the destination's
answer is uncertain, the batch is delivered again. Duplicate batches and
duplicate records are therefore valid output and receivers must deduplicate
when they need exactly-once presentation.

There is no separate export spool. **The retained logstore is the bounded
spool.** A destination outage does not write to or otherwise block the ingest
path; the exporter only reads retained rows. Rows remain exportable until
normal log retention removes them. Consequently:

- an outage shorter than the effective retention of the affected rows loses
  nothing;
- rows purged because time retention expires, the byte cap evicts old day
  files, or the worker/team is deleted cannot be exported later;
- export configuration does not extend log retention.

Operators using export as their compliance archive should size
`PLANE_LOG_RETENTION_DAYS` and `PLANE_LOGS_MAX_BYTES` so retention exceeds
the maximum destination outage they need to survive. Exported-then-purged is
therefore a supported pattern, but export-lagging-behind-then-purged is data
loss by design. The export state below shows how far destination
acknowledgement has progressed; it cannot reconstruct whether rows already
removed by retention had been exported, so retention sizing is part of the
archive's correctness configuration.

In a healthy, non-backlogged plane, expected ingest-to-destination lag is
approximately:

```text
batchIntervalMs + PLANE_LOG_EXPORT_SWEEP_INTERVAL_MS + destination response time
```

The sweep interval defaults to 5 seconds. With the default 60-second batch
interval, the nominal upper bound is about 75 seconds for a webhook (10-second
delivery timeout) or 95 seconds for S3 (30-second delivery timeout), plus
normal database/scan scheduling delay. Backlog catch-up and concurrent sweep
leadership can add delay; a failing destination retries after 5 seconds,
doubling to a maximum of 5 minutes. `PLANE_LOG_EXPORT_SWEEP_INTERVAL_MS` is
deployment tuning read at plane startup rather than per-team live policy.

## Failure observability and deletion behavior

Read one export to inspect delivery state:

- `consecutiveFailures`, `lastError` and `lastErrorAt` expose the current
  failure mode. Error text is bounded and must not contain destination secret
  material.
- `lastSuccessAt`, `lastDeliveryId`, `lastBatchRecords` and `lastBatchBytes`
  expose the latest acknowledged batch.
- `nextAttemptAt` shows when the exporter will try again.
- `cursor` and `cursorTsMs` identify the last acknowledged log row for
  operator inspection. The authoritative completion state is the internal
  per-day watermark set; these fields are informational.

Export mutations are audited. Delivery failures are also written to the plane
log with the export id, consecutive-failure count and next backoff.

Deleting a worker cascades worker-scoped export configuration. Team-wide
exports continue for the team's remaining workers, while rows belonging to the
deleted worker are purged by the existing log lifecycle. Deleting an export
removes its durable row and watermarks, so future sweeps cannot claim it. A
delivery already in flight can finish after either deletion; no retry loop
remains.
