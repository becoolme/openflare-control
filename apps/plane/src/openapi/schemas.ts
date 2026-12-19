import { bindingRecordSchema } from '../admin/bindingSchema.js'
import {
  createContainerFromGitHubInput,
  createContainerFromUploadInput,
} from '../admin/standaloneContainers.js'
import { PLATFORM_ROLES } from '../admin/users.js'
import {
  appBuildBaseImageSchema,
  appBuildDetectionSchema,
  appBuildFrameworkSchema,
  appBuildOverridesSchema,
  appBuildStrategyPreferenceSchema,
} from '../appBuildSchemas.js'
import { containerExecInput } from '../containerExec.js'
import {
  CONTAINER_MIGRATION_CUTOVER_MODES,
  CONTAINER_MIGRATION_SOURCE_RETENTION_HOURS_MAX,
  CONTAINER_MIGRATION_SOURCE_RETENTION_HOURS_MIN,
  CONTAINER_MIGRATION_STATES,
  CONTAINER_MIGRATION_STEP_STATUSES,
} from '../containerMigrationState.js'
import { createContainerInput, patchContainerInput } from '../containerSpec.js'
import { STEP_UP_MODES, STEP_UP_RISKS } from '../stepUp/catalog.js'
import { REQUIRE_ENROLLMENT, STEP_UP_PRESETS } from '../stepUp/policy.js'
import { named, timestamp } from './schemaSupport.js'
import { z } from 'zod'

// Large request fragments shared by several operations.
named('WorkerBinding', bindingRecordSchema)
named('ContainerInput', createContainerInput)
named('ContainerSourceInput', createContainerFromUploadInput)
named('ContainerGitHubCreateInput', createContainerFromGitHubInput)
named('ContainerPatch', patchContainerInput)
named('ContainerExecInput', containerExecInput)

export const ApiKey = named(
  'ApiKey',
  z.looseObject({
    id: z.string(),
    label: z.string(),
    scopes: z.array(z.string()),
    createdAt: timestamp,
    expiresAt: timestamp,
    revokedAt: timestamp,
    lastUsedAt: timestamp,
  }),
  'Operator API key metadata. The token hash is never returned.'
)

export const MemberApiKey = named(
  'MemberApiKey',
  z.looseObject({
    id: z.string(),
    login: z.string(),
    label: z.string(),
    prefix: z.string(),
    scopes: z.array(z.string()),
    teams: z.array(z.string()).nullable(),
    createdAt: timestamp,
    expiresAt: timestamp,
    revokedAt: timestamp,
    lastUsedAt: timestamp,
  }),
  'Member API key metadata. Only the display prefix is stored and returned; the token hash and plaintext never are.'
)

export const MemberApiKeyPolicy = named(
  'MemberApiKeyPolicy',
  z.looseObject({
    enabled: z.boolean(),
    maxExpiryDays: z.number().int(),
    maxKeysPerMember: z.number().int(),
    updatedAt: timestamp,
    updatedBy: z.string().nullable(),
  }),
  'Operator policy governing member API keys.'
)

export const ListedCertificate = named(
  'ListedCertificate',
  z.looseObject({
    fingerprint: z.string(),
    resolver: z.string(),
    hostnames: z.array(z.string()),
    matchedHostnames: z.array(z.string()),
    notBefore: z.string(),
    notAfter: z.string(),
    source: z.string(),
    importedAt: z.string(),
    updatedAt: z.string(),
    renewalDue: z.boolean(),
  }),
  'Metadata for an imported certificate. Key bytes are never returned.'
)

export const AcmeImportReport = named(
  'AcmeImportReport',
  z.looseObject({
    dryRun: z.boolean(),
    renewalTakeoverDays: z.number().int(),
    configuredHostnames: z.array(z.string()),
    imported: z.array(
      z.looseObject({
        fingerprint: z.string(),
        resolver: z.string(),
        hostnames: z.array(z.string()),
        matchedHostnames: z.array(z.string()),
        notBefore: z.string(),
        notAfter: z.string(),
        renewalDue: z.boolean(),
      })
    ),
    skipped: z.array(
      z.looseObject({
        code: z.string(),
        message: z.string(),
        resolver: z.string().nullable(),
        declaredHostnames: z.array(z.string()),
      })
    ),
    invalid: z.array(
      z.looseObject({
        code: z.string(),
        message: z.string(),
        resolver: z.string().nullable(),
        declaredHostnames: z.array(z.string()),
      })
    ),
  }),
  'Result of an acme.json import; `imported` lists what was stored, or what a dry run would store.'
)

export const ConsoleSession = named(
  'ConsoleSession',
  z.looseObject({
    id: z.string(),
    current: z.boolean(),
    aal: z.number().int(),
    createdAt: timestamp,
    lastSeenAt: timestamp,
    expiresAt: timestamp,
    idleExpiresAt: timestamp,
    ip: z.string().nullable(),
    userAgent: z.string().nullable(),
  }),
  'Console sign-in session metadata. The session token is never returned after sign-in.'
)

export const SessionPrincipal = z.looseObject({
  kind: z.enum(['admin', 'member']),
  login: z.string(),
})

export const Invite = z.looseObject({
  id: z.string(),
  email: z.string(),
  platformRole: z.enum(['admin', 'member']),
  teamId: z.string().nullable(),
  teamRole: z.enum(['deployer', 'viewer']).nullable(),
  status: z.enum(['pending', 'accepted', 'revoked', 'expired']),
  createdBy: z.string(),
  createdAt: z.string(),
  expiresAt: z.string(),
  acceptedBy: z.string().nullable(),
  acceptedAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
})
export const User = z.looseObject({
  login: z.string(),
  email: z.string().nullable(),
  displayName: z.string().nullable(),
  role: z.enum(PLATFORM_ROLES),
  disabled: z.boolean(),
  disabledAt: z.string().nullable(),
  hasPassword: z
    .boolean()
    .describe('False while the user still signs in with a legacy credential.'),
  hasSecondFactor: z.boolean(),
  createdAt: z.string().nullable(),
  createdBy: z.string().nullable(),
  lastSignInAt: z.string().nullable(),
  passwordUpdatedAt: z.string().nullable(),
})

export const SecondFactorMethods = z
  .array(z.enum(['passkey', 'totp', 'recovery']))
  .describe(
    'Second-factor methods the principal can use, in the order the console offers them ' +
      '(passkey first). Empty when no factor is enrolled.'
  )

export const Passkey = named(
  'Passkey',
  z.looseObject({
    id: z.string(),
    nickname: z.string().describe('Required; identifies the operator in the audit trail.'),
    createdAt: timestamp,
    lastUsedAt: timestamp.nullable(),
    transports: z.array(z.string()),
    backupEligible: z.boolean(),
    backedUp: z.boolean(),
  }),
  'A registered passkey. Key material and the credential id are never returned.'
)

export const FactorRemoved = z.looseObject({
  removed: z.literal(true),
  lastFactor: z.boolean().describe('True when no second factor is left.'),
  recoveryCodesDeleted: z.number().int(),
  sessionsRevoked: z.number().int(),
})

export const stepUpMode = z.enum(STEP_UP_MODES)

export const StepUpAction = named(
  'StepUpAction',
  z.looseObject({
    id: z.string(),
    label: z.string(),
    risk: z.enum(STEP_UP_RISKS),
    recommended: stepUpMode,
    alwaysProtected: z.boolean(),
    mutation: z.boolean(),
    reserved: z.boolean(),
  }),
  'A cataloged step-up action. `reserved` actions have no route yet; `alwaysProtected` ' +
    'actions cannot be set to `off`.'
)

