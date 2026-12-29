import { gitDetectionPreviewResponse, uploadDetectionPreviewResponse } from '../appBuildSchemas.js'
import { GIT_DEPLOYMENT_STATUSES } from '../gitDeployments.js'
import { CONNECTION_GIT_PROVIDER_IDS, GIT_PROVIDER_IDS } from '../gitProviders/types.js'
import { PREVIEW_LIVE_STATUSES, PREVIEW_TERMINAL_STATUSES } from '../gitPreviews.js'
import {
  VERSION_PREVIEW_LIVE_STATUSES,
  VERSION_PREVIEW_TERMINAL_STATUSES,
} from '../versionPreviews.js'
import { named, timestamp } from './schemaSupport.js'
import { z } from 'zod'

export const Op = named(
  'Op',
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
    errorCode: z.string().nullable(),
    expiresAt: timestamp,
    createdAt: timestamp,
    bookmark: z
      .string()
      .nullable()
      .optional()
      .describe(
        'Signed D1 session bookmark reported for a DONE D1 EXECUTE operation. Pass it as `session` on a later query to pin that read to at least this commit.'
      ),
  }),
  'An asynchronous cell or D1 operation. Poll until `status` is terminal.'
)

export const AuditEvent = named(
  'AuditEvent',
  z.looseObject({
    id: z.string(),
    occurredAt: z.string(),
    actor: z.looseObject({ kind: z.string(), id: z.string() }),
    teamId: z.string().nullable(),
    action: z.string(),
    resource: z.looseObject({ kind: z.string(), id: z.string() }),
    outcome: z.string(),
    requestId: z.string().nullable(),
    sourceIp: z.string().nullable(),
    details: z.looseObject({}),
  }),
  'One append-only audit log entry.'
)

export const GitConnection = named(
  'GitConnection',
  z.looseObject({
    connectionId: z.string(),
    provider: z.enum(CONNECTION_GIT_PROVIDER_IDS),
    displayName: z.string(),
    baseUrl: z.string(),
    tokenUsername: z.string().nullable(),
    hasAccessToken: z.literal(true),
    status: z.enum(['ACTIVE', 'SUSPENDED', 'REMOVED']),
    webhookPath: z.string(),
    createdAt: timestamp,
    updatedAt: timestamp,
    bindings: z.number().int().optional(),
  }),
  'A self-hosted forge connection (GitLab, Gitea). The access token is write-only.'
)

export const GitHubApp = named(
  'GitHubApp',
  z.looseObject({
    appId: z.string(),
    slug: z.string().nullable(),
    ownerLogin: z.string().nullable(),
    ownerType: z.enum(['User', 'Organization']).nullable(),
    credentialSource: z.enum(['MANIFEST', 'CONNECTED', 'LEGACY']),
    status: z.enum(['ACTIVE', 'REMOVED']),
    hasPrivateKey: z.boolean(),
    hasWebhookSecret: z.boolean(),
    hasClientSecret: z.boolean(),
    clientId: z.string().nullable(),
    createdAt: timestamp,
    updatedAt: timestamp,
  }),
  'A plane-managed GitHub App. Credential material is write-only: only presence flags are returned.'
)

export const GitHubInstallation = named(
  'GitHubInstallation',
  z.looseObject({
    installationId: z.string(),
    appId: z.string(),
    appSlug: z.string().nullable().optional(),
    appOwnerLogin: z.string().nullable().optional(),
    accountLogin: z.string(),
    accountType: z.enum(['User', 'Organization']),
    status: z.enum(['ACTIVE', 'SUSPENDED', 'REMOVED']),
    privateKeySecretRef: z.string().nullable(),
    webhookSecretRef: z.string().nullable(),
    createdAt: timestamp,
    updatedAt: timestamp,
    bindings: z.number().int().optional(),
  }),
  'A registered GitHub App installation. Secret references are external credential pointers, never secret material.'
)

export const GitDeploymentEvent = named(
  'GitDeploymentEvent',
  z.looseObject({
    eventId: z.number().int(),
    deploymentId: z.string(),
    state: z.string(),
    step: z.string(),
    message: z.string().nullable(),
    logRef: z.string().nullable(),
    metadata: z.looseObject({}),
    createdAt: timestamp,
  }),
  'One state transition of a git deployment job.'
)

