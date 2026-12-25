# Cross-cell migration for stateful standalone containers (design)

Issue: #536. Parent design: #364.

This document defines how the control plane moves a stateful standalone container from one
cell to another.

Implementation status: the persisted state machine, management API, the
`planned` target-preparation step, the `quiescing` source step, the
`moving-data` staged-restore step, and the `deploying`/`verifying` target
executors are implemented, as are operator or configured automatic
confirmation, the plane-side `cutover` placement transaction (container, live
volumes, public-TCP release and target allocation, source retention arming),
stopped source-shadow retention and retention-expiry projection cleanup, and
the pre-cutover `rolling-back` compensation. Rollback supersedes active
migration-owned backup/restore operations (so late ACKs cannot validate an
abandoned generation), cancels a pending target-preparation operation,
withdraws the target shadow and its render-input secrets, and completes only on
fresh full-cell source runtime evidence for the frozen deployment. Public
ports are allocated at cutover rather than reserved at plan time. The operator
plan carries the expected target host-port mapping, and cutover recomputes it
under the target allocation lock before changing ownership; a stale mapping is
written back for reconfirmation instead of using the old confirmation.
Allocations that differ from the source port are recorded in the cutover step
output.
Target preparation mints one `CONTAINER_MIGRATION_PREPARE` cell operation on
the target. The target reports the frozen image digest pulled with its
migration-scoped registry credential, each target volume's absent/empty
preflight, and the public recipient of an ephemeral age keypair whose private
half stays only on that runner. The plane stores only the recipient public key
on the migration row and requires it for the final backup and staged restore.
Quiescing stops the source desired state, waits for an APPLIED source
publication and runner-confirmed stopped status, then mints one protected
`migration` backup per frozen volume sealed to the configured offline
recipients plus that ephemeral target recipient, and records each backup
identity on `plane_container_migration_volumes`. Data move probes every target volume
and stages the final backup through the target cell's non-destructive restore
prepare operation before minting any apply; a target cell that cannot prove
the target volume safe is a conflict, and a resume observes migration-owned
restore rows instead of writing the target twice.
The stopped desired state itself is also implemented end to end: the runtime
renders `stopped: true` on `StandaloneContainerDesired` (capability
`containerStoppedState`), the runner converges stopped containers to zero
instances while retaining volumes and reporting `stopped` in status, and the
plane exposes stop/start for standalone containers. Runtime execution of
`CONTAINER_MIGRATION_PREPARE` rides the matching cell/runtime release, which
reports the `containerMigrationPrepare` cell capability; migration creation
refuses a target without it (409 `OF_CELL_CAPABILITY_MISSING`) before freezing
the source. The plane validates the acknowledgement, fails closed on malformed
or mismatched evidence, and keeps the source untouched in `planned` on a
preparation failure or conflict. A preparation the target rejects for good
(an invalid request, or a target without the capability) or that still fails
(for example an image pull) after the last step attempt moves the migration to `rolling-back` on its own, so it never
waits indefinitely in `planned`; a target-volume conflict still waits for an
operator. See the runbook in `docs/operations.md`.

The migration is intentionally a **move with downtime**, not live replication. A container
volume has one authoritative writer. The source is quiesced before the final backup, the
backup is restored on the target, the frozen deployment is started there, and only then do
routes and public TCP exposures move.

## Existing constraints

The design is shaped by facts in the current system:

- `plane_containers.cluster_id` is the container's placement. `container_id` and
  `volume_id` are globally unique, while `(environment_id, name)` is unique for every live
  container independent of cell. A second shadow row with the same name cannot exist.
- The edge route index joins `plane_hostnames` directly to the container's current
  `cluster_id`. Updating that row therefore changes edge routing as soon as routers poll
  the index; it cannot be used early as a target-placement hint.
- Cells pull signed desired state. The plane cannot synchronously command a cell, so every
  transition must survive a crash between a database commit, a publication, a cell pull,
  and an ACK.
- Standalone containers currently have no first-class stopped lifecycle state. Reconciliation
  treats disappearance from desired state as removal of the container instance. That is not
  sufficient for quiescing because the final backup must run after all writers have stopped
  and must not race an automatic restart.
- Existing volume backups are cell-executed, uploaded by the cell directly to a
  plane-opened multipart object, and encrypted with age. The cell never receives S3
  credentials. Completion is accepted only after the plane verifies object bytes and
  SHA-256 metadata.
- Backup age recipients are offline disaster-recovery recipients. A target cell cannot
  decrypt an existing archive merely because it can download it. Migration therefore needs
  an explicit recipient/delegation design.
- Restore today is primarily a host-side staged script flow. It is not yet a general
  plane-mediated, cell-executed restore primitive. This design depends on that primitive
  rather than treating the manual script as part of the migration path.
- Persistent Docker volume names are deterministic and labelled by tenant/volume identity,
  not by user input. Nevertheless, runtime volume ownership checks alone do not prove that
  a target volume is empty or safe to overwrite.
- Public TCP is direct cell connectivity. The listener address and host-port pool belong
  to a cell (`standaloneContainersPublicTcp`). There is no central TCP proxy analogous to
  the edge HTTP route index, so a raw TCP endpoint cannot generally be moved without either
  an endpoint change or operator-controlled DNS.
- Project environment networks are currently cell-local. A worker service binding to a
  container on another cell is not routable by the current runtime.

## Decisions

### 1. Move the existing container row; do not create a shadow container row

The canonical `plane_containers` row is moved from the source cell to the target cell at
cutover. No second live container row is created.

Reasons:

- The per-environment `(environment_id, name)` uniqueness rule makes a same-name shadow row
  impossible without a temporary user-visible rename.