export const StepUpPolicy = named(
  'StepUpPolicy',
  z.looseObject({
    preset: z.enum([...STEP_UP_PRESETS, 'custom']),
    requireEnrollment: z.enum(REQUIRE_ENROLLMENT),
    requireEnrollmentMin: z.enum(['off', 'admin']),
    signInRequired: z.boolean(),
    graceMinutes: z.number().int(),
    memberBearerAllowed: z.boolean(),
    actions: z.record(z.string(), stepUpMode),
    updatedAt: timestamp,
    updatedBy: z.string().nullable(),
  }),
  'Effective step-up policy: every cataloged action with its mode. `preset` names the preset ' +
    'whose modes match exactly, otherwise `custom`. `requireEnrollmentMin` is the lowest ' +
    '`requireEnrollment` this installation accepts: `admin` once first-run setup has completed.'
)

export const AlertRule = named(
  'AlertRule',
  z.looseObject({
    ruleId: z.string(),
    teamId: z.string().nullable(),
    name: z.string(),
    bucket: z.enum(['host', 'cell', 'container', 'worker', 'tenant', 'resource']),
    metric: z.string(),
    denominatorMetric: z.string().nullable(),
    match: z.record(z.string(), z.string()),
    groupBy: z.array(z.string()),
    comparison: z.enum(['gt', 'lt']),
    threshold: z.number(),
    forMs: z.number().int(),
    rate: z.boolean(),
    enabled: z.boolean(),
    createdAt: z.string(),
    updatedAt: z.string(),
  }),
  'User-defined metric alert rule. `teamId: null` marks a platform-global rule ' +
    '(admin token only); team rules are constrained to the container/tenant buckets ' +
    'with the team label forced into `match`.'
)

export const BackupSettings = named(
  'BackupSettings',
  z.looseObject({
    scheduleHours: z.number().int().nullable(),
    retentionCount: z.number().int().nullable(),
    retentionDays: z.number().int().nullable(),
    updatedAt: timestamp,
  }),
  'System (control-plane) backup settings. `null` falls back to the backup-runner env defaults; ' +
    '`scheduleHours: 0` and `retentionDays: 0` turn the schedule / age rule off.'
)

export const BackupDestination = named(
  'BackupDestination',
  z.looseObject({
    id: z.string(),
    name: z.string(),
    type: z.string(),
    endpoint: z.string(),
    bucket: z.string(),
    accessKey: z.string(),
    region: z.string().nullable(),
    prefix: z.string().nullable(),
    enabled: z.boolean(),
    createdAt: z.string(),
    updatedAt: z.string(),
  }),
  'One S3-compatible offsite backup destination. The secret key is write-only and never returned; ' +
    'legacy endpoint userinfo is masked.'
)

export const MtlsCertificate = named(
  'MtlsCertificate',
  z.looseObject({
    certificateId: z.string().regex(/^[a-z0-9]{26}$/),
    name: z.string(),
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    subject: z.string(),
    issuer: z.string(),
    serialNumber: z.string(),
    chainCertificates: z.number().int(),
    notBefore: z.string(),
    notAfter: z.string(),
    status: z.enum(['not-yet-valid', 'active', 'expired']),
    revision: z.number().int(),
    createdAt: z.string(),
    updatedAt: z.string(),
  }),
  'Metadata for one team mTLS client certificate. The certificate chain and private key are never returned; expiry is explicit through `notAfter` and `status`.'
)

export const LogExportDestination = named(
  'LogExportDestination',
  z.union([
    z.looseObject({
      type: z.literal('webhook'),
      url: z.string(),
      secretConfigured: z.literal(true),
    }),
    z.looseObject({
      type: z.literal('s3'),
      endpoint: z.string(),
      bucket: z.string(),
      accessKeyId: z.string(),
      region: z.string(),
      prefix: z.string(),
      secretAccessKeyConfigured: z.literal(true),
    }),
  ]),
  'Public destination metadata. Webhook URLs are masked when they carry query credentials; signing secrets and object-store secret keys are write-only.'
)

export const LogExport = named(
  'LogExport',
  z.looseObject({
    exportId: z.string(),
    teamId: z.string(),
    workerId: z.string().nullable(),
    workerName: z.string().nullable(),
    name: z.string(),
    enabled: z.boolean(),
    destination: LogExportDestination,
    format: z.literal('ndjson'),
    batchIntervalMs: z.number().int(),
    batchSize: z.number().int(),
    startAtMs: z.number().int(),
    cursor: z.string().nullable(),
    cursorTsMs: z.number().int().nullable(),
    nextAttemptAt: timestamp,
    leaseExpiresAt: timestamp,
    consecutiveFailures: z.number().int(),
    lastError: z.string().nullable(),
    lastErrorAt: timestamp,
    lastSuccessAt: timestamp,
    lastDeliveryId: z.string().nullable(),
    lastBatchRecords: z.number().int().nullable(),
    lastBatchBytes: z.number().int().nullable(),
    createdAt: timestamp,
    updatedAt: timestamp,
  }),
  'One team-owned batched worker-log export and its operator-visible delivery state.'
)

export const RegistryCredential = named(
  'RegistryCredential',
  z.looseObject({
    credentialRef: z.string().regex(/^rc_[0-9a-f]{24}$/),
    name: z.string(),
    registry: z.string(),
    username: z.string(),
    repositoryPrefix: z.string(),
    revision: z.number().int(),
    createdAt: z.string(),
    updatedAt: z.string(),
    usedBy: z
      .array(
        z.looseObject({
          kind: z.enum(['container', 'worker']),
          cellId: z.string(),
          name: z.string(),
        })
      )
      .optional(),
  }),
  'One team registry credential for private container images. The password is write-only and never returned.'
)

export const VolumeBackup = named(
  'VolumeBackup',
  z.looseObject({
    id: z.string(),
    volumeId: z.string(),
    teamId: z.string(),
    cellId: z.string(),
    containerId: z.string(),
    volumeName: z.string(),
    containerName: z.string(),
    opId: z.string().nullable(),
    kind: z.enum(['manual', 'scheduled', 'pre-deploy', 'host-change', 'migration']),
    status: z.enum(['PENDING', 'RUNNING', 'UPLOADING', 'DONE', 'FAILED', 'EXPIRED']),
    destinationId: z.string().nullable(),
    objectKey: z.string().nullable(),
    bytes: z.number().int().nullable(),
    sha256: z.string().nullable(),
    stoppedContainer: z.boolean().nullable(),
    error: z.string().nullable(),
    errorCode: z
      .string()
      .nullable()
      .describe('`E_VOLUME_BACKUP_*` from the cell or `OF_VOLUME_BACKUP_*` from the plane.'),
    createdAt: z.string(),
    startedAt: timestamp,
    finishedAt: timestamp,
    deletedAt: timestamp,
    protected: z.boolean(),
    protectedAt: timestamp,
    protectedBy: z.string().nullable(),
    payloadKind: z.string(),
    payloadFacts: z.looseObject({}),
  }),
  'One container volume backup attempt. The archive is tar + zstd, age-encrypted.'
)