export const GitCommitStatus = named(
  'GitCommitStatus',
  z.looseObject({
    statusId: z.string(),
    externalId: z.string(),
    provider: z.string(),
    context: z.string(),
    state: z.string(),
    description: z.string(),
    targetUrl: z.string().nullable(),
    status: z.string(),
    attempts: z.number().int(),
    maxAttempts: z.number().int(),
    lastError: z.string().nullable(),
    lastStatusCode: z.number().int().nullable(),
    deliveredAt: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
  }),
  'One durable commit-status outbox row: the desired forge status and its delivery state. ' +
    '`deliveredAt` is null until the delivery succeeds.'
)

export const DeployHookParams = named(
  'DeployHookParams',
  z.looseObject({
    env: z.string().nullable(),
    build: z.enum(['latest', 'current']),
    cache: z.boolean(),
  }),
  'Normalized deploy-hook parameters echoed in a deploy-hook response: the resolved environment, the requested build mode, and whether image builds may use the cache.'
)

export const deployHookQuery = z.object({
  env: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
    .optional(),
  build: z.enum(['latest', 'current']).optional(),
  cache: z.enum(['0', '1', 'true', 'false']).optional(),
})

export const DeployHookToken = named(
  'DeployHookToken',
  z.looseObject({
    id: z.string(),
    label: z.string(),
    targetKind: z.enum(['worker', 'app']),
    targetId: z.string(),
    teamId: z.string(),
    cellId: z.string(),
    createdAt: timestamp,
    lastUsedAt: timestamp,
    revokedAt: timestamp,
  }),
  'One deploy-hook secret URL token (metadata only; the secret itself is returned once at creation and never stored).'
)

export const WorkerGitDeployment = named(
  'WorkerGitDeployment',
  z.looseObject({
    deploymentId: z.string(),
    bindingId: z.string().nullable(),
    provider: z.enum(GIT_PROVIDER_IDS),
    deliveryId: z.string(),
    installationId: z.string().nullable(),
    connectionId: z.string().nullable(),
    teamId: z.string(),
    cellId: z.string(),
    targetType: z.enum(['worker', 'app']),
    target: z.looseObject({
      type: z.enum(['worker', 'app']),
      id: z.string(),
      name: z.string(),
    }),
    workerId: z.string().nullable(),
    workerName: z.string().nullable(),
    containerId: z.string().nullable(),
    containerName: z.string().nullable(),
    repositoryOwner: z.string(),
    repositoryName: z.string(),
    repository: z.string(),
    branch: z.string(),
    ref: z.string(),
    commitSha: z.string(),
    beforeCommitSha: z.string().nullable(),
    actorLogin: z.string().nullable(),
    commitMessage: z.string().nullable(),
    commitAuthorLogin: z.string().nullable(),
    rootDirectory: z.string(),
    installCommand: z.string().nullable(),
    buildCommand: z.string().nullable(),
    strategy: z.string().nullable(),
    dockerfilePath: z.string().nullable(),
    buildTarget: z.string().nullable(),
    buildArgs: z.record(z.string(), z.string()),
    overrides: z.looseObject({}),
    imageBuildId: z.string().nullable(),
    containerDeploymentId: z.string().nullable(),
    status: z.enum(GIT_DEPLOYMENT_STATUSES),
    errorCode: z.string().nullable(),
    errorMessage: z.string().nullable(),
    artifactDigest: z.string().nullable(),
    versionId: z.string().nullable(),
    planeRevision: z.number().int().nullable(),
    logRef: z.string().nullable(),
    metadata: z.looseObject({}),
    runnerId: z.string().nullable(),
    attemptCount: z.number().int().nonnegative(),
    supersededByDeploymentId: z.string().nullable(),
    supersedeRequestedAt: timestamp,
    leaseExpiresAt: timestamp,
    heartbeatAt: timestamp,
    cancelRequestedAt: timestamp,
    createdAt: timestamp,
    claimedAt: timestamp,
    finishedAt: timestamp,
    updatedAt: timestamp,
  }),
  'One Worker git deployment job as mapped by `mapGitDeployment`.'
)