- `container_id` is already globally unique and is referenced by deployments, secrets,
  environment snapshots, volumes, hostnames, public ports, service bindings, audit history,
  and metrics. Preserving it keeps the application identity stable.
- `volume_id` is globally unique as well. The same volume ids can therefore be materialized
  on the target without an ownership-mapping layer.
- Deployment history and frozen rollback provenance remain attached to the same application
  instead of being copied into a new identity.

The disadvantage is that one row cannot represent source and target placement at once.
That concurrent state belongs in a migration object, not in a duplicate canonical row. The
migration object described below drives target-cell projection before cutover while the
canonical row remains on the source for route-index purposes.

### 2. Add a first-class stopped state before implementing migration

Migration requires a declarative stopped state; a one-off "backup hold" is not enough.

Add `STOPPED` alongside the live container lifecycle states (distinct from soft deletion),
and add a corresponding signed desired-state field such as `stopped: true` for a standalone
container. Semantics:

- The runner converges all workload replicas to stopped and does not start replacements.
- The container's volumes are retained and are not opened read-write by the workload.
- Routes may remain configured, but they have no ready backend while stopped; public TCP
  entries are not rendered as active listeners.
- A stopped container remains present in desired state until it is started, deleted, or
  removed by the migration projection. This is deliberately different from disappearance,
  which means teardown.
- Backup/restore execution must not depend on a running workload instance. If the runtime
  needs a mount namespace, it uses a stopped instance or a short-lived, fixed-image helper
  container owned by the runner; either way the workload writer remains stopped.

Old cell generations do not understand this field. Migration has three logical capability
requirements: stopped desired state, migration-aware backup recipients, and cell-executed
volume restore. This document uses the names `containerStoppedState`,
`containerMigrationBackup`, and `containerVolumeRestore`, plus
`containerMigrationPrepare` on the target for the preparation operation; if the staged-restore dependency
has already fixed the restore capability name, that name wins. For the first migration
version both source and target must report all applicable migration capabilities, in
addition to the existing `standaloneContainers` and `containerVolumeBackup` capabilities,
even though a given cell may exercise only a subset in one direction. The exact runtime
contract names and schemas are then registered through the normal cross-repository contract
process.

### 3. Use migration-scoped target projection before cutover

While the canonical container row remains on the source cell, the target cell cannot
otherwise receive the container in its signed desired state. The desired-state projection
therefore becomes migration-aware:

- normal rows continue to render on `plane_containers.cluster_id`;
- an active migration in `deploying`, `verifying`, `awaiting-cutover`, or `cutover` adds
  one target-shadow instance of the same `container_id` using the migration's frozen
  deployment id and resolved spec. The shadow is migration-controlled and runnable even
  though the canonical row is still stopped on the source;
- ingress routes and public TCP are deliberately omitted from the target shadow before cutover;
- after cutover, normal placement rendering replaces the target shadow. The projection must
  deduplicate by `container_id`: once the canonical row names the target cell it is the only
  target entry, even while migration state is still `cutover`. The rendered workload identity
  and spec must be equivalent so only the intentional route and public-TCP delta produces a new target
  revision;
- while the source is in migration quiesce it renders as `stopped: true`, not as a running
  container;
- after cutover the migration may keep a stopped source-shadow entry for the configured
  grace period. This preserves the stopped source instance/configuration for inspection.
  It never renders public TCP or starts replicas. Source volumes remain retained regardless.

`collectRenderInputs` must use the same migration-aware placement rules, with two distinct
secret scopes. Registry credentials required by the frozen image reference may be exposed to
the target as soon as target preparation starts, because the prepare step pre-pulls the pinned
image. Container environment secrets are exposed only when the target shadow first deploys.
For either migration shadow they are decrypted from the migration's sealed frozen environment
snapshot and emitted under the existing `ctrsec:<containerId>:<NAME>` references; mutable live
secret rows are not the authority for a shadow. After a rollback, future target render-input
pulls no longer contain either class of secret. This is a revocation of future distribution,
not a proof that a previously pulled secret was erased from cell memory; selecting the target
cell is therefore an explicit trust decision by the operator.

### 4. Freeze one exact deployment for the whole migration

A migration is admitted only when the active deployment is fully frozen:

- `freeze_state = 'frozen'`;
- immutable image digest is present;
- resolved non-secret spec is present in the deployment row;
- the sealed environment snapshot reference and sorted environment keys are present when
  the spec uses environment values;
- source commit provenance is preserved when the deployment came from a build.

The migration row copies the deployment id, image digest, spec hash, environment snapshot
id, and source commit. It uses these copied coordinates, not whatever happens to be active
later. The referenced immutable deployment row and sealed environment snapshot are
retention-pinned while any migration projection still needs them; deployment-history pruning
must skip rows referenced by a non-terminal migration or by a terminal migration whose
source shadow has not yet been removed. The migration does not duplicate the ciphertext.
Once shadow cleanup completes, normal rollback-history pruning may delete the deployment and
snapshot while the migration history keeps their ids and hashes. All container mutations are
blocked while a migration is active: redeploy, rollback,
environment/secret edits, volume edits, hostname changes, public-port changes, manual stop/
start, deletion, and creation of a second migration. Worker deployments or edits that would
create a service binding to the migrating container are also blocked, not merely detected at
preflight; otherwise a consumer could appear after validation. Source/target cell deletion,
project-environment deletion, and team deletion must likewise refuse or wait while either
cell participates in a non-terminal migration. Reads remain available.

Enforcement is a shared `assertNoActiveContainerMigration` check in every container mutation
and service-binding validation path plus a partial unique index allowing only one
non-terminal migration per container. Mutation paths and the migration reconciler must lock
rows in a documented order (container row first, then migration row, then cell rows in
ascending cell id order) to avoid deadlocks.