export const VolumeRestore = named(
  'VolumeRestore',
  z.looseObject({
    id: z.string(),
    backupId: z.string(),
    volumeId: z.string(),
    teamId: z.string(),
    sourceCellId: z.string(),
    targetCellId: z.string(),
    containerId: z.string(),
    volumeName: z.string(),
    containerName: z.string(),
    status: z.enum([
      'PREPARE_PENDING',
      'PREPARING',
      'READY',
      'APPLY_PENDING',
      'APPLYING',
      'DONE',
      'FAILED',
      'EXPIRED',
    ]),
    destinationId: z.string().nullable(),
    objectKey: z.string(),
    bytes: z.number().int(),
    sha256: z.string(),
    payloadKind: z.string(),
    payloadFacts: z.looseObject({}),
    validation: z.string(),
    applyMode: z.enum(['swap-existing', 'require-empty']),
    recipientPublicKey: z.string(),
    preRestoreGraceDays: z.number().int(),
    prepareOpId: z.string(),
    applyOpId: z.string().nullable(),
    stageId: z.string().nullable(),
    prepareResult: z.unknown().nullable(),
    applyResult: z.unknown().nullable(),
    confirmedBy: z.string().nullable(),
    confirmedAt: timestamp,
    error: z.string().nullable(),
    errorCode: z
      .string()
      .nullable()
      .describe('`E_VOLUME_RESTORE_*` from the cell or `OF_VOLUME_RESTORE_*` from the plane.'),
    createdAt: z.string(),
    startedAt: timestamp,
    preparedAt: timestamp,
    applyStartedAt: timestamp,
    finishedAt: timestamp,
  }),
  'One staged container volume restore. Prepare validates the verified archive into cell-owned staging; ' +
    'apply exists only after explicit confirmation and swaps the staged content into the target volume.'
)

export const VolumeBackupPolicy = named(
  'VolumeBackupPolicy',
  z.looseObject({
    enabled: z.boolean(),
    intervalHours: z.number().int().nullable(),
    dailyAtUtc: z.number().int().nullable(),
    stopContainer: z.boolean(),
    beforeDeploy: z.boolean(),
    beforeDeployMode: z.enum(['always', 'image-major']),
    retentionCount: z.number().int(),
    retentionDays: z.number().int(),
    destinationId: z.string().nullable(),
    nextRunAt: timestamp,
    updatedAt: z.string(),
    updatedBy: z.string().nullable(),
  }),
  'Scheduled backup policy of one container volume.'
)

export const BackupableVolume = named(
  'BackupableVolume',
  z.looseObject({
    volumeId: z.string(),
    teamId: z.string(),
    cellId: z.string(),
    containerId: z.string(),
    containerName: z.string(),
    name: z.string(),
    sizeGb: z.number(),
    usedBytes: z
      .number()
      .nullable()
      .describe('Bytes in use on disk as last reported by the cell; null before the first report.'),
    usedBytesAt: timestamp,
    mountPath: z.string().nullable(),
    templateId: z.string().nullable(),
    deleted: z.boolean(),
    purged: z.boolean(),
    capability: z.boolean(),
    defaultStopContainer: z.boolean(),
    policy: VolumeBackupPolicy.nullable(),
    lastBackup: VolumeBackup.nullable(),
    lastSuccessAt: timestamp,
    active: z.boolean(),
  }),
  'A container volume with its backup policy and latest backup.'
)

export const Identity = named(
  'Identity',
  z.looseObject({
    login: z.string(),
    authType: z.enum(['master', 'member', 'api-key', 'member-key']),
    key: z
      .looseObject({
        id: z.string(),
        label: z.string(),
        scopes: z.array(z.string()),
        createdAt: timestamp,
        expiresAt: timestamp,
        lastUsedAt: timestamp,
      })
      .optional(),
  }),
  'The authenticated principal. `key` is present only for API-key callers.'
)

export const Team = named(
  'Team',
  z.looseObject({
    teamId: z.string(),
    name: z.string(),
    plan: z.string().nullable(),
    createdAt: timestamp,
    allowMemberContainerDeploy: z.boolean(),
    workers: z.number().int().optional(),
    quotas: z
      .looseObject({
        requestsMonth: z.number().nullable(),
        cpuMsMonth: z.number().nullable(),
        workersMax: z.number().nullable(),
        previewsMax: z.number().nullable().optional(),
        appPreviewsMax: z
          .number()
          .optional()
          .describe('Concurrent live standalone-app previews for the team; zero disables them.'),
        uploadStorageBytes: z
          .number()
          .nullable()
          .optional()
          .describe(
            'Compressed build-context bytes retained across uploads; null uses the platform default, zero disables uploads.'
          ),
        buildConcurrency: z
          .number()
          .nullable()
          .optional()
          .describe(
            'Concurrent non-terminal image builds; null uses the platform default, zero disables builds.'
          ),
        buildsMonth: z
          .number()
          .nullable()
          .optional()
          .describe(
            'Image builds admitted per UTC month; null uses the platform default, zero disables builds.'
          ),
        buildMinutesMonth: z
          .number()
          .nullable()
          .optional()
          .describe(
            'Build minutes per UTC month including the enqueue estimate; null uses the platform default, zero disables builds.'
          ),
        imageStorageBytes: z
          .number()
          .nullable()
          .optional()
          .describe(
            'Unique referenced image blob bytes retained for the team, checked at build completion before activation; null uses the platform default, zero disables the completion check.'
          ),
      })
      .optional(),
  })
)

export const Environment = named(
  'Environment',
  z.looseObject({
    environmentId: z.string(),
    name: z.string(),
    egressMode: z.enum(['internet', 'none']),
    createdAt: timestamp,
    updatedAt: timestamp,
    resourceCount: z.number().int().optional(),
  })
)

export const Project = named(
  'Project',
  z.looseObject({
    projectId: z.string(),
    teamId: z.string(),
    name: z.string(),
    createdAt: timestamp,
    updatedAt: timestamp,
    environments: z.array(Environment),
    resourceCount: z.number().int().optional(),
  })
)

export const DeploymentStatePointer = named(
  'DeploymentStatePointer',
  z.looseObject({
    revision: z.number().int(),
    path: z
      .string()
      .describe(
        'Worker deployment-state URL carrying the exact `?revision=` query; poll it until `readiness.hostnameReady` is true and `readiness.versionId` matches the deployed version, or until the publication reaches a failed state.'
      ),
  }),
  'Pointer to the publication/readiness poll for a deployment mutation.'
)

export const WorkerPendingTemplate = named(
  'WorkerPendingTemplate',
  z.looseObject({
    name: z.string(),
    attemptId: z.string(),
    deploy: z.looseObject({
      method: z.literal('POST'),
      path: z.string().describe('Concrete template-deployment URL for this Worker.'),
      body: z.looseObject({ attemptId: z.string() }),
    }),
  }),
  'Stored template creation attempt and the exact call required to finish it.'
)

export const Worker = named(
  'Worker',
  z.looseObject({
    workerId: z.string(),
    teamId: z.string(),
    clusterId: z.string(),
    name: z.string(),
    runtime: z.string(),
    status: z.enum(['ACTIVE', 'PENDING_TEMPLATE', 'SUSPENDED', 'DELETED']),
    activeVersionId: z
      .string()
      .nullable()
      .describe(
        'The primary serving version: the highest-percentage traffic-split member, or the single active version.'
      ),
    trafficSplit: z
      .array(
        z.looseObject({
          versionId: z.string(),
          percentage: z.number().int().min(1).max(100),
        })
      )
      .nullable()
      .describe(
        'Gradual deployment: the weighted versions sharing traffic, percentages totalling 100. Null in the single-active-version model.'
      ),
    entrypoint: z.string(),
    compatibilityDate: z.string(),
    statusReason: z.string().nullable(),
    deployedAt: timestamp,
    pendingTemplate: WorkerPendingTemplate.optional(),
  })
)

