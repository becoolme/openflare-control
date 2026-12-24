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
   publishing and serving.

2. Evacuate or retire the workloads deliberately. Stateless workers can be
   moved with the [worker move API](management-api.md#worker-moves-between-cells).
   Workers with cell-local state (KV, D1, R2, queues, Durable Objects,
   workflows, containers or volumes) are not moved automatically; migrate or
   recreate them with an application-specific plan before deleting the cell.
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
   containers remain. Once accepted it cannot be undone by recreating the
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