### 5. Persist migration-scoped public-port reservations

The current public-port table allows only one unreleased row per `(container_id, port_name)`.
That rule is correct for normal operation but cannot represent a source active row and a
target reservation at the same time. The implementation should extend the existing table
rather than invent a second allocation authority:

- add nullable `migration_id` and an allocation state such as `ACTIVE` or `RESERVED`;
- keep one `ACTIVE` row per `(container_id, port_name)`;
- allow one `RESERVED` row per `(migration_id, port_name)`;
- enforce target `(cluster_id, host_port)` uniqueness across both active and reserved rows,
  while still respecting the post-release cooldown of released rows;
- render only `ACTIVE` rows into `publicTcp`.

A rollback releases target reservations. Because a never-activated reservation never served
client traffic, it may become reusable immediately. At cutover the source active rows are
released with the normal cooldown and the target reservations become active in the same
transaction as placement.

### 6. Refuse service-binding consumers in the first implementation

Project networks are cell-local today. If a worker on the source cell has an active service
binding to the migrating container, moving the container makes that binding unreachable.
The first implementation must fail preflight closed with an explicit conflict such as
`OF_MIGRATION_SERVICE_CONSUMERS` and list the consuming workers/bindings.

The operator can remove the binding first or wait for cross-cell project networking. Silent
breakage is not acceptable, and merely asking for confirmation cannot make an unroutable
binding work. This limitation does not affect containers reached only through ingress
hostnames or public TCP.

## State machine

The parent state machine is normative:

```text
planned
  → quiescing
  → moving-data
  → deploying
  → verifying
  → awaiting-cutover
  → cutover
  → done

rolling-back → rolled-back
```

`rolling-back` is reachable from every state before `cutover`. One executor-internal
safety edge is not part of the general transition API: when endpoint-plan invalidation
is detected before any ownership mutation in the cutover placement transaction, that
transaction may return `cutover` to `awaiting-cutover` only when the same update clears
the stale confirmation and source retention has not been armed. That reset exists solely
so the refreshed endpoint can be confirmed again; it is not rollback after placement.

The cutover placement commit is the point of no return: once it commits the migration only
retries forward. Returning after cutover is a new reverse migration or an operator
disaster-recovery procedure, not rollback of the finished move.

There is no separate user-visible `failed` state. A step failure is recorded on that step
while the migration remains in its current state. Retryable failures are retried with
bounded backoff; conflicts and non-retryable failures stop the reconciler until the operator
retries or rolls back. This keeps the parent state machine small while preserving exact
failure evidence.

### State meanings

| State              | Meaning                                                                                                                                                         | Exit condition                                                                      |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `planned`          | Migration row, frozen inputs, target preparation, image pre-pull, volume preflight, and public-port reservations are being established. No workload change yet. | Target preparation complete with no conflict.                                       |
| `quiescing`        | Source is marked stopped, the source publication is applied, no writer remains, and one final backup per volume is created and verified.                        | All final backups are `DONE` and protected.                                         |
| `moving-data`      | Target cells download, decrypt, stage, validate, and apply the final backups.                                                                                   | Every volume restore is `DONE`.                                                     |
| `deploying`        | The frozen deployment is projected onto the target without public TCP and the target applies it.                                                                | Target publication ACK and observed deployment match.                               |
| `verifying`        | Runtime health plus payload-specific checks execute on the target.                                                                                              | All required checks pass.                                                           |
| `awaiting-cutover` | Target is ready but edge routes and public TCP still belong logically to the source placement. Operator confirmation or approved automatic cutover is pending.  | Confirmed cutover request.                                                          |
| `cutover`          | Placement, volume rows, and public-port ownership move in the point-of-no-return transaction; target public TCP is published; source retention is armed.        | Target cutover revision is applied and route-index input now names the target cell. |
| `done`             | Target is authoritative. The migration is immutable history. Source-shadow cleanup may still be pending as a cleanup detail, but no migration decision remains. | Terminal.                                                                           |
| `rolling-back`     | The pre-cutover move is being unwound safely, stopping any target shadow before restarting the source when necessary.                                           | Source authoritative service restored or operator intervention required.            |
| `rolled-back`      | The move was abandoned before cutover. Source remained/again became authoritative.                                                                              | Terminal.                                                                           |

## Persistence model

The implementation needs four persistent record groups. Names can be adjusted during
implementation, but the information content cannot.

### `plane_container_migrations`

One row per migration attempt:

- `migration_id` primary key;
- `container_id`, `team_id`, `environment_id`, `source_cell_id`, `target_cell_id`;
- `state` using the state machine above;
- frozen deployment coordinates: `deployment_id`, `image_digest`, `spec_sha256`,
  `env_snapshot_id`, `source_commit`;
- caller idempotency key, unique for the team/container while the migration is retained;
- public TCP plan and required confirmation digest;
- source retention deadline and source-shadow cleanup state;
- current error/conflict summary, retry count, timestamps, actor, and terminal timestamp.

A partial unique index permits only one migration per container whose state is not `done`
or `rolled-back`.

### `plane_container_migration_steps`

One row per logical step execution:

- `(migration_id, step_key, attempt)` primary key, so a retry never overwrites the
  evidence of the attempt whose idempotency key it reused or superseded;
- `input_hash` and bounded canonical input JSON;
- `status`: `PENDING`, `RUNNING`, `DONE`, `FAILED`, `CONFLICT`, `SKIPPED`, or
  `ROLLED_BACK`;
- `attempt`, stable `idempotency_key`, optional cell op id, publication cell/revision;
- bounded output JSON, structured error, started/finished timestamps.

