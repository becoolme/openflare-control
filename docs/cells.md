# Cell operations

A cell is the runtime stack on one server. The management plane never dials a
cell for desired-state synchronization: the cell controller pulls signed
desired state and artifacts over HTTPS with its own token, then reports
telemetry back to the plane. The edge router is the data-plane exception to
that direction; it reaches the cell's `of-host` ingress through the endpoints
registered on the Cells page.

Tenant ingress on a remote node is plaintext HTTP inside the operator's
private network or overlay. Do not publish it to the public internet: bind it
to the interface facing the management node and firewall the port down to the
management/edge egress addresses.

## Add a cell

Run these steps from a checkout or release bundle of this repository.

1. On the management node, choose a cell id and the endpoint at which the
   edge router will reach the new node's `of-host` ingress. Then enroll the
   cell:

   ```sh
   export PLANE_ADMIN_TOKEN='<admin token>'
   export PLANE_URL='https://<plane internal API host>'
   ./scripts/enroll-node.sh cell-east '<node-interface-ip>:8080'
   ```

   `enroll-node.sh` creates the cell idempotently, registers the endpoint,
   mints a per-cell token and prints the four environment exports the node
   installer consumes. The token is shown exactly once; the plane stores only
   its hash. Minting is also rotation: do not rerun this step for an already
   installed cell unless you intend to replace the token in
   `run/secrets/cell-token` on that node.