export const Workflow = named(
  'Workflow',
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
    success_retention_ms: z.union([z.string(), z.number().int()]).nullable(),
    error_retention_ms: z.union([z.string(), z.number().int()]).nullable(),
    concurrency_limit: z.number().int().nullable(),
    admission_mode: z.enum(['reject', 'queue']).nullable(),
    queue_depth_limit: z.number().int().nullable(),
    created_at: z.string(),
    config_etag: z.string(),
  }),
  'One declared Workflow of a Worker (the `plane_workflows` row).'
)

export const GitDetectionPreview = named(
  'GitDetectionPreview',
  gitDetectionPreviewResponse,
  'Clone-free build detection for one GitHub branch and root directory. The plan is advisory; build-time detection is authoritative.'
)

export const ContainerUploadDetectionPreview = named(
  'ContainerUploadDetectionPreview',
  uploadDetectionPreviewResponse,
  'Build detection for an uploaded gzip tar context. The plan is advisory; build-time detection is authoritative.'
)

export const NotificationChannel = named(
  'NotificationChannel',
  z.looseObject({
    id: z.string(),
    teamId: z.string().nullable(),
    kind: z.enum([
      'webhook',
      'slack',
      'discord',
      'gotify',
      'telegram',
      'ntfy',
      'pushover',
      'lark',
      'mattermost',
      'email',
    ]),
    name: z.string(),
    enabled: z.boolean(),
    events: z.array(z.string()),
    createdAt: z.string(),
    updatedAt: z.string(),
    lastDelivery: z
      .looseObject({ status: z.string(), at: z.string(), error: z.string().nullable() })
      .nullable(),
    url: z.string().optional().describe('Every channel kind except email; masked.'),
    recipients: z.array(z.string()).optional().describe('Email channels only.'),
  }),
  'A notification channel. `teamId` is null for installation-wide channels.'
)

export const NotificationDelivery = named(
  'NotificationDelivery',
  z.looseObject({
    id: z.string(),
    eventType: z.string(),
    eventId: z.string(),
    status: z.string(),
    attempts: z.number().int(),
    maxAttempts: z.number().int(),
    lastStatusCode: z.number().int().nullable(),
    lastError: z.string().nullable(),
    nextAttemptAt: timestamp,
    createdAt: timestamp,
    deliveredAt: timestamp,
  })
)

const BuildEnvironmentVariable = z.looseObject({
  name: z.string(),
  secret: z.boolean(),
  value: z.string().optional(),
})

export const PreviewSettings = named(
  'PreviewSettings',
  z.looseObject({
    enabled: z.boolean(),
    ttlSeconds: z.number().int(),
    approvalLabel: z.string().nullable(),
    accessMode: z.enum(['TOKEN', 'PUBLIC']),
    allowResourceBindings: z.boolean(),
    environment: z.array(BuildEnvironmentVariable),
    previewDomain: z.string().nullable(),
  }),
  'Pull request preview settings of a repository-bound Worker. Secret values are never returned.'
)

export const AppPreviewSettings = named(
  'AppPreviewSettings',
  z.looseObject({
    enabled: z.boolean(),
    ttlSeconds: z.number().int(),
    idleStopAfterSeconds: z.number().int().nullable(),
    approvalLabel: z.string().nullable(),
    accessMode: z.enum(['TOKEN', 'PUBLIC']),
    instancePreset: z.enum(['lite', 'basic']),
    portName: z.string().nullable(),
    volumeMode: z.enum(['NONE', 'EPHEMERAL']),
    ephemeralVolumeSizeGb: z.number().int(),
    environment: z.array(BuildEnvironmentVariable),
    previewDomain: z.string().nullable(),
  }),
  'Pull request preview settings of a git-bound standalone app. Secret values are never returned.'
)