The input hash is part of idempotency: a retry with different inputs is a new attempt and
must not reuse a prior result.

### `plane_container_migration_volumes`

One row per `(migration_id, volume_id)`:

- volume name and mount path from the frozen spec;
- selected payload kind, consistency mode, restore mode, and validation kind;
- backup id/op id, object key, bytes, SHA-256, encryption recipient set hash;
- restore op id, staging identity, target-volume preflight evidence, apply evidence;
- per-volume status and structured conflict details.

Backup history rows deliberately keep their original source `cluster_id` because they are
history. At cutover only the live `plane_container_volumes.cluster_id` rows referenced by
the frozen deployment move with the container, so future backup scheduling and deletion
lifecycle for the migrated data belong to the target cell. Soft-deleted volume rows that are
already in a source retention window are not moved: their bytes are still on the source and
their existing purge lifecycle must finish there. Migration-created backups should use a new
`kind = 'migration'` rather than overloading manual or pre-deploy history; the migration
volume row carries the binding back to the migration attempt.

Runtime status persistence must become migration-aware as part of the implementation. The
current runtime tables are effectively container-keyed, while a migration intentionally has
a stopped source shadow and a running target shadow on two cells. Status and instance rows
must either be keyed/scoped by `(container_id, cluster_id)` (and the instance key extended
with `cluster_id`) or provide an equivalent migration-scoped evidence channel. Without that
change the two cells can overwrite each other's rows and verification evidence is not
trustworthy.

### Migration events and audit

Every state transition and every step transition writes:

1. the machine-readable step/migration row update; and
2. an append-only migration event; and
3. a normal platform audit event when the transition was actor-visible

in the same database transaction as the state change. Details never include plaintext
secrets, private age keys, presigned URLs, or S3 credentials. Large outputs are digested or
truncated.

## Idempotency and crash recovery

The migration reconciler is a database-backed saga driver. A periodic scanner runs under a
plane-replica leader lock, while each transition is claimed with a per-migration advisory
lock and the migration row lock. Multiple migrations may therefore proceed concurrently, but
exactly one plane replica drives a given migration transition. The reconciler is triggered
by cell op ACKs, desired-state ACKs, container status pushes, operator actions, and the
periodic scan.

The crash rule is strict:

> A step is complete only when its output row and the migration transition commit together.
> Any crash before that commit causes the step to be rediscovered and either resumed through
> the same persisted idempotency key or retried as a new attempt.

Side effects are constrained to shapes that can be made idempotent:

- database-only changes are committed with their publication in one per-cell transaction;
- cell operations are minted in the same transaction that records their op id;
- op ids and object keys are stable for an attempt, so a rediscovered operation is attached
  rather than duplicated;
- publications record their allocated revision in the step row in the same transaction;
- restore staging volume names are deterministic functions of migration id, volume id, and
  attempt. An interrupted restore inspects migration-owned stage markers. It may resume a
  complete validated stage or discard an incomplete migration-owned stage. If apply crashes
  after writing part of a target volume, the next attempt may recreate that target only when
  the runner's local marker proves the partial volume was created by the same migration,
  restore attempt lineage, and empty/absent pre-apply target; otherwise it is a conflict.
  Cleanup never guesses from the volume name alone;
- backup objects remain immutable once `DONE`. A retry creates a new backup id/object key
  rather than mutating the completed object.

External time is never trusted as proof. Completion requires a cell ACK or status row whose
evidence matches the step input: same op id, migration id, volume id, deployment id, image
digest, bytes, and SHA-256 as applicable.

Publications need one additional rule because normal publication renewal may supersede a
migration revision before a slow cell pulls it. A publication step records both its first
revision and the signed payload digest. An ACK at that revision, or at a later revision with
the same payload digest on the same cell, satisfies the wait. A different payload digest is
not completion evidence; the reconciler re-evaluates current migration state instead of
assuming what the cell applied. The normal renewal job is therefore safe and also provides
the keepalive for long-lived migration shadows: because renewal rebuilds current state, the
migration-aware projection is carried into renewal revisions without a separate migration
keepalive mechanism.

### Step contract table

