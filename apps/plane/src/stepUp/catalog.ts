/**
 * Step-up action catalog (2FA step-up design, #374).
 *
 * Every mutating management route, and a few sensitive reads, maps to a
 * stable action id such as `workers.delete`. The step-up policy assigns each
 * id a mode (`off` / `grace` / `always`); a later enforcement phase resolves
 * the id of the request it is about to serve and asks `requiredStepUp`.
 *
 * Ids are bound to the matched Hono route TEMPLATE (`METHOD /api/v1/...`
 * with `:param` positions), the same way API-key scope resolution and audit
 * action naming work. They are never derived from parameter values: a worker
 * named `members` or a team named `api-keys` cannot change which action a
 * request is.
 *
 * Coverage is enforced by `stepUpCatalog.unit.test.ts`: a non-GET route (or a
 * listed sensitive read) registered without an action id, or exemption,
 * fails the build. Reserved entries (`routes: []`) name actions whose routes
 * a later phase adds; that phase binds the route here.
 */
import type { Context } from 'hono'
import { matchedRoutes } from 'hono/route'
import {
  STEP_UP_CELL_ROUTE as CELL,
  STEP_UP_CONTAINER_ROUTE as CONTAINER,
  STEP_UP_D1_ROUTE as D1,
  STEP_UP_TEAM_ROUTE as TEAM,
  STEP_UP_WORKER_ROUTE as WORKER,
  STEP_UP_WORKER_LABELS_ROUTE as WORKER_LABELS,
  type StepUpCatalogEntry,
  type StepUpRisk,
} from './catalogCommon.js'
import { DO_CLASS_DESTRUCTIVE_ENTRIES, DO_CLASS_WORKER_ENTRIES } from './catalogDurableObjects.js'
import { EXTENSION_CONFIG_ENTRIES, EXTENSION_INSTALLATION_ENTRIES } from './catalogExtensions.js'

export { STEP_UP_RISKS } from './catalogCommon.js'
export type { StepUpRisk } from './catalogCommon.js'

export const STEP_UP_MODES = ['off', 'grace', 'always'] as const
export type StepUpMode = (typeof STEP_UP_MODES)[number]

/** Categories in display order. The first six are the groups of the
 * Recommended preset; the rest are routine operations, `off` by default. */
export const STEP_UP_CATEGORIES = {
  auth: 'Second factor and step-up policy',
  identity: 'Identity and access',
  destructive: 'Destructive data',
  secrets: 'Secrets',
  installation: 'Installation',
  sensitive_reads: 'Sensitive reads',
  workers: 'Workers and deployments',
  containers: 'Containers',
  data: 'Data resources',
  domains: 'Domains and routing',
  teams: 'Teams and projects',
  operations: 'Cells and operations',
} as const
export type StepUpCategory = keyof typeof STEP_UP_CATEGORIES

export interface StepUpAction {
  /** Stable id, `<resource>[.<sub>].<verb>`. Never renamed once released:
   *  stored policies reference it. */
  id: string
  category: StepUpCategory
  label: string
  risk: StepUpRisk
  /** Mode under the Recommended preset. */
  recommended: StepUpMode
  /** Cannot be set to `off` by any policy or preset. */
  alwaysProtected: boolean
  /** `false` only for sensitive reads; Strict raises every mutation. */
  mutation: boolean
  /** `METHOD /template` bindings. Empty: reserved for a later phase. */
  routes: readonly string[]
}

/** Mutating routes with no interactive principal to step up, or that only
 * remove the caller's own access. */
export const STEP_UP_EXEMPT_ROUTES: ReadonlyArray<{ route: string; reason: string }> = [
  {
    route: 'POST /api/v1/deploy-hooks/workers/:hookId/:secret/trigger',
    reason:
      'Unauthenticated by design: the per-hook secret in the URL is the authorization, scoped to exactly one Worker. Minting lives behind workers.deploy_hook plus the master token.',
  },
  {
    route: 'POST /api/v1/deploy-hooks/containers/:hookId/:secret/trigger',
    reason:
      'Unauthenticated by design: the per-hook secret in the URL is the authorization, scoped to exactly one container app. Minting lives behind containers.deploy_hook plus the master token.',
  },
  {
    route: 'POST /api/v1/cli-auth/exchange',
    reason:
      'Authenticated by the PKCE verifier of an `of login` run, not by a console principal; the approval that precedes it is `cli_auth.approve`.',
  },
  {
    route: 'POST /api/v1/cli-auth/requests',
    reason:
      'Unauthenticated: the CLI has no credential before login. It only records a pending request and grants nothing; approval of that request is `cli_auth.approve`.',
  },
  {
    route: 'POST /api/v1/audit-events',
    reason:
      'The console server reports its own audit events (update lifecycle) with the master token; there is no operator action to confirm.',
  },
  {
    route: 'POST /api/v1/auth/sign-in',
    reason:
      'Establishes the session that step-up later raises; it runs before any principal exists, and the second factor at sign-in is the `sign_in` policy, not a step-up action.',
  },
  {
    route: 'POST /api/v1/invites/inspect',
    reason:
      'Unauthenticated: describes the invitation its single-use token names, before any principal exists.',
  },
  {
    route: 'POST /api/v1/invites/accept',
    reason:
      'Unauthenticated: the single-use invitation token an owner or admin issued (itself `invites.create`) is the authorization; it creates the user that step-up later applies to.',
  },
  {
    route: 'POST /api/v1/auth/invites/accept',
    reason:
      "Adds the team grant an owner or admin offered (itself `invites.create`) to the caller's own member user; the single-use token sent to the user's email is the authorization and it only adds access the inviter chose.",
  },
  {
    route: 'POST /api/v1/auth/password-reset',
    reason:
      'Unauthenticated: asks for a reset link by email and changes nothing; it runs for users who cannot sign in.',
  },
  {
    route: 'POST /api/v1/auth/password-reset/complete',
    reason:
      'Unauthenticated: the single-use reset token (emailed, or `users.password_reset_link`) is the authorization. It ends every session and keeps second factors, so the next sign-in still asks for one.',
  },
  {
    route: 'POST /api/v1/setup/verify',
    reason:
      'Unauthenticated: checks the one-time setup token before any user can sign in, and changes nothing. Wrong tokens count against an installation-wide lock.',
  },
  {
    route: 'POST /api/v1/setup/complete',
    reason:
      "Unauthenticated: the one-time setup token from the installer is the authorization, and only until the owner has a password. It creates the owner's password, so no session exists to step up yet.",
  },
  {
    route: 'POST /api/v1/auth/sign-out',
    reason:
      "Ends the caller's own session. It only removes access, so confirming it would add friction without protecting anything.",
  },
  {
    route: 'POST /api/v1/auth/verify',
    reason:
      'Is itself the second-factor check that raises a password-only session to aal 2; nothing stronger exists yet to step up with.',
  },
  {
    route: 'POST /api/v1/auth/verify/options',
    reason:
      'Issues the single-use, five-minute WebAuthn challenge for a passkey check (the sign-in second factor or a factor proof); the check that follows is what counts.',
  },
  {
    route: 'DELETE /api/v1/auth/sessions/:id',
    reason:
      "Revokes one of the caller's own sessions. Revoking must stay possible without a second factor so a stolen session can be cut off at once.",
  },
  {
    route: 'POST /api/v1/auth/sessions/revoke-others',
    reason:
      "Revokes the caller's other sessions. Like a single revocation it only removes access and must work without a second factor.",
  },
  {
    route: 'DELETE /api/v1/cli-auth/pending',
    reason:
      'Drops every still-redeemable CLI login code. It only removes access — a minted key is never affected — and is an incident-response control that must work without a second factor, like session revocation.',
  },
  {
    route: 'POST /api/v1/system/advisories/:id/dismiss',
    reason:
      'Hides a release advisory notice for the calling principal only. Dismissal is per actor, changes no shared state and never hides the advisory from anyone else.',
  },
  {
    route: 'DELETE /api/v1/system/advisories/:id/dismiss',
    reason:
      'Restores a release advisory notice the calling principal dismissed. Like dismissal it is scoped to the caller and only makes a notice visible again.',
  },
]

