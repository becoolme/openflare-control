# Multi-server operations

An OpenFlare installation can run one management node and any number of cell
nodes. The management node hosts the control plane and edge router; each cell
pulls its signed desired state from the plane and serves the workers placed on
that cell. Enrollment, endpoint registration, draining and removal are covered
in [Cell operations](cells.md); this page records the multi-server failure
semantics, especially explicit cell loss.

The design history and the Chinese-language as-built notes are in
[multi-server.zh-CN.md](multi-server.zh-CN.md).

## Placement and evacuation

Worker placement is sticky. Creating a worker chooses its cell explicitly, and
the plane does not rebalance workers by itself. A stateless worker can be moved
with the worker move API without losing its name, hostnames, versions, vars,
secrets or audit history. The move is make-before-break: the target first
applies an overlap publication with cron triggers suppressed, and only its
`APPLIED` acknowledgement allows the control plane to move placement, routing
and cron ownership.

Cell-local state does not move through that API. KV, D1, R2, queues, Durable
Objects, workflows, containers, volumes, service bindings and the other
cell-scoped blockers reported by the transferability endpoint still require an
application-specific migration or the appropriate restore workflow. The target
cell must also pass the same version-skew placement gate as new Worker creation.
See [Worker moves between cells](management-api.md#worker-moves-between-cells).

For planned maintenance, mark the source cell `DRAINING`, inspect each
worker's transferability, move the stateless workers one at a time, and only
then retire the cell. Draining refuses new placement but does not evacuate or
stop existing workloads.

## Declaring a cell lost

Use `LOST` only after confirming out of band that the host is destroyed or
permanently outside operator control. Silence alone is not proof: the desired
poll timestamp is throttled and best-effort, and a partitioned but still
running cell must not be declared lost merely because the control plane cannot
hear it.

The explicit declaration is:

```sh
printf 'authorization: Bearer %s\n' "$PLANE_ADMIN_TOKEN" |
  curl -fsS -X POST -H @- \
    -H 'content-type: application/json' \
    -d '{"expectLastPollBefore":"2026-01-05T06:07:08.123Z","reason":"host destroyed"}' \
    "$PLANE_URL/api/v1/cells/<cell id>/declare-lost"
```

`expectLastPollBefore` is the split-brain fence. If the plane has recorded a
desired-state poll after that instant, the declaration is refused with
`409 OF_CELL_LOST_FRESHNESS_MISMATCH`. The comparison uses the millisecond
precision exposed in the cells API, so the exact displayed `lastPollAt` can be
reused as an equality fence. The console's **Mark as lost** action
uses the newest poll time it displays as that fence (or the epoch when no poll
was ever recorded), requires a reason, and requires the operator to type the
cell name. The action appears only after polling has stopped or was never
observed; the plane remains the enforcement point either way.

A successful declaration is audited with the principal, reason, fence and
publication revision. Its effects are immediate:

- the cell is never a placement target while `LOST`;
- its next desired-state publication is an empty complete replacement;
- the cell credential can still pull and acknowledge that document, but other
  internal tenant-data and secret-bearing routes refuse it;
- existing catalog rows are retained for evidence and recovery planning;
- volume data on the host is not tombstoned, purged or garbage-collected by
  the empty document.

## Moving stateless workers from a lost source

Once the source is `LOST`, a stateless worker move follows the normal
transferability checks and target-overlap ordering, but it never waits for the
source to acknowledge removal. After the target acknowledges the overlap
publication, the control plane atomically:

1. moves `plane_workers.cluster_id` and the edge route index entry;
2. publishes the source-removal document; and
3. publishes the target-cutover document with cron ownership enabled.

The move then finishes `DONE`. Because the source is lost, its source document
is the same empty complete replacement projection. There is no split-brain
shortcut for a cell that has not explicitly been declared lost.

## When the machine returns

A restarted `LOST` cell uses its existing credential only to converge on the
empty desired document. It does not receive placements and does not regain
access to tenant data or decrypted workload secrets. If the machine was merely
partitioned and workloads must keep running there, do not reactivate it until
the operator has regained control and decided which side of any divergence is
authoritative.

Setting a `LOST` cell `ACTIVE` through the existing status endpoint is the
deliberate rollback of the declaration. It clears the loss metadata,
republishes the real desired projection, and writes a `cell.clear_lost` audit
event carrying the principal, original loss reason and publication revision.
Setting it `DRAINING` instead also republishes the real projection but keeps
the loss metadata for diagnosis and continues to refuse new placement;
activating it later clears the metadata and records the same audit without a
new publication. Either transition out of `LOST` withdraws any active Durable
Object failover and expires undelivered fence operations; it is temporarily
refused with `409 OF_CELL_DO_FAILOVER_FENCE_ACTIVE` if a fence copy already
delivered to a target could still execute. Neither transition automatically
moves workloads back; moved or restored workloads remain where they cut over
unless the operator moves them again.

The detailed operator procedure, including container volume restore elsewhere,
is in [Declare a cell lost and restore containers elsewhere](cells.md#declare-a-cell-lost-and-restore-containers-elsewhere).

## Losing the management node

Cells keep serving their last accepted snapshot while the plane is down, but
nothing can change until it returns. To recover in minutes instead of from a
backup, keep a warm standby of the control plane on a second machine; the
setup, fail over and drill are in
[Control-plane redundancy](control-plane-redundancy.md). Workloads that must
survive the management node belong on separate cell nodes: the built-in
`local` cell is not replicated.
