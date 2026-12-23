# Extensions

Extensions are out-of-process controllers that extend OpenFlare without putting
code inside the plane process or image. The plane owns resources, primitives and
correctness; an extension registers with the plane, observes state and calls
scoped primitives with a credential bound to one extension id. Extensions never
write the plane database directly.

The reference implementation is [`contrib/extension-hello`](../contrib/extension-hello),
a minimal TypeScript extension that exercises every extension API surface. The
HTTP contract test suite in `apps/plane/src/extensionsContract.e2e.test.ts` runs
that example against a real plane (backed by Postgres) in the regular CI test
lane and fails on any breaking change to `extensionApi: v1`.

## Concepts

| Surface      | What the plane provides                                                                                                                                                                                                  |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Identity     | A stable installation id. Extension credentials are scoped API keys bound to one extension id.                                                                                                                           |
| Registration | `plane_extensions`: id, display name, version, extension API version, manifest JSON, health status and last heartbeat.                                                                                                   |
| Credentials  | Scoped `ofk_` API keys created and revoked by the installation owner (master principal or admin session), with step-up action `system.extensions.credentials`.                                                           |
| Features     | Features declared in an extension manifest appear in the feature registry, scoped to the instance, default off, and unavailable with reason `extension_missing` while the owning extension is not registered or healthy. |
| Config       | An opaque per-extension JSON object stored by the plane, written by the owner and readable only by that extension.                                                                                                       |
| Events       | A cursor-based watch feed over plane audit events so controllers do not poll full resource lists.                                                                                                                        |
| UI           | The manifest declares navigation items and a UI base path; the reference extension serves one page for the console extension slot.                                                                                       |
| Install      | The updater installs and removes extensions as Compose services (separate follow-up); the plane never loads extension code.                                                                                              |

Invariants:

- **Correctness stays in the core.** Fencing, compare-and-swap, placement and
  ACK-gated publication remain plane and runtime primitives. An extension that
  crashes or misbehaves can stop acting, but it cannot corrupt state and cannot
  affect running Workers or containers.
- **The plane never interprets extension configuration.** It stores,
  authorizes and hands it over.
- **Everything an extension does is audited** with the extension as the actor
  principal.
- **Compatibility is explicit.** An extension declares the `extensionApi` it
  supports; registration fails with a typed conflict outside the supported
  range. Within one major version the plane keeps the API backward compatible.

## Manifest v1

`POST /api/internal/extensions/register` carries the extension display
metadata and a strict manifest. Unknown fields are rejected with `400`, so a
typo never silently disappears. The schema and endpoint types are published by
`packages/control` (`openflare-control`) so extensions can depend on them
without importing plane internals.

```json
{
  "features": [
    {
      "id": "hello-labs",
      "displayName": "Hello Labs",
      "description": "Reference labs feature declared by the hello extension.",
      "stage": "labs"
    }
  ],
  "navItems": [{ "label": "Hello", "path": "/ext/hello" }],
  "uiBasePath": "/"
}
```

| Field        | Rules                                                                                                                                                                                                                                                                                                                                           |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `features`   | At most 16 declarations. `id` is a lowercase slug (`a-z`, `0-9`, `-`) and must not collide with a core feature id, another extension's feature, or a duplicate in the same manifest. `displayName` is 1–80 characters; optional `description` is up to 280; `stage` is `beta` or `labs` (default `labs`). Declared features always default off. |
| `navItems`   | At most 16 items with `label` (1–40) and a relative absolute `path` such as `/ext/hello`.                                                                                                                                                                                                                                                       |
| `uiBasePath` | A relative absolute path (default `/`) for the extension's UI page inside the console extension slot.                                                                                                                                                                                                                                           |

Registration is idempotent by extension id: re-registering the same id updates
its metadata and manifest, resets health to `healthy`, clears the status
reason and refreshes the heartbeat timestamp while preserving the original
`registeredAt`. A manifest feature id collision answers `409
OF_EXTENSION_FEATURE_CONFLICT`.

## Endpoints

All responses use the management API envelope (`{"data": ...}` on success and
`{"data": null, "error": {...}}` on failure) and `Cache-Control: no-store`.

### Owner management surface (master principal only)

| Operation         | Endpoint                                                           | Purpose                                                                                                                                                                    |
| ----------------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| List              | `GET /api/v1/system/extensions`                                    | List registered extensions with manifest, status and last heartbeat. A controller with no heartbeat for 90 seconds is reported as `offline`.                               |
| Deregister        | `DELETE /api/v1/system/extensions/{id}`                            | Delete the registration and its configuration, and revoke every credential bound to the id.                                                                                |
| Create credential | `POST /api/v1/system/extensions/{id}/credentials`                  | Body `{label?, scopes, expiresAt?}`. Returns the `ofk_` plaintext once. Scopes come from the API key scope vocabulary, including `extensions:read` and `extensions:write`. |
| Revoke credential | `DELETE /api/v1/system/extensions/{id}/credentials/{credentialId}` | Revoke one credential immediately.                                                                                                                                         |
| Set config        | `PUT /api/v1/system/extensions/{id}/config`                        | Body `{"config": {...}}`, an opaque JSON object up to 256 KiB. Returns `{updatedAt}`; the plane does not echo the value back through this surface.                         |

All owner routes are master-only; extension credentials and ordinary operator
API keys cannot call them, even with `*` or `extensions:write`.

### Extension internal surface (credential bound to one extension id)

| Operation       | Endpoint                                                | Required scope     |
| --------------- | ------------------------------------------------------- | ------------------ |
| Register        | `POST /api/internal/extensions/register`                | `extensions:write` |
| Heartbeat       | `POST /api/internal/extensions/heartbeat`               | `extensions:write` |
| Read own config | `GET /api/internal/extensions/{id}/config`              | `extensions:read`  |
| Watch events    | `GET /api/internal/extensions/events?cursor=0&limit=50` | `extensions:read`  |

