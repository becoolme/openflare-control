/**
 * Typed request/response contracts for the stable management surface.
 *
 * Request schemas are the exact zod validators the handlers run, imported
 * from the route modules — the spec cannot drift from validation. Response
 * schemas mirror the module mappers (`mapTeam`, `mapWorker`, ...) and the raw
 * row shapes the service endpoints return; they are loose objects, so adding a
 * field is never a breaking change, while removing a documented one is
 * caught by `scripts/openapi-diff.mjs`.
 *
 * Operations without an entry here are still documented (path, parameters,
 * auth, scope) with a generic `{data}` envelope and `x-openflare-typed: false`.
 *
 * This module is the stable entry point. Named schemas live in `schemas.ts`
 * (core resource models) and `resourceSchemas.ts` (operations, git, cells and
 * logs); contract registrations are split by resource domain under
 * `contracts/` and composed below in a fixed order.
 */
import type { OperationContract } from './contracts/shared.js'
import { platformContracts } from './contracts/platform.js'
import { identityContracts } from './contracts/identity.js'
import { workersContracts } from './contracts/workers.js'
import { gitContracts } from './contracts/git.js'
import { containersContracts } from './contracts/containers.js'
import { storageContracts } from './contracts/storage.js'

export {
  AcmeImportReport,
  AlertRule,
  ApiKey,
  AppGitDeployment,
  BackupDestination,
  BackupSettings,
  CatalogTemplateDetail,
  CatalogTemplateReason,
  CatalogTemplateSummary,
  ConsoleSession,
  Container,
  ContainerBuild,
  ContainerBuildCancellation,
  ContainerBuildEnvironment,
  ContainerBuildStageLog,
  ContainerBuildStageLogSummary,
  ContainerBuildSummary,
  ContainerDeployment,
  ContainerDeploymentWithBuild,
  ContainerExec,
  ContainerExecSummary,
  ContainerMigration,
  ContainerMigrationPublicTcpPlan,
  ContainerMigrationStep,
  ContainerPostgresTlsCa,
  ContainerPublicPort,
  ContainerRollbackEnvDiff,
  ContainerRollbackPlan,
  ContainerSecretReveal,
  ContainerStackMembership,
  ContainerStackSharedValueRotation,
  ContainerUpload,
  ContainerWarning,
  D1Database,
  D1Insight,
  DeploymentStatePointer,
  Environment,
  Extension,
  ExtensionCredential,
  Hyperdrive,
  Identity,
  K2Batch,
  K2Stream,
  K2Subscription,
  KvNamespace,
  ListedCertificate,
  LogExport,
  LogExportDestination,
  MemberApiKey,
  MemberApiKeyPolicy,
  Passkey,
  PgTenant,
  Project,
  Queue,
  R2Bucket,
  RegistryCredential,
  RetentionReport,
  StepUpAction,
  StepUpPolicy,
  Team,
  TrafficAnalytics,
  TrafficAnalyticsSettings,
  VectorizeIndex,
  VolumeBackup,
  VolumeBackupPolicy,
  VolumeRestore,
  Worker,
  WorkerApiToken,
  WorkerPendingTemplate,
  WorkerVersion,
  WorkerVersionState,
} from './schemas.js'
export {
  AppGitBinding,
  AppGitSourceJob,
  AppPreviewSettings,
  AuditEvent,
  BoundWorker,
  Cell,
  ContainerUploadDetectionPreview,
  DeployHookParams,
  DeployHookToken,
  GitCommitStatus,
  GitConnection,
  GitDeploymentEvent,
  GitDetectionPreview,
  GitHubApp,
  GitHubInstallation,
  LogEntry,
  LogPage,
  MetricSeries,
  MetricsAggregate,
  NotificationChannel,
  NotificationDelivery,
  Op,
  OperationRecord,
  Preview,
  PreviewSettings,
  Publication,
  PublicationDetail,
  VersionPreview,
  WorkerGitBinding,
  WorkerGitDeployment,
  Workflow,
} from './resourceSchemas.js'
export { components } from './schemaSupport.js'
export type { OperationContract } from './contracts/shared.js'

/** Keyed by `METHOD <hono route path>`. Composition order is fixed so the generated document stays stable. */
export const contracts: Record<string, OperationContract> = {
  ...platformContracts,
  ...identityContracts,
  ...workersContracts,
  ...gitContracts,
  ...containersContracts,
  ...storageContracts,
}
