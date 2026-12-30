/**
 * Mutating routes the step-up catalog exempts, each with its reason.
 * Split from catalog.ts (which re-exports it) to keep that file in budget;
 * coverage is still enforced by `stepUp.unit.test.ts`.
 */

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
    route: 'POST /api/v1/auth/passkey/options',
    reason:
      'Unauthenticated: issues a usernameless WebAuthn challenge for passwordless sign-in. It grants nothing; the sign-in that answers it is checked on its own.',
  },
  {
    route: 'POST /api/v1/auth/passkey/sign-in',
    reason:
      'Establishes a session from a user-verified passkey assertion before any principal exists; the assertion is itself the strongest factor a step-up would ask for, and the session it opens starts with a fresh step-up time like a verified two-step sign-in.',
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
