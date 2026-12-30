# Management API authorization inventory

This document lists every principal that can call the plane, what decides its
access, and which tests pin those decisions. The negative matrix lives in
[`apps/plane/src/authz.e2e.test.ts`](../../apps/plane/src/authz.e2e.test.ts);
it must fail if any boundary below is widened.

## Principals

| Principal        | Credential                                                                                                                        | Decided in                                                                       | Reach                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Master operator  | `PLANE_ADMIN_TOKEN` (Bearer)                                                                                                      | `admin/index.ts` (constant-time compare)                                         | Everything under `/api/v1`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Scoped API key   | `ofk_` + 48 hex                                                                                                                   | `authorizeApiKey` in `admin/apiKeys.ts`                                          | Routes whose **template** names an API-key resource (or a documented explicit mapping), at `read` (GET/HEAD) or `write` (other methods). `*` covers every resource route but never a master-only one.                                                                                                                                                                                                                                                                                                   |
| Extension        | `ofk_` + 48 hex bound to one id in `plane_api_keys.extension_id`                                                                  | `authenticateExtension` in `admin/extensions.ts`; `authorizeApiKey` on `/api/v1` | `/api/internal/extensions/register`, `/api/internal/extensions/heartbeat`, `/api/internal/extensions/features` and `/api/internal/extensions/config` for exactly the bound extension id; ordinary `/api/v1` access uses the unchanged operator-key resource-scope matrix. Master-only and credential-issuing routes stay closed even with `*`; minting, revocation and inventory are master-only. Audit uses actor kind `extension` and the extension id.                                               |
| MCP OAuth client | OAuth access token → delegated master token, operator API key, member credential or worker token                                  | `mcp/`                                                                           | The same model as the delegated credential; `execute` replays requests through the admin app with it. Member API keys are not accepted as delegated MCP credentials. A delegated member `ofm_` bearer keeps that credential's step-up enforcement.                                                                                                                                                                                                                                                      |
| Team member      | `ofm_` + 64 hex (Bearer, or Basic `login:token` from a console in deprecated legacy mode)                                         | `authorizeMember` in `admin/members.ts`                                          | Identity routes; team project routes (any grant reads, deploy-capable roles write); per-worker read routes (`metrics`, `usage/series`, `deployment-state`, `limits`, single-worker `logs`) and deploy-capable actions (`deploy-source`, `cron/run`, `versions/:v/source`), all checked against a `plane_team_members` row for the worker's team. Basic auth on non-GET also requires `x-openflare-console-request: 1`. Refused once the member holds a second factor ([Second factor](#second-factor)). |
| Console session  | `ofs_` + 64 hex, sent by the console server as `Authorization: Session <token>` (the browser holds it only in an HttpOnly cookie) | `resolveSession` in `admin/authSessions.ts`                                      | The signed-in principal: an `admin` session is the master operator; a member session is exactly that member (same allow-list as `ofm_`). Every non-GET also requires `x-openflare-console-request: 1`. See [Console sessions](#console-sessions).                                                                                                                                                                                                                                                       |
| Member API key   | `ofp_` + 48 hex                                                                                                                   | `authorizeMemberApiKey` in `admin/memberApiKeys.ts`                              | Personal member automation: first the exact member allow-list/current role check, then the key's optional team subset, then the `ofk_` resource-scope vocabulary. Never reaches `/api/v1/auth/*`, credential-issuing or master-only routes. It inherits the owner role's deploy-capable surface, but team-owner membership and team-policy governance is outside every member-key scope, including `*`. Membership, role, revocation, expiry and policy are re-read on every request.                   |
| Worker token     | `ofw_` + 64 hex                                                                                                                   | `authorizeWorkerToken` in `admin/workerTokens.ts`                                | Exactly one worker: `logs:read` (the per-worker `.../workers/{name}/logs` route, the cell logs route narrowed by a single own `workerId`, and the observability log reads), `metrics:read`, `code:deploy` (`deploy-source`, `deployment-state`). Paths are compared against the token's own cell/team/name. Issued, listed and revoked only with the master token; expiry is capped at 90 days.                                                                                                         |
| Cell (runtime)   | Per-cell token (`plane_cell_tokens`)                                                                                              | `routes.ts` internal routes                                                      | `/api/internal/clusters/:clusterId/...` for the cell in the URL only.                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Git runner       | `PLANE_GIT_RUNNER_TOKEN` (must differ from the admin token; deprecated admin fallback when unset, removal v0.22.0)                | `gitRunnerAuth.ts`                                                               | Runner lease/heartbeat/complete endpoints for git build jobs.                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Build runner     | `PLANE_BUILD_RUNNER_TOKEN` (must differ from both the admin and git-runner tokens; there is no admin fallback)                    | `buildRunnerAuth.ts`                                                             | Claim, heartbeat, state, context, stage-log, completion, lease-release and terminal-failure endpoints under `/api/internal/image-builds`.                                                                                                                                                                                                                                                                                                                                                               |
| Registry shim    | Bearer token derived as an HMAC from the shared build-registry credential secret (the raw secret is never transmitted)            | `internal/buildRegistryRevisionRoutes.ts`                                        | Exactly `GET /api/internal/build-registry/credential-revisions/:teamId`, returning the team's current hidden-credential revision. No management principal is accepted, and the response carries no password or ciphertext.                                                                                                                                                                                                                                                                              |

## Team roles and ownership

`plane_team_members.role` is one of `viewer`, `deployer` or `owner`. These
are **team roles**, orthogonal to the console-user platform roles
`owner`/`admin`/`member`: an instance owner or admin session is the master
principal and reaches every team, while an instance member has only the team
grants it holds. A team `owner` is still a member principal. The role never
crosses a team boundary, never manages member accounts, console users,
credentials or platform settings, and never becomes an instance owner/admin.

| Capability                                                                  | team `viewer` | team `deployer` | team `owner` | instance owner/admin |
| --------------------------------------------------------------------------- | ------------- | --------------- | ------------ | -------------------- |
| Read team workers, deployments, metrics, projects and other member reads    | yes           | yes             | yes          | yes, every team      |
| Deploy and write ordinary team resources                                    | no            | yes             | yes          | yes, every team      |
| List, grant, change or remove memberships in the same team                  | no            | no              | yes          | yes, every team      |
| Transfer team ownership (add another owner, then demote/remove oneself)     | no            | no              | yes          | yes, every team      |
| Change the team's member container-deploy policy                            | no            | no              | yes          | yes, every team      |
| Change team feature overrides inside the instance ceiling                   | no            | no              | yes          | yes, every team      |
| Create/rotate/revoke member accounts, manage users/invites, quotas or plans | no            | no              | no           | yes                  |
| Create or delete teams                                                      | no            | no              | no           | yes                  |

Authorization uses the helpers in `apps/plane/src/teamRoles.ts`: an owner
inherits every deployer capability (`canDeployWithTeamRole`), while
membership and team-policy governance checks `canManageTeamWithRole`. The
grant mutation re-proves the caller's owner role inside its transaction after
taking the team row lock, so a concurrent revocation cannot use a stale
admission snapshot. `PUT`/`DELETE /api/v1/teams/{teamId}/members/{login}`
stay closed to operator API keys through the master-only `members` segment.
Member API keys (`ofp_`) may use the owner's inherited deploy-capable surface
inside their team/scope subset, but no member-key scope — including `*` —
admits membership reads/changes, the team-policy patch or team feature-override
writes; those governance actions need the member credential or console session.

A team may validly have zero, one or several owners. Upgrade intentionally
creates no owner rows: older schemas record no trustworthy team creator, so
inferring one could hand team control to the wrong account. Existing teams
therefore converge automatically to the documented zero-owner state with all
existing viewer/deployer grants unchanged; no operator migration step or
manual SQL is needed. An instance owner/admin assigns the first owner through
the normal member grant API, creates a member with the owner role, or issues
a team invitation with `teamRole: "owner"`.

Ownership transfer is explicit: a team owner first grants `owner` to another
active member, then may demote or remove itself. A team owner cannot demote
or remove the team's last owner (`409 OF_TEAM_LAST_OWNER`), which prevents an
unintentional ownerless team during self-service transfer. An instance
owner/admin may still remove or demote the last owner because zero owners is
a valid documented state. Role grants and removals are audited as
`team.member.grant` / `team.member.revoke` with the new and previous roles in
sanitized details, and are the step-up actions `teams.member.grant` (high
risk, Recommended `grace`) and `teams.member.revoke` (medium risk,
Recommended `grace`). Team policy changes use `teams.update`.

Pinned by `teamOwner.e2e.test.ts` (the matrix above, viewer/deployer denial,
member-key exclusion, transfer/last-owner rules, audit details, first-owner
invitation and upgrade convergence), `teamRoles.unit.test.ts`, the negative
matrix in `authz.e2e.test.ts`, and the typed-operation schema tests.

## Console sessions

Browsers sign in to the console instead of sending a reusable credential on
every request. The console server relays `{login, password}` and the browser's
address to `POST /api/v1/auth/sign-in`, the one management route that needs no
credential header (the password is the credential). The plane checks it (`admin` with
`CONSOLE_AUTH_PASSWORD`, compared in constant time, or a member's `ofm_`
credential), then returns a random `ofs_` token once and stores only its
SHA-256 in `plane_console_sessions`.

- A session resolves to its principal on every request. Each row stores the
  fingerprint of the credential that opened it (`credential_fingerprint`: the
  member's credential hash, or an HMAC of `CONSOLE_AUTH_PASSWORD` keyed by
  the admin token), and the session is valid only while that still matches.
  Revoking or rotating a member credential, or changing the console password
  or admin token, therefore ends the affected sessions, including one whose
  sign-in raced the rotation; signing out or revoking a session takes effect
  on the next request. Expired (7 days), idle (12 hours) and revoked sessions get
  `401 OF_SESSION_INVALID`.
- `ofs_` tokens are only accepted under the `Session` scheme, never as a
  Bearer credential. Session management
  (`/api/v1/auth/session`, `/auth/sessions`, `/auth/sessions/:id`,
  `/auth/sessions/revoke-others`, `/auth/sign-out`) only acts on the calling
  principal's own sessions; another principal's session id is a 404. These,
  `/auth/verify`, `/auth/verify/options` and the caller's own second-factor
  routes (`/auth/mfa`, `/auth/mfa/totp`, `/auth/mfa/totp/confirm`,
  `/auth/mfa/passkeys`, `/auth/mfa/passkeys/options`,
  `/auth/mfa/passkeys/:id`, `/auth/mfa/recovery-codes`) are
  the only `/api/v1/auth/` routes on a member's allow-list.
- Sign-in refuses any `Authorization` header except the master bearer the
  console uses to relay the client address (`403
OF_SIGN_IN_AUTHORIZATION_REFUSED`), so a session or member credential can
  never be exchanged for a new token. The console recognises its own
  sign-in/sign-out paths after percent-decoding, so an encoded spelling still
  gets the cookie handling instead of being proxied.
- A session's `aal` (authentication assurance level) is `1` for password
  sign-in and `2` once a second factor was verified. See
  [Second factor](#second-factor).
- Failed sign-ins are limited per (login, client address) and per client
  address, IPv6 grouped by /64 (five failures in five minutes, then a lockout
  from one minute doubling to one hour), and per login across all addresses
  (50 failures in an hour, then 15 minutes doubling to one hour). Locked keys
  and keys with strikes are never evicted from the in-memory table. The
  relayed `x-openflare-client-ip` is honoured only with the master token; the
  console strips any browser-supplied copy.
- Audit events: `auth.sign_in`, `auth.sign_in_failed` (login and address,
  never the password), `auth.sign_out`, `auth.session.revoked`.

Pinned by `authSessions.e2e.test.ts` (admin session = master, member session
= member permissions, expiry, idle expiry, revocation, credential
fingerprints, CSRF, sign-in Authorization refusal, rate limits) and
the console's `e2e.backend.test.ts`.

### Second factor

A principal (the admin or a member) may enroll one TOTP authenticator app
(RFC 6238: SHA-1, 6 digits, 30-second steps, one step of drift either way)
and up to 20 passkeys (WebAuthn), in any combination. "Has a second factor"
means a confirmed TOTP factor or at least one passkey; it is one check
(`hasSecondFactor` / `secondFactorExistsSql` in `mfa/store.ts`), so every
rule below applies the same to a principal whose only factor is a passkey.
Recovery codes (10) are issued with the first factor of either kind, and only
while the principal has no unused ones.

- Enrollment runs in a console session only (`403 OF_CONSOLE_SESSION_REQUIRED`
  for Bearer callers) and needs the current password in the body
  (`POST /api/v1/auth/mfa/totp {password}`; for a member, its `ofm_`
  credential). A wrong one is `401 OF_REAUTH_FAILED`, audited as
  `auth.reauth.failed`, and counts against the attempt limits below. The
  start returns the secret and an `otpauth://` URI once, pending for 10
  minutes; `POST /api/v1/auth/mfa/totp/confirm {code}` confirms it, issues 10
  recovery codes (returned once), revokes the calling session and returns a
  new `ofs_` token for an `aal=2` session with the same absolute expiry (the
  console swaps its cookie and never shows the token), and emits
  `auth.mfa.enrolled`. A confirmed factor is never replaced: remove it first
  (`409 OF_MFA_ALREADY_ENROLLED`).
- **Passkeys.** The relying party is `CONSOLE_PUBLIC_ORIGIN` (plane
  environment): its host is the RP ID and it is the only accepted origin,
  checked by `@simplewebauthn/server` (pinned) on every response together
  with the RP ID hash, the challenge and the signature. It must be a bare
  `https://` origin with a DNS name, or `http://localhost` / `*.localhost`;
  unset, every passkey route answers `409 OF_PASSKEYS_UNAVAILABLE` and
  `GET /api/v1/auth/mfa` says why (fail closed); set but invalid, the plane
  does not start. Registration (`POST /api/v1/auth/mfa/passkeys/options
{password}` then `POST /api/v1/auth/mfa/passkeys {nickname, response}`)
  re-proves the password exactly like TOTP enrollment (same attempt buckets,
  `auth.reauth.failed`), requires user verification, accepts attestation
  `none` and algorithms EdDSA, ES256 and RS256, excludes credentials already
  registered, and on success rotates the session to `aal=2` like TOTP
  confirm and emits `auth.mfa.enrolled`. `plane_mfa_passkeys` keeps the
  credential ID, COSE public key, signature counter, transports and backup
  flags; nothing secret. The WebAuthn user handle is an HMAC of the
  principal under the secrets key, so it reveals no login.
- **Challenges** (`plane_mfa_challenges`) are random, stored server-side,
  bound to the session that asked and to a purpose (`register`, `sign_in`,
  `step_up`), valid for 5 minutes, and at most one per (session, purpose).
  A response's challenge is deleted before the response is evaluated, so it
  is used once even when the response fails; an unknown, expired or
  foreign-session challenge fails. Expired rows are swept by retention; a
  factor reset deletes the principal's challenges.
- **Assertions** require user verification and a credential registered to
  the same principal; a returned user handle must match the principal's.
  The new signature counter is written only if it is still above the stored
  one (one atomic update), so of two concurrent uses of one assertion only
  one can win. A counter at or below the stored value is refused as a
  possible clone (`sign_count_regression`), except when both are zero, as
  authenticators that do not count (synced passkeys) report. Assertions go
  through the same attempt buckets as codes.
- The secret is sealed with `PLANE_SECRETS_KEY` in `plane_mfa_totp`, which
  also keeps `last_step`: a code for a step at or before it is refused, so a
  code works once. `plane_mfa_recovery_codes` holds only an HMAC of each
  recovery code (keyed by the secrets key and bound to the principal); a
  recovery code works once.
- **Pending sessions.** Sign-in always opens an `aal=1` session and reports
  `secondFactorRequired`. While the principal holds a confirmed factor, that
  session is pending: `resolveSession` lets it reach only
  `GET /api/v1/auth/session`, `POST /api/v1/auth/verify/options`,
  `POST /api/v1/auth/verify` and `POST /api/v1/auth/sign-out`; every other
  route answers
  `403 OF_SECOND_FACTOR_REQUIRED` before any permission is checked.
- `POST /api/v1/auth/verify` with `{method: "totp" | "recovery", code}` or
  `{method: "passkey", response}` (a challenge from
  `POST /api/v1/auth/verify/options {purpose: "sign_in"}`) revokes the
  pending session and returns a new `ofs_` token for an `aal=2` session with
  the same absolute expiry, so a token seen before verification is
  worthless. A session that is not pending gets
  `409 OF_SECOND_FACTOR_NOT_PENDING`; a wrong code `401
OF_SECOND_FACTOR_INVALID`.
- **Passwordless sign-in.** `POST /api/v1/auth/passkey/options` and
  `POST /api/v1/auth/passkey/sign-in` sign in with a discoverable passkey
  alone. Like `POST /api/v1/auth/sign-in` they need no credential header and
  refuse any but the master bearer the console relays the browser address
  with. Options carry no `allowCredentials` and a random challenge stored in
  `plane_passkey_sign_in_challenges` for 5 minutes, bound to a pending id
  (`ofpp_` + 32 random bytes) that only the caller gets; only its SHA-256 is
  stored, and the console keeps the id in an HttpOnly, SameSite=Strict
  cookie, never in the page. Issuing options is capped per client address
  (30 a minute) and by the number of live challenges. The sign-in deletes
  the challenge (matching both challenge and pending id) before anything
  else is checked, so it is used once whatever the outcome. The passkey is
  looked up by credential ID; its user must exist with the same principal
  kind and be enabled, the returned user handle is required and must equal
  the principal's HMAC handle, and the assertion goes through the same
  checks as a second-factor assertion (origin and RP ID from
  `CONSOLE_PUBLIC_ORIGIN`, user verification, atomic counter update with
  `sign_count_regression`). The session is bound to the principal's normal
  credential fingerprint (member credential hash, user session epoch, or for
  the legacy `admin` the console password), so it ends on the same rotations
  as any other; an owner/admin user without a usable credential is refused.
  Success opens an `aal=2` session with a fresh step-up time, exactly what
  password plus second factor ends with, since a user-verified passkey is
  possession plus a local PIN or biometric. Failures share the password
  sign-in limiters (per address, per login and address, per login
  everywhere: a lock earned on one path holds on the other) and, once the
  principal is known, the persistent second-factor attempt buckets below.
  Someone who has learnt a credential ID can therefore spend that login's
  sign-in budget, as anyone who knows a login can on the password path.
  Every outcome is audited (`auth.sign_in` / `auth.sign_in_failed` with
  `method: "passkey"` and a reason; failures are budgeted like password
  failures); the answer to the client is a uniform
  `401 OF_PASSKEY_SIGN_IN_FAILED` (or `OF_PASSKEY_SIGN_IN_EXPIRED` for a
  spent challenge). Passkeys created with `residentKey: "preferred"` on an
  authenticator that stores no discoverable credential cannot be offered by
  the browser; those principals keep the password plus second-factor path.
- **Attempt limits.** Code checks (verify, confirm, remove, regenerate) and
  the enrollment password check share limits kept in Postgres
  (`plane_mfa_attempts`), so they hold across concurrent requests, restarts
  and plane instances. Each attempt is counted by one atomic upsert _before_
  it is evaluated; a locked or full bucket refuses it with `429
OF_SECOND_FACTOR_RATE_LIMITED` and `Retry-After`. Buckets: per (principal,
  client address the session signed in from, IPv6 grouped by /64), five
  attempts in five minutes, then a lockout from one minute doubling to one
  hour (a session with no recorded address gets a bucket of its own); and
  per principal across all addresses, 50 in an hour, then 15 minutes
  doubling to one day. Failures at one address do not lock out another. The
  account-wide ceiling does: someone holding only the password can, from
  many addresses, lock the owner out everywhere. Each time it locks, the
  plane records `auth.second_factor.locked` and sends the
  `auth.second_factor.locked` notification (once per lock); the owner should
  rotate the password. The account-wide strikes survive window resets and
  are cleared only by a successful second-factor check or a reset of the
  principal's factor (member reset, break-glass, or removal). A right code
  also clears the address bucket.
- The address is the one the session signed in from: the browser address
  the console relays, read from the last `X-Forwarded-For` hop only when
  `CONSOLE_TRUST_PROXY=true` (and, for direct calls to the plane, the first
  hop only when `PLANE_TRUST_PROXY=1` or `PLANE_MCP_TRUST_PROXY=1`). Like sign-in throttling, the
  per-address buckets are only as good as that address: enable these
  settings only behind a proxy that overwrites `X-Forwarded-For`, or a
  client can pick a fresh address per attempt and be bounded by the
  account-wide ceiling alone.
- Removing a factor (`DELETE /api/v1/auth/mfa/totp`,
  `DELETE /api/v1/auth/mfa/passkeys/:id`) and regenerating recovery codes
  (`POST /api/v1/auth/mfa/recovery-codes`) need a proof in the body (a
  current TOTP code, a recovery code, or a passkey assertion for a
  `step_up` challenge), on top of the step-up policy. Removals lock the
  principal's factors and decide "last factor" in one transaction. Removing
  the last factor also deletes the recovery codes and revokes every other
  session of the principal and, for a member, its `ofm_`-derived MCP grants,
  in the same transaction, so a pending session is never left behind to
  become a full one once the factor is gone; removing one of several does
  none of that. The response reports `lastFactor` and `sessionsRevoked`.
  Renaming a passkey (`PATCH /api/v1/auth/mfa/passkeys/:id {nickname}`) needs
  no proof beyond the step-up policy.
- `DELETE /api/v1/members/:login/mfa` is master-only: it clears the member's
  factors (app, passkeys, recovery codes, pending challenges) and revokes
  every session of that member. The
  admin's own factor is cleared only by the break-glass command inside the
  plane container ([operations](../operations.md#admin-second-factor-break-glass)).
- **Legacy Basic auth** is refused for any principal holding a factor, since
  a browser prompt cannot carry it (`401 OF_BASIC_AUTH_DISABLED`): a member's
  Basic credential is refused directly, and requests the console forwards
  with the admin token for a Basic-authenticated browser carry
  `x-openflare-legacy-basic: admin`, which the plane refuses once the admin
  has a factor. The console checks this before serving any page. Because this
  gate compares the password in the console process, failed guesses never
  reach the plane's sign-in limiter: the console counts them per client
  address (IPv6 grouped by /64), answers 429 with `Retry-After` from five
  failures in five minutes (one minute, doubling to an hour), refuses even the
  right password while locked, and reports each counted failure (up to 300
  per minute) as `console.login.failed` through `POST /api/v1/audit-events`.
- **Unauthenticated ingress limits.** Git provider webhook deliveries, CLI
  login registration and the CLI login exchange are charged before any secret
  resolution, body buffering or transaction, against a per-client key (IPv6
  grouped by /64) and a process-wide key. Over either bound the answer is 429
  (`OF_WEBHOOK_RATE_LIMITED`, `OF_CLI_AUTH_RATE_LIMITED`) with `Retry-After`,
  so a flood of invalid-signature multi-MiB deliveries cannot saturate the
  pool, memory or database lookups. All limiters are in-memory and per
  process; a restart forgets them. Behind a reverse proxy, set
  `PLANE_TRUST_PROXY=1` so the per-client key is the real address.
- **CLI login binding.** A browser approval names a pending request the CLI
  registered before it opened the page (`POST /api/v1/cli-auth/requests`).
  The page displays the stored loopback port and key label, and
  `POST /api/v1/cli-auth/requests/{id}/approve` issues a code only for that
  stored challenge and label, so an unknown, expired or already-approved id
  cannot be approved. The older URL-only approve endpoint is deprecated and
  remains only for CLI releases that do not register yet.
- **Member credentials.** Once a member holds a confirmed second factor
  (`hasSecondFactor` in `mfa/store.ts`, the one check later factor kinds plug
  into), its `ofm_` credential only signs in to the console, where the
  session then asks for the factor. Everywhere else it is refused with
  `403 OF_MEMBER_CREDENTIAL_REQUIRES_SESSION` and audited as
  `auth.member_credential.refused` (actor the member, `details.reason`
  `second_factor_enrolled`, never the credential):
  - as a Bearer token on `/api/v1/*` (`authorizeMember`), including the
    console's Bearer passthrough, which forwards the header to the plane;
  - on the MCP `/oauth/authorize` consent form (an HTML page with the same
    message, `details.route` `/oauth/authorize`).

  Confirming a member's factor revokes, in the same transaction, every MCP
  OAuth token and unredeemed authorization code that delegates the member's
  credential (`details.mcpGrantsRevoked` on `auth.mfa.enrolled`), and the MCP
  liveness check refuses such grants while the factor exists. Removing the
  factor, by the member (`DELETE /api/v1/auth/mfa/totp`) or by the master
  (`DELETE /api/v1/members/:login/mfa`), makes the credential usable again and
  revokes those grants once more in the same transaction
  (`details.mcpGrantsRevoked` on `auth.mfa.removed` and `auth.mfa.reset`), so
  a grant that raced enrollment cannot come back; revoked grants stay
  revoked. Members without a factor are unaffected. Automation for such a
  member uses a member API key (`ofp_`) created from the member's verified
  console session. It is constrained to the member's current teams and roles
  and can be narrowed further by team and resource scope.

  Places that verify an `ofm_` credential: the console sign-in password step
  (`verifyCredentials`, kept); the enrollment re-authentication (a console
  session only); Bearer and legacy Basic in `authorizeMember` (refused with a
  factor); MCP `/oauth/authorize` (refused) and the in-process replay of an
  MCP grant (revoked at enrollment, and refused by `authorizeMember` anyway).
  The CLI browser login never takes an `ofm_` (master-only approval, issues an
  `ofk_`). The audit middleware's actor attribution and the deploy-time
  credential re-check in `workers.ts` read the credential hash but authorize
  nothing on their own.

- **Not covered by the second factor.** The admin Bearer token used by
  automation, operator API keys (`ofk_`), member API keys (`ofp_`) and worker
  tokens (`ofw_`) are **not** asked for a second factor, at sign-in or at
  step-up; treat them as secrets that bypass it. Issuing each of them is
  itself a protected step-up action ([Step-up](#step-up)). MCP calls that
  delegate the master token, an operator API key or a worker token inherit
  the same exemption. An MCP grant cannot delegate an `ofp_` key, and a
  grant delegating a member `ofm_` bearer does not bypass step-up: the
  bearer cannot prove a factor through OAuth consent, so protected actions
  keep their direct REST behavior.

Pinned by `mfa.unit.test.ts` (RFC 6238 vectors, step window, replay, recovery
code format) and `mfa.e2e.test.ts` (enrollment password, confirm and verify
rotation, pending gating, replay, concurrent and per-address attempt limits,
removal revoking other sessions, legacy Basic, member reset, break-glass).

### Step-up

A verified console session can be asked to confirm a second factor again
before a protected management action. The catalog (`stepUp/catalog.ts`,
`GET /api/v1/auth/step-up/actions`) maps every protected route to one action
id with a risk and a recommended mode; the policy
(`GET`/`PUT /api/v1/auth/step-up/policy`, master or admin session only,
`403 OF_STEP_UP_MASTER_ONLY` otherwise) sets each action to `off`, `grace` or
`always`. Always-protected actions (changing the policy, enrolling or
removing a factor, regenerating recovery codes, resetting a member's factor)
cannot be set to `off`. A preset (`recommended`, `strict`, `off`) resets every
action; with no row stored the policy is `recommended`, which protects CLI
login approval (`cli_auth.approve`), API key creation (`api_keys.create`) and
MCP consent (`mcp.consent.approve`) and team-membership changes (`teams.member.grant`, `teams.member.revoke`) among others.

Sensitive reads include export surfaces expressed as POST because they start
or mint an artifact rather than use GET. For an interactive console session,
creating a D1 export and minting its download URL are the
`d1.database.export` and `d1.database.export.download` step-up actions
(sensitive reads, Recommended `grace`). The signed artifact download URL
itself stays a short-lived bearer capability outside `/api/v1`; the step-up
control is on minting it. Minting a preview share link is likewise a
sensitive read (`workers.git.preview.link` and
`containers.git.preview.link`, Recommended `grace`): the POST only reads,
but for `TOKEN` previews its answer decrypts the persistent preview access
token into the share URL, like `containers.secret.reveal`.

Secret-returning notification routes are protected in both scopes. Creating
a channel returns a generated generic-webhook signing secret and rotating
replaces it, so `notifications.channel.create`,
`notifications.channel.rotate_secret`, `teams.notification_channel.create`
and `teams.notification_channel.rotate_secret` are Recommended `grace` for
an interactive console session (the team pair is in the secrets category at
medium risk). Re-reading the current secret is a separate critical
sensitive-read action, `notifications.channel.reveal_secret` or
`teams.notification_channel.reveal_secret`, also Recommended `grace`.
Changing, deleting or testing a team channel returns no secret and stays
routine (`off` under Recommended).

- **Enforcement.** `stepUpMiddleware` (`stepUp/enforce.ts`) runs on
  `/api/v1/*` after authentication and before the handler, so a caller may be
  asked to step up before the handler's own authorization refuses it.
  - `grace`: passes when the session verified a factor (at sign-in or by a
    step-up) within `graceMinutes` (1–60, default 5).
  - `always`: passes only with `x-openflare-step-up: ofsu_…`, a single-use
    token minted for this session, this action and this request path,
    valid for two minutes. A token for anything else is refused and left
    unspent. Expired tokens are pruned when new ones are minted.
  - Otherwise `403 OF_STEP_UP_REQUIRED` with `action`, `label`, `methods`
    (what the caller can verify with: `passkey`, `totp`, `recovery`),
    `mode` and `resource` next to `code` and `message`, audited as
    `auth.step_up.denied` (`details.stepUpAction`, `mode`, `reason`:
    `never_verified`, `grace_expired`, `token_missing`, `token_invalid` or
    `member_credential`; budgeted).
- **Confirming.** `POST /api/v1/auth/verify` with `purpose: "step_up"`,
  `action` and `resource` (as returned in the 403) and a TOTP code, a
  recovery code or a passkey assertion. A passkey must answer a challenge
  from `POST /api/v1/auth/verify/options` issued for the same purpose,
  action and resource. The session keeps its token and its step-up time is
  renewed (opening the grace window); for an `always` action the answer
  carries `stepUpToken`. Audited as `auth.step_up.succeeded` /
  `auth.step_up.failed`; failures share the second-factor attempt limits,
  and a lockout from repeated failures is notified
  (`auth.second_factor.repeated_failures`).
- **Principals.**
  - Console sessions are enforced once the principal holds a factor. A
    session without one is not (it has nothing to confirm with);
    `requireEnrollment` governs it instead.
  - A member's `ofm_` credential (Bearer or legacy Basic) cannot step up: a
    protected action is refused with `methods: []`, unless the policy sets
    `memberBearerAllowed`. The MCP consent form refuses a member credential
    the same way.
  - The master admin token, API keys (`ofk_`/`ofp_`) and worker tokens
    (`ofw_`) are not enforced. MCP calls that delegate the master token, an
    operator API key or a worker token keep the exemption; MCP calls
    delegating a member `ofm_` bearer are enforced exactly like the direct
    bearer request.
- **Exempt from the middleware.** Removing a factor and regenerating
  recovery codes check a fresh proof carried in the body (above), which is
  stronger than either mode. Adding a factor next to an existing one
  (`auth.mfa.enroll`) is always protected.
- **Console updater proxy.** The in-panel update API is served by the console
  server, not by a plane route: `POST /api/update/start` snapshots the control
  plane and then calls the privileged updater sidecar; the channel, edge-mode
  and scale-zero mutations call the same sidecar. Before any mutation the
  console calls the matching catalog hook (`POST
/api/v1/system/update/start`, `/channel`, `/edge-mode`, `/scale-zero` or
  `/extensions/install|upgrade|remove`) for `installation.update.start`,
  `installation.update_channel.set`, `installation.edge_mode.set`,
  `installation.scale_zero.set` or `installation.extension.install|upgrade|remove`,
  with the caller's session. The middleware applies the same grace window or
  single-use token check as any plane route and the console relays `403
OF_STEP_UP_REQUIRED` to the page, so a stolen admin session cannot start an
  upgrade or rollback, change the update channel, switch edge DNS mode,
  toggle scale-to-zero or install, upgrade or remove an extension without a
  fresh factor confirmation. The hooks are master-only and unavailable
  through MCP.
- **`requireEnrollment`** (`off`, `admin`, `everyone`). While it applies to
  a session whose principal has no factor, the session reaches only session
  housekeeping and enrollment routes (`GET /auth/session`, `/auth/sign-out`,
  `/auth/sessions…`, `GET /auth/mfa`, `POST /auth/mfa/totp`,
  `/auth/mfa/totp/confirm`, `/auth/mfa/passkeys/options`,
  `/auth/mfa/passkeys`); anything else is `403 OF_ENROLLMENT_REQUIRED`, and
  `GET /auth/session` reports `enrollmentRequired`. `signInRequired: false`
  stops asking for the factor at sign-in (step-up still asks).

Pinned by `stepUp.unit.test.ts` (catalog coverage, presets, policy
validation), `stepUp.e2e.test.ts` (policy API), `stepUpEnforce.e2e.test.ts`
(grace, always tokens and their binding, member credentials, unenforced
principals, enrollment gate, audit), `mcp.e2e.test.ts` (member-bearer
enforcement and policy tightening inside MCP execute), the negatives in
`authz.e2e.test.ts` and the console's `e2e.backend.test.ts` and
`e2e.stepup.browser.test.ts`.

## Tenancy boundary

Scoped API keys and MCP OAuth tokens are **operator automation credentials**:
they are resource-scoped, not team-scoped. A `workers:read` key can read
plaintext vars for workers in any team (secret values remain write-only), and
a `workers:write` key can mutate any team's worker environment. They must not
be issued to tenant end users. Tenant users authenticate as team members or
single-worker CI tokens; both are pinned to their team/worker in the negative
matrix.

Member API keys cannot widen this boundary. They are personal credentials for
automation owned by one member: the member itself mints them only from a
verified console session, chooses a required expiry bounded by operator policy,
and may narrow them to a team subset and the operator-key resource-scope
vocabulary. Every use re-reads the member's current grants. Master-only key,
token, session, MFA, OAuth and CLI credential-minting surfaces stay closed to
them, and team-owner membership/team-policy governance is outside every
member-key scope even when the member is a team owner. Operator policy can disable the feature, cap expiry and cap active keys
per member; revoking/resetting the member revokes its keys.

Member credentials intentionally do not currently include worker vars/secrets
routes. That is fail-closed rather than a tenant escape, but tenant
self-service environment editing requires an explicit role design before any
route is added to the member allow-list.

Cell render inputs necessarily carry decrypted secret material for every
tenant on that cell. The management route is master-only and, for an
interactive console session, is the critical `cells.render_inputs.read`
sensitive-read step-up action (Recommended `grace`); the runtime pull requires
the per-cell token. The cell-scoped imported certificate route likewise returns
decrypted TLS private keys to the trusted materializer; it is master-only and,
for an interactive console session, protected as the critical
`certificates.private_key.read` sensitive-read step-up action (Recommended
`grace`). Therefore a cell controller/runtime host is part of the trusted
computing base for all tenants placed on that cell. Tenant placement, runtime
sandboxing (`runsc` by default), render-input file permissions, backups, and
log redaction are part of the isolation boundary.

## API key scope resolution

1. Hono resolves the handler first (`routeShape` → `matchedRoutes`). If no
   handler matches, the request is master-only (403 for every key).
2. Only the literal template segments are compared with resource names.
   Parameter positions (`:name`, `:teamId`, `:login`, `:cellId`, …) are never
   read as resources, so a worker named `kv` or a member called `edge` grants
   nothing.
3. Any template containing a master-only segment is denied to every key,
   including `*`:
   - `members`: member accounts, credential rotation/revocation and
     `/teams/:t/members/:login` grants (a `teams:write` key could otherwise
     promote a member to deployer);
   - `users`: console user accounts and password-reset links;
   - `render-inputs`: the cell render inputs, which contain decrypted
     secrets;
   - `audit-events`: the platform audit log (who did what, from where). The
     route also carries its own master-token gate (`admin/audit.ts`), so no
     key, member or worker token reads it even if the matrix changes.
   - `token`, `tokens`, `api-tokens`: every credential-issuing route — the
     cell pull token (`POST /cells/:c/token`, the sole credential for the
     internal render-inputs and r2-mounts pulls), edge-router tokens
     (`/edge/tokens*`) and per-worker `ofw_` tokens
     (`/cells/:c/teams/:t/workers/:n/api-tokens*`, list/mint/revoke). Each
     handler also calls `requireMasterToken` (`admin/context.ts`), so the
     invariant that a key can never mint a credential holds even if the
     matrix changes.
   - `deploy-hooks`: durable Worker and container deploy-hook token
     management; minting or revoking a URL credential stays master-only.
   - `member-api-keys`: operator administration of member personal API keys
     and their policy.
   - `extensions`: extension inventory and credential administration. Bound
     extension credentials authenticate the internal registration channel;
     they must not administer their own or another extension through `/api/v1`.
   - `secrets-store`: the team-level secrets store
     (`/cells/:c/teams/:t/secrets-store*`). Its values are injected into that
     team's Workers, so a `teams:write` key could otherwise overwrite or
     delete deployed application secrets. Each handler also calls
     `requireMasterToken`.
   - `certificates`, `mtls-certificates`, `edge-security`,
     `cloudflare-tokens`: imported certificate material, team mTLS client
     certificate private keys, team edge firewall policies/events and sealed
     team DNS credentials. `mtls-certificates`, `edge-security` and
     `cloudflare-tokens` also call `requireMasterToken`; `certificates`
     relies on the master-only segment, and its cell-side private-key route
     is both master-only and excluded from the OpenAPI document.

   Master-only segments are checked before any special-case classification
   (containers, ops, registry credentials), so no nested route can reopen
   them.

4. Otherwise the last resource segment in the template decides the scope.
   Earlier ones (`cells`, `teams`) are containment.
5. Explicit mappings for routes whose name does not match their resource:
   - `backup-destinations*` belongs to the `backups` resource
     (`backups:read` for GET/HEAD, `backups:write` otherwise), like
     `container-stacks*` belongs to `containers`.
   - `GET /cron/preview` and `GET /worker-compatibility` need
     `workers:read`; `GET /metrics/host` needs `observability:read`;
     `GET /enrollment-info` needs `system:read`;
     `POST /maintenance/prune` needs `system:write`.
   - `/system/settings` uses the `system` resource (`system:read` for
     GET/HEAD, `system:write` for PUT). Before that generic lookup,
     `/system/update/*` (console updater-proxy step-up hooks),
     `/system/advisories*` (member-allow-listed per-actor acknowledgements)
     and `/system/installation` (owner/admin-only installation identity) are
     kept master-only for API keys. `/system/features/:id` is likewise
     master-only even for `features:write` or `*`; `features:read` covers the
     separate authenticated `GET /features` read.
6. Templates with no resource segment and no explicit mapping (API key
   management, auth/session surfaces, config ops) are master-only. Every
   master-only operation is classified below.

## Master-only classification

Every operation that was master-only for API keys (the
`x-openflare-master-only` set in `docs/openapi.json`; 113 operations) is
listed here with its class and decision: 85 deliberate credential or security
administration operations and 28 member self-service operations. The 11
fallout operations are now mapped to resource scopes instead. Add a row here
when a new master-only operation is introduced.

### Deliberate master-only (credential or security administration) (85)

| Method | Path                                                                                    | Reason / decision                                                                               |
| ------ | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| GET    | `/api/v1/api-keys`                                                                      | Operator API key management; key management must never be key-automatable.                      |
| POST   | `/api/v1/api-keys`                                                                      | Operator API key management; key management must never be key-automatable.                      |
| DELETE | `/api/v1/api-keys/{id}`                                                                 | Operator API key management; key management must never be key-automatable.                      |
| PATCH  | `/api/v1/api-keys/{id}`                                                                 | Operator API key management; key management must never be key-automatable.                      |
| GET    | `/api/v1/audit-events`                                                                  | Audit log read and console report; audit management must never be key-automatable.              |
| POST   | `/api/v1/audit-events`                                                                  | Audit log read and console report; audit management must never be key-automatable.              |
| GET    | `/api/v1/auth/member-api-keys`                                                          | Member personal API key list/mint/revoke; credential management, console session only.          |
| POST   | `/api/v1/auth/member-api-keys`                                                          | Member personal API key list/mint/revoke; credential management, console session only.          |
| DELETE | `/api/v1/auth/member-api-keys/{id}`                                                     | Member personal API key list/mint/revoke; credential management, console session only.          |
| GET    | `/api/v1/auth/step-up/actions`                                                          | Second-factor step-up catalog/policy; requireMasterToken gate, admin session only.              |
| GET    | `/api/v1/auth/step-up/policy`                                                           | Second-factor step-up catalog/policy; requireMasterToken gate, admin session only.              |
| PUT    | `/api/v1/auth/step-up/policy`                                                           | Second-factor step-up catalog/policy; requireMasterToken gate, admin session only.              |
| GET    | `/api/v1/cells/{cellId}/teams/{teamId}/containers/{name}/deploy-hooks`                  | Durable deploy-hook token management; credential minting stays master-only.                     |
| POST   | `/api/v1/cells/{cellId}/teams/{teamId}/containers/{name}/deploy-hooks`                  | Durable deploy-hook token management; credential minting stays master-only.                     |
| DELETE | `/api/v1/cells/{cellId}/teams/{teamId}/containers/{name}/deploy-hooks/{hookId}`         | Durable deploy-hook token management; credential minting stays master-only.                     |
| GET    | `/api/v1/cells/{cellId}/teams/{teamId}/secrets-store`                                   | Team secret values injected into Workers; master-only segment with handler gate.                |
| DELETE | `/api/v1/cells/{cellId}/teams/{teamId}/secrets-store/{storeId}/{secretName}`            | Team secret values injected into Workers; master-only segment with handler gate.                |
| PUT    | `/api/v1/cells/{cellId}/teams/{teamId}/secrets-store/{storeId}/{secretName}`            | Team secret values injected into Workers; master-only segment with handler gate.                |
| GET    | `/api/v1/cells/{cellId}/teams/{teamId}/secrets-store/{storeId}/{secretName}/references` | Team secret values injected into Workers; master-only segment with handler gate.                |
| GET    | `/api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/api-tokens`                       | Per-worker `ofw_` token management; credential minting stays master-only.                       |
| POST   | `/api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/api-tokens`                       | Per-worker `ofw_` token management; credential minting stays master-only.                       |
| DELETE | `/api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/api-tokens/{tokenId}`             | Per-worker `ofw_` token management; credential minting stays master-only.                       |
| GET    | `/api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/deploy-hooks`                     | Durable deploy-hook token management; credential minting stays master-only.                     |
| POST   | `/api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/deploy-hooks`                     | Durable deploy-hook token management; credential minting stays master-only.                     |
| DELETE | `/api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/deploy-hooks/{hookId}`            | Durable deploy-hook token management; credential minting stays master-only.                     |
| POST   | `/api/v1/cells/{cellId}/token`                                                          | Cell pull token issuance/rotation; credential minting stays master-only.                        |
| GET    | `/api/v1/certificates`                                                                  | Imported certificate material (including private keys) and import.                              |
| POST   | `/api/v1/certificates/import`                                                           | Imported certificate material (including private keys) and import.                              |
| POST   | `/api/v1/cli-auth/approve`                                                              | CLI browser-login approval that mints an operator `ofk_` key.                                   |
| GET    | `/api/v1/cli-auth/requests/{id}`                                                        | CLI browser-login approval that mints an operator `ofk_` key.                                   |
| POST   | `/api/v1/cli-auth/requests/{id}/approve`                                                | CLI browser-login approval that mints an operator `ofk_` key.                                   |
| GET    | `/api/v1/edge/tokens`                                                                   | Edge-router token mint/list/revoke; credential management.                                      |
| POST   | `/api/v1/edge/tokens`                                                                   | Edge-router token mint/list/revoke; credential management.                                      |
| DELETE | `/api/v1/edge/tokens/{tokenHash}`                                                       | Edge-router token mint/list/revoke; credential management.                                      |
| GET    | `/api/v1/invites`                                                                       | Console user invitation management; account setup surface.                                      |
| POST   | `/api/v1/invites`                                                                       | Console user invitation management; account setup surface.                                      |
| DELETE | `/api/v1/invites/{id}`                                                                  | Console user invitation management; account setup surface.                                      |
| GET    | `/api/v1/member-api-keys`                                                               | Member API key administration and policy; credential management.                                |
| DELETE | `/api/v1/member-api-keys/{id}`                                                          | Member API key administration and policy; credential management.                                |
| GET    | `/api/v1/member-api-keys/policy`                                                        | Member API key administration and policy; credential management.                                |
| PUT    | `/api/v1/member-api-keys/policy`                                                        | Member API key administration and policy; credential management.                                |
| GET    | `/api/v1/members`                                                                       | Member principals, team grants, rotation and MFA reset; privilege boundary.                     |
| POST   | `/api/v1/members`                                                                       | Member principals, team grants, rotation and MFA reset; privilege boundary.                     |
| DELETE | `/api/v1/members/{login}`                                                               | Member principals, team grants, rotation and MFA reset; privilege boundary.                     |
| DELETE | `/api/v1/members/{login}/mfa`                                                           | Member principals, team grants, rotation and MFA reset; privilege boundary.                     |
| POST   | `/api/v1/members/{login}/rotate`                                                        | Member principals, team grants, rotation and MFA reset; privilege boundary.                     |
| POST   | `/api/v1/system/update/channel`                                                         | Console updater proxy step-up hooks; interactive admin session only, not management API keys.   |
| GET    | `/api/v1/system/features/{id}/impact`                                                   | Installation feature switching preview; installation policy.                                    |
| PUT    | `/api/v1/system/features/{id}`                                                          | Installation feature policy; master-only even for `features:write` or `*`.                      |
| GET    | `/api/v1/system/installation`                                                           | Stable installation identity; owner/admin-only platform identity, never key automation.         |
| GET    | `/api/v1/system/extensions`                                                             | Extension inventory and credential administration; owner installation governance.               |
| DELETE | `/api/v1/system/extensions/{id}`                                                        | Extension deregistration revokes credentials; owner installation governance.                    |
| GET    | `/api/v1/system/extensions/{id}/credentials`                                            | Extension credential inventory; credential management must never be key-automatable.            |
| POST   | `/api/v1/system/extensions/{id}/credentials`                                            | Extension credential minting; credential management must never be key-automatable.              |
| DELETE | `/api/v1/system/extensions/{id}/credentials/{credentialId}`                             | Extension credential revocation; credential management must never be key-automatable.           |
| GET    | `/api/v1/system/extensions/{id}/config/{key}`                                           | Opaque extension configuration metadata; secret-configuration administration.                   |
| PUT    | `/api/v1/system/extensions/{id}/config/{key}`                                           | Opaque extension configuration writes; secret-configuration administration.                     |
| DELETE | `/api/v1/system/extensions/{id}/config/{key}`                                           | Opaque extension configuration deletion; secret-configuration administration.                   |
| GET    | `/api/v1/teams/{teamId}/features/{id}/impact`                                           | Team feature switching preview; team-owner governance, not key automation.                      |
| PUT    | `/api/v1/teams/{teamId}/features/{id}`                                                  | Team feature switches change authorization-relevant capabilities; interactive owner governance. |
| POST   | `/api/v1/system/update/edge-mode`                                                       | Console updater proxy step-up hooks; interactive admin session only, not management API keys.   |
| POST   | `/api/v1/system/update/scale-zero`                                                      | Console updater proxy step-up hooks; interactive admin session only, not management API keys.   |
| POST   | `/api/v1/system/update/start`                                                           | Console updater proxy step-up hooks; interactive admin session only, not management API keys.   |
| POST   | `/api/v1/system/update/extensions/install`                                              | Console updater proxy step-up hooks; interactive admin session only, not management API keys.   |
| POST   | `/api/v1/system/update/extensions/upgrade`                                              | Console updater proxy step-up hooks; interactive admin session only, not management API keys.   |
| POST   | `/api/v1/system/update/extensions/remove`                                               | Console updater proxy step-up hooks; interactive admin session only, not management API keys.   |
| GET    | `/api/v1/teams/{teamId}/cloudflare-tokens`                                              | Sealed team Cloudflare DNS token management; external credential.                               |
| POST   | `/api/v1/teams/{teamId}/cloudflare-tokens`                                              | Sealed team Cloudflare DNS token management; external credential.                               |
| DELETE | `/api/v1/teams/{teamId}/cloudflare-tokens/{id}`                                         | Sealed team Cloudflare DNS token management; external credential.                               |
| GET    | `/api/v1/teams/{teamId}/edge-security`                                                  | Edge firewall/rate-limit policy and security events; requireMasterToken gate.                   |
| PUT    | `/api/v1/teams/{teamId}/edge-security`                                                  | Edge firewall/rate-limit policy and security events; requireMasterToken gate.                   |
| DELETE | `/api/v1/teams/{teamId}/members/{login}`                                                | Member principals, team grants, rotation and MFA reset; privilege boundary.                     |
| PUT    | `/api/v1/teams/{teamId}/members/{login}`                                                | Member principals, team grants, rotation and MFA reset; privilege boundary.                     |
| GET    | `/api/v1/teams/{teamId}/members`                                                        | Member principals, team grants, rotation and MFA reset; privilege boundary.                     |
| GET    | `/api/v1/teams/{teamId}/r2/tokens`                                                      | Team R2 credential management; credential minting stays master-only.                            |
| POST   | `/api/v1/teams/{teamId}/r2/tokens`                                                      | Team R2 credential management; credential minting stays master-only.                            |
| DELETE | `/api/v1/teams/{teamId}/r2/tokens/{tokenId}`                                            | Team R2 credential management; credential minting stays master-only.                            |
| GET    | `/api/v1/teams/{teamId}/mtls-certificates`                                              | Team mTLS client certificate private keys; master-only segment with handler gate.               |
| POST   | `/api/v1/teams/{teamId}/mtls-certificates`                                              | Team mTLS client certificate private keys; master-only segment with handler gate.               |
| DELETE | `/api/v1/teams/{teamId}/mtls-certificates/{certificateId}`                              | Team mTLS client certificate private keys; master-only segment with handler gate.               |
| GET    | `/api/v1/teams/{teamId}/mtls-certificates/{certificateId}`                              | Team mTLS client certificate private keys; master-only segment with handler gate.               |
| PUT    | `/api/v1/teams/{teamId}/mtls-certificates/{certificateId}`                              | Team mTLS client certificate private keys; master-only segment with handler gate.               |
| GET    | `/api/v1/users`                                                                         | Console user account administration; password reset links and account changes.                  |
| POST   | `/api/v1/users`                                                                         | Console user account administration; password reset links and account changes.                  |
| GET    | `/api/v1/users/{login}`                                                                 | Console user account administration; password reset links and account changes.                  |
| PATCH  | `/api/v1/users/{login}`                                                                 | Console user account administration; password reset links and account changes.                  |
| POST   | `/api/v1/users/{login}/password-reset-link`                                             | Console user account administration; password reset links and account changes.                  |
| POST   | `/api/v1/users/{login}/rename`                                                          | Console user account administration; member self-rename is separately allow-listed.             |

### Member-feature (member self-service, not an operator-key surface) (28)

| Method | Path                                     | Reason / decision                                                                                          |
| ------ | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| POST   | `/api/v1/auth/invites/accept`            | Member accepting an invitation for their own identity; member allow-list.                                  |
| GET    | `/api/v1/auth/mfa`                       | Caller's own second-factor self-service; member allow-list.                                                |
| POST   | `/api/v1/auth/mfa/passkeys`              | Caller's own second-factor self-service; member allow-list.                                                |
| DELETE | `/api/v1/auth/mfa/passkeys/{id}`         | Caller's own second-factor self-service; member allow-list.                                                |
| PATCH  | `/api/v1/auth/mfa/passkeys/{id}`         | Caller's own second-factor self-service; member allow-list.                                                |
| POST   | `/api/v1/auth/mfa/passkeys/options`      | Caller's own second-factor self-service; member allow-list.                                                |
| POST   | `/api/v1/auth/mfa/recovery-codes`        | Caller's own second-factor self-service; member allow-list.                                                |
| DELETE | `/api/v1/auth/mfa/totp`                  | Caller's own second-factor self-service; member allow-list.                                                |
| POST   | `/api/v1/auth/mfa/totp`                  | Caller's own second-factor self-service; member allow-list.                                                |
| POST   | `/api/v1/auth/mfa/totp/confirm`          | Caller's own second-factor self-service; member allow-list.                                                |
| POST   | `/api/v1/auth/password`                  | Caller's own password self-service; member allow-list.                                                     |
| GET    | `/api/v1/auth/profile`                   | Caller's own profile self-service; member allow-list.                                                      |
| PATCH  | `/api/v1/auth/profile`                   | Caller's own profile self-service; member allow-list.                                                      |
| GET    | `/api/v1/auth/session`                   | Caller's own console session management; member allow-list.                                                |
| GET    | `/api/v1/auth/sessions`                  | Caller's own console session management; member allow-list.                                                |
| DELETE | `/api/v1/auth/sessions/{id}`             | Caller's own console session management; member allow-list.                                                |
| POST   | `/api/v1/auth/sessions/revoke-others`    | Caller's own console session management; member allow-list.                                                |
| POST   | `/api/v1/auth/sign-out`                  | Caller's own console session management; member allow-list.                                                |
| POST   | `/api/v1/auth/verify`                    | Caller's own second-factor verification; member allow-list.                                                |
| POST   | `/api/v1/auth/verify/options`            | Caller's own second-factor verification; member allow-list.                                                |
| GET    | `/api/v1/metrics/alert-rules`            | Team metric rules/alerts are member self-service; platform-global rules are admin-only. Member allow-list. |
| POST   | `/api/v1/metrics/alert-rules`            | Team metric rules/alerts are member self-service; platform-global rules are admin-only. Member allow-list. |
| DELETE | `/api/v1/metrics/alert-rules/{ruleId}`   | Team metric rules/alerts are member self-service; platform-global rules are admin-only. Member allow-list. |
| PATCH  | `/api/v1/metrics/alert-rules/{ruleId}`   | Team metric rules/alerts are member self-service; platform-global rules are admin-only. Member allow-list. |
| GET    | `/api/v1/metrics/alerts`                 | Team metric rules/alerts are member self-service; platform-global rules are admin-only. Member allow-list. |
| GET    | `/api/v1/system/advisories`              | Release advisories are platform-wide and member allow-listed; dismissal is per-actor state.                |
| DELETE | `/api/v1/system/advisories/{id}/dismiss` | Release advisories are platform-wide and member allow-listed; dismissal is per-actor state.                |
| POST   | `/api/v1/system/advisories/{id}/dismiss` | Release advisories are platform-wide and member allow-listed; dismissal is per-actor state.                |

### Fallout (decided in this audit) (11)

| Method | Path                               | Reason / decision                                                                               |
| ------ | ---------------------------------- | ----------------------------------------------------------------------------------------------- |
| GET    | `/api/v1/backup-destinations`      | Mapped to `backups:read`: naming accident; configures the same backups feature as `/backups*`.  |
| POST   | `/api/v1/backup-destinations`      | Mapped to `backups:write`: naming accident; configures the same backups feature as `/backups*`. |
| DELETE | `/api/v1/backup-destinations/{id}` | Mapped to `backups:write`: naming accident; configures the same backups feature as `/backups*`. |
| PATCH  | `/api/v1/backup-destinations/{id}` | Mapped to `backups:write`: naming accident; configures the same backups feature as `/backups*`. |
| GET    | `/api/v1/cron/preview`             | Mapped to `workers:read`: pure cron-expression preview helper, no tenant state.                 |
| GET    | `/api/v1/enrollment-info`          | Mapped to `system:read`: public node-enrollment verification key only.                          |
| POST   | `/api/v1/maintenance/prune`        | Mapped to `system:write`: on-demand plane-wide retention prune.                                 |
| GET    | `/api/v1/metrics/host`             | Mapped to `observability:read`: read-only host and plane job metrics.                           |
| GET    | `/api/v1/system/settings`          | Mapped to `system:read`: operator runtime settings; SMTP password stays write-only.             |
| PUT    | `/api/v1/system/settings`          | Mapped to `system:write`: operator runtime settings; SMTP password stays write-only.            |
| GET    | `/api/v1/worker-compatibility`     | Mapped to `workers:read`: static workerd compatibility policy.                                  |

## Holes closed by this inventory

| #   | Hole                                                                                                                                                                                                                                                                                                                                                     | Fix                                                                                                                                                                                                                                        |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | `pathScope` matched resource names in user-chosen path params. A `kv:write` key could `DELETE /cells/c/teams/t/workers/kv`, set its secrets, or `POST /members/kv/rotate` to take over a member account.                                                                                                                                                 | Scope is derived from the matched route template; parameter positions are opaque.                                                                                                                                                          |
| 2   | A `teams:write` key could `PUT /teams/:t/members/:login` to change a member's role (privilege escalation through a non-key principal).                                                                                                                                                                                                                   | `members` is a master-only segment.                                                                                                                                                                                                        |
| 3   | A `cells:read` key could read `GET /cells/:c/render-inputs`, which returns decrypted secrets for every worker in the cell.                                                                                                                                                                                                                               | `render-inputs` is a master-only segment.                                                                                                                                                                                                  |
| 4   | The cell meter batch endpoint trusted `workerId` in each entry, so one cell could inflate or deflate usage for a worker in another cell.                                                                                                                                                                                                                 | Entries are checked against the append-only worker placement history (see below).                                                                                                                                                          |
| 5   | A `cells:write` (or `*`) key could issue the cell pull token, and a `workers:write` (or `*`) key could list, mint and revoke `ofw_` worker tokens with any expiry; `edge:write` could mint edge tokens.                                                                                                                                                  | `token`, `tokens`, `api-tokens` are master-only segments, re-checked in each handler; worker token expiry is capped at 90 days.                                                                                                            |
| 6   | A `teams:read`/`teams:write` key could list, overwrite or delete team secrets-store values that the team's Workers consume, enabling cross-tenant secret injection or denial.                                                                                                                                                                            | `secrets-store` is a master-only segment, re-checked in each handler.                                                                                                                                                                      |
| 7   | `pg` was absent from the API-key resource list, so PG tenant management inherited the broad `cells` path scope: a `cells:read` key could list every team's PG endpoint and slug, and a `cells:write` key could retarget a tenant, rotate its token or delete it.                                                                                         | `pg` is an API-key resource, so reads need `pg:read` and mutations need `pg:write`, the same split as `hyperdrive`.                                                                                                                        |
| 8   | `k2` was absent from the API-key resource list, so K2 stream management inherited the broad `cells` path scope: a `cells:read` key could list every team's streams on a cell, and a `cells:write` key could create a stream for an arbitrary team or delete/purge another team's stream (the async `DROP` op likewise needed only `cells:write`).        | `k2` is an API-key resource, so reads need `k2:read` and mutations need `k2:write`; the `DROP` op with payload kind `k2` now also needs `k2:write`.                                                                                        |
| 9   | `vectorize` was absent from the API-key resource list, so Vectorize index management inherited the broad `cells` path scope: a `cells:read` key could list every team's indexes on a cell, and a `cells:write` key could create an index for an arbitrary team or purge another team's index storage. Its `STORAGE_PURGE` op was likewise `cells:write`. | `vectorize` is an API-key resource, so reads need `vectorize:read` and mutations — including the purge op and its polling — need `vectorize:write`.                                                                                        |
| 10  | `flagship` was absent from the API-key resource list, so team flagship apps inherited the containing `teams` scope: a `teams:read`/`teams:write` key could list, overwrite or delete another team's feature-flag configuration consumed by that team's Workers.                                                                                          | `flagship` is an API-key resource, so reads need `flagship:read` and mutations need `flagship:write`. Unlike `secrets-store`, flagship configuration is not secret material, so it stays reachable by scoped keys rather than master-only. |

## Cell meter ownership

`POST /api/internal/clusters/:clusterId/of/meter/batch` keeps an entry only
when the reporting cell owned `workerId` for the whole batch window (within a
120 s clock-skew allowance), per `plane_worker_placements`; a window that only
overlaps a placement is rejected because usage is attributed to its start. That table is written
only by triggers on `plane_workers` (insert opens a placement, delete or a
cell/id change closes it), is append-only (a database trigger rejects every
update except closing an open row, and every delete), and outlives the worker
row, so late windows for a deleted or moved worker still land with the cell
that ran it. Dropped entries are counted in the response (`rejected`) and
logged; the batch is still stored so retries stay deduplicated. Workers that
existed before the table get an open placement with no start bound. Pinned by
`meterIngest.e2e.test.ts`.

## Pull request previews

Preview management lives under
`/api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/` (`preview-settings`,
`previews`, `previews/:previewId`, `previews/:previewId/link`,
`previews/:previewId/approve`). Both literal segments resolve to the
`git-deploy` API-key resource: `GET` needs `git-deploy:read`; settings, link
minting, approval and deletion need `git-deploy:write`. Members and worker
tokens are not on either allow-list, so these routes are operator-only; the
team quota `previewsMax` is set through master-only `PATCH /api/v1/teams/:teamId`.

- Approving a fork preview (`approve`) pins the exact head SHA the operator
  reviewed; a stale SHA is refused with `409 OF_PREVIEW_HEAD_CHANGED`.
- `link` returns a share URL carrying the preview access token. Only its
  SHA-256 is stored in plain form and published to the edge route index; the
  token itself is sealed with the secrets cipher and never appears in a
  preview DTO. The route is the `workers.git.preview.link` step-up action
  (sensitive reads, Recommended `grace`), so a session whose second-factor
  grace has expired must confirm again before any token is decrypted.
- Preview Workers (`pr-<n>--<worker>`) are excluded from worker listings and
  refuse `PATCH`/`DELETE` through the worker routes (`403 OF_PREVIEW_MANAGED`);
  the `pr-<n>--` prefix is reserved at Worker creation and in custom
  hostnames under the preview and worker base zones.

Pinned by `authz.e2e.test.ts` (members of any team and role, worker tokens,
and non-`git-deploy` keys get 403; a read key cannot write) and
`gitPreviews.e2e.test.ts`.

## Saved Worker version previews

The saved-version preview routes (`/version-previews`,
`/version-previews/:previewId`, `/version-previews/:previewId/link` and
`POST /versions/:versionId/preview`) sit under the `workers` API-key resource:
reads need `workers:read` or `workers:write`; creation, link minting and
deletion need `workers:write`. Members and worker tokens are not on this
allow-list, so these routes are operator-only. Minting a share link is the
`workers.version_preview.link` step-up action (critical sensitive read,
Recommended `grace`): the POST only reads, but for `TOKEN` previews its answer
decrypts the persistent preview access token. Only the token SHA-256 is
stored in plain form and published to the edge route index; the token itself
is sealed with the secrets cipher and never appears in a preview DTO.

Creation clones the saved version together with the base Worker's current
secrets and its shared resource bindings. `accessMode: PUBLIC` disables the
edge token gate, so the resulting URL is unauthenticated while running that
secret-bearing copy. The create route therefore refuses PUBLIC unless the same
request carries `confirmProductionExposure: true`; otherwise it fails with
`400 OF_CONFIRMATION_REQUIRED`. This explicit acknowledgement is the
abuse-resistance boundary for automation because operator API keys do not
participate in interactive step-up; the console create path keeps the default
TOKEN mode and does not send the acknowledgement.

Preview Workers (`vp-...-<digest>-<worker>`) are excluded from Worker lists,
refuse `PATCH`/`DELETE` through the Worker routes with `403 OF_PREVIEW_MANAGED`,
and the reserved hostname shape cannot be claimed by user hostnames under the
preview or worker base zone. Pinned by `authz.e2e.test.ts` and
`versionPreviews.e2e.test.ts`.

## Standalone app previews

`GET` and `PUT
/api/v1/cells/:cellId/teams/:teamId/containers/:name/git-deploy/preview-settings`
and the sibling `previews`, `previews/:previewId`,
`previews/:previewId/link`, `previews/:previewId/approve`,
`previews/:previewId/resume` and `DELETE previews/:previewId` routes sit under
the `containers` API-key resource: reads
need `containers:read` or `containers:write`, and a mutation needs
`containers:write`. Members follow the existing container rule: any team grant
reads, and a `deployer` writes only when the team sets
`allowMemberContainerDeploy`. The app target must be the container's own
`target_type='app'` git binding; another team's container, a worker-only
binding and an unbound container all answer `404 OF_GIT_BINDING_NOT_FOUND`.

Minting a link is the `containers.git.preview.link` step-up action
(sensitive reads, Recommended `grace`), matching the Worker preview link:
for `TOKEN` previews the share URL carries the decrypted preview access
token. The response never contains preview secret values. The `environment` array is
the sealed preview-only variable set; secret entries are reduced to
`{ "name", "secret": true }`, and the server reuses the existing
write-only build-environment draft so an omitted secret value keeps the stored
one. Production container variables and secrets are never read or copied, and
`allowResourceBindings` is rejected as an unknown key on this target.

Pinned by `authz.e2e.test.ts` (other-team members, worker tokens, non-container
keys and a `containers:read` key on `PUT` get 403; a read key reaches the
handler on `GET`) and `appPreviews.e2e.test.ts`.

## App GitHub source discovery

`GET /api/v1/cells/:cellId/teams/:teamId/containers/git-deploy/installations`,
`GET /api/v1/cells/:cellId/teams/:teamId/containers/git-deploy/installations/:installationId/catalog`
and
`GET /api/v1/cells/:cellId/teams/:teamId/containers/git-deploy/installations/:installationId/detection-preview`
sit under the `containers` API-key resource, but they keep the binding
write's authorization even though they are GETs: the reads are derived
through the installation token while preparing an app source write, like
the upload detection preview. API keys need `containers:write`; members
need the `deployer` role on a team that sets `allowMemberContainerDeploy`.
Viewers, other-team members, worker tokens and read-only keys get 403
before the handler runs.

Installations are installation-wide credentials, so the team URL is not by
itself authorization. The list returns only ACTIVE installations the team
may use under the first-team claim rule: an installation no other team
binds, or one this team already binds. The catalog route applies the same
rule to one installation and refuses another team's claimed installation
with `403 OF_GIT_INSTALLATION_NOT_OWNED`, before any runner catalog call;
an unknown installation is `404 OF_GITHUB_INSTALLATION_NOT_FOUND` and an
inactive one is `409 OF_GITHUB_INSTALLATION_INACTIVE`. The detection preview
is deliberately stricter because it reads repository content metadata and
detector inputs: the team must already bind the installation. An installation
the team does not bind is therefore `403 OF_GIT_INSTALLATION_NOT_OWNED`
before any GitHub call, whether it is unclaimed or claimed only by another
team; the preview otherwise runs the operator detection preview's no-clone
logic (see Git detection preview below) and returns the same result shape.

Repositories (no `repositoryId`) and branches (with `repositoryId`) are
read through the trusted runner catalog, which mints a short-lived
installation token scoped to the metadata or single-repository contents
read; both lists and the installation list paginate by `page` (100 per
page, `nextPage` or null). Responses never contain secret references,
secret values or webhook material: installation entries carry only
`installationId`, `appId`, `accountLogin`, `accountType` and `status`.

Pinned by `authz.e2e.test.ts` (viewers, other-team deployers, worker
tokens and read/non-container keys get 403; a deployer without the team
flag gets 403 and with it lists only usable installations; a
`containers:write` key is admitted and claim-filtered; the detection preview
admits a deployer only on an installation the team binds and refuses
unclaimed and foreign-claimed installations), `gitCatalog.test.ts` (claim
filter, pagination, secret stripping, and no runner call for a foreign
installation) and `gitDetectionPreview.test.ts` (the preview's binding rule,
with no GitHub call for an unclaimed or foreign installation).

## Standalone app GitHub source settings

`GET`, `PUT` and `DELETE
/api/v1/cells/:cellId/teams/:teamId/containers/:name/git-deploy/binding`
sit under the `containers` API-key resource: reads need `containers:read` or
`containers:write`; connect/replace and disconnect need `containers:write`.
Members follow the existing container rule: any team grant reads, and a
`deployer` writes only when the team sets `allowMemberContainerDeploy`. Worker
tokens and non-container keys are refused.

The `PUT` body is a strict app-source draft: `installationId`, `repository`,
`branch`, `rootDirectory`, `watchPaths`, `strategy`, `dockerfilePath`,
`buildTarget`, `buildArgs` and `overrides`. There is deliberately no
environment or secret field; sealed build variables stay on the container
`build-environment` route and are reused by the image build. A build argument
whose name collides with a sealed build-secret name is
`400 OF_BUILD_ARG_SECRET_COLLISION`. Overrides are validated with the
`openflare-app-build` rules (`400 OF_BUILD_OVERRIDES_INVALID`). App binding
creation is refused with `409 OF_IMAGE_BUILDS_DISABLED` while image builds are
off; reading and disconnecting stay available.

An installation is installation-wide, so the team URL is not by itself
authorization. The first team to bind an installation claims it; another team
is refused with `403 OF_GIT_INSTALLATION_NOT_OWNED`. A repository whose owner
does not match the installation account is
`403 OF_GIT_REPOSITORY_NOT_OWNED`. An unknown container is
`404 OF_CONTAINER_NOT_FOUND`, an unknown installation
`404 OF_GITHUB_INSTALLATION_NOT_FOUND`, an inactive installation
`409 OF_GITHUB_INSTALLATION_INACTIVE`, and a repository/branch/root already
bound elsewhere is `409 OF_GIT_BINDING_CONFLICT`.

`DELETE` sets `status='DISABLED'` and keeps the binding row, app name, domains,
variables, volumes and sealed build environment. It is idempotent and stays
available while image builds are off. Successful calls are audited as
`container.git.bind` and `container.git.disable` with the container, repository,
branch and root directory; secret values never enter audit details.

Pinned by `authz.e2e.test.ts` (other-team members, worker tokens, non-container
keys and a read key on `PUT`/`DELETE` get 403; a read key reaches the handler
on `GET`) and `appGitSources.e2e.test.ts` (connect/read/replace/disconnect
round-trip, ownership and repository refusals, secret collision, flag-off
behavior, audit events and unchanged app configuration).

## Worker git source bindings

`POST /api/v1/cells/:cellId/workers` accepts an optional GitHub `git` import,
and `PUT /api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/binding`
connects or replaces the source of an existing Worker with either a GitHub App
installation or a GitLab/Gitea connection. The GitHub paths apply the same
installation ownership rule as the app source routes: a team may bind an
installation it already binds, and otherwise only an installation no other
team binds, so a team cannot claim an installation another team already uses.
A foreign claim is `403 OF_GIT_INSTALLATION_NOT_OWNED` before GitHub is asked
about the repository and before the write commits; a failed import rolls back
the Worker creation and leaves no binding or job behind. The check runs under
the `plane-git-installation:<id>` advisory lock so two teams cannot both win a
first claim.

The forge binding write applies the same first-team claim rule to the
connection: a team may bind a connection it already binds, and otherwise only
a connection no other team binds. A foreign claim is
`403 OF_GIT_CONNECTION_NOT_OWNED`; the decision and write are serialized under
the `plane-git-connection:<id>` advisory lock. Because even a disabled binding
row keeps the credential claim and reserves its source tuple, the ownership
check applies to `ACTIVE` and `DISABLED` writes alike. Disconnecting with
`status: "DISABLED"` remains available while the installation or connection is
suspended.

Pinned by `gitDeployments.e2e.test.ts` (a cross-team GitHub import rolls back
the new Worker, binding and job, and a cross-team binding is refused without a
GitHub probe) and `gitConnections.e2e.test.ts` (same-team reuse, foreign
active/disabled refusals and concurrent first-claim serialization for forge
connections).

The connections themselves are installation-global credential material, so
`POST /api/v1/git-deploy/connections`,
`PATCH /api/v1/git-deploy/connections/:connectionId` and
`DELETE /api/v1/git-deploy/connections/:connectionId` run the master-token
gate (`OF_GIT_CONNECTION_MASTER_ONLY`), mirroring the GitHub App surfaces
below: a `git-deploy:write` API key, member or worker token cannot create a
connection, replace its stored forge token, suspend it, rotate its
webhook secret or remove it. Removal is a soft delete that is refused with
`OF_GIT_CONNECTION_IN_USE` while any repository binding still references
the connection (`gitProviderRemoval.e2e.test.ts`). Connection reads and the deploy/binding operations above
keep their `git-deploy:read`/`git-deploy:write` rules.

## Standalone app manual redeploy

`POST
/api/v1/cells/:cellId/teams/:teamId/containers/:name/git-deploy/redeploy`
sits under the `containers` API-key resource and is a mutation, so it needs
`containers:write`. Members use the same container rule as every other app
deployment: any team grant reads, and a `deployer` writes only when the team
sets `allowMemberContainerDeploy`. Worker tokens, other-team members and
non-container keys are refused.

The route queues one build of the newest commit already recorded for the app's
current repository, branch and provider binding. It does not fetch a moving
branch head and does not accept a commit parameter. Queue mutation takes the
per-app ordering lock used by webhook intake, supersedes every queued app job
(including one for the same commit) and records supersede intent for an
executing checkout. An unknown container is `404 OF_CONTAINER_NOT_FOUND`; an
unbound app is `404 OF_GIT_BINDING_NOT_FOUND`; a disabled binding is
`409 OF_GIT_BINDING_DISABLED`; no known commit is
`409 OF_GIT_REDEPLOY_COMMIT_UNKNOWN`; a disabled image-build feature is
`409 OF_IMAGE_BUILDS_DISABLED`. Rollback to a previous digest is a separate
deployment operation and never enters this build path.

Pinned by `authz.e2e.test.ts` (other-team members, worker tokens, non-container
keys and a read key get 403; a `containers:write` key reaches the handler) and
`appGitSources.e2e.test.ts` (newest-commit selection, copied binding settings,
queued supersede, executing-checkout intent, flag-off and unknown-binding
outcomes).

## GitHub App setup

`/api/v1/git-deploy/github-app/...` manages the console App lifecycle:
`GET` lists active Apps; `POST manifest`, `POST connect`, `PUT .../key` and
`POST .../installations/start` are mutating. Every route, including both
redirect callbacks, runs the master-token gate (`OF_GIT_APP_MASTER_ONLY`), so
an API key, member or worker token cannot reach it. The callbacks additionally
require a single-use state bound to the admin console session
(`OF_GITHUB_APP_STATE_INVALID` for forged, expired, replayed or cross-session
values), and GitHub is not called until the state is consumed.

The private key, webhook secret and client secret are sealed with
`PLANE_SECRETS_KEY` and never returned. The manifest conversion code is
exchanged server-side and never logged. Installing re-verifies the App slug and
owner with `GET /app` before opening GitHub's installation screen, then verifies
the returned installation with the App JWT. Step-up actions are
`git.app.create`, `git.app.connect`, `git.app.key.rotate` and
`git.app.install`. Pinned by `githubApps.e2e.test.ts`.

## Git detection preview

`GET /api/v1/cells/:cellId/teams/:teamId/git-deploy/detection-preview` sits
under the `git-deploy` API-key resource: the read needs `git-deploy:read` (or
`git-deploy:write`). Members and worker tokens are not on the allow-list, so
the route is operator-only. The app GitHub import uses the member-scoped
preview under App GitHub source discovery above instead.

The route previews framework detection for an existing GitHub App installation
without cloning the repository. It reads only the selected branch tree, the
requested root directory and the detector allowlist through the installation
token. The installation is installation-wide rather than team-owned in the data
model, so the route refuses an installation that no repository binding under
the team URL already uses (`403 OF_GIT_INSTALLATION_NOT_OWNED`); an unknown
installation is `404 OF_GITHUB_INSTALLATION_NOT_FOUND` and an inactive one is
`409 OF_GITHUB_INSTALLATION_INACTIVE`. Pinned by `authz.e2e.test.ts`
(members, worker tokens and non-`git-deploy` keys get 403; a read key is
admitted) and `gitDetectionPreview.test.ts` (ownership refusal, mocked GitHub
API, and only allowlisted file reads).

## Notification channels

`/api/v1/notifications/channels/...` (installation-wide) and
`/api/v1/teams/:teamId/notifications/channels/...` (per team) share the
`notifications` API-key resource: `notifications:read` for GET,
`notifications:write` for create/update/delete/`rotate-secret`/`reveal-secret`/`test`. Like
every key, it is installation-wide and is not pinned to a team.

Members reach only their own team's channels: any grant reads them, and
`deployer` writes them. A channel id is always looked up together with its
team, so team A's id under team B's URL is a 404. Global channels are never
member surface, and they are the only ones that receive operator events
(`backup.failed`, `cell.*`). `GET /api/v1/notifications/event-types` is open
to every member and every key with `notifications:read`.

Responses never return the generic-webhook signing secret except from create,
`rotate-secret` and the audited `reveal-secret` recovery read, and they mask
the stored URL. Slack, Discord and Gotify webhook URLs are
path-masked because the URL itself is the credential. Delivery egress goes through
the shared SSRF guard in `outboundUrl.ts` (see `docs/notifications.md`).
Pinned by the notification-channel block in `authz.e2e.test.ts`.

## Worker-log exports

`GET/POST /api/v1/teams/:teamId/log-exports` and
`GET/PATCH/DELETE /api/v1/teams/:teamId/log-exports/:exportId` use the
`log-exports` operator API-key resource: `log-exports:read` for reads and
`log-exports:write` for mutations. Like other operator keys, the credential
is installation-wide and is not pinned to the team in the URL; member API
keys carry the same scope names and are additionally intersected with their
configured team subset.

Members reach only exports owned by their own teams. Any team grant can read
masked destination metadata and delivery state (the S3 access key id is
public metadata, as in backup destinations; secret keys are not returned);
`deployer` writes because a destination controls where copies of team Worker
logs leave the plane. The export id is always looked up together with the URL
team, so a foreign-team id answers 404 rather than leaking existence. Create,
update and delete are step-up actions (`teams.log_export.*`) and audited
without destination secret material.

The sealed destination JSON contains the webhook signing secret or the S3
credential pair. List/read responses return only masked public metadata;
a generated webhook signing secret appears once in the write response that
generated it. Delivery errors are redacted with the exact destination keys,
webhook signing secret and credential-bearing webhook URL parts before they
are stored or logged. Webhook egress uses the notification SSRF policy;
S3-compatible endpoints use the private-network object-store policy while
loopback, link-local and metadata endpoints remain rejected. Pinned by
`logExports.e2e.test.ts`.

## Metric alert rules

`GET/POST /api/v1/metrics/alert-rules` and `PATCH/DELETE
/api/v1/metrics/alert-rules/:ruleId` have no API-key resource segment, so no
API key (not even `*`) reaches them. The master principal (the master token
or an admin console session, resolved by the `/api/v1/*` middleware and read
with `isMaster`) manages every rule, including platform-global rules
(`teamId: null`), which no member can create, read or change.

Members (console session or `ofm_` credential) pass `authorizeMemberRoute`
for these paths because the team is only known inside the handler: in the
body on create, in the stored row on update and delete. The handler then
checks the member's `plane_team_members` row for that team: any grant lists
the team's rules, `deployer` creates, updates and deletes them. A rule of
another team, or a global rule, answers `404` on update and delete so its
existence does not leak. Team rules are limited to the `container` and
`tenant` buckets, and the team label is forced into `match` server-side on
create and update (and again at evaluation), so a team rule can only ever
evaluate that team's series.

Creating a rule is capped at 50 rules per team (global rules count as one
scope; `409 OF_ALERT_RULE_LIMIT`). The mutations are step-up actions
`metrics.alert_rule.create`, `metrics.alert_rule.update` and
`metrics.alert_rule.delete` (operations category, `off` under Recommended),
and are audited as `alert_rule.create`, `alert_rule.update` and
`alert_rule.delete`. Pinned by `metricAlerts.e2e.test.ts`.

## Container build-context uploads

`POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/uploads` sits under
the `containers` API-key resource: the upload mutation needs `containers:write`.
Members use the same container allow-list as deployments: only a `deployer`
member of the team in the URL may upload, and only while that team's
`allow_member_container_deploy` is enabled. Worker tokens are not on the
allow-list. The upload row is scoped to the team, cell and container name but
does not require the container to exist yet.

The request body can contain proprietary source code. The plane accepts only
`application/gzip`, caps the compressed stream, stores bytes in the dedicated
container-upload object store under a server-minted `upl_` key, and never
returns or audits those bytes. Audit entries use `container.upload.create` with
only the container name, SHA-256, byte count, expiry and retry flag. The route
is closed with `409 OF_IMAGE_BUILDS_DISABLED` unless `PLANE_IMAGE_BUILDS=1`.
Pinned by `containerUploads.e2e.test.ts`.

`GET /api/v1/image-builds/settings` is the read-only companion: it reports the
same flag and the upload limits so the console and the CLI can explain the
disabled state before attempting an upload. It needs `containers:read` or
`containers:write`, and members reach it through the container allow-list.
Pinned by `containerUploads.e2e.test.ts`.

## Git-runner queue

The internal pull-model queue endpoints under `/api/internal/git-deploy` accept
only the dedicated `PLANE_GIT_RUNNER_TOKEN` bearer once that credential is
configured. The scoped credential must be at least 32 characters and differ
from the admin token at startup. While the credential is unset, the master
admin bearer remains accepted solely through the deprecated `ADMIN_FALLBACK`
transition path so pre-split runners can upgrade without a lockstep deployment.
That fallback is scheduled for removal in v0.22.0; after its removal an unset
`PLANE_GIT_RUNNER_TOKEN` refuses git-runner authentication entirely, matching
the build runner's posture. The plane emits a startup warning and exposes the
sanitized state as `diagnostics.gitRunnerAuth` on `GET /healthz` whenever the
fallback is active. Pinned by `gitDeployments.e2e.test.ts` and
`gitRunnerAuth.test.ts`.

## Image-build runner queue

The internal pull-model queue endpoints under `/api/internal/image-builds` are
not management API operations and do not accept any management principal. A
master token, scoped API key, member credential, worker token and the git-runner
token are all refused with `401 OF_BUILD_RUNNER_UNAUTHORIZED`; only the dedicated
`PLANE_BUILD_RUNNER_TOKEN` bearer is accepted. The scoped credential must differ
from the admin and git-runner tokens at startup. While `PLANE_IMAGE_BUILDS` is
off, claim is closed with `409 OF_IMAGE_BUILDS_DISABLED`; the attempt-fenced
heartbeat, state, context, log, completion and terminal-report endpoints remain
available so an already claimed build can finish or report an explicit
cancellation.

Claim uses `FOR UPDATE SKIP LOCKED` and returns the only copy of the memory-only
push credential. Mutations and the compressed-context download carry the owning
`runnerId` and attempt (in the JSON body, or in `x-openflare-runner-id` /
`x-openflare-build-attempt` — equivalently query parameters — for the GET). A
stale runner, wrong attempt, expired lease or terminal build receives typed
`409 OF_BUILD_ATTEMPT_FENCED` and cannot heartbeat, transition state, stream the
context, write logs, complete or report failure. An expired first lease is
requeued once; an expired second lease fails the pending deployment with
`BUILD_LEASE_EXPIRED` without changing `active_deployment_id`.

Stage captures are bounded to 2 MiB per `(build, attempt, stage)`, redacted with
the attempt's memory-only push/build-secret values plus the plane credential
patterns, and are immutable once written. The claim payload also carries the
build's requested strategy preference (`auto`, `dockerfile` or `generated`),
the validated app-build overrides stored at enqueue, and any resolution an
earlier attempt already reported. The state endpoint accepts the runner's
resolved strategy (`dockerfile` or `generated`), a bounded detection result
(16 KiB stored JSON) and the rendered effective Dockerfile (256 KiB cap);
both are redacted with the attempt's memory-only credential material before
storage, and malformed or oversized values are refused with typed
`400 OF_BUILD_DETECTION_INVALID` / `413 OF_BUILD_*_TOO_LARGE` errors without
mutating the build. Completion accepts only the exact team repository and
`build-<buildId>` tag, verifies the tag manifest through the injected verifier
and team read credential, and either fails the build or atomically activates
the digest deployment and publishes the cell revision. Successful completion
is audited as `container.build.complete`; terminal runner failure is audited
as `container.build.fail`. Both use the internal system actor
`image-build-runner`. High-volume claim, heartbeat, state, context and log
plumbing is not audited per request, but credential failures are rate-limited
audit events. The behavior and negative credential matrix are pinned by
`imageBuilds.e2e.test.ts` and `imageBuilds.test.ts`.

## System build-registry credentials

The plane mints one hidden `build_registry_pull` row per team in
`plane_registry_credentials`, scoped to `<teamId>/`. It is not a new route:
`GET /api/v1/teams/:teamId/registry-credentials` filters it out, and
`GET`/`PATCH`/`DELETE .../registry-credentials/:ref` answer the same
`404 OF_REGISTRY_CREDENTIAL_NOT_FOUND` as a missing row. A container deployment
may still name the hidden ref in `imageCredentialRef`; the ownership lookup is
team-scoped, so another team's ref is `422 OF_REGISTRY_CREDENTIAL_NOT_FOUND`
and a team credential can never pull another team's repository. The push
credential is returned only by the trusted-runner `/api/internal/image-builds`
claim, never by the management API, and is derived from the same revision.
Pinned by `authz.e2e.test.ts`, `imageBuilds.e2e.test.ts` and
`standaloneContainers.e2e.test.ts`.

## Build-registry credential revision lookup

`GET /api/internal/build-registry/credential-revisions/:teamId` is an internal
shim endpoint, not a management operation. It accepts only a bearer token
derived with the domain-separated HMAC context
`openflare-build-registry-revision-lookup/v1` from the shared build-registry
credential secret. The master token, wildcard API keys, member credentials and
worker tokens are all refused with `401 OF_BUILD_REGISTRY_REVISION_UNAUTHORIZED`;
the positive and negative boundary is pinned by `authz.e2e.test.ts` and
`internal/buildRegistryRevisionRoutes.test.ts`.

The endpoint exists so the registry shim can enforce revocation without holding
a control-plane database credential. It reads only the integer `revision` of
the team's hidden `build_registry_pull` row and returns revision 1 when that
row does not exist yet (the first build claim precedes completion-time row
creation). Passwords, ciphertext, credential refs and other team data are never
returned. The shim re-checks this current revision for pull and push passwords,
password-grant token issuance and every bearer-token use; a rotation therefore
retires older revisions immediately while other teams keep their own revision.

## Container build cancellation

`POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/deployments/:deploymentId/cancel`
is a container write operation: API keys need `containers:write`; members must
be `deployer` members of the team in the URL with
`allow_member_container_deploy` enabled; worker tokens are not admitted. The
container and deployment ids are resolved only inside the team, cell and
container name from the URL, so a foreign deployment answers the same 404 as a
missing one. `containers.build.cancel` is the step-up action.

A queued build is terminally `CANCELED` in the same transaction as the audit
row. A claimed build records `cancel_requested_at` and returns `202`; the
runner terminal report is still required, and lease expiry is the backstop if
the runner disappears. Once activation has committed the route returns
`409 OF_BUILD_TERMINAL` and rollback is the recovery path. The route remains
available when the plane-wide build flag is off because explicit cancellation
of an in-flight build is part of disabling the feature safely. Cancellation is
audited as `container.build.cancel`; the sweeper uses the same action with the
internal system actor `image-builds-disabled` when it cancels queued builds
after the flag is disabled. Negative authorization cases are pinned by
`authz.e2e.test.ts`.

## Upload-backed container deployments

`POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/deployments` is the
existing container deployment route and keeps the existing container boundary:
API keys need `containers:write`; members must be `deployer` members of the
team in the URL with `allow_member_container_deploy` enabled; worker tokens are
not admitted. When the JSON body carries `source.upload`, the route enqueues a
build instead of activating an image. Authorization runs before upload lookup,
and the upload id is then resolved only inside the team, cell and container
name from the URL. Unknown or foreign upload ids are
`404 OF_BUILD_CONTEXT_NOT_FOUND`; expired contexts are
`410 OF_BUILD_CONTEXT_EXPIRED`.

The enqueue route is closed with `409 OF_IMAGE_BUILDS_DISABLED` unless
`PLANE_IMAGE_BUILDS=1`, and still requires the cell `standaloneContainers`
capability before any build row is written. A successful enqueue is audited as
`container.build.enqueue` with build, deployment, upload digest, strategy and
supersede metadata. Negative authorization cases are pinned by
`authz.e2e.test.ts`; enqueue behavior is pinned by
`containerUploads.e2e.test.ts`.

The source may also carry `strategy` (`auto` by default, `dockerfile` or
`generated`) and app-build `overrides` (framework, install/build/start
commands, output directory, port, runtime version). Overrides are validated
with the `openflare-app-build` package validator before anything is queued;
invalid values return `400 OF_BUILD_OVERRIDES_INVALID` with the package
validator's message. The normalized overrides and any requested framework are
stored on the build row and echoed in the enqueue response and in each
deployment's linked `build` summary; override command values are never
written to the audit event (only the field names are).

## Effective Dockerfile download

`GET /api/v1/cells/{cellId}/teams/{teamId}/containers/{name}/deployments/{deploymentId}/dockerfile`
serves the exact Dockerfile bytes the runner reported for one build-backed
deployment (`text/plain` attachment, `no-store`). It follows the container
read boundary like the deployment list and build logs: API keys need
`containers:read` or `containers:write`, members need any grant on the team
in the URL (viewers included), and worker tokens are not admitted. An unknown
deployment is `404 OF_DEPLOYMENT_NOT_FOUND`; a deployment whose build has not
reported an effective Dockerfile yet is
`404 OF_BUILD_EFFECTIVE_DOCKERFILE_NOT_FOUND`. Pinned by
`imageBuilds.e2e.test.ts` and `authz.e2e.test.ts`.

## Container sealed build environment

`GET`, `PUT` and `DELETE
/api/v1/cells/:cellId/teams/:teamId/containers/:name/build-environment[/:variableName]`
sit under the `containers` API-key resource like every other container route:
reads need `containers:read` or `containers:write`, and the `PUT`/`DELETE`
mutations need `containers:write`. Members use the same container allow-list:
any grant of the URL team reads, and only a `deployer` with
`allow_member_container_deploy` enabled writes. Members of another team,
worker tokens and non-container keys are refused.
`containers.build_environment.set` and `containers.build_environment.delete`
are the step-up actions for the mutations.

The stored value is the per-app build environment sealed with
`SecretsCipher` on the container row, reusing the Worker git build
environment shape: reads return secret names only (`{name, secret: true}`)
and non-secret values, an omitted secret value on write keeps the stored
one, and writes are revision-checked with `If-Match`. Secret values never
appear in API responses, on a `plane_image_builds` job row, in stage logs or
in audit events; the build-runner claim is the only place a value is
decrypted, into its memory-only `buildEnvironment` block, and stage-log
redaction keys off those claimed values. A build argument whose name
collides with a sealed secret name is refused with
`400 OF_BUILD_ARG_SECRET_COLLISION` before any build is superseded or
inserted. Pinned by `authz.e2e.test.ts` and
`containerBuildEnvironment.e2e.test.ts`.

## Container build logs

`GET /api/v1/cells/:cellId/teams/:teamId/containers/:name/deployments/:deploymentId/logs`
and the detail route
`.../deployments/:deploymentId/logs/:attempt/:stage` sit under the `containers`
API-key resource: both need `containers:read` or `containers:write`. Members
reach them through the same container allow-list as the deployment list: any
grant reads, and a member of another team, a worker token and a non-container
key are refused. The deployment id is resolved only inside the container named
in the URL, so another team's, cell's or container's deployment answers
`404 OF_DEPLOYMENT_NOT_FOUND` without confirming that it exists. A deployment
without a linked image build answers `404 OF_BUILD_NOT_FOUND`.

The detail route returns only the stored capture, which the trusted runner
write path already redacted, plus its `truncated` flag; the build context,
secret values and push credentials are never included. Build logs can contain
tenant code output, so the routes are never public and keep the plane's
`Cache-Control: no-store`. Stage rows are deleted with their build row, so log
retention follows the build-retention policy. Pinned by
`containerBuildLogs.e2e.test.ts` and `authz.e2e.test.ts`.

## Container upload detection preview

`GET /api/v1/cells/:cellId/teams/:teamId/containers/:name/uploads/:uploadId/detection-preview`
uses the same authorization as the upload route, even though it is a GET: the
API key needs `containers:write`, and a member must be a `deployer` of the team
in the URL with `allow_member_container_deploy` enabled. Viewers, other-team
members, worker tokens and read-only or non-container keys are refused. The
upload id is resolved within the team, cell and container name from the URL; an
upload id owned by another team or container is `404 OF_BUILD_CONTEXT_NOT_FOUND`,
so the refusal does not reveal whether it exists. An expired upload is
`410 OF_BUILD_CONTEXT_EXPIRED` and the route is closed with
`409 OF_IMAGE_BUILDS_DISABLED` unless `PLANE_IMAGE_BUILDS=1`.

The route streams the stored gzip tar through a bounded parser and captures only
the detector's allowlisted root files plus the root `Dockerfile`; it never
extracts the archive to disk. Malformed input is `400 OF_BUILD_CONTEXT_INVALID`
and an archive that exceeds the expanded-byte or entry caps is
`413 OF_BUILD_CONTEXT_TOO_LARGE`. The inflation work itself is bounded: previews
run under process-wide, per-principal and per-team concurrency caps (excess
previews refuse `429 OF_BUILD_CONTEXT_DETECTION_BUSY`), one preview has an
overall deadline (`504 OF_BUILD_CONTEXT_TIMEOUT`), and a client disconnect
cancels the inspection (`499 OF_BUILD_CONTEXT_CANCELLED`) — the bounds are
deployment configuration (`PLANE_CONTAINER_UPLOAD_DETECTION_*`), not caller
input. Pinned by `containerUploads.e2e.test.ts`, `containerUploadDetection.test.ts`,
`admin/containerUploads.test.ts` and `authz.e2e.test.ts`.

## Container exec

`/api/v1/cells/:cellId/teams/:teamId/containers/:name/exec` (start, list) and
`.../exec/:execId` (status and output) sit under the `containers` API-key
resource like every other container route: starting an operation needs
`containers:write`, listing and reading need `containers:read` or
`containers:write`. Members reach them through the container allow-list in
`authorizeMember`: any grant reads, and a `deployer` starts operations only
when the team allows member container deploys. Worker tokens are not on the
allow-list.

Only fixed read-only templates run (`readFile`, `listDirectory`,
`postgresDump`); there is no shell and no arbitrary argv, and paths under
`/proc`, `/sys`, `/dev` and `/run/secrets` are refused. The output can still
be sensitive application data, up to a whole database dump, so the list
response never carries it: only `GET .../exec/:execId` returns the output.
Starting an operation and reading its output are the `containers.exec`
step-up action (sensitive reads, Recommended `grace`). Every start is audited
as `container.exec` with the command template. Pinned by
`containerExec.e2e.test.ts` and `stepUp.unit.test.ts`.

## Template database password reveal

`POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/secrets/:key/reveal`
is a sensitive read expressed as POST so browsers never cache or prefetch the
secret. Because it sits under the container route template, the existing
scope matrix already classifies it as `containers:write`; API keys without
that scope receive 403. Members follow the same container allow-list as other
writes: only a `deployer` of the team in the URL, and only while the team's
`allow_member_container_deploy` is enabled. Viewer members and worker tokens
receive 403.

The handler serves only the platform-generated password of a container that
still carries `template_id`, and only when `:key` equals that template's
`password.env`. Non-template containers, user-created secrets, other keys and
cross-team containers all answer 404 without confirming which part mismatched.
The response is the one secret value plus connection strings rendered with it,
marked `cache-control: no-store`; ordinary list/detail responses continue to
mask the password.

The route is the `containers.secret.reveal` step-up action (sensitive reads,
Recommended `grace`). A successful reveal is audited as
`container.secret.reveal` with the actor, team, container id/name and secret
name only; the value never appears in audit details, logs, notifications or
error messages. Pinned by `standaloneContainers.e2e.test.ts` and
`stepUp.unit.test.ts`.

## Staged container volume restores

`POST /api/v1/backups/volumes/:volumeId/backups/:backupId/restore`,
`GET /api/v1/backups/volumes/:volumeId/restores`,
`GET /api/v1/backups/volumes/:volumeId/restores/:restoreId` and
`POST /api/v1/backups/volumes/:volumeId/restores/:restoreId/apply` use the
`backups` resource segment: API keys need `backups:write` for prepare/apply and
`backups:read` for status reads; worker tokens are not admitted. Prepare and
apply are separate step-up actions (`backups.volume_restore.prepare`, high, and
`backups.volume_restore.apply`, critical). Apply additionally requires
`confirm: true` and the exact current `stageId`, so the acknowledgement is
bound to the validated stage rather than to a bare boolean.

The cell download-url endpoint is not an operator authorization surface. It is
under the existing per-cell pull token, accepts only the authenticated cell
that owns the still-pending prepare op, and returns one short-lived presigned
GET for the exact backup object. The URL is never persisted in the op payload,
restore row or audit details. Runtime execution remains fail-closed behind the
`containerVolumeRestore` capability. Prepare is audit-recorded as
`backup.volume_restore.prepare`, apply as `backup.volume_restore.apply`, and
cell completion/failure/download-url issuance have cell-actor audit rows.

## Container cross-cell migrations

`POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/migrations` (create
or resume a migration),
`GET .../containers/:name/migrations/:migrationId` (state and step
evidence), `POST .../migrations/:migrationId/rollback` (request pre-cutover
rollback) and `POST .../migrations/:migrationId/confirm-cutover` (confirm
cutover) sit under the `containers` API-key resource like every other
container route: mutations need `containers:write`; the read needs
`containers:read` or `containers:write`. Members use the same container
allow-list as deployments: any grant of the URL team reads, only a
`deployer` with `allow_member_container_deploy` enabled writes, and a
member of another team reaches nothing. Worker tokens are not on the
allow-list. A migration id is always resolved within the container named in
the URL, so another container's migration answers
`404 OF_CONTAINER_MIGRATION_NOT_FOUND`.

Plan creation validates the request, persists a `planned` migration and
freezes container mutations while the migration is active. Validation
requires a fully frozen active deployment: legacy (unfrozen) or incompletely
frozen deployments are refused with
`409 OF_CONTAINER_MIGRATION_DEPLOYMENT_NOT_FROZEN`, and the target cell is
preflighted (exists, `ACTIVE`, `standaloneContainers`, `containerTcpPorts`
when the frozen spec has tcp ports, `containerExec` when it has volumes, a
public TCP pool when the container exposes ports, a registered edge endpoint
when verified hostnames exist, a free team/cell/name allocation, and no
source-cell service-binding consumers). A frozen spec with volumes also
requires the full volume path to be ready before anything is frozen: the
source cell's `containerStoppedVolumeArchive` and `containerVolumeBackup`
capabilities, the target cell's `containerVolumeRestore` capability,
configured age backup recipients, and an enabled backup destination per
volume. A missing cell capability refuses the request with
`409 OF_CELL_CAPABILITY_MISSING`; missing encryption or destination support
keeps its specific 409 (`OF_CONTAINER_MIGRATION_BACKUP_ENCRYPTION_UNSUPPORTED`
or `OF_CONTAINER_MIGRATION_BACKUP_DESTINATION_UNSUPPORTED`) before a migration
row exists, and the quiesce executor re-checks the same readiness
immediately before stopping the source so the source keeps serving when a
capability or destination disappeared after planning. It also runs the
rollback planner: the frozen image must be re-pullable or rebuildable for the
target and the source container must still be present for an in-place restore,
otherwise the request answers `409 OF_CONTAINER_MIGRATION_NOT_ROLLBACKABLE`
with the planner reason. The caller key remains the idempotency key:
replaying it against the same target resumes the existing migration (`200`
with `resumed: true`); reusing it for a different target is
`409 OF_CONTAINER_MIGRATION_CALLER_KEY_CONFLICT`, and a different active
migration is `409 OF_CONTAINER_MIGRATION_ACTIVE_EXISTS`. Target preparation
runs as a server-minted `CONTAINER_MIGRATION_PREPARE` cell operation; the
cell returns only the ephemeral recipient public key and readiness evidence,
and the private key never enters plane storage or op payloads.

Confirming cutover is bound to the planned endpoint diff: the caller sends
the `endpointDiffDigest` returned by the read, and when the public TCP
address changes must also send `acknowledgeEndpointChange: true`. Rollback
is reachable only before `cutover`; both transitions that violate the state
machine answer `409 OF_CONTAINER_MIGRATION_INVALID_TRANSITION`. The step-up
actions are `containers.migration_create` and
`containers.migration_rollback` (operations category containers, Recommended
`off`) and `containers.migration_cutover_confirm` (destructive, Recommended
`grace`). Every transition also writes the append-only migration event and a
platform audit event (`container.migration.state`) carrying the actor, team,
container and cell ids and, for cutover, the confirmation digest — never
secret material. Pinned by `containerMigrations.e2e.test.ts`,
`containerMigrationDriver.test.ts`, `containerMigrationStore.test.ts` and
the migration block in `authz.e2e.test.ts`.

## Lost-cell container disaster restore

`POST /api/v1/cells/:cellId/declare-lost` is a cell administration mutation
outside the team resource model: API keys need `cells:write`, member grants do
not make it team-accessible, and worker tokens are not admitted. It is the
critical step-up action `cells.declare_lost` in the destructive category
(Recommended `grace`, like `cells.delete`); reactivating a LOST cell stays on
`cells.status.set`. The request must carry the operator's freshness fence
(`expectLastPollBefore`) and reason; a cell observed after that fence is
refused with `409 OF_CELL_LOST_FRESHNESS_MISMATCH`, and a fence later than the
control plane clock (which would fence nothing) with
`400 OF_CELL_LOST_FENCE_IN_FUTURE`. The fence is advisory: `last_poll_at` is
throttled and best-effort, so passing it does not prove the cell is down, and
the operator must confirm the loss out of band. A successful declaration
is audit-recorded as `cell.declare_lost` with the actor, reason, freshness
fence and publication revision, never secret material. While the cell is
`LOST`, desired state is an empty complete replacement and the internal
render-inputs projection is empty too. Every other cell-credential internal
route (`/api/internal/clusters/:clusterId/of/*`: R2 mount credentials,
bundles, assets, D1 ops and writer promotion, alarms, cell ops, volume
backups and restores, artifacts, telemetry) refuses the cell token with
`403 OF_CELL_LOST`; only `desired`, `desired/ack` and the empty `render-inputs`
still answer, so the cell can converge on the empty projection. The cell
credential therefore receives no decrypted workload secrets or tenant data;
setting the cell `ACTIVE` again republishes the real projection and restores
that trusted-side channel. The deliberate clear is audit-recorded as
`cell.clear_lost` with the actor, original loss reason and publication
revision when the transition publishes one; the DRAINING detour cannot bypass
that audit. Pinned by `cellsLost.e2e.test.ts`.

`POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/restore-elsewhere`
sits under the `containers` API-key resource like every other container
mutation: API keys need `containers:write`; members follow the same container
deployment allow-list as other writes; worker tokens are not admitted. It is
the critical step-up action `containers.restore_elsewhere`. The route is
refused unless the source cell is `LOST`, and `confirmDataLossSince` must be
the exact recovery point of the backups that will be restored. It seeds a
durable migration at `moving-data`; the data move, target deployment
verification, endpoint-diff-bound automatic cutover and rollback evidence are
then the migration driver's responsibility rather than a separate restore
path. Creation is audit-recorded as `container.restore_elsewhere` with the
actor, team, container id/name, source and target cells, migration id,
recovery point and backup ids/finish times — no backup object keys, encrypted
payload metadata, or secret values. Pinned by
`containerRestoreElsewhere.e2e.test.ts` and `stepUp.unit.test.ts`.

## Container stop and start

`POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/stop` and
`POST .../containers/:name/start` sit under the `containers` API-key
resource like every other container mutation: API keys need
`containers:write` (a `containers:read` key answers 403). Members use the
same container allow-list as deployments and restart: any grant of the URL
team reads, only a `deployer` with `allow_member_container_deploy` enabled
writes, and a member of another team reaches nothing. Worker tokens are not
on the allow-list. The step-up actions are `containers.stop` (medium) and
`containers.start` (low) in the containers category.

Stop is refused before any mutation when the cell lacks the
`containerStoppedState` capability (`409 OF_CELL_CAPABILITY_MISSING`), when
the container is already stopped
or not `ACTIVE`, and while a cross-cell migration is active (`409
OF_CONTAINER_MIGRATION_ACTIVE_EXISTS`); start is refused unless the
container is `STOPPED` (and likewise during an active migration). Neither
route creates a deployment: stop renders the retained deployment with
`stopped: true`, and start restores it unchanged. Both transitions write a
platform audit event (`container.stop` / `container.start`) carrying the
actor, team, container id and active deployment id — no secret material.
Pinned by `standaloneContainers.e2e.test.ts` (including the API-key scope
and member-role cases) and `stepUp.unit.test.ts`.

## Adding a route

- Put the resource name as a literal segment in the template, e.g.
  `/api/v1/cells/:cellId/kv/...`. A route without one is master-only by
  default.
- If the route returns secret material or changes another principal's
  access, add its distinguishing literal segment to `MASTER_ONLY_SEGMENTS`
  and a case to `authz.e2e.test.ts`.
- Mutations are audited automatically (`auditMiddleware`, see
  [audit-log.md](audit-log.md)); add an `ACTION_OVERRIDES` entry when the
  template-derived action name would be vague, and pass ids minted inside the
  handler through `auditHint`. Never put credential values in audit details.
- Member and worker-token access is an allow-list in their authorizers. New
  routes are not reachable by those principals unless added there
  explicitly.
