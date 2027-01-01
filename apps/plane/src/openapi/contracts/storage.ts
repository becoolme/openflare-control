import { browserBindingInput } from '../../admin/browserRun.js'
import { cloudflareDnsStatus } from '../../admin/cloudflareDns.js'
import { createDoClassInput, doMigrationInput } from '../../admin/doClasses.js'
import { doPreDeployListInput, doPreDeployRestoreInput } from '../../doPreDeploy.js'
import { doExportInput } from '../../doExport.js'
import { putFlagshipAppInput } from '../../admin/flagship.js'
import { d1OpsInput } from '../../admin/ops.js'
import { d1TakeoverInput } from '../../admin/d1Takeover.js'
import { createR2BucketDomainInput, putR2PublicAccessInput } from '../../admin/r2Public.js'
import { createR2S3TokenInput, createdR2S3Token, R2S3Token } from '../../admin/r2S3Tokens.js'
import { putSecretsStoreSecretInput } from '../../admin/secretsStore.js'
import {
  createD1DatabaseInput,
  d1CsvImportQuery,
  d1ExportInput,
  d1ImportInput,
  d1InsightsQuery,
  d1InsightsSettingsInput,
  d1MigrationsInput,
  d1PromoteInput,
  d1QueryInput,
  d1TimeTravelInput,
  updateD1DatabaseInput,
} from '../../admin/services/d1.js'
import {
  batchK2Input,
  configureK2Input,
  consumeK2Input,
  createK2StreamInput,
  createK2SubscriptionInput,
  extendK2Input,
  updateK2StreamInput,
} from '../../admin/services/k2.js'
import { createKvNamespaceInput, kvOpsInput } from '../../admin/services/kv.js'
import {
  createPgTenantInput,
  patchPgTenantInput,
  pgCredentialInput,
} from '../../admin/services/pg.js'
import {
  createQueueInput,
  patchQueueInput,
  queueAckInput,
  queueConsumerHttpInput,
  queuePullInput,
  sendQueueMessagesInput,
} from '../../admin/services/queues.js'
import {
  createR2BucketInput,
  probeR2BucketInput,
  r2OpsInput,
  testR2BackendInput,
} from '../../admin/services/r2.js'
import { createVectorizeIndexInput } from '../../admin/services/vectorize.js'
import { createWorkflowInput, workflowOpsInput } from '../../admin/services/workflows.js'
import {
  BoundWorker,
  D1OperationRecord,
  D1Takeover,
  OperationRecord,
  Workflow,
} from '../resourceSchemas.js'
import {
  D1Database,
  D1Insight,
  DoMigrationClass,
  K2Batch,
  K2Stream,
  K2Subscription,
  KvNamespace,
  PgTenant,
  Queue,
  R2Bucket,
  VectorizeIndex,
  WorkerVersion,
} from '../schemas.js'
import { revision, timestamp } from '../schemaSupport.js'
import {
  asyncOp,
  cellAsyncOp,
  deleted,
  deletedWithRevision,
  historyQuery,
  OperationContract,
  purgePendingOp,
  statusUrl,
  teamQuery,
  W,
  windowMsQuery,
  workerIdQuery,
} from './shared.js'
import { z } from 'zod'

const queueWriteResponse = z.looseObject({
  queue: Queue,
  configOp: cellAsyncOp
    .optional()
    .describe('QUEUE_CONFIG operation present when messageRetentionPeriodSeconds was requested.'),
})