Register body:

```json
{
  "id": "hello",
  "displayName": "Hello Extension",
  "version": "0.1.0",
  "extensionApi": "v1",
  "manifest": { "features": [], "navItems": [], "uiBasePath": "/" }
}
```

The credential is bound to `id`; a credential for `hello` cannot register
another id (`403 OF_EXTENSION_IDENTITY_MISMATCH`). Registration returns the
extension view plus `heartbeatIntervalMs` (30000) and `offlineAfterMs` (90000).

Heartbeat body `{status, statusReason?}` with status `healthy`, `degraded` or
`unhealthy` (default `healthy`); `statusReason` is up to 500 characters.
Heartbeating before registration answers `404 OF_EXTENSION_NOT_REGISTERED`.
A healthy heartbeat clears the stored reason.

Config read returns `{"config": {...}}` (default `{}`). The credential for
extension A asking for `/api/internal/extensions/B/config` is refused with
`403 OF_EXTENSION_SCOPE`, and the response never contains B's configuration.

Watch returns `{"events": [...], "cursor": "..."}`. `cursor` is an opaque
non-negative decimal string of the last delivered audit event id (default
`0`); pass it back to receive only newer events. `limit` is 1–100, default 50.
Each event has `cursor`, `type` (the audit action), `occurredAt`, `teamId`,
`actor {kind,id}`, `resource {kind,id}`, `outcome` and sanitized `details`.
Watch reads from the same append-only audit stream, so secrets never appear in
events and `details` are already redacted and bounded.

## Authentication and authorization

Extension credentials are API keys with the `ofk_` prefix stored only as a
SHA-256 hash, created for one extension id, and accepted with `Authorization:
Bearer <token>`. They are revocable individually, optionally expirable, and
revoked in bulk when the extension is deregistered. Expired or revoked tokens
answer `401 OF_EXTENSION_UNAUTHORIZED`.

An extension credential's resource scopes are chosen when the owner creates
it from the same scope vocabulary as operator API keys. It can reach only
operations admitted by those scopes, and never master-only routes such as API
key management, extension management, the audit log or cell render inputs.
Extension-declared features appear in `GET /api/v1/features` and are switched
like other optional features by the master principal with the usual
compare-and-swap revision; enabling one while its extension is missing answers
`409 OF_FEATURE_UNAVAILABLE` with reason `extension_missing`.

Step-up catalog entries (`system.extensions.credentials`, high risk;
`system.extensions.deregister`; `system.extensions.config.update`) bind the
owner routes for interactive sessions. Audit events name
`actor_kind = 'extension'` and the extension id for every request made with an
extension credential, including the internal endpoints; credential create,
revoke, register and deregister are audited explicitly. Periodic heartbeats are
liveness plumbing and do not create audit rows.

## Versioning and deprecation

The only supported version is currently `extensionApi: "v1"`. The manifest
version token is a major version (`v<number>`); registration with any other
value answers `409 OF_EXTENSION_API_UNSUPPORTED` with the supported range in
error details:

```json
{
  "error": {
    "code": "OF_EXTENSION_API_UNSUPPORTED",
    "message": "Extension API v2 is not supported",
    "details": { "supported": ["v1"], "extensionApi": "v2" }
  }
}
```

Within `v1`, additive changes (new optional manifest fields, new response
fields, new endpoints) are backward compatible; removing or changing an
existing field, status code, error code or authorization rule requires a new
major version. Old major versions stay supported until the deprecation policy
window ends: the plane announces the replacement in this document and in the
changelog, keeps accepting the old major for at least one minor release with a
deprecation notice in the registration response or error, and only then drops
it. The contract test suite is the executable guard for the current major.

## Security model

What an extension **can** do:

- call management API routes within the scopes of its credential;
- register itself, report health and declare optional `beta`/`labs` features;
- read the opaque configuration the owner stored for its own extension id;
- read the cursor-based event stream of sanitized audit events;
- serve UI pages that the console exposes under the extension slot.

What an extension **cannot** do:

- run code inside the plane process or image, or connect to the plane
  database directly;
- escalate its credential, create API keys, read another extension's
  configuration, or call master-only segments;
- affect running Workers or containers when it is offline or unhealthy, or
  bypass core fencing, compare-and-swap, placement and publication primitives;
- receive secret values through the event feed or write secret configuration
  into the audit log (configuration audit records key names only).

The plane validates every manifest, refuses unknown fields and feature-id
collisions, stores credentials hash-only, and keeps the owner and extension
surfaces separate. Manifest and endpoint types are published from
`packages/control`; the reference extension in `contrib/extension-hello` shows
the expected client shape.

## Reference example and contract tests

```sh
pnpm --filter openflare-extension-hello build
PLANE_URL=http://127.0.0.1:8787 EXTENSION_TOKEN=ofk_... \
  pnpm --filter openflare-extension-hello start
```

The example registers, heartbeats every 30 seconds, declares the `hello-labs`
labs feature, reads its config, watches events with a cursor and serves a UI
page plus `/healthz`. The CI contract suite
`apps/plane/src/extensionsContract.e2e.test.ts` runs it against a real plane
and covers the lifecycle, auth failures, scope denials, unsupported
`extensionApi`, manifest validation, cross-extension config isolation and
credential revocation.

The console extension UI proxy (`/ext/<id>/*` with a short-lived signed
identity header) and updater-managed Compose installation are the remaining
surfaces around this v1 contract; the manifest already carries the navigation
items and UI base path they consume.
