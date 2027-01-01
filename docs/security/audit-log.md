# Audit log

The plane keeps one append-only table, `plane_audit_events`, recording every
security-relevant event on the management and trusted-runner APIs: who acted, what they did, to
which resource, from where, and whether it worked. Operators read it from the
console (**Audit log** in the side navigation) or through
`GET /api/v1/audit-events`.

## Event shape

| Column          | Meaning                                                                                                                                                      |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`            | Monotonic `bigserial`; also the pagination cursor.                                                                                                           |
| `occurred_at`   | Server time the event was written.                                                                                                                           |
| `actor_kind`    | `admin`, `api_key`, `member_key`, `mcp`, `member`, `worker_token`, `cell`, `git_runner`, `extension` or `system`.                                            |
| `actor_id`      | Non-secret identity: `master`, an API key id, a member API key id, a member login, a worker-token id, an MCP client id, an extension id. Empty when unknown. |
| `team_id`       | Team the action touched, when there is one. Kept after the team is deleted.                                                                                  |
| `action`        | Dotted name, e.g. `worker.deploy`, `api_key.revoke`, `team.member.grant`, `auth.failed`.                                                                     |
| `resource_kind` | What was acted on (`worker`, `worker.secret`, `api_key`, `member`, …).                                                                                       |
| `resource_id`   | The path parameters that name it (`cell/worker/KEY`, a key id, a login), minus the team.                                                                     |
| `outcome`       | `success`, `denied` (403) or `failed` (401, or a 4xx/5xx on a mutation).                                                                                     |
| `request_id`    | The inbound `x-request-id` when well-formed, otherwise a generated one; echoed on every `/api/v1` response.                                                  |
| `source_ip`     | Socket address, or the first `X-Forwarded-For` hop when `PLANE_TRUST_PROXY=1`. For MCP calls, the MCP caller's address.                                      |
| `details`       | Small sanitized JSON: method, route template, status, error code, and handler context such as scopes or labels.                                              |

## What is recorded

`auditMiddleware` (`apps/plane/src/audit.ts`) runs before the authorizers on
`/api/v1/*`, so it sees their verdicts:

- **Every mutation** (POST/PUT/PATCH/DELETE) — success or failure — under an
  action derived from the route template (`/cells/:c/teams/:t/workers/:n/secrets/:k`
  with PUT becomes `worker.secret.set`; a trailing verb such as `/deploy` becomes
  `worker.deploy`). Explicit names cover vaguer routes: `api_key.revoke`,
  `member.revoke`, `team.member.grant`/`revoke`, `cell.token.rotate`,
  `worker.hostname.claim`/`release`, `worker.activate`, `retention.prune`.
  Data-plane traffic (bundle and asset uploads, queue messages, analytics
  queries, previews) is skipped.
- **Every 403** as `outcome=denied`, on any method, attributed to the
  authenticated principal.
- **Every 401** as `auth.failed`, naming the rejected credential's owner when
  its hash matches a revoked or expired key, member credential or worker token
  (`details.reason`: `revoked_or_expired`, `revoked`, `login_mismatch`,
  `unknown_credential`, `missing_credential`). Capped at 300 events per
  minute per process; suppressed counts are logged.
- **Sensitive reads**: backup downloads, and member logins: a successful
  `GET /api/v1/identity` that carries `x-openflare-audit-login: 1` is recorded
  as `member.login`.
- **Legacy Basic sign-in**: `console.login.failed` (the deprecated
  `CONSOLE_LEGACY_BASIC_AUTH` gate compares the password in the console, so
  the console reports each counted failure, up to 300 per minute, with
  `details.reason` `invalid_credentials`, the client address as
  `details.clientIp`, and `lockedForSeconds` when the failure tripped its
  per-address backoff).
- **Console sign-in**: `auth.sign_in` (with the session's public id),
  `auth.sign_in_failed` (`details.reason`: `invalid_credentials` or
  `admin_sign_in_disabled`, plus `lockedForSeconds` when the attempt tripped
  the rate limit; the actor is named only when the login exists),
  `auth.sign_out` and `auth.session.revoked` (one session, or
  `revoke-others` with the count). The recorded address is the browser's, as
  relayed by the console. `auth.sign_in` carries `secondFactorRequired`.
- **Second factor**: `auth.mfa.enrollment_started`, `auth.reauth.failed`
  (a wrong current password when starting enrollment; `details.purpose`
  `enroll`), `auth.mfa.enrolled` (with the number of recovery codes issued,
  the new session's public id and the one it `replaced`; for a member also
  `mcpGrantsRevoked`, the MCP OAuth tokens and codes made from its credential
  that were revoked), `auth.member_credential.refused` (a member's `ofm_`
  credential used as a Bearer token or on the MCP authorize page after the
  member enrolled a factor: `details.reason` `second_factor_enrolled`, and
  `details.route` for the authorize page; capped per minute like
  `auth.failed`), `auth.mfa.removed`
  (`details.verifiedWith`, `lastFactor` and `sessionsRevoked`, the other
  sessions ended, which is 0 unless the last factor went; for a member also
  `mcpGrantsRevoked`), `auth.mfa.renamed` (a passkey's new and
  `previousNickname`), `auth.recovery_codes.regenerated`,
  `auth.recovery_code.used`, `auth.second_factor.succeeded` (method, the new
  session's public id and the one it `replaced`) and
  `auth.second_factor.failed` (`details.method`, `details.purpose`:
  `sign_in`, `enroll`, `remove` or `regenerate`, plus `lockedForSeconds` when
  the attempt tripped the limit; for a passkey `details.reason`:
  `unknown_challenge`, `unknown_credential`, `user_handle_mismatch`,
  `verification_failed` or `sign_count_regression`), `auth.second_factor.locked` (the
  account-wide attempt ceiling locked every address: `details.purpose`,
  `lockedForSeconds`, `strikes`). Step-up: `auth.step_up.succeeded`
  (`details.method`, `stepUpAction`, `resource` and `mode`; `always` means a
  single-use token was issued), `auth.step_up.failed` (as `auth.second_factor.failed`, with
  `details.purpose` `step_up` and `stepUpAction`) and `auth.step_up.denied`
  (a protected action refused with `OF_STEP_UP_REQUIRED`:
  `details.stepUpAction`, `mode` and `reason`, one of `never_verified`,
  `grace_expired`, `token_missing`, `token_invalid` or `member_credential`;
  capped per minute like `auth.failed`). `auth.mfa.reset` records a member reset by
  the admin (with the sessions revoked and `mcpGrantsRevoked`) and the break-glass reset of the
  admin (`actor_kind=system`, `actor_id=break-glass`,
  `details.severity=high`). Every passkey event carries `details.method`
  `passkey`, the passkey's `passkeyId` and `nickname` (the admin login is
  shared, so the nickname tells operators apart); a passkey used as proof is
  named by `verifiedWithPasskey` or `passkeyId`. Codes, secrets,
  `otpauth://` URIs, WebAuthn challenges, credential IDs and public keys are
  never recorded.
- **Extensions**: registration, deregistration and credential lifecycle are
  `extension.register`, `extension.deregister`, `extension.credential.create`
  and `extension.credential.revoke`. A request authenticated by an extension
  credential is attributed as `actor_kind=extension` with the bound extension
  id, including denied attempts to leave its scopes. Successful heartbeats are
  high-volume plumbing and are not individually stored; denied or invalid
  heartbeat attempts remain audited.
- **Git runner** callbacks `git_deploy.deploy` / `complete` / `fail` as
  `git_runner`. Image-build completion is `container.build.complete` and
  terminal runner-reported failure is `container.build.fail`, both with the
  internal system actor `image-build-runner`; the completion row commits atomically
  with the digest activation and carries no credential material. User cancellation
  is `container.build.cancel` with the calling management principal; cancellation
  by the disabled-feature sweeper uses the same action with system actor
  `image-builds-disabled`.
- **Audit exports** as `audit.export`, with the filters used.

Handlers that already run in a transaction call `recordAudit(c, event, client)`
so the event commits or rolls back with the change (containers, registry
credentials, projects). Handlers that mint ids or know names the middleware
cannot see call `auditHint(c, …)`: API key create/update, member API key create/revoke/policy/use-denied, CLI login approve
and exchange, member create and grants, worker create, hostname claims,
backups, worker tokens and team creation.

Calls made through the MCP server's `execute` tool are attributed to the MCP
client (`actor_kind=mcp`, `actor_id=<client id>`). In addition to the ordinary
mutation/403 audit events emitted by the management router, the MCP bridge
records one `mcp.execute` row for every management request it attempts,
including reads and requests denied before dispatch by the MCP operation
policy. These rows use `resource_kind=management_api` and contain only the
method, resolved route template, status, delegated principal in
`details.principal`, `details.via=mcp` and, for pre-dispatch refusals, a
stable reason. They never contain concrete paths, query values, request bodies
or response bodies. The MCP caller's address is used as `source_ip`. Rows for
pre-dispatch refusals (`operation_not_available_via_mcp`, `route_not_found`)
share a process-wide budget of 300 per minute, like credential failures, and a
suppressed count is logged when the budget is exceeded; dispatched requests
are always recorded.

The MCP `access-request` tool writes one `mcp.access_request` row attributed to
the MCP client, with `resource_kind=mcp_access_request` and a generated request
id as `resource_id`. Its details carry the delegated principal, the optional
operation id, scope, team, resource and the agent-supplied reason, all through
the normal redaction and size bounds. The tool never changes permissions and
returns only the request id and a review link to the audit log. Credential-shaped
request text is refused before the audit row is written.

The console reports events that never reach the plane through
`POST /api/v1/audit-events`, restricted to `console.*` and `update.*`
actions so it cannot forge plane history. Reporting requires the master
bearer token specifically — an admin console session, which may read the
log, is refused — so a non-owner platform admin cannot plant `console.*`
or `update.*` rows attributed to another operator.

## Secrets never reach the table

- Request bodies are never read by the middleware.
- Every `details` object passes `sanitizeDetails`: keys naming credentials
  (`password`, `token`, `secret`, `apiKey`, `authorization`, `value`, `code`, …)
  are replaced by `[redacted]` unless they are identifier-shaped (`tokenId`,
  `secretKeys`); strings shaped like OpenFlare tokens (`ofk_`/`ofm_`/`ofp_`/`ofw_`),
  `Bearer`/`Basic` headers or PEM private keys are redacted wherever they
  appear; strings are capped at 256 characters and the object at 4 KiB.
- `audit.e2e.test.ts` writes known secret values (worker secrets, a registry
  password, minted API keys, member credentials, worker tokens) and asserts
  none of them appears anywhere in the table.

## Append-only and retention

A trigger (`plane_audit_events_immutable`) rejects every `UPDATE` and every
`DELETE`. The only sanctioned deleter is the retention sweep, which sets the
transaction-local setting `openflare.audit_prune=on` and deletes in batches of
5,000 rows older than `PLANE_AUDIT_RETENTION_DAYS` (default `365`, max
`3650`, `0` keeps events forever). Deleting a team no longer deletes its audit
events.

The guard stops application bugs and casual tampering; a database superuser
can still drop the trigger. Ship exports to external storage when you need
tamper evidence beyond the database.

## Reading the log

`GET /api/v1/audit-events` requires the master token — no API key (even `*`),
member or worker token may read it. `audit-events` is a master-only segment
in the scope matrix and the route has its own token check.

| Parameter   | Meaning                                                       |
| ----------- | ------------------------------------------------------------- |
| `since`     | ISO-8601 lower bound (inclusive).                             |
| `until`     | ISO-8601 upper bound (exclusive).                             |
| `team`      | Team id.                                                      |
| `action`    | Exact action, or a prefix ending in `.*` (`api_key.*`).       |
| `actor`     | `kind:id` (`member:alice`), a kind (`api_key`), or a bare id. |
| `actorKind` | Actor kind.                                                   |
| `resource`  | `kind` or `kind:id`.                                          |
| `outcome`   | `success`, `denied` or `failed`.                              |
| `limit`     | Page size, default 100, max 1000.                             |
| `cursor`    | `data.nextCursor` from the previous page.                     |
| `format`    | `csv` or `json` streams every match (up to 1,000,000 rows).   |

CSV cells starting with `=`, `+`, `-`, `@` or a control character are
prefixed with `'` so spreadsheets do not evaluate them.

## Source addresses behind a proxy

Set `PLANE_TRUST_PROXY=1` (or the older `PLANE_MCP_TRUST_PROXY=1`) only when
the plane sits behind a proxy that **overwrites** `X-Forwarded-For`;
otherwise clients can forge their recorded address. Without it the socket
address is recorded, which behind the console proxy is the console's own
address.

## Known gaps

- API keys have no rotate endpoint; key changes are recorded as
  `api_key.update` (label, scopes, expiry).
- The plane has no backup restore endpoint, so restores are not audited.
- The console proxy forwards client `X-Forwarded-For` unchanged and does not
  yet report in-panel update triggers (`update.*`). Session sign-ins are
  recorded by the plane; failed logins in the deprecated
  `CONSOLE_LEGACY_BASIC_AUTH` mode are reported by the console as
  `console.login.failed`.