export const storageContracts: Record<string, OperationContract> = {
  // -------------------------------------------------------------- storage
  'GET /api/v1/cells/:cellId/kv/namespaces': {
    summary: 'List KV namespaces',
    query: teamQuery,
    response: z.looseObject({ namespaces: z.array(KvNamespace) }),
  },
  'POST /api/v1/cells/:cellId/kv/namespaces': {
    summary: 'Create a KV namespace',
    body: createKvNamespaceInput,
    status: 201,
    response: z.looseObject({ namespace: KvNamespace }),
  },
  'DELETE /api/v1/cells/:cellId/kv/namespaces/:namespaceId': {
    summary: 'Delete a KV namespace',
    description:
      'Asynchronous storage purge. The catalog row is retired after the cell acknowledges that the physical namespace is empty; a referenced namespace or a cell without KV purge support answers 409.',
    status: 202,
    response: purgePendingOp,
  },
  'POST /api/v1/cells/:cellId/kv/namespaces/:namespaceId/ops': {
    summary: 'Run a KV data operation',
    description:
      'Asynchronous: the plane injects the tenant and namespace scope and encodes text values for the ' +
      'cell. Poll `GET /api/v1/cells/{cellId}/ops/{opId}` for the result.',
    body: kvOpsInput,
    status: 202,
    response: asyncOp,
  },
  'GET /api/v1/cells/:cellId/r2/buckets': {
    summary: 'List R2 buckets',
    query: teamQuery,
    response: z.looseObject({ buckets: z.array(R2Bucket) }),
  },
  'POST /api/v1/cells/:cellId/r2/buckets': {
    summary: 'Create an R2 bucket',
    body: createR2BucketInput,
    status: 201,
    response: z.looseObject({ bucket: R2Bucket }),
  },
  'POST /api/v1/cells/:cellId/r2/backend-tests': {
    summary: 'Test an R2 proxy backend without attaching a bucket',
    description:
      'Creates a ten-minute temporary mount and queues a probe. The response prefix is the isolated probe namespace; remote credentials are write-only.',
    body: testR2BackendInput,
    status: 202,
    response: z.looseObject({ opId: z.string(), prefix: z.string(), statusUrl }),
  },
  'POST /api/v1/cells/:cellId/r2/buckets/:bucketName/probe': {
    summary: 'Queue a probe of an R2 proxy backend',
    description:
      'Optionally stages replacement credentials for the probe. Credentials are write-only; a successful probe promotes them to the mount.',
    body: probeR2BucketInput,
    status: 202,
    response: z.looseObject({ queued: z.literal(true), opId: z.string(), statusUrl }),
  },
  'DELETE /api/v1/cells/:cellId/r2/buckets/:bucketName': {
    summary: 'Delete an R2 bucket',
    description:
      'A cell-local bucket queues a bounded storage purge and returns 202; the catalog row is retired after the cell acknowledges completion. A bucket with an initialized remote proxy backend instead queues `R2_PROXY_DETACH` (remote objects are not deleted), while a proxy mount that never initialized is removed synchronously with 200.',
    status: 202,
    alsoStatus: [200],
    response: z.union([purgePendingOp, cellAsyncOp, deleted]),
  },
  'GET /api/v1/teams/:teamId/r2/tokens': {
    summary: 'List R2 S3 API tokens of a team',
    description:
      'Newest first, at most 200 rows. `truncated` is true when older tokens exist. ' +
      'Secret access keys are never returned after creation.',
    response: z.looseObject({ tokens: z.array(R2S3Token), truncated: z.boolean() }),
  },
  'POST /api/v1/teams/:teamId/r2/tokens': {
    summary: 'Create an R2 S3 API token',
    description:
      'Master-token only. Returns the secret access key once; only its sealed form is stored. ' +
      'Omit `bucketName` for a team-wide token or set it to scope the credential to one bucket.',
    body: createR2S3TokenInput,
    status: 201,
    response: z.looseObject({ token: createdR2S3Token }),
  },
  'DELETE /api/v1/teams/:teamId/r2/tokens/:tokenId': {
    summary: 'Revoke an R2 S3 API token',
    description: 'Idempotently revokes the token; revocation takes effect on the next S3 request.',
    response: z.looseObject({ token: R2S3Token }),
  },
  'PUT /api/v1/cells/:cellId/r2/buckets/:bucketName/public-access': {
    summary: 'Enable or disable public access to an R2 bucket',
    description:
      'The plane reconciles the hidden read-only serving Worker and its hostname claims in the same transaction. Disabling keeps the worker row and claims so re-enabling does not race hostname ownership.',
    body: putR2PublicAccessInput,
    response: z.looseObject({ enabled: z.boolean() }),
  },
  'POST /api/v1/cells/:cellId/r2/buckets/:bucketName/domains': {
    summary: 'Attach a public hostname to an R2 bucket',
    description:
      'Omitting `hostname` uses the automatic bucket name under the default Worker domain. Operator-supplied names start PENDING behind the `_openflare.<host>` TXT challenge; re-posting the same name refreshes that challenge with 200.',
    body: createR2BucketDomainInput,
    status: 201,
    alsoStatus: [200],
    response: z.looseObject({
      cloudflareDns: cloudflareDnsStatus.optional(),
      hostname: z.string(),
      status: z.enum(['PENDING', 'VERIFIED']),
      kind: z.enum(['CUSTOM', 'MANAGED']),
      verification: z
        .looseObject({ name: z.string(), value: z.string(), expiresAt: z.string() })
        .optional(),
    }),
  },
  'POST /api/v1/cells/:cellId/r2/buckets/:bucketName/domains/:hostname/verify': {
    summary: 'Verify an R2 bucket public hostname TXT challenge',
    response: z.looseObject({
      hostname: z.string(),
      status: z.literal('VERIFIED'),
      revision,
    }),
  },
  'DELETE /api/v1/cells/:cellId/r2/buckets/:bucketName/domains/:hostname': {
    summary: 'Detach a public hostname from an R2 bucket',
    response: deleted,
  },
  'POST /api/v1/cells/:cellId/r2/buckets/:bucketName/ops': {
    summary: 'Run an R2 data operation',
    description:
      'Asynchronous: the plane injects the tenant and bucket scope and encodes the payload for the cell. ' +
      'Poll `GET /api/v1/cells/{cellId}/ops/{opId}` for the result.',
    body: r2OpsInput,
    status: 202,
    response: asyncOp,
  },
  'GET /api/v1/cells/:cellId/d1/databases': {
    summary: 'List D1 databases',
    query: teamQuery,
    response: z.looseObject({ databases: z.array(D1Database) }),
  },
  'POST /api/v1/cells/:cellId/d1/databases': {
    summary: 'Create a D1 database',
    description: 'Idempotent on `(teamId, name)`: an existing database returns 200.',
    body: createD1DatabaseInput,
    status: 201,
    alsoStatus: [200],
    response: z.looseObject({ database: D1Database }),
  },
  'GET /api/v1/cells/:cellId/d1/databases/:databaseId': {
    summary: 'Get a D1 database',
    response: z.looseObject({ database: D1Database }),
  },
  'PATCH /api/v1/cells/:cellId/d1/databases/:databaseId': {
    summary: 'Rename a D1 database',
    description:
      'Catalog-only rename: the database_id, bound Workers and stored data are unchanged. The new name must be free in the owning team on this cell.',
    body: updateD1DatabaseInput,
    response: z.looseObject({ database: D1Database }),
  },
  'DELETE /api/v1/cells/:cellId/d1/databases/:databaseId': {
    summary: 'Delete a D1 database',
    description:
      'Asynchronous storage purge. The catalog row is retired after the cell acknowledges the drop; a referenced database or pending work answers 409.',
    status: 202,
    response: purgePendingOp,
  },
  'POST /api/v1/cells/:cellId/d1/databases/:databaseId/query': {
    summary: 'Submit a SQL statement',
    description:
      'Asynchronous: poll `GET /api/v1/cells/{cellId}/ops/{opId}` for the result. ' +
      '`session` optionally pins the statement to a D1 session: `first-primary`, ' +
      '`first-unconstrained`, or a bookmark reported by an earlier DONE query op. ' +
      'A query carrying a bookmark sees at least that commit (read-your-writes within the session). ' +
      'The terminal op row reports the new signed `bookmark` when the cell supplies it.',
    body: d1QueryInput,
    status: 202,
    response: asyncOp,
  },
  'POST /api/v1/cells/:cellId/d1-ops': {
    summary: 'Submit a low-level D1 operation',
    description:
      'Asynchronous `EXECUTE`, `MIGRATIONS_APPLY` or `PROMOTE` operation against the database named in ' +
      'the body. Poll `GET /api/v1/cells/{cellId}/ops/{opId}` for the result.',
    body: d1OpsInput,
    status: 201,
    response: z.looseObject({
      id: z.string(),
      opId: z.string(),
      seq: z.number().int(),
      channel: z.literal('d1'),
      statusUrl,
    }),
  },
  'POST /api/v1/cells/:cellId/d1/databases/:databaseId/import-assets/csv': {
    summary: 'Convert streamed CSV into a D1 SQL import asset',
    description:
      'Accepts raw UTF-8 CSV bytes, not a JSON body. Query validation is shared with the production handler; CSV bytes are validated by createD1CsvSqlStream.',
    query: d1CsvImportQuery,
    status: 201,
    response: z.unknown(),
  },
  'POST /api/v1/cells/:cellId/d1/databases/:databaseId/migrations': {
    summary: 'Apply ordered SQL migrations to a D1 database',
    description:
      'Asynchronous: poll `GET /api/v1/cells/{cellId}/ops/{opId}` for the result. Migrations are applied in submission order; names already recorded in the ledger are skipped and reported in `alreadyApplied`. When every requested migration is already applied nothing is enqueued and the response is 200 with `status: "NOOP"`; otherwise one `MIGRATIONS_APPLY` operation is enqueued (202, `status: "PENDING"`), reusing the in-flight operation when the identical pending set (after filtering already-applied names) is submitted again. Duplicate names inside one request are refused.',
    body: d1MigrationsInput,
    status: 202,
    alsoStatus: [200],
    response: z.looseObject({
      status: z.enum(['NOOP', 'PENDING']),
      applied: z.array(z.string()).optional(),
      alreadyApplied: z.array(z.string()),
      opId: z.string().optional(),
      seq: z.number().int().optional(),
      channel: z.literal('d1').optional(),
      statusUrl: statusUrl.optional(),
      reused: z.boolean().optional(),
    }),
  },
  'POST /api/v1/cells/:cellId/d1/databases/:databaseId/promote': {
    summary: 'Promote a D1 database writer',
    description:
      'Asynchronous: poll `GET /api/v1/cells/{cellId}/ops/{opId}` for the result. `expectedEpoch` and `expectedLsn` must be supplied together when given. All fields are optional; an empty body still enqueues the promotion.',
    body: d1PromoteInput,
    status: 202,
    response: asyncOp,
  },
  'POST /api/v1/cells/:cellId/d1/databases/:databaseId/takeover': {
    summary: 'Take over a D1 database from a LOST cell',
    description:
      'Starts a durable takeover: the source cell must be `LOST` (409 `OF_D1_TAKEOVER_SOURCE_NOT_LOST`), the target `ACTIVE` (409 `OF_CELL_NOT_ACTIVE`), and the target must report the `d1Takeover` capability (409 `OF_CELL_CAPABILITY_MISSING`). When both cells report a `d1Store` fingerprint they must match (409 `OF_D1_STORE_MISMATCH`). The destination name is reserved on the target cell while the takeover is active: an existing same-team database, another active takeover for that destination name, or a conflicting concurrent create/rename answers 409 `OF_D1_TAKEOVER_NAME_CONFLICT` before the target can pull the op. Pending D1 work or another active takeover on the database answers 409 `OF_D1_TAKEOVER_ACTIVE`. While the takeover is PENDING or RUNNING the target is reserved: changing it to DRAINING answers 409 `OF_CELL_DRAIN_BLOCKED` with `blockingOperations`. Once the takeover is DONE the target may drain; the committed database and publication stay on the target and a dependent Worker move can resume after the target is ACTIVE again. `callerKey` is idempotent: the same key returns the same takeover. The target runs a `TAKEOVER` op from the shared object store; on a DONE ack whose epoch is the expected epoch + 1 the database moves to the target cell, its writer epoch/LSN/address are applied and the target cell is published in one transaction. A DONE ack for a target that is not ACTIVE is refused without consuming the op, so it can be retried after reactivation. If a destination-name conflict somehow appears after the promotion, the active takeover preserves the promoted epoch/LSN and reconciles the move and publication once the conflict clears and the target is ACTIVE. A failure or expiry that proves no chain attempt reached writer-side promotion, or a stale writer epoch, fails the takeover without changing the database. Once delivery has happened, expiry or a lost acknowledgement instead keeps the takeover active: the background reconciler retains the operation evidence and consults the target again before another caller key can start a promotion. Acknowledged writes committed before the loss are kept by the object-store head; only in-flight unacknowledged writes may be absent. Requires `d1:write`.',
    body: d1TakeoverInput,
    response: D1Takeover,
  },
  'GET /api/v1/d1-takeovers/:takeoverId': {
    summary: 'Get one D1 database takeover status',
    description:
      'Reports `PENDING` → `RUNNING` → `DONE`, or `FAILED` with `errorCode` and `errorMessage` while leaving the database unchanged. `RUNNING` also covers background reconciliation of a delivered attempt whose writer outcome is unknown; `FAILED` is reserved for work proven not to have promoted a writer, or for a stale catalog epoch. A `RUNNING` takeover that carries `epoch`/`lsn` accepted a successful promotion but could not publish yet (for example a late destination-name conflict); reconciling on read or in the background completes the move and publication once the conflict clears and the target is `ACTIVE`. Requires `d1:read`.',
    response: D1Takeover,
  },
  'POST /api/v1/cells/:cellId/d1/databases/:databaseId/time-travel': {
    summary: 'Restore a D1 database to a past commit',
    description:
      'Asynchronous: poll `GET /api/v1/cells/{cellId}/ops/{opId}` for the result. Exactly one of `atMs` (epoch milliseconds, not meaningfully in the future) or `bookmark` selects the target commit; `dryRun` previews without restoring. A restore discards every commit after the target and never races other pending work on the database.',
    body: d1TimeTravelInput,
    status: 202,
    response: asyncOp,
  },
  'POST /api/v1/cells/:cellId/d1/databases/:databaseId/export': {
    summary: 'Export a D1 database to a downloadable artifact',
    description:
      'Asynchronous: poll `GET /api/v1/cells/{cellId}/ops/{opId}` for the result. `mode` selects full, schema-only or data-only output; `tables` restricts the export to the named tables (duplicates refused). When the export operation is DONE, mint a download URL through the sibling `exports/{opId}/download-url` route. Requires a cell with D1 transfer capability.',
    body: d1ExportInput,
    status: 202,
    response: cellAsyncOp,
  },
  'POST /api/v1/cells/:cellId/d1/databases/:databaseId/import-assets': {
    summary: 'Upload a D1 SQL import asset',
    description:
      'Accepts the raw SQL script bytes as the request body (streamed, capped by the transfer byte limit), not a JSON body. The upload is sealed into the transfer artifact store bound to this database and the response attests its digest and size; bind the asset to an operation through `POST .../import`. An asset can be bound to only one operation.',
    rawBody: {
      contentType: 'application/octet-stream',
      description: 'Raw SQL script bytes (max 256 MiB), streamed into the artifact store',
    },
    status: 201,
    response: z.looseObject({
      assetId: z.string(),
      sha256: z.string(),
      bytes: z.number().int().nonnegative(),
    }),
  },
  'POST /api/v1/cells/:cellId/d1/databases/:databaseId/import': {
    summary: 'Import a previously uploaded D1 asset',
    description:
      'Asynchronous: poll `GET /api/v1/cells/{cellId}/ops/{opId}` for the result. The operation payload carries the digest attestation recorded at upload, never client-supplied metadata. The asset must belong to this database and not yet be bound to an operation.',
    body: d1ImportInput,
    status: 202,
    response: cellAsyncOp,
  },
  'POST /api/v1/cells/:cellId/d1/databases/:databaseId/exports/:opId/download-url': {
    summary: 'Mint a signed download URL for a finished D1 export',
    description:
      'For a DONE export operation of this database only. The returned path is valid for one hour (`expiresAt`, epoch seconds); its expiring HMAC signature is the whole credential, so it can be handed to a browser or curl directly. The handler reads no request body.',
    response: z.looseObject({
      path: z.string(),
      expiresAt: z.number().int(),
    }),
  },
  'GET /api/v1/cells/:cellId/d1/databases/:databaseId/insights': {
    summary: 'List D1 query insights',
    description:
      'Operator-opted-in, literal-free query shape aggregation. Rows appear only after capture is enabled and the signed desired revision reaches the cell; traffic before enabling is never backfilled. `droppedStatements` counts high-cardinality overflow once per minute bucket and is never source-attributed.',
    query: d1InsightsQuery,
    response: z.looseObject({
      enabled: z.boolean(),
      window: z.enum(['1h', '24h', '7d']),
      sort: z.enum(['duration', 'rows_read', 'count', 'rows_written']),
      approximate: z.boolean(),
      partial: z
        .boolean()
        .describe('True while any minute bucket in the window can still change (the live minute).'),
      droppedStatements: z.number().int(),
      lastIngestedAt: z.string().nullable(),
      queries: z.array(D1Insight),
    }),
  },
  'PUT /api/v1/cells/:cellId/d1/databases/:databaseId/insights/settings': {
    summary: 'Enable or disable D1 query insights',
    description:
      'Flips the per-database opt-in and publishes a signed desired-state revision in the same transaction. Capture starts only after the cell applies the revision and is never retroactive; disabling stops renewal and runtime capture expires within minutes. Stored rows age out after 8 days.',
    body: d1InsightsSettingsInput,
    response: z.looseObject({
      enabled: z.boolean(),
      revision,
      propagation: z.enum(['signed-desired', 'unpublished-signing-unavailable']),
      note: z.string(),
    }),
  },
  'GET /api/v1/cells/:cellId/queues': {
    summary: 'List queues',
    query: teamQuery,
    response: z.looseObject({ queues: z.array(Queue) }),
  },
  'POST /api/v1/cells/:cellId/queues': {
    summary: 'Create a queue',
    description:
      'Idempotent on `(teamId, name)`: an existing queue returns 200 when the requested settings do not conflict. ' +
      '`messageRetentionPeriodSeconds` is a whole number of seconds from 60 through 1,209,600 (14 days); absent keeps the runtime default of four days. ' +
      'A requested retention is applied asynchronously through a `QUEUE_CONFIG` cell operation and is refused with 409 when the cell does not advertise `queueMessageRetention`.',
    body: createQueueInput,
    status: 201,
    alsoStatus: [200],
    response: queueWriteResponse,
  },
  'PATCH /api/v1/cells/:cellId/queues/:queueId': {
    summary: 'Update queue settings',
    description:
      'At least one setting is required. `messageRetentionPeriodSeconds` is a whole number of seconds from 60 through 1,209,600 (14 days); ' +
      'the catalog update and its ordered `QUEUE_CONFIG` operation commit together, and the request is refused with 409 when the cell does not advertise `queueMessageRetention`.',
    body: patchQueueInput,
    response: queueWriteResponse,
  },
  'PATCH /api/v1/cells/:cellId/k2/streams/:streamId': {
    summary: 'Rename a K2 stream',
    description:
      'Catalog-only rename: the stream_id, bound Workers and stored data are unchanged. The new name must be free in the owning team on this cell.',
    body: updateK2StreamInput,
    response: z.looseObject({ stream: K2Stream }),
  },
  'DELETE /api/v1/cells/:cellId/queues/:queueId': {
    summary: 'Delete a queue',
    description:
      'Asynchronous storage purge. Worker bindings, Worker consumers and HTTP dead-letter references must be removed first.',
    status: 202,
    response: purgePendingOp,
  },
  'POST /api/v1/cells/:cellId/k2/streams': {
    summary: 'Create a K2 stream',
    description: 'Idempotent on `(teamId, name)`: an existing stream returns 200.',
    body: createK2StreamInput,
    status: 201,
    alsoStatus: [200],
    response: z.looseObject({ stream: K2Stream }),
  },
  'DELETE /api/v1/cells/:cellId/k2/streams/:streamId': {
    summary: 'Delete a K2 stream',
    description: 'Asynchronous storage purge. A stream referenced by a Worker version answers 409.',
    status: 202,
    response: purgePendingOp,
  },
  'POST /api/v1/cells/:cellId/pg': {
    summary: 'Create a tenant-controlled PostgreSQL configuration',
    description:
      'The endpoint must be a public http(s) URL without embedded credentials, query or fragment, and must resolve only to globally routable addresses. `token` is write-only and is never returned.',
    body: createPgTenantInput,
    status: 201,
    response: z.looseObject({ pgTenant: PgTenant }),
  },
  'PATCH /api/v1/cells/:cellId/pg/:pgId': {
    summary: 'Update a tenant-controlled PostgreSQL configuration',
    description:
      'At least one field is required. Changing any field bumps the credential version so cells re-resolve the configuration; the token itself is rotated only through the credential endpoint.',
    body: patchPgTenantInput,
    response: z.looseObject({ pgTenant: PgTenant }),
  },
  'DELETE /api/v1/cells/:cellId/pg/:pgId': {
    summary: 'Delete a tenant-controlled PostgreSQL configuration',
    response: deleted,
  },
  'POST /api/v1/cells/:cellId/vectorize/indexes': {
    summary: 'Create a Vectorize index',
    description:
      'Idempotent on `(teamId, name)` only when dimensions and metric match; those properties are immutable. A matching existing index returns 200.',
    body: createVectorizeIndexInput,
    status: 201,
    alsoStatus: [200],
    response: z.looseObject({ index: VectorizeIndex }),
  },
  'DELETE /api/v1/cells/:cellId/vectorize/indexes/:indexId': {
    summary: 'Delete a Vectorize index',
    description:
      'Asynchronous storage purge. A referenced index or a cell without Vectorize purge support answers 409.',
    status: 202,
    response: purgePendingOp,
  },
  'POST /api/v1/cells/:cellId/queues/:queueId/messages': {
    summary: 'Send messages to a queue',
    description:
      'Body is `{"messages":[{"body","contentType"?,"encoding"?,"delaySecs"?}],"idempotencyKey"?,"expiresAt"?}` ' +
      '(1-100 messages); a bare `{"body"}` is rejected naming this shape. `idempotencyKey` (1-256 characters, ' +
      'or the `Idempotency-Key` header) makes a retried POST replay the original op: the same key with the same ' +
      'payload returns the same `opId`, and the same key with a different payload is a 409. Asynchronous: poll ' +
      '`statusUrl` from the 202 response (`GET /api/v1/cells/{cellId}/ops/{opId}`) for the result.',
    body: sendQueueMessagesInput,
    status: 202,
    response: asyncOp.extend({ messages: z.number().int() }),
  },
  'POST /api/v1/cells/:cellId/queues/:queueId/consumer/http': {
    summary: 'Configure the HTTP pull consumer of a queue',
    description:
      'Enables or disables HTTP pull consumption and its dead-letter settings. Asynchronous: poll ' +
      '`GET /api/v1/cells/{cellId}/ops/{opId}` (`QUEUE_HTTP_CONFIG`) for the result.',
    body: queueConsumerHttpInput,
    status: 202,
    response: asyncOp,
  },
  'POST /api/v1/cells/:cellId/queues/:queueId/messages/pull': {
    summary: 'Pull messages from a queue over HTTP',
    description:
      'Asynchronous lease request: poll `GET /api/v1/cells/{cellId}/ops/{opId}` (`QUEUE_PULL`) for the ' +
      'leased messages and their receipts.',
    body: queuePullInput,
    status: 202,
    response: asyncOp,
  },
  'POST /api/v1/cells/:cellId/queues/:queueId/messages/ack': {
    summary: 'Acknowledge or retry pulled queue messages',
    description:
      'Asynchronous: poll `GET /api/v1/cells/{cellId}/ops/{opId}` (`QUEUE_ACK`) for the result. Receipts ' +
      'come from a pull; `retries` entries may carry a `delay_seconds` back-off.',
    body: queueAckInput,
    status: 202,
    response: asyncOp,
  },
  [`POST ${W}/durable-object-classes`]: {
    summary: 'Declare a Durable Object class for a Worker',
    description:
      'Writes the control-plane class declaration and publishes the cell revision when signing is configured. `transferFromWorkerId` moves ownership of an existing SQLite class key.',
    body: createDoClassInput,
    status: 201,
    response: z.looseObject({
      className: z.string(),
      uniqueKey: z.string(),
      enableSql: z.boolean(),
      transferFromWorkerId: z.string().nullable(),
      revision,
    }),
  },
  [`DELETE ${W}/durable-object-classes/:className`]: {
    summary: 'Remove a Durable Object class declaration',
    description:
      'Only unbound classes can be removed. Deleting the declaration does not delete stored Durable Object data.',
    response: deletedWithRevision,
  },
  [`POST ${W}/durable-object-classes/migrations`]: {
    summary: 'Apply a Durable Object class migration',
    description:
      'The migration changes the control-plane class declaration catalog, publishes the cell when signing is configured and returns that revision. Stale active-version concurrency answers 409.',
    body: doMigrationInput,
    response: z.looseObject({ applied: z.literal(true), revision }),
  },
  [`POST ${W}/durable-object-classes/migrations/preview`]: {
    summary: 'Preview a Durable Object migration',
    description:
      'Read-only validation and normalization. The digest identifies the exact before/after catalog transition; no version or publication is written.',
    body: doMigrationInput,
    response: z.looseObject({
      digest: z.string(),
      before: z.array(DoMigrationClass),
      after: z.array(DoMigrationClass),
    }),
  },
  [`POST ${W}/durable-object-classes/:className/pre-deploy-snapshots`]: {
    summary: 'List active Durable Object pre-deploy snapshots',
    description:
      'Mints a DO_PRE_DEPLOY_SNAPSHOT_LIST cell operation for this exact class. Asynchronous: poll ' +
      '`statusUrl`; a DONE result is `{snapshots:[{epoch,seq,manifest,files,bytes,snapshotAtMs,' +
      'pinnedAtMs,expiresAtMs,replacedVersion,version,writesLostMs,writesLostMsAtMs}]}`. ' +
      '`writesLostMs` is the cell estimate and `writesLostMsAtMs` is when the list answer was ' +
      'generated; because writes continue until a confirmed restore fences the class, treat it ' +
      'as a lower-bound estimate. At most 32 entries are valid. Cells that do not report ' +
      '`doPreDeployRestore` answer 409 before an op is minted.',
    body: doPreDeployListInput,
    bodyOptional: true,
    status: 202,
    response: cellAsyncOp,
  },
  [`POST ${W}/durable-object-classes/:className/pre-deploy-restore`]: {
    summary: 'Restore a Durable Object pre-deploy snapshot',
    description:
      'Two-step restore of the pinned snapshot named by `epoch` and `seq`. Submit without ' +
      '`confirm:true` first: the DONE result is the estimate `{confirmationRequired:true,' +
      'writesLostMs,snapshotAtMs,replacedVersion,version}`. Then submit the same identity with ' +
      '`confirm:true`; its DONE result is the restore receipt `{epoch,seq,manifest,writesLostMs,' +
      'replacedVersion,version,fencedEpoch,resumedEpoch,backupKept}` (`resumedEpoch` is omitted ' +
      'when no resumed placement epoch exists); its `writesLostMs` is the pre-fence lower-bound ' +
      'estimate. The restore discards writes after `snapshotAtMs`; `backupKept` reports whether ' +
      'the replaced generation remains as a host-local backup. Only one confirmed restore can ' +
      'be pending for a class; an overlapping confirmed submission answers 409 until the first ' +
      'reaches a terminal state or expires before delivery. A delivered confirmed restore stays ' +
      'redeliverable even past `expiresAt` so the controller can replay a journaled terminal ' +
      'outcome without re-driving the restore; expiry alone never proves that a delivered ' +
      'restore did not run. A transport-failed confirmed restore is terminal because re-driving ' +
      'it could discard writes; inspect the cell before retrying unless the error is an explicit ' +
      'pre-check failure. Cells that do not report `doPreDeployRestore` answer 409 before an op ' +
      'is minted.',
    body: doPreDeployRestoreInput,
    status: 202,
    response: cellAsyncOp,
  },
  [`POST ${W}/durable-objects/:className/exports`]: {
    summary: 'Export one Durable Object to a downloadable SQLite archive',
    description:
      'Asynchronous: names exactly one object by `name` (the `idFromName` input) or `id` (a ' +
      '64-hex id valid for the class namespace, else 400 OF_DO_EXPORT_INVALID_ID). The plane ' +
      'derives the storage id itself; raw names are neither sent to the cell nor stored. Poll ' +
      '`GET /api/v1/cells/{cellId}/ops/{opId}`; the DONE result is `{bytes,sha256,incomplete,' +
      'stop,snapshot:{epoch,seq},replayedThroughLsn,artifactRef}` where `incomplete:true` means ' +
      'the latest cold-storage state could not be fully replayed. Then mint a download URL ' +
      'through the sibling `exports/{opId}/download-url` route; the artifact expires one hour ' +
      'after upload and counts against the team transfer quota. KV-only classes answer 403 ' +
      'OF_DO_EXPORT_UNSUPPORTED. Each team may have 2 exports in flight and submit 10 per ' +
      'minute (429 OF_RATE_LIMITED with Retry-After). Cells that do not report `doExport` ' +
      'answer 409 before an op is minted. Audited as `durable_object.export`.',
    body: doExportInput,
    status: 202,
    response: cellAsyncOp,
  },
  [`POST ${W}/durable-objects/:className/exports/:opId/download-url`]: {
    summary: 'Mint a signed download URL for a finished Durable Object export',
    description:
      'For a DONE export operation of this worker class only, while the artifact is inside its ' +
      'one-hour TTL and the class still exists. The returned path (a ZIP holding the SQLite ' +
      'database) is valid until `expiresAt` (epoch seconds, at most one hour and never past ' +
      'the artifact TTL); its expiring HMAC signature is the whole credential. The handler ' +
      'reads no request body. Audited as `durable_object.export_download`.',
    response: z.looseObject({
      path: z.string(),
      expiresAt: z.number().int(),
    }),
  },
  [`POST ${W}/browser-binding`]: {
    summary: 'Attach or remove the singleton Browser binding',
    description:
      'Clones the active immutable version with only the BROWSER binding changed. No-op requests return 200 with `changed: false`; a newly created clone returns 201, while an idempotent reused clone returns 200.',
    body: browserBindingInput,
    status: 200,
    alsoStatus: [201],
    response: z.looseObject({
      version: WorkerVersion,
      created: z.boolean(),
      activated: z.boolean(),
      revision,
      changed: z.boolean(),
      browserBinding: z
        .looseObject({
          name: z.string(),
          type: z.literal('BROWSER'),
          resourceId: z.string(),
          permissionRead: z.boolean().optional(),
          permissionWrite: z.boolean().optional(),
        })
        .nullable(),
    }),
  },
  [`POST ${W}/workflows`]: {
    summary: 'Declare a Workflow for a Worker',
    description:
      'Creates or updates the workflow declaration and publishes the cell. `scriptName` (a cross-Worker ' +
      'definition) cannot be combined with `defaultRetention`. `admissionMode` selects reject (default) or ' +
      'queue admission at the concurrency limit; `queueDepthLimit` bounds queued instances (1-100,000). ' +
      'A cell must report the `workflowsQueueAdmission` capability to accept either field. The response ' +
      'carries the stored row and an `ETag` header with its `config_etag`.',
    body: createWorkflowInput,
    status: 201,
    response: z.looseObject({ workflow: Workflow, revision }),
  },
  [`POST ${W}/workflows/:workflowName/ops`]: {
    summary: 'Run a Workflow operation',
    description:
      'Asynchronous instance operation (`WF_CREATE`, `WF_GET`, `WF_ACTION`, `WF_EVENT` or `WF_DELETE`). ' +
      'Poll `GET /api/v1/cells/{cellId}/ops/{opId}` for the result.',
    body: workflowOpsInput,
    status: 202,
    response: asyncOp,
  },
  [`DELETE ${W}/workflows/:workflowName`]: {
    summary: 'Delete a Workflow declaration',
    description:
      'Removes the declaration and publishes a revision. The runtime retains already-created instances according to its own lifecycle rules.',
    response: deletedWithRevision,
  },
  // ------------------------------------------------------- flagship/store
  'PUT /api/v1/cells/:cellId/teams/:teamId/flagship/apps/:appId': {
    summary: 'Store the configuration of a flagship application',
    body: putFlagshipAppInput,
    status: 201,
    response: z.looseObject({ appId: z.string() }),
  },
  'DELETE /api/v1/cells/:cellId/teams/:teamId/flagship/apps/:appId': {
    summary: 'Delete the configuration of a flagship application',
    response: deleted,
  },
  'PUT /api/v1/cells/:cellId/teams/:teamId/secrets-store/:storeId/:secretName': {
    summary: 'Store a team secrets-store secret',
    description:
      'Secret values are encrypted at rest, write-only, and never returned. The response carries the versioned etag used for optimistic concurrency headers.',
    body: putSecretsStoreSecretInput,
    response: z.looseObject({
      storeId: z.string(),
      secretName: z.string(),
      etag: z.string(),
    }),
  },
  'DELETE /api/v1/cells/:cellId/teams/:teamId/secrets-store/:storeId/:secretName': {
    summary: 'Delete a team secrets-store secret',
    response: deleted,
  },
  // ---------------------------------------------------- resource reads
  'GET /api/v1/cells/:cellId/kv/namespaces/:namespaceId/ops': {
    summary: 'List operations of one KV namespace',
    description: 'Newest first, at most 100 rows. `truncated` is true when older rows exist.',
    response: z.looseObject({ ops: z.array(OperationRecord), truncated: z.boolean() }),
  },
  'GET /api/v1/cells/:cellId/r2/buckets/:bucketName/ops': {
    summary: 'List operations of one R2 bucket',
    description: 'Newest first, at most 100 rows. `truncated` is true when older rows exist.',
    response: z.looseObject({ ops: z.array(OperationRecord), truncated: z.boolean() }),
  },
  'GET /api/v1/cells/:cellId/d1/databases/:databaseId/ops': {
    summary: 'List operations of one D1 database',
    description:
      'TIME_TRAVEL rows additionally carry their server-validated restore target as `payload`; ' +
      'EXECUTE and MIGRATIONS_APPLY payloads hold user SQL and stay server-side.',
    response: z.looseObject({
      truncated: z.boolean(),
      ops: z.array(
        z.looseObject({
          id: z.string(),
          seq: z.number().int(),
          databaseId: z.string().nullable(),
          workerId: z.string().nullable(),
          resourceKey: z.string().nullable(),
          kind: z.string(),
          status: z.string(),
          result: z.unknown(),
          error: z.string().nullable(),
          bookmark: z.string().nullable().optional(),
          expiresAt: timestamp,
          createdAt: z.string(),
          payload: z.looseObject({}).nullable().optional(),
        })
      ),
    }),
  },
  'GET /api/v1/cells/:cellId/d1/databases/:databaseId/migrations': {
    summary: 'List applied migrations of one D1 database',
    response: z.looseObject({
      migrations: z.array(
        z.looseObject({
          name: z.string(),
          opId: z.string().nullable(),
          appliedAt: z.string(),
        })
      ),
    }),
  },
  'GET /api/v1/cells/:cellId/d1/databases/:databaseId/migrations/status': {
    summary: 'Read the migration ledger of one D1 database',
    response: z.looseObject({
      applied: z.array(
        z.looseObject({
          name: z.string(),
          opId: z.string().nullable(),
          appliedAt: z.string(),
        })
      ),
      pending: z.array(D1OperationRecord),
      failed: z.array(D1OperationRecord),
    }),
  },
  'GET /api/v1/cells/:cellId/d1/databases/:databaseId/workers': {
    summary: 'List Workers binding one D1 database',
    response: z.looseObject({ workers: z.array(BoundWorker) }),
  },
  'GET /api/v1/cells/:cellId/d1/databases/:databaseId/promotions': {
    summary: 'List writer promotions of one D1 database',
    description: 'Newest first, at most 50 rows. `truncated` is true when older rows exist.',
    response: z.looseObject({
      writer: z.looseObject({
        epoch: z.number().int(),
        addr: z.string().nullable(),
        lsn: z.number().nullable(),
        updatedAt: timestamp,
      }),
      promotions: z.array(OperationRecord),
      truncated: z.boolean(),
    }),
  },
  'GET /api/v1/cells/:cellId/hyperdrive/:hyperdriveId/workers': {
    summary: 'List Workers binding one Hyperdrive',
    response: z.looseObject({ workers: z.array(BoundWorker) }),
  },
  'GET /api/v1/cells/:cellId/hyperdrive/:hyperdriveId/binding': {
    summary: 'Read the binding template and credential presence of one Hyperdrive',
    description:
      'The binding carries only a server-minted identity; credential material is write-only ' +
      'and reaches cells exclusively through the render-inputs channel.',
    response: z.looseObject({
      binding: z.looseObject({
        type: z.literal('HYPERDRIVE'),
        resourceId: z.string(),
      }),
      credentialConfigured: z.boolean(),
      credentialNote: z.string(),
    }),
  },
  'GET /api/v1/cells/:cellId/pg': {
    summary: 'List PostgreSQL tenants of a cell',
    query: teamQuery,
    response: z.looseObject({ pgTenants: z.array(PgTenant) }),
  },
  'GET /api/v1/cells/:cellId/pg/:pgId': {
    summary: 'Get one PostgreSQL tenant',
    response: z.looseObject({ pgTenant: PgTenant }),
  },
  'PUT /api/v1/cells/:cellId/pg/:pgId/credential': {
    summary: 'Set the PostgreSQL tenant credential token',
    description:
      'Write-only: the token is sealed with the plane secrets cipher and never returned; the response only reports `credentialConfigured: true`. Bumping the credential version makes the provider drop sessions on the old token.',
    body: pgCredentialInput,
    response: z.looseObject({ credentialConfigured: z.literal(true) }),
  },
  'GET /api/v1/cells/:cellId/pg/:pgId/binding': {
    summary: 'Read the binding template and credential presence of one PostgreSQL tenant',
    response: z.looseObject({
      binding: z.looseObject({
        type: z.literal('PG'),
        resourceId: z.string(),
      }),
      credentialConfigured: z.boolean(),
      credentialNote: z.string(),
    }),
  },
  'GET /api/v1/cells/:cellId/k2/streams': {
    summary: 'List K2 streams of a cell',
    query: teamQuery,
    response: z.looseObject({ streams: z.array(K2Stream) }),
  },
  'GET /api/v1/cells/:cellId/k2/streams/:streamId': {
    summary: 'Get one K2 stream',
    response: z.looseObject({ stream: K2Stream }),
  },
  'GET /api/v1/cells/:cellId/k2/streams/:streamId/binding': {
    summary: 'Read the binding template of one K2 stream',
    response: z.looseObject({
      binding: z.looseObject({
        type: z.literal('K2'),
        resourceId: z.string(),
        permissionRead: z.boolean(),
        permissionWrite: z.boolean(),
      }),
    }),
  },
  'POST /api/v1/cells/:cellId/k2/streams/:streamId/subscriptions': {
    summary: 'Create a K2 subscription',
    description:
      'Creates an independent read pointer on the stream at `earliest` or `latest`. Immutable after creation; re-creating with the same name and startAt returns the existing subscription, a different startAt is 409 OF_K2_CONFLICT. Runs as a cell op: normally completed inline, or 202 {opId, statusUrl} when the wait budget expires (append ?waitMs=0..10000 to control it).',
    body: createK2SubscriptionInput,
    status: 201,
    alsoStatus: [202],
    response: z.looseObject({ subscription: K2Subscription.nullable() }),
  },
  'GET /api/v1/cells/:cellId/k2/streams/:streamId/subscriptions': {
    summary: 'List K2 subscriptions of a stream',
    description:
      'Oldest first, executed on the cell as a K2_OP cell op (202 {opId, statusUrl} when the wait budget expires).',
    alsoStatus: [202],
    response: z.looseObject({ subscriptions: z.array(K2Subscription) }),
  },
  'GET /api/v1/cells/:cellId/k2/streams/:streamId/subscriptions/:subscriptionId': {
    summary: 'Get one K2 subscription',
    description:
      'Looks the subscription up in the cell-side list; unknown ids are 404 OF_K2_SUBSCRIPTION_NOT_FOUND.',
    alsoStatus: [202],
    response: z.looseObject({ subscription: K2Subscription }),
  },
  'DELETE /api/v1/cells/:cellId/k2/streams/:streamId/subscriptions/:subscriptionId': {
    summary: 'Delete a K2 subscription',
    description:
      'Deletes the subscription and its leases/delivery coverage on the cell. Unknown ids are 404 OF_K2_SUBSCRIPTION_NOT_FOUND.',
    alsoStatus: [202],
    response: z.looseObject({ deleted: z.boolean() }),
  },
  'POST /api/v1/cells/:cellId/k2/streams/:streamId/subscriptions/:subscriptionId/consume': {
    summary: 'Consume a leased K2 batch',
    description:
      'Leases up to maxRecords records to workerId for five minutes (at-least-once: nack/expiry redelivers). Re-consuming as the lease holder replays the same batch and refreshes the lease. An empty result is {batchId: null, leasedUntilMs: null, records: []}. Record content is base64, matching Cloudflare K2. Lease-slot exhaustion is 429 OF_K2_SLOTS_FULL.',
    body: consumeK2Input,
    alsoStatus: [202],
    response: K2Batch,
  },
  'POST /api/v1/cells/:cellId/k2/streams/:streamId/subscriptions/:subscriptionId/batches/:batchId/ack':
    {
      summary: 'Acknowledge a K2 batch',
      description:
        'Marks the batch processed and releases the lease. Idempotent: unknown or already-acked batches succeed.',
      body: batchK2Input,
      alsoStatus: [202],
      response: z.looseObject({ batchId: z.string(), acked: z.boolean() }),
    },
  'POST /api/v1/cells/:cellId/k2/streams/:streamId/subscriptions/:subscriptionId/batches/:batchId/nack':
    {
      summary: 'Release a K2 batch without acking',
      description:
        'Releases the lease immediately; the records are redelivered in the next batch with a new batch id.',
      body: batchK2Input,
      alsoStatus: [202],
      response: z.looseObject({ batchId: z.string(), released: z.boolean() }),
    },
  'POST /api/v1/cells/:cellId/k2/streams/:streamId/subscriptions/:subscriptionId/batches/:batchId/extend':
    {
      summary: 'Extend a K2 lease',
      description:
        'Sets the lease to expire five minutes from now (never shortens). The workerId must hold the lease, else 409 OF_K2_LEASE_LOST.',
      body: extendK2Input,
      alsoStatus: [202],
      response: z.looseObject({ leasedUntilMs: z.number().nullable() }),
    },
  'GET /api/v1/cells/:cellId/k2/streams/:streamId/config': {
    summary: 'Read K2 stream configuration',
    description: 'Returns {name, retentionSeconds} or null before the stream is configured.',
    alsoStatus: [202],
    response: z.looseObject({
      config: z.looseObject({ name: z.string(), retentionSeconds: z.number() }).nullable(),
    }),
  },
  'PUT /api/v1/cells/:cellId/k2/streams/:streamId/config': {
    summary: 'Set K2 stream retention',
    description: 'Sets the stream retention window (1 hour to 30 days) on the cell.',
    body: configureK2Input,
    alsoStatus: [202],
    response: z.looseObject({
      config: z.looseObject({ name: z.string(), retentionSeconds: z.number() }),
    }),
  },
  'GET /api/v1/cells/:cellId/vectorize/indexes': {
    summary: 'List Vectorize indexes of a cell',
    query: teamQuery,
    response: z.looseObject({ indexes: z.array(VectorizeIndex) }),
  },
  'GET /api/v1/cells/:cellId/vectorize/indexes/:indexId/binding': {
    summary: 'Read the binding template of one Vectorize index',
    response: z.looseObject({
      binding: z.looseObject({
        type: z.literal('VECTORIZE'),
        resourceId: z.string(),
        indexName: z.string(),
        dimensions: z.number(),
        metric: z.string(),
        permissionRead: z.boolean(),
        permissionWrite: z.boolean(),
      }),
    }),
  },
  'GET /api/v1/cells/:cellId/analytics/datasets': {
    summary: 'List declared Analytics Engine datasets of a team',
    description:
      'Datasets the team declares through `ANALYTICS_ENGINE` bindings on its active Worker ' +
      'versions in one cell, with the Workers that bind each dataset. Inactive versions and ' +
      'other teams are excluded; a declared dataset may hold no data yet.',
    response: z.looseObject({
      datasets: z.array(z.looseObject({ dataset: z.string(), workers: z.array(z.string()) })),
    }),
  },
  'GET /api/v1/cells/:cellId/analytics/ops': {
    summary: 'List Analytics Engine query operations of a cell',
    query: z.object({ teamId: teamQuery.shape.teamId }),
    description:
      '`teamId` filters to one team; at most 100 rows, newest first. `truncated` is true when older rows exist.',
    response: z.looseObject({ ops: z.array(OperationRecord), truncated: z.boolean() }),
  },
  'GET /api/v1/cells/:cellId/analytics/ops/:opId': {
    summary: 'Poll one Analytics Engine query operation',
    response: z.looseObject({ op: OperationRecord }),
  },
  'GET /api/v1/cells/:cellId/teams/:teamId/cache/purges': {
    summary: 'List cache purge operations of a team',
    query: z.object({
      workerName: z
        .string()
        .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
        .optional()
        .describe('Filter to purges targeting one worker.'),
    }),
    description:
      '`workerName` filters to purges targeting one Worker. `target` is the validated purge ' +
      'payload the operation was enqueued with. At most 20 rows; `truncated` is true when older rows exist.',
    response: z.looseObject({
      truncated: z.boolean(),
      purges: z.array(
        z.looseObject({
          id: z.string(),
          seq: z.number().int(),
          databaseId: z.string().nullable(),
          workerId: z.string().nullable(),
          resourceKey: z.string().nullable(),
          kind: z.string(),
          status: z.string(),
          result: z.unknown(),
          error: z.string().nullable(),
          expiresAt: timestamp,
          createdAt: z.string(),
          target: z.looseObject({}).nullable(),
        })
      ),
    }),
  },
  // -------------------------------------------------------- stats reads
  'GET /api/v1/cells/:cellId/d1/databases/:databaseId/stats': {
    summary: 'Read statistics of one D1 database',
    query: z.object({
      history: historyQuery,
      queryHistory: z
        .enum(['1h', '24h', '7d'])
        .optional()
        .describe('Presence switches the response to the query-metrics series of this period.'),
    }),
    description:
      'Size/table counts come from the data-plane snapshot (null with an explanatory note ' +
      'until the runtime reports), operation counts from the control-plane ledger. With ' +
      '`history` the response is the resource history series; with `queryHistory` (1h/24h/7d) ' +
      'the query-metrics series.',
    response: z.looseObject({
      databaseId: z.string().optional(),
      ops: z.number().optional(),
      pendingOps: z.number().optional(),
      failedOps: z.number().optional(),
      lastOpAt: z.string().nullable().optional(),
      pendingMigrations: z.number().optional(),
      sizeBytes: z.number().nullable().optional(),
      pageCount: z.number().nullable().optional(),
      pageSize: z.number().nullable().optional(),
      tableCount: z.number().nullable().optional(),
      tables: z.array(z.unknown()).nullable().optional(),
      indexCount: z.number().nullable().optional(),
      userVersion: z.number().nullable().optional(),
      queries24h: z.looseObject({}).nullable().optional(),
      sampledAt: z.string().nullable().optional(),
      note: z.string().optional(),
      windowMs: z.number().optional(),
      stepMs: z.number().optional(),
      source: z.string().optional(),
      sinceMs: z.number().optional(),
      untilMs: z.number().optional(),
      points: z.array(z.looseObject({})).optional(),
    }),
  },
  'GET /api/v1/cells/:cellId/r2/buckets/:bucketName/stats': {
    summary: 'Read statistics of one R2 bucket',
    query: z.object({
      history: historyQuery,
      refresh: z
        .string()
        .max(16)
        .optional()
        .describe(
          '`refresh=1` re-scans the object counts through a cell op instead of reading the last scan.'
        ),

      waitMs: z
        .string()
        .max(16)
        .optional()
        .describe('With `refresh`, wait up to this many milliseconds for the scan to finish.'),
    }),
    description:
      'Object/size counts come from a bounded on-demand scan (cached; `refresh=1` re-scans, ' +
      '`waitMs` waits for the scan operation). With `history` the response is the resource ' +
      'history series instead.',
    response: z.looseObject({
      bucketName: z.string().optional(),
      ops: z.number().optional(),
      pendingOps: z.number().optional(),
      failedOps: z.number().optional(),
      classAOps: z.number().optional(),
      classBOps: z.number().optional(),
      lastOpAt: z.string().nullable().optional(),
      objects: z.number().nullable().optional(),
      sizeBytes: z.number().nullable().optional(),
      truncated: z.boolean().nullable().optional(),
      sampledAt: z.string().nullable().optional(),
      stale: z.boolean().nullable().optional(),
      pending: z.boolean().optional(),
      error: z.string().nullable().optional(),
      note: z.string().optional(),
      windowMs: z.number().optional(),
      stepMs: z.number().optional(),
      points: z.array(z.looseObject({})).optional(),
    }),
  },
  'GET /api/v1/cells/:cellId/queues/:queueId/stats': {
    summary: 'Read statistics of one queue',
    query: z.object({ history: historyQuery }),
    description:
      'Backlog and delivery gauges come from the data-plane snapshot; producer/consumer Worker ' +
      'lists from ACTIVE version bindings. With `history` the response is the resource history series. ' +
      'Gauges ride the periodic cell report: `sampledAt` is the snapshot time, `sampleIntervalMs` the ' +
      'observed report cadence, and `nextExpectedSampleAt` when the next snapshot is due.',
    response: z.looseObject({
      queueId: z.string().optional(),
      deliveryDelaySeconds: z.number().nullable().optional(),
      messageRetentionMs: z.number().nullable().optional(),
      consumers: z.number().optional(),
      producers: z.number().optional(),
      consumerWorkers: z
        .array(
          z.looseObject({
            workerId: z.string(),
            teamId: z.string(),
            name: z.string(),
            maxBatchSize: z.number().nullable().optional(),
            maxBatchTimeoutMs: z.number().nullable().optional(),
            maxRetries: z.number().nullable().optional(),
            retryDelaySeconds: z.number().nullable().optional(),
            maxConcurrency: z.number().nullable().optional(),
            deadLetterQueueId: z.string().nullable().optional(),
          })
        )
        .optional(),
      producerWorkers: z
        .array(
          z.looseObject({
            workerId: z.string(),
            teamId: z.string(),
            name: z.string(),
            bindings: z.array(z.string()),
          })
        )
        .optional(),
      backlog: z.number().nullable().optional(),
      backlogBytes: z.number().nullable().optional(),
      visible: z.number().nullable().optional(),
      inFlight: z.number().nullable().optional(),
      delayed: z.number().nullable().optional(),
      oldestMessageAgeMs: z.number().nullable().optional(),
      deadLetterDepth: z.number().nullable().optional(),
      delivered: z.number().nullable().optional(),
      sampledAt: z.string().nullable().optional(),
      sampleIntervalMs: z.number().nullable().optional(),
      nextExpectedSampleAt: z.string().nullable().optional(),
      noteCode: z.enum(['queue_data_plane', 'not_reported']).optional(),
      note: z.string().optional(),
      windowMs: z.number().optional(),
      stepMs: z.number().optional(),
      points: z.array(z.looseObject({})).optional(),
    }),
  },
  [`GET ${W}/workflows/:workflowName/stats`]: {
    summary: 'Read statistics of one workflow',
    query: z.object({ history: historyQuery }),
    description:
      'Instance storage and engine states come from the class directory snapshot (null with ' +
      'an explanatory note until reported). With `history` the response is the resource history series.',
    response: z.looseObject({
      workflow: z.string().optional(),
      className: z.string().optional(),
      ops: z.number().optional(),
      pendingOps: z.number().optional(),
      failedOps: z.number().optional(),
      instances: z.number().nullable().optional(),
      storageBytes: z.number().nullable().optional(),
      truncated: z.boolean().nullable().optional(),
      sampledAt: z.string().nullable().optional(),
      runningInstances: z.number().nullable().optional(),
      waitingInstances: z.number().nullable().optional(),
      completedInstances: z.number().nullable().optional(),
      erroredInstances: z.number().nullable().optional(),
      note: z.string().optional(),
      windowMs: z.number().optional(),
      stepMs: z.number().optional(),
      points: z.array(z.looseObject({})).optional(),
    }),
  },
  'GET /api/v1/cells/:cellId/durable-objects/:className/stats': {
    summary: 'Read statistics of one durable-object class',
    query: z.object({ history: historyQuery, workerId: workerIdQuery }),
    description:
      'Instance/storage gauges come from the data-plane snapshot. `workerId` narrows to one ' +
      'declaring Worker; with `history` the response is the resource history series.',
    response: z.looseObject({
      className: z.string().optional(),
      workers: z.number().optional(),
      bindings: z.number().optional(),
      declarations: z
        .array(z.looseObject({ workerId: z.string(), active: z.boolean() }))
        .optional(),
      bindingRefs: z
        .array(
          z.looseObject({
            workerId: z.string(),
            name: z.string(),
            classWorkerId: z.string(),
          })
        )
        .optional(),
      instances: z.number().nullable().optional(),
      activeInstances: z.number().nullable().optional(),
      storageBytes: z.number().nullable().optional(),
      truncated: z.boolean().optional(),
      sampledAt: z.string().nullable().optional(),
      note: z.string().optional(),
      windowMs: z.number().optional(),
      stepMs: z.number().optional(),
      points: z.array(z.looseObject({})).optional(),
    }),
  },
  'GET /api/v1/cells/:cellId/durable-objects/:className/instances': {
    summary: 'List instances of one durable-object class',
    query: z.object({ workerId: workerIdQuery }),
    description:
      'Instance ids are the class-dir sqlite stems the runtime reported; before the first ' +
      'snapshot the list is empty and the note says so.',
    response: z.looseObject({
      className: z.string(),
      instances: z.array(
        z.looseObject({ id: z.string(), bytes: z.number(), workerId: z.string() })
      ),
      total: z.number(),
      storageBytes: z.number(),
      truncated: z.boolean(),
      sampledAt: z.string().nullable(),
      waiting: z.boolean(),
      note: z.string(),
    }),
  },
  // --------------------------------------------------------- usage reads
  'GET /api/v1/cells/:cellId/usage': {
    summary: 'Read metered usage totals of a cell over a window',
    query: z.object({ teamId: teamQuery.shape.teamId, windowMs: windowMsQuery }),
    description:
      'Per-minute meter rollups summed over `windowMs` (default 24h, capped at 30d); ' +
      '`teamId` filters to one team.',
    response: z.looseObject({
      windowMs: z.number(),
      batches: z.number(),
      entries: z.number(),
      oldestWindow: z.string().nullable(),
      newestWindow: z.string().nullable(),
      workers: z.array(
        z.looseObject({
          workerId: z.string(),
          requests: z.string(),
          errors: z.string(),
          requestBytes: z.string(),
          responseBytes: z.string(),
          cronInvocations: z.string(),
          subrequests: z.record(z.string(), z.string()),
        })
      ),
    }),
  },
  'GET /api/v1/teams/:teamId/usage': {
    summary: 'Read metered usage and quota status of a team for one UTC month',
    query: z.object({
      month: z
        .string()
        .regex(/^[1-9][0-9]{3}-(0[1-9]|1[0-2])$/)
        .optional()
        .describe(
          'UTC month in YYYY-MM; must not be in the future. Defaults to the current month.'
        ),
    }),
    description:
      '`month` selects a current or past UTC month (YYYY-MM). Usage counts come from the ' +
      'per-minute meter rollups and tenant CPU samples; `status` compares the running total ' +
      'against the team quota and is null for past months or missing limits.',
    response: z.looseObject({
      teamId: z.string(),
      month: z.string(),
      start: z.string(),
      end: z.string(),
      asOf: z.string(),
      requests: z.looseObject({
        used: z.string().nullable(),
        limit: z.string().nullable(),
        status: z.enum(['over', 'at_limit', 'near', 'below']).nullable(),
        firstSample: z.string().nullable(),
        lastSample: z.string().nullable(),
      }),
      cpuMs: z.looseObject({
        used: z.string().nullable(),
        limit: z.string().nullable(),
        status: z.enum(['over', 'at_limit', 'near', 'below']).nullable(),
        firstSample: z.string().nullable(),
        lastSample: z.string().nullable(),
      }),
      currentWorkers: z.looseObject({
        used: z.number().nullable(),
        limit: z.string().nullable(),
        status: z.enum(['over', 'at_limit', 'near', 'below']).nullable(),
      }),
      workers: z.array(
        z.looseObject({
          cellId: z.string(),
          workerId: z.string(),
          requests: z.string(),
          errors: z.string(),
          responseBytes: z.string(),
          cronInvocations: z.string(),
        })
      ),
      subrequests: z.record(z.string(), z.string()),
    }),
  },
}
