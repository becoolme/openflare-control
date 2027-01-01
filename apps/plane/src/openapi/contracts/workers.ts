import { assetDigest, assetManifestDocument } from '../../admin/assets.js'
import {
  cellEndpointsInput,
  cellStatusInput,
  cellUpgradeInput,
  createCellInput,
  declareCellLostInput,
} from '../../admin/cells.js'
import { cloudflareDnsStatus } from '../../admin/cloudflareDns.js'
import {
  addHostnameInput,
  defaultHostnameInput,
  workerEnvBatchInput,
  workerEnvValueInput,
} from '../../admin/config.js'
import { workerEnvironmentInput } from '../../admin/environments.js'
import { logQuery } from '../../admin/logs.js'
import { activateVersionInput } from '../../admin/workerTrafficSplit.js'
import {
  createWorkerTcpRouteInput,
  updateWorkerTcpRouteInput,
} from '../../admin/workerTcpRoutes.js'
import { cellOpsInput } from '../../admin/ops.js'
import {
  createEnvironmentInput,
  createProjectInput,
  patchEnvironmentInput,
  patchProjectInput,
} from '../../admin/projects.js'
import { publishCellInput } from '../../admin/publications.js'
import { analyticsQueryInput } from '../../admin/services/analytics.js'
import { versionPreviewCreateInput, versionPreviewListQuery } from '../../admin/versionPreviews.js'
import {
  createWorkerInput,
  patchWorkerInput,
  workerLabelsPatchInput,
  workerListQuery,
} from '../../admin/workerLifecycleRoutes.js'
import {
  deployBody,
  templateDeploymentBody,
  versionBody,
  workerJsonVarsInput,
} from '../../admin/workers.js'
import { createWorkerApiTokenInput } from '../../admin/workerTokens.js'
import { workerMoveInput, workerTransferabilityQuery } from '../../admin/workerMoves.js'
import { doFailoverInput } from '../../admin/doFailover.js'
import { deploySourceInput } from '../../admin/workerVersionSchemas.js'
import { LogPage, MetricsAggregate, OperationRecord, VersionPreview } from '../resourceSchemas.js'
import {
  DeploymentStatePointer,
  Environment,
  Project,
  TlsCheckResult,
  Worker,
  WorkerApiToken,
  WorkerHostname,
  WorkerVersion,
  WorkerVersionState,
} from '../schemas.js'
import { named, revision, timestamp } from '../schemaSupport.js'
import {
  DoFailover,
  WorkerMove,
  WorkerMoveDryRun,
  WorkerTransferabilityReport,
} from '../workerMoveSchemas.js'
import {
  cellAsyncOp,
  deleted,
  deletedWithRevision,
  OperationContract,
  P,
  statusUrl,
  teamQuery,
  W,
  windowMsQuery,
  workerIdQuery,
} from './shared.js'
import { z } from 'zod'

const WorkerTcpRoute = named(
  'WorkerTcpRoute',
  z.looseObject({
    port: z.number().int().describe('Public TCP port on the cell node.'),
    hostname: z
      .string()
      .nullable()
      .describe('Display label only; the listener does no TLS termination and no SNI routing.'),
    allowCidrs: z.array(z.string()),
    protocol: z.literal('tcp'),
    createdBy: z.string().nullable(),
    createdAt: timestamp,
    updatedAt: timestamp,
  }),
  'Inbound raw TCP route: connections to the port reach the Worker connect() handler (no edge TLS, no UDP).'
)

