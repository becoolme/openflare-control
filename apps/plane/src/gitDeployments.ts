/**
 * Durable model and queue semantics for managed GitHub push deployments.
 *
 * The plane owns intent and ordering only. Execution (clone/build/upload) is
 * delegated to a trusted runner through the internal API; untrusted build
 * containers never see these rows or credentials.
 */

import {
  DEFAULT_GIT_DEPLOYMENT_LEASE_MS,
  GIT_DEPLOYMENT_MAX_CLAIM_ATTEMPTS,
  GIT_DEPLOYMENT_PROGRESS_STATUSES,
  GIT_DEPLOYMENT_STATUSES,
  GIT_TARGET_TYPES,
  TERMINAL_GIT_DEPLOYMENT_STATUSES,
  assertJsonMetadata,
  canTransitionGitDeployment,
  isTerminalGitDeploymentStatus,
  isValidGitBranch,
  isValidGitHubOwner,
  isValidGitHubRepositoryName,
  isValidRootDirectory,
  isValidSecretReference,
  gitTargetTypeValue,
  mapGitDeployment,
  mapGitDeploymentEvent,
  mapGitInstallation,
  mapGitRepositoryBinding,
  newGitResourceId,
  normalizeGitDeploymentLeaseMs,
  normalizeRootDirectory,
  type GitDeploymentDto,
  type GitDeploymentEventDto,
  type GitTargetDto,
  type GitTargetType,
  type GitDeploymentProgressStatus,
  type GitDeploymentStatus,
  type GitInstallationDto,
  type GitRepositoryBindingDto,
  type JsonObject,
} from './gitDeploymentModel.js'

export {
  DEFAULT_GIT_DEPLOYMENT_LEASE_MS,
  GIT_DEPLOYMENT_MAX_CLAIM_ATTEMPTS,
  GIT_DEPLOYMENT_PROGRESS_STATUSES,
  GIT_DEPLOYMENT_STATUSES,
  GIT_TARGET_TYPES,
  TERMINAL_GIT_DEPLOYMENT_STATUSES,
  assertJsonMetadata,
  canTransitionGitDeployment,
  isTerminalGitDeploymentStatus,
  isValidGitBranch,
  isValidGitHubOwner,
  isValidGitHubRepositoryName,
  isValidRootDirectory,
  isValidSecretReference,
  gitTargetTypeValue,
  mapGitDeployment,
  mapGitDeploymentEvent,
  mapGitInstallation,
  mapGitRepositoryBinding,
  newGitResourceId,
  normalizeGitDeploymentLeaseMs,
  normalizeRootDirectory,
  type GitDeploymentDto,
  type GitDeploymentEventDto,
  type GitTargetDto,
  type GitTargetType,
  type GitDeploymentProgressStatus,
  type GitDeploymentStatus,
  type GitInstallationDto,
  type GitRepositoryBindingDto,
  type JsonObject,
}

import {
  appendGitDeploymentEvent,
  expireGitDeploymentLeases,
  lockGitDeploymentForArtifactAccess,
  upsertGitInstallation,
  type GitDeploymentArtifactAccessOptions,
  type GitDeploymentExecutionOptions,
  type GitDeploymentLeaseExpiryResult,
  type GitInstallationUpsertInput,
  type GitInstallationUpsertResult,
} from './gitDeploymentPersistence.js'

export {
  appendGitDeploymentEvent,
  expireGitDeploymentLeases,
  lockGitDeploymentForArtifactAccess,
  upsertGitInstallation,
  type GitDeploymentArtifactAccessOptions,
  type GitDeploymentExecutionOptions,
  type GitDeploymentLeaseExpiryResult,
  type GitInstallationUpsertInput,
  type GitInstallationUpsertResult,
}

import {
  GIT_WEBHOOK_OUTCOMES,
  enqueueWorkerDeployment,
  processGitHubWebhook,
  processGitWebhook,
  queueWorkerImport,
  type GitHubWebhookInput,
  type GitHubWebhookProcessResult,
  type GitWebhookOutcome,
  type GitWebhookPreviewHandler,
  type GitWebhookProcessOptions,
  type GitWebhookProcessResult,
  type GitWorkerImport,
  type PushJob,
  type WorkerDeploymentIntent,
} from './gitWebhookIntake.js'

export {
  GIT_WEBHOOK_OUTCOMES,
  enqueueWorkerDeployment,
  processGitHubWebhook,
  processGitWebhook,
  queueWorkerImport,
  type GitHubWebhookInput,
  type GitHubWebhookProcessResult,
  type GitWebhookOutcome,
  type GitWebhookPreviewHandler,
  type GitWebhookProcessOptions,
  type GitWebhookProcessResult,
  type GitWorkerImport,
  type PushJob,
  type WorkerDeploymentIntent,
}

export {
  claimNextGitDeployment,
  heartbeatGitDeployment,
  transitionGitDeployment,
  completeGitDeployment,
  failGitDeployment,
  GIT_DEPLOYMENT_CANCEL_OUTCOMES,
  cancelGitDeployment,
  redeployGitDeployment,
} from './gitDeploymentRunner.js'
export type {
  GitJobConnection,
  GitDeploymentEventPatch,
  GitDeploymentHeartbeatInput,
  GitDeploymentCompletionInput,
  GitDeploymentFailureInput,
  GitDeploymentCancelOutcome,
  GitDeploymentCancelResult,
  GitDeploymentRedeployResult,
} from './gitDeploymentRunner.js'