| Step                 | Inputs                                                                                            | Outputs                                                                                                      | Idempotency key                               | Rollback action if migration is cancelled after it starts                                                                                                                                    |
| -------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Create/plan          | Container id, target cell, caller key, cutover options, retention, public-TCP acknowledgement     | Migration row, frozen deployment coordinates, volume/port plan                                               | caller key, scoped to team+container          | Release migration-owned reservations and mark the plan rolled back; never delete the migration/audit history. No workload action.                                                            |
| Prepare target       | Migration id, frozen image digest, volume ids/names, target cell                                  | Ephemeral restore recipient public key, image pre-pull evidence, target-volume preflight evidence            | `<migration>:prepare-target:<attempt>`        | Mint cleanup of migration key/stage state; release public-port reservations. No workload action.                                                                                             |
| Reserve public TCP   | Active source port rows, target capability/pool                                                   | Reserved target host ports and endpoint diff                                                                 | `<migration>:reserve-public-tcp`              | Mark reservations released; source rows remain untouched.                                                                                                                                    |
| Quiesce source       | Migration id, frozen spec, source publication input                                               | Source stopped publication revision, ACK/no-running evidence                                                 | `<migration>:quiesce:<attempt>`               | If target has never run, publish/start source immediately and wait for its ACK.                                                                                                              |
| Backup one volume    | Migration id, volume id, mount path, payload kind, target ephemeral recipient, backup destination | Protected backup id, object key, bytes, SHA-256                                                              | `<migration>:backup:<volume-id>:<attempt>`    | Do not delete the verified backup; restart source when safe. Pending ops are cancelled or ignored after cancellation.                                                                        |
| Restore one volume   | Backup id/object metadata, target volume id/name, payload validation policy                       | Staged-restore evidence, target volume identity, validation output                                           | `<migration>:restore:<volume-id>:<attempt>`   | Clean migration-owned staging. Target volume is retained by default; deletion requires an explicit operator discard confirmation. Restart source after confirming target was never deployed. |
| Deploy target        | Frozen deployment/spec/env snapshot, volume ids, migration projection state                       | Target publication revision, ACK, observed deployment id/digest                                              | `<migration>:deploy-target:<attempt>`         | Remove target shadow and wait for target no-running evidence before restarting source.                                                                                                       |
| Verify target        | Deployment evidence, health-check policy, per-payload validation plan                             | Health result and bounded payload-check results                                                              | `<migration>:verify-target:<attempt>`         | Same as deploy: stop target shadow first, then restart source.                                                                                                                               |
| Confirm cutover      | Operator identity, endpoint diff digest, optional DNS acknowledgement                             | Confirmation record in `awaiting-cutover`                                                                    | `<migration>:confirm-cutover`                 | Before placement commit, still roll back as deploy/verify. After commit, rollback is closed.                                                                                                 |
| Cutover placement    | Migration id, source/target cell ids, port reservations, frozen deployment id                     | Updated container/volume placement, released source ports, active target ports, cutover publication revision | `<migration>:cutover`                         | None. This is the point of no return; failures retry forward.                                                                                                                                |
| Retire source shadow | Migration id, source cell, retention state                                                        | Source cleanup publication revision or retained-until evidence                                               | `<migration>:retire-source`                   | Not applicable after `done`; retry cleanup forward. Volumes are never purged by this step.                                                                                                   |
| Rollback begin       | Origin state, actor/reason                                                                        | `rolling-back` transition and rollback plan                                                                  | `<migration>:rollback`                        | Not applicable; rollback is itself the compensation.                                                                                                                                         |
| Stop target shadow   | Target cell, migration projection state                                                           | Target removal publication revision/ACK/no-running evidence                                                  | `<migration>:rollback-stop-target:<attempt>`  | Continue rollback; never start source until this proves no target writer.                                                                                                                    |
| Restart source       | Source cell, frozen deployment, stopped state                                                     | Source active publication revision/ACK/health evidence                                                       | `<migration>:rollback-start-source:<attempt>` | Retry forward to restore the authoritative source.                                                                                                                                           |
| Finish rollback      | Rollback evidence, retained artifact list                                                         | `rolled-back`, released reservations, cleanup acknowledgement                                                | `<migration>:rollback-finish`                 | Terminal.                                                                                                                                                                                    |

Attempts advance only when inputs change or a prior attempt failed. Reusing the same key
after success returns the recorded result; it never executes the side effect again.

## Quiesce and final backup

`planned` performs as much validation as possible before downtime begins:

1. Validate target cell existence, `ACTIVE` status, capabilities, and compatibility. If the
   container has verified route-enabled hostnames, the target must already have at least one
   registered edge endpoint. A container with volumes is planned only when the whole volume path
   is ready: the source cell reports `containerStoppedVolumeArchive` and `containerVolumeBackup`,
   the target cell reports `containerVolumeRestore`, age backup recipients are configured, and
   every volume resolves to an enabled backup destination. Otherwise creation is refused with the
   specific reason before a migration row exists, and the same readiness gate runs again in
   `quiescing` immediately before the source is stopped — never only at `moving-data`, where the
   source would already be down. Containers without volumes skip the gate.
2. Prove with the rollback planner that the frozen version can still run where it is about to
   go — a cached redeploy, a registry re-pull of the pinned digest, or a rebuild from the
   recorded source commit — and that the source container is still present for the in-place
   restart a rollback needs. If the planner finds no usable mode, planning is refused with the
   planner reason before the migration leaves `planned`; the source is never stopped.
3. Validate the frozen deployment and registry credential references, and prove that the
   target `(team_id, cluster_id, name)` allocation is free. Per-environment uniqueness is
   global, but the additional team/cell/name unique index can still collide with a container
   of the same team and name in another environment on the target cell.
4. Enumerate service-binding consumers and fail closed if any exist.
5. Reserve target public TCP ports and compute the endpoint diff. Reservations copy the exact
   `allowCidrs` policy of their source exposures.
6. Require every volume to have no active manual, scheduled, or pre-deploy backup, and make
   the backup scheduler skip the volumes while the migration is non-terminal. Manual backup
   creation is blocked by the same mutation freeze.
7. Mint `CONTAINER_MIGRATION_PREPARE` on the target. The target generates an ephemeral age
   keypair for the migration, persists the private key locally, returns only the public
   recipient, refreshes its migration-aware render inputs, pre-pulls the pinned image where
   possible, and inspects target volumes. A missing registry credential is a retryable
   prepare failure, not a reason to continue without validating the image pull.
8. If any target volume is non-empty or unknown, record the conflict before the source is
   stopped.

Only after those checks does `quiescing` begin:

1. In one source-cell transaction, mark the container stopped and publish the source
   desired revision.
2. Wait for the exact revision to be applied and for runtime evidence that no workload
   replica is running. A missing runtime row alone is not proof; it must be tied to the
   post-quiesce status push/revision.
3. Mint one backup operation per volume. The operation uses the stopped consistency
   guarantee rather than the old stop-and-restart backup mode. Backup validation must accept
   a volume owned by a stopped desired container; it must not require a running writer or
   restart one. The operation includes the normal offline backup recipients **plus** the
   target's ephemeral migration recipient.
