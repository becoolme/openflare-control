import { edgeInput, edgeView } from '../admin/edgeSecurity.js'
import { cloudflareTokenInput, cloudflareDnsStatus } from '../admin/cloudflareDns.js'
import { settingsInput, settingsResponse } from '../runtimeSettings.js'
import { z } from 'zod'
import { createApiKeyInput, patchApiKeyInput } from '../admin/apiKeys.js'
import { createMemberApiKeyInput, memberApiKeyPolicyInput } from '../admin/memberApiKeys.js'
import { auditEventsQuery, reportAuditEventInput } from '../admin/audit.js'
import { signInInput } from '../admin/authSessions.js'
import { analyticsQueryInput } from '../admin/services/analytics.js'
import {
  backupDestinationInput,
  backupDestinationPatchInput,
  createBackupJobInput,
} from '../admin/backups.js'
import { createMemberInput, grantMemberRoleInput } from '../admin/members.js'
import {
  createRegistryCredentialInput,
  patchRegistryCredentialInput,
} from '../admin/registryCredentials.js'
import { cellEndpointsInput, cellStatusInput, createCellInput } from '../admin/cells.js'
import {
  cliAuthApproveInput,
  cliAuthExchangeInput,
  cliAuthRegisterInput,
} from '../admin/cliAuth.js'
import {
  acceptInviteAsUserInput,
  acceptInviteInput,
  createInviteInput,
  inspectInviteInput,
} from '../admin/invites.js'
import { completePasswordResetInput, requestPasswordResetInput } from '../admin/passwordResets.js'
import { completeSetupInput, verifySetupInput } from '../admin/setup.js'
import {
  PLATFORM_ROLES,
  changePasswordInput,
  createUserInput,
  renameUserInput,
  updateProfileInput,
  updateUserInput,
} from '../admin/users.js'
import {
  passkeyRegisterInput,
  passkeyRegistrationOptionsInput,
  passkeyRenameInput,
  secondFactorInput,
  totpConfirmInput,
  totpEnrollInput,
  verifyInput,
  verifyOptionsInput,
} from '../admin/mfa.js'
import { STEP_UP_CATEGORIES, STEP_UP_MODES, STEP_UP_RISKS } from '../stepUp/catalog.js'
import { REQUIRE_ENROLLMENT, STEP_UP_PRESETS, stepUpPolicyUpdateInput } from '../stepUp/policy.js'
import { bindingRecordSchema } from '../admin/bindingSchema.js'
import {
  addHostnameInput,
  defaultHostnameInput,
  workerEnvBatchInput,
  workerEnvValueInput,
} from '../admin/config.js'
import { importAcmeJsonQuery } from '../admin/certificates.js'
import {
  containerSecretValueInput,
  containerVarValueInput,
  createContainerInput,
  domainEntry,
  patchContainerInput,
} from '../containerSpec.js'
import {
  containerDeploymentInput,
  containerEnvBatchInput,
  containerSecretBatchInput,
  createContainerFromGitHubInput,
  createContainerFromUploadInput,
  exposePublicPortInput,
  rotateContainerStackSharedValueInput,
  updatePublicPortInput,
} from '../admin/standaloneContainers.js'
import { GIT_DEPLOYMENT_STATUSES } from '../gitDeployments.js'
import { listJobsQuery, workerGitBindingInput } from '../admin/gitDeployments.js'
import { createDeployHookInput } from '../admin/deployHook.js'
import { buildEnvironmentDraft } from '../gitBuildEnvironment.js'
import { installCallbackQuery, manifestCallbackQuery } from '../admin/githubApps.js'
import { alertsQuery, hostQuery } from '../admin/metrics.js'
import { metricsQuery } from '../admin/standaloneContainers.js'
import { logQuery } from '../admin/logs.js'
import { CONNECTION_GIT_PROVIDER_IDS, GIT_PROVIDER_IDS } from '../gitProviders/types.js'
import { PREVIEW_LIVE_STATUSES, PREVIEW_TERMINAL_STATUSES } from '../gitPreviews.js'
import {
  VERSION_PREVIEW_LIVE_STATUSES,
  VERSION_PREVIEW_TERMINAL_STATUSES,
} from '../versionPreviews.js'
import { rollbackContainerInput, rollbackRetentionInput } from '../containerRollbackPlanner.js'
import {
  confirmContainerMigrationCutoverInput,
  createContainerMigrationInput,
  requestContainerMigrationRollbackInput,
} from '../admin/containerMigrations.js'
import {
  CONTAINER_MIGRATION_CUTOVER_MODES,
  CONTAINER_MIGRATION_SOURCE_RETENTION_HOURS_MAX,
  CONTAINER_MIGRATION_SOURCE_RETENTION_HOURS_MIN,
  CONTAINER_MIGRATION_STATES,
  CONTAINER_MIGRATION_STEP_STATUSES,
} from '../containerMigrationState.js'
import { composeDeployInput, composeImportInput } from '../admin/standaloneContainers.js'
import { containerExecInput } from '../containerExec.js'
import { createFromTemplateInput } from '../containerTemplates.js'
import { createFromCatalogTemplateInput } from '../appCatalog.js'
import { createGitConnectionInput, patchGitConnectionInput } from '../admin/gitConnections.js'
import {
  appPreviewSettingsInput,
  approvePreviewInput,
  previewListQuery,
  previewSettingsInput,
} from '../admin/gitPreviews.js'
import { versionPreviewCreateInput, versionPreviewListQuery } from '../admin/versionPreviews.js'
import {
  appGitDetectionPreviewQuery,
  gitDetectionPreviewQuery,
} from '../admin/gitDetectionPreview.js'
import { gitSourceCatalogQuery, gitSourceInstallationsQuery } from '../admin/gitCatalog.js'
import { appGitBindingInput } from '../admin/appGitSources.js'
import {
  appBuildDetectionSchema,
  appBuildFrameworkSchema,
  appBuildOverridesSchema,
  appBuildStrategyPreferenceSchema,
  gitDetectionPreviewResponse,
  uploadDetectionPreviewResponse,
} from '../appBuildSchemas.js'
import { containerBuildEnvironmentInput } from '../admin/containerBuildEnvironment.js'
import {
  createNotificationChannelInput,
  patchNotificationChannelInput,
} from '../admin/notifications.js'
import {
  createEnvironmentInput,
  createProjectInput,
  patchEnvironmentInput,
  patchProjectInput,
} from '../admin/projects.js'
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
} from '../admin/services/d1.js'
import {
  createHyperdriveInput,
  hyperdriveConnectionInput,
  hyperdriveCredentialInput,
} from '../admin/services/hyperdrive.js'
import {
  batchK2Input,
  configureK2Input,
  consumeK2Input,
  createK2StreamInput,
  createK2SubscriptionInput,
  extendK2Input,
  updateK2StreamInput,
} from '../admin/services/k2.js'
import { createKvNamespaceInput, kvOpsInput } from '../admin/services/kv.js'
import {
  createQueueInput,
  patchQueueInput,
  queueAckInput,
  queueConsumerHttpInput,
  queuePullInput,
  sendQueueMessagesInput,
} from '../admin/services/queues.js'
import {
  createR2BucketInput,
  probeR2BucketInput,
  r2OpsInput,
  testR2BackendInput,
} from '../admin/services/r2.js'
import { cellOpsInput, d1OpsInput } from '../admin/ops.js'
import { publishCellInput } from '../admin/publications.js'
import { assetDigest, assetManifestDocument } from '../admin/assets.js'
import { createWorkflowInput, workflowOpsInput } from '../admin/services/workflows.js'
import { createPgTenantInput, patchPgTenantInput, pgCredentialInput } from '../admin/services/pg.js'
import { createVectorizeIndexInput } from '../admin/services/vectorize.js'
import { createR2BucketDomainInput, putR2PublicAccessInput } from '../admin/r2Public.js'
import { cronRunInput } from '../admin/cronRun.js'
import { cachePurgeInput } from '../admin/services/cache.js'
import { browserRunQuickActionInput, QUICK_ACTIONS } from '../admin/browserRun.js'
import { MAX_BROWSER_RUN_EXPIRY_SECONDS } from '../browserRunPayload.js'
import {
  connectBody,
  installStartBody,
  manifestStartBody,
  rotateKeyBody,
} from '../admin/githubApps.js'
import { installationBody } from '../admin/gitDeployments.js'
import { deploySourceInput } from '../admin/workerVersionSchemas.js'
import { createTeamInput, patchTeamInput } from '../admin/teams.js'
import {
  backupSettingsInput,
  volumeBackupHistoryQuery,
  volumeBackupPolicyDeleteInput,
  volumeBackupPolicyInput,
  volumeBackupProtectionInput,
  volumeBackupRunInput,
  volumeRestoreApplyInput,
  volumeRestorePrepareInput,
} from '../admin/volumeBackups.js'
import {
  deployBody,
  templateDeploymentBody,
  versionBody,
  workerJsonVarsInput,
} from '../admin/workers.js'
import { putFlagshipAppInput } from '../admin/flagship.js'
import { putSecretsStoreSecretInput } from '../admin/secretsStore.js'
import { createWorkerApiTokenInput } from '../admin/workerTokens.js'
import { createDoClassInput, doMigrationInput } from '../admin/doClasses.js'
import { browserBindingInput } from '../admin/browserRun.js'
import { workerEnvironmentInput } from '../admin/environments.js'
import { maintenancePruneInput } from '../admin/logs.js'
import { createWorkerInput, patchWorkerInput } from '../admin/workerLifecycleRoutes.js'
import { analyticsQuery, analyticsSettingsInput } from '../traffic/schema.js'
import { alertRuleInput, alertRulePatch } from '../metrics/userRules.js'
import {
  baseQuery as observabilityLogsQuery,
  statsQuery as observabilityStatsQuery,
  fieldsQuery as observabilityFieldsQuery,
  invocationsQuery as observabilityInvocationsQuery,
  operationsQuery as observabilityOperationsQuery,
  tailQuery as observabilityTailQuery,
} from '../admin/observability.js'

/**
 * Typed request/response contracts for the stable management surface.
 *
 * Request schemas are the exact zod validators the handlers run, imported
 * from the route modules — the spec cannot drift from validation. Response
 * schemas mirror the module mappers (`mapTeam`, `mapWorker`, ...) and the raw
 * row shapes the service endpoints return; they are loose objects, so adding
 * a field is never a breaking change, while removing a documented one is
 * caught by `scripts/openapi-diff.mjs`.
 *
 * Operations without an entry here are still documented (path, parameters,
 * auth, scope) with a generic `{data}` envelope and `x-openflare-typed: false`.
 */

/** Named schemas, emitted under `components.schemas`. */
export const components = z.registry<{ id: string; description?: string }>()

const named = <T extends z.ZodType>(id: string, schema: T, description?: string): T => {
  components.add(schema, description ? { id, description } : { id })
  return schema
}

// Large request fragments shared by several operations.
named('WorkerBinding', bindingRecordSchema)
named('ContainerInput', createContainerInput)
named('ContainerSourceInput', createContainerFromUploadInput)
named('ContainerGitHubCreateInput', createContainerFromGitHubInput)
named('ContainerPatch', patchContainerInput)
named('ContainerExecInput', containerExecInput)

/** ISO-8601 timestamp; `null` where the column is unset. */
const timestamp = z.string().nullable()
const revision = z.number().int().nullable()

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

const SessionPrincipal = z.looseObject({
  kind: z.enum(['admin', 'member']),
  login: z.string(),
})