export const workersContracts: Record<string, OperationContract> = {
  // ------------------------------------------------- projects/environments
  [`GET ${P}`]: {
    summary: 'List projects',
    response: z.looseObject({ projects: z.array(Project) }),
  },
  [`POST ${P}`]: {
    summary: 'Create a project',
    body: createProjectInput,
    status: 201,
    response: z.looseObject({ project: Project }),
  },
  [`GET ${P}/:project`]: {
    summary: 'Get a project',
    response: z.looseObject({ project: Project }),
  },
  [`PATCH ${P}/:project`]: {
    summary: 'Rename a project',
    body: patchProjectInput,
    response: z.looseObject({ project: Project }),
  },
  [`DELETE ${P}/:project`]: {
    summary: 'Delete a project',
    response: deleted,
  },
  [`GET ${P}/:project/environments`]: {
    summary: 'List environments',
    response: z.looseObject({ environments: z.array(Environment) }),
  },
  [`POST ${P}/:project/environments`]: {
    summary: 'Create an environment',
    body: createEnvironmentInput,
    status: 201,
    response: z.looseObject({ environment: Environment }),
  },
  [`GET ${P}/:project/environments/:env`]: {
    summary: 'Get an environment',
    response: z.looseObject({ environment: Environment }),
  },
  [`PATCH ${P}/:project/environments/:env`]: {
    summary: 'Update an environment',
    body: patchEnvironmentInput,
    response: z.looseObject({ environment: Environment }),
  },
  [`DELETE ${P}/:project/environments/:env`]: {
    summary: 'Delete an environment',
    response: deleted,
  },
  // -------------------------------------------------------------- workers
  'GET /api/v1/cells/:cellId/workers': {
    summary: 'List workers in a cell',
    description:
      'Each repeated `label=key=value` query narrows the list to Workers carrying that label; filters combine with AND.',
    query: workerListQuery,
    response: z.looseObject({ workers: z.array(Worker) }),
  },
  'POST /api/v1/cells/:cellId/workers': {
    summary: 'Create a worker',
    description:
      'Unlike other Worker operations, the team is supplied in the request body as `teamId`. With a `creationKey`, a retried request returns 200 and `resumed: true` instead of 201. ' +
      'When `template` is used, the returned Worker has status `PENDING_TEMPLATE` and `pendingTemplate.deploy` is the exact template-deployment call required to finish creation. ' +
      'The team `workersMax` quota is enforced; a create that would exceed it returns 409 `OF_TEAM_QUOTA_WORKERS`.',
    body: createWorkerInput,
    status: 201,
    alsoStatus: [200],
    response: z.looseObject({
      worker: Worker,
      resumed: z.boolean().optional(),
      gitDeploymentId: z.string().nullish(),
    }),
  },
  [`GET ${W}`]: {
    summary: 'Get a worker with its versions and configuration',
    description:
      'Every version row carries the immutable `rowId` UUID, the user-visible `versionId`, and `isActive` when that row is currently serving. The embedded version list is capped at 50 newest rows (plus the active version when outside that window); `versionsTruncated` is true when the cap hid rows. `varsRevision` changes when a direct text-variable write or a version activation changes the worker-visible variable state; secret writes do not change it.',
    response: z.looseObject({
      worker: Worker,
      versions: z.array(WorkerVersionState),
      versionsTruncated: z.boolean(),
      vars: z.array(z.looseObject({ key: z.string(), value: z.string() })),
      varsRevision: z.number().int().nonnegative(),
      secretKeys: z.array(z.string()),
      defaultHostname: z.string().nullable(),
      bindings: z.array(z.looseObject({})),
      hostnames: z.array(WorkerHostname),
    }),
  },
  [`GET ${W}/bindings/sizes`]: {
    summary: "Get current storage sizes for a worker's bound resources",
    description:
      'Read-only observations for the active (or newest) version: D1/DO/workflow sizes come from the cell resource snapshot and R2 sizes from the latest completed bounded `R2_STATS` op. Bindings without a known size are omitted.',
    response: z.looseObject({
      versionId: z.string().nullable(),
      sizes: z.record(
        z.string(),
        z.looseObject({ bytes: z.number().int().nonnegative(), sampledAt: z.string().nullable() })
      ),
    }),
  },
  [`PATCH ${W}`]: {
    summary: 'Update worker settings',
    body: patchWorkerInput,
    response: z.looseObject({ worker: Worker, revision }),
  },
  'PATCH /api/v1/workers/:workerId/labels': {
    summary: 'Update operator-defined Worker labels',
    description:
      'Applies `set` and `remove` idempotently to the Worker identified by `workerId` (`team:name`). ' +
      'Keys use Kubernetes-style names with an optional `prefix/`; the `openflare.app/` prefix is reserved for the system. ' +
      'A Worker has at most 32 labels, keys and values are at most 63 characters, and invalid keys or values return 400 naming the offending key. ' +
      'Labels are plane-only metadata: they are not published to cells and do not change routing.',
    body: workerLabelsPatchInput,
    response: z.looseObject({ worker: Worker, labels: z.record(z.string(), z.string()) }),
  },
  [`DELETE ${W}`]: {
    summary: 'Delete a worker',
    response: deletedWithRevision,
  },
  [`GET ${W}/transferability`]: {
    summary: 'Report whether a Worker can move to another cell',
    description:
      'Computes blockers from the active version (every traffic split member) and the optional target cell. ' +
      'Without `target`, returns only target-independent blockers. Target blockers are `TARGET_NOT_ACTIVE`, ' +
      '`TARGET_VERSION_SKEW` (using the same version-skew placement decision as Worker creation), ' +
      '`TARGET_CAPABILITY_MISSING` (using the same capability requirements as version creation) and `NAME_TAKEN`. ' +
      'Cell-local resource bindings block with codes such as `KV_CELL_LOCAL`, `D1_CELL_LOCAL`, `R2_CELL_LOCAL`, ' +
      '`QUEUE_CELL_LOCAL`, `DO_CELL_LOCAL`, `CONTAINER_CELL_LOCAL`, `VOLUME_CELL_LOCAL`, `SERVICE_CELL_LOCAL`, ' +
      '`WORKFLOW_CELL_LOCAL`, `PG_CELL_LOCAL`, `HYPERDRIVE_CELL_LOCAL`, `VECTORIZE_CELL_LOCAL`, ' +
      '`ANALYTICS_ENGINE_CELL_LOCAL` and `K2_CELL_LOCAL`; unknown bindings fail closed with ' +
      '`UNKNOWN_BINDING_CELL_LOCAL`. Requires `workers:read`.',
    query: workerTransferabilityQuery,
    response: WorkerTransferabilityReport,
  },
  [`POST ${W}/move`]: {
    summary: 'Move a stateless Worker to another cell with make-before-break cutover',
    description:
      'Runs the transferability check in the same transaction that creates the move and publishes the target ' +
      'desired state. Any blocker answers 409 `OF_WORKER_MOVE_BLOCKED` with a `blockers` array in the error ' +
      'envelope. `dryRun: true` returns the report and planned publications without writing anything (and still ' +
      'answers 409 when blocked). The move is idempotent through `Idempotency-Key` or body `moveId`; retrying ' +
      'the same id with the same source/worker/target returns the existing move, while reuse with different ' +
      'inputs answers 409 `OF_WORKER_MOVE_IDEMPOTENCY_CONFLICT`. During overlap the target runs the Worker with ' +
      'cron triggers suppressed; routing stays on the source until the target acknowledges the publication as ' +
      '`APPLIED`. Cutover then moves placement/routing, republishes target cron triggers, and publishes source ' +
      'removal. A target rejection, expiry, or later target version-skew failure ends `FAILED` without moving ' +
      'routing and publishes a target cleanup revision. The old cell path answers ' +
      '404 after cutover; poll `GET /api/v1/worker-moves/{moveId}`. Requires `workers:write` for the Worker ' +
      'resource scope.',
    body: workerMoveInput,
    response: z.union([WorkerMove, WorkerMoveDryRun]),
  },
  'GET /api/v1/worker-moves/:moveId': {
    summary: 'Get one Worker move status',
    description:
      'Reports `PENDING` → `TARGET_APPLIED` → `DONE`, or `FAILED` with a reason. Reconciling on read advances ' +
      'the move when the target publication is already applied or terminal. Requires `workers:read`.',
    response: WorkerMove,
  },
  [`POST ${W}/do-failover`]: {
    summary: 'Fail a Worker with Durable Object classes over from a LOST cell',
    description:
      'The path cell must be `LOST` (409 `OF_DO_FAILOVER_SOURCE_NOT_LOST`) and the target `ACTIVE`. Both cells ' +
      'must report the same non-null `doPlacementStore.fingerprint` (409 `OF_DO_PLACEMENT_STORE_MISMATCH`, ' +
      'refused before a run starts) and the target must report the `doFailoverFence` capability. A Worker ' +
      'without Durable Object classes answers 409 `OF_DO_FAILOVER_NOT_NEEDED`; use the move endpoint instead. ' +
      "Every other move blocker is checked first and answers 409 `OF_WORKER_MOVE_BLOCKED`; the Worker's own " +
      'classes and bindings to them do not block, while classes transferred from or to another Worker and ' +
      "bindings to another Worker's class still do. Publishing needs the plane signing key (503 " +
      '`OF_WORKER_MOVE_SIGNING_UNAVAILABLE`). The run starts an ordinary Worker move at once (`MOVING`): once the ' +
      "lost cell's placement leases expire the target takes every class over, applies its publication and the " +
      'run ends `DONE`. If the target applies it only partially (a lease is still renewed, for example by a ' +
      'partitioned lost cell), the run sends one `DO_FAILOVER_FENCE` op per class to the target (`FENCING`), ' +
      'which stops the lost cell renewing and reserves the next epoch for the target; the run then ends with ' +
      'the move. Fencing is evidence-based: only a `PARTIAL` acknowledgement of the signed publication whose ' +
      '`cause` is this move, reporting `launch-failed`/`do-placement-unavailable` for the moved Worker (or ' +
      "unattributed when it is the tenant's only Durable-Object Worker), can start it, and only while the " +
      'source remains in the same loss generation the run captured; reconciliation withdraws the move and ' +
      'fails a stale run. A fence the target refuses or never runs ' +
      'fails the move and ends the run `FAILED` with `failedClass` and a reason, and the Worker stays on the ' +
      'lost cell. Readmitting the source atomically withdraws the move and expires undelivered fences; while a ' +
      'delivered fence may still execute the transition is refused with 409 `OF_CELL_DO_FAILOVER_FENCE_ACTIVE`. ' +
      'Idempotent through `Idempotency-Key` or body `failoverId`; reuse with different inputs ' +
      'answers 409 `OF_DO_FAILOVER_IDEMPOTENCY_CONFLICT`. One run per Worker may be active ' +
      '(409 `OF_DO_FAILOVER_ACTIVE`). Requires `workers:write`.',
    body: doFailoverInput,
    response: DoFailover,
  },
  'GET /api/v1/do-failovers/:failoverId': {
    summary: 'Get one Durable Object failover status',
    description:
      'Reports `MOVING` (→ `FENCING`) → `DONE`, or `FAILED` with a reason, plus the status of every fence. ' +
      'Reconciling on read advances the run and its move. Requires `workers:read`.',
    response: DoFailover,
  },
  [`PUT ${W}/environment`]: {
    summary: 'Assign a Worker to a project environment',
    description:
      'Moves the Worker under a project/environment pair used by projects, previews and container grouping. The assignment is catalog-only and does not publish a cell revision.',
    body: workerEnvironmentInput,
    response: z.looseObject({
      project: z.string(),
      environment: z.string(),
    }),
  },
  [`DELETE ${W}/environment`]: {
    summary: 'Remove a Worker from its project environment',
    response: z.looseObject({ removed: z.literal(true) }),
  },
  [`POST ${W}/api-tokens`]: {
    summary: 'Create a per-worker API token',
    description:
      'Master administrator access only. The plaintext token is returned once; the stored record exposes only metadata, never the token hash.',
    body: createWorkerApiTokenInput,
    status: 201,
    response: z.looseObject({ token: z.string(), record: WorkerApiToken }),
  },
  [`DELETE ${W}/api-tokens/:tokenId`]: {
    summary: 'Revoke a per-worker API token',
    description:
      'Revocation is immediate for control-plane authentication; in-flight deployment transactions re-check the stored grant before committing.',
    response: z.looseObject({ record: WorkerApiToken }),
  },
  [`GET ${W}/versions`]: {
    summary: 'List worker versions',
    description:
      'Every row carries the immutable `rowId` UUID, the user-visible `versionId`, and `isActive` when that row is currently serving. The list is capped at the 100 newest versions (plus the active version when it falls outside that window); `truncated` is true when the cap hid older versions.',
    response: z.looseObject({ versions: z.array(WorkerVersionState), truncated: z.boolean() }),
  },
  [`POST ${W}/versions`]: {
    summary: 'Create a version from an uploaded bundle',
    description:
      'Idempotent on `versionId`: an existing identical version returns 200. `keepVars` makes activation keep remote-only text variables while same-name deploy values win; remote JSON variables not named in the deploy are carried into the new version at creation. `expectedVarsRevision` is an optimistic-concurrency check against the worker detail `varsRevision` and fails with 409 `OF_WORKER_VARS_REVISION_CONFLICT` when stale; for `keepVars: false` versions it is also enforced when the version is activated.',
    body: versionBody,
    status: 201,
    alsoStatus: [200],
    response: z.looseObject({ version: WorkerVersion, created: z.boolean() }),
  },
  [`POST ${W}/deploy`]: {
    summary: 'Create and (by default) activate a version',
    description:
      'Creates the version and activates it by default. `keepVars` keeps remote-only text variables at activation while same-name deploy values win; remote JSON variables not named in the deploy are carried into the new version at creation. `expectedVarsRevision` is checked before version creation and returns 409 `OF_WORKER_VARS_REVISION_CONFLICT` when stale.',
    body: deployBody,
    status: 201,
    alsoStatus: [200],
    response: z.looseObject({
      version: WorkerVersion,
      created: z.boolean(),
      activated: z.boolean(),
      revision,
      deploymentState: DeploymentStatePointer.optional().describe(
        'Present when the deploy activated a version and published that cell revision.'
      ),
    }),
  },
  [`POST ${W}/deploy-source`]: {
    summary: 'Deploy raw module sources',
    description:
      'Builds the canonical bundle server-side from `modules`, then runs the same create/activate/publish ' +
      'pipeline as `deploy`. Omitted configuration fields inherit from the `baseVersionId` version when one ' +
      'is given; `baseVersionId` may be the `versionId` or its immutable `rowId` UUID. `jsonVars` (non-string JSON values only, validated by the handler) requires `baseVersionId` ' +
      'and cannot be combined with `vars`. `keepVars` and `expectedVarsRevision` have the same merge and optimistic-concurrency semantics as `deploy`. Member and worker-token ' +
      'callers must send `baseVersionId` and may only send source fields (`mainModule`, `modules`, ' +
      '`sourceMap`, `changeNote`, `activate`, `publish`); their `version` object carries only the new `versionId`. ' +
      'When `deploymentState` is present, poll its `path` to learn when the managed hostname has converged.',
    body: deploySourceInput,
    status: 201,
    alsoStatus: [200],
    response: z.looseObject({
      version: z.union([WorkerVersion, z.looseObject({ versionId: z.string() })]),
      created: z.boolean(),
      activated: z.boolean(),
      revision,
      deploymentState: DeploymentStatePointer.optional().describe(
        'Present when the deploy activated a version and published that cell revision.'
      ),
      bundleDigest: z.string(),
    }),
  },
  [`POST ${W}/template-deployment`]: {
    summary: 'Deploy a Worker created from a template',
    description:
      'Deploys the stored template plan for `attemptId`. Replaying the same attempt returns the stored ' +
      'receipt (`versionId` and `revision`) with 200 instead of deploying twice. Poll `deploymentState.path` ' +
      'until `readiness.hostnameReady` is true and `readiness.versionId` matches the returned version before expecting the managed hostname to answer.',
    body: templateDeploymentBody,
    status: 201,
    alsoStatus: [200],
    response: z.looseObject({
      versionId: z.string(),
      revision: z.number().int(),
      deploymentState: DeploymentStatePointer,
    }),
  },
  [`POST ${W}/assets/objects`]: {
    summary: 'Upload one static-asset object for a Worker',
    description:
      'Raw object bytes; the plane hashes them, stores them under the team quota and answers with the ' +
      'digest and byte count. Objects are team-scoped; the Worker only attributes the upload.',
    rawBody: {
      contentType: 'application/octet-stream',
      description: 'Raw asset object bytes (max 8 MiB), addressed by their SHA-256 digest',
    },
    status: 201,
    response: z.looseObject({ digest: assetDigest, bytes: z.number().int().nonnegative() }),
  },
  [`POST ${W}/assets/manifests`]: {
    summary: 'Upload a static-asset manifest for a Worker',
    description:
      'Raw manifest JSON bytes validated against the asset manifest schema (schemaVersion 1, file list ' +
      'with path/sha256/size/mime). Every referenced object must already be uploaded with the declared size.',
    rawBody: {
      contentType: 'application/octet-stream',
      description: 'Raw asset manifest JSON bytes (max 1 MiB)',
    },
    status: 201,
    response: z.looseObject({ digest: assetDigest, files: z.number().int().nonnegative() }),
  },
  [`PUT /api/v1/cells/:cellId/teams/:teamId/assets/objects/:digest`]: {
    summary: 'Upload one static-asset object by digest',
    description:
      'Raw object bytes stored under the digest named in the path; a digest mismatch is rejected. ' +
      'The team must have a Worker on the cell, which attributes the upload.',
    rawBody: {
      contentType: 'application/octet-stream',
      description: 'Raw asset object bytes (max 8 MiB); SHA-256 must equal the path digest',
    },
    status: 201,
    response: z.looseObject({ digest: assetDigest, bytes: z.number().int().nonnegative() }),
  },
  [`PUT /api/v1/cells/:cellId/teams/:teamId/assets/manifests/:digest`]: {
    summary: 'Upload a static-asset manifest by digest',
    description:
      'Raw manifest JSON bytes stored under the digest named in the path; a digest mismatch is rejected. ' +
      'Every referenced object must already be uploaded with the declared size.',
    rawBody: {
      contentType: 'application/octet-stream',
      description: 'Raw asset manifest JSON bytes (max 1 MiB); SHA-256 must equal the path digest',
    },
    status: 201,
    response: z.looseObject({ digest: assetDigest, files: z.number().int().nonnegative() }),
  },
  [`POST ${W}/versions/:versionId/activate`]: {
    summary: 'Activate (roll back to) an existing version, optionally as a weighted traffic split',
    description:
      'The path identifier may be the `versionId` (for example v-...) or the immutable `rowId` UUID. The response always returns the canonical versionId. ' +
      'An empty body activates the version at 100% of traffic — also the rollback operation, since it always clears any weighted split in the same transaction. ' +
      'A `versions` body creates a gradual deployment: every entry needs a `versionId` and an integer `percentage`, the percentages must total exactly 100, ' +
      'and the path version must be a member. In this iteration every member must share one runtime configuration (bindings, vars, crons, quotas); ' +
      'publication requires cells reporting the `versionTrafficSplits` capability. ' +
      'The request waits up to a bounded window for the cell controller to acknowledge the publication. ' +
      '200 means every pod loaded the publication with no tenant failure targeting this Worker; failures of other Workers leave `ackStatus` at `PARTIAL`. ' +
      '202 means the wait expired before the verdict: `activated` is false and `publication` carries the current ACK state; poll `deploymentState.path`. ' +
      '409 `OF_ACTIVATION_REJECTED` means the cell rejected the publication or reported a tenant failure targeting this Worker, with the reason in the error message. ' +
      '409 `OF_WORKER_VARS_REVISION_CONFLICT` means the worker variables changed after a `keepVars: false` version recorded its creation-time `expectedVarsRevision`; nothing was activated or overwritten.',
    body: activateVersionInput,
    bodyOptional: true,
    alsoStatus: [202],
    response: z.looseObject({
      workerId: z.string(),
      versionId: z.string(),
      trafficSplit: z
        .array(
          z.object({
            versionId: z.string(),
            percentage: z.number().int().min(1).max(100),
          })
        )
        .nullable()
        .describe(
          'The weighted versions now sharing traffic, or null in the single-version model.'
        ),
      activated: z
        .boolean()
        .describe(
          'True only when the cell confirmed that every pod loaded the publication without a failure targeting this Worker.'
        ),
      revision,
      publication: z
        .looseObject({
          revision: z.number().int(),
          ackStatus: z.string(),
          ackReason: z.string().nullable(),
          ackTenantFailures: z.array(
            z.looseObject({
              tenant: z.string(),
              code: z.string(),
              detail: z.string().nullable(),
            })
          ),
        })
        .optional()
        .describe('Current ACK state of the activation publication when a revision was published.'),
      deploymentState: DeploymentStatePointer.optional().describe(
        'Present when activation published that cell revision.'
      ),
    }),
  },
  // -------------------------------------------------- saved-version previews
  [`GET ${W}/version-previews`]: {
    summary: 'List saved-version previews',
    query: versionPreviewListQuery,
    response: z.looseObject({ previews: z.array(VersionPreview) }),
  },
  [`GET ${W}/version-previews/:previewId`]: {
    summary: 'Get a saved-version preview',
    response: z.looseObject({ preview: VersionPreview }),
  },
  [`POST ${W}/version-previews/:previewId/link`]: {
    summary: 'Get a shareable saved-version preview link',
    description: 'For `TOKEN` previews the link carries the preview access token.',
    response: z.looseObject({ preview: VersionPreview, accessUrl: z.string().nullable() }),
  },
  [`DELETE ${W}/version-previews/:previewId`]: {
    summary: 'Tear down a saved-version preview',
    response: z.looseObject({ preview: VersionPreview.nullable() }),
  },
  [`POST ${W}/versions/:versionId/preview`]: {
    summary: 'Create a preview of a saved Worker version',
    description:
      'The path identifier may be the `versionId` or the immutable `rowId` UUID. An existing live preview of the same version is returned with 200. ' +
      'The preview Worker never changes production traffic; its URL is token-gated by default and expires after `ttlSeconds` (default 24 hours, maximum 30 days). ' +
      '`accessMode: PUBLIC` makes the URL unauthenticated while the preview runs with copied production secrets and shared bindings, so it is refused unless the request also sends `confirmProductionExposure: true`.',
    body: versionPreviewCreateInput,
    status: 201,
    response: z.looseObject({ preview: VersionPreview }),
  },
  // -------------------------------------------------------- vars/secrets
  [`GET ${W}/vars`]: {
    summary: 'List plain-text variables',
    response: z.looseObject({
      vars: z.array(z.looseObject({ key: z.string(), value: z.string() })),
    }),
  },
  [`PUT ${W}/vars`]: {
    summary: 'Set plain-text variables in batch',
    description:
      'Applies every entry in one transaction with a single publication (one revision), or none when any entry is invalid or conflicts. Entries upsert by key; duplicate keys are rejected.',
    body: workerEnvBatchInput,
    response: z.looseObject({ keys: z.array(z.string()), revision }),
  },
  [`PUT ${W}/vars/:key`]: {
    summary: 'Set a plain-text variable',
    body: workerEnvValueInput,
    response: z.looseObject({ key: z.string(), value: z.string(), revision }),
  },
  [`DELETE ${W}/vars/:key`]: {
    summary: 'Delete a variable',
    response: deletedWithRevision,
  },
  [`GET ${W}/secrets`]: {
    summary: 'List secret names',
    description: 'Secret values are write-only and never returned.',
    response: z.looseObject({ keys: z.array(z.string()) }),
  },
  [`PUT ${W}/secrets`]: {
    summary: 'Set secrets in batch',
    description:
      'Applies every entry in one transaction with a single publication (one revision), or none when any entry is invalid or conflicts. Entries upsert by key; duplicate keys are rejected. Secret values are write-only and never returned.',
    body: workerEnvBatchInput,
    response: z.looseObject({ keys: z.array(z.string()), revision }),
  },
  [`PUT ${W}/secrets/:key`]: {
    summary: 'Set a secret',
    body: workerEnvValueInput,
    response: z.looseObject({ key: z.string(), revision }),
  },
  [`DELETE ${W}/secrets/:key`]: {
    summary: 'Delete a secret',
    response: deletedWithRevision,
  },
  [`POST ${W}/json-vars`]: {
    summary: 'Create a Worker version with new JSON variables',
    description:
      'Copies the active version configuration and bundle reference, snapshots the live text vars into the new version, and stores `jsonVars` (non-string JSON values only) alongside them. `baseVersionId` must still be the active version (409 when it changed, when a JSON variable collides with a text variable, or when the Worker is not active and activation is requested). Returns 201 when a version was created, 200 when the resulting version already existed.',
    body: workerJsonVarsInput,
    status: 201,
    alsoStatus: [200],
    response: z.looseObject({
      versionId: z.string(),
      activated: z.boolean(),
      revision,
    }),
  },
  // ------------------------------------------------------------ hostnames
  [`GET ${W}/hostnames`]: {
    summary: 'List a worker’s hostnames',
    description:
      'The read-back for `POST .../hostnames` on the same path: stored claims plus any live preemption challenges, with the same entry shape the worker detail payload embeds.',
    response: z.looseObject({
      hostnames: z.array(WorkerHostname),
    }),
  },
  [`POST ${W}/hostnames`]: {
    summary: 'Attach a hostname',
    description: 'Custom hostnames start `PENDING` and return a DNS TXT `verification` challenge.',
    body: addHostnameInput,
    status: 201,
    response: z.looseObject({
      cloudflareDns: cloudflareDnsStatus.optional(),
      hostname: z.string(),
      status: z.string(),
      preemption: z
        .boolean()
        .optional()
        .describe(
          'True when the hostname is already held by an unverified pending claim and this response carries the caller’s competing TXT challenge.'
        ),
      verification: z
        .looseObject({ name: z.string(), value: z.string(), expiresAt: timestamp })
        .optional(),
    }),
  },
  [`POST ${W}/hostnames/:hostname/verify`]: {
    summary: 'Verify a pending hostname',
    response: z.looseObject({ hostname: z.string(), status: z.string() }),
  },
  [`GET ${W}/hostnames/:hostname/domain-connect`]: {
    summary: 'Discover one-click Domain Connect setup for a pending hostname',
    description:
      'Queries `_domainconnect.<zone>` TXT, reads the DNS provider settings, checks whether this service template is onboarded, and returns a signed apply URL. Any non-actionable outcome is `supported: false` with a reason; the manual TXT/CNAME guidance remains the fallback. The apply URL is signed with the plane’s configured RSA key.',
    response: z.looseObject({
      supported: z.boolean(),
      applyUrl: z.string().optional(),
      providerName: z.string().optional(),
      reason: z
        .enum([
          'not_configured',
          'no_domain_connect',
          'no_synchronous_flow',
          'template_not_supported',
          'apex_not_supported',
          'no_cname_target',
          'verification_expired',
          'unavailable',
        ])
        .optional(),
    }),
  },
  [`POST ${W}/hostnames/:hostname/tls-check`]: {
    summary: 'Probe a verified custom worker hostname TLS state now',
    description:
      'Runs the same locked probe+persist pipeline as the sweep. A fresh non-actionable verdict is returned cached; an actionable verdict is retried so retry-now performs a new handshake, at most once per 30-second per-host minimum interval (inside it the stored verdict is returned with `cached: true`). 409 OF_TLS_CHECK_IN_PROGRESS when another check for the hostname is running; its verdict is persisted shortly. 429 OF_TLS_CHECK_THROTTLED when the process-wide probe bound or this team’s on-demand probe bound is already full — the request is refused before any probe connection is taken, and the stored verdict is untouched. Inconclusive failures (probe-runner errors, local resolver or network errors) return 503 OF_TLS_CHECK_UNKNOWN and leave stored state unchanged.',
    response: TlsCheckResult,
  },
  [`DELETE ${W}/hostnames/:hostname`]: {
    summary: 'Detach a hostname',
    response: deletedWithRevision,
  },
  [`PUT ${W}/default-hostname`]: {
    summary: 'Enable or disable the default workers hostname',
    body: defaultHostnameInput,
    response: z.looseObject({ hostname: z.string(), enabled: z.boolean(), revision }),
  },
  // --------------------------------------------------------- cells/releases
  'POST /api/v1/cells': {
    summary: 'Register a cell',
    body: createCellInput,
    status: 201,
    response: z.looseObject({ cellId: z.string() }),
  },
  'POST /api/v1/cells/:cellId/token': {
    summary: 'Issue or rotate a cell pull token',
    description:
      'Master-token only. The plaintext token is returned exactly once by this call; only its SHA-256 hash is stored and there is no read route for it. Rotation replaces the stored hash, so the previous token stops authenticating on the next cell poll.',
    status: 201,
    response: z.looseObject({ cellId: z.string(), token: z.string() }),
  },
  'DELETE /api/v1/cells/:cellId': {
    summary: 'Delete a cell and its cell-local resource catalog',
    description:
      'Refuses 409 `OF_CELL_NOT_EMPTY` while live standalone containers remain. The delete is transactional across the control-plane catalog; cell-local runtime data does not migrate.',
    response: deleted,
  },
  'PUT /api/v1/cells/:cellId/endpoint': {
    summary: 'Set the edge endpoints of a cell',
    description:
      'Operator-authored `host:port` entries used by the edge router. The plane validates shape only; reachability is verified by real traffic.',
    body: cellEndpointsInput,
    response: z.looseObject({
      cellId: z.string(),
      endpoints: z.array(z.string()),
      updatedAt: z.string(),
    }),
  },
  'DELETE /api/v1/cells/:cellId/endpoint': {
    summary: 'Delete the edge endpoints of a cell',
    response: z.looseObject({ deleted: z.boolean() }),
  },
  'PUT /api/v1/cells/:cellId/status': {
    summary: 'Set the placement lifecycle status of a cell',
    description:
      '`DRAINING` refuses new Worker placement while existing workers keep publishing; evacuation is an operator workflow rather than automatic migration. While an active D1 takeover targets the cell, changing it to `DRAINING` is refused with 409 `OF_CELL_DRAIN_BLOCKED` and the blocking operations are reported in `error.blockingOperations`. Leaving `LOST` atomically withdraws any active Durable Object failover move and invalidates undelivered failover fences. If a fence was already delivered to the target, the transition is refused with 409 `OF_CELL_DO_FAILOVER_FENCE_ACTIVE` until that operation cannot still execute. Automated status writes should supply `ifStatus` with the observed `status` and `statusGeneration` as `generation`. A stale observation returns 409 `OF_CELL_STATUS_CHANGED`. Omit the condition only for explicit operator changes.',
    body: cellStatusInput,
    response: z.looseObject({
      cellId: z.string(),
      status: z.enum(['ACTIVE', 'DRAINING']),
      statusGeneration: z.number().int().min(1),
      publicationRevision: z.number().int().nullable(),
    }),
  },
  'POST /api/v1/cells/:cellId/declare-lost': {
    summary: 'Declare a cell lost and publish an empty desired document',
    description:
      'Explicit disaster declaration. `expectLastPollBefore` is the split-brain fence: the request is ' +
      'refused (409 `OF_CELL_LOST_FRESHNESS_MISMATCH`) while the cell has authenticated a desired-state ' +
      'poll after that instant, and a fence later than the control plane clock is refused (400 ' +
      '`OF_CELL_LOST_FENCE_IN_FUTURE`). The comparison uses the millisecond precision exposed by the ' +
      'cells API, so the exact `lastPollAt` value read back can be reused as an equality fence. ' +
      'The fence is advisory: `last_poll_at` is throttled and ' +
      'best-effort, so passing it does not prove the cell is down; the operator must confirm the loss ' +
      'out of band. On success ' +
      'the cell becomes LOST, the operator principal and reason are recorded, and the same transaction ' +
      'publishes an empty complete replacement desired document. The mutation fails closed when ' +
      'publication signing is unavailable. A LOST cell receives no workloads or decrypted render-input ' +
      'secrets, and its cell credential is refused (403 `OF_CELL_LOST`) on every internal cell route ' +
      'except the desired-state poll, its ack and the empty render inputs. Setting the cell ACTIVE ' +
      'again clears the declaration, republishes its real projection and restores render inputs.',
    body: declareCellLostInput,
    response: z.looseObject({
      cellId: z.string(),
      status: z.literal('LOST'),
      lostReason: z.string().nullable(),
      lostDeclaredBy: z.string().nullable(),
      lostDeclaredAt: timestamp.nullable(),
      publicationRevision: z.number().int().nullable(),
    }),
  },
  'POST /api/v1/cells/:cellId/upgrade': {
    summary: 'Upgrade a remote node to the plane release version',
    description:
      'Needs `cells:write` and is audited. A fresh upgrade is refused with 409 `OF_CELL_LOST` while the cell is LOST. It is also refused unless the plane already runs `version`, the cell reports the `nodeUpdater` capability, and no other node upgrade is pending on that cell. Callers relying on an observed cell lifecycle state, such as a specific `DRAINING` generation, may supply `ifStatus` with the observed `status` and `statusGeneration` as `generation`; the check runs under the same cell row lock as insertion and a stale status or generation answers 409 `OF_CELL_STATUS_CHANGED`. Omit `ifStatus` for an intentional manual upgrade. An optional `Idempotency-Key` (1–128 letters, digits or ._:-) replays the same operation for this cell and version while retained before fresh admission checks, so a lost response can be retried safely without enqueueing another op. Enqueues a `NODE_UPGRADE` cell op and returns its id; progress is read through the normal cell op endpoints.',
    body: cellUpgradeInput,
    status: 202,
    response: z.looseObject({
      id: z.string(),
      opId: z.string(),
      seq: z.number().int(),
      channel: z.literal('cell'),
      statusUrl: z.string(),
    }),
  },
  'POST /api/v1/cells/:cellId/publish': {
    summary: 'Publish a signed desired-state revision for a cell',
    body: publishCellInput,
    bodyOptional: true,
    status: 201,
    response: z.looseObject({ revision: z.number().int() }),
  },
  'PUT /api/v1/cells/:cellId/bundles/:digest': {
    summary: 'Upload a verified runtime bundle object',
    description:
      'Raw binary body addressed by its sha256 digest. The bundle must be the canonical self-verifying runtime stored document (or the legacy raw digest form accepted for old management clients).',
    rawBody: {
      contentType: 'application/octet-stream',
      description:
        'Runtime bundle bytes; the digest path parameter is verified against the content.',
    },
    status: 201,
    response: z.looseObject({ digest: z.string(), bytes: z.number().int() }),
  },
  'POST /api/v1/cells/:cellId/cell-ops': {
    summary: 'Submit a generic asynchronous cell operation',
    description:
      'Only workflow and manual cron kinds are accepted on this generic channel. Resource-scoped kinds must use their dedicated resource endpoint, which injects tenant and resource scope server-side; payload scope keys are rejected here.',
    body: cellOpsInput,
    status: 201,
    response: z.looseObject({
      id: z.string(),
      opId: z.string(),
      seq: z.number().int(),
      channel: z.literal('cell'),
      statusUrl,
    }),
  },
  'POST /api/v1/cells/:cellId/analytics/query': {
    summary: 'Submit an Analytics Engine SQL query',
    description:
      'Asynchronous: the plane constructs the tenant-scoped payload and the cell executes it. Poll `GET /api/v1/cells/{cellId}/ops/{opId}` for the result.',
    body: analyticsQueryInput,
    status: 202,
    response: cellAsyncOp,
  },
  // ------------------------------------------------------- worker reads
  [`GET ${W}/limits`]: {
    summary: 'Read the effective resource limits of a Worker',
    description:
      'One row per quota dimension: the recorded override or default, whether the cell ' +
      'advertises the capability the override needs, and the publication state of the active version.',
    response: z.looseObject({
      activeVersionId: z.string().nullable(),
      workerStatus: z.string(),
      publication: z.looseObject({ revision: z.string(), ackStatus: z.string() }).nullable(),
      limits: z.array(
        z.looseObject({
          key: z.string(),
          min: z.number(),
          max: z.number(),
          defaultValue: z.number(),
          value: z.number().nullable(),
          source: z.enum(['unrecorded', 'default', 'no_budget', 'override']),
          required: z.array(z.string()),
          support: z.enum(['not_required', 'unreported', 'supported', 'unsupported']),
        })
      ),
    }),
  },
  [`GET ${W}/dependencies`]: {
    summary: 'List cross-Worker dependencies of a Worker',
    response: z.looseObject({
      workerId: z.string(),
      dependencies: z.array(
        z.looseObject({
          direction: z.enum(['outbound', 'inbound']),
          workerId: z.string(),
          name: z.string(),
          teamId: z.string(),
          status: z.string(),
          kind: z.string(),
          binding: z.string(),
          entrypoint: z.string().nullable(),
          versionId: z.string().nullable(),
        })
      ),
    }),
  },
  'GET /api/v1/worker-compatibility': {
    summary: 'Read the workerd compatibility policy of the plane',
    description:
      'The pinned workerd version, the maximum compatibility date and flags budget, the ' +
      'tenant-settable compatibility flags and the conflicting flag pairs.',
    response: z.looseObject({
      workerdVersion: z.string(),
      maxDate: z.string(),
      maxFlags: z.number().int(),
      flags: z.array(z.string()),
      conflicts: z.array(z.array(z.string())),
    }),
  },
  'GET /api/v1/cron/preview': {
    summary: 'Preview the next firing times of a cron expression',
    query: z.object({
      expression: z.string().describe('A valid cron expression; invalid expressions are a 400.'),
    }),
    response: z.looseObject({ times: z.array(z.number()) }),
  },
  [`GET ${W}/versions/:versionId/source`]: {
    summary: 'Read the editable module sources of one version',
    description:
      'The runtime stored bundle is verified before unpacking; a bundle without editable module ' +
      'sources is a 422, one over the 10 MiB editor limit a 413. `config` holds the version ' +
      'configuration the editor pre-fills and is omitted for member credentials.',
    response: z.looseObject({
      mainModule: z.string(),
      modules: z.array(z.unknown()),
      config: z.looseObject({}).optional(),
    }),
  },
  [`GET ${W}/durable-objects`]: {
    summary: 'List the durable-object classes and bindings of a Worker',
    response: z.looseObject({
      versionId: z.string().nullable(),
      classes: z.array(
        z.looseObject({
          className: z.string(),
          uniqueKey: z.string(),
          enableSql: z.boolean(),
          transferFromWorkerId: z.string().nullable(),
        })
      ),
      bindings: z.array(z.unknown()),
    }),
  },
  'GET /api/v1/cells/:cellId/durable-object-classes': {
    summary: 'List durable-object classes declared on a cell',
    query: teamQuery,
    response: z.looseObject({
      classes: z.array(
        z.looseObject({
          className: z.string(),
          enableSql: z.boolean(),
          workerId: z.string(),
          teamId: z.string(),
          workerName: z.string(),
          workerActive: z.boolean(),
        })
      ),
    }),
  },
  [`GET ${W}/durable-object-classes`]: {
    summary: 'List durable-object classes declared by a Worker',
    response: z.looseObject({
      classes: z.array(
        z.looseObject({
          className: z.string(),
          uniqueKey: z.string(),
          enableSql: z.boolean(),
          transferFromWorkerId: z.string().nullable(),
        })
      ),
    }),
  },
  [`GET ${W}/durable-object-classes/migrations`]: {
    summary: 'List durable-object migrations of a Worker',
    query: z.object({
      before: z
        .string()
        .regex(/^[1-9][0-9]{0,17}$/)
        .optional()
        .describe('Only return migrations with an id below this cursor.'),
    }),
    description:
      'Newest first, at most 50 per page; pass the cursor as `before` for the next page. ' +
      '`changes` is the migration plan object recorded at enqueue.',
    response: z.looseObject({
      migrations: z.array(
        z.looseObject({
          id: z.string(),
          workerId: z.string(),
          changes: z.looseObject({}),
          revision: z.string(),
          createdAt: z.string(),
          ackStatus: z.string().nullable(),
          ackReason: z.string().nullable(),
        })
      ),
      nextCursor: z.string().nullable(),
    }),
  },
  [`GET ${W}/deployment-state`]: {
    summary: 'Read the deployment convergence state of a Worker',
    query: z.object({
      revision: z
        .string()
        .regex(/^[1-9][0-9]*$/)
        .optional()
        .describe('Report the publication row of exactly this revision (404 when unknown).'),
    }),
    description:
      'With `revision`, the publication row of exactly that revision (404 when unknown); ' +
      'without it, `publication` is null. `readiness` always describes the newest applied cell publication, ' +
      'independent of the queried revision. `readiness.hostnameReady` becomes true once that publication contains ' +
      'this Worker with at least one enabled verified route and reports no failure targeting it. ' +
      '`hostnameReady` can already be true for an earlier version, so a specific rollout is converged only when `readiness.versionId` also matches the deployed version.',
    response: z.looseObject({
      workerId: z.string(),
      activeVersionId: z.string().nullable(),
      publication: z
        .looseObject({
          revision: z.number().int(),
          ackStatus: z.string(),
          publishedById: z.string().nullable(),
          ackReason: z.string().nullable().optional(),
          ackTenantFailures: z
            .array(
              z.looseObject({
                tenant: z.string(),
                code: z.string(),
                detail: z.string().nullable(),
              })
            )
            .optional(),
        })
        .nullable(),
      readiness: z.looseObject({
        publicationRevision: z.number().int().nullable(),
        versionId: z.string().nullable(),
        routeCount: z.number().int().nonnegative(),
        hostnameReady: z.boolean(),
      }),
    }),
  },
  [`GET ${W}/api-tokens`]: {
    summary: 'List worker-scoped API tokens',
    description: 'Master-only. Token hashes and plaintexts are never returned.',
    response: z.looseObject({
      tokens: z.array(
        z.looseObject({
          id: z.string(),
          label: z.string(),
          scopes: z.array(z.string()),
          createdAt: timestamp,
          expiresAt: timestamp,
          revokedAt: timestamp,
        })
      ),
    }),
  },
  [`GET ${W}/environment`]: {
    summary: 'Read the project environment membership view of a Worker',
    description:
      'Compatibility view predating project environments: every Worker of the same project ' +
      'across its environments, with bindings, variables and secret keys. A Worker without a ' +
      'project reads `project: null, environment: null` and no members.',
    response: z.looseObject({
      project: z.string().nullable(),
      environment: z.string().nullable(),
      members: z.array(
        z.looseObject({
          name: z.string(),
          cellId: z.string(),
          environment: z.string(),
          activeVersionId: z.string().nullable(),
          bindings: z.array(z.unknown()),
          jsonVars: z.record(z.string(), z.unknown()),
          vars: z.record(z.string(), z.string()),
          secretKeys: z.array(z.string()),
          hostnames: z.array(z.string()),
        })
      ),
    }),
  },
  [`GET ${W}/assets/manifests/:digest`]: {
    summary: 'Read one static-asset manifest of a Worker',
    response: assetManifestDocument,
  },
  [`GET ${W}/usage/series`]: {
    summary: 'Read the metered usage time series of a Worker',
    query: z.object({
      metric: z
        .enum(['traffic', 'latency'])
        .optional()
        .describe('`latency` returns the request-latency series instead of the traffic counters.'),
      windowMs: windowMsQuery,
    }),
    description:
      'Per-minute meter rollups folded into window steps. With `metric=latency` the response ' +
      'is the request-latency series instead of the traffic counters. Both shapes carry ' +
      'sampling freshness: `sampledAt` is when the newest contributing sample was taken ' +
      '(the newest per-minute meter bucket for traffic, the newest runtime report for ' +
      'latency), `sampleIntervalMs` is the source cadence, and `nextExpectedSampleAt` is ' +
      'when the next sample is due; `null` means not yet observed. Traffic points also ' +
      'carry per-worker `cpuMs` and `coldStarts`; `null` means no contributing meter sample ' +
      'reported the measurement, distinct from a reported zero.',
    response: z.union([
      z.looseObject({
        windowMs: z.number(),
        stepMs: z.number(),
        source: z.string(),
        sampledAt: z.string().nullable(),
        sampleIntervalMs: z.number().nullable(),
        nextExpectedSampleAt: z.string().nullable(),
        points: z.array(
          z.looseObject({
            startMs: z.number(),
            requests: z.number(),
            errors: z.number(),
            responseBytes: z.number(),
            cronInvocations: z.number(),
            subrequests: z.record(z.string(), z.number()),
            cpuMs: z.number().nullable(),
            coldStarts: z.number().nullable(),
          })
        ),
      }),
      z.looseObject({
        windowMs: z.number(),
        stepMs: z.number(),
        source: z.string(),
        sampledAt: z.string().nullable(),
        sampleIntervalMs: z.number().nullable(),
        nextExpectedSampleAt: z.string().nullable(),
        points: z.array(z.looseObject({})),
      }),
    ]),
  },
  'GET /api/v1/cells/:cellId/metrics': {
    summary: 'Read aggregated request metrics of a cell',
    query: z.object({
      workerId: workerIdQuery,
      teamId: teamQuery.shape.teamId,
      windowMs: windowMsQuery,
    }),
    description:
      'Counters come from the periodic cell report, falling back to ingested logs when no ' +
      'report exists (the fallback is marked `source: "logs"`). `workerId`, `teamId` and `windowMs` narrow the read. ' +
      'Team-scoped reads include worker and tenant-CPU series for that team; pod/cell-scoped wakes, launches and hibernation are null because they cannot be attributed to one team. ' +
      '`sampledAt`, `sampleIntervalMs` and `nextExpectedSampleAt` state how fresh the runtime sample is ' +
      'and when the next report is due (`null` when the cadence is not yet observed).',
    response: MetricsAggregate,
  },
  [`GET ${W}/metrics`]: {
    summary: 'Read aggregated request metrics of a Worker',
    query: z.object({ windowMs: windowMsQuery }),
    response: MetricsAggregate,
  },
  [`GET ${W}/logs`]: {
    summary: 'Query the ingested logs of one Worker',
    description:
      'The per-Worker shape of the cell log route: the owner is pinned to this Worker and a `workerId` query parameter is ignored. A per-Worker API token with the `logs:read` scope can read this route for its own Worker.',
    query: logQuery,
    response: LogPage,
  },
  // ---------------------------------------------------- workflow reads
  [`GET ${W}/workflows`]: {
    summary: 'List workflows owned by a Worker',
    response: z.looseObject({
      workflows: z.array(
        z.looseObject({
          workflow_id: z.string(),
          worker_id: z.string(),
          team_id: z.string(),
          cluster_id: z.string(),
          name: z.string(),
          class_name: z.string(),
          binding: z.string().nullable(),
          unique_key: z.string().nullable(),
          limits_steps: z.number().int().nullable(),
          service_worker_id: z.string().nullable(),
          // bigint columns arrive as decimal strings through the pg driver.
          success_retention_ms: z.union([z.string(), z.number().int()]).nullable(),
          error_retention_ms: z.union([z.string(), z.number().int()]).nullable(),
          concurrency_limit: z.number().int().nullable(),
          admission_mode: z.enum(['reject', 'queue']).nullable(),
          queue_depth_limit: z.number().int().nullable(),
          created_at: z.string(),
        })
      ),
    }),
  },
  [`GET ${W}/workflows/:workflowName/instances`]: {
    summary: 'List observed instances of one workflow',
    query: z.object({
      status: z.string().max(64).optional().describe('Filter to one instance status.'),
    }),
    description:
      'Logical instance ids observed in successful operations, newest first (at most 100); ' +
      '`status` filters to one instance status (including `queued` for instances waiting on a concurrency slot); ' +
      '`truncated` is true when older instances exist.',
    response: z.looseObject({
      truncated: z.boolean(),
      instances: z.array(
        z.looseObject({
          id: z.string(),
          status: z
            .string()
            .nullable()
            .describe(
              'Engine status, including `queued` when admissionMode is queue and the instance waits for a slot.'
            ),
          lastSeen: z.string(),
        })
      ),
    }),
  },
  [`GET ${W}/workflows/:workflowName/ops`]: {
    summary: 'List operations of one workflow',
    description: 'Newest first, at most 100 rows. `truncated` is true when older rows exist.',
    response: z.looseObject({ ops: z.array(OperationRecord), truncated: z.boolean() }),
  },
  'GET /api/v1/cells/:cellId/workflows/:name/instances': {
    summary: 'List workflow instances reported on a cell',
    query: z.object({ workerId: workerIdQuery }),
    description:
      'Instance ids are the engine class-dir file stems the runtime reported; before the ' +
      'first snapshot the list is empty and the note says so.',
    response: z.looseObject({
      workflow: z.string(),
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
  [`GET ${W}/tcp-routes`]: {
    summary: 'List inbound TCP routes of a Worker',
    description:
      'Requires the tcpIngress feature. `portRange` is the cell range the runtime reported, null when the cell has no TCP ingress.',
    response: z.looseObject({
      routes: z.array(WorkerTcpRoute),
      portRange: z.tuple([z.number().int(), z.number().int()]).nullable(),
      maxRoutes: z.number().int(),
    }),
  },
  [`POST ${W}/tcp-routes`]: {
    summary: 'Open an inbound TCP port for a Worker',
    description:
      'Omit `port` to take the lowest free port in the cell range. A port is unique per cell. ' +
      '409 OF_TCP_ROUTE_PORT_TAKEN, 400 OF_TCP_ROUTE_PORT_OUT_OF_RANGE, 409 OF_TCP_ROUTE_LIMIT, 409 OF_TCP_ROUTE_POOL_EXHAUSTED.',
    body: createWorkerTcpRouteInput,
    status: 201,
    response: z.looseObject({ route: WorkerTcpRoute, revision }),
  },
  [`PATCH ${W}/tcp-routes/:port`]: {
    summary: 'Change the label or source CIDR allowlist of a Worker TCP route',
    body: updateWorkerTcpRouteInput,
    response: z.looseObject({ route: WorkerTcpRoute, revision }),
  },
  [`DELETE ${W}/tcp-routes/:port`]: {
    summary: 'Close a Worker TCP route (the port enters a 24h cooldown)',
    response: deletedWithRevision,
  },
}