export const AppGitBinding = named(
  'AppGitBinding',
  z.looseObject({
    bindingId: z.string(),
    provider: z.literal('github'),
    installationId: z.string().nullable(),
    connectionId: z.string().nullable(),
    teamId: z.string(),
    cellId: z.string(),
    targetType: z.literal('app'),
    target: z.looseObject({
      type: z.literal('app'),
      id: z.string(),
      name: z.string(),
    }),
    workerId: z.null(),
    workerName: z.null(),
    containerId: z.string(),
    containerName: z.string(),
    repositoryOwner: z.string(),
    repositoryName: z.string(),
    repository: z.string(),
    branch: z.string(),
    rootDirectory: z.string(),
    watchPaths: z.array(z.string()),
    strategy: z.enum(['auto', 'dockerfile', 'generated']).nullable(),
    dockerfilePath: z.string().nullable(),
    buildTarget: z.string().nullable(),
    buildArgs: z.record(z.string(), z.string()),
    overrides: z.looseObject({
      framework: z.string().nullable().optional(),
      install: z.string().nullable().optional(),
      build: z.string().nullable().optional(),
      start: z.string().nullable().optional(),
      outputDir: z.string().nullable().optional(),
      port: z.number().nullable().optional(),
      runtimeVersion: z.string().nullable().optional(),
    }),
    installCommand: z.null(),
    buildCommand: z.null(),
    status: z.enum(['ACTIVE', 'DISABLED']),
    createdAt: timestamp,
    updatedAt: timestamp,
    latestDeploymentId: z.string().nullable().optional(),
    latestCommitSha: z.string().nullable().optional(),
  }),
  'GitHub source settings of one standalone app. The sealed build environment lives on the container and is never duplicated here.'
)

export const WorkerGitBinding = named(
  'WorkerGitBinding',
  z.looseObject({
    hasBuildEnvironment: z.boolean().optional(),
    revision: z
      .string()
      .describe(
        'Opaque revision covering the repository settings, status and build environment; pass it in If-Match when removing the binding.'
      ),
    bindingId: z.string(),
    provider: z.enum(GIT_PROVIDER_IDS),
    installationId: z.string().nullable(),
    connectionId: z.string().nullable(),
    teamId: z.string(),
    cellId: z.string(),
    targetType: z.literal('worker'),
    target: z.looseObject({
      type: z.literal('worker'),
      id: z.string(),
      name: z.string(),
    }),
    workerId: z.string(),
    workerName: z.string(),
    containerId: z.null(),
    containerName: z.null(),
    repositoryOwner: z.string(),
    repositoryName: z.string(),
    repository: z.string(),
    branch: z.string(),
    rootDirectory: z.string(),
    watchPaths: z.array(z.string()),
    strategy: z.string().nullable(),
    dockerfilePath: z.string().nullable(),
    buildTarget: z.string().nullable(),
    buildArgs: z.record(z.string(), z.string()),
    overrides: z.record(z.string(), z.unknown()),
    installCommand: z.string().nullable(),
    buildCommand: z.string().nullable(),
    status: z.enum(['ACTIVE', 'DISABLED']),
    createdAt: timestamp,
    updatedAt: timestamp,
    latestDeploymentId: z.string().nullable().optional(),
    latestCommitSha: z.string().nullable().optional(),
  }),
  'Git source settings of one Worker. The sealed build environment is served separately; ' +
    'only its presence (`hasBuildEnvironment`) is flagged here, never its values.'
)

