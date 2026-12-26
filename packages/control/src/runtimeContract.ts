/**
 * Cross-repository facts the runtime owns and this package mirrors.
 *
 * The runtime validates the same compute.desired snapshot and reports the
 * same ACK capability names. A numeric limit that is larger here lets one
 * worker produce a snapshot the cell rejects as a whole; a capability bit
 * gated here but never reported by the cell makes a feature permanently
 * unavailable. Both are checked in CI against the pinned runtime revision.
 *
 * `runtimeContract.test.ts` enforces the control side of the mapping and
 * `scripts/check-openflare-contract.mjs` enforces the runtime side.
 */

/** Unit of a runtime numeric bound, as published in `limits.json`. */
export type OfRuntimeLimitUnit = 'count' | 'bytes' | 'milliseconds' | 'mebibytes' | 'seconds'

export interface OfRuntimeLimitMirror {
  /** Exported constant in this package (or a shared module of it). */
  readonly control: string
  /** Constant in `snapshot-protocol/src/compute_desired.rs`. */
  readonly runtime: string
  readonly unit: OfRuntimeLimitUnit
}

/**
 * Control constants that mirror a runtime bound. Adding a mirrored bound
 * requires an entry here AND in `test/fixtures/limits.json`; omitting either
 * side fails `runtimeContract.test.ts`.
 */
export const OF_RUNTIME_LIMIT_MIRRORS: readonly OfRuntimeLimitMirror[] = [
  { control: 'OF_MAX_TENANTS', runtime: 'MAX_TENANTS', unit: 'count' },
  { control: 'OF_MAX_WORKERS_PER_TENANT', runtime: 'MAX_WORKERS_PER_TENANT', unit: 'count' },
  { control: 'OF_MAX_BINDINGS_PER_WORKER', runtime: 'MAX_BINDINGS_PER_WORKER', unit: 'count' },
  { control: 'OF_MAX_ROUTES_PER_WORKER', runtime: 'MAX_ROUTES_PER_WORKER', unit: 'count' },
  { control: 'OF_MAX_CRONS_PER_WORKER', runtime: 'MAX_CRONS_PER_WORKER', unit: 'count' },
  { control: 'OF_MAX_COMPAT_FLAGS', runtime: 'MAX_COMPAT_FLAGS', unit: 'count' },
  { control: 'OF_MAX_COMPAT_FLAG_LEN', runtime: 'MAX_COMPAT_FLAG_LEN', unit: 'count' },
  {
    control: 'OF_MAX_QUEUE_CONSUMERS_PER_WORKER',
    runtime: 'MAX_QUEUE_CONSUMERS_PER_WORKER',
    unit: 'count',
  },
  {
    control: 'OF_MAX_QUEUE_DELIVERY_DELAY_SECONDS',
    runtime: 'MAX_QUEUE_DELIVERY_DELAY_SECS',
    unit: 'seconds',
  },
  { control: 'MAX_WORKFLOWS_PER_WORKER', runtime: 'MAX_WORKFLOWS_PER_WORKER', unit: 'count' },
  { control: 'MAX_WORKFLOW_STEPS', runtime: 'MAX_WORKFLOW_STEPS', unit: 'count' },
  { control: 'OF_MAX_IDENTIFIER_LEN', runtime: 'MAX_IDENTIFIER_LEN', unit: 'count' },
  { control: 'OF_MAX_REF_LEN', runtime: 'MAX_REF_LEN', unit: 'count' },
  { control: 'OF_MAX_WORKER_NAME_LEN', runtime: 'MAX_WORKER_NAME_LEN', unit: 'count' },
  { control: 'OF_MAX_BINDING_NAME_LEN', runtime: 'MAX_BINDING_NAME_LEN', unit: 'count' },
  { control: 'OF_MAX_HOSTNAME_LEN', runtime: 'MAX_HOSTNAME_LEN', unit: 'count' },
  { control: 'OF_MAX_CRON_EXPR_LEN', runtime: 'MAX_CRON_EXPR_LEN', unit: 'count' },
  { control: 'OF_MAX_CPU_MS', runtime: 'MAX_CPU_MS', unit: 'milliseconds' },
  { control: 'OF_MAX_MEMORY_MB', runtime: 'MAX_MEMORY_MB', unit: 'mebibytes' },
  { control: 'OF_MAX_SUBREQUESTS', runtime: 'MAX_SUBREQUESTS', unit: 'count' },
  {
    control: 'OF_MAX_OUTBOUND_CONNECTIONS',
    runtime: 'MAX_OUTBOUND_CONNECTIONS',
    unit: 'count',
  },
  { control: 'OF_MAX_SERVICE_PROPS_BYTES', runtime: 'MAX_SERVICE_PROPS_BYTES', unit: 'bytes' },
  { control: 'OF_DO_TOMBSTONE_MAX', runtime: 'MAX_DELETIONS', unit: 'count' },
  { control: 'OF_MAX_CONTAINER_DELETIONS', runtime: 'MAX_CONTAINER_DELETIONS', unit: 'count' },
  {
    control: 'OF_MAX_STANDALONE_CONTAINERS_PER_TENANT',
    runtime: 'MAX_STANDALONE_CONTAINERS_PER_TENANT',
    unit: 'count',
  },
  { control: 'OF_MAX_CONTAINER_REPLICAS', runtime: 'MAX_STANDALONE_REPLICAS', unit: 'count' },
  { control: 'OF_MAX_CONTAINER_PORTS', runtime: 'MAX_STANDALONE_PORTS', unit: 'count' },
  { control: 'OF_MAX_CONTAINER_ENV', runtime: 'MAX_STANDALONE_ENV', unit: 'count' },
  {
    control: 'OF_MAX_CONTAINER_ENV_VALUE_BYTES',
    runtime: 'MAX_STANDALONE_ENV_VALUE_BYTES',
    unit: 'bytes',
  },
  { control: 'OF_MAX_CONTAINER_ARGV', runtime: 'MAX_STANDALONE_ARGV', unit: 'count' },
  {
    control: 'OF_MAX_CONTAINER_ARG_BYTES',
    runtime: 'MAX_STANDALONE_ARG_BYTES',
    unit: 'bytes',
  },
  { control: 'OF_MAX_CONTAINER_ROUTES', runtime: 'MAX_STANDALONE_ROUTES', unit: 'count' },
  { control: 'OF_MAX_CONTAINER_VOLUMES', runtime: 'MAX_STANDALONE_VOLUMES', unit: 'count' },
  {
    control: 'OF_MAX_CONTAINER_PUBLIC_TCP',
    runtime: 'MAX_STANDALONE_PUBLIC_TCP',
    unit: 'count',
  },
  {
    control: 'OF_MAX_PUBLIC_TCP_ALLOW_CIDRS',
    runtime: 'MAX_PUBLIC_TCP_ALLOW_CIDRS',
    unit: 'count',
  },
]