export const WorkerVersion = named(
  'WorkerVersion',
  z.looseObject({
    id: z.string().describe('Legacy alias of `rowId`, kept for compatibility.'),
    rowId: z
      .string()
      .describe(
        'Immutable UUID row identifier of the version, distinct from the user-visible `versionId`.'
      ),
    workerId: z.string(),
    versionId: z
      .string()
      .describe('User-visible immutable version identifier, usually generated as v-<hex>.'),
    bundleSha256: z.string(),
    bundleBytes: z.number(),
    mainModule: z.string(),
    compatibilityDate: z.string(),
    compatibilityFlags: z.array(z.string()),
    status: z.enum(['UPLOADED', 'ACTIVE', 'SUPERSEDED', 'FAILED']),
    statusReason: z.string().nullable(),
    createdAt: z.string(),
    keepVars: z.boolean().optional(),
    bindings: z.array(z.looseObject({})),
  }),
  'An immutable Worker version. Additional configuration fields are returned verbatim.'
)

export const WorkerVersionState = named(
  'WorkerVersionState',
  WorkerVersion.extend({
    isActive: z
      .boolean()
      .describe('True only when this version is selected and the worker itself is ACTIVE.'),
  }),
  'A Worker version as returned by worker detail and version-list reads, including the serving-state marker.'
)

export const KvNamespace = named(
  'KvNamespace',
  z.looseObject({
    namespaceId: z.string(),
    physicalId: z.string(),
    teamId: z.string(),
    clusterId: z.string(),
    title: z.string(),
    sharedStorage: z.boolean(),
    createdAt: z.string(),
  })
)

const R2MountTarget = z.union([
  z.looseObject({
    type: z.literal('s3'),
    bucket: z.string(),
    prefix: z.string(),
    region: z.string(),
  }),
  z.looseObject({
    type: z.literal('cloudflare-r2'),
    bucket: z.string(),
    prefix: z.string(),
    accountId: z.string(),
    jurisdiction: z.string(),
  }),
])

export const R2Bucket = named(
  'R2Bucket',
  z.looseObject({
    team_id: z.string(),
    cluster_id: z.string(),
    bucket_name: z.string(),
    bucket_id: z.string(),
    created_at: z.string(),
    shared_storage: z.boolean(),
    public_access: z.boolean(),
    backend: R2MountTarget.nullable(),
    backend_state: z.enum(['pending', 'ready', 'failed', 'detaching']).nullable(),
    last_probe: z.string().nullable().optional(),
    checked_at: timestamp.optional(),
    domains: z.array(z.string()).optional(),
  })
)

export const D1Database = named(
  'D1Database',
  z.looseObject({
    database_id: z.string(),
    team_id: z.string(),
    cluster_id: z.string(),
    name: z.string(),
    created_at: z.string(),
  })
)

export const K2Stream = named(
  'K2Stream',
  z.looseObject({
    stream_id: z.string(),
    team_id: z.string(),
    cluster_id: z.string(),
    name: z.string(),
    created_at: z.string(),
  })
)

export const K2Subscription = named(
  'K2Subscription',
  z.looseObject({
    id: z.string(),
    name: z.string(),
    startAt: z.enum(['earliest', 'latest']),
    createdMs: z.number(),
  }),
  'One K2 subscription: an independent read pointer over a stream, immutable after creation.'
)

export const K2Batch = named(
  'K2Batch',
  z.looseObject({
    batchId: z.string().nullable(),
    leasedUntilMs: z.number().nullable(),
    records: z.array(
      z.looseObject({
        seq: z.number(),
        timestampMs: z.number(),
        content: z.string(),
        headers: z.record(z.string(), z.string()),
      })
    ),
  }),
  'One leased K2 batch. Record content is standard base64, matching the Cloudflare K2 consume response.'
)

export const VectorizeIndex = named(
  'VectorizeIndex',
  z.looseObject({
    index_id: z.string(),
    team_id: z.string(),
    cluster_id: z.string(),
    name: z.string(),
    dimensions: z.number().int(),
    metric: z.enum(['cosine', 'euclidean', 'dot-product']),
    created_at: z.string(),
  })
)

export const PgTenant = named(
  'PgTenant',
  z.looseObject({
    pg_id: z.string(),
    team_id: z.string(),
    cluster_id: z.string(),
    name: z.string(),
    endpoint: z.string(),
    tenant_slug: z.string(),
    read_only: z.boolean(),
    created_at: z.string(),
    credentialConfigured: z.boolean(),
  }),
  'Tenant-controlled PostgreSQL configuration. The credential token itself is write-only.'
)

export const WorkerApiToken = named(
  'WorkerApiToken',
  z.looseObject({
    id: z.string(),
    label: z.string(),
    scopes: z.array(z.enum(['logs:read', 'metrics:read', 'code:deploy'])),
    createdAt: z.string(),
    expiresAt: z.string(),
    revokedAt: timestamp,
  }),
  'Per-worker API token metadata. The token plaintext and hash are never returned.'
)

export const DoMigrationClass = z.looseObject({
  workerId: z.string(),
  className: z.string(),
  uniqueKey: z.string().nullable(),
  enableSql: z.boolean(),
  transferFromWorkerId: z.string().nullable(),
})

export const RetentionReport = named(
  'RetentionReport',
  z.looseObject({
    gitStageLogsDeleted: z.number().int(),
    logsDeleted: z.number().int(),
    d1OpsDeleted: z.number().int(),
    cellOpsDeleted: z.number().int(),
    expiredD1OpsDeleted: z.number().int(),
    expiredCellOpsDeleted: z.number().int(),
    browserRunTokensScrubbed: z.number().int(),
    resourceHistoryDeleted: z.number().int(),
    metricsDeleted: z.number().int(),
    assetManifestsDeleted: z.number().int(),
    assetObjectsDeleted: z.number().int(),
    browserArtifactsDeleted: z.number().int(),
    d1TransferArtifactsDeleted: z.number().int(),
    containerUploadsDeleted: z.number().int(),
    containerUploadObjectsDeleted: z.number().int(),
    publicationsDeleted: z.number().int(),
    publicationsTruncated: z.boolean(),
    versionsDeleted: z.number().int(),
    bundleObjectsDeleted: z.number().int(),
    gitDeploymentsDeleted: z.number().int(),
    gitWebhookDeliveriesDeleted: z.number().int(),
    d1QueryBucketsDeleted: z.number().int(),
    d1QueryShapesDeleted: z.number().int(),
    truncated: z.boolean(),
    truncatedTables: z.array(z.string()),
    auditEventsDeleted: z.number().int(),
    trafficMinuteDeleted: z.number().int(),
    trafficDayDeleted: z.number().int(),
    buildImagesDeleted: z.number().int(),
    buildImagesAlreadyGone: z.number().int(),
    buildImageDeleteFailures: z.number().int(),
    imageBuildsDeleted: z.number().int(),
    buildStageLogsDeleted: z.number().int(),
  })
)

export const D1Insight = named(
  'D1Insight',
  z.looseObject({
    queryHash: z.string(),
    source: z.enum(['worker', 'console', 'migration', 'internal', 'unknown']),
    shape: z
      .string()
      .describe(
        'Literal-free normalized statement: literals and bound parameters are replaced by `?` before leaving the data plane. Schema identifiers (table/column names) remain visible.'
      ),
    count: z.number().int(),
    errors: z.number().int(),
    rowsRead: z.number().int(),
    rowsWritten: z.number().int(),
    avgRowsRead: z.number(),
    avgRowsWritten: z.number(),
    totalDurationMs: z.number(),
    avgDurationMs: z
      .number()
      .nullable()
      .describe('Mean over completed statements only; null when every observation errored.'),
    p99Ms: z
      .number()
      .nullable()
      .describe(
        'Histogram approximation capped by the observed maximum; null when no completed statement resolves inside the fixed bucket layout.'
      ),
    p99Approximate: z.literal(true),
    maxDurationMs: z.number(),
    lastSeenMs: z.number().int(),
  }),
  'One normalized query shape aggregated over the requested window.'
)