const Invite = z.looseObject({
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
const User = z.looseObject({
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

const SecondFactorMethods = z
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

const FactorRemoved = z.looseObject({
  removed: z.literal(true),
  lastFactor: z.boolean().describe('True when no second factor is left.'),
  recoveryCodesDeleted: z.number().int(),
  sessionsRevoked: z.number().int(),
})

const stepUpMode = z.enum(STEP_UP_MODES)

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

const BackupableVolume = named(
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
    activeVersionId: z.string().nullable(),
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

const DoMigrationClass = z.looseObject({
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
const tlsHostnameFields = {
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

const TlsCheckResult = z.looseObject({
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

const DomainConnectOffer = z.looseObject({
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

const ContainerHostname = z.looseObject({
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

const WorkerHostname = z.looseObject({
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

const TemplateConnection = z.looseObject({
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

const CatalogTemplateStatus = z.enum([
  'compatible-current',
  'blocked-platform',
  'unsupported-network',
  'unsupported-by-design',
  'invalid-upstream',
])

const CatalogDiagnosticSeverity = z.enum(['platform', 'hard', 'network', 'invalid'])

const CatalogUnavailableReason = z.enum([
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

const CatalogTemplateFeatures = z.looseObject({
  serviceCount: z.number().int(),
  activeServiceCount: z.number().int(),
  multiService: z.boolean(),
})

const CatalogRecipeDetail = z.looseObject({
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

const CatalogSource = z.looseObject({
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

const containerExecFields = {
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
    expiresAt: timestamp,
    createdAt: timestamp,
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

const deployHookQuery = z.object({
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
  'A saved Worker version preview: a plane-owned Worker pinned to a clone of one saved version at its own token-gated URL.'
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

export const Cell = named(
  'Cell',
  z.looseObject({
    cellId: z.string(),
    clusterId: z.string(),
    revision: z.number(),
    capabilities: z.looseObject({}).nullable(),
    status: z.enum(['ACTIVE', 'DRAINING']).optional(),
    endpoints: z.array(z.string()).nullable().optional(),
    endpointsUpdatedAt: timestamp.optional(),
    workerCount: z.number().int().optional(),
    publicationCount: z.number().int().optional(),
    d1Ops: z.number().int().optional(),
    cellOps: z.number().int().optional(),
    latestRevision: z.number().nullable().optional(),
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

const cloudflareTokenView = z.object({ id: z.string(), name: z.string() })
const deleted = z.looseObject({ deleted: z.literal(true) })
const deletedWithRevision = z.looseObject({ deleted: z.literal(true), revision })
const statusUrl = z
  .string()
  .describe(
    'Relative URL to poll for the terminal result: `GET <statusUrl>?waitMs=<milliseconds>` (authenticated like the submitting request).'
  )
const asyncOp = z.looseObject({
  opId: z.string(),
  channel: z.enum(['cell', 'd1']),
  statusUrl,
})
const cellAsyncOp = z.looseObject({
  opId: z.string(),
  channel: z.literal('cell'),
  statusUrl,
})
const purgePendingOp = z.looseObject({
  opId: z.string(),
  seq: z.number().int(),
  channel: z.literal('cell'),
  status: z.literal('PURGE_PENDING'),
  statusUrl,
})
const teamQuery = z.object({
  teamId: z.string().optional().describe('Only return resources owned by this team.'),
})

/** Lenient millisecond window read as a string: non-numeric or out-of-range
 * values clamp into [1000, 30 days] instead of rejecting, default 24h. */
const windowMsQuery = z
  .string()
  .max(32)
  .optional()
  .describe('Window length in milliseconds (clamped to 1s-30d, default 24h).')
const workerIdQuery = z
  .string()
  .min(1)
  .max(128)
  .optional()
  .describe('Restrict the read to one worker id.')
const historyQuery = z
  .enum(['1h', '24h', '7d'])
  .optional()
  .describe('Presence switches the response to the resource history series of this period.')
const opStatusQuery = z.string().max(64).optional().describe('Filter to one operation status.')

export interface OperationContract {
  summary?: string
  description?: string
  /** Query parameters (all optional unless the schema says otherwise). */
  query?: z.ZodObject
  /** JSON request body, validated by the handler with exactly this schema. */
  body?: z.ZodType
  /** Non-JSON streaming request body. */
  rawBody?: { contentType: string; description?: string }
  /** The handler accepts an empty body (`readJsonOrEmpty`). */
  bodyOptional?: boolean
  /** The `data` member of the success envelope. Required unless `opaque` is set. */
  response?: z.ZodType
  /**
   * Opaque success payload instead of the JSON `{data}` envelope: a binary
   * download or attachment, a redirect with no response body, or a raw
   * unenveloped document. `contentType` is the emitted content type (binary
   * unless it is `application/json`); omit it for a bare redirect.
   */
  opaque?: { contentType?: string; description: string }
  /** Primary success status (default 200). */
  status?: number
  /** Further success statuses that return the same envelope. */
  alsoStatus?: number[]
  /** Unauthenticated: the request body itself is the credential. */
  public?: boolean
  /** Kept for older clients; new clients should use the replacement named in
   *  the description. Emitted as OpenAPI `deprecated`. */
  deprecated?: boolean
}

const W = '/api/v1/cells/:cellId/teams/:teamId/workers/:name'
const C = '/api/v1/cells/:cellId/teams/:teamId/containers'
const T = '/api/v1/cells/:cellId/teams/:teamId'
const GitSourceInstallation = named(
  'GitSourceInstallation',
  z.looseObject({
    installationId: z.string(),
    appId: z.string(),
    accountLogin: z.string(),
    accountType: z.string(),
    status: z.string(),
  })
)
const GitSourceRepository = named(
  'GitSourceRepository',
  z.looseObject({
    id: z.number().int().positive(),
    name: z.string(),
    defaultBranch: z.string(),
  })
)
const GitSourceBranch = named(
  'GitSourceBranch',
  z.looseObject({ name: z.string(), sha: z.string() })
)
const P = '/api/v1/teams/:teamId/projects'
const GN = '/api/v1/notifications/channels'
const TN = '/api/v1/teams/:teamId/notifications/channels'

/** Keyed by `METHOD <hono route path>`. */
export const contracts: Record<string, OperationContract> = {
  // ------------------------------------------------------- observability
  'GET /api/v1/observability/logs': {
    summary: 'Query observability logs',
    description:
      'Cross-cell log search over the plane-local UTC-day store. `where` clauses use `<key> <op> [value]`; values are compared as JSON values but never echo credentials because meta URLs have redacted query values.',
    query: observabilityLogsQuery,
    response: z.looseObject({
      logs: z.array(z.looseObject({})),
      hasMore: z.boolean(),
      nextCursor: z.string().nullable(),
    }),
  },
  'GET /api/v1/observability/operations': {
    summary: 'List management storage operations',
    description:
      'Cross-resource KV, R2, D1 and queue operation history. Payload values, message bodies and SQL text are never returned; key and object names are included only when the caller also holds the corresponding kv:read or r2:read scope. Terminal rows follow the plane operation retention (`opsRetentionDays`); expired pending rows are reclaimed after the existing one-day grace.',
    query: observabilityOperationsQuery,
    response: z.looseObject({
      operations: z.array(
        z.looseObject({
          id: z.string(),
          cellId: z.string(),
          teamId: z.string().nullable(),
          resource: z.looseObject({
            type: z.enum(['kv', 'r2', 'd1', 'queue']),
            id: z.string().nullable(),
            name: z.string().nullable(),
          }),
          kind: z.string(),
          status: z.enum(['PENDING', 'DONE', 'FAILED', 'EXPIRED']),
          error: z.string().nullable(),
          createdAt: timestamp,
          finishedAt: timestamp,
          expiresAt: timestamp,
          latencyMs: z.number().nullable(),
          submitter: z.looseObject({
            kind: z.string().nullable(),
            id: z.string().nullable(),
            label: z.string().nullable(),
          }),
          target: z.record(z.string(), z.unknown()).nullable(),
        })
      ),
      hasMore: z.boolean(),
      nextCursor: z.string().nullable(),
    }),
  },
  'GET /api/v1/observability/invocations': {
    summary: 'List invocation summaries',
    query: observabilityInvocationsQuery,
    response: z.looseObject({
      invocations: z.array(z.looseObject({})),
      hasMore: z.boolean(),
      nextCursor: z.string().nullable(),
    }),
  },
  'GET /api/v1/observability/invocations/:id': {
    summary: 'Get all stored logs for one invocation',
    query: z.looseObject({ team: z.string().optional(), workers: z.string().optional() }),
    response: z.looseObject({ invocationId: z.string(), logs: z.array(z.looseObject({})) }),
  },
  'GET /api/v1/observability/logs/stats': {
    summary: 'Aggregate observability log counts',
    query: observabilityStatsQuery,
    response: z.looseObject({
      intervalMs: z.number().int(),
      groupBy: z.string(),
      buckets: z.array(z.looseObject({})),
    }),
  },
  'GET /api/v1/observability/fields': {
    summary: 'List structured log field keys',
    query: observabilityFieldsQuery,
    response: z.looseObject({ fields: z.array(z.string()), hours: z.number().int() }),
  },
  'GET /api/v1/observability/tail': {
    summary: 'Live-tail observability logs over server-sent events',
    query: observabilityTailQuery,
    response: z.looseObject({}),
  },
  'GET /api/v1/observability/settings': {
    summary: 'Get read-only instance observability settings',
    description:
      'Instance-wide settings that shape log capture: `requestBody` is the effective capture policy (`allow` honours the per-worker setting, `off` strips captured request bodies at ingest) and `logRetentionDays` is the effective store retention in days (0 means keep forever).',
    response: z.looseObject({
      requestBody: z.enum(['allow', 'off']),
      logRetentionDays: z.number().int(),
    }),
  },
  // ------------------------------------------------------------- backups
  'POST /api/v1/backups': {
    summary: 'Enqueue a system backup',
    description:
      'Backups are serialized infrastructure work. A second trigger while one is pending or running answers 409 `OF_BACKUP_BUSY`; the returned job starts in `pending` state.',
    body: createBackupJobInput,
    bodyOptional: true,
    status: 201,
    response: z.looseObject({
      id: z.string(),
      kind: z.enum(['manual', 'scheduled', 'pre-upgrade']),
      status: z.literal('pending'),
    }),
  },
  'DELETE /api/v1/backups/:id': {
    summary: 'Delete a finished system backup',
    description:
      'A backup with an artifact becomes a deletion tombstone for the backup-runner, which unlinks the local and offsite copies; a pending or running job answers 409 `OF_BACKUP_ACTIVE`.',
    response: deleted,
  },
  'GET /api/v1/system/settings': {
    summary: 'Read system settings (admin only)',
    response: settingsResponse,
  },
  'PUT /api/v1/system/settings': {
    summary: 'Update a system settings group (admin only)',
    body: settingsInput,
    response: settingsResponse,
  },
  'GET /api/v1/backups/settings': {
    summary: 'Get system backup settings',
    response: z.looseObject({ settings: BackupSettings }),
  },
  'PUT /api/v1/backups/settings': {
    summary: 'Update system backup settings',
    description:
      'Authoritative for backup-runner; omitted / `null` fields fall back to its env. ' +
      'Backups matching either retention rule are deleted (local and S3), but the newest successful one is always kept.',
    body: backupSettingsInput,
    response: z.looseObject({ settings: BackupSettings }),
  },
  'GET /api/v1/backup-destinations': {
    summary: 'List backup destinations',
    description:
      'Offsite S3-compatible targets for backup uploads. The secret key is write-only and never returned; legacy endpoint userinfo is masked.',
    response: z.looseObject({ destinations: z.array(BackupDestination) }),
  },
  'POST /api/v1/backup-destinations': {
    summary: 'Create a backup destination',
    description:
      'The secret key is sealed with the plane secrets cipher and write-only over this API; only the backup-runner internal channel reads it back. The endpoint must be a bare http(s) URL without credentials, query or fragment.',
    body: backupDestinationInput,
    status: 201,
    response: z.looseObject({ destination: BackupDestination }),
  },
  'PATCH /api/v1/backup-destinations/:id': {
    summary: 'Update a backup destination',
    description:
      'Only the supplied fields change. Omitting `secretKey` keeps the stored secret; supplying it rotates the sealed value. An empty body is a no-op.',
    body: backupDestinationPatchInput,
    response: z.looseObject({ destination: BackupDestination }),
  },
  'DELETE /api/v1/backup-destinations/:id': {
    summary: 'Delete a backup destination',
    description:
      'Future backup uploads stop targeting this destination. Existing backup jobs and their recorded upload outcomes are not rewritten.',
    response: deleted,
  },
  'GET /api/v1/backups/volumes': {
    summary: 'List container volumes with backup policy and latest backup',
    description:
      'Includes deleted volumes that still have archives. `readiness` reports whether age recipients and an enabled S3 destination are configured.',
    response: z.looseObject({
      volumes: z.array(BackupableVolume),
      readiness: z.looseObject({
        encryption: z.boolean(),
        destinations: z.array(z.looseObject({ id: z.string(), name: z.string() })),
      }),
    }),
  },
  'PUT /api/v1/backups/volumes/policies': {
    summary: 'Set the backup policy of one or more container volumes',
    description:
      'Exactly one of `intervalHours` / `dailyAtUtc`. `stopContainer` defaults on for PostgreSQL/Redis templates.',
    body: volumeBackupPolicyInput,
    response: z.looseObject({ policies: z.record(z.string(), VolumeBackupPolicy) }),
  },
  'DELETE /api/v1/backups/volumes/policies': {
    summary: 'Remove the backup policy of one or more container volumes',
    description: 'Existing archives are kept and no longer pruned automatically.',
    body: volumeBackupPolicyDeleteInput,
    response: z.looseObject({ deleted: z.number().int() }),
  },
  'POST /api/v1/backups/volumes/:volumeId/run': {
    summary: 'Back up a container volume now',
    description:
      '409 `OF_VOLUME_BACKUP_BUSY` / `_UNSUPPORTED` (cell lacks containerVolumeBackup) / ' +
      '`_STOPPED_UNSUPPORTED` (the container is stopped and the cell lacks containerStoppedVolumeArchive) / ' +
      '`_NO_ENCRYPTION` / `_NO_DESTINATION` / `_NOT_MOUNTED`.',
    body: volumeBackupRunInput,
    bodyOptional: true,
    status: 202,
    response: z.looseObject({ backup: VolumeBackup }),
  },
  'GET /api/v1/backups/volumes/:volumeId/history': {
    summary: 'List the backups of a container volume',
    description:
      'Pages by `(createdAt desc, id desc)` with an opaque `cursor`; the response is stable across equal timestamps and new arrivals. ' +
      'Successful, unpruned backups carry a 1-hour presigned `downloadUrl` (audited read) on every page. ' +
      '`filter=recoverable` returns only intact successful backups; `filter=protected` returns protected backups.',
    query: volumeBackupHistoryQuery,
    response: z.looseObject({
      backups: z.array(VolumeBackup.extend({ downloadUrl: z.string().nullable() })),
      nextCursor: z.string().nullable(),
    }),
  },
  'POST /api/v1/backups/volumes/:volumeId/backups/:backupId/restore': {
    summary: 'Prepare a staged container volume restore',
    description:
      'Mints a target-cell prepare operation. The payload carries object identity, sha256, byte count, ' +
      'payload validation metadata and the recipient public key, never a presigned URL or secret. The cell ' +
      'requests one short-lived download URL through its authenticated internal channel, verifies the archive, ' +
      'then decrypts/extracts and validates it into staging without touching the target volume. ' +
      '409 `OF_VOLUME_RESTORE_BUSY` / `_UNSUPPORTED` / `_BACKUP_NOT_RESTORABLE`.',
    body: volumeRestorePrepareInput,
    status: 202,
    response: z.looseObject({ restore: VolumeRestore }),
  },
  'GET /api/v1/backups/volumes/:volumeId/restores': {
    summary: 'List staged restores of a container volume',
    response: z.looseObject({ restores: z.array(VolumeRestore) }),
  },
  'GET /api/v1/backups/volumes/:volumeId/restores/:restoreId': {
    summary: 'Get one staged container volume restore',
    response: z.looseObject({ restore: VolumeRestore }),
  },
  'POST /api/v1/backups/volumes/:volumeId/restores/:restoreId/apply': {
    summary: 'Apply a staged container volume restore',
    description:
      'Requires `confirm: true` and the exact current `stageId`, binding the confirmation to the validated stage. ' +
      'The plane refuses while a target container instance is reported running and the runtime re-checks target ' +
      'ownership, emptiness/exclusivity and write safety before swapping. ' +
      '409 `OF_VOLUME_RESTORE_NOT_READY` / `_CONFIRMATION_STALE` / `_CONTAINER_RUNNING` / `_BUSY`.',
    body: volumeRestoreApplyInput,
    status: 202,
    response: z.looseObject({ restore: VolumeRestore }),
  },
  'PUT /api/v1/backups/volumes/:volumeId/backups/:backupId/protection': {
    summary: 'Protect or unprotect one container volume backup',
    description:
      'A protected backup survives retention pruning. Only a successful, unpruned backup can be protected. Both changes are audited.',
    body: volumeBackupProtectionInput,
    response: z.looseObject({ backup: VolumeBackup }),
  },
  // ------------------------------------------------------------- metrics
  'GET /api/v1/metrics/alert-rules': {
    summary: 'List user-defined metric alert rules',
    description:
      'The admin token sees every rule; a member session sees the rules of its own teams. API keys are refused.',
    response: z.looseObject({ rules: z.array(AlertRule) }),
  },
  'POST /api/v1/metrics/alert-rules': {
    summary: 'Create a user-defined metric alert rule',
    description:
      'Platform-global rules (`teamId: null`) require the admin token. Team rules need the deployer role ' +
      'and are limited to the container/tenant buckets; the team label is forced into `match` server-side. ' +
      'With `rate: true` the test is the per-second difference of a counter. Firing rules notify through ' +
      'the `alert.firing` notification event.',
    body: alertRuleInput,
    status: 201,
    response: z.looseObject({ rule: AlertRule }),
  },
  'PATCH /api/v1/metrics/alert-rules/:ruleId': {
    summary: 'Update a user-defined metric alert rule',
    description:
      'Tunable fields only: identity (bucket/metric/denominatorMetric) is immutable — delete and recreate ' +
      'the rule to change what it measures. Invisible rules answer 404.',
    body: alertRulePatch,
    response: z.looseObject({ rule: AlertRule }),
  },
  'DELETE /api/v1/metrics/alert-rules/:ruleId': {
    summary: 'Delete a user-defined metric alert rule',
    description: 'Open alerts of the rule resolve on the next evaluation round.',
    response: z.looseObject({ deleted: z.literal(true) }),
  },
  // -------------------------------------------------- system administration
  'POST /api/v1/maintenance/prune': {
    summary: 'Prune retention-controlled plane state now',
    description:
      'Runs the bounded retention sweep immediately with optional one-off limits. This is an operator maintenance hook, not a resource lifecycle operation.',
    body: maintenancePruneInput,
    bodyOptional: true,
    response: RetentionReport,
  },
  'POST /api/v1/system/advisories/:id/dismiss': {
    summary: 'Dismiss a system release advisory for the caller',
    response: z.looseObject({ advisoryId: z.string(), dismissed: z.literal(true) }),
  },
  'DELETE /api/v1/system/advisories/:id/dismiss': {
    summary: 'Clear a system release advisory dismissal for the caller',
    response: z.looseObject({ advisoryId: z.string(), dismissed: z.literal(false) }),
  },
  'POST /api/v1/system/update/start': {
    summary: 'Authorize the start of an installation update',
    description:
      'Step-up authorization hook used by the console updater flow. Reaching this handler only proves the update-start policy was satisfied; the actual update is performed by the console/updater path.',
    response: z.looseObject({ authorized: z.literal(true) }),
  },
  'POST /api/v1/edge/tokens': {
    summary: 'Mint an edge-router token',
    description:
      'Master administrator access only. The plaintext token is returned once; the plane stores and lists only its sha256 hash.',
    status: 201,
    response: z.looseObject({
      token: z.string(),
      tokenHash: z.string(),
      createdAt: z.string(),
    }),
  },
  'DELETE /api/v1/edge/tokens/:tokenHash': {
    summary: 'Revoke an edge-router token by hash',
    response: deleted,
  },
  // ------------------------------------------------------------- identity
  'GET /api/v1/identity': {
    summary: 'Describe the calling credential',
    response: Identity,
  },
  // ------------------------------------------------------------- api keys
  'GET /api/v1/api-keys': {
    summary: 'List API keys',
    response: z.looseObject({ keys: z.array(ApiKey) }),
  },
  'POST /api/v1/api-keys': {
    summary: 'Create an API key',
    description: 'The plaintext `ofk_` token is returned once, by this call only.',
    body: createApiKeyInput,
    status: 201,
    response: z.looseObject({ key: ApiKey.extend({ token: z.string() }) }),
  },
  'PATCH /api/v1/api-keys/:id': {
    summary: 'Update an API key',
    body: patchApiKeyInput,
    response: z.looseObject({ key: ApiKey }),
  },
  'DELETE /api/v1/api-keys/:id': {
    summary: 'Revoke an API key',
    response: z.looseObject({ revoked: z.literal(true) }),
  },
  // ------------------------------------------------------ member API keys
  'GET /api/v1/member-api-keys': {
    summary: 'List member API keys',
    description: 'Master-token administration view; `login` may filter to one member.',
    query: z.object({ login: z.string().optional() }),
    response: z.looseObject({ keys: z.array(MemberApiKey) }),
  },
  'DELETE /api/v1/member-api-keys/:id': {
    summary: "Revoke a member's API key",
    response: z.looseObject({ revoked: z.literal(true) }),
  },
  'GET /api/v1/member-api-keys/policy': {
    summary: 'Read the member API key policy',
    response: z.looseObject({ policy: MemberApiKeyPolicy }),
  },
  'PUT /api/v1/member-api-keys/policy': {
    summary: 'Update the member API key policy',
    body: memberApiKeyPolicyInput,
    response: z.looseObject({ policy: MemberApiKeyPolicy }),
  },
  // ---------------------------------------------------------------- teams
  'GET /api/v1/teams': {
    summary: 'List teams',
    response: z.looseObject({ teams: z.array(Team) }),
  },
  'POST /api/v1/teams': {
    summary: 'Create or update a team',
    body: createTeamInput,
    status: 201,
    response: z.looseObject({ team: Team }),
  },
  'GET /api/v1/teams/:teamId': {
    summary: 'Get a team',
    response: z.looseObject({ team: Team }),
  },
  'PATCH /api/v1/teams/:teamId': {
    summary: 'Update a team',
    description:
      '`requestsMonth` and `cpuMsMonth` are advisory reporting thresholds and never reject a request. ' +
      '`workersMax` is a hard Worker limit (`null` means unlimited; creation over it returns 409 `OF_TEAM_QUOTA_WORKERS`). ' +
      '`previewsMax` is a hard limit on concurrent live previews (Worker and app). ' +
      '`appPreviewsMax` is the lower app-only cap (zero disables app previews). ' +
      '`uploadStorageBytes` is the compressed build-context upload quota (`null` uses the platform default; zero disables uploads). ' +
      '`buildConcurrency`, `buildsMonth` and `buildMinutesMonth` are hard image-build limits (`null` uses the platform default; zero disables builds); enqueue returns 429 `OF_BUILD_QUOTA_EXCEEDED` naming the limiting dimension. ' +
      '`imageStorageBytes` is checked at build completion before activation (`null` uses the platform default; zero disables the check); an over-quota completion fails the build with 429 `OF_BUILD_QUOTA_EXCEEDED` naming `imageStorageBytes`, deletes the pushed manifest, and leaves the previous deployment active.',
    body: patchTeamInput,
    response: z.looseObject({ team: Team }),
  },
  'DELETE /api/v1/teams/:teamId': {
    summary: 'Delete a team',
    response: deleted,
  },
  // ------------------------------------------------------ traffic analytics
  'GET /api/v1/teams/:teamId/analytics': {
    summary: 'Read per-hostname traffic analytics',
    description:
      'Time series plus top-N breakdowns. `minute`/`hour` read the 48-hour minute retention; ' +
      '`day` reads daily rollups (13 months by default) and falls back to minute data for today. ' +
      'The range is aligned outward to whole buckets. Visitors count one per UTC day by design.',
    query: analyticsQuery,
    response: TrafficAnalytics,
  },
  'GET /api/v1/teams/:teamId/analytics/settings': {
    summary: 'List Top Paths opt-in per project',
    response: z.looseObject({
      teamId: z.string(),
      projects: z.array(TrafficAnalyticsSettings),
    }),
  },
  'PUT /api/v1/teams/:teamId/analytics/settings': {
    summary: 'Set the Top Paths opt-in of a project',
    description:
      "Disabling Top Paths deletes the project's stored path rows in the same transaction.",
    body: analyticsSettingsInput,
    response: z.looseObject({
      setting: TrafficAnalyticsSettings,
      deletedPaths: z.number().int(),
    }),
  },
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
    query: teamQuery,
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
      'Every version row carries the immutable `rowId` UUID, the user-visible `versionId`, and `isActive` when that row is currently serving.',
    response: z.looseObject({
      worker: Worker,
      versions: z.array(WorkerVersionState),
      vars: z.array(z.looseObject({ key: z.string(), value: z.string() })),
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
  [`DELETE ${W}`]: {
    summary: 'Delete a worker',
    response: deletedWithRevision,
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
      'Every row carries the immutable `rowId` UUID, the user-visible `versionId`, and `isActive` when that row is currently serving.',
    response: z.looseObject({ versions: z.array(WorkerVersionState) }),
  },
  [`POST ${W}/versions`]: {
    summary: 'Create a version from an uploaded bundle',
    description: 'Idempotent on `versionId`: an existing identical version returns 200.',
    body: versionBody,
    status: 201,
    alsoStatus: [200],
    response: z.looseObject({ version: WorkerVersion, created: z.boolean() }),
  },
  [`POST ${W}/deploy`]: {
    summary: 'Create and (by default) activate a version',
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
      'and cannot be combined with `vars`. Member and worker-token ' +
      'callers must send `baseVersionId` and may only send source fields (`mainModule`, `modules`, ' +
      '`changeNote`, `activate`, `publish`); their `version` object carries only the new `versionId`. ' +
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
    summary: 'Activate (roll back to) an existing version',
    description:
      'The path identifier may be the `versionId` (for example v-...) or the immutable `rowId` UUID. The response always returns the canonical versionId.',
    response: z.looseObject({
      workerId: z.string(),
      versionId: z.string(),
      activated: z.literal(true),
      revision,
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
      'The preview Worker never changes production traffic; its URL is token-gated by default and expires after `ttlSeconds` (default 24 hours, maximum 30 days).',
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
      '`DRAINING` refuses new Worker placement while existing workers keep publishing; evacuation is an operator workflow rather than automatic migration.',
    body: cellStatusInput,
    response: z.looseObject({
      cellId: z.string(),
      status: z.enum(['ACTIVE', 'DRAINING']),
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
    response: deleted,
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
      'A bucket with an initialized remote proxy backend first queues `R2_PROXY_DETACH` and returns 202; otherwise the catalog row is removed immediately and returns 200.',
    status: 200,
    alsoStatus: [202],
    response: z.union([deleted, cellAsyncOp]),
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
    description: 'Asynchronous: poll `GET /api/v1/cells/{cellId}/ops/{opId}` for the result.',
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
    description: 'Idempotent on `(teamId, name)`: an existing queue returns 200.',
    body: createQueueInput,
    status: 201,
    alsoStatus: [200],
    response: z.looseObject({ queue: Queue }),
  },
  'PATCH /api/v1/cells/:cellId/queues/:queueId': {
    summary: 'Update queue settings',
    body: patchQueueInput,
    response: z.looseObject({ queue: Queue }),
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
      'definition) cannot be combined with `defaultRetention`. The response carries the stored row and ' +
      'an `ETag` header with its `config_etag`.',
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
  // ---------------------------------------------------------- manual actions
  [`POST ${W}/cron/run`]: {
    summary: 'Run a cron trigger now',
    description:
      'Exactly one of `scheduleId` (a trigger on the active version) or `expression` (an ad-hoc test ' +
      'schedule) is required. Asynchronous: poll `GET /api/v1/cells/{cellId}/ops/{opId}` for the result. ' +
      'Without `expiresAt` the manual run expires after ten minutes.',
    body: cronRunInput,
    status: 202,
    response: asyncOp,
  },
  'POST /api/v1/cells/:cellId/teams/:teamId/cache/purge': {
    summary: 'Purge Workers Cache entries',
    description:
      'Exactly one of `workerName`, `tags`, `pathPrefix` or `all: true` selects the purge scope. ' +
      'Asynchronous: poll the cell ops for the `CACHE_PURGE` result.',
    body: cachePurgeInput,
    status: 202,
    response: purgePendingOp,
  },
  'POST /api/v1/cells/:cellId/teams/:teamId/browser-run/runner': {
    summary: 'Provision the Browser Run runner for a team',
    description:
      'Creates or redeploys the platform-managed runner Worker inside the team tenant with its own ' +
      'singleton BROWSER binding and sealed runner token. The token is never returned.',
    response: z.looseObject({
      workerId: z.string(),
      name: z.string(),
      host: z.string(),
      versionId: z.string(),
      revision,
      actions: z.array(z.enum(QUICK_ACTIONS)),
    }),
  },
  'POST /api/v1/cells/:cellId/teams/:teamId/browser-run/quick-actions/:action': {
    summary: 'Run a Browser Run quick action',
    description:
      'Enqueues one `content`, `screenshot` or `pdf` capture through the team runner bridge. Exactly ' +
      `one of \`input.url\` (http/https) or \`input.html\` is required. \`expiresAt\` may be at most ${MAX_BROWSER_RUN_EXPIRY_SECONDS} ` +
      'seconds in the future. Asynchronous: poll `GET /api/v1/cells/{cellId}/ops/{opId}` for the result.',
    body: browserRunQuickActionInput,
    status: 202,
    response: z.looseObject({
      opId: z.string(),
      channel: z.literal('cell'),
      action: z.enum(QUICK_ACTIONS),
      runner: z.string(),
      statusUrl,
    }),
  },
  'GET /api/v1/cells/:cellId/hyperdrive': {
    summary: 'List Hyperdrive configurations',
    query: teamQuery,
    response: z.looseObject({ hyperdrives: z.array(Hyperdrive) }),
  },
  'POST /api/v1/cells/:cellId/hyperdrive': {
    summary: 'Create a Hyperdrive configuration',
    body: createHyperdriveInput,
    status: 201,
    response: z.looseObject({ hyperdrive: Hyperdrive }),
  },
  'GET /api/v1/cells/:cellId/hyperdrive/:hyperdriveId': {
    summary: 'Get a Hyperdrive configuration',
    response: z.looseObject({ hyperdrive: Hyperdrive }),
  },
  'DELETE /api/v1/cells/:cellId/hyperdrive/:hyperdriveId': {
    summary: 'Delete a Hyperdrive configuration',
    response: deleted,
  },
  'PUT /api/v1/cells/:cellId/hyperdrive/:hyperdriveId/credential': {
    summary: 'Set the Hyperdrive origin credentials',
    description:
      'Write-only: the password is sealed with the plane secrets cipher and never returned; the response only reports `credentialConfigured: true`. Bumping the credential version makes the provider drop sessions on the old credential. Refused (409) when the stored origin is not a valid postgres TCP URL.',
    body: hyperdriveCredentialInput,
    response: z.looseObject({ credentialConfigured: z.literal(true) }),
  },
  'PUT /api/v1/cells/:cellId/hyperdrive/:hyperdriveId/connection': {
    summary: 'Replace the Hyperdrive connection target and credentials',
    description:
      'Replaces the whole connection target in one write: `origin` plus the credentials that were embedded in the connection URL, supplied here as separate write-only fields. The response is the masked public configuration; credentials are never returned.',
    body: hyperdriveConnectionInput,
    response: z.looseObject({ hyperdrive: Hyperdrive }),
  },
  // ----------------------------------------------------------- operations
  'GET /api/v1/cells/:cellId/ops/:id': {
    summary: 'Poll an asynchronous operation',
    query: z.object({
      waitMs: z
        .string()
        .regex(/^\d+$/)
        .optional()
        .describe('Long-poll for up to this many milliseconds (max 30000).'),
    }),
    response: Op,
  },
  // ------------------------------------------------------- console sessions
  'POST /api/v1/auth/sign-in': {
    summary: 'Sign in to the console',
    description:
      'Unauthenticated. A console user signs in with its login and password. Until a user has set a password it signs in with its legacy credential instead: `admin` with the console password (CONSOLE_AUTH_PASSWORD), a member with its `ofm_` credential; the response then has `passwordSetupRequired: true`. Returns an opaque `ofs_` session token once; send it as `Authorization: Session <token>`. Any Authorization header other than the master bearer is refused (403 OF_SIGN_IN_AUTHORIZATION_REFUSED). Failures are limited per login at one client address, per client address (IPv6 per /64) and per login across all addresses (429 with Retry-After). Password checks run a bounded number at a time; past that, 429 OF_PASSWORD_BUSY. The session ends when the credential that opened it changes.',
    body: signInInput,
    status: 201,
    public: true,
    response: z.looseObject({
      token: z.string(),
      principal: SessionPrincipal,
      session: ConsoleSession,
      secondFactorRequired: z
        .boolean()
        .describe(
          'True when the principal holds a second factor: the session is restricted to ' +
            '`GET /api/v1/auth/session`, `POST /api/v1/auth/verify/options`, ' +
            '`POST /api/v1/auth/verify` and `POST /api/v1/auth/sign-out` until verified.'
        ),
      secondFactorMethods: SecondFactorMethods,
      passwordSetupRequired: z
        .boolean()
        .describe(
          'True when a legacy credential signed in: set a password with `POST /api/v1/auth/password`.'
        ),
      enrollmentRequired: z
        .boolean()
        .describe(
          'True when the step-up policy (`require_enrollment`) requires this principal to enroll ' +
            'a second factor first: until it does, the session only reaches the session, ' +
            'second-factor enrollment and sign-out routes (403 OF_ENROLLMENT_REQUIRED otherwise).'
        ),
    }),
  },
  'POST /api/v1/auth/sign-out': {
    summary: 'Sign out of the current console session',
    description: 'Session credential only; the session stops working on the next request.',
    response: z.looseObject({ signedOut: z.literal(true) }),
  },
  'GET /api/v1/auth/session': {
    summary: 'Describe the current principal and session',
    description:
      'Also answers for the master token and member credentials (`session` is then null). API keys and worker tokens are refused.',
    response: z.looseObject({
      principal: SessionPrincipal,
      passwordSetupRequired: z
        .boolean()
        .describe('True while the signed-in user has no password of its own.'),
      aal: z.number().int(),
      session: ConsoleSession.nullable(),
      secondFactorRequired: z
        .boolean()
        .describe('True while this session still needs `POST /api/v1/auth/verify`.'),
      secondFactorMethods: SecondFactorMethods,
      enrollmentRequired: z
        .boolean()
        .describe('True while the policy confines this session to second-factor enrollment.'),
    }),
  },
  'GET /api/v1/auth/sessions': {
    summary: "List the caller's active console sessions",
    response: z.array(ConsoleSession),
  },
  'DELETE /api/v1/auth/sessions/:id': {
    summary: "Revoke one of the caller's console sessions",
    response: z.looseObject({ id: z.string(), revoked: z.literal(true) }),
  },
  'POST /api/v1/auth/sessions/revoke-others': {
    summary: 'Revoke every other console session of the caller',
    response: z.looseObject({ revoked: z.number().int() }),
  },
  // ------------------------------------------------------- second factor
  'POST /api/v1/auth/verify/options': {
    summary: 'Get a passkey challenge',
    description:
      'Console session only. `purpose: "sign_in"` is for a pending session (409 ' +
      'OF_SECOND_FACTOR_NOT_PENDING otherwise); `purpose: "step_up"` is for a verified session: ' +
      'with `action` and `resource` (both from an OF_STEP_UP_REQUIRED answer) to confirm that ' +
      'protected action, without them to prove a passkey inline for removing a factor or ' +
      'regenerating recovery codes. `action` and `resource` apply to `step_up` only, come ' +
      'together and must name a cataloged action and a path one of its routes serves (400 ' +
      'OF_STEP_UP_ACTION_INVALID). Returns WebAuthn ' +
      "request options (user verification required) for the caller's passkeys and stores the " +
      'challenge server-side, bound to this session, purpose, action and resource, for 5 ' +
      'minutes; asking again replaces it. 409 OF_PASSKEYS_UNAVAILABLE when CONSOLE_PUBLIC_ORIGIN is not configured, ' +
      '404 OF_PASSKEY_NOT_REGISTERED when the caller has no passkey.',
    body: verifyOptionsInput,
    response: z.looseObject({
      options: z.looseObject({}).describe('PublicKeyCredentialRequestOptionsJSON'),
      expiresAt: timestamp,
    }),
  },
  'POST /api/v1/auth/verify': {
    summary: 'Verify a second factor (sign-in or step-up)',
    description:
      'Session credential only. Without `purpose` (or `purpose: "sign_in"`), for a session whose ' +
      'sign-in returned `secondFactorRequired: true`. ' +
      'Accepts a TOTP code (RFC 6238, 6 digits, 30 s, one step of drift; a code is accepted once), ' +
      'an unused recovery code, or a passkey assertion (`{method: "passkey", response}`) answering ' +
      'the `sign_in` challenge from `POST /api/v1/auth/verify/options`; the challenge is consumed ' +
      'whatever the outcome, user verification is required, the origin and RP ID must match ' +
      'CONSOLE_PUBLIC_ORIGIN, and a signature counter that does not rise (unless it stays zero) ' +
      'is refused. On success the pending session is revoked and a new aal 2 ' +
      'session with the same absolute expiry is returned with a new token, once. Every attempt is ' +
      'counted before it is checked, per principal and client address (five in five minutes) and ' +
      'per principal across all addresses (fifty an hour, then a lock of 15 minutes doubling to a ' +
      'day, audited as `auth.second_factor.locked` and notified); past either, 429 ' +
      'OF_SECOND_FACTOR_RATE_LIMITED with Retry-After. Audited as ' +
      '`auth.second_factor.succeeded` / `.failed` (with the passkey id and name, never key ' +
      'material); codes are never recorded. ' +
      'With `purpose: "step_up"`, `action` and `resource` (from an OF_STEP_UP_REQUIRED answer), ' +
      'a verified session confirms one protected action: a passkey must answer the challenge ' +
      'issued for that same action and resource. The session keeps its token; its step-up time ' +
      'is renewed in place (opening the policy grace window), and for an action in `always` ' +
      'mode a single-use `stepUpToken` is returned, valid for two minutes for this session, ' +
      'action and resource only, to send as `x-openflare-step-up` when retrying the request. ' +
      '409 OF_SECOND_FACTOR_NOT_ENROLLED for a principal without a factor. Audited as ' +
      '`auth.step_up.succeeded` / `.failed`; repeated failures are rate limited as above and ' +
      'notified (`auth.second_factor.repeated_failures`).',
    body: verifyInput,
    response: z.union([
      z.looseObject({
        token: z.string(),
        principal: SessionPrincipal,
        aal: z.literal(2),
        session: ConsoleSession,
        recoveryCodesRemaining: z
          .number()
          .int()
          .optional()
          .describe('Present when a recovery code was used.'),
      }),
      z.looseObject({
        purpose: z.literal('step_up'),
        aal: z.number().int(),
        action: z.string().nullable(),
        resource: z.string().nullable(),
        stepUpAt: timestamp,
        stepUpToken: z
          .string()
          .regex(/^ofsu_[0-9a-f]{64}$/)
          .optional()
          .describe('Present for an action in `always` mode; shown once.'),
        stepUpTokenExpiresAt: timestamp.optional(),
        recoveryCodesRemaining: z
          .number()
          .int()
          .optional()
          .describe('Present when a recovery code was used.'),
      }),
    ]),
  },
  // ------------------------------------------------------------- CLI auth
  'POST /api/v1/cli-auth/requests': {
    summary: 'Register a pending CLI browser-login request',
    description:
      'Unauthenticated: records the PKCE S256 challenge, loopback port and key label of one `of login` run and returns a short-lived id (300 seconds) that the approval page names. A challenge can be registered once; a second registration answers 409 `OF_CLI_AUTH_REQUEST_EXISTS`. Registration grants nothing. Attempts are limited per client address (IPv6 grouped by /64) and process-wide; past either bound the answer is 429 `OF_CLI_AUTH_RATE_LIMITED` with `Retry-After`, before the body is parsed.',
    body: cliAuthRegisterInput,
    response: z.looseObject({ id: z.string(), expiresInSeconds: z.number().int() }),
    public: true,
  },
  'GET /api/v1/cli-auth/requests/:id': {
    summary: 'Read a pending CLI browser-login request',
    description:
      'Master administrator access only. Returns the loopback port and key label the CLI registered, so the approval page shows server state instead of URL parameters. An unknown id answers 404 `OF_CLI_AUTH_UNKNOWN`, an expired one 410 `OF_CLI_AUTH_EXPIRED` and an approved one 409 `OF_CLI_AUTH_USED`.',
    response: z.looseObject({
      id: z.string(),
      port: z.number().int(),
      label: z.string(),
      expiresAt: z.string(),
    }),
  },
  'POST /api/v1/cli-auth/requests/:id/approve': {
    summary: 'Approve a registered CLI browser-login request',
    description:
      'Master administrator access only. Returns a one-time PKCE login code valid for two minutes for exactly the challenge and label stored in that registration; only its hash is stored. The registration can be approved once: an unknown id answers 404 `OF_CLI_AUTH_UNKNOWN`, an expired one 410 `OF_CLI_AUTH_EXPIRED` and an approved one 409 `OF_CLI_AUTH_USED`.',
    response: z.looseObject({ code: z.string(), expiresInSeconds: z.number().int() }),
  },
  'POST /api/v1/cli-auth/approve': {
    summary: 'Approve a CLI browser-login challenge (deprecated)',
    description:
      'Deprecated: approve a challenge supplied by the approval URL, for CLI releases that predate request registration. New clients register a pending request and approve it by id instead. Master administrator access only. Returns a one-time PKCE login code valid for two minutes; only its hash is stored. Reusing a challenge answers 409 `OF_CLI_AUTH_USED`.',
    deprecated: true,
    body: cliAuthApproveInput,
    response: z.looseObject({ code: z.string(), expiresInSeconds: z.number().int() }),
  },
  'POST /api/v1/cli-auth/exchange': {
    summary: 'Exchange a CLI login code for an API key',
    description:
      'Unauthenticated PKCE redemption: the verifier proves possession of the original login challenge. A code is consumed on the first exchange attempt and the plaintext `ofk_` token is returned once. Attempts are limited per client address (IPv6 grouped by /64) and process-wide; past either bound the answer is 429 `OF_CLI_AUTH_RATE_LIMITED` with `Retry-After`, before the code is looked up or consumed.',
    body: cliAuthExchangeInput,
    response: z.looseObject({ token: z.string(), keyId: z.string(), expiresAt: z.string() }),
    public: true,
  },
  'GET /api/v1/auth/member-api-keys': {
    summary: 'List the calling member’s API keys',
    response: z.looseObject({
      keys: z.array(MemberApiKey),
      policy: MemberApiKeyPolicy,
      requiresPassword: z.boolean(),
    }),
  },
  'POST /api/v1/auth/member-api-keys': {
    summary: 'Create a member API key',
    description:
      'The plaintext `ofp_` token is returned once, by this call only. Members with a second factor need an aal-2 session (and step-up when policy requires it); members without a factor must re-enter their password.',
    body: createMemberApiKeyInput,
    status: 201,
    response: z.looseObject({ key: MemberApiKey.extend({ token: z.string() }) }),
  },
  'DELETE /api/v1/auth/member-api-keys/:id': {
    summary: 'Revoke one of the calling member’s API keys',
    response: z.looseObject({ revoked: z.literal(true) }),
  },
  'GET /api/v1/auth/mfa': {
    summary: "Describe the caller's second factors",
    description:
      'Console sessions, member credentials and the master token (which describes the admin).',
    response: z.looseObject({
      totp: z.looseObject({
        enrolled: z.boolean(),
        confirmedAt: timestamp,
        pendingExpiresAt: timestamp.describe('Set while an unconfirmed enrollment is still valid.'),
      }),
      passkeys: z.looseObject({
        available: z
          .boolean()
          .describe('False when CONSOLE_PUBLIC_ORIGIN is unset or unusable; see the message.'),
        rpId: z.string().optional(),
        origin: z.string().optional(),
        unavailableReason: z.enum(['not_configured', 'invalid_origin']).optional(),
        unavailableMessage: z.string().optional(),
        max: z.number().int(),
        items: z.array(Passkey),
      }),
      recoveryCodes: z.looseObject({ remaining: z.number().int() }),
    }),
  },
  'POST /api/v1/auth/mfa/totp': {
    summary: 'Start enrolling an authenticator app',
    description:
      'Console session only. Needs the current sign-in password (the console password for the ' +
      'admin, the member credential for a member): 401 OF_REAUTH_FAILED otherwise, counted like a ' +
      'second-factor attempt and audited as `auth.reauth.failed`. Issues a new secret, valid for ' +
      '10 minutes until confirmed; calling again replaces a pending secret. One factor per ' +
      'principal: 409 OF_MFA_ALREADY_ENROLLED once one is confirmed. The secret is returned here ' +
      'only and stored sealed.',
    body: totpEnrollInput,
    status: 201,
    response: z.looseObject({
      secret: z.string().describe('Base32 secret, for manual entry.'),
      otpauthUri: z.string().describe('`otpauth://totp/...` URI, for a QR code.'),
      expiresAt: timestamp,
    }),
  },
  'POST /api/v1/auth/mfa/totp/confirm': {
    summary: 'Confirm an authenticator app enrollment',
    description:
      'Console session only. Checks a code against the pending secret, then enables the factor, ' +
      'replaces the calling session with a new aal 2 session (new token, same absolute expiry; ' +
      'the old token stops working) and returns ten recovery codes, once, unless unused codes ' +
      'already exist (issued with a passkey): then `recoveryCodes` is empty. Audited as ' +
      '`auth.mfa.enrolled` and notified.',
    body: totpConfirmInput,
    response: z.looseObject({
      enrolled: z.literal(true),
      aal: z.literal(2),
      recoveryCodes: z.array(z.string()),
      token: z.string().describe('The new session token. The console keeps it in its cookie.'),
      session: ConsoleSession,
    }),
  },
  'DELETE /api/v1/auth/mfa/totp': {
    summary: 'Remove the authenticator app',
    description:
      'Console session only; needs a current second-factor proof in the body (TOTP code, ' +
      'recovery code, or a passkey assertion for a `step_up` challenge). When it was the last ' +
      'factor, also deletes every recovery code, ends every other console session of the caller ' +
      "and revokes MCP grants made from a member's bare credential; with a passkey left, nothing " +
      'else changes. Audited as `auth.mfa.removed` and notified.',
    body: secondFactorInput,
    response: FactorRemoved,
  },
  'POST /api/v1/auth/mfa/recovery-codes': {
    summary: 'Regenerate recovery codes',
    description:
      'Console session only; needs a current second-factor proof in the body (as for removal). ' +
      'Replaces every recovery code with ten new ones, returned once. 404 when no factor is ' +
      'enrolled. Audited as `auth.recovery_codes.regenerated`.',
    body: secondFactorInput,
    response: z.looseObject({ recoveryCodes: z.array(z.string()) }),
  },
  'POST /api/v1/auth/mfa/passkeys/options': {
    summary: 'Start registering a passkey',
    description:
      'Console session only. Needs the current sign-in password, as for an authenticator app ' +
      '(401 OF_REAUTH_FAILED, counted and audited). Returns WebAuthn creation options (user ' +
      'verification required, resident key preferred, attestation `none`, EdDSA/ES256/RS256) for ' +
      'the RP ID derived from CONSOLE_PUBLIC_ORIGIN; the challenge is stored server-side, bound to ' +
      'this session, for 5 minutes. 409 OF_PASSKEYS_UNAVAILABLE when CONSOLE_PUBLIC_ORIGIN is not ' +
      'configured; 409 OF_PASSKEY_LIMIT at 20 passkeys.',
    body: passkeyRegistrationOptionsInput,
    status: 201,
    response: z.looseObject({
      options: z.looseObject({}).describe('PublicKeyCredentialCreationOptionsJSON'),
      expiresAt: timestamp,
    }),
  },
  'POST /api/v1/auth/mfa/passkeys': {
    summary: 'Register a passkey',
    description:
      'Console session only. Verifies the authenticator response against the stored challenge ' +
      '(consumed whatever the outcome; 409 OF_PASSKEY_CHALLENGE_INVALID when missing, expired or ' +
      'used) and CONSOLE_PUBLIC_ORIGIN (400 OF_PASSKEY_REGISTRATION_FAILED). The name is ' +
      'required and unique per principal, ignoring case (409 OF_PASSKEY_NICKNAME_TAKEN). On ' +
      'success the calling session is replaced by a new aal 2 session (new token returned once), ' +
      'ten recovery codes are issued when none are left unused (otherwise `recoveryCodes` is ' +
      "empty), and MCP grants made from a member's bare credential are revoked. Audited as " +
      '`auth.mfa.enrolled` (passkey id and name only) and notified.',
    body: passkeyRegisterInput,
    response: z.looseObject({
      enrolled: z.literal(true),
      passkey: Passkey,
      aal: z.literal(2),
      recoveryCodes: z.array(z.string()),
      token: z.string().describe('The new session token. The console keeps it in its cookie.'),
      session: ConsoleSession,
    }),
  },
  'PATCH /api/v1/auth/mfa/passkeys/:id': {
    summary: 'Rename a passkey',
    description:
      "Console session only; the caller's own passkeys. Audited as `auth.mfa.renamed` with the " +
      'old and new names. 409 OF_PASSKEY_NICKNAME_TAKEN when another passkey has the name.',
    body: passkeyRenameInput,
    response: Passkey,
  },
  'DELETE /api/v1/auth/mfa/passkeys/:id': {
    summary: 'Remove a passkey',
    description:
      'Console session only; needs a current second-factor proof in the body (any passkey of ' +
      'the caller for a `step_up` challenge, a TOTP code or a recovery code). As for removing ' +
      'the authenticator app, the last factor also takes the recovery codes, the other sessions ' +
      "and a member's credential-derived MCP grants with it; removing one of several does not. " +
      'Audited as `auth.mfa.removed` and notified.',
    body: secondFactorInput,
    response: FactorRemoved,
  },
  'DELETE /api/v1/members/:login/mfa': {
    summary: "Reset a member's second factor",
    description:
      "Master token only. Deletes the member's authenticator app, passkeys and recovery codes, " +
      'revokes MCP grants made from the bare credential and ends every console session of that ' +
      'member. Audited as `auth.mfa.reset`.',
    response: z.looseObject({
      login: z.string(),
      totpRemoved: z.boolean(),
      passkeysRemoved: z.number().int(),
      recoveryCodesDeleted: z.number().int(),
      sessionsRevoked: z.number().int(),
    }),
  },
  'DELETE /api/v1/members/:login': {
    summary: 'Revoke a member principal',
    description:
      'Revokes the member credential, disables the matching member user, revokes its member API keys and ends its console sessions. Team grant rows remain as audit/history state.',
    response: z.looseObject({
      login: z.string(),
      memberApiKeysRevoked: z.number().int(),
    }),
  },
  // ---------------------------------------------------------------- users
  'GET /api/v1/users': {
    summary: 'List console users',
    description:
      'Owner or admin only (the master principal; API keys are refused). Owners first, then admins, then members.',
    response: z.looseObject({ users: z.array(User) }),
  },
  'POST /api/v1/users': {
    summary: 'Create a console user',
    description:
      'Owner or admin only; only an owner (or the master token) may create an owner or admin. The password must be at least 12 characters, not a common or predictable password (keyboard runs, repeats, common words with digits added), and not contain the login or the mailbox of the email (400 OF_PASSWORD_WEAK). A member user also gets a member principal with no team grants and a random, never-revealed `ofm_` credential: grant teams with `PUT /api/v1/teams/:teamId/members/:login`. A login is never reused (409 OF_USER_EXISTS). Audited as `user.create`.',
    body: createUserInput,
    status: 201,
    response: User,
  },
  'GET /api/v1/users/:login': {
    summary: 'Get a console user',
    description: 'Owner or admin only.',
    response: User,
  },
  'PATCH /api/v1/users/:login': {
    summary: 'Change a console user',
    description:
      "Owner or admin only; changing an owner or admin, or granting either role, needs an owner (403 OF_USERS_OWNER_REQUIRED). The last enabled owner can be neither demoted nor disabled (409 OF_LAST_OWNER), and nobody can disable themselves. Disabling ends the user's sessions (for an owner or admin also the `ofk_` API keys its console sessions minted, `of login` included; for a member user its credential, member API keys and credential-derived MCP grants); re-enabling a member user gives it a fresh random credential. Moving between the member role and owner/admin needs the user to have a password (409 OF_PASSWORD_REQUIRED) and is refused for the `admin` user (409 OF_USER_LOGIN_RESERVED); it ends the user's sessions and the access tied to its old role (the same keys and grants as disabling, and its team grants when promoted), keeps its second factors and gives a new member principal a fresh random credential. Audited as `user.update`.",
    body: updateUserInput,
    response: User,
  },
  'POST /api/v1/users/:login/rename': {
    summary: 'Rename a console user',
    description:
      "Any signed-in user may rename itself; renaming another user needs an owner or admin, and an owner for an owner or admin (403 OF_USERS_OWNER_REQUIRED). The old login is retired and never handed out again; a login that is or was in use, `admin` and `master` are refused (409 OF_USER_EXISTS), and the `admin` user cannot be renamed (409 OF_USER_LOGIN_RESERVED). Second factors, team grants, member API keys and MCP grants follow the user. Its sessions end, except the caller's own on a self-rename (`sessionContinues`). Audited as `user.rename`.",
    body: renameUserInput,
    response: z.looseObject({
      user: User,
      sessionsRevoked: z.number().int(),
      sessionContinues: z.boolean(),
    }),
  },
  'POST /api/v1/auth/password': {
    summary: 'Set or change your own password',
    description:
      'Console session only. `currentPassword` is the current password, or while the user has none the legacy credential it signed in with (the console password for `admin`, the `ofm_` credential for a member; 401 OF_REAUTH_FAILED otherwise). Afterwards the legacy credential no longer signs in, every other session of the user ends (for an owner or admin also the `ofk_` API keys its console sessions minted, `of login` included) and the current session continues. Wrong current passwords count against the same per-session, per-address and per-user buckets as MFA enrollment re-auth; past them, 429 OF_SECOND_FACTOR_RATE_LIMITED with Retry-After (failures audited as `auth.reauth.failed`). While too many password checks are already running, 429 OF_PASSWORD_BUSY. Audited as `auth.password.changed`.',
    body: changePasswordInput,
    response: z.looseObject({ changed: z.literal(true), sessionsRevoked: z.number().int() }),
  },
  'GET /api/v1/auth/profile': {
    summary: 'Describe your own console user',
    response: User,
  },
  'PATCH /api/v1/auth/profile': {
    summary: 'Change your own email or display name',
    description:
      "Console session only. Emails are unique across users (409 OF_USER_EMAIL_TAKEN). Changing `email` (setting, replacing or clearing it) needs `currentPassword`: the current password, or while the user has none the legacy credential it signed in with (the console password for `admin`, the `ofm_` credential for a member). While the user has no password, a second-factor confirmation within the step-up policy's grace minutes also suffices. Without either, 403 OF_REAUTH_REQUIRED; a wrong `currentPassword` is 401 OF_REAUTH_FAILED and counts against the same buckets as `POST /api/v1/auth/password` (429 OF_SECOND_FACTOR_RATE_LIMITED with Retry-After; failures audited as `auth.reauth.failed`). Changing only `displayName`, or sending the current email again, needs no proof and ignores `currentPassword`. An email change spends the user's open self-service password reset links (links an owner or admin generated stay) and, with SMTP and CONSOLE_PUBLIC_ORIGIN configured, emails a notice to the old address. Audited as `user.profile.update`.",
    body: updateProfileInput,
    response: User,
  },
  // ------------------------------------------------- invitations and resets
  'POST /api/v1/invites': {
    summary: 'Invite someone to become a console user',
    description:
      'Owner or admin only; inviting an admin needs an owner (403 OF_USERS_OWNER_REQUIRED). A member invitation may name one team (`teamRole` deployer or viewer, default viewer); an admin invitation cannot (admins reach every team). An email that already has a user is refused (409 OF_USER_EMAIL_TAKEN) unless the invitation adds a team grant to that member user. Returns the single-use `ofi_` token and link once; the link expires after seven days. With SMTP and CONSOLE_PUBLIC_ORIGIN configured the link is also emailed (`emailSent`). Audited as `invite.create`.',
    body: createInviteInput,
    status: 201,
    response: z.looseObject({
      invite: Invite,
      token: z.string(),
      url: z.string().nullable().describe('Absolute link when CONSOLE_PUBLIC_ORIGIN is set.'),
      path: z.string().describe('Console page path of the link.'),
      emailSent: z.boolean(),
    }),
  },
  'GET /api/v1/invites': {
    summary: 'List invitations',
    description: 'Owner or admin only. The newest 200, any status.',
    response: z.looseObject({ invites: z.array(Invite) }),
  },
  'DELETE /api/v1/invites/:id': {
    summary: 'Revoke an invitation',
    description:
      'Owner or admin only; an admin invitation needs an owner. Only a pending invitation can be revoked (409 OF_INVITE_NOT_PENDING). Audited as `invite.revoke`.',
    response: z.looseObject({ invite: Invite }),
  },
  'POST /api/v1/invites/inspect': {
    summary: 'Describe an invitation by its token',
    description:
      'Unauthenticated. 404 OF_INVITE_INVALID for an unknown, used, revoked or expired token; failures are limited per client address (429 OF_RATE_LIMITED with Retry-After). `existingUser` means the email already has a user, which signs in and accepts with `POST /api/v1/auth/invites/accept`.',
    body: inspectInviteInput,
    public: true,
    response: z.looseObject({
      email: z.string(),
      platformRole: z.enum(['admin', 'member']),
      teamId: z.string().nullable(),
      teamName: z.string().nullable(),
      teamRole: z.enum(['deployer', 'viewer']).nullable(),
      invitedBy: z.string(),
      expiresAt: z.string(),
      existingUser: z.boolean(),
    }),
  },
  'POST /api/v1/invites/accept': {
    summary: 'Accept an invitation as a new console user',
    description:
      "Unauthenticated. Creates the user with the invitation's email and role, the chosen login and password, and for a member the invitation's team grant; then sign in with `POST /api/v1/auth/sign-in`. The token works once (404 OF_INVITE_INVALID otherwise, limited per client address like inspect). Taken, retired or reserved logins are refused (409 OF_USER_EXISTS), as is an email that meanwhile has a user (409 OF_USER_EMAIL_TAKEN); weak passwords 400 OF_PASSWORD_WEAK. Audited as `invite.accept`.",
    body: acceptInviteInput,
    status: 201,
    public: true,
    response: z.looseObject({ user: User }),
  },
  'POST /api/v1/auth/invites/accept': {
    summary: 'Accept an invitation as your existing member user',
    description:
      "Console session of a member user whose email is the invitation's (403 OF_INVITE_EMAIL_MISMATCH otherwise). Adds the invitation's team grant; an existing deployer grant is never lowered. An invitation that grants nothing to the caller is refused (409 OF_INVITE_NOTHING_TO_ADD). Audited as `invite.accept`.",
    body: acceptInviteAsUserInput,
    response: z.looseObject({ teamId: z.string(), teamRole: z.enum(['deployer', 'viewer']) }),
  },
  'POST /api/v1/auth/password-reset': {
    summary: 'Ask for a password reset link by email',
    description:
      'Unauthenticated. Always 202, whether or not the address has a user. With SMTP and CONSOLE_PUBLIC_ORIGIN configured (`emailDelivery`), the enabled user that owns the address gets a single-use `ofr_` link valid for one hour. Requests are limited per client address (429 OF_RATE_LIMITED with Retry-After) and per email address (silently: no further email).',
    body: requestPasswordResetInput,
    status: 202,
    public: true,
    response: z.looseObject({ accepted: z.literal(true), emailDelivery: z.boolean() }),
  },
  'POST /api/v1/auth/password-reset/complete': {
    summary: 'Set a new password with a reset link',
    description:
      "Unauthenticated. Sets the password of the link's user and ends every session it has (for an owner or admin also the `ofk_` API keys its sessions minted; for a member its credential-derived MCP grants). Second factors stay. The link and the user's other open links stop working. 404 OF_PASSWORD_RESET_INVALID for an unknown, used or expired link or a disabled user, limited per client address (429 OF_RATE_LIMITED); weak passwords 400 OF_PASSWORD_WEAK. Audited as `auth.password_reset.completed`.",
    body: completePasswordResetInput,
    public: true,
    response: z.looseObject({ login: z.string(), sessionsRevoked: z.number().int() }),
  },
  'POST /api/v1/users/:login/password-reset-link': {
    summary: 'Generate a password reset link for a console user',
    description:
      'Owner or admin only; an owner or admin target needs an owner (403 OF_USERS_OWNER_REQUIRED). For installations without SMTP: hand the single-use link over yourself. It is valid for 24 hours and returned once. Disabled users are refused (409 OF_USER_DISABLED). Audited as `user.password_reset_link`.',
    status: 201,
    response: z.looseObject({
      login: z.string(),
      token: z.string(),
      url: z.string().nullable(),
      path: z.string(),
      expiresAt: z.string(),
    }),
  },
  'GET /api/v1/setup': {
    summary: 'Whether first-run setup is open',
    description:
      'Unauthenticated. `required` is true while a setup token (OF_SETUP_TOKEN) is configured, no console password (CONSOLE_AUTH_PASSWORD) is, setup has never completed and no owner or admin has a password. The console sends every page to `/setup` while it is.',
    public: true,
    response: z.looseObject({ required: z.boolean() }),
  },
  'POST /api/v1/setup/verify': {
    summary: 'Check a first-run setup token',
    description:
      'Unauthenticated. Changes nothing but the failure budget: wrong tokens answer 401 OF_SETUP_TOKEN_INVALID and count against one installation-wide budget of 5, after which setup locks for 15 minutes (429 OF_RATE_LIMITED with Retry-After). 404 OF_SETUP_CLOSED once setup is not open. Wrong tokens are audited as `setup.token_rejected`.',
    body: verifySetupInput,
    public: true,
    response: z.looseObject({ valid: z.literal(true) }),
  },
  'POST /api/v1/setup/complete': {
    summary: 'Finish first-run setup',
    description:
      'Unauthenticated; the setup token is checked as in `POST /api/v1/setup/verify`. Gives the owner (login `admin`) its email, password and optional display name, and optionally creates the first team (409 OF_TEAM_EXISTS if the id is taken). When the step-up policy did not ask anyone to enroll a second factor, owners and admins now must. Setup then closes for good; sign in with `POST /api/v1/auth/sign-in`. Weak passwords 400 OF_PASSWORD_WEAK. Audited as `setup.complete`.',
    body: completeSetupInput,
    status: 201,
    public: true,
    response: z.looseObject({ user: User, team: Team.nullable() }),
  },
  // ------------------------------------------------------------ audit log
  'GET /api/v1/audit-events': {
    summary: 'List audit events',
    description:
      'Master token only. Newest first, paged by `cursor`. With `format=csv|json` the response is instead a streamed file attachment (not the JSON envelope).',
    query: auditEventsQuery,
    response: z.looseObject({ events: z.array(AuditEvent), nextCursor: z.string().nullable() }),
  },
  'POST /api/v1/audit-events': {
    summary: 'Report a console-side audit event',
    description:
      'Master bearer token only (console sessions are refused). Restricted to `console.*` and `update.*` actions.',
    body: reportAuditEventInput,
    status: 201,
    response: z.looseObject({ recorded: z.literal(true) }),
  },
  // ------------------------------------------------------------- step-up
  'GET /api/v1/auth/step-up/actions': {
    summary: 'List step-up actions',
    description: 'Master token only. The action catalog grouped by category.',
    response: z.looseObject({
      categories: z.array(
        z.looseObject({
          id: z.enum(Object.keys(STEP_UP_CATEGORIES) as [string, ...string[]]),
          label: z.string(),
          actions: z.array(StepUpAction),
        })
      ),
    }),
  },
  'GET /api/v1/auth/step-up/policy': {
    summary: 'Get the step-up policy',
    description: 'Master token only. Without a stored policy the Recommended preset applies.',
    response: StepUpPolicy,
  },
  'PUT /api/v1/auth/step-up/policy': {
    summary: 'Update the step-up policy',
    description:
      'Master token only. Omitted fields keep their value; `preset` resets every action mode ' +
      'before `actions` applies. Unknown action ids, and `off` for an always-protected action, ' +
      'are rejected with 400, and so is `requireEnrollment: off` once first-run setup has ' +
      'completed (`OF_STEP_UP_ENROLLMENT_FLOOR`). Audited as `auth.policy.updated` with a ' +
      'before/after diff.',
    body: stepUpPolicyUpdateInput,
    response: StepUpPolicy,
  },
  // ------------------------------------------------------ forge connections
  'GET /api/v1/git-deploy/connections': {
    summary: 'List GitLab/Gitea connections',
    response: z.looseObject({ connections: z.array(GitConnection) }),
  },
  'POST /api/v1/git-deploy/connections': {
    summary: 'Create a GitLab/Gitea connection',
    description:
      'Master token only. A generated `webhookSecret` is returned once, by this call only; it is omitted when the caller supplied one.',
    body: createGitConnectionInput,
    status: 201,
    response: z.looseObject({ connection: GitConnection, webhookSecret: z.string().optional() }),
  },
  'GET /api/v1/git-deploy/connections/:connectionId': {
    summary: 'Get a GitLab/Gitea connection',
    response: z.looseObject({ connection: GitConnection }),
  },
  'PATCH /api/v1/git-deploy/connections/:connectionId': {
    summary: 'Update a GitLab/Gitea connection',
    description:
      'Master token only. With `rotateWebhookSecret: true` the new `webhookSecret` is returned once.',
    body: patchGitConnectionInput,
    response: z.looseObject({ connection: GitConnection, webhookSecret: z.string().optional() }),
  },
  // ---------------------------------------------------------- GitHub Apps
  'POST /api/v1/git-deploy/github-app/manifest': {
    summary: 'Start creating a GitHub App from a manifest',
    description:
      'Master token only. Returns the GitHub App creation form action URL and fields, including the ' +
      'single-use `state` bound to this session. `organization` is required for an organization-owned App.',
    body: manifestStartBody,
    response: z.looseObject({
      actionUrl: z.string(),
      fields: z.looseObject({ manifest: z.string(), state: z.string() }),
    }),
  },
  'POST /api/v1/git-deploy/github-app/connect': {
    summary: 'Connect an existing GitHub App',
    description:
      'Master token only. Verifies the uploaded private key with GitHub (`GET /app`) and seals all ' +
      'credentials; the response carries only presence flags. `privateKeyPem`, `webhookSecret` and ' +
      '`clientSecret` are write-only inputs and are never returned.',
    body: connectBody,
    status: 201,
    response: z.looseObject({ app: GitHubApp }),
  },
  'PUT /api/v1/git-deploy/github-app/:appId/key': {
    summary: 'Replace the private key of a GitHub App',
    description:
      'Master token only. The new key must belong to the stored App (same slug and owner). ' +
      '`privateKeyPem` is a write-only input and is never returned.',
    body: rotateKeyBody,
    response: z.looseObject({ app: GitHubApp }),
  },
  'POST /api/v1/git-deploy/github-app/installations/start': {
    summary: 'Start installing a GitHub App',
    description:
      'Master token only. Re-verifies the stored App identity, then returns the GitHub installation ' +
      'URL carrying a single-use `state` bound to this session and App.',
    body: installStartBody,
    response: z.looseObject({ url: z.string() }),
  },
  'PUT /api/v1/git-deploy/installations/:installationId': {
    summary: 'Create or update a GitHub App installation',
    description:
      'Upserts the installation record. For a legacy installation the caller must supply ' +
      '`privateKeySecretRef` and `webhookSecretRef` (external credential pointers, never secret ' +
      'material); a managed-App installation keeps its credentials in the App record. Returns 201 on ' +
      'create and 200 on update.',
    body: installationBody,
    status: 201,
    alsoStatus: [200],
    response: z.looseObject({ installation: GitHubInstallation }),
  },
  'GET /api/v1/cells/:cellId/teams/:teamId/git-deploy/detection-preview': {
    summary: 'Preview app build detection for a GitHub repository',
    description:
      'Reads the selected branch tree and the detector allowlist through the GitHub App installation. ' +
      'No clone, checkout or build job runs; a repository with a Dockerfile also returns its ' +
      'final-stage `EXPOSE` port as `portHint`. The team must already use the installation through ' +
      'a repository binding.',
    query: gitDetectionPreviewQuery,
    response: GitDetectionPreview,
  },
  // -------------------------------------------------------- notifications
  'GET /api/v1/notifications/event-types': {
    summary: 'List notification event types',
    response: z.looseObject({
      smtpConfigured: z.boolean(),
      eventTypes: z.array(
        z.looseObject({
          type: z.string(),
          scope: z.string(),
          severity: z.string(),
          emitted: z.boolean(),
          description: z.string(),
        })
      ),
    }),
  },
  [`GET ${GN}`]: {
    summary: 'List global notification channels',
    response: z.array(NotificationChannel),
  },
  [`POST ${GN}`]: {
    summary: 'Create a global notification channel',
    description:
      'Generic webhook channels return their signing `secret`; it can be re-read through the audited reveal-secret operation.',
    body: createNotificationChannelInput,
    status: 201,
    response: NotificationChannel.extend({ secret: z.string().optional() }),
  },
  [`GET ${GN}/:channelId`]: {
    summary: 'Get a global notification channel',
    response: NotificationChannel,
  },
  [`PATCH ${GN}/:channelId`]: {
    summary: 'Update a global notification channel',
    body: patchNotificationChannelInput,
    response: NotificationChannel,
  },
  [`DELETE ${GN}/:channelId`]: {
    summary: 'Delete a global notification channel',
    response: z.looseObject({ id: z.string(), deleted: z.literal(true) }),
  },
  [`POST ${GN}/:channelId/rotate-secret`]: {
    summary: 'Rotate a global webhook channel signing secret',
    description:
      'The new secret is returned in this response and can be re-read through the audited reveal-secret operation.',
    response: z.looseObject({ id: z.string(), secret: z.string() }),
  },
  [`POST ${GN}/:channelId/reveal-secret`]: {
    summary: 'Reveal a global webhook channel signing secret',
    description:
      'Authorized recovery read for the current secret; the secret itself is never written to audit details.',
    response: z.looseObject({ id: z.string(), secret: z.string() }),
  },
  [`POST ${GN}/:channelId/test`]: {
    summary: 'Send a test notification on a global channel',
    description: 'Rate-limited to 5 calls per channel per minute.',
    response: z.looseObject({
      deliveryId: z.string(),
      ok: z.boolean(),
      statusCode: z.number().int().nullable(),
      error: z.string().nullable(),
    }),
  },
  [`GET ${GN}/:channelId/deliveries`]: {
    summary: 'List recent deliveries of a global notification channel',
    response: z.array(NotificationDelivery),
  },
  [`GET ${TN}`]: {
    summary: 'List team notification channels',
    response: z.array(NotificationChannel),
  },
  [`POST ${TN}`]: {
    summary: 'Create a team notification channel',
    description:
      'Generic webhook channels return their signing `secret`; it can be re-read through the audited reveal-secret operation.',
    body: createNotificationChannelInput,
    status: 201,
    response: NotificationChannel.extend({ secret: z.string().optional() }),
  },
  [`GET ${TN}/:channelId`]: {
    summary: 'Get a team notification channel',
    response: NotificationChannel,
  },
  [`PATCH ${TN}/:channelId`]: {
    summary: 'Update a team notification channel',
    body: patchNotificationChannelInput,
    response: NotificationChannel,
  },
  [`DELETE ${TN}/:channelId`]: {
    summary: 'Delete a team notification channel',
    response: z.looseObject({ id: z.string(), deleted: z.literal(true) }),
  },
  [`POST ${TN}/:channelId/rotate-secret`]: {
    summary: 'Rotate a team webhook channel signing secret',
    description:
      'The new secret is returned in this response and can be re-read through the audited reveal-secret operation.',
    response: z.looseObject({ id: z.string(), secret: z.string() }),
  },
  [`POST ${TN}/:channelId/reveal-secret`]: {
    summary: 'Reveal a team webhook channel signing secret',
    description:
      'Authorized recovery read for the current secret; the secret itself is never written to audit details.',
    response: z.looseObject({ id: z.string(), secret: z.string() }),
  },
  [`POST ${TN}/:channelId/test`]: {
    summary: 'Send a test notification on a team channel',
    description: 'Rate-limited to 5 calls per channel per minute.',
    response: z.looseObject({
      deliveryId: z.string(),
      ok: z.boolean(),
      statusCode: z.number().int().nullable(),
      error: z.string().nullable(),
    }),
  },
  [`GET ${TN}/:channelId/deliveries`]: {
    summary: 'List recent deliveries of a team notification channel',
    response: z.array(NotificationDelivery),
  },
  // ------------------------------------------------------ PR previews
  [`GET ${W}/git-deploy/preview-settings`]: {
    summary: 'Get pull request preview settings',
    response: z.looseObject({ settings: PreviewSettings }),
  },
  [`PUT ${W}/git-deploy/preview-settings`]: {
    summary: 'Update pull request preview settings',
    description: 'Disabling previews tears down every live preview of the Worker.',
    body: previewSettingsInput,
    response: z.looseObject({ settings: PreviewSettings, tornDown: z.number().int() }),
  },
  [`GET ${W}/git-deploy/previews`]: {
    summary: 'List pull request previews',
    query: previewListQuery,
    response: z.looseObject({ previews: z.array(Preview) }),
  },
  [`GET ${W}/git-deploy/previews/:previewId`]: {
    summary: 'Get a pull request preview',
    response: z.looseObject({ preview: Preview }),
  },
  [`DELETE ${W}/git-deploy/previews/:previewId`]: {
    summary: 'Tear down a pull request preview',
    response: z.looseObject({ preview: Preview.nullable() }),
  },
  [`POST ${W}/git-deploy/previews/:previewId/link`]: {
    summary: 'Get a shareable pull request preview link',
    description: 'For `TOKEN` previews the link carries the preview access token.',
    response: z.looseObject({ preview: Preview, accessUrl: z.string().nullable() }),
  },
  [`POST ${W}/git-deploy/previews/:previewId/approve`]: {
    summary: 'Approve a fork pull request preview at a head commit',
    body: approvePreviewInput,
    response: z.looseObject({
      outcome: z.string(),
      deploymentId: z.string().nullable(),
      preview: Preview.nullable(),
    }),
  },
  [`POST ${W}/git-deploy/redeploy`]: {
    summary: 'Redeploy the newest known commit of a Worker',
    description:
      'Queues one git deployment of the newest commit already recorded for the current repository and ' +
      'branch binding, using the current binding settings. Every older queued job is superseded. A branch ' +
      'head is not fetched again, so a moved branch cannot change what is redeployed.',
    status: 201,
    response: z.looseObject({
      job: WorkerGitDeployment,
      supersededDeploymentIds: z.array(z.string()),
    }),
  },
  [`POST ${W}/deploy-hook`]: {
    summary: 'Trigger a Worker deploy hook',
    description:
      'Per-request redeploy trigger for CI and other external callers. Query parameters: `env` selects the ' +
      'project environment when the same Worker name exists in several (a missing `env` with several ' +
      'candidates is 409 OF_DEPLOY_HOOK_ENV_REQUIRED; a non-matching `env` is 409 OF_DEPLOY_HOOK_ENV_MISMATCH); ' +
      '`build=latest` (default) queues a git redeploy of the newest known commit for git-bound Workers, or ' +
      'republishes the active version otherwise, while `build=current` always republishes the active version; ' +
      'both Worker republishes preserve live text vars instead of restoring the version snapshot; ' +
      '`cache=0` records a no-cache build for jobs the hook enqueues. Unknown or repeated parameters are a 400 ' +
      'naming the key. Authentication is the ordinary management API authentication; a Worker token needs only ' +
      'the `code:deploy` scope and can only trigger its own Worker. Credential-free external callers can instead ' +
      'mint a secret URL (POST deploy-hooks) and trigger it directly.',
    query: deployHookQuery,
    alsoStatus: [201],
    response: z.looseObject({
      workerId: z.string(),
      env: z.string().nullable(),
      hook: DeployHookParams,
      action: z.enum(['git-redeploy', 'reactivate']),
      built: z.boolean(),
      job: WorkerGitDeployment.optional(),
      supersededDeploymentIds: z.array(z.string()).optional(),
      versionId: z.string().optional(),
      activated: z.boolean().optional(),
      revision: z.number().int().nullable().optional(),
    }),
  },
  [`GET ${W}/deploy-hooks`]: {
    summary: 'List a Worker deploy-hook tokens',
    description:
      'Master-token-only. Returns token metadata (label, creation, last use, revocation) for this Worker; secrets and hashes are never returned.',
    response: z.looseObject({ hooks: z.array(DeployHookToken) }),
  },
  [`POST ${W}/deploy-hooks`]: {
    summary: 'Create a Worker deploy-hook token',
    description:
      'Master-token-only. Mints a secret URL scoped to this Worker: whoever holds it can trigger this Worker deploy hook with no other credential. The plaintext secret and full trigger path are returned once; only its SHA-256 hash is stored. Revoke with DELETE to kill the URL immediately.',
    body: createDeployHookInput,
    status: 201,
    response: z.looseObject({
      hook: DeployHookToken,
      secret: z.string(),
      path: z.string(),
    }),
  },
  [`DELETE ${W}/deploy-hooks/:hookId`]: {
    summary: 'Revoke a Worker deploy-hook token',
    description:
      'Master-token-only. Revokes the token (the row is kept for history); its secret URL stops working immediately. Unknown or already-revoked ids are 404 OF_DEPLOY_HOOK_NOT_FOUND.',
    response: z.looseObject({ revoked: z.boolean() }),
  },
  'POST /api/v1/deploy-hooks/workers/:hookId/:secret/trigger': {
    summary: 'Trigger a Worker deploy hook by secret URL',
    description:
      'Cloudflare-style secret-URL trigger: the {secret} path segment is the credential, scoped to the one Worker the token was minted for. No other authentication is consulted. Query parameters behave exactly as on the authenticated Worker deploy-hook endpoint (`env` guards the Worker environment, `build=latest|current`, `cache=0` bypasses the build cache). Unknown, wrong, or revoked secrets are an indistinguishable 401 OF_DEPLOY_HOOK_INVALID; triggers are rate-limited per hook (429 OF_DEPLOY_HOOK_RATE_LIMITED) and audited under the deploy_hook actor.',
    public: true,
    query: deployHookQuery,
    alsoStatus: [201],
    response: z.looseObject({
      workerId: z.string(),
      env: z.string().nullable(),
      hook: DeployHookParams,
      action: z.enum(['git-redeploy', 'reactivate']),
      built: z.boolean(),
      job: WorkerGitDeployment.optional(),
      supersededDeploymentIds: z.array(z.string()).optional(),
      versionId: z.string().optional(),
      activated: z.boolean().optional(),
      revision: z.number().int().nullable().optional(),
    }),
  },
  [`POST ${W}/git-deploy/jobs/:jobId/cancel`]: {
    summary: 'Cancel a Worker git deployment job',
    description:
      'A queued job becomes `CANCELED` (200); a running job only gets a cancellation request ' +
      '(`CANCEL_REQUESTED`, 202) and stays non-terminal until the runner reports its outcome.',
    status: 200,
    alsoStatus: [202],
    response: z.looseObject({
      outcome: z.enum(['CANCELED', 'CANCEL_REQUESTED']),
      job: WorkerGitDeployment,
    }),
  },
  // ------------------------------------------------ standalone app previews
  [`GET ${C}/:name/git-deploy/preview-settings`]: {
    summary: 'Get standalone app preview settings',
    response: z.looseObject({ settings: AppPreviewSettings }),
  },
  [`PUT ${C}/:name/git-deploy/preview-settings`]: {
    summary: 'Update standalone app preview settings',
    description:
      'Disabling previews tears down every live preview of the app. Secret preview variables are write-only and never returned.',
    body: appPreviewSettingsInput,
    response: z.looseObject({ settings: AppPreviewSettings, tornDown: z.number().int() }),
  },
  [`GET ${C}/:name/git-deploy/previews`]: {
    summary: 'List standalone app pull request previews',
    query: previewListQuery,
    response: z.looseObject({ previews: z.array(Preview) }),
  },
  [`GET ${C}/:name/git-deploy/previews/:previewId`]: {
    summary: 'Get a standalone app pull request preview',
    response: z.looseObject({ preview: Preview }),
  },
  [`DELETE ${C}/:name/git-deploy/previews/:previewId`]: {
    summary: 'Tear down a standalone app pull request preview',
    response: z.looseObject({ preview: Preview.nullable() }),
  },
  [`POST ${C}/:name/git-deploy/previews/:previewId/link`]: {
    summary: 'Get a shareable standalone app preview link',
    description: 'For `TOKEN` previews the link carries the preview access token.',
    response: z.looseObject({ preview: Preview, accessUrl: z.string().nullable() }),
  },
  [`POST ${C}/:name/git-deploy/previews/:previewId/approve`]: {
    summary: 'Approve a fork standalone app preview at a head commit',
    body: approvePreviewInput,
    response: z.looseObject({
      outcome: z.string(),
      deploymentId: z.string().nullable(),
      preview: Preview.nullable(),
    }),
  },
  [`POST ${C}/:name/git-deploy/previews/:previewId/resume`]: {
    summary: 'Wake an idle-stopped standalone app preview',
    description:
      'Starts the retained deployment again when the preview was stopped after its idle period. A preview without an active deployment has nothing to start.',
    response: z.looseObject({
      preview: Preview.nullable(),
      resumed: z.boolean(),
    }),
  },
  [`GET ${C}/git-deploy/installations`]: {
    summary: 'List GitHub App installations usable by the team for an app source',
    description:
      'Returns ACTIVE installations the team may bind under the first-team claim rule: ' +
      'an installation no other team binds, or one this team already binds. ' +
      'The response carries only the public installation account fields, never secret references or secret values. ' +
      'Paged by `page` (100 per page); `nextPage` is the following page or null.',
    query: gitSourceInstallationsQuery,
    response: z.looseObject({
      installations: z.array(GitSourceInstallation),
      nextPage: z.number().int().positive().nullable(),
    }),
  },
  [`GET ${C}/git-deploy/installations/:installationId/catalog`]: {
    summary: 'List repositories or branches of a team-usable GitHub App installation',
    description:
      'Without `repositoryId`, returns the repositories the installation can reach; with it, that ' +
      "repository's branches. Both lists are read through the installation token by the trusted runner " +
      'catalog and paged by `page` (100 per page). An installation another team has claimed is ' +
      '`403 OF_GIT_INSTALLATION_NOT_OWNED`.',
    query: gitSourceCatalogQuery,
    response: z.looseObject({
      repositories: z.array(GitSourceRepository).optional(),
      branches: z.array(GitSourceBranch).optional(),
      nextPage: z.number().int().positive().nullable(),
    }),
  },
  [`GET ${C}/git-deploy/installations/:installationId/detection-preview`]: {
    summary: 'Preview app build detection for a team-bound GitHub App installation',
    description:
      'The app GitHub import preview: reads the selected branch tree and the detector allowlist through ' +
      'the installation, with no clone, checkout or build job, and returns the same result as the ' +
      'operator `git-deploy` detection preview, including the reviewed `commitSha`. It has the app source ' +
      'discovery authorization and requires the team to bind the installation already; an ' +
      'installation the team does not bind, whether unclaimed or claimed only by another team, is ' +
      '`403 OF_GIT_INSTALLATION_NOT_OWNED` before GitHub is called.',
    query: appGitDetectionPreviewQuery,
    response: GitDetectionPreview,
  },
  [`GET ${C}/:name/git-deploy/binding`]: {
    summary: 'Get the GitHub source settings of a standalone app',
    response: z.looseObject({ binding: AppGitBinding }),
  },
  [`PUT ${C}/:name/git-deploy/binding`]: {
    summary: 'Connect a standalone app to a GitHub repository',
    description:
      'Creates or replaces the app target binding. Repository, branch, root directory, build strategy, Dockerfile path, Dockerfile stage, public build arguments, app-build overrides and watch paths are stored. Build secrets stay on the container build environment. An installation already owned by another team, or a repository outside the installation account, is refused. GitHub is asked whether the installation can read the repository and whether the branch exists before the binding is stored. Returns 201 on create and 200 on replace.',
    body: appGitBindingInput,
    response: z.looseObject({ binding: AppGitBinding }),
  },
  [`DELETE ${C}/:name/git-deploy/binding`]: {
    summary: 'Disconnect a standalone app from its GitHub repository',
    description:
      'Sets the binding to DISABLED. The binding row, app name, domains, variables, volumes and sealed build environment are kept; repeating the call is idempotent.',
    response: z.looseObject({ binding: AppGitBinding }),
  },
  [`POST ${C}/:name/git-deploy/redeploy`]: {
    summary: 'Redeploy the newest known commit of a standalone app',
    description:
      'Queues one source checkout and image build of the newest commit already recorded for the app binding, using the current binding settings. Every queued job for the app is superseded and an executing checkout is asked to stop at its handoff fence. A branch head is not fetched again, so a moved branch cannot change what is rebuilt. No known commit is `409 OF_GIT_REDEPLOY_COMMIT_UNKNOWN`; a disabled binding is `409 OF_GIT_BINDING_DISABLED`; a disabled image-build feature is `409 OF_IMAGE_BUILDS_DISABLED`. Returns the queued job and the ids it superseded.',
    status: 201,
    response: z.looseObject({
      job: AppGitSourceJob,
      supersededDeploymentIds: z.array(z.string()),
    }),
  },
  [`POST ${C}/:name/deploy-hook`]: {
    summary: 'Trigger a standalone app deploy hook',
    description:
      'Per-request redeploy trigger for CI and other external callers. Query parameters: `env` must match the ' +
      'app environment when given (409 OF_DEPLOY_HOOK_ENV_MISMATCH otherwise); `build=latest` (default) queues a ' +
      'git redeploy for apps with an ACTIVE git binding, rebuilds the active build-backed deployment from its ' +
      'last build context (409 OF_DEPLOY_HOOK_CONTEXT_EXPIRED when that context is gone), or re-resolves the ' +
      'direct image reference, while `build=current` redeploys the active spec unchanged; `cache=0` records an ' +
      'image-build cache policy of `off` for any build the hook enqueues, including the git handoff. Unknown or ' +
      'repeated parameters are a 400 naming the key. Returns 202 when an image build was enqueued, 201 when a ' +
      'deployment or git job was queued immediately. Credential-free external callers can instead mint a secret ' +
      'URL (POST deploy-hooks) and trigger it directly.',
    query: deployHookQuery,
    status: 201,
    alsoStatus: [202],
    response: z.looseObject({
      container: Container.optional(),
      deployment: ContainerDeploymentWithBuild.optional(),
      build: ContainerBuildSummary.optional(),
      job: AppGitSourceJob.optional(),
      supersededDeploymentIds: z.array(z.string()).optional(),
      revision: z.number().int().nullable().optional(),
      hook: DeployHookParams,
      action: z.enum(['git-redeploy', 'rebuild', 'image-redeploy', 'redeploy-current']),
      built: z.boolean(),
    }),
  },
  [`GET ${C}/:name/deploy-hooks`]: {
    summary: 'List a container deploy-hook tokens',
    description:
      'Master-token-only. Returns token metadata (label, creation, last use, revocation) for this app; secrets and hashes are never returned.',
    response: z.looseObject({ hooks: z.array(DeployHookToken) }),
  },
  [`POST ${C}/:name/deploy-hooks`]: {
    summary: 'Create a container deploy-hook token',
    description:
      'Master-token-only. Mints a secret URL scoped to this app: whoever holds it can trigger this app deploy hook with no other credential. The plaintext secret and full trigger path are returned once; only its SHA-256 hash is stored. Revoke with DELETE to kill the URL immediately.',
    body: createDeployHookInput,
    status: 201,
    response: z.looseObject({
      hook: DeployHookToken,
      secret: z.string(),
      path: z.string(),
    }),
  },
  [`DELETE ${C}/:name/deploy-hooks/:hookId`]: {
    summary: 'Revoke a container deploy-hook token',
    description:
      'Master-token-only. Revokes the token (the row is kept for history); its secret URL stops working immediately. Unknown or already-revoked ids are 404 OF_DEPLOY_HOOK_NOT_FOUND.',
    response: z.looseObject({ revoked: z.boolean() }),
  },
  'POST /api/v1/deploy-hooks/containers/:hookId/:secret/trigger': {
    summary: 'Trigger a container deploy hook by secret URL',
    description:
      'Cloudflare-style secret-URL trigger: the {secret} path segment is the credential, scoped to the one app the token was minted for. No other authentication is consulted. Query parameters behave exactly as on the authenticated container deploy-hook endpoint (`env` guards the app environment, `build=latest|current`, `cache=0` bypasses the build cache for enqueued image builds). Unknown, wrong, or revoked secrets are an indistinguishable 401 OF_DEPLOY_HOOK_INVALID; triggers are rate-limited per hook (429 OF_DEPLOY_HOOK_RATE_LIMITED) and audited under the deploy_hook actor.',
    public: true,
    query: deployHookQuery,
    status: 201,
    alsoStatus: [202],
    response: z.looseObject({
      container: Container.optional(),
      deployment: ContainerDeploymentWithBuild.optional(),
      build: ContainerBuildSummary.optional(),
      job: AppGitSourceJob.optional(),
      supersededDeploymentIds: z.array(z.string()).optional(),
      revision: z.number().int().nullable().optional(),
      hook: DeployHookParams,
      action: z.enum(['git-redeploy', 'rebuild', 'image-redeploy', 'redeploy-current']),
      built: z.boolean(),
    }),
  },
  'GET /api/v1/image-builds/settings': {
    summary: 'Read image build availability and upload limits',
    description:
      'Reports whether the plane accepts build contexts and build-backed deployments. A disabled plane refuses uploads with `409 OF_IMAGE_BUILDS_DISABLED`.',
    response: z.looseObject({
      enabled: z.boolean(),
      maxUploadBytes: z.number().int().positive(),
      uploadTtlMs: z.number().int().positive(),
    }),
  },
  'POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/uploads': {
    summary: 'Upload a compressed container build context',
    description:
      'Accepts a gzip-compressed tar stream. The plane stores it in the short-lived build-context object store under a server-minted key; this slice does not yet enqueue builds.',
    rawBody: {
      contentType: 'application/gzip',
      description: 'gzip-compressed tar build context, capped by the plane upload limit',
    },
    status: 201,
    response: ContainerUpload,
  },
  'GET /api/v1/cells/:cellId/teams/:teamId/containers/:name/uploads/:uploadId/detection-preview': {
    summary: 'Preview app build detection for an uploaded build context',
    description:
      'Streams the stored gzip-compressed tar listing and reads only the detector allowlist plus the ' +
      'Dockerfile from the context root. No archive is extracted to disk, and no build job runs. ' +
      'A context with a Dockerfile also returns its final-stage `EXPOSE` port as `portHint`. ' +
      'Previews are bounded process-wide and per principal and team: excess concurrent previews answer ' +
      '`429 OF_BUILD_CONTEXT_DETECTION_BUSY`, a preview that exceeds the plane deadline answers ' +
      '`504 OF_BUILD_CONTEXT_TIMEOUT`, and disconnecting the client cancels the inspection.',
    response: ContainerUploadDetectionPreview,
  },
  // ----------------------------------------------------------- containers
  [`GET ${C}`]: {
    summary: 'List standalone containers',
    response: z.looseObject({ containers: z.array(Container) }),
  },
  [`GET /api/v1/cells/:cellId/teams/:teamId/container-templates`]: {
    summary: 'List standalone container templates (PostgreSQL, Redis, ...)',
    response: z.looseObject({
      templates: z.array(
        z.looseObject({
          id: z.string(),
          name: z.string(),
          license: z.string(),
          versions: z.array(
            z.looseObject({ major: z.string(), image: z.string(), default: z.boolean() })
          ),
          available: z.boolean(),
        })
      ),
      publicTcp: z.boolean(),
    }),
  },
  [`GET /api/v1/cells/:cellId/teams/:teamId/app-catalog`]: {
    summary: 'List the application template catalog with compatibility status',
    response: z.looseObject({
      source: CatalogSource,
      templates: z.array(CatalogTemplateSummary),
    }),
  },
  [`GET /api/v1/cells/:cellId/teams/:teamId/app-catalog/:templateId`]: {
    summary: 'Get one catalog template with its settings schema and compatibility diagnostics',
    response: z.looseObject({
      source: CatalogSource,
      template: CatalogTemplateDetail,
    }),
  },
  [`POST /api/v1/cells/:cellId/teams/:teamId/compose/import`]: {
    summary: 'Fold a compose file and preview per-service changes',
    description:
      'Parses and normalizes compose into standalone container services. Blocking issues are returned instead of dropping unsupported keys. The response includes an HMAC revision of the exact compose text; deploying requires that revision.',
    body: composeImportInput,
    response: z.looseObject({
      revision: z.string(),
      compose: z.looseObject({
        name: z.string().nullable(),
        project: z.string(),
        environment: z.string(),
      }),
      services: z.array(
        z.looseObject({
          name: z.string(),
          composeName: z.string(),
          action: z.enum(['create', 'conflict']),
          changes: z.array(
            z.looseObject({ field: z.string(), from: z.unknown(), to: z.unknown() })
          ),
          service: z.looseObject({}),
        })
      ),
      skippedServices: z.array(z.string()),
      issues: z.array(
        z.looseObject({
          severity: z.enum(['error', 'warning']),
          code: z.string(),
          service: z.string().optional(),
          path: z.string(),
          message: z.string(),
        })
      ),
      canDeploy: z.boolean(),
    }),
  },
  [`POST /api/v1/cells/:cellId/teams/:teamId/compose/deploy`]: {
    summary: 'Deploy a reviewed compose file',
    description:
      'Recomputes the revision from the exact compose text and refuses a mismatch, deleted services, or blocking issues. Every service is created with the same validation as a single container create. A durable deploy intent records the planned names before the first create. If a plane restart interrupts the loop, retrying the same revision adopts the services tagged with that intent instead of reporting `OF_COMPOSE_NAME_CONFLICT`, and creates only the missing ones. A same-name container from another deployment still conflicts. Within one live request, when a later service fails, services this request created are deleted newest first and the original error is returned. If that compensation fails the request answers 500 `OF_COMPOSE_DEPLOY_PARTIAL` naming the services left deployed; an abandoned intent is marked interrupted and rolled back after a grace period by the job sweeper.',
    body: composeDeployInput,
    status: 201,
    response: z.looseObject({
      revision: z.string(),
      compose: z.looseObject({
        name: z.string().nullable(),
        project: z.string(),
        environment: z.string(),
      }),
      services: z.array(
        z.looseObject({
          name: z.string(),
          composeName: z.string(),
          container: Container,
          deployment: ContainerDeployment,
          revision,
        })
      ),
      skippedServices: z.array(z.string()),
      issues: z.array(z.looseObject({ severity: z.enum(['error', 'warning']), code: z.string() })),
    }),
  },
  [`POST /api/v1/cells/:cellId/teams/:teamId/container-stacks/:stackId/shared-values/:valueId/rotate`]:
    {
      summary: 'Rotate a generated value shared by members of a container stack',
      description:
        'Uses the stack provenance recorded at catalog-stack creation, so shared values embedded inside larger env or secret values are re-rendered rather than matched as whole secrets. Every affected live container is updated and redeployed in dependency order, on whichever cell each member is currently placed. If any redeploy fails, containers already rotated by the request are restored and redeployed in reverse order. Entries embedding more than one rotatable shared value, or depending on a value derived from one, are rejected rather than partially rewritten. Secret plaintext is never included in audit details; a server-generated replacement is returned once in this response.',
      body: rotateContainerStackSharedValueInput,
      response: ContainerStackSharedValueRotation,
    },
  [`POST ${C}`]: {
    summary:
      'Create a standalone container (from an image, an upload, a GitHub repository or a template)',
    description:
      'Exactly one of `image`, `source` or `template` is required. An image or template create activates immediately and returns 201. ' +
      'An upload source creates the container in `BUILDING` state with a `BUILDING` first deployment and a `QUEUED` build; ' +
      'ports, env, volumes and domains are validated before the build is enqueued, and the cell receives nothing until the first build succeeds. ' +
      'A GitHub source (`source.github`, the same settings as connecting an existing app) creates the container in `BUILDING` state ' +
      'with a reserved first `BUILDING` deployment, stores an ACTIVE app binding and enqueues the first source job for the exact ' +
      'branch-head commit (supplied as `commitSha`, or resolved from the branch at create time); `build` is absent until the checkout ' +
      'hands off to the image build queue, and the cell receives nothing until that first build succeeds. ' +
      'A failed first build leaves the container `ERROR` and deletable, and a later deployment (or, for GitHub, the next push) can retry the build.',
    body: z.union([
      createContainerInput,
      createFromTemplateInput,
      createFromCatalogTemplateInput,
      createContainerFromUploadInput,
      createContainerFromGitHubInput,
    ]),
    status: 201,
    response: z.looseObject({
      container: Container,
      deployment: ContainerDeployment.describe(
        'For upload and GitHub creates, the reserved first BUILDING deployment (GitHub stamps its source and commit at handoff).'
      ),
      build: ContainerBuild.optional().describe(
        'The queued first image build for upload creates. Absent for a GitHub create until the source-job handoff enqueues one; read it back from the deployment.'
      ),
      binding: AppGitBinding.optional().describe(
        'GitHub creates only: the ACTIVE app source binding created with the container.'
      ),
      job: AppGitSourceJob.nullable()
        .optional()
        .describe(
          'GitHub creates only: the first QUEUED source job, for the exact branch-head commit the git-runner will check out.'
        ),
      revision,
      warnings: z.array(ContainerWarning),
      generatedSecrets: z
        .array(
          z.looseObject({
            name: z.string(),
            value: z.string(),
            service: z
              .string()
              .optional()
              .describe('Stack template creates only: the stack service key owning the entry.'),
          })
        )
        .optional()
        .describe('Template creates only: generated passwords, returned once.'),
      services: z
        .array(
          z.looseObject({
            key: z.string(),
            name: z.string(),
            container: Container,
            deployment: ContainerDeployment,
            warnings: z.array(ContainerWarning),
          })
        )
        .optional()
        .describe(
          'Stack template creates only: every created service, dependencies first. The top-level container and deployment are the primary service.'
        ),
      connection: z
        .looseObject({ internal: z.string(), public: z.string().nullable(), cli: z.string() })
        .nullable()
        .optional()
        .describe('Template creates only: connection strings including the password.'),
    }),
  },
  [`GET ${C}/:name`]: {
    summary: 'Get a standalone container',
    response: z.looseObject({ container: Container }),
  },

  [`POST ${C}/:name/restart`]: {
    summary: 'Restart a standalone container',
    description:
      'Redeploys the exact current specification as a fresh desired deployment. The response container is re-read after the transaction so its state reflects the restart.',
    response: z.looseObject({
      container: Container,
      deployment: ContainerDeployment,
      revision,
    }),
  },
  [`POST ${C}/:name/domains`]: {
    summary: 'Attach a custom domain to a standalone container port',
    description:
      'The named port must be an HTTP port. New claims start PENDING with a `_openflare.<host>` TXT challenge; an unverified squatted claim can produce a caller-specific preemption challenge instead.',
    body: domainEntry,
    status: 201,
    response: z.looseObject({
      cloudflareDns: cloudflareDnsStatus.optional(),
      hostname: z.string(),
      portName: z.string(),
      status: z.enum(['PENDING', 'VERIFIED']),
      preemption: z
        .boolean()
        .optional()
        .describe(
          'True when this response is a competing challenge for a hostname still held by another unverified pending claim.'
        ),
      verification: z
        .looseObject({ name: z.string(), value: z.string(), expiresAt: z.string() })
        .optional(),
      revision,
    }),
  },
  [`POST ${C}/:name/domains/:hostname/verify`]: {
    summary: 'Verify a standalone container custom domain TXT challenge',
    response: z.looseObject({
      hostname: z.string(),
      status: z.literal('VERIFIED'),
      revision,
    }),
  },
  [`DELETE ${C}/:name/domains/:hostname`]: {
    summary: 'Detach a custom domain from a standalone container',
    response: deletedWithRevision,
  },
  [`GET ${C}/:name/postgres-tls-ca`]: {
    summary: 'Download the PostgreSQL template CA bundle',
    description:
      'Returns the installation PostgreSQL template CA as PEM content for `sslmode=verify-full` clients. Available only for PostgreSQL template containers carrying platform-issued server certificate files; legacy self-signed containers answer 404. The CA certificate is public trust material, not a secret.',
    response: ContainerPostgresTlsCa,
  },
  [`PUT ${C}/:name/vars`]: {
    summary: 'Set container environment variables in batch',
    description:
      'Applies every entry in one redeploy (one new deployment and publication), or none when any entry is invalid. Entries upsert by key; duplicate keys are rejected.',
    body: containerEnvBatchInput,
    response: z.looseObject({ keys: z.array(z.string()), revision }),
  },
  [`PUT ${C}/:name/secrets`]: {
    summary: 'Set container secrets in batch',
    description:
      'Applies every entry in one redeploy (one new deployment and publication), or none when any entry is invalid or platform-managed. Entries upsert by key (including the optional file mount); duplicate keys are rejected. Secret values are write-only and never returned.',
    body: containerSecretBatchInput,
    response: z.looseObject({ keys: z.array(z.string()), revision }),
  },
  [`POST ${C}/:name/secrets/:key/reveal`]: {
    summary: 'Reveal a template-generated database password',
    description:
      'Sensitive read expressed as POST so it is never cached or prefetched. Only the password environment variable of a container created from a template is served; every other secret answers 404. The response carries the plaintext password and connection strings rendered with it.',
    response: ContainerSecretReveal,
  },
  [`PATCH ${C}/:name`]: {
    summary: 'Update a standalone container (creates a deployment)',
    body: patchContainerInput,
    bodyOptional: true,
    response: z.looseObject({
      container: Container,
      deployment: ContainerDeployment,
      revision,
    }),
  },
  [`DELETE ${C}/:name`]: {
    summary: 'Delete a standalone container',
    query: z.object({
      purgeVolumes: z
        .enum(['1', 'true'])
        .optional()
        .describe('Also purge attached volumes instead of retaining them.'),
    }),
    response: deletedWithRevision,
  },
  [`GET ${C}/:name/public-ports`]: {
    summary: 'List public TCP ports of a container',
    response: z.looseObject({ publicPorts: z.array(ContainerPublicPort) }),
  },
  [`POST ${C}/:name/public-ports`]: {
    summary: 'Expose a container tcp port on the cell public address',
    body: exposePublicPortInput,
    status: 201,
    response: z.looseObject({ publicPort: ContainerPublicPort, revision }),
  },
  [`PATCH ${C}/:name/public-ports/:portName`]: {
    summary: 'Change the source CIDR allowlist of a public TCP port',
    body: updatePublicPortInput,
    response: z.looseObject({ publicPort: ContainerPublicPort, revision }),
  },
  [`DELETE ${C}/:name/public-ports/:portName`]: {
    summary: 'Stop exposing a public TCP port (host port enters a 24h cooldown)',
    response: deletedWithRevision,
  },
  [`POST ${C}/:name/domains/:hostname/tls-check`]: {
    summary: 'Probe a verified custom container domain TLS state now',
    description:
      'Manual retry for certificate verification. It shares the per-host issuance lock and the 30-second per-host minimum probe interval with post-deploy audits and the automatic sweep; inside the interval the stored verdict is returned with `cached: true`. 409 OF_TLS_CHECK_IN_PROGRESS when another check for the hostname is running. 429 OF_TLS_CHECK_THROTTLED when the process-wide probe bound or this team’s on-demand probe bound is already full — the request is refused before any probe connection is taken, and the stored verdict is untouched. Inconclusive failures (probe-runner errors, local resolver or network errors) return 503 OF_TLS_CHECK_UNKNOWN and leave stored state unchanged.',
    response: TlsCheckResult,
  },
  [`GET ${C}/:name/domains/:hostname/domain-connect`]: {
    summary: 'Discover one-click Domain Connect setup for a pending container hostname',
    description:
      'Queries `_domainconnect.<zone>` TXT, reads the DNS provider settings, checks whether this service template is onboarded, and returns a signed apply URL. Any non-actionable outcome is `supported: false` with a reason; the manual TXT/CNAME guidance remains the fallback. The apply URL is signed with the plane’s configured RSA key.',
    response: DomainConnectOffer,
  },
  [`GET ${C}/:name/hostnames/:hostname/domain-connect`]: {
    summary: 'Discover one-click Domain Connect setup for a pending container hostname',
    description:
      'Alias of the container domains Domain Connect route, mirroring the worker hostnames route naming. Queries `_domainconnect.<zone>` TXT, reads the DNS provider settings, checks whether this service template is onboarded, and returns a signed apply URL. Any non-actionable outcome is `supported: false` with a reason; the manual TXT/CNAME guidance remains the fallback. The apply URL is signed with the plane’s configured RSA key.',
    response: DomainConnectOffer,
  },
  [`GET ${C}/:name/deployments`]: {
    summary: 'List container deployments',
    description:
      'Each deployment carries its linked `build` summary (strategy, framework, template id, detection evidence, overrides) or `null` for image deployments.',
    response: z.looseObject({ deployments: z.array(ContainerDeploymentWithBuild) }),
  },
  [`POST ${C}/:name/deployments/:deploymentId/cancel`]: {
    summary: 'Cancel a build-backed container deployment',
    description:
      'Returns 202 after recording cancellation. A queued build becomes CANCELED atomically; a running build keeps its state with `cancelRequested: true` until the owning runner reports the CANCELED terminal state. Once activation committed the route returns 409 OF_BUILD_TERMINAL and rollback is the recovery path. The route remains available while the plane image-build flag is off so an operator can explicitly cancel a running build.',
    status: 202,
    response: ContainerBuildCancellation,
  },
  [`GET ${C}/:name/vars`]: {
    summary: 'List plain-text container variables',
    response: z.looseObject({
      vars: z.array(z.looseObject({ key: z.string(), value: z.string() })),
    }),
  },
  [`PUT ${C}/:name/vars/:key`]: {
    summary: 'Set a plain-text container variable',
    description:
      'Redeploys the container spec with the variable set. The response echoes the stored plain-text value.',
    body: containerVarValueInput,
    response: z.looseObject({ key: z.string(), value: z.string(), revision }),
  },
  [`DELETE ${C}/:name/vars/:key`]: {
    summary: 'Delete a container variable',
    response: deletedWithRevision,
  },
  [`GET ${C}/:name/secrets`]: {
    summary: 'List container secret names',
    description: 'Secret values are write-only, sealed at rest, and never returned.',
    response: z.looseObject({ keys: z.array(z.string()) }),
  },
  [`PUT ${C}/:name/secrets/:key`]: {
    summary: 'Set a container secret',
    description:
      'The value is sealed with the plane secrets cipher and write-only: the response carries only the key name and the new revision, never the value. Platform-managed template secrets cannot be overwritten here.',
    body: containerSecretValueInput,
    response: z.looseObject({ key: z.string(), revision }),
  },
  [`DELETE ${C}/:name/secrets/:key`]: {
    summary: 'Delete a container secret',
    response: deletedWithRevision,
  },
  [`GET ${C}/:name/volumes`]: {
    summary: 'List the persistent volumes of a container',
    description:
      '`usedBytes`/`usedBytesAt` are the last cell-reported usage; both are `null` before the first report. `mountPath`/`readOnly` come from the current spec mount of the volume name.',
    response: z.looseObject({
      volumes: z.array(
        z.looseObject({
          volumeId: z.string(),
          name: z.string(),
          sizeGb: z.number(),
          mountPath: z.string().nullable(),
          readOnly: z.boolean(),
          createdAt: z.string(),
          usedBytes: z
            .number()
            .nullable()
            .describe(
              'Bytes in use on disk as last reported by the cell; null before the first report.'
            ),
          usedBytesAt: timestamp,
        })
      ),
    }),
  },
  [`GET ${C}/:name/build-environment`]: {
    summary: 'Get the sealed container build environment',
    description:
      'Lists the per-app build variables. Secret entries return only their name and `secret: true` — secret values are write-only and never returned. The response revision is the `If-Match` value for the next write.',
    response: ContainerBuildEnvironment,
  },
  [`PUT ${C}/:name/build-environment`]: {
    summary: 'Set the sealed container build environment',
    description:
      'Replaces the whole variable set and requires the current revision in `If-Match` (412 when stale). A secret entry that omits `value` keeps its stored value; an entry omitted from the array is deleted. Values are sealed with the plane secrets cipher and are never stored on a build job row, written to stage logs or audited. This write does not compare names with future per-build public arguments; the `OF_BUILD_ARG_SECRET_COLLISION` check runs when a build is enqueued.',
    body: containerBuildEnvironmentInput,
    response: ContainerBuildEnvironment,
  },
  [`DELETE ${C}/:name/build-environment/:variableName`]: {
    summary: 'Delete one sealed container build variable',
    description:
      'Removes one build variable and requires the current revision in `If-Match` (412 when stale, 404 when the variable does not exist). The response carries the new revision and the remaining variables, with secret values omitted.',
    response: z.looseObject({
      revision: z.string(),
      variables: z.array(
        z.looseObject({
          name: z.string(),
          secret: z.boolean(),
          value: z.string().optional(),
        })
      ),
      name: z.string(),
      deleted: z.boolean(),
    }),
  },
  [`GET ${C}/:name/deployments/:deploymentId/logs`]: {
    summary: 'List retained build-stage logs for a container deployment',
    description:
      'Returns stage summaries for the image build linked to the deployment. ' +
      'A deployment without a build answers `404 OF_BUILD_NOT_FOUND`. Log access ' +
      'uses the container read boundary and is never public.',
    response: z.looseObject({ logs: z.array(ContainerBuildStageLogSummary) }),
  },
  [`GET ${C}/:name/deployments/:deploymentId/logs/:attempt/:stage`]: {
    summary: 'Read one retained redacted build-stage capture',
    description:
      'Returns the stored stdout/stderr for one `(attempt, stage)` pair of the image ' +
      'build linked to the deployment, plus the `truncated` capture flag. The text is ' +
      'the already-redacted capture; the build context and secret values are never returned.',
    response: z.looseObject({ log: ContainerBuildStageLog }),
  },
  [`POST ${C}/:name/deployments`]: {
    summary: 'Deploy a container from an image or enqueue an upload-backed build',
    description:
      'Exactly one of `image` or `source` is required. An image deployment activates immediately and returns 201. ' +
      'An upload source creates a BUILDING deployment and a QUEUED build without changing the active deployment, then returns 202. ' +
      'Public `source.buildArgs` values can appear in image metadata and must never contain secrets. ' +
      'A key that names a sealed build secret is rejected during this enqueue with `400 OF_BUILD_ARG_SECRET_COLLISION` ' +
      'before any deployment or build row is created. The build-environment write cannot perform that check because ' +
      'build arguments arrive with each deployment; if a matching secret is added while a build is queued, the queued ' +
      'build fails at claim with the same error code. ' +
      '`source.strategy` is `auto` (default), `dockerfile` or `generated`; `source.overrides` carries the app-build overrides ' +
      '(framework, install/build/start commands, output directory, port, runtime version) validated by the openflare-app-build ' +
      'validator — invalid overrides return `400 OF_BUILD_OVERRIDES_INVALID`. The runner resolves `auto` builds and reports the ' +
      'resolved strategy, detection and rendered Dockerfile; all are exposed on the build and on each deployment (`build`).',
    body: containerDeploymentInput,
    status: 201,
    alsoStatus: [202],
    response: z.looseObject({
      container: Container,
      deployment: ContainerDeploymentWithBuild,
      build: ContainerBuild.optional(),
      revision,
    }),
  },
  [`GET ${C}/:name/rollback/:deploymentId/plan`]: {
    summary: 'Plan a container rollback and show the key-only environment diff',
    description:
      'A target whose image digest was collected by build-image garbage collection (§12.2) plans as ' +
      '`rollbackable: false` with reason `image-gone` unless the container is still present locally or the ' +
      'deployment froze a source commit to rebuild from. A frozen deployment whose sealed environment ' +
      'snapshot cannot be decrypted with the current secrets key plans with reason `snapshot-corrupt`, ' +
      'distinct from the `legacy-deployment` reason for rows that never froze one.',
    response: z.looseObject({
      plan: ContainerRollbackPlan,
      envDiff: ContainerRollbackEnvDiff,
    }),
  },
  [`POST ${C}/:name/rollback`]: {
    summary: 'Roll back a container after confirming the exact plan and key-only diff',
    description:
      '409 `OF_DEPLOYMENT_IMAGE_GONE` when the target deployment’s image digest was already collected by ' +
      'build-image garbage collection and no local container or source commit can restore it; ' +
      '409 `OF_ROLLBACK_UNAVAILABLE` for every other non-rollbackable target.',
    body: rollbackContainerInput,
    response: z.looseObject({
      container: Container,
      deployment: ContainerDeployment,
      revision,
    }),
  },
  [`POST ${C}/:name/stop`]: {
    summary: 'Stop a standalone container, retaining volumes and deployment history',
    description:
      'Marks the container STOPPED and republishes the same active deployment with `stopped: true`: ' +
      'the cell converges every replica to stopped and starts no replacements, while volumes, secrets, ' +
      'hostnames, public-port allocations and deployment history are retained. Public TCP allocations ' +
      'stay configured but render no active listeners while stopped. Requires the cell ' +
      '`containerStoppedState` capability (409 `container_stopped_state_unsupported`). ' +
      '409 `OF_CONTAINER_ALREADY_STOPPED` when already stopped, `OF_CONTAINER_NOT_ACTIVE` for a ' +
      'BUILDING/ERROR container, and `OF_CONTAINER_MIGRATION_ACTIVE_EXISTS` while a cross-cell ' +
      'migration is active. No new deployment is created; start restores this exact deployment.',
    response: z.looseObject({
      container: Container,
      revision,
    }),
  },
  [`POST ${C}/:name/start`]: {
    summary: 'Start a stopped standalone container with its retained deployment',
    description:
      'Marks a STOPPED container ACTIVE again and republishes the same deployment without `stopped`, ' +
      'so the cell starts the retained volumes with the deployment that was active when it was stopped ' +
      '(or the latest deployment activated while stopped). 409 `OF_CONTAINER_NOT_STOPPED` when the ' +
      'container is not stopped, and `OF_CONTAINER_MIGRATION_ACTIVE_EXISTS` while a cross-cell ' +
      'migration is active.',
    response: z.looseObject({
      container: Container,
      revision,
    }),
  },
  [`PUT ${C}/:name/rollback-settings`]: {
    summary: 'Set bounded rollback deployment retention',
    body: rollbackRetentionInput,
    response: z.looseObject({
      rollbackRetention: z.number().int(),
      prunedDeployments: z.number().int(),
    }),
  },
  [`POST ${C}/:name/exec`]: {
    summary: 'Run a mediated read-only fixed-template command in a container',
    description:
      'No shell and no arbitrary argv: `readFile`, `listDirectory`, or `postgresDump`. ' +
      'Requires the cell `containerExec` capability. 409 `OF_CONTAINER_EXEC_UNSUPPORTED` / `_BUSY`. ' +
      'Output is returned through the plane only, base64-encoded and truncation-aware.',
    body: containerExecInput,
    status: 202,
    response: z.looseObject({ exec: ContainerExec }),
  },
  [`GET ${C}/:name/exec`]: {
    summary: 'List recent mediated exec operations of a container',
    description:
      'Returns the 50 most recent operations without their output; read one operation to get its bounded output.',
    response: z.looseObject({ execs: z.array(ContainerExecSummary) }),
  },
  [`GET ${C}/:name/exec/:execId`]: {
    summary: 'Get a mediated exec operation and bounded output',
    response: z.looseObject({ exec: ContainerExec }),
  },
  [`POST ${C}/:name/migrations`]: {
    summary: 'Validate or resume a cross-cell migration of a standalone container',
    description:
      'New migration creation is currently fail-closed: target preparation (ephemeral migration key ' +
      'material and image pre-pull) and the cell-side volume archive/restore executors are not installed, ' +
      'so an otherwise valid request answers 501 `OF_CONTAINER_MIGRATION_UNAVAILABLE` before any active ' +
      'migration row is persisted or the container mutation freeze begins. The request is still validated ' +
      'first: legacy or incomplete deployments answer 409 `OF_CONTAINER_MIGRATION_DEPLOYMENT_NOT_FROZEN`; ' +
      'the target cell must exist, be ACTIVE, report the `standaloneContainers` capability (plus ' +
      '`containerTcpPorts` for tcp ports and a public TCP pool when the container exposes ports, and ' +
      '`containerExec` when the frozen spec has volumes), hold a registered edge endpoint when verified ' +
      'hostnames exist, and have no same-name container or source service-binding consumer. Public TCP ' +
      'exposures must also fit the target pool after active and cooling-down allocations; otherwise the ' +
      'request answers 409 `OF_CONTAINER_MIGRATION_PUBLIC_PORT_POOL_EXHAUSTED`. When the ' +
      'frozen spec has volumes, the source cell must report `containerStoppedVolumeArchive` and ' +
      '`containerVolumeBackup`, the target cell must report `containerVolumeRestore`, age backup ' +
      'recipients must be configured, and every volume must resolve to an enabled backup destination; ' +
      'otherwise the request answers the matching 409 (`OF_CONTAINER_MIGRATION_STOPPED_VOLUME_ARCHIVE_UNSUPPORTED`, ' +
      '`OF_CONTAINER_MIGRATION_VOLUME_BACKUP_UNSUPPORTED`, `OF_CONTAINER_MIGRATION_VOLUME_RESTORE_UNSUPPORTED`, ' +
      '`OF_CONTAINER_MIGRATION_BACKUP_ENCRYPTION_UNSUPPORTED` or ' +
      '`OF_CONTAINER_MIGRATION_BACKUP_DESTINATION_UNSUPPORTED`) before anything is frozen. The same ' +
      'volume readiness is re-checked immediately before the source is stopped. The rollback ' +
      'planner must prove the frozen image can be re-pulled or rebuilt for the target and that the source ' +
      'container is still present for an in-place restore; otherwise the request answers 409 ' +
      '`OF_CONTAINER_MIGRATION_NOT_ROLLBACKABLE` with the planner reason. `cutoverMode` defaults to ' +
      '`manual`; `automatic` requires `acknowledgeEndpointChange: true` when the planned public TCP ' +
      'address or host-port mapping changes, and the acknowledgement field is accepted only for automatic cutover. ' +
      '`sourceRetentionHours` is bounded to 1-168 hours. Replaying the same `callerKey` with the same ' +
      'target and cutover configuration resumes an already-existing migration with 200 and ' +
      '`resumed: true`; reusing the key for different inputs answers 409 ' +
      '`OF_CONTAINER_MIGRATION_CALLER_KEY_CONFLICT`, and a different active migration answers 409 ' +
      '`OF_CONTAINER_MIGRATION_ACTIVE_EXISTS`. The former 201 success response remains in the ' +
      'documented contract for compatibility, but new creation does not reach it while the ' +
      'capability is unavailable.',
    body: createContainerMigrationInput,
    // Keep the pre-refusal success contract visible for compatibility: 201 is
    // the creation shape this operation returns when creation is re-enabled,
    // while 200 is the existing-row resume currently reachable.
    status: 200,
    alsoStatus: [201],
    response: z.looseObject({
      migration: ContainerMigration,
      resumed: z.boolean().optional(),
    }),
  },
  [`GET ${C}/:name/migrations/:migrationId`]: {
    summary: 'Get a container migration and its step evidence',
    description:
      'Returns the frozen deployment coordinates, the public TCP plan with the endpoint-diff digest a ' +
      'cutover confirmation must bind to, the current error/conflict summary and every persisted step attempt.',
    response: z.looseObject({
      migration: ContainerMigration,
      steps: z.array(ContainerMigrationStep),
    }),
  },
  [`POST ${C}/:name/migrations/:migrationId/rollback`]: {
    summary: 'Request rollback of a container migration before cutover',
    description:
      'Transitions the migration to `rolling-back`; the driver then compensates back to the source. ' +
      '409 `OF_CONTAINER_MIGRATION_INVALID_TRANSITION` once cutover has been entered or the migration is terminal.',
    body: requestContainerMigrationRollbackInput,
    bodyOptional: true,
    response: z.looseObject({ migration: ContainerMigration }),
  },
  [`POST ${C}/:name/migrations/:migrationId/confirm-cutover`]: {
    summary: 'Confirm cutover of a container migration awaiting confirmation',
    description:
      'Enters `cutover` only from `awaiting-cutover` and only when `endpointDiffDigest` equals the ' +
      'digest of the planned endpoint diff returned by the get operation. When the public TCP address ' +
      'or host-port mapping changes, `acknowledgeEndpointChange: true` is also required. The placement ' +
      'transaction itself is executed by the migration driver; before changing ownership it recomputes ' +
      'the target allocation, and a stale mapping refreshes the plan, returns the migration to ' +
      '`awaiting-cutover`, and requires confirmation of the new digest.',
    body: confirmContainerMigrationCutoverInput,
    response: z.looseObject({ migration: ContainerMigration }),
  },
  // ------------------------------------------------------------ cells
  'GET /api/v1/cells': {
    summary: 'List cells',
    response: z.looseObject({ cells: z.array(Cell) }),
  },
  'GET /api/v1/cells/:cellId': {
    summary: 'Get a cell with fleet counts and the latest publication marker',
    response: z.looseObject({
      cellId: z.string(),
      clusterId: z.string(),
      revision: z.number(),
      capabilities: z.looseObject({}).nullable(),
      status: z.string().optional(),
      endpoints: z.array(z.string()).nullable().optional(),
      endpointsUpdatedAt: timestamp.optional(),
      workerCount: z.number().int(),
      publicationCount: z.number().int(),
      d1Ops: z.number().int(),
      cellOps: z.number().int(),
      latestRevision: z.number().nullable(),
      latestPublication: z
        .looseObject({
          revision: z.number(),
          ack_status: z.string(),
          issued_at: z.string(),
          expires_at: z.string(),
        })
        .nullable(),
    }),
  },
  'GET /api/v1/cells/:cellId/publications': {
    summary: 'List the signed publication history of a cell',
    query: z.object({
      limit: z
        .string()
        .max(16)
        .optional()
        .describe('Page size; non-numeric or out-of-range values clamp into 1-200, default 50.'),
      workerId: z
        .string()
        .min(1)
        .max(128)
        .optional()
        .describe('Filter to publications caused by one worker deploy.'),
      before: z
        .string()
        .max(24)
        .optional()
        .describe('Only return revisions below this one (positive integer).'),
      includeSystem: z
        .enum(['true'])
        .optional()
        .describe('`true` includes system renewal re-signings hidden by default.'),
    }),
    description:
      'Newest first. System renewal re-signings are hidden unless `includeSystem=true`; ' +
      '`workerId` filters to one Worker and `before` pages backwards by revision.',
    response: z.looseObject({
      publications: z.array(Publication),
      nextCursor: z.number().int().nullable(),
    }),
  },
  'GET /api/v1/cells/:cellId/publications/:revision': {
    summary: 'Get one signed cell publication with its envelope and ack state',
    response: z.looseObject({ publication: PublicationDetail }),
  },
  'GET /api/v1/cells/:cellId/hostnames/external': {
    summary: 'List verified external custom hostnames routed at a cell',
    query: z.object({
      limit: z
        .string()
        .regex(/^([1-9]|[1-9][0-9]|[1-4][0-9]{2}|500)$/)
        .optional()
        .describe(
          'Page size; must be an integer between 1 and 500. Omitting both `limit` and `cursor` returns the full list.'
        ),
      cursor: z
        .string()
        .max(253)
        .optional()
        .describe('Hostnames strictly after this one (must be a valid hostname).'),
    }),
    description:
      'Single-label subdomains of the platform default Worker domain are wildcard-covered and ' +
      'omitted. Without `limit`/`cursor` the full list is returned; otherwise pages of up to 500 ' +
      'carry a `nextCursor`.',
    response: z.looseObject({
      hostnames: z.array(z.string()),
      nextCursor: z.string().nullable().optional(),
    }),
  },
  'GET /api/v1/cells/:cellId/bundles/:digest': {
    summary: 'Download a bundle object by digest',
    opaque: {
      contentType: 'application/octet-stream',
      description: 'The raw bundle bytes stored under this SHA-256 digest.',
    },
  },
  'GET /api/v1/cells/:cellId/logs': {
    summary: 'Query the ingested log store of a cell',
    query: logQuery,
    response: LogPage,
  },
  'GET /api/v1/cells/:cellId/d1-ops': {
    summary: 'List D1 channel operations of a cell',
    query: z.object({ status: opStatusQuery }),
    description: '`status` filters to one operation status; at most 200 rows, oldest first.',
    response: z.looseObject({ ops: z.array(OperationRecord) }),
  },
  'GET /api/v1/cells/:cellId/cell-ops': {
    summary: 'List cell channel operations of a cell',
    query: z.object({ status: opStatusQuery }),
    description: '`status` filters to one operation status; at most 200 rows, oldest first.',
    response: z.looseObject({ ops: z.array(OperationRecord) }),
  },
  'GET /api/v1/cells/:cellId/do-alarms': {
    summary: 'Read the durable-object alarm snapshot a cell pushed',
    description:
      'A known cell that has not pushed a snapshot yet answers an empty one with `updatedAt: null`. ' +
      'The snapshot payload is cell-reported and not re-validated field by field.',
    response: z.looseObject({
      updatedAt: timestamp,
      snapshot: z.looseObject({
        entries: z.array(z.unknown()),
        unknown: z.array(z.unknown()),
        truncated: z.array(z.unknown()),
        observed: z.array(z.unknown()),
      }),
    }),
  },
  // ------------------------------------------------- container instances
  'GET /api/v1/cells/:cellId/containers': {
    summary: 'List container declarations on a cell (Worker DO containers and standalone apps)',
    query: z.object({
      kind: z
        .enum(['worker', 'standalone'])
        .optional()
        .describe('Restrict to worker-declared or standalone containers.'),
      teamId: teamQuery.shape.teamId,
    }),
    description:
      '`teamId` filters by owner and `kind` to `worker` or `standalone`. Worker-backed rows are ' +
      'container declarations of the ACTIVE version; live instance counts are not reported yet, ' +
      'so `instances` is always null.',
    response: z.looseObject({
      containers: z.array(
        z.looseObject({
          kind: z.enum(['worker', 'standalone']),
          name: z.string(),
          className: z.string().optional(),
          schedulingPolicy: z.string().optional(),
          image: z.string().nullable(),
          status: z.string(),
          hostnames: z.array(
            z.looseObject({ hostname: z.string(), portName: z.string(), status: z.string() })
          ),
          projectName: z.string().nullable(),
          environmentName: z.string().nullable(),
          containerId: z.string().optional(),
          teamId: z.string(),
          workerId: z.string().optional(),
          workerName: z.string().optional(),
          versionId: z.string().optional(),
          registryCredential: z.boolean().optional(),
          namedImages: z
            .array(
              z.looseObject({
                name: z.string(),
                image: z.string(),
                registryCredential: z.boolean(),
              })
            )
            .optional(),
          instance: z.string().nullable().optional(),
          maxInstances: z.number().nullable().optional(),
          instances: z.null(),
          runtime: z.string().nullable().optional(),
          updatedAt: z.string().nullable().optional(),
          git: z
            .looseObject({
              repository: z.string(),
              branch: z.string(),
              status: z.string(),
            })
            .nullable()
            .optional(),
        })
      ),
    }),
  },
  'GET /api/v1/cells/:cellId/containers/:className': {
    summary: 'Get one Worker-declared container class with its declaration history',
    query: z.object({
      workerId: z
        .string()
        .max(256)
        .optional()
        .describe(
          'Disambiguate to the containers of one worker (`team:name`) when several declare the class.'
        ),
    }),
    description:
      '`workerId` (team:name) disambiguates when several Workers on the cell declare the same ' +
      'class name; without it several matches are a 409.',
    response: z.looseObject({
      container: z.looseObject({
        className: z.string(),
        schedulingPolicy: z.string(),
        image: z.string().nullable(),
        registryCredential: z.boolean(),
        namedImages: z.array(
          z.looseObject({ name: z.string(), image: z.string(), registryCredential: z.boolean() })
        ),
        instance: z.string().nullable(),
        maxInstances: z.number().nullable(),
        workerId: z.string(),
        workerName: z.string(),
        teamId: z.string(),
        versionId: z.string(),
        activatedVersionCreatedAt: z.string().nullable(),
        instances: z.null(),
      }),
      durableObjectClass: z.looseObject({
        className: z.string(),
        enableSql: z.boolean().nullable(),
      }),
      history: z.array(
        z.looseObject({
          versionId: z.string(),
          status: z.string(),
          active: z.boolean(),
          createdAt: z.string().nullable(),
          container: z.looseObject({}).nullable(),
        })
      ),
    }),
  },
  // ---------------------------------------------------------- services
  'GET /api/v1/cells/:cellId/services': {
    summary: 'Catalog the resources a cell owns, each with its binding template',
    query: teamQuery,
    description:
      'One catalog for "what does this cell own?" used by the console and CLI to assemble ' +
      'Worker bindings without knowing every resource table. `teamId` filters by owner.',
    response: z.looseObject({
      d1: z.array(
        z.looseObject({
          databaseId: z.string(),
          teamId: z.string(),
          name: z.string(),
          binding: z.looseObject({
            type: z.literal('D1'),
            resourceId: z.string(),
            permissionRead: z.boolean(),
            permissionWrite: z.boolean(),
          }),
        })
      ),
      r2: z.array(
        z.looseObject({
          bucketName: z.string(),
          bucketId: z.string(),
          teamId: z.string(),
          binding: z.looseObject({
            type: z.literal('R2'),
            resourceId: z.string(),
            permissionRead: z.boolean(),
            permissionWrite: z.boolean(),
          }),
        })
      ),
      kv: z.array(
        z.looseObject({
          namespaceId: z.string(),
          title: z.string(),
          teamId: z.string(),
          binding: z.looseObject({
            type: z.literal('KV'),
            resourceId: z.string(),
            permissionRead: z.boolean(),
            permissionWrite: z.boolean(),
          }),
        })
      ),
      queues: z.array(
        z.looseObject({
          queueId: z.string(),
          name: z.string(),
          teamId: z.string(),
          deliveryDelaySeconds: z.number().nullable(),
          binding: z.looseObject({
            type: z.literal('QUEUE'),
            resourceId: z.string(),
            permissionRead: z.boolean(),
            permissionWrite: z.boolean(),
            deliveryDelaySeconds: z.number().optional(),
          }),
        })
      ),
      workflows: z.array(
        z.looseObject({
          workflowId: z.string(),
          bindingName: z.string().nullable(),
          configEtag: z.string(),
          limitsSteps: z.number().nullable(),
          serviceWorkerId: z.string().nullable(),
          workerId: z.string(),
          name: z.string(),
          className: z.string(),
          teamId: z.string(),
          successRetentionMs: z.number().nullable(),
          errorRetentionMs: z.number().nullable(),
          concurrencyLimit: z.number().nullable(),
        })
      ),
      hyperdrive: z.array(
        z.looseObject({
          hyperdriveId: z.string(),
          teamId: z.string(),
          name: z.string(),
          origin: z.string(),
          caching: z.boolean(),
          credentialConfigured: z.boolean(),
          binding: z.looseObject({
            type: z.literal('HYPERDRIVE'),
            resourceId: z.string(),
            permissionRead: z.boolean(),
            permissionWrite: z.boolean(),
          }),
        })
      ),
      vectorize: z.array(
        z.looseObject({
          indexId: z.string(),
          teamId: z.string(),
          name: z.string(),
          dimensions: z.number(),
          metric: z.string(),
          binding: z.looseObject({
            type: z.literal('VECTORIZE'),
            resourceId: z.string(),
            indexName: z.string(),
            dimensions: z.number(),
            metric: z.string(),
            permissionRead: z.boolean(),
            permissionWrite: z.boolean(),
          }),
        })
      ),
      k2: z.array(
        z.looseObject({
          streamId: z.string(),
          teamId: z.string(),
          name: z.string(),
          binding: z.looseObject({
            type: z.literal('K2'),
            resourceId: z.string(),
            permissionRead: z.boolean(),
            permissionWrite: z.boolean(),
          }),
        })
      ),
      pg: z.array(
        z.looseObject({
          pgId: z.string(),
          teamId: z.string(),
          name: z.string(),
          endpoint: z.string(),
          tenantSlug: z.string(),
          readOnly: z.boolean(),
          credentialConfigured: z.boolean(),
          binding: z.looseObject({
            type: z.literal('PG'),
            resourceId: z.string(),
            permissionRead: z.boolean(),
            permissionWrite: z.boolean(),
          }),
        })
      ),
    }),
  },
  // ---------------------------------------------------- resource reads
  'GET /api/v1/cells/:cellId/kv/namespaces/:namespaceId/ops': {
    summary: 'List operations of one KV namespace',
    response: z.looseObject({ ops: z.array(OperationRecord) }),
  },
  'GET /api/v1/cells/:cellId/r2/buckets/:bucketName/ops': {
    summary: 'List operations of one R2 bucket',
    response: z.looseObject({ ops: z.array(OperationRecord) }),
  },
  'GET /api/v1/cells/:cellId/d1/databases/:databaseId/ops': {
    summary: 'List operations of one D1 database',
    description:
      'TIME_TRAVEL rows additionally carry their server-validated restore target as `payload`; ' +
      'EXECUTE and MIGRATIONS_APPLY payloads hold user SQL and stay server-side.',
    response: z.looseObject({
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
      pending: z.array(OperationRecord),
      failed: z.array(OperationRecord),
    }),
  },
  'GET /api/v1/cells/:cellId/d1/databases/:databaseId/workers': {
    summary: 'List Workers binding one D1 database',
    response: z.looseObject({ workers: z.array(BoundWorker) }),
  },
  'GET /api/v1/cells/:cellId/d1/databases/:databaseId/promotions': {
    summary: 'List writer promotions of one D1 database',
    response: z.looseObject({
      writer: z.looseObject({
        epoch: z.number().int(),
        addr: z.string().nullable(),
        lsn: z.number().nullable(),
        updatedAt: timestamp,
      }),
      promotions: z.array(OperationRecord),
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
  'GET /api/v1/cells/:cellId/analytics/ops': {
    summary: 'List Analytics Engine query operations of a cell',
    query: z.object({ teamId: teamQuery.shape.teamId }),
    description: '`teamId` filters to one team; at most 100 rows, newest first.',
    response: z.looseObject({ ops: z.array(OperationRecord) }),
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
      'payload the operation was enqueued with.',
    response: z.looseObject({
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
      'when the next sample is due; `null` means not yet observed.',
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
    query: z.object({ workerId: workerIdQuery, windowMs: windowMsQuery }),
    description:
      'Counters come from the periodic cell report, falling back to ingested logs when no ' +
      'report exists (the fallback is marked `source: "logs"`). `workerId` and `windowMs` narrow the read. ' +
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
      '`status` filters to one instance status.',
    response: z.looseObject({
      instances: z.array(
        z.looseObject({
          id: z.string(),
          status: z.string().nullable(),
          lastSeen: z.string(),
        })
      ),
    }),
  },
  [`GET ${W}/workflows/:workflowName/ops`]: {
    summary: 'List operations of one workflow',
    response: z.looseObject({ ops: z.array(OperationRecord) }),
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
  // ------------------------------------------------------- host metrics
  'GET /api/v1/metrics/host': {
    summary: 'Read host machine and plane job metrics',
    description:
      'Master-only. CPU/memory/disk ratios plus plane table growth and job histograms per ' +
      'node (and cell). `node`, `from`, `to` and `step` narrow the read; spans are capped at 365 days.',
    query: hostQuery,
    response: z.looseObject({
      nodes: z.array(z.string()),
      series: z.array(MetricSeries),
    }),
  },
  'GET /api/v1/metrics/alerts': {
    summary: 'List metric alert states',
    description:
      'The master principal reads every alert; a member credential reads only alerts of its ' +
      'teams. `state=all` includes resolved alerts.',
    query: alertsQuery,
    response: z.looseObject({
      alerts: z.array(
        z.looseObject({
          rule: z.string(),
          subject: z.string(),
          teamId: z.string().nullable(),
          state: z.string(),
          startedAt: z.number(),
          detail: z.string().nullable(),
        })
      ),
    }),
  },
  // -------------------------------------------------------- browser run
  'GET /api/v1/cells/:cellId/browser-run': {
    summary: 'Read the Browser Run capability inventory of a cell',
    description:
      'Workers whose ACTIVE version binds the browser, the runner support matrix and honest ' +
      'per-feature support notes. Unsupported features say so instead of being hidden.',
    response: z.looseObject({
      cellId: z.string(),
      capability: z.boolean(),
      capabilitiesKnown: z.boolean(),
      engine: z.string(),
      bindingResourceId: z.string(),
      runnerName: z.string(),
      totals: z.looseObject({
        workers: z.number().int(),
        bindings: z.number().int(),
      }),
      workers: z.array(
        z.looseObject({
          workerId: z.string(),
          teamId: z.string(),
          name: z.string(),
          compatibilityDate: z.string(),
          activeVersionId: z.string(),
          hostnames: z.array(z.string()),
          bindings: z.array(
            z.looseObject({
              name: z.string(),
              resourceId: z.string(),
            })
          ),
        })
      ),
      support: z.looseObject({
        browserSessions: z.looseObject({ status: z.string(), note: z.string() }),
        quickActions: z.looseObject({ status: z.string(), note: z.string() }),
        runs: z.looseObject({ status: z.string(), note: z.string() }),
        liveSessions: z.looseObject({ status: z.string(), note: z.string() }),
      }),
    }),
  },
  [`GET ${T}/browser-run/runs`]: {
    summary: 'List control-plane Browser Run quick-action operations of a team',
    description:
      'Summaries only: captured content stays in the operation result or its artifact. ' +
      'Tenant Workers opening CDP sessions themselves are not inventoried.',
    response: z.looseObject({
      scope: z.string(),
      runs: z.array(
        z.looseObject({
          id: z.string(),
          status: z.string(),
          action: z.string().nullable(),
          runner: z.string(),
          host: z.string().nullable(),
          input: z.looseObject({}).nullable(),
          result: z
            .looseObject({
              contentType: z.string().nullable(),
              encoding: z.string().nullable(),
              bytes: z.number(),
              sha256: z.string().nullable(),
              artifact: z.boolean(),
            })
            .nullable(),
          error: z.string().nullable(),
          createdAt: z.string(),
          expiresAt: timestamp,
        })
      ),
    }),
  },
  [`GET ${T}/browser-run/runs/:opId/artifact`]: {
    summary: 'Download the captured artifact of a Browser Run operation',
    description:
      'Explicitly resolves the digest-checked artifact reference of a completed run; inline ' +
      'results are a 409. The response is an attachment so captured markup can never execute ' +
      'as same-origin console content.',
    opaque: {
      contentType: 'application/octet-stream',
      description:
        'The captured bytes as an attachment. The content type is the one the runner recorded ' +
        '(text/html, image/png or application/pdf); the octet-stream type here is the safe ' +
        'download default.',
    },
  },
  // ------------------------------------------------------------ git reads
  'GET /api/v1/cells/:cellId/git-deploy/bindings': {
    summary: 'List Worker git bindings of a cell',
    description:
      'Worker-target bindings only (standalone-app bindings are served by the container surface), newest first, capped at 500. The sealed build environment is never included; only `hasBuildEnvironment` flags its presence.',
    response: z.looseObject({ bindings: z.array(WorkerGitBinding) }),
  },
  [`GET ${W}/git-deploy/binding`]: {
    summary: 'Get the git source settings of a Worker',
    description:
      '404 `OF_GIT_BINDING_NOT_FOUND` when the Worker has no binding. The sealed build environment is never included; only `hasBuildEnvironment` flags its presence.',
    response: z.looseObject({ binding: WorkerGitBinding }),
  },
  [`PUT ${W}/git-deploy/binding`]: {
    summary: 'Connect a Worker to a git repository',
    description:
      'Creates or replaces the Worker target binding for exactly one provider scope: a GitHub App `installationId`, or a forge `connectionId` for GitLab/Gitea (the schema rejects the other scope and a missing one). The repository is named either as `repository` (`owner/name`) or as the `repositoryOwner`/`repositoryName` pair, never both shapes. `status: "DISABLED"` is the disconnect path and stays available after the scope is suspended or removed; every other write requires an ACTIVE scope, an installation or connection owned by the team, and — for GitHub — a repository and branch the installation can reach, checked before anything is stored. Returns 201 on create and 200 on replace.',
    body: workerGitBindingInput,
    status: 201,
    alsoStatus: [200],
    response: z.looseObject({ binding: WorkerGitBinding }),
  },
  [`GET ${W}/git-deploy/build-environment`]: {
    summary: 'Get the sealed git build environment of a Worker',
    description:
      'Lists the per-Worker build variables of its git binding. Secret entries return only their name and `secret: true` — secret values are write-only and never returned. The response revision is the `If-Match` value for the next write.',
    response: ContainerBuildEnvironment,
  },
  [`PUT ${W}/git-deploy/build-environment`]: {
    summary: 'Set the sealed git build environment of a Worker',
    description:
      'Replaces the whole variable set — the request body is the bare variable array, not an object — and requires the current revision in `If-Match` (412 when stale). A secret entry that omits `value` keeps its stored value; an entry omitted from the array is deleted. Values are sealed with the plane secrets cipher and never returned.',
    body: buildEnvironmentDraft,
    response: ContainerBuildEnvironment,
  },
  'GET /api/v1/git-deploy/installations': {
    summary: 'List registered git installations',
    response: z.looseObject({ installations: z.array(GitHubInstallation) }),
  },
  'GET /api/v1/git-deploy/installations/:installationId': {
    summary: 'Get one registered git installation',
    response: z.looseObject({ installation: GitHubInstallation }),
  },
  'GET /api/v1/git-deploy/available-installations': {
    summary: 'List GitHub App installations available for registration',
    description:
      'Read through the managed App credential or the trusted runner catalog; the response ' +
      'carries only public installation account fields, never secret material.',
    query: gitSourceInstallationsQuery,
    response: z.looseObject({
      installations: z.array(GitSourceInstallation),
      nextPage: z.number().nullable(),
    }),
  },
  'GET /api/v1/git-deploy/installations/:installationId/catalog': {
    summary: 'List repositories or branches visible to one installation',
    description:
      'Without `repositoryId` the repositories of the installation; with it, the branches ' +
      'of that repository. Read through the trusted runner catalog with a short-lived ' +
      'installation token, so installation credentials never enter the plane response.',
    query: gitSourceCatalogQuery,
    response: z.union([
      z.looseObject({
        repositories: z.array(GitSourceRepository),
        nextPage: z.number().nullable(),
      }),
      z.looseObject({
        branches: z.array(GitSourceBranch),
        nextPage: z.number().nullable(),
      }),
    ]),
  },
  [`GET ${W}/git-deploy/jobs`]: {
    summary: 'List git deployment jobs of a Worker',
    description:
      'Newest first. `status` and `commit` (hex prefix) filter, `before` pages backwards by ' +
      'deployment id, `limit` caps the page at 100.',
    query: listJobsQuery,
    response: z.looseObject({
      jobs: z.array(WorkerGitDeployment),
      nextCursor: z.string().nullable(),
    }),
  },
  [`GET ${W}/git-deploy/jobs/:jobId`]: {
    summary: 'Get one git deployment job with its events and commit statuses',
    response: z.looseObject({
      job: WorkerGitDeployment,
      events: z.array(GitDeploymentEvent),
      commitStatuses: z.array(GitCommitStatus),
      commitStatusSummary: z.looseObject({
        total: z.number().int(),
        pending: z.number().int(),
        sending: z.number().int(),
        delivered: z.number().int(),
        failed: z.number().int(),
      }),
    }),
  },
  [`GET ${W}/git-deploy/jobs/:jobId/logs`]: {
    summary: 'List captured stage logs of one git deployment job',
    response: z.looseObject({
      logs: z.array(
        z.looseObject({
          attempt: z.number().int(),
          stage: z.string(),
          truncated: z.boolean(),
          createdAt: z.string(),
          bytes: z.number().int(),
        })
      ),
    }),
  },
  [`GET ${W}/git-deploy/jobs/:jobId/logs/:attempt/:stage`]: {
    summary: 'Read one captured stage log of a git deployment job',
    response: z.looseObject({
      log: z.looseObject({
        attempt: z.number().int(),
        stage: z.string(),
        truncated: z.boolean(),
        createdAt: z.string(),
        bytes: z.number().int(),
        stdout: z.string(),
        stderr: z.string(),
      }),
    }),
  },
  'GET /api/v1/git-deploy/github-app': {
    summary: 'List managed GitHub Apps',
    description: 'Master-only. Responses carry presence flags for credentials, never material.',
    response: z.looseObject({ apps: z.array(GitHubApp) }),
  },
  'GET /api/v1/git-deploy/github-app/manifest/callback': {
    summary: 'GitHub App manifest conversion callback',
    description:
      'The browser return target of the manifest flow: converts the code, stores the App and ' +
      'redirects to the console settings. Errors are the standard JSON error envelope.',
    query: manifestCallbackQuery,
    status: 302,
    opaque: {
      description:
        'A 302 redirect to the console git settings page with the creation marker; no response body.',
    },
  },
  'GET /api/v1/git-deploy/github-app/install/callback': {
    summary: 'GitHub App installation callback',
    description:
      'The browser return target of the installation flow: registers the installation and ' +
      'redirects to the console settings. Errors are the standard JSON error envelope.',
    query: installCallbackQuery,
    status: 302,
    opaque: {
      description:
        'A 302 redirect to the console git settings page with the installation marker; no response body.',
    },
  },
  // ---------------------------------------------------- container reads
  [`GET ${C}/:name/deployments/:deploymentId/dockerfile`]: {
    summary: 'Download the effective Dockerfile of one container deployment',
    opaque: {
      contentType: 'text/plain',
      description:
        'The effective Dockerfile text as an attachment. 404 until the image build has ' +
        'reported one.',
    },
  },
  [`GET ${C}/:name/logs`]: {
    summary: 'Query the ingested logs of one container',
    query: logQuery,
    response: LogPage,
  },
  [`GET ${C}/:name/domains`]: {
    summary: 'List the custom domains of one container',
    response: z.looseObject({
      domains: z.array(
        z.looseObject({
          hostname: z.string(),
          portName: z.string(),
          status: z.string(),
          kind: z.string(),
          preemption: z.boolean().optional(),
          verification: z
            .looseObject({
              name: z.string(),
              value: z.string(),
              expiresAt: timestamp,
            })
            .optional(),
          tlsStatus: z.string().nullable().optional(),
          tlsError: z.string().nullable().optional(),
          tlsErrorKind: z.string().nullable().optional(),
          tlsCheckedAt: timestamp.optional(),
          certExpiresAt: timestamp.optional(),
          tlsActionRequired: z.boolean().optional(),
          tlsNextRetryAt: timestamp.optional(),
          tlsStale: z.boolean().optional(),
        })
      ),
    }),
  },
  [`GET ${C}/:name/metrics`]: {
    summary: 'Read container CPU/memory/restart metrics series',
    description:
      'Cell-scoped like the route: while a container moves between cells both cells report it ' +
      'under the same id and summing them double-counts. `cpu_cores` derives from the counter ' +
      'at the reporting step size; `instance` filters to one instance.',
    query: metricsQuery,
    response: z.looseObject({
      instances: z.array(z.string()),
      series: z.array(MetricSeries),
    }),
  },
  // --------------------------------------------------------- misc reads
  'GET /api/v1/identity/workers': {
    summary: 'List the Workers and teams a member credential may see',
    description:
      'The first-union read a member credential performs after enrollment: every ACTIVE ' +
      'Worker it may manage and every team it belongs to.',
    response: z.looseObject({
      workers: z.array(
        z.looseObject({
          workerId: z.string(),
          name: z.string(),
          cellId: z.string(),
          teamId: z.string(),
          role: z.string(),
        })
      ),
      teams: z.array(
        z.looseObject({
          teamId: z.string(),
          role: z.string(),
        })
      ),
    }),
  },
  'GET /api/v1/members': {
    summary: 'List team member grants',
    description:
      'Master-only. `grants` maps team ids to roles; a member without grants stays listed ' +
      'with an empty object.',
    response: z.looseObject({
      members: z.array(
        z.looseObject({
          login: z.string(),
          revokedAt: timestamp,
          grants: z.record(z.string(), z.string()),
        })
      ),
    }),
  },
  'POST /api/v1/members': {
    summary: 'Create a member and grant one team role',
    description:
      'Creates the member account with an initial team grant. The plaintext `ofm_` credential is returned once by this call only; the plane stores only its hash. The login is shared with console users, so an existing or retired login is refused.',
    body: createMemberInput,
    status: 201,
    response: z.looseObject({ login: z.string(), credential: z.string() }),
  },
  'PUT /api/v1/teams/:teamId/members/:login': {
    summary: 'Grant or change a team member role',
    description:
      'Upserts the grant of an active member: an existing grant changes role, a missing grant is created. The response is the stored role.',
    body: grantMemberRoleInput,
    response: z.looseObject({ role: z.enum(['viewer', 'deployer']) }),
  },
  'DELETE /api/v1/teams/:teamId/members/:login': {
    summary: 'Remove a team member grant',
    description:
      'Removes only this team grant. The member account, its other team grants and its credential are untouched; deleting an absent grant still answers `removed: true`.',
    response: z.looseObject({ removed: z.literal(true) }),
  },
  'GET /api/v1/teams/:teamId/edge-security': {
    summary: 'Read edge policies and security events',
    response: edgeView,
  },
  'PUT /api/v1/teams/:teamId/edge-security': {
    summary: 'Replace and publish team edge policies',
    body: edgeInput,
    response: z.object({ revision: z.number() }),
  },
  'GET /api/v1/teams/:teamId/cloudflare-tokens': {
    summary: 'List team Cloudflare DNS tokens',
    response: z.object({ tokens: z.array(cloudflareTokenView) }),
  },
  'POST /api/v1/teams/:teamId/cloudflare-tokens': {
    summary: 'Validate and seal a team Cloudflare DNS token',
    body: cloudflareTokenInput,
    response: cloudflareTokenView,
    status: 201,
  },
  'DELETE /api/v1/teams/:teamId/cloudflare-tokens/:id': {
    summary: 'Disconnect a team Cloudflare DNS token',
    response: deleted,
  },
  'GET /api/v1/teams/:teamId/registry-credentials': {
    summary: 'List team registry credentials',
    description:
      'User-managed credentials only: the hidden system pull credential is never listed. Passwords are write-only and never returned; `usedBy` names the active containers and Workers referencing each credential.',
    response: z.looseObject({ credentials: z.array(RegistryCredential) }),
  },
  'GET /api/v1/teams/:teamId/registry-credentials/:ref': {
    summary: 'Get one team registry credential',
    response: RegistryCredential,
  },
  'POST /api/v1/teams/:teamId/registry-credentials': {
    summary: 'Create a team registry credential',
    description:
      'The password is sealed with the plane secrets cipher and write-only over this API: no response returns it, in plaintext or sealed form. The `credentialRef` in the response is the server-minted reference containers name in `imageCredentialRef`.',
    body: createRegistryCredentialInput,
    status: 201,
    response: RegistryCredential,
  },
  'PATCH /api/v1/teams/:teamId/registry-credentials/:ref': {
    summary: 'Update a team registry credential',
    description:
      'Only `username`, `password` and `repositoryPrefix` can change; omitting `password` keeps the stored secret. An empty body (or no body) is a no-op that returns the current credential. In-use credentials can still be narrowed here; deletion is the operation that refuses while in use.',
    body: patchRegistryCredentialInput,
    bodyOptional: true,
    response: RegistryCredential,
  },
  'DELETE /api/v1/teams/:teamId/registry-credentials/:ref': {
    summary: 'Delete a team registry credential',
    description:
      'Refused with 409 `OF_REGISTRY_CREDENTIAL_IN_USE` while an active container or Worker version still references the credential.',
    response: deleted,
  },
  'GET /api/v1/teams/:teamId/projects/:project/environments/:env/graph': {
    summary: 'Read the dependency graph of one environment',
    description:
      'Worker nodes with SERVICE-binding edges, extended by graph contributors (for example ' +
      'containers) with further node kinds. Node and edge shapes depend on the contributor ' +
      'that emitted them beyond the common worker shape.',
    response: z.looseObject({
      project: z.string(),
      environment: z.string(),
      environmentId: z.string(),
      egressMode: z.string().nullable(),
      nodes: z.array(z.looseObject({ kind: z.string(), id: z.string() })),
      edges: z.array(
        z.looseObject({
          from: z.string(),
          to: z.string(),
          kind: z.string(),
          binding: z.string().optional(),
        })
      ),
    }),
  },
  'GET /api/v1/enrollment-info': {
    summary: 'Read the enrollment signing key of the plane',
    description:
      '503 when enrollment signing is not configured. The key is the plane public key a ' +
      'member enrollment is verified against.',
    response: z.looseObject({
      signingKeyId: z.string(),
      signingPublicKey: z.string(),
    }),
  },
  'GET /api/v1/edge/tokens': {
    summary: 'List edge token metadata',
    description: 'Master-only. Token hashes and plaintexts are never returned.',
    response: z.looseObject({
      tokens: z.array(
        z.looseObject({
          tokenHash: z.string(),
          createdAt: z.string(),
        })
      ),
    }),
  },
  // --------------------------------------------------------- backup reads
  'GET /api/v1/backups': {
    summary: 'List backup executions',
    description:
      'Master-only operator surface over the backup job queue and history, newest first ' +
      '(at most 200). Upload entries record the endpoint they targeted with userinfo masked.',
    response: z.looseObject({
      backups: z.array(
        z.looseObject({
          id: z.string(),
          kind: z.string(),
          status: z.string(),
          requestedAt: timestamp,
          startedAt: timestamp,
          finishedAt: timestamp,
          artifactFile: z.string().nullable(),
          artifactBytes: z.number().nullable(),
          artifactSha256: z.string().nullable(),
          encrypted: z.boolean().nullable(),
          uploads: z.array(z.unknown()),
          error: z.string().nullable(),
        })
      ),
    }),
  },
  'GET /api/v1/backups/:id': {
    summary: 'Get one backup execution',
    response: z.looseObject({
      backup: z.looseObject({
        id: z.string(),
        kind: z.string(),
        status: z.string(),
        requestedAt: timestamp,
        startedAt: timestamp,
        finishedAt: timestamp,
        artifactFile: z.string().nullable(),
        artifactBytes: z.number().nullable(),
        artifactSha256: z.string().nullable(),
        encrypted: z.boolean().nullable(),
        uploads: z.array(z.unknown()),
        error: z.string().nullable(),
      }),
    }),
  },
  'GET /api/v1/backups/:id/download': {
    summary: 'Download one backup archive',
    description:
      'Master-only. Streaming archive bytes of a completed backup; incomplete or missing ' +
      'archives are a 409.',
    opaque: {
      contentType: 'application/octet-stream',
      description:
        'The backup archive bytes as an attachment. Encrypted (.age) archives are served as ' +
        'application/octet-stream, plaintext archives as application/gzip; the octet-stream ' +
        'entry here is the safe download default both share.',
    },
  },
  // --------------------------------------------------------- system reads
  'GET /api/v1/system/advisories': {
    summary: 'Read operator advisories for the installed revision',
    description:
      'Evaluates the signed security/maintenance advisory feed against the installed version ' +
      'and digests, applying operator dismissals. Without a configured feed the status is ' +
      '`unavailable` with a null feed block.',
    response: z.looseObject({
      status: z.enum(['ok', 'warn', 'error', 'unavailable']),
      error: z.string().nullable(),
      feed: z
        .looseObject({
          url: z.string(),
          fetchedAt: timestamp,
          publishedAt: timestamp,
          sha256: z.string(),
          signatureVerified: z.boolean(),
        })
        .nullable(),
      installedVersion: z.string().nullable(),
      installedDigests: z.array(z.string()),
      advisories: z.array(
        z.looseObject({
          id: z.string(),
          severity: z.string(),
          title: z.string(),
          summary: z.string(),
          url: z.string().nullable(),
          publishedAt: z.string(),
          affects: z.looseObject({}),
          action: z.string().nullable(),
          matchingDigest: z.string().nullable(),
          dismissed: z.boolean(),
        })
      ),
    }),
  },
  'GET /api/v1/openapi.json': {
    summary: 'The OpenAPI document of this API',
    description:
      'The generated OpenAPI 3.1 document, including per-operation credential scopes and ' +
      'machine-enforcement metadata.',
    opaque: {
      contentType: 'application/json',
      description: 'The OpenAPI document itself.',
    },
  },
  // ----------------------------------------------------- misc team reads
  [`GET ${T}/flagship/apps`]: {
    summary: 'List Flagship app configurations of a team',
    response: z.looseObject({
      apps: z.array(
        z.looseObject({
          appId: z.string(),
          config: z.unknown(),
          updatedAt: z.string(),
        })
      ),
    }),
  },
  [`GET ${T}/secrets-store`]: {
    summary: 'List Secrets Store entries of a team',
    description:
      'Master-only. `workers` are the ids of Workers whose ACTIVE version binds the entry; ' +
      'the secret value itself is never returned.',
    response: z.looseObject({
      secrets: z.array(
        z.looseObject({
          store_id: z.string(),
          secret_name: z.string(),
          updated_at: z.string(),
          workers: z.array(z.string()),
        })
      ),
    }),
  },
  [`GET ${T}/secrets-store/:storeId/:secretName/references`]: {
    summary: 'List the Workers and versions referencing one Secrets Store entry',
    description:
      'Master-only. Read-modify-write clients pass `etag` as If-Match on update; `versionCount` ' +
      'counts every version binding the entry, `selected` whether the ACTIVE version is one.',
    response: z.looseObject({
      etag: z.string().nullable(),
      workers: z.array(
        z.looseObject({
          workerId: z.string(),
          name: z.string(),
          cellId: z.string(),
          status: z.string(),
          selected: z.boolean(),
          versionCount: z.number().int(),
        })
      ),
    }),
  },
  // ------------------------------------------------------- certificates
  'GET /api/v1/certificates': {
    summary: 'List certificates imported from a Traefik acme.json store',
    description:
      'Metadata only: certificate and private-key bytes are never returned by this operation.',
    response: z.looseObject({
      certificates: z.array(ListedCertificate),
      renewalTakeoverDays: z.number().int(),
    }),
  },
  'POST /api/v1/certificates/import': {
    summary: 'Import certificates from a Traefik acme.json document',
    description:
      'The request body is the acme.json document itself, not a JSON wrapper. Add ' +
      '`?dryRun=1` to validate and list what would be imported without writing. ' +
      '`hostname` may be repeated (or `hostnames` supplied as a comma-separated list) ' +
      'to declare hostnames that are being configured but have no stored row yet.',
    query: importAcmeJsonQuery,
    response: AcmeImportReport,
  },
}
