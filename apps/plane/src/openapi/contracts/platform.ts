import { createApiKeyInput } from '../../admin/apiKeys.js'
import { extensionListQuery } from '../../admin/extensions.js'
import {
  backupDestinationInput,
  backupDestinationPatchInput,
  createBackupJobInput,
} from '../../admin/backups.js'
import { importAcmeJsonQuery } from '../../admin/certificates.js'
import { cloudflareTokenInput } from '../../admin/cloudflareDns.js'
import { edgeAnalyticsQuery } from '../../edgeAnalytics.js'
import { edgeInput, edgeView } from '../../admin/edgeSecurity.js'
import { maintenancePruneInput } from '../../admin/logs.js'
import { mtlsCertificateInput } from '../../admin/mtlsCertificates.js'
import { createMemberInput, grantMemberRoleInput } from '../../admin/members.js'
import { alertsQuery, hostQuery } from '../../admin/metrics.js'
import {
  baseQuery as observabilityLogsQuery,
  fieldsQuery as observabilityFieldsQuery,
  invocationsQuery as observabilityInvocationsQuery,
  operationsQuery as observabilityOperationsQuery,
  statsQuery as observabilityStatsQuery,
  tailQuery as observabilityTailQuery,
} from '../../admin/observability.js'
import {
  createRegistryCredentialInput,
  patchRegistryCredentialInput,
} from '../../admin/registryCredentials.js'
import { createTeamInput, patchTeamInput } from '../../admin/teams.js'
import { teamRoleSchema } from '../../teamRoles.js'
import { createLogExportInput, patchLogExportInput } from '../../logExport/config.js'
import {
  backupSettingsInput,
  volumeBackupHistoryQuery,
  volumeBackupListQuery,
  volumeBackupPolicyDeleteInput,
  volumeBackupPolicyInput,
  volumeBackupProtectionInput,
  volumeBackupRunInput,
  volumeRestoreApplyInput,
  volumeRestorePrepareInput,
} from '../../admin/volumeBackups.js'
import { alertRuleInput, alertRulePatch } from '../../metrics/userRules.js'
import { settingsInput, settingsResponse } from '../../runtimeSettings.js'
import { watchQuery } from '../../admin/watch.js'
import { extensionConfigMutationQuery, extensionConfigView } from '../../admin/extensionConfigs.js'
import { workerLabelFilterQuery } from '../../workerLabels.js'
import {
  featureImpactResult,
  featureList,
  featureMemberList,
  featureUpdateInput,
  featureUpdateResult,
  teamFeatureImpactResult,
  teamFeatureList,
  teamFeatureUpdateResult,
} from '../../featureFlags.js'
import { analyticsQuery, analyticsSettingsInput } from '../../traffic/schema.js'
import { MetricSeries, Op } from '../resourceSchemas.js'
import {
  AcmeImportReport,
  AlertRule,
  BackupableVolume,
  BackupDestination,
  BackupSettings,
  Extension,
  ExtensionCredential,
  ExtensionNav,
  ListedCertificate,
  LogExport,
  MtlsCertificate,
  RegistryCredential,
  RetentionReport,
  Team,
  TrafficAnalytics,
  TrafficAnalyticsSettings,
  VolumeBackup,
  VolumeBackupPolicy,
  VolumeRestore,
} from '../schemas.js'
import { timestamp } from '../schemaSupport.js'
import { cloudflareTokenView, deleted, OperationContract, T } from './shared.js'
import { z } from 'zod'

const installationUpdateAuthorized = z.looseObject({ authorized: z.literal(true) })
const memberCredentialView = z.looseObject({ login: z.string(), credential: z.string() })