export const Queue = named(
  'Queue',
  z.looseObject({
    queue_id: z.string(),
    team_id: z.string(),
    cluster_id: z.string(),
    name: z.string(),
    delivery_delay_seconds: z.number().int().nullable(),
    http_pull: z.boolean(),
    http_max_retries: z.number().int(),
    http_dead_letter_queue: z.string().nullable(),
    http_dead_letter_queue_id: z.string().nullable(),
    created_at: z.string(),
  })
)

export const Hyperdrive = named(
  'Hyperdrive',
  z.looseObject({
    hyperdrive_id: z.string(),
    team_id: z.string(),
    cluster_id: z.string(),
    name: z.string(),
    origin: z.string(),
    credentialConfigured: z.boolean(),
  }),
  'Hyperdrive configuration. The origin is masked and credentials are never returned.'
)

/** TLS verdict fields as embedded on hostname rows. Never-probed rows omit
 * the whole field set rather than claiming a state. */
export const tlsHostnameFields = {
  tlsStatus: z.enum(['ACTIVE', 'PENDING', 'FAILED']).nullable().optional(),
  tlsError: z.string().nullable().optional(),
  tlsErrorKind: z.string().nullable().optional(),
  tlsCheckedAt: timestamp.optional(),
  certExpiresAt: timestamp.optional(),
  tlsActionRequired: z.boolean().optional(),
  tlsNextRetryAt: timestamp.optional(),
  tlsStale: z
    .boolean()
    .optional()
    .describe(
      'Only present when the sweep is enabled; true means the verdict is over three sweep intervals old.'
    ),
}

export const TlsCheckResult = z.looseObject({
  hostname: z.string(),
  cached: z
    .boolean()
    .describe('True when the stored verdict was fresh enough that no new handshake ran.'),
  tlsStatus: z.enum(['ACTIVE', 'PENDING', 'FAILED']).nullable(),
  tlsError: z.string().nullable(),
  tlsErrorKind: z.string().nullable(),
  tlsCheckedAt: timestamp,
  certExpiresAt: timestamp,
  tlsActionRequired: z.boolean(),
  tlsNextRetryAt: timestamp,
  tlsStale: z.boolean().optional(),
})

export const DomainConnectOffer = z.looseObject({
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
})

export const ContainerHostname = z.looseObject({
  hostname: z.string(),
  portName: z.string(),
  status: z.string(),
  kind: z.string(),
  preemption: z
    .boolean()
    .optional()
    .describe(
      'True when this is the caller’s unverified preemption challenge against an existing pending claim, not a held hostname claim.'
    ),
  verification: z
    .looseObject({ name: z.string(), value: z.string(), expiresAt: timestamp })
    .optional(),
  ...tlsHostnameFields,
})

export const WorkerHostname = z.looseObject({
  hostname: z.string(),
  status: z.string(),
  kind: z.string(),
  preemption: z
    .boolean()
    .optional()
    .describe(
      'True when this is the caller’s unverified preemption challenge against an existing pending claim, not a held hostname claim.'
    ),
  verificationToken: z
    .string()
    .optional()
    .describe(
      'TXT value the caller must publish at `_openflare.<hostname>` while verification is pending.'
    ),
  verificationExpiresAt: timestamp.optional(),
  ...tlsHostnameFields,
})

export const TrafficAnalyticsSettings = named(
  'TrafficAnalyticsSettings',
  z.looseObject({
    projectId: z.string(),
    projectName: z.string(),
    topPathsEnabled: z.boolean(),
    updatedAt: timestamp,
  }),
  'Per-project Top Paths opt-in. A missing row means off.'
)

export const TrafficAnalytics = named(
  'TrafficAnalytics',
  z.looseObject({
    teamId: z.string(),
    hostname: z.string().nullable(),
    from: z.number().int(),
    to: z.number().int(),
    granularity: z.enum(['minute', 'hour', 'day']),
    approximate: z.boolean(),
    topPathsEnabled: z.boolean(),
    totals: z.looseObject({
      requests: z.number().int(),
      bytesIn: z.number().int(),
      bytesOut: z.number().int(),
      visitors: z.number().int(),
      requestsByStatus: z.looseObject({
        '1xx': z.number().int(),
        '2xx': z.number().int(),
        '3xx': z.number().int(),
        '4xx': z.number().int(),
        '5xx': z.number().int(),
      }),
      requestsByMethod: z.looseObject({
        GET: z.number().int(),
        HEAD: z.number().int(),
        POST: z.number().int(),
        PUT: z.number().int(),
        PATCH: z.number().int(),
        DELETE: z.number().int(),
        OPTIONS: z.number().int(),
        OTHER: z.number().int(),
      }),
    }),
    points: z.array(
      z.looseObject({
        t: z.number().int(),
        requests: z.number().int(),
        bytesIn: z.number().int(),
        bytesOut: z.number().int(),
        visitors: z.number().int(),
        status: z.looseObject({
          '1xx': z.number().int(),
          '2xx': z.number().int(),
          '3xx': z.number().int(),
          '4xx': z.number().int(),
          '5xx': z.number().int(),
        }),
        methods: z.looseObject({
          GET: z.number().int(),
          HEAD: z.number().int(),
          POST: z.number().int(),
          PUT: z.number().int(),
          PATCH: z.number().int(),
          DELETE: z.number().int(),
          OPTIONS: z.number().int(),
          OTHER: z.number().int(),
        }),
        approximate: z.boolean(),
      })
    ),
    hosts: z.array(
      z.looseObject({
        hostname: z.string(),
        requests: z.number().int(),
        bytesIn: z.number().int(),
        bytesOut: z.number().int(),
        visitors: z.number().int(),
        approximate: z.boolean(),
      })
    ),
    topPaths: z.array(
      z.looseObject({
        path: z.string(),
        requests: z.number().int(),
        bytesOut: z.number().int(),
      })
    ),
    topCountries: z.array(z.looseObject({ country: z.string(), requests: z.number().int() })),
  }),
  'Per-hostname traffic analytics. `approximate` is true when a cardinality cap was hit. ' +
    'Visitors are salted daily hashes: one visitor per UTC day, never linkable across days.'
)

export const ContainerPublicPort = named(
  'ContainerPublicPort',
  z.looseObject({
    portName: z.string(),
    hostPort: z.number().int(),
    address: z
      .string()
      .nullable()
      .describe('Public address of the cell; null when the cell has no public TCP pool.'),
    allowCidrs: z.array(z.string()),
    showUnverifiedConnection: z.boolean().optional(),
    openToInternet: z.boolean(),
    status: z.enum(['ACTIVE', 'SUSPENDED']),
    listener: z.looseObject({ state: z.string(), error: z.string().nullable() }).nullable(),
    createdBy: z.string().nullable(),
    createdAt: timestamp,
    updatedAt: timestamp,
  }),
  'Raw TCP exposure of a container tcp port on the cell public address (no TLS).'
)

export const TemplateConnection = z.looseObject({
  internal: z.string(),
  public: z.string().nullable(),
  cli: z.string(),
})

