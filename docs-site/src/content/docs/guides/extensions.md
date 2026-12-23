---
title: Extensions
description: Register an out-of-process extension with OpenFlare, declare optional features, read its configuration, watch plane events and understand the extension API security model and versioning.
---

Extensions are out-of-process controllers. They run their own reconcile loop,
release on their own schedule, and hold only the scoped permissions they need.
The plane owns resources, primitives and correctness; an extension registers
with the plane, observes state and calls scoped primitives. The plane never
loads extension code and an extension can never write the plane database
directly. An extension that crashes or misbehaves can stop acting, but running
Workers and containers are never affected.

## Lifecycle

1. The installation owner creates a credential bound to one extension id with
   `POST /api/v1/system/extensions/{id}/credentials`. The request accepts
   `{label?, scopes, expiresAt?}` and returns the `ofk_` token once. The
   master principal is required and interactive sessions pass the
   `system.extensions.credentials` step-up action.
2. The extension calls `POST /api/internal/extensions/register` with its id,
   display metadata, version, `extensionApi` and a strict manifest.
   Registration is idempotent by id.
3. The extension sends `POST /api/internal/extensions/heartbeat` every 30
   seconds with `healthy`, `degraded` or `unhealthy` and an optional reason.
   No heartbeat for 90 seconds is shown as `offline`.
4. The owner writes opaque configuration with
   `PUT /api/v1/system/extensions/{id}/config`; only that extension can read it
   through `GET /api/internal/extensions/{id}/config`.
5. The extension watches events with
   `GET /api/internal/extensions/events?cursor=0&limit=50` and passes the
   returned cursor on the next call.
6. `DELETE /api/v1/system/extensions/{id}` removes the registration and its
   configuration and revokes every credential bound to the extension.

## Manifest v1

The manifest is validated strictly; unknown fields are rejected.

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

Declared features appear in the feature registry (`GET /api/v1/features`),
scoped to the instance, default off, and unavailable with reason
`extension_missing` while the owning extension is not registered or healthy.
Feature ids must be lowercase slugs and must not collide with core features,
other extensions or each other.

## Authentication and scopes

Extension credentials are scoped API keys bound to one extension id and stored
only as a SHA-256 hash. They use the `ofk_` prefix with `Authorization: Bearer
<token>`. Scopes come from the API key vocabulary, including `extensions:read`
for config and event reads and `extensions:write` for register and heartbeat.
They can reach only routes admitted by their scopes and can never call
master-only surfaces such as extension management, API key management, the
audit log or cell render inputs. Expired or revoked credentials answer
`401 OF_EXTENSION_UNAUTHORIZED`. Deregistering an extension revokes all of its
credentials. Requests carrying an extension credential are audited with the
extension id as the actor.

Configuration is isolated per extension: a credential for extension A calling
extension B's config path receives `403 OF_EXTENSION_SCOPE` and never sees B's
values. Configuration updates are audited with key names only; the event feed
serves sanitized audit events and never secret values.

## Versioning

`extensionApi: "v1"` is the supported version. Registration with another
major answers `409 OF_EXTENSION_API_UNSUPPORTED` and reports the supported
range in error details. Additive changes stay within v1; removing or changing
existing fields, status codes, error codes or authorization rules requires a
new major version. Deprecation is announced in the documentation and
changelog, the old major stays accepted for at least one minor release, and the
contract test suite guards the current major in CI.

## Reference example

[`contrib/extension-hello`](https://github.com/becoolme/openflare-control/tree/main/contrib/extension-hello)
is a minimal TypeScript extension (MIT) that registers, heartbeats, declares one
`labs` feature, reads its config, watches events and serves one UI page. It
depends on the published `openflare-control` package for the manifest schema
and endpoint types. The plane's contract suite
`apps/plane/src/extensionsContract.e2e.test.ts` runs the example against a real
plane in CI and covers the lifecycle, authorization failures, unsupported
versions, manifest validation and cross-extension isolation.

Full reference: [docs/extensions.md](https://github.com/becoolme/openflare-control/blob/main/docs/extensions.md).
