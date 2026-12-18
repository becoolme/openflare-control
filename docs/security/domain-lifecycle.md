# Domain lifecycle and takeover review

This review covers how a hostname is claimed, released, moved and rendered to
the edge, with one question for each stage: can a tenant take over a hostname
that belongs to another tenant, or keep serving a hostname it no longer owns?

The executable pins live in
[`apps/plane/src/domainLifecycle.e2e.test.ts`](../../apps/plane/src/domainLifecycle.e2e.test.ts)
(Postgres-backed, numbered by the sections below) and in
[`apps/plane/src/tlsMaterializer.test.ts`](../../apps/plane/src/tlsMaterializer.test.ts).

## Model in one paragraph

Every hostname is one row in `plane_hostnames`. The row has exactly one owner,
either a worker (`worker_id`) or a standalone container (`container_id`).
Names are stored canonical: lowercase, punycode (IDNA), no trailing dot,
enforced by `normalizeHostname` in `apps/plane/src/hostnames.ts`. A global
unique index enforces uniqueness. `claimHostname` is the single insert path.
It takes a per-hostname advisory transaction lock and maps a unique violation
to `409 OF_HOSTNAME_TAKEN`.

There are two kinds of claim:

- Platform-managed names (`<name>.<defaultWorkerDomain>` and the automatic
  `<bucket>.<defaultWorkerDomain>` name of an R2 public bucket) are inserted
  `VERIFIED` directly, with no DNS proof.
- Custom names (including an operator-supplied R2 public bucket domain) are
  inserted `PENDING` with a per-claim `_openflare.<host>` TXT token that is
  valid for 24h. They become `VERIFIED` only through the verify endpoint.

R2 public bucket claims recorded before custom names required proof are
reconciled by a control-plane sweep. Any non-automatic claim still marked as
platform-managed is returned to `PENDING`/`CUSTOM` with a fresh TXT challenge,
and the affected cell is republished in the same transaction.

Only `VERIFIED` and `route_enabled` rows reach a cell's signed snapshot or the
edge route index.

## 1. Delete and release

**Before this change.** Deleting a worker, a container or a hostname deleted
the row (worker and container deletes cascade). The same mutation republishes
the cell snapshot, so the route left the edge in the same step. However,
nothing recorded the release. Another team could recreate a worker with the
same name and receive `<name>.<defaultWorkerDomain>` as `VERIFIED` in the
same second. Cells can keep acting on a signed snapshot for up to
`SNAPSHOT_MAX_TTL_MS` (24h), and caches or clients may still point at the
old owner, so this was an instant cross-tenant takeover of a managed name.

**Fix.**

- An `after delete` trigger (`plane_hostnames_record_release` in `schema.sql`)
  writes a tombstone to `plane_hostname_releases` whenever a `VERIFIED`
  hostname row goes away. The tombstone records the hostname, the owning
  team and the release time. Abandoned `PENDING` claims never served
  traffic, so they leave no tombstone.
- `plane_hostnames` now stores `team_id` at claim time and backfills it for
  existing rows, so the tombstone survives the deletion of the owner row.
- Before inserting a directly-`VERIFIED` claim, `claimHostname` calls
  `assertReleaseCooldownClear`. For `HOSTNAME_RELEASE_COOLDOWN_MS`, which
  equals `SNAPSHOT_MAX_TTL_MS` (24h), only the releasing team may reclaim.
  Every other team gets `409 OF_HOSTNAME_COOLDOWN`.
- A team id that was deleted and recreated after the release counts as a
  different team. Team ids are operator-chosen, so a reused id alone would
  otherwise inherit the name.
- `PENDING` custom claims are not blocked by the cooldown. They must pass a
  fresh TXT proof with a new token, and the old owner's token is not
  accepted. This is the "others only after verification" rule.
- Traffic analytics rows are scoped to the hostname row as one claim
  generation and cascade away with it. A later claim starts empty, and the
  traffic ingest path drops a minute bucket that predates the current claim
  instead of attaching that late snapshot to the new owner.

**Tests** (`1. release on delete`):

- Worker delete removes the host from the route index and the latest
  snapshot.
- Another team is refused with `OF_HOSTNAME_COOLDOWN` until the cooldown
  passes.
- The same team can reclaim immediately.
- A recreated team is refused.
- A released custom hostname is claimable by another team only as `PENDING`.
  The old TXT value does not verify it, and it routes only after a fresh
  proof.
- An abandoned `PENDING` claim creates no tombstone.

## 2. Rename and move between teams or cells

**Current behaviour, safe, no change.** A worker id is `${team}:${name}`. It
is immutable, and `cluster_id` is never updated after creation. There is no
rename or move API: moving means deleting and recreating, which goes through
section 1.

Creating the same worker in another cell returns `409 OF_WORKER_CONFLICT`.
The same name in another team collides on the managed hostname with
`409 OF_HOSTNAME_TAKEN`. Hostname mutation routes are scoped by the team in
the path, so team B gets `404` on team A's hostname.

**Tests** (`2. rename and move`): cross-cell and cross-team recreation are
refused, and the route index still points at the original owner. Another
team's DELETE on the owner's path returns 404.

## 3. Cross-team claims, wildcards and normalization

**Current behaviour, safe, no change.**

- `normalizeHostname` canonicalizes with `domainToASCII` (UTS #46 IDNA mapping to
  punycode, lowercase) and strips one trailing dot before the uniqueness
  check. Uppercase, a trailing dot, Unicode uppercase and ideographic full
  stops all collapse to the same stored key.
- Wildcard hostnames are rejected with `400`, so no claim can cover another
  tenant's name.