export const AppGitSourceJob = named(
  'AppGitSourceJob',
  z.looseObject({
    deploymentId: z.string(),
    bindingId: z.string().nullable(),
    provider: z.literal('github'),
    deliveryId: z.string(),
    installationId: z.string().nullable(),
    connectionId: z.string().nullable(),
    teamId: z.string(),
    cellId: z.string(),
    targetType: z.literal('app'),
    target: z.looseObject({
      type: z.literal('app'),
      id: z.string(),
      name: z.string(),
    }),
    workerId: z.null(),
    workerName: z.null(),
    containerId: z.string().nullable(),
    containerName: z.string().nullable(),
    repositoryOwner: z.string(),
    repositoryName: z.string(),
    repository: z.string(),
    branch: z.string(),
    ref: z.string(),
    commitSha: z.string(),
    beforeCommitSha: z.string().nullable(),
    actorLogin: z.string().nullable(),
    commitMessage: z.string().nullable(),
    commitAuthorLogin: z.string().nullable(),
    rootDirectory: z.string(),
    installCommand: z.null(),
    buildCommand: z.null(),
    strategy: z.enum(['auto', 'dockerfile', 'generated']).nullable(),
    dockerfilePath: z.string().nullable(),
    buildTarget: z.string().nullable(),
    buildArgs: z.record(z.string(), z.string()),
    overrides: z.looseObject({}),
    imageBuildId: z.string().nullable(),
    containerDeploymentId: z.string().nullable(),
    status: z.enum(GIT_DEPLOYMENT_STATUSES),
    errorCode: z.string().nullable(),
    errorMessage: z.string().nullable(),
    metadata: z.looseObject({}),
    attemptCount: z.number().int().nonnegative(),
    supersededByDeploymentId: z.string().nullable(),
    supersedeRequestedAt: timestamp,
    createdAt: timestamp,
    claimedAt: timestamp,
    finishedAt: timestamp,
    updatedAt: timestamp,
  }),
  'One app source job: the git-runner checkout that hands its packed context off to the image build queue. HANDED_OFF means the image build was enqueued, not that the app deployed. Redeploy copies the current binding settings onto an immutable job snapshot.'
)

export const Preview = named(
  'Preview',
  z.looseObject({
    previewId: z.string(),
    bindingId: z.string().nullable(),
    targetType: z.enum(['worker', 'app']),
    baseWorkerId: z.string().nullable(),
    baseContainerId: z.string().nullable(),
    baseContainerName: z.string().nullable(),
    previewContainerId: z.string().nullable(),
    previewContainerName: z.string().nullable(),
    portName: z.string().nullable(),
    teamId: z.string(),
    cellId: z.string(),
    provider: z.string(),
    prNumber: z.number().int(),
    isFork: z.boolean(),
    headBranch: z.string().nullable(),
    headSha: z.string(),
    approvedSha: z.string().nullable(),
    workerName: z.string().nullable(),
    hostname: z.string(),
    url: z.string(),
    accessMode: z.enum(['TOKEN', 'PUBLIC']),
    status: z.enum([...PREVIEW_LIVE_STATUSES, ...PREVIEW_TERMINAL_STATUSES]),
    statusReason: z.string().nullable(),
    lastDeploymentId: z.string().nullable(),
    expiresAt: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
    closedAt: timestamp,
  }),
  'A pull request preview: a short-lived Worker or standalone app container deployed from a pull request head.'
)

export const VersionPreview = named(
  'VersionPreview',
  z.looseObject({
    previewId: z.string(),
    teamId: z.string(),
    cellId: z.string(),
    baseWorkerId: z.string(),
    baseWorkerName: z.string(),
    versionId: z.string(),
    previewWorkerId: z.string(),
    previewWorkerName: z.string(),
    previewVersionId: z.string(),
    hostname: z.string(),
    url: z.string(),
    accessMode: z.enum(['TOKEN', 'PUBLIC']),
    status: z.enum([...VERSION_PREVIEW_LIVE_STATUSES, ...VERSION_PREVIEW_TERMINAL_STATUSES]),
    statusReason: z.string().nullable(),
    expiresAt: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
    closedAt: timestamp,
  }),
  'A saved Worker version preview: a plane-owned Worker pinned to a clone of one saved version at its own URL. TOKEN mode gates the URL; PUBLIC mode makes it unauthenticated while the preview runs with copied production secrets and shared bindings.'
)

export const OperationRecord = named(
  'OperationRecord',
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
  }),
  'One asynchronous cell or D1 operation row as listed by the per-resource operation history endpoints.'
)

export const D1OperationRecord = named(
  'D1OperationRecord',
  OperationRecord.extend({
    bookmark: z
      .string()
      .nullable()
      .optional()
      .describe('Signed D1 session bookmark returned by a DONE D1 EXECUTE operation.'),
  }),
  'One D1 operation row, including the session bookmark reported by a DONE EXECUTE.'
)