/** Reads that are themselves sensitive and must carry an action id. */
export const STEP_UP_SENSITIVE_READS: readonly string[] = [
  'GET /api/v1/backups/:id/download',
  'GET /api/v1/backups/volumes/:volumeId/history',
  'GET /api/v1/audit-events',
  'GET /api/v1/cells/:cellId/certificates',
  'GET /api/v1/cells/:cellId/render-inputs',
  'GET /api/v1/cells/:cellId/teams/:teamId/containers/:name/exec/:execId',
  'GET /api/v1/system/installation',
]

const RECOMMENDED_CATEGORIES: ReadonlySet<StepUpCategory> = new Set([
  'auth',
  'identity',
  'destructive',
  'secrets',
  'installation',
  'sensitive_reads',
])

/** Entries by category. The category decides the Recommended mode: the six
 * Recommended groups are `grace`, everything else `off`. */
const ENTRIES: Record<StepUpCategory, readonly StepUpCatalogEntry[]> = {
  auth: [
    [
      'auth.policy.update',
      'critical',
      'Change the step-up policy',
      ['PUT /api/v1/auth/step-up/policy'],
    ],
    [
      'auth.mfa.enroll',
      'critical',
      'Enroll a second factor (authenticator app or passkey)',
      [
        'POST /api/v1/auth/mfa/totp',
        'POST /api/v1/auth/mfa/totp/confirm',
        'POST /api/v1/auth/mfa/passkeys/options',
        'POST /api/v1/auth/mfa/passkeys',
      ],
    ],
    [
      'auth.mfa.remove',
      'critical',
      'Remove a second factor',
      ['DELETE /api/v1/auth/mfa/totp', 'DELETE /api/v1/auth/mfa/passkeys/:id'],
    ],
    [
      'auth.recovery_codes.regenerate',
      'critical',
      'Regenerate recovery codes',
      ['POST /api/v1/auth/mfa/recovery-codes'],
    ],
    [
      'members.mfa.reset',
      'critical',
      "Reset a member's second factors",
      ['DELETE /api/v1/members/:login/mfa'],
    ],
  ],
  identity: [
    ['members.create', 'high', 'Create a member and its credential', ['POST /api/v1/members']],
    [
      'users.password.change',
      'critical',
      'Set or change your own console password',
      ['POST /api/v1/auth/password'],
    ],
    ['users.create', 'high', 'Create a console user', ['POST /api/v1/users']],
    [
      'users.update',
      'high',
      "Change a console user's role, status, email or display name",
      ['PATCH /api/v1/users/:login'],
    ],
    [
      'users.login.update',
      'high',
      'Rename a console user (yourself, or as an owner or admin anyone)',
      ['POST /api/v1/users/:login/rename'],
    ],
    [
      'users.password_reset_link',
      'high',
      'Generate a password reset link for a console user',
      ['POST /api/v1/users/:login/password-reset-link'],
    ],
    ['invites.create', 'high', 'Invite someone to become a console user', ['POST /api/v1/invites']],
    ['invites.revoke', 'medium', 'Revoke an invitation', ['DELETE /api/v1/invites/:id']],
    [
      'auth.profile.update',
      'high',
      'Change your own email or display name',
      ['PATCH /api/v1/auth/profile'],
    ],
    [
      'auth.passkey.rename',
      'medium',
      'Rename a passkey (its name identifies the operator in the audit trail)',
      ['PATCH /api/v1/auth/mfa/passkeys/:id'],
    ],
    [
      'members.credential.rotate',
      'high',
      "Rotate a member's credential",
      ['POST /api/v1/members/:login/rotate'],
    ],
    ['members.revoke', 'high', 'Revoke a member', ['DELETE /api/v1/members/:login']],
    [
      'teams.member.grant',
      'high',
      "Grant or change a member's team role",
      ['PUT /api/v1/teams/:teamId/members/:login'],
    ],
    [
      'teams.member.revoke',
      'medium',
      'Remove a member from a team',
      ['DELETE /api/v1/teams/:teamId/members/:login'],
    ],
    [
      'teams.features.update',
      'high',
      'Change a team feature override',
      ['PUT /api/v1/teams/:teamId/features/:id'],
    ],
    ['api_keys.create', 'critical', 'Create an API key', ['POST /api/v1/api-keys']],
    [
      'api_keys.update',
      'high',
      "Change an API key's scopes, label or expiry",
      ['PATCH /api/v1/api-keys/:id'],
    ],
    ['api_keys.revoke', 'medium', 'Revoke an API key', ['DELETE /api/v1/api-keys/:id']],
    [
      'member_api_keys.create',
      'critical',
      'Create a member API key',
      ['POST /api/v1/auth/member-api-keys'],
    ],
    [
      'member_api_keys.revoke',
      'high',
      'Revoke a member API key',
      ['DELETE /api/v1/auth/member-api-keys/:id', 'DELETE /api/v1/member-api-keys/:id'],
    ],
    [
      'member_api_keys.policy_update',
      'critical',
      'Change the member API key policy',
      ['PUT /api/v1/member-api-keys/policy'],
    ],
    [
      'cli_auth.approve',
      'critical',
      'Approve a CLI browser login (mints an API key)',
      ['POST /api/v1/cli-auth/approve', 'POST /api/v1/cli-auth/requests/:id/approve'],
    ],
    [
      'mcp.consent.approve',
      'critical',
      'Approve an MCP client (OAuth consent)',
      ['POST /oauth/authorize'],
    ],
    ['workers.token.create', 'high', 'Create a worker token', [`POST ${WORKER}/api-tokens`]],
    [
      'workers.token.revoke',
      'medium',
      'Revoke a worker token',
      [`DELETE ${WORKER}/api-tokens/:tokenId`],
    ],
    ['cells.token.rotate', 'critical', 'Rotate a cell token', [`POST ${CELL}/token`]],
    ['edge.token.create', 'high', 'Create an edge token', ['POST /api/v1/edge/tokens']],
    [
      'edge.token.revoke',
      'medium',
      'Revoke an edge token',
      ['DELETE /api/v1/edge/tokens/:tokenHash'],
    ],
  ],
  destructive: [
    ['workers.delete', 'critical', 'Delete a worker', [`DELETE ${WORKER}`]],
    ['d1.database.delete', 'critical', 'Delete a D1 database', [`DELETE ${D1}`]],
    [
      'd1.database.time_travel_restore',
      'critical',
      'Restore a D1 database to an earlier point in time',
      [`POST ${D1}/time-travel`],
    ],
    ...DO_CLASS_DESTRUCTIVE_ENTRIES,
    [
      'kv.namespace.delete',
      'critical',
      'Delete a KV namespace',
      [`DELETE ${CELL}/kv/namespaces/:namespaceId`],
    ],
    [
      'r2.bucket.delete',
      'critical',
      'Delete an R2 bucket',
      [`DELETE ${CELL}/r2/buckets/:bucketName`],
    ],
    ['queues.delete', 'high', 'Delete a queue', [`DELETE ${CELL}/queues/:queueId`]],
    [
      'hyperdrive.delete',
      'high',
      'Delete a Hyperdrive configuration',
      [`DELETE ${CELL}/hyperdrive/:hyperdriveId`],
    ],
    ['containers.delete', 'critical', 'Delete a container service', [`DELETE ${CONTAINER}`]],
    [
      'containers.migration_cutover_confirm',
      'critical',
      'Confirm a container migration cutover',
      [`POST ${CONTAINER}/migrations/:migrationId/confirm-cutover`],
    ],
    ['pg.database.delete', 'critical', 'Delete a Postgres database', [`DELETE ${CELL}/pg/:pgId`]],
    [
      'vectorize.index.delete',
      'high',
      'Delete a vector index',
      [`DELETE ${CELL}/vectorize/indexes/:indexId`],
    ],
    ['k2.stream.delete', 'high', 'Delete a stream', [`DELETE ${CELL}/k2/streams/:streamId`]],
    ['teams.delete', 'critical', 'Delete a team', ['DELETE /api/v1/teams/:teamId']],
    ['cells.delete', 'critical', 'Delete a cell', [`DELETE ${CELL}`]],
  ],
  secrets: [
    [
      'workers.secret.set',
      'high',
      'Set a worker secret',
      [`PUT ${WORKER}/secrets/:key`, `PUT ${WORKER}/secrets`],
    ],
    [
      'workers.secret.delete',
      'medium',
      'Delete a worker secret',
      [`DELETE ${WORKER}/secrets/:key`],
    ],
    [
      'containers.secret.set',
      'high',
      'Set a container secret',
      [`PUT ${CONTAINER}/secrets/:key`, `PUT ${CONTAINER}/secrets`],
    ],
    [
      'containers.secret.delete',
      'medium',
      'Delete a container secret',
      [`DELETE ${CONTAINER}/secrets/:key`],
    ],
    [
      'containers.stack.shared_value.rotate',
      'high',
      'Rotate a generated value shared by a container stack',
      [`POST ${TEAM}/container-stacks/:stackId/shared-values/:valueId/rotate`],
    ],
    [
      'secrets_store.secret.set',
      'high',
      'Set a secrets-store secret',
      [`PUT ${TEAM}/secrets-store/:storeId/:secretName`],
    ],
    ...EXTENSION_CONFIG_ENTRIES,
    [
      'secrets_store.secret.delete',
      'medium',
      'Delete a secrets-store secret',
      [`DELETE ${TEAM}/secrets-store/:storeId/:secretName`],
    ],
    [
      'security.policy.update',
      'high',
      'Change edge security rules',
      ['PUT /api/v1/teams/:teamId/edge-security'],
    ],
    [
      'cloudflare.create',
      'high',
      'Add a Cloudflare DNS token',
      ['POST /api/v1/teams/:teamId/cloudflare-tokens'],
    ],
    [
      'cloudflare.delete',
      'high',
      'Remove a Cloudflare DNS token',
      ['DELETE /api/v1/teams/:teamId/cloudflare-tokens/:id'],
    ],
    [
      'r2.s3_token.create',
      'high',
      'Create an R2 S3 access key',
      ['POST /api/v1/teams/:teamId/r2/tokens'],
    ],
    [
      'r2.s3_token.revoke',
      'medium',
      'Revoke an R2 S3 access key',
      ['DELETE /api/v1/teams/:teamId/r2/tokens/:tokenId'],
    ],
    [
      'registry_credentials.create',
      'high',
      'Add a container registry credential',
      ['POST /api/v1/teams/:teamId/registry-credentials'],
    ],
    [
      'registry_credentials.update',
      'high',
      'Change a container registry credential',
      ['PATCH /api/v1/teams/:teamId/registry-credentials/:ref'],
    ],
    [
      'registry_credentials.delete',
      'medium',
      'Delete a container registry credential',
      ['DELETE /api/v1/teams/:teamId/registry-credentials/:ref'],
    ],
    [
      'mtls_certificates.create',
      'high',
      'Add an mTLS client certificate',
      ['POST /api/v1/teams/:teamId/mtls-certificates'],
    ],
    [
      'mtls_certificates.rotate',
      'high',
      'Rotate an mTLS client certificate',
      ['PUT /api/v1/teams/:teamId/mtls-certificates/:certificateId'],
    ],
    [
      'mtls_certificates.delete',
      'medium',
      'Delete an mTLS client certificate',
      ['DELETE /api/v1/teams/:teamId/mtls-certificates/:certificateId'],
    ],
    [
      'git.connection.create',
      'high',
      'Add a git connection credential',
      ['POST /api/v1/git-deploy/connections'],
    ],
    [
      'git.connection.update',
      'high',
      'Change a git connection credential',
      ['PATCH /api/v1/git-deploy/connections/:connectionId'],
    ],
    [
      'git.app.create',
      'high',
      'Create a GitHub App through the manifest flow',
      ['POST /api/v1/git-deploy/github-app/manifest'],
    ],
    [
      'git.app.connect',
      'high',
      'Connect a GitHub App with a private key',
      ['POST /api/v1/git-deploy/github-app/connect'],
    ],
    [
      'git.app.key.rotate',
      'high',
      'Rotate a GitHub App private key',
      ['PUT /api/v1/git-deploy/github-app/:appId/key'],
    ],
    [
      'git.app.install',
      'medium',
      'Start a GitHub App installation',
      ['POST /api/v1/git-deploy/github-app/installations/start'],
    ],
    [
      'hyperdrive.credential.set',
      'high',
      'Set Hyperdrive origin credentials',
      [`PUT ${CELL}/hyperdrive/:hyperdriveId/credential`],
    ],
    [
      'hyperdrive.connection.set',
      'high',
      'Replace a Hyperdrive origin connection and its credentials',
      [`PUT ${CELL}/hyperdrive/:hyperdriveId/connection`],
    ],
    [
      'pg.credential.set',
      'high',
      'Set a Postgres database credential',
      [`PUT ${CELL}/pg/:pgId/credential`],
    ],
    // Creating a team webhook channel returns its generated signing secret,
    // and rotating replaces it (invalidating the old secret). Both return
    // secret material, like the installation siblings
    // (`notifications.channel.*`, installation category), so they sit in
    // this Recommended-grace category rather than the routine teams one.
    [
      'teams.notification_channel.create',
      'medium',
      'Add a team notification channel',
      ['POST /api/v1/teams/:teamId/notifications/channels'],
    ],
    [
      'teams.notification_channel.rotate_secret',
      'medium',
      "Rotate a team notification channel's signing secret",
      ['POST /api/v1/teams/:teamId/notifications/channels/:channelId/rotate-secret'],
    ],
    // A log export is both destination credential material and a control that
    // can redirect copies of a team's Worker logs, so changing it is protected
    // like other secret-bearing destination configuration.
    [
      'teams.log_export.create',
      'high',
      'Add a team worker-log export',
      ['POST /api/v1/teams/:teamId/log-exports'],
    ],
    [
      'teams.log_export.update',
      'high',
      'Change a team worker-log export',
      ['PATCH /api/v1/teams/:teamId/log-exports/:exportId'],
    ],
    [
      'teams.log_export.delete',
      'medium',
      'Delete a team worker-log export',
      ['DELETE /api/v1/teams/:teamId/log-exports/:exportId'],
    ],
  ],
  installation: [
    [
      'installation.update.start',
      'critical',
      'Start an installation upgrade or rollback',
      // Served by the console server's updater proxy, not a plane route. The
      // plane route below is the step-up hook the console calls before it
      // takes the pre-upgrade backup and asks the updater to start.
      ['POST /api/v1/system/update/start'],
    ],
    [
      'installation.update_channel.set',
      'high',
      'Change the installation update channel',
      // Same console proxy pattern: the hook runs before the updater changes
      // the persisted channel that steers later installation updates.
      ['POST /api/v1/system/update/channel'],
    ],
    [
      'installation.edge_mode.set',
      'high',
      'Switch the installation edge DNS mode',
      // The hook runs before the updater flips the wildcard DNS record and
      // recreates the edge chain.
      ['POST /api/v1/system/update/edge-mode'],
    ],
    [
      'installation.scale_zero.set',
      'medium',
      'Enable or disable tenant scale-to-zero',
      // The hook runs before the updater rewrites the installation policy and
      // recreates the runtime chain.
      ['POST /api/v1/system/update/scale-zero'],
    ],
    [
      'system.features.update',
      'high',
      'Change an installation feature',
      ['PUT /api/v1/system/features/:id'],
    ],
    ...EXTENSION_INSTALLATION_ENTRIES,
    ['backups.restore', 'critical', 'Restore a backup', []],
    ['backups.delete', 'high', 'Delete a backup', ['DELETE /api/v1/backups/:id']],
    [
      'backups.destination.create',
      'high',
      'Add a backup destination',
      ['POST /api/v1/backup-destinations'],
    ],
    [
      'backups.destination.update',
      'high',
      'Change a backup destination',
      ['PATCH /api/v1/backup-destinations/:id'],
    ],
    [
      'backups.destination.delete',
      'high',
      'Delete a backup destination',
      ['DELETE /api/v1/backup-destinations/:id'],
    ],
    [
      'notifications.channel.create',
      'medium',
      'Add an installation notification channel',
      ['POST /api/v1/notifications/channels'],
    ],
    [
      'notifications.channel.update',
      'medium',
      'Change an installation notification channel',
      ['PATCH /api/v1/notifications/channels/:channelId'],
    ],
    [
      'notifications.channel.delete',
      'medium',
      'Delete an installation notification channel',
      ['DELETE /api/v1/notifications/channels/:channelId'],
    ],
    [
      'notifications.channel.rotate_secret',
      'medium',
      "Rotate an installation notification channel's signing secret",
      ['POST /api/v1/notifications/channels/:channelId/rotate-secret'],
    ],
    [
      'workers.hostname.release',
      'high',
      'Remove a custom domain from a worker',
      [`DELETE ${WORKER}/hostnames/:hostname`],
    ],
    [
      'containers.domain.remove',
      'high',
      'Remove a custom domain from a container',
      [`DELETE ${CONTAINER}/domains/:hostname`],
    ],
    [
      'r2.bucket.domain.remove',
      'high',
      'Remove a custom domain from an R2 bucket',
      [`DELETE ${CELL}/r2/buckets/:bucketName/domains/:hostname`],
    ],
  ],
  sensitive_reads: [
    [
      'certificates.private_key.read',
      'critical',
      'Read imported TLS certificate private keys',
      [`GET ${CELL}/certificates`],
    ],
    [
      'cells.render_inputs.read',
      'critical',
      'Read decrypted cell render inputs',
      [`GET ${CELL}/render-inputs`],
    ],
    [
      'installation.identity.read',
      'medium',
      'Read the stable installation identity',
      ['GET /api/v1/system/installation'],
    ],
    [
      'backups.download',
      'critical',
      'Export or download a backup',
      ['GET /api/v1/backups/:id/download'],
    ],
    [
      'backups.volume.download',
      'critical',
      'List volume backups with download links',
      ['GET /api/v1/backups/volumes/:volumeId/history'],
    ],
    ['d1.database.export', 'high', 'Export a D1 database', [`POST ${D1}/export`]],
    [
      'd1.database.export.download',
      'high',
      'Create a D1 export download link',
      [`POST ${D1}/exports/:opId/download-url`],
    ],
    ['audit.read', 'high', 'Read or export the audit log', ['GET /api/v1/audit-events']],
    [
      // The POST only reads (fixed read-only templates, no shell), but its
      // output can be a whole database dump, so starting an operation and
      // reading its output are one sensitive read, like a backup download.
      'containers.exec',
      'critical',
      'Read container files or dump its database (mediated exec) and read the output',
      [`POST ${CONTAINER}/exec`, `GET ${CONTAINER}/exec/:execId`],
    ],
    [
      'containers.secret.reveal',
      'critical',
      'Reveal a template database password',
      [`POST ${CONTAINER}/secrets/:key/reveal`],
    ],
    [
      'notifications.channel.reveal_secret',
      'critical',
      "Reveal an installation notification channel's signing secret",
      ['POST /api/v1/notifications/channels/:channelId/reveal-secret'],
    ],
    [
      'teams.notification_channel.reveal_secret',
      'critical',
      "Reveal a team notification channel's signing secret",
      ['POST /api/v1/teams/:teamId/notifications/channels/:channelId/reveal-secret'],
    ],
    [
      // Both preview-link POSTs only read, but for TOKEN previews the answer
      // decrypts the persistent preview access token into a share URL, so
      // minting one is a sensitive read like `containers.secret.reveal`
      // (both routes are already denied to MCP as secret-bearing).
      'workers.git.preview.link',
      'critical',
      'Reveal a pull request preview access token in a share link',
      [`POST ${WORKER}/git-deploy/previews/:previewId/link`],
    ],
    [
      'containers.git.preview.link',
      'critical',
      'Reveal a standalone app preview access token in a share link',
      [`POST ${CONTAINER}/git-deploy/previews/:previewId/link`],
    ],
    [
      'workers.version_preview.link',
      'critical',
      'Reveal a saved version preview access token in a share link',
      [`POST ${WORKER}/version-previews/:previewId/link`],
    ],
  ],
  workers: [
    ['workers.create', 'low', 'Create a worker', [`POST ${CELL}/workers`]],
    ['workers.update', 'medium', 'Change worker settings', [`PATCH ${WORKER}`]],
    ['workers.labels.update', 'low', 'Change worker labels', [`PATCH ${WORKER_LABELS}`]],
    ['workers.move', 'high', 'Move a worker to another cell', [`POST ${WORKER}/move`]],
    ['workers.deploy', 'medium', 'Deploy a worker', [`POST ${WORKER}/deploy`]],
    [
      'workers.deploy_hook',
      'medium',
      'Trigger a worker deploy hook',
      [
        `POST ${WORKER}/deploy-hook`,
        `POST ${WORKER}/deploy-hooks`,
        `DELETE ${WORKER}/deploy-hooks/:hookId`,
      ],
    ],
    [
      'workers.deploy_source',
      'medium',
      'Deploy a worker from source',
      [`POST ${WORKER}/deploy-source`],
    ],
    [
      'workers.template.deploy',
      'medium',
      'Deploy a worker from a template',
      [`POST ${WORKER}/template-deployment`],
    ],
    ['workers.version.create', 'low', 'Upload a worker version', [`POST ${WORKER}/versions`]],
    [
      'workers.version.activate',
      'medium',
      'Activate (or roll back to) a worker version',
      [`POST ${WORKER}/versions/:versionId/activate`],
    ],
    [
      'workers.version.preview.create',
      'medium',
      'Create a preview of a saved worker version',
      [`POST ${WORKER}/versions/:versionId/preview`],
    ],
    [
      'workers.version_preview.delete',
      'low',
      'Delete a saved version preview',
      [`DELETE ${WORKER}/version-previews/:previewId`],
    ],
    ['bundles.upload', 'low', 'Upload a worker bundle', [`PUT ${CELL}/bundles/:digest`]],
    [
      'assets.upload',
      'low',
      'Upload static assets',
      [
        `PUT ${TEAM}/assets/manifests/:digest`,
        `PUT ${TEAM}/assets/objects/:digest`,
        `POST ${WORKER}/assets/manifests`,
        `POST ${WORKER}/assets/objects`,
      ],
    ],
    [
      'workers.var.set',
      'low',
      'Set a worker variable',
      [`PUT ${WORKER}/vars/:key`, `PUT ${WORKER}/vars`],
    ],
    ['workers.var.delete', 'low', 'Delete a worker variable', [`DELETE ${WORKER}/vars/:key`]],
    ['workers.json_vars.set', 'low', 'Set worker JSON variables', [`POST ${WORKER}/json-vars`]],
    [
      'workers.environment.set',
      'medium',
      'Assign a worker to an environment',
      [`PUT ${WORKER}/environment`],
    ],
    [
      'workers.environment.clear',
      'medium',
      'Remove a worker from its environment',
      [`DELETE ${WORKER}/environment`],
    ],
    ['workers.cron.run', 'low', 'Run a cron trigger now', [`POST ${WORKER}/cron/run`]],
    [
      'workers.browser_binding.set',
      'low',
      'Attach a browser binding',
      [`POST ${WORKER}/browser-binding`],
    ],
    ...DO_CLASS_WORKER_ENTRIES,
    ['workers.workflow.create', 'low', 'Create a workflow', [`POST ${WORKER}/workflows`]],
    [
      'workers.workflow.delete',
      'high',
      'Delete a workflow',
      [`DELETE ${WORKER}/workflows/:workflowName`],
    ],
    [
      'workers.workflow.op.submit',
      'medium',
      'Run a workflow instance operation',
      [`POST ${WORKER}/workflows/:workflowName/ops`],
    ],
    [
      'workers.git.binding.set',
      'medium',
      'Connect a worker to a git repository',
      [`PUT ${WORKER}/git-deploy/binding`],
    ],
    [
      'workers.git.build_environment.set',
      'medium',
      'Set the git build environment',
      [`PUT ${WORKER}/git-deploy/build-environment`],
    ],
    ['workers.git.redeploy', 'medium', 'Redeploy from git', [`POST ${WORKER}/git-deploy/redeploy`]],
    [
      'workers.git.job.cancel',
      'low',
      'Cancel a git deployment',
      [`POST ${WORKER}/git-deploy/jobs/:jobId/cancel`],
    ],
    [
      'workers.git.preview_settings.set',
      'medium',
      'Change pull request preview settings',
      [`PUT ${WORKER}/git-deploy/preview-settings`],
    ],
    [
      'workers.git.preview.approve',
      'medium',
      'Approve a pull request preview',
      [`POST ${WORKER}/git-deploy/previews/:previewId/approve`],
    ],
    [
      'workers.git.preview.delete',
      'low',
      'Delete a pull request preview',
      [`DELETE ${WORKER}/git-deploy/previews/:previewId`],
    ],
    [
      'git.installation.set',
      'medium',
      'Register a git provider installation',
      ['PUT /api/v1/git-deploy/installations/:installationId'],
    ],
    [
      'browser_run.quick_action.run',
      'low',
      'Run a browser quick action',
      [`POST ${TEAM}/browser-run/quick-actions/:action`],
    ],
    [
      'browser_run.runner.create',
      'medium',
      'Provision the team browser runner',
      [`POST ${TEAM}/browser-run/runner`],
    ],
    [
      'flagship.app.set',
      'low',
      'Create or change a feature-flag app',
      [`PUT ${TEAM}/flagship/apps/:appId`],
    ],
    [
      'flagship.app.delete',
      'medium',
      'Delete a feature-flag app',
      [`DELETE ${TEAM}/flagship/apps/:appId`],
    ],
  ],
  containers: [
    ['containers.create', 'low', 'Create a container service', [`POST ${TEAM}/containers`]],
    [
      'containers.upload',
      'medium',
      'Upload a container build context',
      [`POST ${CONTAINER}/uploads`],
    ],
    [
      'containers.compose.import',
      'low',
      'Review a compose file import',
      [`POST ${TEAM}/compose/import`],
    ],
    [
      'containers.compose.deploy',
      'medium',
      'Deploy services from a reviewed compose file',
      [`POST ${TEAM}/compose/deploy`],
    ],
    ['containers.update', 'medium', 'Change a container service', [`PATCH ${CONTAINER}`]],
    [
      'containers.move',
      'medium',
      'Move a container service to another project environment',
      [`POST ${CONTAINER}/move`],
    ],
    [
      'containers.deploy',
      'medium',
      'Deploy a container service',
      [`POST ${CONTAINER}/deployments`],
    ],
    [
      'containers.build.cancel',
      'low',
      'Cancel a container image build',
      [`POST ${CONTAINER}/deployments/:deploymentId/cancel`],
    ],
    ['containers.restart', 'low', 'Restart a container service', [`POST ${CONTAINER}/restart`]],
    [
      'containers.stop',
      'medium',
      'Stop a container service, retaining its volumes and deployment',
      [`POST ${CONTAINER}/stop`],
    ],
    ['containers.start', 'low', 'Start a stopped container service', [`POST ${CONTAINER}/start`]],
    [
      'containers.rollback',
      'medium',
      'Roll back a container service',
      [`POST ${CONTAINER}/rollback`],
    ],
    [
      'containers.rollback_settings.set',
      'medium',
      'Change container rollback retention',
      [`PUT ${CONTAINER}/rollback-settings`],
    ],
    [
      'containers.git.bind',
      'medium',
      'Connect a container to a git repository',
      [`PUT ${CONTAINER}/git-deploy/binding`],
    ],
    [
      'containers.git.disable',
      'medium',
      'Disconnect a container from its git repository',
      [`DELETE ${CONTAINER}/git-deploy/binding`],
    ],
    [
      'containers.git.redeploy',
      'medium',
      'Redeploy a container from git',
      [`POST ${CONTAINER}/git-deploy/redeploy`],
    ],
    [
      'containers.deploy_hook',
      'medium',
      'Trigger a container deploy hook',
      [
        `POST ${CONTAINER}/deploy-hook`,
        `POST ${CONTAINER}/deploy-hooks`,
        `DELETE ${CONTAINER}/deploy-hooks/:hookId`,
      ],
    ],
    [
      'containers.git.preview_settings.set',
      'medium',
      'Change standalone app preview settings',
      [`PUT ${CONTAINER}/git-deploy/preview-settings`],
    ],
    [
      'containers.git.preview.approve',
      'medium',
      'Approve a standalone app preview',
      [`POST ${CONTAINER}/git-deploy/previews/:previewId/approve`],
    ],
    [
      'containers.git.preview.resume',
      'low',
      'Wake an idle-stopped standalone app preview',
      [`POST ${CONTAINER}/git-deploy/previews/:previewId/resume`],
    ],
    [
      'containers.git.preview.delete',
      'low',
      'Delete a standalone app preview',
      [`DELETE ${CONTAINER}/git-deploy/previews/:previewId`],
    ],
    [
      'containers.build_environment.set',
      'medium',
      'Set the sealed container build environment',
      [`PUT ${CONTAINER}/build-environment`],
    ],
    [
      'containers.build_environment.delete',
      'medium',
      'Delete a sealed container build variable',
      [`DELETE ${CONTAINER}/build-environment/:variableName`],
    ],
    [
      'containers.var.set',
      'low',
      'Set a container variable',
      [`PUT ${CONTAINER}/vars/:key`, `PUT ${CONTAINER}/vars`],
    ],
    [
      'containers.var.delete',
      'low',
      'Delete a container variable',
      [`DELETE ${CONTAINER}/vars/:key`],
    ],
    [
      'containers.public_port.create',
      'medium',
      'Expose a container port publicly',
      [`POST ${CONTAINER}/public-ports`],
    ],
    [
      'containers.public_port.update',
      'medium',
      'Change a public container port',
      [`PATCH ${CONTAINER}/public-ports/:portName`],
    ],
    [
      'containers.public_port.delete',
      'medium',
      'Close a public container port',
      [`DELETE ${CONTAINER}/public-ports/:portName`],
    ],
    [
      'containers.migration_create',
      'medium',
      'Plan a container cross-cell migration',
      [`POST ${TEAM}/containers/:name/migrations`],
    ],
    [
      'containers.migration_rollback',
      'medium',
      'Request rollback of a container migration',
      [`POST ${CONTAINER}/migrations/:migrationId/rollback`],
    ],
  ],
  data: [
    ['d1.database.create', 'low', 'Create a D1 database', [`POST ${CELL}/d1/databases`]],
    ['d1.database.update', 'low', 'Rename a D1 database', [`PATCH ${D1}`]],
    ['d1.database.query', 'high', 'Run SQL against a D1 database', [`POST ${D1}/query`]],
    ['d1.database.import', 'high', 'Import into a D1 database', [`POST ${D1}/import`]],
    [
      'd1.database.import_asset.upload',
      'low',
      'Upload a D1 import file',
      [`POST ${D1}/import-assets`, `POST ${D1}/import-assets/csv`],
    ],
    ['d1.database.migrations.apply', 'medium', 'Apply D1 migrations', [`POST ${D1}/migrations`]],
    ['d1.database.promote', 'high', 'Promote a D1 replica', [`POST ${D1}/promote`]],
    [
      'd1.database.insights_settings.set',
      'low',
      'Change D1 query insights settings',
      [`PUT ${D1}/insights/settings`],
    ],
    ['d1.op.submit', 'high', 'Submit a low-level D1 operation', [`POST ${CELL}/d1-ops`]],
    ['kv.namespace.create', 'low', 'Create a KV namespace', [`POST ${CELL}/kv/namespaces`]],
    [
      'kv.namespace.op.submit',
      'medium',
      'Read or write KV entries',
      [`POST ${CELL}/kv/namespaces/:namespaceId/ops`],
    ],
    ['r2.bucket.create', 'low', 'Create an R2 bucket', [`POST ${CELL}/r2/buckets`]],
    [
      'r2.bucket.op.submit',
      'medium',
      'Read or write R2 objects',
      [`POST ${CELL}/r2/buckets/:bucketName/ops`],
    ],
    [
      'r2.bucket.public_access.set',
      'high',
      'Change R2 bucket public access',
      [`PUT ${CELL}/r2/buckets/:bucketName/public-access`],
    ],
    [
      'r2.bucket.probe',
      'low',
      'Probe an R2 bucket backend',
      [`POST ${CELL}/r2/buckets/:bucketName/probe`],
    ],
    ['r2.backend_test.run', 'low', 'Test an R2 storage backend', [`POST ${CELL}/r2/backend-tests`]],
    ['queues.create', 'low', 'Create a queue', [`POST ${CELL}/queues`]],
    ['queues.update', 'low', 'Change a queue', [`PATCH ${CELL}/queues/:queueId`]],
    [
      'queues.consumer.http.set',
      'medium',
      'Configure a queue HTTP pull consumer',
      [`POST ${CELL}/queues/:queueId/consumer/http`],
    ],
    [
      'queues.message.send',
      'low',
      'Send queue messages',
      [`POST ${CELL}/queues/:queueId/messages`],
    ],
    [
      'queues.message.pull',
      'medium',
      'Pull queue messages',
      [`POST ${CELL}/queues/:queueId/messages/pull`],
    ],
    [
      'queues.message.ack',
      'medium',
      'Acknowledge queue messages',
      [`POST ${CELL}/queues/:queueId/messages/ack`],
    ],
    [
      'hyperdrive.create',
      'medium',
      'Create a Hyperdrive configuration',
      [`POST ${CELL}/hyperdrive`],
    ],
    ['pg.database.create', 'low', 'Create a Postgres database', [`POST ${CELL}/pg`]],
    ['pg.database.update', 'medium', 'Change a Postgres database', [`PATCH ${CELL}/pg/:pgId`]],
    ['vectorize.index.create', 'low', 'Create a vector index', [`POST ${CELL}/vectorize/indexes`]],
    ['k2.stream.create', 'low', 'Create a stream', [`POST ${CELL}/k2/streams`]],
    ['k2.stream.update', 'low', 'Rename a stream', [`PATCH ${CELL}/k2/streams/:streamId`]],
    [
      'k2.subscription.create',
      'low',
      'Create a K2 subscription',
      [`POST ${CELL}/k2/streams/:streamId/subscriptions`],
    ],
    [
      'k2.subscription.delete',
      'medium',
      'Delete a K2 subscription',
      [`DELETE ${CELL}/k2/streams/:streamId/subscriptions/:subscriptionId`],
    ],
    [
      'k2.stream.configure',
      'medium',
      'Change K2 stream retention',
      [`PUT ${CELL}/k2/streams/:streamId/config`],
    ],
    [
      'k2.consume',
      'low',
      'Consume/ack/nack/extend K2 batches',
      [
        `POST ${CELL}/k2/streams/:streamId/subscriptions/:subscriptionId/consume`,
        `POST ${CELL}/k2/streams/:streamId/subscriptions/:subscriptionId/batches/:batchId/ack`,
        `POST ${CELL}/k2/streams/:streamId/subscriptions/:subscriptionId/batches/:batchId/nack`,
        `POST ${CELL}/k2/streams/:streamId/subscriptions/:subscriptionId/batches/:batchId/extend`,
      ],
    ],
    ['cache.purge', 'medium', 'Purge the team cache', [`POST ${TEAM}/cache/purge`]],
    ['analytics.query', 'low', 'Run an analytics query', [`POST ${CELL}/analytics/query`]],
  ],
  domains: [
    [
      'workers.hostname.claim',
      'medium',
      'Add a custom domain to a worker',
      [`POST ${WORKER}/hostnames`],
    ],
    [
      'workers.hostname.verify',
      'low',
      'Verify a worker custom domain',
      [`POST ${WORKER}/hostnames/:hostname/verify`],
    ],
    [
      'workers.hostname.tls_check',
      'low',
      'Check a worker custom domain certificate',
      [`POST ${WORKER}/hostnames/:hostname/tls-check`],
    ],
    [
      'workers.default_hostname.set',
      'medium',
      "Change a worker's default hostname",
      [`PUT ${WORKER}/default-hostname`],
    ],
    [
      'containers.domain.add',
      'medium',
      'Add a custom domain to a container',
      [`POST ${CONTAINER}/domains`],
    ],
    [
      'containers.domain.verify',
      'low',
      'Verify a container custom domain',
      [`POST ${CONTAINER}/domains/:hostname/verify`],
    ],
    [
      'containers.domain.tls_check',
      'low',
      'Check a container custom domain certificate',
      [`POST ${CONTAINER}/domains/:hostname/tls-check`],
    ],
    [
      'r2.bucket.domain.add',
      'medium',
      'Add a custom domain to an R2 bucket',
      [`POST ${CELL}/r2/buckets/:bucketName/domains`],
    ],
    [
      'r2.bucket.domain.verify',
      'low',
      'Verify an R2 bucket custom domain',
      [`POST ${CELL}/r2/buckets/:bucketName/domains/:hostname/verify`],
    ],
    [
      'certificates.import',
      'high',
      'Import certificates from an existing Traefik acme.json',
      ['POST /api/v1/certificates/import'],
    ],
  ],
  teams: [
    ['teams.create', 'low', 'Create a team', ['POST /api/v1/teams']],
    ['teams.update', 'medium', 'Change team settings and quotas', ['PATCH /api/v1/teams/:teamId']],
    [
      'analytics.settings.set',
      'medium',
      'Change traffic analytics settings',
      ['PUT /api/v1/teams/:teamId/analytics/settings'],
    ],
    ['projects.create', 'low', 'Create a project', ['POST /api/v1/teams/:teamId/projects']],
    [
      'projects.update',
      'low',
      'Change a project',
      ['PATCH /api/v1/teams/:teamId/projects/:project'],
    ],
    [
      'projects.delete',
      'medium',
      'Delete a project',
      ['DELETE /api/v1/teams/:teamId/projects/:project'],
    ],
    [
      'projects.environment.create',
      'low',
      'Create a project environment',
      ['POST /api/v1/teams/:teamId/projects/:project/environments'],
    ],
    [
      'projects.environment.update',
      'low',
      'Change a project environment',
      ['PATCH /api/v1/teams/:teamId/projects/:project/environments/:env'],
    ],
    [
      'projects.environment.delete',
      'medium',
      'Delete a project environment',
      ['DELETE /api/v1/teams/:teamId/projects/:project/environments/:env'],
    ],
    [
      'teams.notification_channel.update',
      'low',
      'Change a team notification channel',
      ['PATCH /api/v1/teams/:teamId/notifications/channels/:channelId'],
    ],
    [
      'teams.notification_channel.delete',
      'low',
      'Delete a team notification channel',
      ['DELETE /api/v1/teams/:teamId/notifications/channels/:channelId'],
    ],
    [
      'teams.notification_channel.test',
      'low',
      'Send a test team notification',
      ['POST /api/v1/teams/:teamId/notifications/channels/:channelId/test'],
    ],
  ],
  operations: [
    ['cells.create', 'medium', 'Register a cell', ['POST /api/v1/cells']],
    ['cells.endpoint.set', 'medium', "Set a cell's endpoint", [`PUT ${CELL}/endpoint`]],
    ['cells.endpoint.delete', 'medium', "Remove a cell's endpoint", [`DELETE ${CELL}/endpoint`]],
    ['cells.status.set', 'medium', "Change a cell's status", [`PUT ${CELL}/status`]],
    ['cells.publish', 'medium', 'Publish desired state to a cell', [`POST ${CELL}/publish`]],
    ['cells.op.submit', 'medium', 'Submit a cell operation', [`POST ${CELL}/cell-ops`]],
    ['backups.create', 'low', 'Start a backup', ['POST /api/v1/backups']],
    [
      'system.settings.update',
      'critical',
      'Change system settings',
      ['PUT /api/v1/system/settings'],
    ],
    ['backups.settings.set', 'medium', 'Change backup settings', ['PUT /api/v1/backups/settings']],
    [
      'backups.volume.run',
      'low',
      'Back up a volume now',
      ['POST /api/v1/backups/volumes/:volumeId/run'],
    ],
    [
      'backups.volume_restore.prepare',
      'high',
      'Prepare a staged volume restore',
      ['POST /api/v1/backups/volumes/:volumeId/backups/:backupId/restore'],
    ],
    [
      'backups.volume_restore.apply',
      'critical',
      'Apply a staged volume restore',
      ['POST /api/v1/backups/volumes/:volumeId/restores/:restoreId/apply'],
    ],
    [
      'backups.volume.protect',
      'medium',
      'Protect or unprotect a volume backup from retention',
      ['PUT /api/v1/backups/volumes/:volumeId/backups/:backupId/protection'],
    ],
    [
      'backups.volume_policy.set',
      'medium',
      'Set a volume backup policy',
      ['PUT /api/v1/backups/volumes/policies'],
    ],
    [
      'backups.volume_policy.delete',
      'medium',
      'Delete a volume backup policy',
      ['DELETE /api/v1/backups/volumes/policies'],
    ],
    [
      'notifications.channel.test',
      'low',
      'Send a test installation notification',
      ['POST /api/v1/notifications/channels/:channelId/test'],
    ],
    ['maintenance.prune', 'medium', 'Prune retained data now', ['POST /api/v1/maintenance/prune']],
    [
      'metrics.alert_rule.create',
      'low',
      'Create a metric alert rule',
      ['POST /api/v1/metrics/alert-rules'],
    ],
    [
      'metrics.alert_rule.update',
      'low',
      'Change or disable a metric alert rule',
      ['PATCH /api/v1/metrics/alert-rules/:ruleId'],
    ],
    [
      'metrics.alert_rule.delete',
      'low',
      'Delete a metric alert rule',
      ['DELETE /api/v1/metrics/alert-rules/:ruleId'],
    ],
  ],
}