export const ContainerSecretReveal = named(
  'ContainerSecretReveal',
  z.looseObject({
    name: z.string().describe('Template password environment variable name.'),
    value: z.string().describe('The decrypted platform-generated password.'),
    connection: TemplateConnection.nullable().describe(
      'Connection strings rendered with the real password.'
    ),
  }),
  'On-demand reveal of a platform-generated template database password. ' +
    'This response carries secret material and is never cached.'
)

export const ContainerPostgresTlsCa = named(
  'ContainerPostgresTlsCa',
  z.looseObject({
    fileName: z.string().describe('Suggested PEM file name.'),
    pem: z.string().describe('PEM-encoded platform PostgreSQL CA certificate.'),
  }),
  'Downloadable CA bundle for verified public PostgreSQL template connections.'
)

export const ContainerWarning = named(
  'ContainerWarning',
  z.looseObject({
    code: z.string(),
    message: z.string(),
  }),
  'Advisory note on a create response; it never blocks or changes the create. ' +
    '`container_no_hostname` means the container declares an http port but claimed no hostname, ' +
    'so no route reaches it until a custom domain is attached or it is recreated with `autoDomain`.'
)

export const ContainerStackMembership = named(
  'ContainerStackMembership',
  z.looseObject({
    id: z.string().describe('Durable control-plane stack identifier.'),
    sourceKind: z.enum(['catalog', 'compose']),
    source: z
      .string()
      .describe(
        'Catalog template id for catalog stacks, or compose project name for compose imports.'
      ),
    serviceKey: z.string().describe('Service key from the catalog template or compose file.'),
    primary: z
      .boolean()
      .describe('Whether this service is the primary service of a catalog stack.'),
    dependsOn: z.array(z.string()).describe('Service keys this service depends on.'),
    sharedValues: z
      .array(
        z.looseObject({
          valueId: z.string().describe('Stable id used by the shared-value rotation endpoint.'),
          helper: z.string().describe('Catalog generated-value helper, for example `password`.'),
          sensitive: z.boolean(),
          references: z.array(
            z.looseObject({
              kind: z.enum(['env', 'secret']),
              key: z.string(),
            })
          ),
        })
      )
      .describe('Generated values this container still references; never includes plaintext.'),
  }),
  'Durable membership of one container in a multi-service catalog or compose stack.'
)

export const ContainerStackSharedValueRotation = named(
  'ContainerStackSharedValueRotation',
  z.looseObject({
    stackId: z.string(),
    valueId: z.string(),
    generated: z.boolean().describe('True when the plane generated the replacement value.'),
    value: z
      .string()
      .optional()
      .describe(
        'Server-generated replacement value, returned once. Absent for caller-supplied values.'
      ),
    rotated: z.array(
      z.looseObject({
        service: z.string(),
        name: z.string(),
        cellId: z
          .string()
          .describe('Cell the member is placed on; members that migrated cells rotate in place.'),
        containerId: z.string(),
        deploymentId: z.string(),
        revision: z.number().int().nullable(),
        references: z.array(z.looseObject({ kind: z.enum(['env', 'secret']), key: z.string() })),
      })
    ),
  }),
  'Result of rotating a generated value shared by containers in one stack.'
)

export const Container = named(
  'Container',
  z.looseObject({
    containerId: z.string(),
    name: z.string(),
    teamId: z.string(),
    cellId: z.string(),
    projectName: z.string(),
    environmentName: z.string(),
    environmentId: z.string(),
    status: z.enum(['ACTIVE', 'BUILDING', 'ERROR', 'STOPPED']),
    activeDeploymentId: z.string().nullable(),
    rollbackRetention: z.number().int(),
    spec: z.looseObject({}).nullable(),
    hostnames: z.array(ContainerHostname),
    publicPorts: z.array(ContainerPublicPort),
    template: z
      .looseObject({
        id: z.string(),
        major: z.string(),
        unverifiedConnectionPort: z.string().nullable().optional(),
        passwordEnv: z
          .string()
          .nullable()
          .describe(
            'Environment variable name of the platform-generated password; metadata only, never its value.'
          ),
        connection: TemplateConnection.nullable().describe(
          'Connection strings with the password masked.'
        ),
      })
      .nullable()
      .describe('Set when the container was created from a template.'),
    stack: ContainerStackMembership.nullable().describe(
      'Set when the container belongs to a multi-service catalog or compose stack.'
    ),
    secrets: z.array(z.string()),
    runtime: z.looseObject({}).nullable(),
    createdAt: timestamp,
    updatedAt: timestamp,
  })
)

export const ContainerUpload = named(
  'ContainerUpload',
  z.looseObject({
    uploadId: z.string().regex(/^upl_[0-9a-f]{24}$/),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    bytes: z.number().int().nonnegative(),
    expiresAt: z.string(),
  }),
  'A short-lived compressed build-context upload. Context bytes are never returned.'
)

export const ContainerBuildEnvironment = named(
  'ContainerBuildEnvironment',
  z.looseObject({
    revision: z.string(),
    variables: z.array(
      z.looseObject({
        name: z.string(),
        secret: z.boolean(),
        value: z.string().optional(),
      })
    ),
  }),
  'Per-app sealed build environment. Secret entries carry only their name and `secret: true`; their values are never returned.'
)

export const ContainerBuildSummary = named(
  'ContainerBuildSummary',
  z.looseObject({
    buildId: z.string().regex(/^bld_[0-9a-f]{24}$/),
    status: z.enum([
      'QUEUED',
      'PREPARING',
      'BUILDING',
      'PUSHING',
      'SUCCEEDED',
      'FAILED',
      'CANCELED',
      'SUPERSEDED',
    ]),
    strategy: appBuildStrategyPreferenceSchema.describe(
      'Resolved strategy once the runner reports it; `auto` while an auto build is queued or running.'
    ),
    strategyVersion: z.string(),
    strategyPreference: appBuildStrategyPreferenceSchema.describe(
      'Strategy requested at enqueue (`auto`, `dockerfile` or `generated`).'
    ),
    framework: appBuildFrameworkSchema
      .nullable()
      .describe('Detected or override framework; null until known.'),
    templateId: z
      .string()
      .nullable()
      .describe(
        'Generated-Dockerfile template id reported by the runner; null for dockerfile builds.'
      ),
    detection: appBuildDetectionSchema
      .nullable()
      .describe('Bounded detection evidence reported by the runner; null until reported.'),
    evidence: z
      .array(z.string())
      .describe('Detection evidence strings; empty until the runner reports detection.'),
    baseImages: z
      .array(appBuildBaseImageSchema)
      .describe(
        'Base images pinned to registry digests in the generated Dockerfile; empty for dockerfile builds.'
      ),
    overrides: appBuildOverridesSchema.describe(
      'Validated app-build overrides stored at enqueue (empty object when none were supplied).'
    ),
    dockerfilePath: z.string(),
    target: z.string().nullable(),
    buildArgs: z.record(z.string(), z.string()),
    sourceKind: z.enum(['upload', 'github']),
    sourceRef: z.string().regex(/^[0-9a-f]{64}$/),
    sourceCommit: z
      .string()
      .regex(/^[0-9a-f]{40}$/)
      .nullable()
      .describe('Exact commit the context was packed from; set only for github builds.'),
    sourceBytes: z.number().int().nonnegative(),
  }),
  'An image build with its requested strategy, validated overrides and runner-reported detection. The effective Dockerfile is served by the deployment dockerfile download route, never inline.'
)

export const ContainerBuild = named(
  'ContainerBuild',
  ContainerBuildSummary.extend({
    expiresAt: z.string().describe('Expiry of the referenced build-context upload.'),
  }),
  'A queued or running image build. The response shape is currently returned when the build is enqueued.'
)