4. Mark successful backups `protected` so retention cannot remove the only consistent copy
   mid-move or during the post-cutover source-retention window. The migration volume row
   records whether it set protection. Explicit migration cleanup clears only that
   migration-set bit after the retention need has passed, and never clears protection the
   operator had independently requested.
5. Move to `moving-data` only after every volume has a `DONE`, byte- and hash-verified
   backup.

Because all workload writers are stopped before the first final backup starts and remain
stopped until cutover or rollback, independently produced volume archives represent the
same quiesced application generation even though they finish at different wall-clock times.

### Payload selection and consistency honesty

The migration volume row records the payload kind, consistency mode, restore mode, and
validation kind rather than hiding them behind a generic "backup done" flag. It also records
the quiesce mode. `stop` quiesce is the universal mode described above. A future
`maintenance-capture` mode may keep a database process available to a fixed payload capture
mechanism while ingress, service bindings, scaling, and all other tenant write paths are
disabled; it must be enforced by the runtime/template contract and is not an arbitrary
operator shell or a vague application-level hope. The payload planner chooses the strongest
kind supported by the template, source cell, target cell, restore implementation, and
available quiesce mode:

- plain volumes use `volume-tar` with the catalogued crash-consistency guarantee and
  `volume-shape` validation;
- database payload kinds (`postgres-dump`, `mysql-dump`, `redis-rdb`, and
  `mongodb-archive`) may be selected only when the runtime has a payload-specific capture
  path that can prove tenant writes are quiesced while the capture runs;
- logical restore modes and their query/ping validations then use the same staged-restore
  operation family rather than a separate migration-only mechanism.

A graceful workload stop improves the input to a volume archive, but the plane must not
relabel `volume-tar` as transactional or offline consistency merely because quiesce was
requested. If stop evidence shows a forced kill, the archive is still only the payload's
catalogued crash-consistent representation. Payloads whose consistency requirements cannot
be met by the available capture path fail planning closed; they are not silently downgraded.
The initial implementation may therefore support the volume-tar path before logical database
payloads, but the state machine and persistence format are payload-neutral.

## Cell-executed staged restore

Migration must not use the host-side restore script as an implicit dependency. It uses a
signed cell operation, tentatively `CONTAINER_VOLUME_RESTORE`, implemented by the same
staged-restore work tracked by the parent program.

### Restore recipient model

The target cell generates the ephemeral age keypair during prepare. Concretely,
`of-container-runner` owns generation and storage because it is the component that decrypts
and extracts the archive; the cell controller merely transports the public key in the op
result. The private key is migration-scoped, local to the runner, mode `0600`, and never
appears in the plane database, a cell op payload, logs, status, or audit output. The public
key is returned to the plane and stored in migration state. The source backup archive is
encrypted to both:

- the normal offline backup recipients, preserving disaster recovery; and
- the target migration recipient, authorizing exactly this target cell to restore this
  backup generation.

The target destroys the private key once every restore for the migration is successfully
complete, or during rollback cleanup if rollback happens earlier. If the key is lost before
restore, the migration cannot decrypt the archive. Since the source is still intact before
cutover, the safe recovery is rollback or operator-approved restart of the migration process
with a new backup generation; the plane must not ask operators to paste the private key into
a database-backed op payload.

### Download path

The restore op payload contains object identity and verification metadata, not a presigned
URL. When the target cell executes the op it authenticates to an internal plane endpoint,
which authorizes the cell/migration/op binding and returns a short-lived presigned GET or
redirect. The URL is never persisted in op payload, migration output, logs, or audit rows.

### Staged apply

For each volume:

1. Download to a bounded migration spool on the target cell.
2. Verify byte count and SHA-256 against the plane-recorded backup metadata before decrypting.
3. Decrypt/decompress/extract into a separate migration-owned staging volume. Extraction is
   a hostile-archive boundary even though the normal source is a platform cell: enforce path
   normalization, reject absolute paths and traversal, constrain hardlink/symlink targets,
   and bound decompressed bytes, file count, and depth before anything reaches the target.
4. Run the payload's restore validation before apply. For `volume-tar`, this is the
   `volume-shape` validation: non-empty archive shape plus payload-specific structural
   checks such as PostgreSQL `PG_VERSION`/layout validation where present. Logical payload
   kinds added later use their catalogued validation (`postgres-query`, `mysql-query`,
   `redis-ping`, or `mongodb-query`) rather than arbitrary shell commands.
5. Immediately before apply, inspect the target volume under a runner-local migration lock.
6. If and only if the target is absent or proven empty and correctly owned, create/write the
   target volume from the validated stage.
7. Remove the migration-owned staging volume and spool after success. Incomplete staging may
   be removed on retry only when its migration ownership label and marker exactly match.

The first implementation can use copy-from-stage rather than an atomic rename because Docker
volumes cannot be renamed. Since the workload has not started on the target, correctness does
not require a blue/green volume swap; staging exists to validate the archive and to keep a
partial download/extract away from the real target. Apply is still not atomic, so the runner
must record migration-owned apply-start and apply-complete markers in runner-local metadata
outside the volume's data path (Docker volume labels alone are not sufficient for a
pre-existing empty volume). Retry may discard a partial target only when those markers and the
recorded pre-apply state prove migration ownership as described above; absence of proof is a
conflict, not a cleanup opportunity.

### Unknown-target-volume conflict rule

The rule is absolute:

> If emptiness, ownership, or exclusivity cannot be determined, the volume is treated as
> non-empty and migration stops without writing it.

A target is safe only when the cell can prove one of:

- the Docker volume does not exist, so the runner creates it with the expected labels; or
- it exists, is local, is owned by the same tenant/environment/volume id, has the expected
  runner labels, is not attached to any container, and an authoritative directory listing
  proves it empty.