/** Always protected: policy changes, second-factor changes, recovery codes
 * and member second-factor reset. */
const ALWAYS_PROTECTED: ReadonlySet<string> = new Set(ENTRIES.auth.map(([id]) => id))

export const STEP_UP_ACTIONS: readonly StepUpAction[] = (
  Object.entries(ENTRIES) as [StepUpCategory, readonly StepUpCatalogEntry[]][]
).flatMap(([category, entries]) =>
  entries.map(([id, risk, label, routes]) => ({
    id,
    category,
    label,
    risk,
    recommended: RECOMMENDED_CATEGORIES.has(category) ? ('grace' as const) : ('off' as const),
    alwaysProtected: ALWAYS_PROTECTED.has(id),
    mutation: category !== 'sensitive_reads',
    routes,
  }))
)

const BY_ID = new Map(STEP_UP_ACTIONS.map((action) => [action.id, action]))
const BY_ROUTE = new Map(
  STEP_UP_ACTIONS.flatMap((action) => action.routes.map((route) => [route, action] as const))
)

export function stepUpAction(id: string): StepUpAction | undefined {
  return BY_ID.get(id)
}

/** The action bound to `METHOD /template`, or undefined for unbound reads.
 * HEAD is served by GET handlers and resolves like GET. */
export function stepUpActionForRoute(method: string, template: string): StepUpAction | undefined {
  const verb = method.toUpperCase() === 'HEAD' ? 'GET' : method.toUpperCase()
  return BY_ROUTE.get(`${verb} ${template}`)
}

/** The action of the route Hono dispatched this request to: the first
 * method-specific matched route (middleware registered for ALL methods is
 * skipped), exactly as `routeShape` in `admin/apiKeys.ts`. */
export function stepUpActionOf(c: Context): StepUpAction | undefined {
  const route = matchedRoutes(c).find((r) => r.method !== 'ALL')
  return route ? stepUpActionForRoute(c.req.method, route.path) : undefined
}
