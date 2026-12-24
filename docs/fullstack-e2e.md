# Full-stack e2e (API → cell → workerd → ingress)

`scripts/e2e-fullstack.mjs` is the execution-level test. It does not stop at
"the desired snapshot looks right": it starts the real runtime and asserts the
worker's actual response.

```text
management API
  → Postgres / plane (signed compute.desired)
  → real cell-controller (bundle fetch + verification, ACK)
  → real of-host (supervisor)
  → real workerd
  → ingress request
```

## What it does

1. Starts a fresh plane + migrations and reads the signing public key.
2. Creates a cell, team and Worker over `/api/v1`. It configures a private
   test suffix on the plane and checks that Worker creation assigns a verified
   managed hostname. Ingress requests use that hostname as their Host header.
3. Builds a runtime bundle with `buildRuntimeBundle` (canonical stored
   document + manifest digest), uploads it with
   `PUT /cells/{cell}/bundles/{digest}`, and calls
   `POST /workers/{name}/deploy` with `activate + publish`.
4. Starts the cell-controller and waits for `envelope.json`/`assignment.json`,
   then starts of-host with the pinned real `workerd`.
5. Polls the publication until the cell ACKs `APPLIED`, requests the ingress
   with `Host: <hostname>`, and asserts the body is `v1`.
6. Uploads a second bundle whose code returns `v2`, deploys it, waits for the
   new ACK, and polls the ingress until it serves `v2` (the old generation may
   answer during the switch).

The [all-in-one Compose test](../scripts/e2e-all-in-one.mjs) also exchanges
data between catalog operations and Worker bindings in both directions for
KV and R2. It deploys a KV/D1 template, disables and re-enables its default
hostname, and reads the saved counter through the restored route. It checks
the native version metadata against the versions API and uses Node Buffer
through `nodejs_compat`. A cell reporting `jsonBindings` must serve the
candidate’s typed values and restore the previous values on rollback. The
pinned runtime exercises the rejection path and keeps serving the old version.
A separate Worker uses the maximum supported compatibility date. The test stages
`no_global_navigator`, checks that the original still serves, activates the
candidate and rolls it back. It reads `typeof globalThis.navigator` through
the public Worker entrypoint after each step.

The shared-secret check binds the same Secrets Store item to two Workers, reads both through ingress, rotates the item once and waits for both Workers to observe the new value at their original version IDs. Both Workers also declare a private secret and text variable with identical names. A local edit must reach only its owning Worker.

The static assets check uploads two manifests and verifies their file bodies at ingress. It covers navigation to a deep link, GET/HEAD, explicit Worker-first paths, direct binding reads, a custom 404, activation, rollback and a mounted directory.

## Run locally

Requires the runtime checkout, a built `cell-controller`/`of-host`, the pinned
workerd binary, and the facade dist:

```sh
# build once
cargo build --locked -p cell-controller -p of-host --bins   # in ../openflare
../openflare/scripts/fetch-workerd.sh --out ../openflare/.ci/workerd --platform linux-x64

DATABASE_URL=postgresql://postgres@127.0.0.1:5432/openflare_fullstack \
RUNTIME_DIR=../openflare \
WORKERD_BIN=../openflare/.ci/workerd/workerd \
PLANE_SIGNING_SECRET=fullstack-signing-secret-0123456789abcdef \
PLANE_SECRETS_KEY=fullstack-secrets-key-0123456789abcdef \
PLANE_ADMIN_TOKEN=fullstack-admin-token-0123456789abcdef \
node scripts/e2e-fullstack.mjs
```

`FULLSTACK_STUB=1` starts the dev-stub workerd instead (no code execution; it
proves the API/cell/bundle/ACK wiring and answers `stub ok`). It needs
`OF_HOST_BIN` built with `--features dev-stub` and `STUB_BIN`.

## D1 sessions read-your-writes

`scripts/e2e-d1-sessions.mjs` reuses the same plane build and Postgres
database. It needs no workerd or of-host: it starts an `of-sql` writer, a
cell-controller whose `[d1sql]` endpoint points at it, and an `of-sql
follower` replica of the test database, then proves that bookmarks returned by
plane write operations pin later reads to that commit on both the writer and
the replica, and that a lagging replica refuses a newer bookmark with `409
OF_REPLICA_STALE` instead of serving stale rows.

```sh
cargo build --locked -p cell-controller -p of-sql --bins   # in ../openflare

DATABASE_URL=postgresql://postgres@127.0.0.1:5432/openflare_fullstack \
RUNTIME_DIR=../openflare \
node scripts/e2e-d1-sessions.mjs
```

`CELL_CONTROLLER_BIN` and `OF_SQL_BIN` override the binary paths,
`D1_SESSIONS_VERBOSE=1` streams the process logs, and `D1_SESSIONS_KEEP=1`
keeps the temporary data directories.

## Bundle format

The management API stores the runtime's canonical stored document, keyed by
sha256(canonical manifest) — **not** sha256(document bytes). The runtime
re-verifies the inner digest and every module at fetch. The control package
exports `buildRuntimeBundle` / `verifyRuntimeBundle` for clients and the bundle
upload guard.

## CI

The `e2e-fullstack` job checks out the runtime at `OPENFLARE_CONTRACT_REV`,
builds the cell-controller, of-host, of-provider and of-sql bins, fetches the
pinned workerd, and runs the full-stack script and then the D1 sessions script
against a Postgres service. Failure prints the plane/cell-controller/of-host
(or of-sql) logs.