export const ContainerBuildStageLogSummary = named(
  'ContainerBuildStageLogSummary',
  z.looseObject({
    attempt: z.number().int().positive(),
    stage: z.enum(['prepare', 'build', 'push']),
    truncated: z.boolean(),
    bytes: z.number().int().nonnegative(),
    createdAt: timestamp,
  }),
  'Summary of one retained, already-redacted image-build stage capture.'
)

export const ContainerBuildStageLog = named(
  'ContainerBuildStageLog',
  z.looseObject({
    attempt: z.number().int().positive(),
    stage: z.enum(['prepare', 'build', 'push']),
    truncated: z.boolean(),
    bytes: z.number().int().nonnegative(),
    createdAt: timestamp,
    stdout: z.string(),
    stderr: z.string(),
  }),
  'One retained, already-redacted image-build stage capture.'
)

export const AppGitDeployment = named(
  'AppGitDeployment',
  z.looseObject({
    provider: z.string(),
    repository: z.string(),
    branch: z.string(),
    commitSha: z.string(),
    commitMessage: z.string().nullable(),
    authorLogin: z.string().nullable(),
    actorLogin: z.string().nullable(),
    sourceJobId: z.string(),
    rootDirectory: z.string(),
    dockerfilePath: z.string().nullable(),
  }),
  'Immutable GitHub source provenance for one git-built standalone app deployment.'
)

export const CatalogTemplateStatus = z.enum([
  'compatible-current',
  'blocked-platform',
  'unsupported-network',
  'unsupported-by-design',
  'invalid-upstream',
])

export const CatalogDiagnosticSeverity = z.enum(['platform', 'hard', 'network', 'invalid'])

export const CatalogUnavailableReason = z.enum([
  'blocked-platform',
  'unsupported-network',
  'unsupported-by-design',
  'invalid-upstream',
  'standalone_containers_unsupported',
  'container_tcp_ports_unsupported',
])

export const CatalogTemplateReason = named(
  'CatalogTemplateReason',
  z.looseObject({
    severity: CatalogDiagnosticSeverity,
    code: z.string(),
    message: z.string(),
    service: z.string().optional(),
    directive: z.string().optional(),
    optional: z.boolean().optional(),
  }),
  'Machine-readable compatibility diagnostic. `optional` marks a capability the bundle flags as non-essential.'
)

export const CatalogTemplateSummary = named(
  'CatalogTemplateSummary',
  z.looseObject({
    id: z.string(),
    name: z.string(),
    version: z.string().optional(),
    description: z.string(),
    logo: z.string().nullable(),
    tags: z.array(z.string()),
    status: CatalogTemplateStatus,
    verification: z
      .string()
      .describe('Bundles serve `not-run`; static compatibility is not runtime evidence.'),
    serviceCount: z.number().int(),
    multiService: z.boolean(),
    available: z.boolean(),
    unavailableReason: CatalogUnavailableReason.optional(),
    reasons: z.array(CatalogTemplateReason),
  }),
  'One entry of the application template catalog as offered by this cell.'
)

export const CatalogTemplateFeatures = z.looseObject({
  serviceCount: z.number().int(),
  activeServiceCount: z.number().int(),
  multiService: z.boolean(),
})

export const CatalogRecipeDetail = z.looseObject({
  image: z.string(),
  ports: z.array(
    z.looseObject({
      name: z.string(),
      containerPort: z.number().int(),
      protocol: z.enum(['http', 'tcp']).optional(),
    })
  ),
  volumes: z.array(
    z.looseObject({
      name: z.string(),
      mountPath: z.string(),
      readOnly: z.boolean(),
      sizeGb: z.number().int(),
    })
  ),
  autoDomain: z.boolean(),
  domainRequests: z.array(
    z.looseObject({
      requestedHost: z.string(),
      portName: z.string(),
      path: z.string().optional(),
    })
  ),
  settings: z.array(
    z.looseObject({
      key: z.string(),
      kind: z.enum(['env', 'secret']),
      sensitive: z.boolean(),
      required: z.boolean(),
      inputPlaceholder: z.boolean(),
      generated: z.boolean(),
      editable: z
        .boolean()
        .describe(
          'False for values derived from the selected template domain, or shared with other services of a stack; they cannot be overridden.'
        ),
      defaultValue: z
        .string()
        .nullable()
        .describe('Display default. Sensitive defaults are null; helper output is symbolic.'),
    })
  ),
})

export const CatalogTemplateDetail = named(
  'CatalogTemplateDetail',
  CatalogTemplateSummary.extend({
    verificationEvidence: z.array(z.unknown()),
    features: CatalogTemplateFeatures,
    diagnostics: z.array(CatalogTemplateReason),
    recipe: CatalogRecipeDetail.optional().describe(
      'Present for single-service `compatible-current` templates; stack templates carry `stack` instead.'
    ),
    stack: z
      .looseObject({
        services: z.array(
          z.looseObject({
            key: z.string(),
            primary: z.boolean(),
            dependsOn: z.array(z.string()),
            recipe: CatalogRecipeDetail,
          })
        ),
      })
      .optional()
      .describe(
        'Present only for multi-service `compatible-current` templates, in bundle order. Each service recipe follows the single-service detail shape; settings embedding a shared or serviceHost token are `editable: false`.'
      ),
  }),
  'Catalog detail with the public settings schema. Secret values and concrete generated helper output are never served.'
)

export const CatalogSource = z.looseObject({
  repository: z.string(),
  revision: z.string(),
  license: z.string(),
  contentSha256: z.string(),
})

export const ContainerDeployment = named(
  'ContainerDeployment',
  z.looseObject({
    deploymentId: z.string(),
    cause: z.string(),
    createdBy: z.string().nullable(),
    createdAt: timestamp,
    active: z.boolean(),
    status: z.enum(['BUILDING', 'ACTIVE', 'FAILED', 'CANCELED', 'SUPERSEDED']),
    source: z.enum(['image', 'upload', 'github']),
    sourceRef: z.string().nullable(),
    buildId: z.string().nullable(),
    error: z
      .looseObject({ code: z.string().nullable(), message: z.string().nullable() })
      .nullable(),
    freezeState: z.enum(['legacy', 'frozen']),
    imageDigest: z.string().nullable(),
    envKeys: z.array(z.string()),
    sourceCommit: z.string().nullable(),
    spec: z.looseObject({}).nullable(),
    tlsAudit: z
      .looseObject({
        version: z.number().int(),
        status: z.enum(['ok', 'failed', 'unknown']),
        error: z.string().nullable(),
        checkedAt: z.string(),
        hostnames: z.array(
          z.looseObject({
            hostname: z.string(),
            status: z.string(),
            error: z.string().nullable(),
            errorKind: z.string().nullable(),
            certExpiresAt: timestamp,
            actionRequired: z.boolean(),
          })
        ),
      })
      .nullable()
      .describe(
        'Post-deploy TLS probe evidence; null when the container had no verified custom hostname or the audit has not completed yet.'
      ),
    preDeployBackups: z.array(
      z.looseObject({
        backupId: z.string(),
        volumeId: z.string(),
        status: z.string(),
        bytes: z.number().int().nullable(),
        sha256: z.string().nullable(),
      })
    ),
  })
)