export const D1Takeover = named(
  'D1Takeover',
  z.looseObject({
    takeoverId: z.string(),
    databaseId: z.string(),
    sourceCellId: z.string(),
    targetCellId: z.string(),
    state: z
      .enum(['PENDING', 'RUNNING', 'DONE', 'FAILED'])
      .describe(
        'PENDING before the target pulls the op, RUNNING while it executes or is reconciled after an unknown delivered outcome, DONE after the database moved and the target was published, FAILED after work proven not to have promoted a writer.'
      ),
    epoch: z.number().int().nullable().describe('Writer epoch after a successful takeover.'),
    lsn: z.number().int().nullable().describe('Writer LSN reported by the target cell.'),
    errorCode: z.string().nullable(),
    errorMessage: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  }),
  'One D1 database takeover attempt off a lost cell.'
)

export const DoPlacementStore = named(
  'DoPlacementStore',
  z.looseObject({
    fingerprint: z
      .string()
      .regex(/^[0-9a-f]{16,64}$/)
      .describe(
        'Opaque lowercase-hex fingerprint of the non-secret Durable Object placement-store coordinates (bucket/prefix for object stores); never credential material.'
      ),
    snapshotsEnabled: z
      .boolean()
      .describe('Whether the cell commits Durable Object snapshots to this store.'),
    walEnabled: z
      .boolean()
      .describe(
        'Whether the cell continuously replicates Durable Object WAL segments to this store.'
      ),
  }),
  'Durable Object placement-store identity and durability posture reported by a cell. Equal fingerprints mean two cells share the same placement authority.'
)

export const Cell = named(
  'Cell',
  z.looseObject({
    cellId: z.string(),
    clusterId: z.string(),
    revision: z.number(),
    capabilities: z.looseObject({}).nullable(),
    doPlacementStore: DoPlacementStore.nullable(),
    enrolledAt: z
      .string()
      .optional()
      .describe(
        'ISO 8601 time the cell enrolled. Approximate for cells that existed before enrollment times were recorded.'
      ),
    lastPollAt: timestamp.describe(
      'Time of the cell controller last successful authenticated desired-state poll (200 or 304); null before the first poll. Writes are throttled to at most once every 5 seconds.'
    ),
    health: z
      .enum(['healthy', 'stale', 'silent'])
      .describe(
        'Periodic-report liveness: healthy while the newest report is within one observed reporting period, stale once the next report is overdue, and silent after the configured missed-report alert threshold (or before the first report).'
      ),
    lastHeartbeatAt: timestamp.describe(
      'Sample time of the newest periodic cell report ingested into plane metrics; null before the first report.'
    ),
    status: z.enum(['ACTIVE', 'DRAINING', 'LOST']).optional(),
    statusGeneration: z.number().int().min(1).optional(),
    lostReason: z.string().nullable().optional(),
    lostDeclaredBy: z.string().nullable().optional(),
    lostDeclaredAt: timestamp.optional(),
    endpoints: z.array(z.string()).nullable().optional(),
    endpointsUpdatedAt: timestamp.optional(),
    workerCount: z.number().int().optional(),
    publicationCount: z.number().int().optional(),
    d1Ops: z.number().int().optional(),
    cellOps: z.number().int().optional(),
    latestRevision: z.number().nullable().optional(),
    trainVersion: z.string().nullable().optional(),
    placementGate: z
      .looseObject({ allowed: z.boolean(), reason: z.string().nullable() })
      .optional(),
    placementBlockedReason: z.string().nullable().optional(),
    upgradeTargetVersion: z.string().nullable().optional(),
    canUpgrade: z.boolean().optional(),
    lastUpgrade: z
      .looseObject({
        id: z.string(),
        seq: z.number().int(),
        status: z.string(),
        result: z.unknown(),
        error: z.string().nullable(),
        version: z.string().nullable(),
        createdAt: z.string().nullable().optional(),
        finishedAt: z.string().nullable().optional(),
      })
      .nullable()
      .optional(),
  }),
  'A cell (edge node cluster) with its publication revision and optional fleet counts.'
)

export const Publication = named(
  'Publication',
  z.looseObject({
    revision: z.number().int(),
    ackStatus: z.string(),
    issuedAt: z.string(),
    expiresAt: z.string(),
    cause: z.string(),
    publishedById: z.string().nullable(),
    publishedBySource: z.string().nullable(),
    workerId: z.string().nullable(),
    versionId: z.string().nullable(),
    payloadDigest: z.string(),
    ackReason: z.string().nullable(),
    ackTenantFailures: z.array(
      z.looseObject({
        tenant: z.string(),
        code: z.string(),
        detail: z.string().nullable().optional(),
      })
    ),
  }),
  'One signed cell publication row in the operator-facing history.'
)

