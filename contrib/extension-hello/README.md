# Hello extension

A minimal TypeScript reference extension for the OpenFlare extension API v1.
It depends on the published `openflare-control` package for its manifest schema
and endpoint types instead of importing plane internals.

What it demonstrates:

- register itself with the plane and report health through heartbeats;
- declare one `labs` feature (`hello-labs`) through its manifest;
- read the opaque configuration the installation owner stored for it;
- watch plane events with a cursor;
- serve one UI page (`GET /`) for the console extension slot.

## Run

Create a scoped extension credential on the plane, then start the extension:

```sh
export PLANE_URL=http://127.0.0.1:8787
export EXTENSION_TOKEN=ofk_...   # credential bound to extension id "hello"
pnpm --filter openflare-extension-hello build
pnpm --filter openflare-extension-hello start
```

The server listens on `EXTENSION_PORT` (default `8080`). `GET /healthz`
reports liveness and `GET /` renders the example page.

See [`docs/extensions.md`](../../docs/extensions.md) for the full extension
API reference, security model and versioning policy.