Docker errors, timeouts, unsupported volume drivers, missing or mismatched ownership labels,
uncertain attachment state, and listing failures are all conflicts. The conflict record
includes the target volume name, evidence kind, and whether the volume pre-existed, but not
file contents. The migration halts in `planned` or `moving-data` according to where the
conflict was found. The operator may clean up externally and retry, explicitly discard
migration-owned data where the implementation offers that confirmation, or roll back.
Automatic overwrite is never allowed.

## Deployment and verification on the target

After all restores complete, `deploying` publishes the target shadow:

- same `container_id` and volume ids;
- same frozen deployment id and image digest;
- same resolved non-secret spec and sealed env snapshot;
- no ingress routes before cutover;
- no active public TCP entries before cutover.

The plane cannot dial the target cell directly. Verification therefore uses cell-reported
evidence and mediated cell execution only:

1. exact target publication revision is applied;
2. runtime status names the target cell, frozen deployment id, matching image/spec digest,
   expected replica count, and ready replicas;
3. the deployment's configured health check is healthy;
4. payload-specific validation passes.

Payload validation uses fixed, allowlisted templates. `volume-tar` restore shape was already
checked at restore time; container health then proves the workload can use the data. Logical
database payloads use their catalogued query/ping validations. Any extension of the exec or
verification template set must remain declarative and fixed-argv; migration must never become
a channel for arbitrary shell execution.

Inconclusive infrastructure errors stay retryable with bounded evidence. A real health or
payload verification failure is recorded on the step and moves the pre-cutover migration
to `rolling-back`; it must not be hidden by repeated restarts.

## Cutover

### HTTP routes and custom domains

Hostnames stay attached to the same `container_id`; no hostname row is rewritten, re-verified,
or reissued. Managed and custom domain ownership state is unchanged because only the upstream
cell changes. The placement update is the route switch:

1. before cutover the canonical row still names the source cell, so the edge route index
   keeps source placement even though the source backend is stopped;
2. the target is already running and verified through its target-shadow projection;
3. the cutover transaction moves `plane_containers.cluster_id` and live volume rows to the
   target;
4. the next route-index version therefore points every verified, route-enabled hostname at
   the target cell endpoints;
5. edge routers converge as they poll. Routers keep their last good table during a failed
   poll, so convergence is deliberately ordered but not instantaneous. `done` means the
   route-index input and target desired state are correct; it cannot prove that every edge
   router has already polled the new version because routers do not ACK the index.

There is no dual-write period: the source writer stopped before backup. A stale edge router
can send traffic to the source ingress briefly, where there is no ready backend; this is
bounded by router polling and is preferable to sending writes to two copies.

### Public TCP

Public TCP cannot be transparently live-migrated with the current data plane. The protocol
has no central TCP proxy, and the advertised address is cell-specific. Migration therefore
defines cutover as a bounded endpoint handoff, not connection preservation:

1. At plan time, every active source exposure is mapped to a target reservation inside the
   target cell's configured pool. The same numeric host port is preferred when it is inside
   the pool and free; otherwise the allocator chooses another port.
2. The migration refuses to start if the target lacks public TCP capability or cannot
   reserve every required port. It must not silently drop exposures.
3. The source row remains active but ineffective while the container is stopped. Target
   reservations are not rendered as listeners before cutover.
4. The cutover transaction releases source rows and activates target rows. The next target
   publication renders the `publicTcp` entries; `of-tcp-ingress` then binds the target
   listeners.
5. Existing TCP connections were already closed at quiesce. New clients use the target
   endpoint after it opens.
6. If the target advertised endpoint differs in address or port, migration creation or the
   cutover confirmation must include an explicit acknowledgement of the exact old→new
   endpoint diff. Silent endpoint changes are forbidden.

The current pre-enable implementation does not yet persist target reservations. It uses the
smaller safety interlock: the reviewed plan carries the expected target
host-port mapping, and the cutover transaction recomputes that mapping under the target
allocation lock before ownership changes. A mismatch refreshes the plan and requires a new
confirmation. Reservation rows with expiry remain the preferred hardening before the full
migration capability is enabled.

If the cell capability address is an operator-controlled DNS name, an operator can keep a
stable logical endpoint by repointing that name during the migration runbook. The plane does
not own that DNS change and must not claim to have completed it. The cutover UI/API should
show the required DNS evidence as an operator checklist item; automated DNS integration is a
separate feature.

The cooldown semantics of released source host ports still apply. A released source port is
not reusable by another tenant until `reusable_after`, even if the migration is rolled back
or completed.

### Point of no return

The placement transaction is one target-cell mutation+publication transaction:

- assert migration is `awaiting-cutover`, the frozen deployment still matches, the target
  capabilities/public-port pool still satisfy the plan, and a target edge endpoint is still
  registered when routed hostnames exist;
- update container placement and state;
- update exactly the live, frozen-spec volume rows to the target cell while leaving prior
  soft-deleted retention rows on the source;
- release source public-port rows and activate target rows;
- arm source retention (default 24 hours, operator-configurable from 1 to 168 hours);
- allocate/sign/record the target cutover revision;
- transition the migration to `cutover` and write event/audit rows.

The migration-aware source projection must render the retained stopped source-shadow entry
byte-for-byte like the pre-cutover stopped source entry. Migration metadata does not belong
in the runtime desired document. This prevents the placement move itself from unexpectedly
changing the source cell's desired content. A later retention cleanup publication is the
deliberate removal point.

If any part fails, the whole transaction rolls back and rollback is still possible. After
commit, rollback is closed. The reconciler then waits for the exact target ACK, retries or
republishes expired desired state as needed, and transitions to `done` only when the target
revision is applied.