export const platformContracts: Record<string, OperationContract> = {
  'GET /api/v1/watch': {
    summary: 'Long-poll plane events',
    description:
      'Returns events with `seq` greater than `since` readable by the principal, plus the next cursor. `wait` long-polls up to 30 seconds. Team-scoped principals only read events owned by one of their teams; an expired cursor answers 410 `OF_WATCH_CURSOR_EXPIRED` with `error.cursor` and `error.headCursor` set to the current head cursor. Retained events cover the last 24 hours or the newest 1,000,000 rows, whichever is smaller.',
    query: watchQuery,
    response: z.looseObject({
      events: z.array(
        z.looseObject({
          seq: z.number().int(),
          kind: z.string(),
          resourceKind: z.string(),
          resourceId: z.string(),
          teamId: z.string().nullable(),
          payload: z.unknown(),
          createdAt: z.string(),
        })
      ),
      cursor: z.number().int(),
    }),
  },
  // ---------------------------------------------------------- extensions
  'GET /api/v1/system/extensions': {
    summary: 'List registered extensions',
    description:
      'Master-only inventory of out-of-process plane extensions. `status` is the latest reported state, derived to `offline` when no heartbeat arrived for 90 seconds. Results are cursor-paginated by extension id.',
    query: extensionListQuery,
    response: z.looseObject({
      extensions: z.array(Extension),
      hasMore: z.boolean(),
      nextCursor: z.string().nullable(),
    }),
  },
  'GET /api/v1/extensions/nav': {
    summary: 'List extension console navigation',
    description:
      'Any signed-in console principal may read the navigation entries of extensions that serve console pages under `/ext/<extensionId>/`. Offline extensions, extensions without a console UI and entries whose owning or route-gating feature is not on are omitted. Explicitly offline and stale registrations do not count toward the bounded read: entries come from the first 200 live registrations in extension-id order, with up to one further row read only as the truncation probe; `truncated` is true when such a further live registration exists. The response never includes the internal UI base URL. Owned by the `extensions` feature: 404 `OF_FEATURE_DISABLED` while it is off.',
    response: z.strictObject({ extensions: z.array(ExtensionNav), truncated: z.boolean() }),
  },
  'DELETE /api/v1/system/extensions/:id': {
    summary: 'Deregister an extension',
    description:
      'Master-only. Removes the registration and revokes every credential bound to the extension in one transaction. Credentials can exist before the first registration, so they are revoked even when no registration exists; `deregistered` is then `false`. Answers 404 `OF_EXTENSION_NOT_FOUND` only when there was neither a registration nor a live credential.',
    response: z.looseObject({
      deregistered: z.boolean(),
      credentialsRevoked: z.number().int(),
    }),
  },
  'GET /api/v1/system/extensions/:id/credentials': {
    summary: 'List extension credentials',
    description:
      'Master-only inventory of the credentials bound to the path extension, newest first, including revoked ones. Returns metadata only; plaintext tokens and token hashes are never returned. An extension id that has not registered yet still lists its credentials. At most 200 rows; `truncated` is true when older credentials exist.',
    response: z.looseObject({
      credentials: z.array(ExtensionCredential),
      truncated: z.boolean(),
    }),
  },
  'POST /api/v1/system/extensions/:id/credentials': {
    summary: 'Create an extension credential',
    description:
      'Master-only. Creates a scoped `ofk_` API key bound to the path extension. The plaintext token is returned once, by this call only.',
    body: createApiKeyInput,
    status: 201,
    response: z.looseObject({
      credential: ExtensionCredential.extend({ token: z.string() }),
    }),
  },
  'DELETE /api/v1/system/extensions/:id/credentials/:credentialId': {
    summary: 'Revoke an extension credential',
    response: z.looseObject({ revoked: z.literal(true) }),
  },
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
  // ---------------------------------------------------------- log exports
  'GET /api/v1/teams/:teamId/log-exports': {
    summary: 'List team worker-log exports',
    description:
      'Team-owned batched NDJSON log exports. Destination secrets are never returned; delivery state fields (`consecutiveFailures`, `lastError`, cursor and timestamps) are the primary failure observability surface.',
    response: z.looseObject({ exports: z.array(LogExport) }),
  },
  'POST /api/v1/teams/:teamId/log-exports': {
    summary: 'Create a team worker-log export',
    description:
      'Creates an at-least-once batched NDJSON export to a signed HTTPS webhook or S3-compatible object storage. Omit `workerName` for all current and future Workers in the team. If the webhook secret is omitted, the plane generates one and returns it once as `webhookSigningSecret`.',
    body: createLogExportInput,
    status: 201,
    response: z.looseObject({
      export: LogExport,
      webhookSigningSecret: z.string().optional(),
    }),
  },
  'GET /api/v1/teams/:teamId/log-exports/:exportId': {
    summary: 'Read a team worker-log export',
    response: z.looseObject({ export: LogExport }),
  },
  'PATCH /api/v1/teams/:teamId/log-exports/:exportId': {
    summary: 'Update a team worker-log export',
    description:
      'Changes cadence, enablement or the complete destination. The delivery cursor is not reset. For a webhook destination, omitting `secret` preserves the existing webhook secret; when changing from S3 to webhook without a secret, a new secret is generated and returned once.',
    body: patchLogExportInput,
    response: z.looseObject({
      export: LogExport,
      webhookSigningSecret: z.string().optional(),
    }),
  },
  'DELETE /api/v1/teams/:teamId/log-exports/:exportId': {
    summary: 'Delete a team worker-log export',
    description:
      'Deletes the durable export row. Future sweeps cannot claim it; an already in-flight delivery can complete, after which no retry loop remains.',
    response: deleted,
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
  'GET /api/v1/system/extensions/:id/config/:key': {
    summary: 'Read extension configuration metadata (owner/admin only)',
    description:
      'Returns only ownership metadata for one opaque extension configuration value. The value itself is never exposed by this product API.',
    response: extensionConfigView,
  },
  'PUT /api/v1/system/extensions/:id/config/:key': {
    summary: 'Write an opaque extension configuration value (owner/admin only)',
    description:
      'Stores at most 64 KiB of opaque bytes, encrypted at rest. The request body is the exact value; its Content-Type is stored as metadata. `revision=0` creates only, and a nonzero revision must match the current row. A stale revision answers 409 `OF_EXTENSION_CONFIG_CONFLICT`.',
    query: extensionConfigMutationQuery,
    rawBody: {
      contentType: 'application/octet-stream',
      description: 'Exact opaque configuration bytes, at most 64 KiB.',
    },
    response: extensionConfigView,
  },
  'DELETE /api/v1/system/extensions/:id/config/:key': {
    summary: 'Delete an extension configuration value (owner/admin only)',
    description:
      'Deletes one value when `revision` matches the current row. A stale revision answers 409 `OF_EXTENSION_CONFIG_CONFLICT`.',
    query: extensionConfigMutationQuery,
    response: deleted,
  },
  'GET /api/v1/features': {
    summary: 'Resolve installation feature state',
    description:
      'Any authenticated principal may read the effective feature state. Administrator-shaped credentials receive status, unavailable reason, stage, default, override marker and revision; member principals receive only feature ids and whether each feature is on.',
    response: z.union([featureList, featureMemberList]),
  },
  'GET /api/v1/system/features/:id/impact': {
    summary: 'Preview the impact of disabling an instance feature (master only)',
    description:
      'Read-only confirmation aid for the console. The answer carries the freshly resolved feature (including the revision a compare-and-swap disable must send) and point-in-time counts of resources that keep running when the feature is disabled. A concurrent change after this read makes the write answer 409 `OF_FEATURE_CONFLICT`.',
    response: featureImpactResult,
  },
  'PUT /api/v1/system/features/:id': {
    summary: 'Set or clear an instance feature override (master only)',
    description:
      'Compare-and-swap one instance feature override. `enabled: null` clears the override. Enabling evaluates registry dependencies, provisioning and cell capabilities and answers 409 `OF_FEATURE_UNAVAILABLE` with the resolver reason when unmet; a stale revision answers 409 `OF_FEATURE_CONFLICT`. Disabling returns an impact summary for resources that continue running.',
    body: featureUpdateInput,
    response: featureUpdateResult,
  },
  'GET /api/v1/teams/:teamId/features': {
    summary: 'Resolve team feature state',
    description:
      'Resolve team-scoped features inside the instance ceiling. Instance off always wins; beta and labs features additionally need an explicit team opt-in after the instance administrator enables the ceiling. Team owners and administrator-shaped credentials receive status, instance ceiling, override marker and revision; other team members receive only feature ids and whether each feature is on.',
    response: z.union([teamFeatureList, featureMemberList]),
  },
  'GET /api/v1/teams/:teamId/features/:id/impact': {
    summary: 'Preview the impact of disabling a team feature',
    description:
      'Read-only confirmation aid for team feature governance. The answer carries the freshly resolved team feature (including the revision a compare-and-swap disable must send) and point-in-time counts of that team’s resources that keep running when the surface is hidden. Available to the master/admin principal and team owners.',
    response: teamFeatureImpactResult,
  },
  'PUT /api/v1/teams/:teamId/features/:id': {
    summary: 'Set or clear a team feature override',
    description:
      'Compare-and-swap one team feature override. `enabled: null` clears the team override. Writes require the master/admin principal or the team owner role with the member credential or an interactive console session. Enabling answers 409 `OF_FEATURE_UNAVAILABLE` when the instance ceiling is off or unavailable; a stale revision answers 409 `OF_FEATURE_CONFLICT`. Disabling hides owned console, navigation, API and job surfaces without stopping already deployed Workers or resources.',
    body: featureUpdateInput,
    response: teamFeatureUpdateResult,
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
      'Includes deleted volumes that still have archives. `readiness` reports whether age recipients and an enabled S3 destination are configured. The volume list and orphan-archive list are each capped at 2000 rows; `truncated` is true when either cap hid rows. `volumeIds` is a comma-separated exact lookup of at most 200 volumes that is not displaced by the global cap.',
    query: volumeBackupListQuery,
    response: z.looseObject({
      volumes: z.array(BackupableVolume),
      truncated: z.boolean(),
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
    description:
      'Newest first, at most 100 rows. `truncated` is true when older staged restores exist.',
    response: z.looseObject({ restores: z.array(VolumeRestore), truncated: z.boolean() }),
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
    response: installationUpdateAuthorized,
  },
  'POST /api/v1/system/update/channel': {
    summary: 'Authorize switching the installation update channel',
    description:
      'Step-up authorization hook used by the console updater flow. Reaching this handler only proves the update-channel policy was satisfied; the actual update is performed by the console/updater path.',
    response: installationUpdateAuthorized,
  },
  'POST /api/v1/system/update/edge-mode': {
    summary: 'Authorize switching the installation edge DNS mode',
    description:
      'Step-up authorization hook used by the console updater flow. Reaching this handler only proves the edge-mode policy was satisfied; the actual update is performed by the console/updater path.',
    response: installationUpdateAuthorized,
  },
  'POST /api/v1/system/update/scale-zero': {
    summary: 'Authorize enabling or disabling tenant scale-to-zero',
    description:
      'Step-up authorization hook used by the console updater flow. Reaching this handler only proves the scale-to-zero policy was satisfied; the actual update is performed by the console/updater path.',
    response: installationUpdateAuthorized,
  },
  'POST /api/v1/system/update/extensions/install': {
    summary: 'Authorize installing an extension',
    description:
      'Step-up authorization hook used by the console extension flow. Reaching this handler only proves the extension-install policy was satisfied; the updater pull and start is performed by the console/updater path.',
    response: installationUpdateAuthorized,
  },
  'POST /api/v1/system/update/extensions/upgrade': {
    summary: 'Authorize upgrading an extension',
    description:
      'Step-up authorization hook used by the console extension flow. Reaching this handler only proves the extension-upgrade policy was satisfied; the updater replaces and restarts the extension.',
    response: installationUpdateAuthorized,
  },
  'POST /api/v1/system/update/extensions/remove': {
    summary: 'Authorize removing an extension',
    description:
      'Step-up authorization hook used by the console extension flow. Reaching this handler only proves the extension-remove policy was satisfied; the updater stops and deregisters the extension.',
    response: installationUpdateAuthorized,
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
  // ---------------------------------------------------------------- teams
  'GET /api/v1/teams': {
    summary: 'List teams',
    response: z.looseObject({ teams: z.array(Team) }),
  },
  'POST /api/v1/teams': {
    summary: 'Create a team',
    description:
      'Creates a team and its default quota row. A duplicate `teamId` is rejected with 409 `OF_TEAM_EXISTS`; use `PATCH /api/v1/teams/{teamId}` to update an existing team.',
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
      '`imageStorageBytes` is checked at build completion before activation (`null` uses the platform default; zero disables the check); an over-quota completion fails the build with 429 `OF_BUILD_QUOTA_EXCEEDED` naming `imageStorageBytes`, deletes the pushed manifest, and leaves the previous deployment active. ' +
      'A team owner may patch only `allowMemberContainerDeploy`, and only with the member credential or a member console session: every other field stays with the instance owner/admin (403), and member API keys cannot patch the team at all (`OF_TEAM_OWNER_REQUIRED`).',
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
    summary: 'List the Top Paths setting of each project',
    response: z.looseObject({
      teamId: z.string(),
      projects: z.array(TrafficAnalyticsSettings),
    }),
  },
  'PUT /api/v1/teams/:teamId/analytics/settings': {
    summary: 'Turn Top Paths on or off for a project',
    description:
      "Top Paths is on by default. Disabling it deletes the project's stored path rows in the same transaction.",
    body: analyticsSettingsInput,
    response: z.looseObject({
      setting: TrafficAnalyticsSettings,
      deletedPaths: z.number().int(),
    }),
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
  // ------------------------------------------------------- host metrics
  'GET /api/v1/metrics/host': {
    summary: 'Read host machine and plane job metrics',
    description:
      'Master-only. CPU/memory/disk ratios with the machine capacity behind them (`cpu_count`, ' +
      '`mem_total_bytes`, and `disk_total_bytes` per mount; omitted when a host never reported ' +
      'it), plus plane table growth and job histograms per node (and cell). `node`, `from`, `to` and `step` narrow the read; spans are capped at 365 days.',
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
  // --------------------------------------------------------- misc reads
  'GET /api/v1/identity/workers': {
    summary: 'List the Workers and teams a member credential may see',
    description:
      'The first-union read a member credential performs after enrollment: every ACTIVE ' +
      'Worker it may manage and every team it belongs to. Repeated `label=key=value` ' +
      'queries filter the Workers and combine with AND.',
    query: workerLabelFilterQuery,
    response: z.looseObject({
      workers: z.array(
        z.looseObject({
          workerId: z.string(),
          name: z.string(),
          cellId: z.string(),
          teamId: z.string(),
          role: z.string(),
          labels: z.record(z.string(), z.string()),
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
    response: memberCredentialView,
  },
  'POST /api/v1/members/:login/rotate': {
    summary: 'Rotate a member credential',
    description:
      'Replaces the credential of an active member and revokes its member API keys and console sessions. Returns the new plaintext `ofm_` credential once; the plane stores only its hash.',
    response: memberCredentialView,
  },
  'GET /api/v1/teams/:teamId/members': {
    summary: 'List the members of one team',
    description:
      'Master-only for API credentials; a team owner may also read the list with the member credential or a member console session. Member API keys, viewers and deployers cannot.',
    response: z.looseObject({
      teamId: z.string(),
      members: z.array(
        z.looseObject({ login: z.string(), role: teamRoleSchema, revokedAt: timestamp })
      ),
    }),
  },
  'PUT /api/v1/teams/:teamId/members/:login': {
    summary: 'Grant or change a team member role',
    description:
      'Upserts the grant of an active member: an existing grant changes role, a missing grant is created. Instance owners/admins may make any change; a team owner may manage grants in that team but cannot remove or demote its last owner. Member API keys, viewers and deployers cannot use this authorization-management operation. The response is the stored role.',
    body: grantMemberRoleInput,
    response: z.looseObject({ role: teamRoleSchema }),
  },
  'DELETE /api/v1/teams/:teamId/members/:login': {
    summary: 'Remove a team member grant',
    description:
      'Removes only this team grant. Instance owners/admins may remove any grant; a team owner may remove grants in that team but not its last owner. Member API keys, viewers and deployers cannot. The member account, its other team grants and its credential are untouched; deleting an absent grant still answers `removed: true`.',
    response: z.looseObject({ removed: z.literal(true) }),
  },
  'GET /api/v1/teams/:teamId/edge-security': {
    summary: 'Read edge policies and security events',
    query: edgeAnalyticsQuery,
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
  'GET /api/v1/teams/:teamId/mtls-certificates': {
    summary: 'List team mTLS client certificates',
    description:
      'Master-only metadata for outbound client certificates. Private keys and certificate PEM bodies are write-only and never returned; expiry is visible in `notAfter` and `status`.',
    response: z.looseObject({ certificates: z.array(MtlsCertificate) }),
  },
  'GET /api/v1/teams/:teamId/mtls-certificates/:certificateId': {
    summary: 'Get one team mTLS client certificate',
    response: MtlsCertificate,
  },
  'POST /api/v1/teams/:teamId/mtls-certificates': {
    summary: 'Upload a team mTLS client certificate',
    description:
      'Validates that the PEM chain is leaf-first, internally signed and matches the PEM private key, then seals the key at rest. The response is metadata only. Worker binding injection and outbound-fetch integration are part of the runtime follow-up.',
    body: mtlsCertificateInput,
    status: 201,
    response: MtlsCertificate,
  },
  'PUT /api/v1/teams/:teamId/mtls-certificates/:certificateId': {
    summary: 'Rotate a team mTLS client certificate',
    description:
      'Replaces the certificate chain and private key under the stable certificate id and bumps `revision`. The replacement is validated before anything is written; the private key remains write-only.',
    body: mtlsCertificateInput,
    response: MtlsCertificate,
  },
  'DELETE /api/v1/teams/:teamId/mtls-certificates/:certificateId': {
    summary: 'Delete a team mTLS client certificate',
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
  'GET /api/v1/system/installation': {
    summary: 'Read the stable installation identity',
    description:
      'Owner or admin only (403 `OF_INSTALLATION_ADMIN_ONLY`). The installation id is minted once by the schema migration, survives backup restore, and never changes afterwards. `version` is the running plane release, or null in source-tree development.',
    response: z.looseObject({
      id: z.string(),
      createdAt: timestamp,
      version: z.string().nullable(),
    }),
  },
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
