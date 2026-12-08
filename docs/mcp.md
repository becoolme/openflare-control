# MCP endpoint

The control plane exposes a Streamable HTTP Model Context Protocol endpoint at
`POST /mcp`. It is intentionally a small tool surface: MCP clients receive only
the `search` and `execute` meta-tools rather than one tool per management
route.

- `search` runs model-written JavaScript in a QuickJS sandbox with no network,
  process, filesystem, or host access. The sandbox receives `spec`, a catalog
  generated from the plane's registered Hono management routes plus the prose
  in `docs/management-api.md`.
- `execute` runs model-written JavaScript in a separate QuickJS sandbox. Its
  only privileged capability is `openflare.request()`, normally used as
  `await openflare.request({ method, path, query, body })`. The host validates
  that `path` stays under `/api/v1/`, injects the delegated management
  credential, calls the management router in-process, and bounds request count,
  body size, response size and execution time.

Tool code must evaluate to an async function, for example:

```js
;async () => spec.operations.filter((operation) => operation.tags.includes('workers')).slice(0, 10)
```

```js
;async () => await openflare.request({ method: 'GET', path: '/api/v1/cells' })
```

Do not put management credentials in tool code. `execute` never exposes the
credential to the guest isolate; it is added by the host bridge after the
guest constructs a request.

## OAuth

`/mcp` is an OAuth protected resource. Missing, invalid, expired, revoked or
wrong-audience bearer tokens receive an RFC 6750/RFC 9728-style challenge with
a `resource_metadata` URL. Discovery endpoints are:

- `GET /.well-known/oauth-protected-resource/mcp`
- `GET /.well-known/oauth-protected-resource` (compatibility alias)
- `GET /.well-known/oauth-authorization-server`
- `GET /.well-known/openid-configuration` (compatibility alias)

The plane implements OAuth authorization-code flow with mandatory PKCE S256,
refresh-token rotation and reuse detection, revocation, dynamic client
registration and the client ID metadata document form of public client
identification:

- `POST /oauth/register`
- `GET|POST /oauth/authorize`
- `POST /oauth/token`
- `POST /oauth/revoke`

The only supported OAuth scope is `mcp`. The authorization page asks for an
existing OpenFlare management credential. Accepted credentials are the master
admin token, an operator API key (`ofk_…`), a member credential (`ofm_…`) or a
worker token (`ofw_…`). A member credential is refused
(`OF_MEMBER_CREDENTIAL_REQUIRES_SESSION`) once the member has a second factor,
and confirming a factor revokes the member's existing MCP grants. OAuth therefore does not create a parallel permission
system: every executed management call is still authorized by the existing
management middleware as the delegated credential. API-key scope denials,
member team restrictions, worker-token restrictions, expiry and revocation are
preserved.

Model-written code can do anything the delegated management credential is
allowed to do through `openflare.request()`. Use a least-privilege scoped API
key for production MCP access; treat the master admin token as a local/testing
escape hatch rather than the normal delegated credential.

Non-master management credentials are encrypted with `PLANE_SECRETS_KEY`
before being stored in OAuth grant rows. Access/refresh tokens and
authorization codes themselves are stored only as SHA-256 hashes. Consumed
authorization codes have their delegated credential material cleared
immediately; revoked/expired token rows have it cleared by the maintenance
sweep. Token use re-checks that the underlying management credential is still
active. The master token itself is not stored.

Authorization codes are single-use. Replaying an otherwise valid consumed code —
including the loser of a concurrent valid exchange — revokes every token grant
minted from that code, including rotated descendants.

Refresh rotation preserves the original absolute refresh-grant expiry. Rotation
updates are conditional so concurrent use of one refresh token has exactly one
winner. Because the loser of that race is also proof of reuse, the winning grant
family is revoked rather than leaving concurrent use as a confusion/availability
edge case. If an already rotated refresh token is reused later, the plane treats
the grant family as compromised and revokes descendant tokens as well.

Clients registered with `client_secret_basic` must use the HTTP Basic
authorization header at the token/revocation endpoints; a body `client_secret`
is deliberately not accepted as a second authentication method. Client ID
metadata documents must be small (16 KiB or less) HTTPS JSON documents whose
`client_id` exactly matches the fetch URL. The plane does not follow redirects.
Its production fetch path resolves DNS inside the connect-time lookup used for
the actual TLS connection and requires every answer to be globally routable,
which closes the validate-then-fetch DNS-rebinding race. Direct non-public IP literals,
loopback/private/link-local/ULA/multicast/transition/documented non-global
ranges, common internal suffixes, oversized responses and slow responses are
rejected. This is defense in depth, not a replacement for egress policy: a
hostile public server is still an arbitrary remote endpoint chosen by the
client identifier.

## Configuration