## Rollback semantics

Rollback is compensation, not time travel. The source volumes are never written by the
migration, so pre-cutover rollback can always return authority to the original data. Target
copies are not authoritative and are retained unless the operator explicitly approved a
narrow cleanup.

Rollback choreography depends on the origin state:

- From `planned`: release reservations and migration keys/staging. The source was never
  stopped.
- From `quiescing` or `moving-data`: no target workload has been deployed. Stop minting new
  migration operations, then publish/start the source and wait for evidence. In-flight backup
  or restore work is cooperatively cancelled where the runtime supports it; otherwise it is
  allowed to finish but its result is marked superseded for this migration. A late backup ACK
  must not turn an abandoned, potentially post-restart archive into a valid migration backup.
  Before any destructive staging/target cleanup, rollback waits for those operations to reach
  a terminal or expired state. A backup that completed while the source was continuously
  quiesced remains protected history until terminal cleanup.
- From `deploying`, `verifying`, or `awaiting-cutover`: first remove the target shadow and
  wait for target evidence that no instance is running. Only then publish/start the source.
  This ordering prevents two writable copies.
- From `cutover` or `done`: rollback is not available.

Rollback completion means the source start revision was applied and the container reached at
least its configured startup/health evidence, or the migration remains in `rolling-back`
with operator-visible evidence. Marking `rolled-back` merely because the publication was
minted would hide a failed restart.

Migration-owned staging volumes may always be removed once their exact labels/markers match.
Target volumes are different: they may contain the only copy of writes made by a target test
or operator action. The default is retention with the volume names recorded in rollback
output. Automatic deletion is allowed only when all of the following are proved:

1. the volume did not exist before migration;
2. it was created by this migration attempt and carries exact migration labels;
3. the target shadow never started after the restore; and
4. the operator explicitly requested discard.

If any condition is unknown, retain the volume. A later retry treats it according to the
normal target-volume conflict rule.

## API surface

The exact OpenAPI shape is implementation work, but the control API needs at least:

- `POST /api/v1/containers/:containerId/migrations` — create a plan. Body includes target
  cell id, caller idempotency key, automatic/manual cutover choice, source retention
  duration, and public-TCP endpoint-change acknowledgement when required.
- `GET /api/v1/container-migrations/:migrationId` — state, per-step/per-volume progress,
  endpoint diff, conflicts, and audit-safe outputs.
- `POST /api/v1/container-migrations/:migrationId/retry` — retry a retryable or resolved
  conflict step as a new attempt.
- `POST /api/v1/container-migrations/:migrationId/cutover` — confirm and enter cutover
  from `awaiting-cutover`.
- `POST /api/v1/container-migrations/:migrationId/rollback` — compensation before cutover,
  optionally with an explicit target-data discard confirmation.

When implemented, these operations are resource/API contract changes: they must be added to
the resource catalog, OpenAPI, generated console types, audit/step-up policy, and the test
matrix in the same implementation change. Runtime protocol additions must be pinned through
the normal cross-repository contract process.

## Security properties

- The plane never sees plaintext volume data and never stores the target private age key.
- Normal offline backup recipients still work after migration; migration does not weaken
  disaster-recovery encryption.
- The target cell receives only the migration generation it is intended to host. Ephemeral
  keys are not reusable across migrations.
- Cells do not receive S3 credentials or long-lived object URLs.
- Secrets are distributed to the target only because the operator selected it as the future
  host, and only for the period required by the migration projection.
- Migration ops are signed through the existing cell-op channel; strict op payload schemas
  and capability gates fail closed on older cells.
- Every overwrite-sensitive operation fails closed. Unknown is non-empty.
- Operator confirmations are bound to a digest of the exact endpoint diff, not a generic
  checkbox that can survive changed inputs.

## Observability

The migration status response must expose enough information to resume or debug without
reading database rows:

- current state, current step, retry/attempt, next retry time;
- source and target publication revisions and ACK states;
- per-volume backup/restore progress, bytes, SHA-256, validation state, and conflicts;
- target endpoint diff and acknowledgement state;
- rollback origin state and compensation progress;
- source retention deadline and cleanup state.

Implementation metrics and public statistics fields must be registered in the metrics
catalog when added. At minimum operators need migration state counts, step duration, failure
kind counts, conflict counts, and oldest non-terminal migration age.

## Required implementation tests

The parent issue requires crash/resume coverage. The implementation should test at least:

- crash before and after every step commit, proving no duplicate op/publication/backup is
  created;
- duplicate cell ACK, duplicate operator retry, repeated create with the same caller key;
- plane restart while backup upload, restore download, staging validation, and apply are in
  progress;
- target volume absent, empty/owned, non-empty, wrong-owner, non-local driver, Docker error,
  and unknown listing result;
- rollback from every pre-cutover state, including a running target shadow;
- cutover transaction failure before commit and ACK failure after commit;
- public TCP same-port preservation, changed-port acknowledgement, missing target pool, and
  cooldown preservation;
- target render-inputs secret inclusion and withdrawal across deploy/rollback;
- route-index placement before and after cutover;
- service-binding consumer preflight refusal;
- multi-volume failure ordering and per-volume retry;
- expired publications/ops and replacement attempts.

## Deliberate non-goals

- Zero-downtime volume replication or live TCP connection migration.
- Cross-cell overlay networking for service bindings.
- Automatic deletion of source volumes after migration. The grace period controls only the
  stopped source shadow/configuration; source volume data is retained unless an operator
  independently deletes it through the normal volume lifecycle.
- A reverse-move fast path after cutover. A reverse move is a new migration and remains
  subject to target-volume safety rules.
- Arbitrary operator SQL/shell verification commands.
- Implementation code in this issue.
