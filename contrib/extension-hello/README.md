# Hello extension

A minimal TypeScript reference extension for the OpenFlare extension API
(`extensionApi: 1`). It takes its manifest schema, request types and response
types from the `openflare-control` package (`openflare-control/extension-api`),
the same module the plane validates requests with, and never imports plane
internals.

The plane's contract suite (`apps/plane/src/extensionApiContract.e2e.test.ts`)
drives this code against a real plane on every CI run, so it stays a working
example of the v1 protocol.

What it does:

- registers itself with a v1 manifest and re-registers on restart;
- sends a heartbeat every 30 seconds (a third of the 90 second offline window)
  and reports `offline` when it shuts down;
- declares one `labs` feature, `greeting` (registry id `ext.hello.greeting`),
  with English and Simplified Chinese names, and reads its effective state;
- reads the configuration the installation owner stored for it (the
  `greeting` key, any text);
- long-polls the plane event watch with a cursor;
- serves one HTML page at its `manifest.ui.basePath`, `/ext/hello`, plus
  `/healthz`.

## Run it

An owner provisions a credential bound to the extension id first. Extension
credentials are minted with the master admin token and are shown once:

```sh
curl -sS -X POST "$PLANE_URL/api/v1/system/extensions/hello/credentials" \
  -H "authorization: Bearer $OPENFLARE_ADMIN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"label":"hello","scopes":["events:read"]}'
```

`events:read` is only needed for the event watch. Registration, heartbeats,
feature state and configuration are authorized by the credential's binding to
`hello`, not by scopes.

Optionally store a greeting (revision `0` means create only):

```sh
curl -sS -X PUT "$PLANE_URL/api/v1/system/extensions/hello/config/greeting?revision=0" \
  -H "authorization: Bearer $OPENFLARE_ADMIN_TOKEN" \
  -H 'content-type: text/plain; charset=utf-8' \
  --data-binary 'Hello from the plane'
```

Build and start the extension from the repository root:

```sh
pnpm --filter openflare-control build
pnpm --filter openflare-extension-hello build
PLANE_URL=http://127.0.0.1:8787 EXTENSION_TOKEN=ofk_... \
  pnpm --filter openflare-extension-hello start
```

| Variable          | Default                 | Purpose                                 |
| ----------------- | ----------------------- | --------------------------------------- |
| `PLANE_URL`       | `http://127.0.0.1:8787` | Plane base URL                          |
| `EXTENSION_TOKEN` | required                | `ofk_` credential bound to id `hello`   |
| `EXTENSION_PORT`  | `8080`                  | Port of the extension's own HTTP server |

The new `ext.hello.greeting` feature starts off. Enable it from the console's
feature settings or with the management API (`revision` is the feature's
current revision, `0` before its first change):

```sh
curl -sS -X PUT "$PLANE_URL/api/v1/system/features/ext.hello.greeting" \
  -H "authorization: Bearer $OPENFLARE_ADMIN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"enabled":true,"revision":0}'
```

The page at `http://127.0.0.1:8080/ext/hello` shows it as on after the next
refresh.

## The UI page

The console does not render extension pages in this release. The page is
served by the extension's own HTTP server under the path it declares as
`manifest.ui.basePath`; open it on the extension's port.

## Reference

See [`docs/extensions.md`](../../docs/extensions.md) for concepts, the manifest
schema, every endpoint, authentication, versioning and the security model.

## License

MIT. See [LICENSE](./LICENSE).