- A subdomain of another team's custom hostname is a separate name. It needs
  its own `_openflare.<sub>` TXT proof, and the parent's proof does not
  satisfy it. Until it is verified it is not routed.
- A managed `<name>.<defaultWorkerDomain>` cannot be attached as a custom
  hostname by another team.

**Tests** (`3. cross-team claims and normalization`):

- Every DNS-equivalent spelling returns `409 OF_HOSTNAME_TAKEN`.
- A wildcard returns `400`.
- A subdomain stays `PENDING`, has its own challenge record, cannot verify
  with the apex proof, and is absent from the route index.

## 4. Cell failover and removal

**Before this change.**

- `GET /api/internal/edge/route-index` (`routes.ts`) listed every hostname
  joined to its owner's placement. That included `PENDING` (unverified)
  claims and hosts with `route_enabled = false`. The cell router would steer
  traffic for an unverified name to the claimant's cell, even though the
  cell itself would not serve it.
- Deleting a cell removed its workers and endpoints, but standalone
  containers placed on that cell kept their rows. Their hostnames stayed in
  the route index pointing at a `cluster_id` that no longer exists.

**Fix.**

- The route index now filters on `status = 'VERIFIED' and route_enabled`,
  matching the signed snapshot's desired set. It also inner-joins
  `plane_cells`, so a row whose cell is gone can never be listed.
- `DELETE /api/v1/cells/:cellId` refuses with `409 OF_CELL_NOT_EMPTY` while
  live standalone containers remain on the cell. Workers and endpoints are
  removed with the cell as before.
- The delete locks the `plane_cells` row before cleanup, so a missing cell
  returns `404 OF_CELL_NOT_FOUND` before any delete instead of committing the
  cleanup first, and it serialises with writers that hold the same cell lock.
  It also removes `plane_r2_mounts` (the only table with encrypted remote
  credentials for the cell) and purges the cell's soft-deleted containers,
  retained volumes, container status and tombstones. A re-created cell id
  therefore starts without the old cell's resources or volume records.

**Tests** (`4. route index and cell removal`, plus the updated route-index
case in `edgeMultiServer.e2e.test.ts`):

- `PENDING` and route-disabled hosts are absent from the index and do not
  bump its version.
- Deleting a cell that hosts a container is refused. Once the container is
  deleted, its route is gone and the cell delete succeeds.
- Deleting a cell drops both its worker routes and its endpoints.

## 5. Traefik and edge render write failures

**Static render (`scripts/all-in-one-reconcile.mjs`), already safe, no
change.** `edge-routes.yml` and the other generated files are written
atomically. Write failures throw a coded `E_RECONCILE_WRITE`. A compose
validation failure after publication rolls every generated file back byte
for byte, and an incomplete rollback raises `E_RECONCILE_ROLLBACK`. This is
pinned by `scripts/test/all-in-one-reconcile.test.mjs`, for example
"renderer/input failure leaves no partial generated files" and "post-publish
compose failure rolls both generated files back byte-for-byte".

**Custom-domain TLS routes (`apps/plane/src/tlsMaterializer.ts`), gap
fixed.** The materializer polls the plane and converges one Traefik route
file per custom hostname. Before this change, a failed convergence (a write,
rename or removal error in the dynamic directory) was only logged. The
container's healthcheck was `test -d /proc/1`, which is always healthy. A
render failure therefore looked like success: new domains never got a route,
and removed domains could keep their route file and ACME renewal.

**Fix.**

- A failed convergence pass writes a failure marker
  (`TLS_MATERIALIZER_FAILURE_FILE`, default
  `/tmp/openflare-tls-materializer.failed`) containing the timestamp and the
  error. The next successful pass removes it.
- The compose healthcheck is now
  `test -d /proc/1 && test ! -e /tmp/openflare-tls-materializer.failed`, so
  a failed render shows as an unhealthy container.
- A plane poll failure still keeps the previous routes on purpose, because
  a plane outage must not tear down working TLS. It neither sets nor clears
  the marker.

**Tests:**

- `tlsMaterializer.test.ts` ("surfaces a failed route write through the
  health marker until a pass succeeds"): a blocked route path sets the
  marker, a poll failure leaves it unchanged, and a successful pass clears
  it.
- `scripts/test/all-in-one-compose.test.mjs`: the tls render wires the
  marker path into both the environment and the healthcheck.

## Follow-ups (not in this change)

- **Pending-claim squatting.** A team can hold a `PENDING` claim on a custom
  hostname it does not control for 24h, then claim it again at expiry, which
  blocks the real DNS owner. Nothing is routed, so this is not a takeover,
  but it is a denial of service. A fix would let a claimant that proves the
  TXT record pre-empt a non-verified claim. That needs per-claimant
  challenges for the same hostname, which is a schema change.
- **Cooldown configurability and retention.** The 24h cooldown is a
  constant. An operator can release a name early by deleting its
  `plane_hostname_releases` row. Expired tombstones are harmless but are
  never pruned; a periodic prune (or pruning on claim) would bound the
  table.
- **Cell-router poll failures.** `apps/cell-router/lib/routeIndex.mjs` keeps
  serving the last good table when the route-index poll fails. This is by
  design for availability, but it is only logged. Exposing the table's age
  through the router health endpoint would surface a stuck router. Signed
  snapshots already bound cell-side staleness to `SNAPSHOT_MAX_TTL_MS`.
- **Multi-endpoint cell failover** in the cell router is a later milestone.
  Today a cell's endpoints are replaced as a set, and deleting a cell
  removes them atomically with its routes.
