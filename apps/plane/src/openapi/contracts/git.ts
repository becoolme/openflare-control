import { appGitBindingInput } from '../../admin/appGitSources.js'
import { browserRunQuickActionInput, QUICK_ACTIONS } from '../../admin/browserRun.js'
import { cronRunInput } from '../../admin/cronRun.js'
import { createDeployHookInput } from '../../admin/deployHook.js'
import { gitSourceCatalogQuery, gitSourceInstallationsQuery } from '../../admin/gitCatalog.js'
import { createGitConnectionInput, patchGitConnectionInput } from '../../admin/gitConnections.js'
import {
  installationBody,
  listBindingsQuery,
  listJobsQuery,
  workerGitBindingInput,
} from '../../admin/gitDeployments.js'
import {
  appGitDetectionPreviewQuery,
  gitDetectionPreviewQuery,
} from '../../admin/gitDetectionPreview.js'
import {
  connectBody,
  installCallbackQuery,
  installStartBody,
  manifestCallbackQuery,
  manifestStartBody,
  rotateKeyBody,
} from '../../admin/githubApps.js'
import {
  appPreviewSettingsInput,
  approvePreviewInput,
  previewListQuery,
  previewSettingsInput,
} from '../../admin/gitPreviews.js'
import {
  createNotificationChannelInput,
  patchNotificationChannelInput,
} from '../../admin/notifications.js'
import { cachePurgeInput } from '../../admin/services/cache.js'
import {
  createHyperdriveInput,
  hyperdriveConnectionInput,
  hyperdriveCredentialInput,
} from '../../admin/services/hyperdrive.js'
import { MAX_BROWSER_RUN_EXPIRY_SECONDS } from '../../browserRunPayload.js'
import { buildEnvironmentDraft } from '../../gitBuildEnvironment.js'
import {
  AppGitBinding,
  AppGitSourceJob,
  AppPreviewSettings,
  ContainerUploadDetectionPreview,
  DeployHookParams,
  deployHookQuery,
  DeployHookToken,
  GitCommitStatus,
  GitConnection,
  GitDeploymentEvent,
  GitDetectionPreview,
  GitHubApp,
  GitHubInstallation,
  NotificationChannel,
  NotificationDelivery,
  Preview,
  PreviewSettings,
  WorkerGitBinding,
  WorkerGitDeployment,
} from '../resourceSchemas.js'
import {
  Container,
  ContainerBuildEnvironment,
  ContainerBuildSummary,
  ContainerDeploymentWithBuild,
  ContainerUpload,
  Hyperdrive,
} from '../schemas.js'
import { revision } from '../schemaSupport.js'
import {
  asyncOp,
  C,
  deleted,
  GitSourceBranch,
  GitSourceInstallation,
  GitSourceRepository,
  GN,
  OperationContract,
  purgePendingOp,
  statusUrl,
  teamQuery,
  TN,
  W,
} from './shared.js'
import { z } from 'zod'

export const gitContracts: Record<string, OperationContract> = {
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
  'DELETE /api/v1/git-deploy/connections/:connectionId': {
    summary: 'Remove a GitLab/Gitea connection',
    description:
      'Master token only. Soft delete: the connection moves to `REMOVED`, leaves the list and stops ' +
      'verifying webhooks; deploy history stays. Refused (409 `OF_GIT_CONNECTION_IN_USE`) while any ' +
      'repository binding, active or disabled, still uses it.',
    response: z.looseObject({ connectionId: z.string(), deleted: z.literal(true) }),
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
  'DELETE /api/v1/git-deploy/installations/:installationId': {
    summary: 'Remove a GitHub App installation',
    description:
      'Soft delete: the installation moves to `REMOVED`; deploy history stays and the same id can be ' +
      'registered again. It does not uninstall the App on GitHub. Refused (409 ' +
      '`OF_GITHUB_INSTALLATION_IN_USE`) while any repository binding, active or disabled, still uses it.',
    response: z.looseObject({ installationId: z.string(), deleted: z.literal(true) }),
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
  // ------------------------------------------------------------ git reads
  'GET /api/v1/cells/:cellId/git-deploy/bindings': {
    summary: 'List Worker git bindings of a cell',
    description:
      'Worker-target bindings only (standalone-app bindings are served by the container surface), newest first. `installationId` or `connectionId` filters to one provider before the row limit, `before` pages backwards by binding id, and `limit` caps each page at 500. The sealed build environment is never included; only `hasBuildEnvironment` flags its presence.',
    query: listBindingsQuery,
    response: z.looseObject({
      bindings: z.array(WorkerGitBinding),
      nextCursor: z.string().nullable(),
    }),
  },
  [`GET ${W}/git-deploy/binding`]: {
    summary: 'Get the git source settings of a Worker',
    description:
      '404 `OF_GIT_BINDING_NOT_FOUND` when the Worker has no binding. The sealed build environment is never included; only `hasBuildEnvironment` flags its presence.',
    response: z.looseObject({ binding: WorkerGitBinding }),
  },
  [`DELETE ${W}/git-deploy/binding`]: {
    summary: 'Remove a paused Worker repository binding',
    description:
      'Pass the binding `revision` in If-Match; a stale revision is rejected with 412 so a confirmation cannot delete a binding whose repository, status or build environment changed after it was captured. Active jobs and open previews block removal. The build environment is removed and deployment history is preserved.',
    response: z.object({ deleted: z.boolean() }),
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
}