export const PublicationDetail = named(
  'PublicationDetail',
  z.looseObject({
    id: z.string(),
    cellId: z.string(),
    revision: z.number().int(),
    payloadDigest: z.string(),
    envelopeDigest: z.string(),
    clusterId: z.string(),
    envelope: z.unknown(),
    publishedById: z.string().nullable(),
    publishedBySource: z.string(),
    issuedAt: z.string(),
    expiresAt: z.string(),
    workerId: z.string().nullable(),
    versionId: z.string().nullable(),
    cause: z.string(),
    ackStatus: z.string(),
    ackedAt: timestamp,
    ackRevision: z.number().int().nullable(),
    ackEnvelopeDigest: z.string().nullable(),
    ackReason: z.string().nullable(),
    ackTenantFailures: z.array(z.looseObject({})).nullable(),
  }),
  'Full detail of one signed cell publication, including the signed envelope and the cell ack verdict.'
)

export const BoundWorker = named(
  'BoundWorker',
  z.looseObject({
    workerId: z.string(),
    name: z.string(),
    teamId: z.string(),
    active: z.boolean(),
    bindingNames: z.array(z.string()),
  }),
  'A Worker binding one resource on one of its versions, with whether the ACTIVE version is among them.'
)

export const LogEntry = named(
  'LogEntry',
  z.looseObject({
    id: z.string(),
    workerId: z.string(),
    bootId: z.string(),
    seq: z.number(),
    tsMs: z.number(),
    level: z.string(),
    kind: z.string(),
    message: z.string(),
    outcome: z.string().nullable(),
    status: z.number().nullable(),
    code: z.string().nullable(),
    truncated: z.boolean(),
  }),
  'One ingested log row. Ids are decimal strings because they exceed the safe integer range.'
)

export const LogPage = named(
  'LogPage',
  z.looseObject({
    logs: z.array(LogEntry),
    hasMore: z.boolean(),
    nextCursor: z.string().nullable(),
  }),
  'One page of the cell log store.'
)

export const MetricsAggregate = named(
  'MetricsAggregate',
  z.looseObject({
    windowMs: z.number(),
    requests: z.number(),
    errors: z.number(),
    serverErrors: z.number(),
    exceptions: z.number(),
    requestBytes: z.number(),
    responseBytes: z.number(),
    inflight: z.number(),
    cpuMs: z.number().nullable(),
    coldStarts: z.number().nullable(),
    hibernatedTenants: z.number().nullable(),
    launches: z
      .looseObject({ ready: z.number().nullable(), failed: z.number().nullable() })
      .nullable(),
    latency: z.looseObject({
      p50: z.number().nullable(),
      p99: z.number().nullable(),
    }),
    durationCount: z.number(),
    durationSumSeconds: z.number(),
    lastEventAt: z.string().nullable(),
    sampledAt: z.string().nullable(),
    sampleIntervalMs: z.number().nullable(),
    nextExpectedSampleAt: z.string().nullable(),
    source: z.string(),
    note: z.string(),
    workers: z.array(
      z.looseObject({
        workerId: z.string(),
        requests: z.number(),
        errors: z.number(),
        serverErrors: z.number(),
        exceptions: z.number(),
        requestBytes: z.number(),
        responseBytes: z.number(),
        latency: z.looseObject({
          p50: z.number().nullable(),
          p99: z.number().nullable(),
        }),
        inflight: z.number(),
      })
    ),
  }),
  'Request/error/latency/CPU counters aggregated over a window. Values the runtime cannot measure are null with an explicit note, never fabricated.'
)

export const MetricSeries = named(
  'MetricSeries',
  z.looseObject({
    metric: z.string(),
    labels: z.record(z.string(), z.string()),
    points: z.array(
      z.looseObject({
        t: z.number(),
        v: z.number().nullable(),
      })
    ),
  }),
  'One metric time series with its label set.'
)