export const ContainerBuildCancellation = named(
  'ContainerBuildCancellation',
  z.looseObject({
    outcome: z
      .enum(['CANCELED', 'CANCEL_REQUESTED'])
      .describe(
        'CANCELED when a queued build became terminal atomically; CANCEL_REQUESTED when a running build was signaled for runner acknowledgment.'
      ),
    deployment: ContainerDeployment,
    build: z.looseObject({
      buildId: z.string().regex(/^bld_[0-9a-f]{24}$/),
      deploymentId: z.string(),
      status: z.enum([
        'QUEUED',
        'PREPARING',
        'BUILDING',
        'PUSHING',
        'SUCCEEDED',
        'FAILED',
        'CANCELED',
        'SUPERSEDED',
      ]),
      attempt: z.number().int().nonnegative(),
      cancelRequested: z.boolean(),
      supersedeRequested: z.boolean(),
    }),
  }),
  'Result of a user cancellation request for a build-backed container deployment.'
)

/** Deployment view used by the deployment list and upload-deploy responses:
 * the same deployment plus its linked image build (strategy, framework,
 * template id, detection evidence and overrides), or `null` for image
 * deployments. Other deployment responses keep the plain schema. */
export const ContainerDeploymentWithBuild = named(
  'ContainerDeploymentWithBuild',
  ContainerDeployment.extend({
    build: ContainerBuildSummary.nullable().describe(
      'Linked image build with strategy, framework, template id, detection evidence and overrides; null for image deployments.'
    ),
    git: AppGitDeployment.nullable()
      .optional()
      .describe(
        'Source-checkout provenance when the deployment image or its configuration came from a git build.'
      ),
  })
)

export const ContainerRollbackEnvDiff = named(
  'ContainerRollbackEnvDiff',
  z.looseObject({
    frozenWins: z.array(z.string()),
    removedSince: z.array(z.string()),
    addedSince: z.array(z.string()),
  }),
  'Environment keys affected by rollback. Values are never exposed.'
)

export const ContainerRollbackPlan = named(
  'ContainerRollbackPlan',
  z.looseObject({
    activeDeploymentId: z.string().nullable(),
    targetDeploymentId: z.string(),
    rollbackable: z.boolean(),
    mode: z
      .enum(['in-place', 'redeploy-pinned', 're-pull-digest', 'rebuild-from-commit'])
      .nullable(),
    reason: z.string().nullable(),
    explanation: z.string(),
  })
)

export const containerExecFields = {
  execId: z.string(),
  opId: z.string(),
  containerId: z.string(),
  containerName: z.string(),
  command: z.looseObject({}),
  replica: z.number().int().nullable(),
  timeoutMs: z.number().int(),
  status: z.enum(['PENDING', 'RUNNING', 'DONE', 'FAILED', 'EXPIRED']),
  error: z.string().nullable(),
  createdBy: z.string().nullable(),
  createdAt: timestamp,
  startedAt: timestamp,
  finishedAt: timestamp,
}

export const ContainerExecSummary = named(
  'ContainerExecSummary',
  z.looseObject(containerExecFields),
  'A mediated read-only fixed-template container exec operation without its output. Read one operation to get the output.'
)

export const ContainerExec = named(
  'ContainerExec',
  z.looseObject({
    ...containerExecFields,
    result: z
      .looseObject({
        instance: z.string(),
        exitCode: z.number().int(),
        stdoutBase64: z.string(),
        stderrBase64: z.string(),
        stdoutBytes: z.number().int(),
        stderrBytes: z.number().int(),
        stdoutTruncated: z.boolean(),
        stderrTruncated: z.boolean(),
        durationMs: z.number().int(),
      })
      .nullable(),
  }),
  'A mediated read-only fixed-template container exec operation. Output is base64-encoded and bounded (512 KiB stdout, 64 KiB stderr); it may be sensitive application data.'
)

export const ContainerMigrationPublicTcpPlan = named(
  'ContainerMigrationPublicTcpPlan',
  z.looseObject({
    ports: z
      .array(
        z.looseObject({
          portName: z.string(),
          sourceHostPort: z.number().int().min(1024).max(65535),
          targetHostPort: z
            .number()
            .int()
            .min(1024)
            .max(65535)
            .optional()
            .describe(
              'Target host port in the reviewed plan. Missing only on legacy plans written before target ports were bound into confirmation.'
            ),
          allowCidrs: z.array(z.string()),
        })
      )
      .optional(),
    sourceAddress: z.string().nullable().optional(),
    targetAddress: z.string().nullable().optional(),
  }),
  'Planned public TCP endpoint mapping for a container migration. Current plans include the exact target host port for every exposure; the cutover transaction recomputes this mapping under the target allocation lock and requires reconfirmation if it changed.'
)

export const ContainerMigration = named(
  'ContainerMigration',
  z.looseObject({
    migrationId: z.string(),
    containerId: z.string(),
    containerName: z.string(),
    teamId: z.string(),
    environmentId: z.string(),
    sourceCellId: z.string(),
    targetCellId: z.string(),
    state: z.enum(CONTAINER_MIGRATION_STATES),
    deploymentId: z.string(),
    imageDigest: z.string(),
    specSha256: z.string(),
    envSnapshotId: z.string().nullable(),
    sourceCommit: z.string().nullable(),
    callerKey: z.string(),
    publicTcpPlan: ContainerMigrationPublicTcpPlan,
    endpointDiffDigest: z
      .string()
      .describe(
        'Digest of the planned public TCP endpoint diff, including the target host-port mapping; a cutover confirmation must send this exact value.'
      ),
    confirmationDigest: z.string().nullable(),
    cutoverMode: z
      .enum(CONTAINER_MIGRATION_CUTOVER_MODES)
      .describe(
        '`manual` waits in awaiting-cutover for the confirm operation; `automatic` was confirmed by the migration creation request and is advanced by the migration reconciler.'
      ),
    sourceRetentionHours: z
      .number()
      .int()
      .min(CONTAINER_MIGRATION_SOURCE_RETENTION_HOURS_MIN)
      .max(CONTAINER_MIGRATION_SOURCE_RETENTION_HOURS_MAX)
      .describe(
        'Hours for which the stopped source projection and source volume data remain intact after cutover (1-168).'
      ),
    sourceRetainUntil: timestamp,
    sourceCleanupState: z.enum(['pending', 'retained', 'cleaned', 'skipped']),
    errorCode: z.string().nullable(),
    errorMessage: z.string().nullable(),
    conflict: z.looseObject({}).nullable(),
    retryCount: z.number().int(),
    rollbackOriginState: z.enum(CONTAINER_MIGRATION_STATES).nullable(),
    actorKind: z.string(),
    actorId: z.string(),
    createdAt: timestamp,
    updatedAt: timestamp,
    terminalAt: timestamp,
  }),
  'One planned or in-flight cross-cell migration of a standalone container, frozen to one deployment. ' +
    'The state machine advances through planned, quiescing, moving-data, deploying, verifying, ' +
    'awaiting-cutover, cutover and done, with rolling-back reachable before cutover.'
)

export const ContainerMigrationStep = named(
  'ContainerMigrationStep',
  z.looseObject({
    stepKey: z.string(),
    attempt: z.number().int(),
    status: z.enum(CONTAINER_MIGRATION_STEP_STATUSES),
    idempotencyKey: z.string(),
    cellOpId: z.string().nullable(),
    publicationCellId: z.string().nullable(),
    publicationRevision: z.number().int().nullable(),
    output: z.looseObject({}).nullable(),
    error: z.looseObject({}).nullable(),
    createdAt: timestamp,
    startedAt: timestamp,
    finishedAt: timestamp,
  }),
  'One persisted migration step attempt with its bounded, audit-safe output and error evidence.'
)
