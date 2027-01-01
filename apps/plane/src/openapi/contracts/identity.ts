import { createApiKeyInput, patchApiKeyInput } from '../../admin/apiKeys.js'
import { auditEventsQuery, reportAuditEventInput } from '../../admin/audit.js'
import { signInInput } from '../../admin/authSessions.js'
import { passkeySignInInput, passkeySignInOptionsInput } from '../../admin/passkeySignIn.js'
import {
  cliAuthApproveInput,
  cliAuthExchangeInput,
  cliAuthRegisterInput,
} from '../../admin/cliAuth.js'
import {
  acceptInviteAsUserInput,
  acceptInviteInput,
  createInviteInput,
  inspectInviteInput,
} from '../../admin/invites.js'
import { createMemberApiKeyInput, memberApiKeyPolicyInput } from '../../admin/memberApiKeys.js'
import {
  passkeyRegisterInput,
  passkeyRegistrationOptionsInput,
  passkeyRenameInput,
  secondFactorInput,
  totpConfirmInput,
  totpEnrollInput,
  verifyInput,
  verifyOptionsInput,
} from '../../admin/mfa.js'
import { teamRoleSchema } from '../../teamRoles.js'
import {
  completePasswordResetInput,
  requestPasswordResetInput,
} from '../../admin/passwordResets.js'
import { completeSetupInput, verifySetupInput } from '../../admin/setup.js'
import {
  changePasswordInput,
  createUserInput,
  renameUserInput,
  updateProfileInput,
  updateUserInput,
} from '../../admin/users.js'
import { STEP_UP_CATEGORIES } from '../../stepUp/catalog.js'
import { stepUpPolicyUpdateInput } from '../../stepUp/policy.js'
import { AuditEvent } from '../resourceSchemas.js'
import {
  ApiKey,
  ConsoleSession,
  FactorRemoved,
  Identity,
  Invite,
  MemberApiKey,
  MemberApiKeyPolicy,
  Passkey,
  SecondFactorMethods,
  SessionPrincipal,
  StepUpAction,
  StepUpPolicy,
  Team,
  User,
} from '../schemas.js'
import { timestamp } from '../schemaSupport.js'
import { OperationContract } from './shared.js'
import { z } from 'zod'

export const identityContracts: Record<string, OperationContract> = {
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
  'POST /api/v1/auth/passkey/options': {
    summary: 'Start a passwordless passkey sign-in',
    description:
      'Unauthenticated; the same Authorization rule as `POST /api/v1/auth/sign-in` (403 ' +
      'OF_SIGN_IN_AUTHORIZATION_REFUSED). Returns WebAuthn request options for a ' +
      'discoverable passkey: no `allowCredentials`, user verification required, a single-use ' +
      'challenge valid for 5 minutes and bound to `pendingId`, which only the caller holds ' +
      '(the console keeps it in an HttpOnly cookie). Only a hash of `pendingId` is stored. ' +
      'Limited per client address (429 OF_SIGN_IN_RATE_LIMITED). 409 OF_PASSKEYS_UNAVAILABLE ' +
      'when CONSOLE_PUBLIC_ORIGIN is not configured.',
    body: passkeySignInOptionsInput,
    public: true,
    response: z.looseObject({
      options: z.looseObject({}).describe('PublicKeyCredentialRequestOptionsJSON'),
      pendingId: z
        .string()
        .describe('`ofpp_` + 64 hex characters; send it back with the assertion.'),
      expiresAt: timestamp,
    }),
  },
  'POST /api/v1/auth/passkey/sign-in': {
    summary: 'Sign in with a passkey alone',
    description:
      'Unauthenticated. Answers the challenge of `POST /api/v1/auth/passkey/options` with an ' +
      'assertion from a discoverable passkey. The passkey is found by its credential id; the ' +
      'user handle must be the one it was registered with, the signature must verify against ' +
      'the configured origin and RP ID with user verification, and the signature counter must ' +
      'rise (or stay zero). The user must exist, be enabled and still hold a credential a ' +
      'session can be bound to. The challenge is spent on the first attempt (401 ' +
      'OF_PASSKEY_SIGN_IN_EXPIRED for a used, expired or foreign one); any other failure is ' +
      '401 OF_PASSKEY_SIGN_IN_FAILED without saying why. Failures count against the same ' +
      'limits and lockout as password sign-in and the second-factor attempt buckets (429 ' +
      'OF_SIGN_IN_RATE_LIMITED). On success the session is verified (aal 2, fresh step-up ' +
      'time), exactly as after password + second factor; the response has the shape of ' +
      '`POST /api/v1/auth/sign-in`. Audited as `auth.sign_in` / `auth.sign_in_failed` with ' +
      '`method: "passkey"`.',
    body: passkeySignInInput,
    status: 201,
    public: true,
    response: z.looseObject({
      token: z.string(),
      principal: SessionPrincipal,
      session: ConsoleSession,
      secondFactorRequired: z.literal(false),
      secondFactorMethods: SecondFactorMethods,
      passwordSetupRequired: z.boolean(),
      enrollmentRequired: z.literal(false),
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
      availableScopes: z.array(z.string()),
    }),
  },
  'POST /api/v1/auth/member-api-keys': {
    summary: 'Create a member API key',
    description:
      'The plaintext `ofp_` token is returned once, by this call only. Members with a second factor need an aal-2 session (and step-up when policy requires it); members without a factor must re-enter their password. `scopes` accepts `*` (default) or the member-usable scopes; any other scope is rejected with 400 `OF_MEMBER_API_KEY_SCOPE_UNSUPPORTED` naming the rejected values.',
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
      'Owner or admin only; inviting an admin needs an owner (403 OF_USERS_OWNER_REQUIRED). A member invitation may name one team (`teamRole` viewer, deployer or owner, default viewer); an admin invitation cannot (admins reach every team). An email that already has a user is refused (409 OF_USER_EMAIL_TAKEN) unless the invitation adds a team grant to that member user. Returns the single-use `ofi_` token and link once; the link expires after seven days. With SMTP and CONSOLE_PUBLIC_ORIGIN configured the link is also emailed (`emailSent`). Audited as `invite.create`.',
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
      teamRole: teamRoleSchema.nullable(),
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
      "Console session of a member user whose email is the invitation's (403 OF_INVITE_EMAIL_MISMATCH otherwise). Adds the invitation's team grant; an existing grant is never lowered. An invitation that grants nothing to the caller is refused (409 OF_INVITE_NOTHING_TO_ADD). Audited as `invite.accept`.",
    body: acceptInviteAsUserInput,
    response: z.looseObject({ teamId: z.string(), teamRole: teamRoleSchema }),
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
      'Unauthenticated. `required` is true while a setup token (OF_SETUP_TOKEN) is configured, no console password (CONSOLE_AUTH_PASSWORD) is, setup has never completed and no owner or admin has a password. The console sends every page to `/setup` while it is. `emailDelivery` is true when SMTP and CONSOLE_PUBLIC_ORIGIN are configured, so `POST /api/v1/auth/password-reset` can email a link; without it a user asks an owner or admin for one.',
    public: true,
    response: z.looseObject({ required: z.boolean(), emailDelivery: z.boolean() }),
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
}