export interface OfControlOnlyLimit {
  readonly control: string
  readonly reason: string
}

/**
 * Bounds that exist only on the control plane. They must be listed explicitly
 * (with a reason) so a new `OF_MAX_*` export cannot silently skip the
 * cross-repository check.
 */
export const OF_CONTROL_ONLY_LIMITS: readonly OfControlOnlyLimit[] = [
  {
    control: 'OF_MAX_CELL_MEMORY_BUDGET_MB',
    reason: 'control-plane cell scheduling budget; not part of compute.desired',
  },
  {
    control: 'OF_MAX_JSON_BINDING_BYTES',
    reason:
      'runtime JSON-binding limit follows the pending jsonBindings bit (becoolme/openflare#345)',
  },
  {
    control: 'OF_MAX_JSON_BINDING_DEPTH',
    reason: 'plane intake nesting bound for JSON vars; the pinned runtime has no matching limit',
  },
  {
    control: 'OF_MAX_TRAFFIC_SPLIT_VERSIONS',
    reason:
      'control-plane intake bound on weighted version sets; stricter than the runtime MAX_TRAFFIC_SPLIT_VERSIONS (16)',
  },
  {
    control: 'OF_MAX_WORKER_ENV_ENTRIES',
    reason: 'request-side var/secret count; the runtime sees resolved bindings, not this budget',
  },
  {
    control: 'OF_MAX_WORKER_ENV_VALUE_BYTES',
    reason: 'request-side var/secret value bound; resolved bindings carry the render value only',
  },
]

export interface OfPendingRuntimeCapability {
  readonly name: string
  /** Runtime issue that must land before the bit can be removed from this list. */
  readonly issue: string
}

/**
 * Capability bits this control plane reads but the pinned runtime does not
 * report yet. CI keeps the gap visible: it fails when the runtime starts
 * reporting one of these (remove the entry and use the bit) and when the
 * control plane adds another one without recording it here.
 */
export const OF_PENDING_RUNTIME_CAPABILITIES: readonly OfPendingRuntimeCapability[] = [
  {
    // The pinned runtime does not report `containerStopTimeout` yet: the
    // per-container `stopTimeoutSecs` wire field lands with the runtime
    // stop-grace work tracked by becoolme/openflare#583. Remove this entry
    // (and gate on the bit) when a pin bump first reports it; until then the
    // plane omits the field and the cell default grace applies.
    name: 'containerStopTimeout',
    issue: 'becoolme/openflare#583',
  },
  {
    // `D1` writer takeover lands with the runtime takeover capability work
    // (becoolme/openflare#1399); until a pin bump reports the bit the plane
    // refuses D1 takeovers onto the cell.
    name: 'd1Takeover',
    issue: 'becoolme/openflare#1399',
  },
  {
    // `DO_FAILOVER_FENCE` lands with the runtime placement-fence work
    // (becoolme/openflare#1396); until a pin bump reports the bit the plane
    // refuses Durable Object failovers onto the cell.
    name: 'doFailoverFence',
    issue: 'becoolme/openflare#1396',
  },
  {
    // `WorkerDesired.placementGeneration` exists in the pinned runtime but no
    // ACK bit advertises it yet (becoolme/openflare#1401). Older cells reject
    // the unknown field, so until a pin bump reports the bit the plane omits
    // the generation and Cron lease handover falls back to lease expiry.
    name: 'placementGeneration',
    issue: 'becoolme/openflare#1401',
  },
  {
    // The opt-in node updater container reports this bit along with
    // trainVersion once its runtime-facing integration lands; the plane
    // already refuses NODE_UPGRADE ops unless the cell reports it.
    name: 'nodeUpdater',
    issue: 'becoolme/openflare#2420',
  },
  {
    // `CONTAINER_MIGRATION_PREPARE` has no runtime handler yet
    // (becoolme/openflare#1390). The plane refuses to create a cross-cell
    // container migration whose target does not report this bit, so until a
    // pin bump first reports it, migrations are refused up front instead of
    // freezing the source container.
    name: 'containerMigrationPrepare',
    issue: 'becoolme/openflare#1390',
  },
]

/**
 * Runtime ACK capabilities that are real but not plain booleans in
 * `OF_CELL_CAPABILITY_KEYS`; the control plane reads them through a dedicated
 * accessor instead. `doPlacementStore` joins this list once the pinned
 * runtime reports it: the runtime-capability classification test fails on
 * that pin bump until it is added here.
 */
export const OF_NON_BOOLEAN_RUNTIME_CAPABILITIES: readonly string[] = [
  'standaloneContainersPublicTcp',
  'storageDomain',
]