| Variable                                         | Default   | Meaning                                                                                                                      |
| ------------------------------------------------ | --------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `PLANE_MCP_ENABLED`                              | `1`       | Set to `0` to disable `/mcp` and the OAuth endpoints.                                                                        |
| `PLANE_MCP_PUBLIC_URL`                           | unset     | Externally visible MCP endpoint URL. When set it must end in `/mcp`; access-token audience validation uses this exact value. |
| `PLANE_MCP_ALLOWED_ORIGINS`                      | empty     | Comma-separated additional browser origins allowed to call `/mcp`.                                                           |
| `PLANE_MCP_ACCESS_TOKEN_TTL_S`                   | `3600`    | OAuth access-token lifetime (60–86400 seconds).                                                                              |
| `PLANE_MCP_REFRESH_TOKEN_TTL_S`                  | `2592000` | Absolute refresh-grant lifetime. Rotation does not extend it.                                                                |
| `PLANE_MCP_RATE_LIMIT_WINDOW_MS`                 | `60000`   | Fixed-window size for MCP/OAuth IP rate limits.                                                                              |
| `PLANE_MCP_REGISTER_RATE_LIMIT`                  | `20`      | Dynamic-registration requests per client IP per window.                                                                      |
| `PLANE_MCP_AUTHORIZE_RATE_LIMIT`                 | `60`      | Authorization endpoint requests per client IP per window.                                                                    |
| `PLANE_MCP_TOKEN_RATE_LIMIT`                     | `120`     | Token endpoint requests per client IP per window.                                                                            |
| `PLANE_MCP_REVOKE_RATE_LIMIT`                    | `60`      | Revocation endpoint requests per client IP per window.                                                                       |
| `PLANE_MCP_RATE_LIMIT`                           | `240`     | `/mcp` requests per client IP per window, including invalid-token attempts.                                                  |
| `PLANE_MCP_TRUST_PROXY`                          | unset     | Set to `1` only when the plane is exclusively behind a trusted proxy that overwrites `X-Forwarded-For`.                      |
| `PLANE_MCP_SANDBOX_MAX_CONCURRENT`               | `4`       | Global concurrent QuickJS tool executions (1–128).                                                                           |
| `PLANE_MCP_SANDBOX_MAX_CONCURRENT_PER_PRINCIPAL` | `2`       | Concurrent QuickJS tool executions per delegated management principal; cannot exceed the global limit.                       |

Without `PLANE_MCP_PUBLIC_URL`, browser-originated MCP requests are limited to
loopback origins. This avoids trusting a DNS-rebinding attacker merely because
the hostile `Host` and `Origin` headers agree. Non-browser MCP clients normally
omit `Origin` and are unaffected. Production/browser deployments should set the
public URL or an explicit origin allowlist.

`PLANE_MCP_PUBLIC_URL` should be the URL clients actually use, including the
public scheme. Non-loopback HTTP URLs are rejected because the authorization
form accepts management credentials. Example behind HTTPS ingress:

```sh
PLANE_MCP_PUBLIC_URL=https://plane.example.com/mcp
```

Rate limits use the direct socket peer by default. If the plane sits behind a
reverse proxy, either enforce additional limits at that proxy or set
`PLANE_MCP_TRUST_PROXY=1` only when every request passes through a proxy that
overwrites (rather than merely forwards) `X-Forwarded-For`. Enabling it on an
open listener lets clients choose their own rate-limit bucket. When it is
disabled, spoofed forwarding headers are ignored.

The fixed in-process windows are protection against accidental abuse and small
single-source attacks. They are not a substitute for ingress/WAF limits: a
distributed attack can still create many client registrations or requests from
many IPs, and OAuth client rows currently have no expiry.

## MCP transport notes

The endpoint implements the stateless JSON response form of Streamable HTTP.
Clients should send:

```http
Accept: application/json, text/event-stream
Content-Type: application/json
MCP-Protocol-Version: 2025-06-18
```

Notifications and responses receive `202 Accepted`. Batch JSON-RPC is rejected
because this server has no protocol-level session or response-correlation
state. `GET /mcp` and `DELETE /mcp` return 405; this endpoint does not keep a
standalone SSE stream open. Supported protocol versions are `2025-03-26`,
`2025-06-18` and `2025-11-25` for basic request/response usage. Unsupported
versions receive HTTP 400 with JSON-RPC error code `-32022` and the supported
version list. The newer `2026-07-28` transport is intentionally not advertised
yet; accepting it without its per-request `_meta`/header semantics would be a
false compatibility claim.

## Operational limits

- Tool code: 64 KiB.
- Search timeout: 5 seconds.
- Execute timeout: 15 seconds. QuickJS currently runs on the Node.js event-loop
  thread, so a guest CPU loop can still block the process until the interrupt
  deadline. The concurrency and rate limits bound repetition but do not make
  this a hard isolation boundary; workers/threaded execution remains future
  hardening for hostile multi-tenant use.
- Execute calls at most 32 management API requests per tool invocation.
- At most 4 concurrent QuickJS executions process-wide and 2 per delegated
  principal by default; additional calls queue rather than each allocating another VM. The queue is
  bounded at 64 process-wide waiters, with at most twice the per-principal
  concurrency in queued waiters for any one principal.
- At most 128 unresolved sandbox host bridge operations (requests/sleeps) per
  tool invocation.
- Management request bodies: at most 1 MiB (the management API's own limit).
- Management response bodies read by the sandbox bridge: at most 512 KiB.
- Text tool output is capped by default at about 24,000 characters; callers can
  set `truncate:false` for a larger but still bounded 128,000-character result.
  Oversized JSON is shrunk structurally, so the emitted text remains valid
  JSON with explicit `--- TRUNCATED ---` markers instead of being cut mid-token.

These limits are defense in depth. They do not replace the management API's
authorization, validation and payload translation, all of which still run for
every `openflare.request()` call.