2. Copy the printed exports to the new server exactly, then install and start
   the cell stack there:

   ```sh
   export OF_CELL_ID='<cell id>'
   export OF_CELL_TOKEN='<one-time cell token>'
   export OF_SIGNING_KEY_ID='<signing key id>'
   export OF_SIGNING_PUBLIC_KEY='<signing public key>'

   sudo -E bash ./scripts/install-node.sh \
     --plane-url 'https://<plane internal API host>' \
     --trusted-cidr '<management/edge egress cidr>' \
     --bind '<node interface facing the management node>'
   ```

   The `-E` is required: sudo resets the environment by default, and the
   installer reads the four exports above. `--plane-url` is the plane
   internal API as the node reaches it and must be
   HTTPS for a remote cell. `--trusted-cidr` is the management/edge egress
   address as this node sees it. `--bind` is the node's interface facing the
   management node; the installer can normally detect it from the route to
   the trusted CIDR, but passing it explicitly is the deterministic choice.
   A wildcard ingress bind is refused unless the operator explicitly opts in,
   and even then the firewall is the only gate in front of the edge.

   When the plane's TLS certificate is issued by a private CA, also pass
   `--plane-ca <file>`: a PEM file holding the issuing CA certificate(s),
   not the plane's own certificate and never a key. See
   [Private plane CA](upgrades.md#private-plane-ca) for what it changes and
   which runtime release it needs.

3. Verify enrollment on the management plane. The Cells page lists the
   endpoints, then the health should become `healthy` once the first periodic
   reports arrive. `last report` is the newest telemetry sample; `stale`
   means the next report is overdue, and `silent` means the configured missed
   report threshold for the `cell_silent` alert has been exceeded (or the
   cell has never reported). The desired-state poll time and report time are
   different signals: a cell can be polling while its telemetry path is
   broken.

   When the node uses object-store Durable Object placement, the cell entry
   also exposes `doPlacementStore`. Its fingerprint identifies the shared
   placement store without exposing credentials, and its snapshot/WAL flags
   show which durability mechanisms the cell writes there. Two cells with the
   same non-null fingerprint share the same placement authority; a `null`
   value means local placement or no report yet.

If the installer fails before printing its final success message, fix the
input or network precondition and rerun it. The installer uses write-once
secret files under the node state root (default `/var/lib/openflare-node`);
rerunning enrollment mints a new token, so update the node with the complete
new export set in that case.

## Declare a cell lost and restore containers elsewhere

Use `LOST` only when the operator has decided that the cell must no longer be
trusted to run workloads, for example after host destruction or permanent loss
of control. It is stronger than silence or draining: the next desired-state
document is an empty complete replacement, new workload placement is refused,
and the internal render-inputs projection stops carrying decrypted workload
secrets to that cell credential. The cell credential is refused with
`403 OF_CELL_LOST` on every other internal cell route (R2 mount credentials,
bundles, assets, D1 operations, alarms, cell operations, volume backups and
restores, telemetry); only the desired-state poll, its acknowledgement and the
empty render-inputs projection still answer, so a returning cell converges on
the empty document. Existing control-plane rows are not deleted.

Declare the cell through the API:

```sh
printf 'authorization: Bearer %s\n' "$PLANE_ADMIN_TOKEN" |
  curl -fsS -X POST -H @- \
    -H 'content-type: application/json' \
    -d '{"expectLastPollBefore":"2026-01-05T06:07:08.123Z","reason":"host destroyed"}' \
    "$PLANE_URL/api/v1/cells/<cell id>/declare-lost"
```

The Cells page exposes the same operation as **Mark as lost** for an
`ACTIVE` or `DRAINING` cell once its desired-state polling has stopped (or was
never observed). The dialog requires the operator to enter a reason
and type the exact cell name. It uses the newest desired-state poll shown on
the page as `expectLastPollBefore`; when no poll has been recorded it uses the
epoch, so a cell that has polled at all cannot be declared through a stale
console snapshot. A freshness refusal stays in the dialog instead of being
retried automatically.

`expectLastPollBefore` is the split-brain fence. If the cell authenticated a
desired-state poll after that instant, the declaration is refused with
`409 OF_CELL_LOST_FRESHNESS_MISMATCH`; choose a later fence only after deciding
that the observed cell is still safe to abandon. A fence later than the control
plane clock (beyond a few seconds of clock skew) would accept every poll
recorded so far and is refused with `400 OF_CELL_LOST_FENCE_IN_FUTURE`. The
freshness comparison uses the millisecond precision exposed in the cells API,
so the exact `lastPollAt` value read back can be reused as an equality fence.
The declaration is a critical step-up operation (Recommended policy: `grace`)
and is audited with the actor, reason and fence.

The fence is advisory, not proof of death: `lastPollAt` is throttled and
best-effort (a poll that races a publish or fails to record is skipped), so a
cell can be alive with an older stamp. Confirm the loss out of band — the host
is destroyed, powered off or fenced at the network — before declaring it.

Use the fence against the recorded poll time, not against the wall clock: the
stored `lastPollAt` is a liveness stamp written at most once every few seconds,
so a fence of "right now" proves nothing even for a cell that polled a second
ago. The reliable procedure is to confirm the host is gone, note that instant
as the fence, and keep watching the cell detail for at least half a minute. A
live cell polls and stamps again within that window, so a refusal — or a
visible newer `lastPollAt` — means the cell is not dead and must not be
declared lost. Continued silence means the fence is honest and the declaration
will pass.

Stateless workers are evacuated with the normal
[worker move API](management-api.md#worker-moves-between-cells); the source
being `LOST` does not block admission. The target cell still receives and must
acknowledge the overlap publication first. Once it does, the control plane
moves placement and routing, writes source removal and target cutover in one
transaction, and finishes the move without waiting for the lost source to ack.
The lost source's publication is already the empty complete replacement, so a
host that returns before deliberate reactivation cannot resume the moved
worker from desired state. Workers with cell-local state remain blocked by the
transferability report; do not blind-recreate them elsewhere.

A volume-backed standalone container on the lost cell can then be restored
from the container's Volumes page. The console shows the newest restorable
backup finish time for every volume and requires the operator to copy the
exact recovery point, including milliseconds. For several volumes the recovery
point is the oldest selected backup finish time, because writes after that
point may be absent from at least one volume. The equivalent API is:

```sh
printf 'authorization: Bearer %s\n' "$PLANE_ADMIN_TOKEN" |
  curl -fsS -X POST -H @- \
    -H 'content-type: application/json' \
    -d '{"targetCellId":"<target cell id>","confirmDataLossSince":"<exact recovery point>"}' \
    "$PLANE_URL/api/v1/cells/<lost cell id>/teams/<team id>/containers/<container name>/restore-elsewhere"
```

The target must be a different `ACTIVE` cell with the container, volume
restore, exec, TCP and edge capabilities required by the frozen deployment.
Its runner must also have an age identity for the first configured native
volume-backup recipient (`OPENFLARE_BACKUP_AGE_RECIPIENTS`); the plane never
stores or distributes that private identity. If recipients were rotated after
a backup was taken, restore that archive through the operator-mediated volume
restore flow with the matching recipient instead. The container must be
active, must have a volume in its frozen deployment, must have a completed
restorable backup for every frozen volume, and must not be bound by a worker
service consumer on the source cell. `backupId` may pin the volume owning
that backup; every other volume still uses its newest restorable backup.

The operation does not copy volumes itself. It seeds the durable migration
workflow at `moving-data`, protects the selected backups while the staged
restore needs them, restores every volume on the target, verifies the frozen
deployment, and then performs the normal endpoint-bound migration cutover.
Domains and public TCP allocations move to the target at that cutover. The
source volume is never tombstoned, purged or garbage-collected by this
workflow. After cutover the stopped source shadow is retained indefinitely:
if the machine returns later, writes made after the backup remain available
for operator forensics instead of being silently discarded.

Rollback is available before cutover through the normal migration rollback
operation. While the source remains `LOST`, rollback does not wait for runtime
evidence that cannot exist; it removes any target shadow, releases the
migration-owned backup protection, leaves placement on the source and restores
the container's control-plane intent to `ACTIVE`. The source still receives an
empty desired document until the operator deliberately reactivates it.

Reactivate a cell only when it is back under operator control. Setting a
`LOST` cell `ACTIVE` clears the loss metadata and immediately republishes the
real desired projection; the deliberate clear is audited as `cell.clear_lost`
with the principal, original loss reason and publication revision. Setting a
`LOST` cell `DRAINING` also republishes that projection but refuses new
placement and keeps the last loss metadata as diagnosis; a later `ACTIVE`
transition clears that metadata and records the same audit, but needs no new
revision because the projection is already real. Either transition out of
`LOST` withdraws an active Durable Object failover move and expires its
undelivered fence operations in the same transaction. If a fence operation was
already delivered to the target, the transition is refused with
`409 OF_CELL_DO_FAILOVER_FENCE_ACTIVE` until that delivered copy cannot still
execute. Containers whose restore already cut over remain stopped source
shadows on the returned cell; they do not move back automatically.

## Remove a cell

Removing a cell is destructive and is not an evacuation by itself. The plane
delete removes the cell registry row, its endpoints and its cell-scoped
catalog rows, including workers and cell-local resource records. It does not
uninstall Docker or erase the node state root on the machine.

1. Drain the cell from the Cells page, or with:

   ```sh
   printf 'authorization: Bearer %s\n' "$PLANE_ADMIN_TOKEN" |
     curl -fsS -X PUT -H @- \
       -H 'content-type: application/json' \
       -d '{"status":"DRAINING"}' \
       "$PLANE_URL/api/v1/cells/<cell id>/status"
   ```

   Draining only refuses new worker placement. Existing workers keep
   publishing and serving. While an active D1 takeover targets the cell, the
   drain request is refused with `409 OF_CELL_DRAIN_BLOCKED` and
   `error.blockingOperations` names the blocking takeover. Drain the cell
   again after the takeover finishes, fails or expires. Draining after a
   takeover is `DONE` keeps the committed database and publication on the
   cell; set the cell `ACTIVE` again before moving dependent workers to it.

2. Evacuate or retire the workloads deliberately. Stateless workers can be
   moved with the [worker move API](management-api.md#worker-moves-between-cells).
   Workers with cell-local state (KV, D1, R2, queues, Durable Objects,
   workflows, containers or volumes) are not moved automatically; migrate or
   recreate them with an application-specific plan before deleting the cell.
   After a cell is declared lost, Workers whose only state is Durable Objects
   in a placement store shared with another cell can be moved with the
   [Durable Object failover API](management-api.md#durable-object-failover-off-a-lost-cell).
   D1 databases on the lost cell can be taken over by another `ACTIVE` cell
   sharing the same object-store persistence store, then Workers bound to the
   database can move to that target cell. Use
   `POST /api/v1/cells/{lostCell}/d1/databases/{databaseId}/takeover` and poll
   `GET /api/v1/d1-takeovers/{takeoverId}`; see the
   [D1 takeover flow](management-api.md#d1-database-takeover-off-a-lost-cell).
   Takeover rebuilds from the newest committed object-store snapshot and
   segment tail, so acknowledged writes are kept; only in-flight
   unacknowledged writes may be absent. A database with no shared `d1Store`,
   a target without `d1Takeover`, or an existing same-team database name on
   the target is refused rather than silently sent the op.
   Live standalone containers must be deleted before the plane accepts the
   cell delete.

3. When traffic may stop, clear the cell's endpoints or delete the cell.
   Clearing endpoints alone takes the cell out of the edge while leaving its
   catalog in place. The final delete is:

   ```sh
   printf 'authorization: Bearer %s\n' "$PLANE_ADMIN_TOKEN" |
     curl -fsS -X DELETE -H @- \
       "$PLANE_URL/api/v1/cells/<cell id>"
   ```

   The delete refuses `409 OF_CELL_NOT_EMPTY` while live standalone
   containers remain or an active D1 database takeover names the cell as its
   source or target. Once accepted it cannot be undone by recreating the
   same cell id: the new cell starts with an empty catalog and a new token.

4. Clean up the machine separately. The plane cannot reach back into the
   node. On the node, stop its compose project from the node state root:

   ```sh
   cd /var/lib/openflare-node
   sudo docker compose --env-file .env -f docker-compose.yml down
   ```

   Keep or remove the state root according to the operator's backup and
   data-retention plan. Cell-local data that was still needed should have
   been migrated before the plane delete.
