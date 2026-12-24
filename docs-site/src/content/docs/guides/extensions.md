---
title: Extensions
description: Run an out-of-process extension against the OpenFlare plane. Covers the v1 manifest, registration, heartbeats, feature declarations, configuration, the event watch, authentication, versioning and the security model.
---

An extension is an out-of-process controller. It runs as its own service,
releases on its own schedule and talks to the plane over HTTP with a
credential bound to one extension id. The plane never loads extension code,
and an extension never writes the plane database. If an extension crashes or
misbehaves, it stops acting; it cannot corrupt plane state and it does not
affect running Workers or containers.

This page describes extension API v1 (`extensionApi: 1`) as the plane
implements it. The reference extension is
[`contrib/extension-hello`](https://github.com/becoolme/openflare-control/tree/main/contrib/extension-hello), and the contract
suite `apps/plane/src/extensionApiContract.e2e.test.ts` runs it against a real
plane and Postgres in the regular plane test job.

## Concepts

| Term          | Meaning                                                                                                                                                                                          |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Extension id  | A lowercase slug (`a-z`, `0-9`, `-`, at most 64 characters). It names the extension in the registry, in feature ids and in its credentials.                                                      |
| Credential    | An `ofk_` token minted by the installation owner and bound to one extension id. It authenticates the extension channel and carries ordinary API-key scopes for the management API.               |
| Registration  | The extension's row in the plane registry: display name, version, API major, manifest, health status and last heartbeat. Registering again updates it in place.                                  |
| Heartbeat     | A periodic health report. A registered extension with no heartbeat or registration for 90 seconds reads as `offline`.                                                                            |
| Manifest      | The declarative part of registration: optional features, navigation items and a UI base path.                                                                                                    |
| Feature       | A `beta` or `labs` switch declared in the manifest. It joins the plane feature registry as `ext.<extensionId>.<name>`, instance scoped and off by default.                                       |
| Configuration | Opaque values (up to 64 KiB each) that the owner stores for one extension. The plane encrypts them at rest, never interprets them and returns the plaintext only to that extension's credential. |
| Watch         | The cursor-based plane event feed (`GET /api/v1/watch`) shared with other API clients; an extension uses it with the `events:read` scope.                                                        |

## Types and schema

The v1 wire schemas live in the `openflare-control` package and are what the
plane itself validates with:

```ts
import {
  ofExtensionRegisterInput, // zod schema of the register body
  ofExtensionHeartbeatInput, // zod schema of the heartbeat body
  type OfExtensionManifestV1,
  type OfExtensionRegisterV1Result,
  type OfExtensionFeaturesV1Result,
  type OfExtensionConfigV1Result,
  ofExtensionRegisterV1JsonSchema, // JSON Schema of the register body
} from 'openflare-control/extension-api'
```

Extensions in other languages can generate types from
`ofExtensionRegisterV1JsonSchema()`. A copy of its output is pinned in
`packages/control/test/extensionApi.v1.schema.json`; the package tests fail if
the schema changes without that file changing too.

## Lifecycle

1. **Provision.** The owner mints a credential for the extension id with
   `POST /api/v1/system/extensions/{id}/credentials`. The id does not have to
   be registered yet. The token is returned once.
2. **Configure (optional).** The owner stores configuration values with
   `PUT /api/v1/system/extensions/{id}/config/{key}`.
3. **Register.** The extension starts and sends its manifest to
   `POST /api/internal/extensions/register`. A new registration starts with
   status `offline` until the first heartbeat.
4. **Run.** The extension sends a heartbeat at least every 90 seconds (the
   reference extension uses 30), reads its feature state and configuration,
   and follows the watch feed if it needs plane events.
5. **Shut down.** The extension reports `offline` in a final heartbeat. If it
   disappears without one, it reads as `offline` 90 seconds after its last
   heartbeat.
6. **Deregister.** `DELETE /api/v1/system/extensions/{id}` removes the
   registry row and revokes every credential of that id in one transaction.
   Stored configuration is kept until the owner deletes it.

## Manifest v1

```json
{
  "id": "hello",
  "displayName": "Hello",
  "version": "0.1.0",
  "extensionApi": 1,
  "manifest": {
    "features": [
      {
        "id": "greeting",
        "stage": "labs",
        "name": { "en": "Hello greeting", "zh-CN": "问候示例" },
        "description": { "en": "Example labs feature declared by the hello extension." },
        "navItems": ["hello"],
        "consoleRoutes": ["/ext/hello/"]
      }
    ],
    "navItems": [{ "id": "hello", "label": "Hello", "path": "/ext/hello" }],
    "ui": { "basePath": "/ext/hello" }
  }
}
```

Every object is strict: an unknown field at any level is rejected with `400`,
so a typo never disappears silently.

| Field                      | Rules                                                                                                                                               |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                       | Extension id. Must equal the id the credential is bound to.                                                                                         |
| `displayName`              | 1–120 characters.                                                                                                                                   |
| `version`                  | 1–80 characters, free form (the extension's own release version).                                                                                   |
| `extensionApi`             | Integer protocol major. This plane accepts `1`.                                                                                                     |
| `features`                 | Up to 100. Defaults to `[]`.                                                                                                                        |
| `features[].id`            | A local slug (`greeting`) or the full id `ext.<extensionId>.<name>`. Any other dotted form is rejected. Both forms name `ext.<extensionId>.<name>`. |
| `features[].stage`         | `beta` or `labs`.                                                                                                                                   |
| `features[].name`          | Localized text: 1–20 locale tags (`en`, `zh-CN`, ...) mapping to 1–80 characters.                                                                   |
| `features[].description`   | Localized text, up to 500 characters per locale.                                                                                                    |
| `features[].navItems`      | Ids of entries in the manifest's `navItems`. Defaults to `[]`.                                                                                      |
| `features[].consoleRoutes` | Console route templates, all under `/ext/<extensionId>/`. Defaults to `[]`.                                                                         |
| `navItems`                 | Up to 100 of `{ id, label (1–80), path, icon? }`. `path` is an absolute URL path without empty or `..` segments. Defaults to `[]`.                  |
| `ui.basePath`              | Optional absolute URL path under which the extension serves its UI.                                                                                 |

The plane also rejects (`400 OF_EXTENSION_MANIFEST_INVALID`) an extension id,
feature name or nav item id that collides with a core feature id, and duplicate
feature or nav item ids within one manifest. A feature and a nav item may share
an id. The register body is limited to 256 KiB.

The plane validates and stores `navItems`, `consoleRoutes` and `ui.basePath`
and returns them with the feature registry. The console does not render
extension pages in this release, so an extension serves its UI from its own
HTTP server, as the reference extension does.

## Authentication

Extension requests send `Authorization: Bearer ofk_<48 hex>`.

- The `/api/internal/extensions/*` channel accepts only credentials bound to
  an extension id. The master admin token, console sessions and operator API
  keys are refused with `401`, as are revoked or expired credentials. The
  extension id always comes from the credential; a request cannot name a
  different one.
- On the management API (`/api/v1/*`) an extension credential is an ordinary
  scoped API key: it passes the same scope matrix as operator keys, so it can
  do exactly what its scopes allow (for example `events:read` for the watch).
  Requests are attributed to the extension in the audit log.
- Extension inventory, credentials and configuration
  (`/api/v1/system/extensions*`) are owner surfaces. They require the master
  admin token or an admin console session; no API key reaches them, including
  `*` keys. In an interactive session, minting or revoking a credential,
  deregistering and writing or deleting configuration need step-up
  (`system.extensions.credentials`, `system.extensions.deregister`,
  `extension_config.set`, `extension_config.delete`).

## Extension endpoints

All responses use the management API envelope: `{"data": ...}` on success,
`{"data": null, "error": {"code", "message", ...}, "errorId"}` on failure.
Planes may add response fields within v1, so clients must ignore fields they
do not know.

### `POST /api/internal/extensions/register`

Body: the register object above. Registering is idempotent per id: it replaces
display name, version, API major and manifest and refreshes the last-seen
time, while `registeredAt`, health status and status reason are kept.

```json
{
  "data": {
    "installationId": "inst_…",
    "extensionApi": 1,
    "extension": {
      "id": "hello",
      "displayName": "Hello",
      "version": "0.1.0",
      "extensionApi": 1,
      "manifest": { "features": [], "navItems": [], "ui": { "basePath": "/ext/hello" } },
      "status": "offline",
      "statusReason": null,
      "registeredAt": "…",
      "lastSeenAt": "…"
    }
  }
}
```

`installationId` is stable for the plane installation. `manifest` is returned
with defaults filled in.

### `POST /api/internal/extensions/heartbeat`

Body: `{ "status": "healthy" | "degraded" | "unhealthy" | "offline", "statusReason"?: string | null }`,
`statusReason` up to 500 characters, body up to 8 KiB. Response:
`{ "data": { "extension": { … } } }` with the same extension object. An id that
is not registered gets `404 OF_EXTENSION_NOT_FOUND`; register again.

### `GET /api/internal/extensions/features`

Effective state of the features this extension declared:

```json
{
  "data": {
    "features": [
      {
        "id": "ext.hello.greeting",
        "status": "off",
        "overridden": false,
        "default": false,
        "stage": "labs",
        "revision": 0,
        "extension": {
          "id": "hello",
          "displayName": "Hello",
          "status": "healthy",
          "statusReason": null,
          "name": { "en": "Hello greeting" },
          "description": { "en": "…" }
        }
      }
    ]
  }
}
```

A feature is `on` only when the owner enabled it and the extension is
`healthy` or `degraded`. An enabled feature of an `unhealthy` or `offline`
extension is `unavailable` with `reason: { "code": "extension_missing" }`.
Owners enable features like any other feature, in the console or with
`PUT /api/v1/system/features/{featureId}`.

### `GET /api/internal/extensions/config[?extensionId=<id>]`

Configuration of the calling extension, decrypted, ordered by key:

```json
{
  "data": {
    "extensionId": "hello",
    "configs": [
      {
        "key": "greeting",
        "valueBase64": "SGVsbG8=",
        "contentType": "text/plain; charset=utf-8",
        "sizeBytes": 5,
        "sha256": "…",
        "revision": 1,
        "updatedAt": "…"
      }
    ]
  }
}
```

`extensionId` is optional; naming any other extension returns
`403 OF_EXTENSION_CONFIG_FORBIDDEN`. Responses are `Cache-Control: no-store`.
A value the plane cannot decrypt returns `503 OF_EXTENSION_CONFIG_UNAVAILABLE`.

### `GET /api/v1/watch?since=&wait=&kinds=`

The plane event feed, shared with other clients and documented with the
[management API](/guides/management-api/). It needs the `events:read` scope. Omit
`since` on the first call to start at the current head, then pass the returned
`cursor`. `wait` long-polls up to 30 seconds. A cursor older than the
retention window returns `410 OF_WATCH_CURSOR_EXPIRED` with the head cursor;
relist and resume from there.

## Owner endpoints

| Method and path                                                | Purpose                                                                                |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `GET /api/v1/system/extensions?limit=&cursor=`                 | Registry inventory with live status.                                                   |
| `POST /api/v1/system/extensions/{id}/credentials`              | Mint a credential: `{ label, scopes, expiresAt? }`. Returns `201` with the token once. |
| `GET /api/v1/system/extensions/{id}/credentials`               | Credential metadata (never the token).                                                 |
| `DELETE /api/v1/system/extensions/{id}/credentials/{cred}`     | Revoke one credential.                                                                 |
| `DELETE /api/v1/system/extensions/{id}`                        | Deregister and revoke every credential of the id.                                      |
| `PUT /api/v1/system/extensions/{id}/config/{key}?revision=`    | Store a value (raw body, its `Content-Type` is kept). `revision=0` creates only.       |
| `GET /api/v1/system/extensions/{id}/config/{key}`              | Value metadata only; the plaintext never appears on the management API.                |
| `DELETE /api/v1/system/extensions/{id}/config/{key}?revision=` | Delete a value at the given revision.                                                  |

Extension credentials do not appear in `/api/v1/api-keys`; the credentials
route above is their only inventory.

## Errors

| Status | Code                              | When                                                           |
| ------ | --------------------------------- | -------------------------------------------------------------- |
| 400    | (none)                            | The body or query does not match the v1 schema.                |
| 400    | `OF_EXTENSION_MANIFEST_INVALID`   | Id namespace, collision, duplicate or reference rules failed.  |
| 401    | (none)                            | Missing, malformed, revoked or non-extension credential.       |
| 403    | (none)                            | Register body `id` differs from the credential's extension id. |
| 403    | `OF_API_KEY_SCOPE`                | A management API call needs a scope the credential lacks.      |
| 403    | `OF_EXTENSION_CONFIG_FORBIDDEN`   | Reading another extension's configuration.                     |
| 404    | `OF_EXTENSION_NOT_FOUND`          | Heartbeat from an id that is not registered.                   |
| 409    | `OF_EXTENSION_API_UNSUPPORTED`    | `extensionApi` outside the supported range (see below).        |
| 503    | `OF_EXTENSION_CONFIG_UNAVAILABLE` | A stored value cannot be decrypted.                            |
| 503    | `OF_FEATURES_UNAVAILABLE`         | The plane runs without a feature registry.                     |

Errors without a code carry the generic code `REQUEST_REJECTED`.

## Versioning

`extensionApi` is the protocol major an extension speaks. The plane accepts a
range of majors and answers anything outside it with:

```json
{
  "data": null,
  "error": {
    "code": "OF_EXTENSION_API_UNSUPPORTED",
    "message": "Extension API major 2 is not supported by this plane",
    "details": { "supportedRange": { "minMajor": 1, "maxMajor": 1 } }
  },
  "errorId": "err_…"
}
```

Within one major:

- the plane only adds: new optional response fields, new endpoints, new event
  kinds and new optional manifest fields;
- request schemas stay strict, so an extension must not send fields the plane
  it targets does not know;
- a removal or rename of a field, a new required field, a changed error code
  or a changed meaning is a new major.

A plane can accept two majors at once (for example `minMajor: 1`,
`maxMajor: 2`) so extensions can move between them without downtime. A
release that drops a major says so in its release notes. An extension that
receives `OF_EXTENSION_API_UNSUPPORTED` should stop and report the supported
range rather than retry.

The contract suite pins the v1 request schema, every v1 response field, the
error codes above and the reference extension's manifest. A change that breaks
an `extensionApi: 1` client fails the plane test job.

## Security model

- **Process isolation.** Extensions run outside the plane and reach it only
  over HTTP. They have no database access and no code path inside the plane.
- **One credential, one extension.** A credential is bound to an extension id
  at minting time. The extension channel derives the id from the credential
  and never trusts an id in the request, so one extension cannot register,
  heartbeat, read features or read configuration as another.
- **Least privilege.** Management API access is limited to the scopes chosen
  when the credential was minted. Owner surfaces stay out of reach of every
  API key.
- **Owner control.** Only the owner mints credentials, stores configuration
  and enables extension features. Extension features are off by default, and
  deregistration revokes all of the extension's credentials at once.
- **Confidential configuration.** Values are encrypted at rest. The management
  API exposes metadata only; the plaintext goes to the owning extension's
  credential and nowhere else.
- **Audit.** Registration, deregistration, credential changes and
  configuration writes are recorded in the audit log. Successful heartbeats
  are not, to keep the log readable; failed ones are.
- **Failure containment.** An enabled feature whose extension is unhealthy or
  offline reads as `unavailable`, not `on`, so nothing in the plane treats a
  stopped extension's feature as active.
