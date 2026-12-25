/**
 * OfControlStore — the persistence port for the OF runtime adapter.
 *
 * Portable: implementations live on the consumer side (Prisma on the
 * product side, a SQL store on the OSS plane side). Domain shapes come
 * from ./domainTypes.js; nothing here may import Prisma or platform code.
 */
import type { OfAckStatus, OfAckTenantFailure } from './cellContract.js'
import type { OfCellCapabilities } from './ofCapabilities.js'
import type {
  OfContainerView,
  OfStandaloneState,
  OfBindingRecord,
  OfCacheDesired,
  OfCellWorkerView,
  OfDoClassRow,
  OfDoMigrationInput,
  OfObservability,
  OfQueueConsumerDraft,
  OfWorkflowInput,
  OfWorkflowRow,
} from './domainTypes.js'

export interface OfStoreWorker {
  readonly id: string
  readonly name: string
  readonly teamId: string
  readonly clusterId: string
  readonly runtime: string
  readonly status: string
  readonly activeOfVersionId: string | null
  readonly entrypoint: string
  readonly compatibilityDate: string
  /** MIG-1b: typed diagnostic for cell-reported deploy failures —
   * `OF_CELL_APPLY_FAILED:<code>:r<revision>` or null. */
  readonly statusReason: string | null
}

/** MIG-1b: typed `Worker.statusReason` marker for cell-reported deploy
 * failures. The full value is `OF_CELL_APPLY_FAILED:<code>:r<rev>` —
 * `<code>` is the zod-validated ack failure code (`[a-z][a-z0-9-]{0,63}`)
 * and `<rev>` the publication revision the mark was written for, so a
 * late, lower-revision ack can never recover (or re-mark) past it. */
export const OF_CELL_APPLY_FAILED_PREFIX = 'OF_CELL_APPLY_FAILED:'
const CELL_APPLY_FAILED_RE = /^OF_CELL_APPLY_FAILED:([a-z][a-z0-9-]{0,63}):r(\d{1,15})$/

export function cellApplyFailedReason(code: string, revision: number): string {
  return `${OF_CELL_APPLY_FAILED_PREFIX}${code}:r${revision}`.slice(0, 160)
}

/** Parse `OF_CELL_APPLY_FAILED:<code>:r<rev>` → the marking revision,
 * or null for any other statusReason (user/platform causes are never
 * eligible for ack-driven recovery). */
export function cellApplyFailedRevision(statusReason: string | null): number | null {
  if (!statusReason) return null
  const m = CELL_APPLY_FAILED_RE.exec(statusReason)
  return m ? Number(m[2]) : null
}

export interface OfStoreVersion {
  readonly id: string
  readonly workerId: string
  readonly versionId: string
  readonly bundleSha256: string
  readonly bundleKey: string
  readonly bundleBytes: number
  readonly mainModule: string
  readonly modules: readonly unknown[]
  readonly compatibilityDate: string
  readonly compatibilityFlags: readonly string[]
  readonly crons: readonly { scheduleId: string; expression: string }[]
  /** Queue consumers declared by the serving version (absent on legacy rows). */
  readonly queueConsumers?: readonly OfQueueConsumerDraft[] | null
  /** Tail Workers: resolved consumer workerIds; `null` on pre-feature rows. */
  readonly tailConsumers: readonly string[] | null
  /** Streaming Tail Workers: resolved consumer workerIds; `null` pre-feature. */
  readonly streamingTailConsumers: readonly string[] | null
  /** CF deploy `--tag`; absent/empty = untagged. */
  readonly tag?: string
  readonly changeNote?: string
  readonly createdById?: string
  /** CF `[version_metadata]`: env binding name; `null` = none. */
  readonly versionMetadata: string | null
  /** CF `[observability]`: gates + sampling; `null` = defaults. */
  readonly observability?: OfObservability | null
  /** Workers Cache (absent/`enabled:false` ⇒ disabled, no wire field). */
  readonly cache?: OfCacheDesired | null
  /** CF typed `[vars]`: non-string values → `{"type":"json"}` bindings. */
  readonly jsonVars: Readonly<Record<string, unknown>> | null
  /** Activation keeps remote-only text vars when true; absent on legacy rows. */
  readonly keepVars?: boolean
  readonly quotas: {
    cpuMs: number
    memoryMb: number
    subrequests: number
    outboundConnections: number
  }
  readonly varValues: Readonly<Record<string, string>>
  readonly bindingsFingerprint: string
  /** Complete runtime-config digest — the T9 reuse key; NULL on pre-T9
   * rows which are therefore never reused. */
  readonly runtimeConfigDigest: string | null
  /** T31c: Cloudflare-compatible assets routing mode; `null` = legacy
   * worker-first (no router service). */
  readonly assetsRouting: 'ASSETS_FIRST' | 'WORKER_FIRST' | null
  /** T31c: `run_worker_first` glob rules (bounded at deploy). */
  readonly assetsRunWorkerFirst: readonly string[]
  readonly assetsBasePath: string | null
  /** W3-r2: class names the bundle exported at deploy — persisted so
   * rollback revalidates declarations against metadata, never bundle
   * bytes (T15/B2). `null` = row predates W3-r2 → the
   * OF_ROLLBACK_EXPORTS_UNKNOWN rule applies. */
  readonly exportedClassNames: readonly string[] | null
  /** M2.2: immutable signed-wire container declarations for this version;
   * `null` on pre-feature rows. */
  readonly containers?: readonly OfContainerView[] | null
  readonly status: 'UPLOADED' | 'ACTIVE' | 'SUPERSEDED' | 'FAILED'
  readonly statusReason: string | null
  readonly createdAt: Date
  readonly bindings: readonly OfBindingRecord[]
}

export type OfStoreHostnameStatus = 'PENDING' | 'VERIFIED' | 'FAILED'
export type OfStoreHostnameKind = 'MANAGED' | 'CUSTOM'

export interface OfStoreHostname {
  readonly routeEnabled?: boolean
  readonly id: string
  readonly hostname: string
  /** RV-R61: only VERIFIED rows route / occupy the name. */
  readonly status: OfStoreHostnameStatus
  readonly kind: OfStoreHostnameKind
}

/** Max distance a cell-reported fence may outrun the control-plane
 * counter before the report is treated as anomalous (T11/F5). */
export const OF_FENCE_RAISE_MAX_DELTA = 1000

export interface OfStorePublication {
  readonly id: string
  readonly cellId: string
  readonly revision: number
  readonly payloadDigest: string
  readonly envelopeDigest: string
}

/** Cell-controller ACK wire statuses (`of_desired_publications.ackStatus`
 * values written by the T8 ack path; `PENDING`/`ACKED`/`SUPERSEDED`/
 * `EXPIRED` remain for T7 semantics). */

/** Full publication row for the cell pull/ack surfaces. `envelope` is the
 * signed document verbatim — served only to the authenticated cell. */
/** Result of one atomic ACK write attempt. */
export type OfAckWriteResult =
  | 'written' // non-terminal → new status persisted
  | 'idempotent' // row already carried the requested status (terminal replay)
  | 'terminal' // row is terminal with a DIFFERENT status — refused
  | 'missing' // no (cellId, revision) row — defensive; callers check first

export interface OfStorePublicationDetail extends OfStorePublication {
  readonly clusterId: string
  readonly envelope: unknown
  readonly publishedById: string | null
  readonly publishedBySource: 'USER' | 'SYSTEM_RENEWAL'
  readonly issuedAt: Date
  readonly expiresAt: Date
  readonly workerId: string | null
  readonly versionId: string | null
  readonly cause: string
  readonly ackStatus: 'PENDING' | 'ACKED' | 'SUPERSEDED' | 'EXPIRED' | OfAckStatus
  readonly ackedAt: Date | null
  readonly ackRevision: number | null
  readonly ackEnvelopeDigest: string | null
  readonly ackReason: string | null
  /** MIG-1: tenant-level failures from the latest ACK — `null` when the
   * reporting controller predates MIG-1 (or no failures ever applied). */
  readonly ackTenantFailures: readonly OfAckTenantFailure[] | null
}

export interface OfCreateVersionInput {
  readonly workerId: string
  readonly versionId: string
  readonly bundleSha256: string
  readonly bundleKey: string
  readonly bundleBytes: number
  readonly mainModule: string
  readonly modules: readonly unknown[]
  readonly compatibilityDate: string
  readonly compatibilityFlags: readonly string[]
  readonly crons: readonly { scheduleId: string; expression: string }[]
  readonly quotas: OfStoreVersion['quotas']
  readonly varValues: Readonly<Record<string, string>>
  readonly bindingsFingerprint: string
  readonly runtimeConfigDigest: string
  readonly bindings: readonly OfBindingRecord[]
  /** Tail Workers: resolved consumer workerIds (absent ⇒ none). */
  readonly tailConsumers?: readonly string[]
  /** Streaming Tail Workers: resolved consumer workerIds (absent ⇒ none). */
  readonly streamingTailConsumers?: readonly string[]
  /** CF deploy `--tag` (absent/empty ⇒ untagged). */
  readonly tag?: string
  readonly changeNote?: string
  /** CF `[version_metadata]`: env binding name (absent ⇒ none). */
  readonly versionMetadata?: string | null
  /** CF typed `[vars]`: non-string values → `{"type":"json"}` bindings. */
  readonly jsonVars?: Readonly<Record<string, unknown>> | null
  /** Activation merge policy for worker-level text vars (absent ⇒ replace). */
  readonly keepVars?: boolean
  /** CF `[observability]`: gates + sampling (absent ⇒ defaults). */
  readonly observability?: OfObservability | null
  /** Workers Cache (absent/`enabled:false` ⇒ disabled, no wire field). */
  readonly cache?: OfCacheDesired | null
  /** T37b: resolved queue consumers for this version (empty when the
   * version consumes nothing — older rows simply have no consumer). */
  readonly queueConsumers?: readonly OfQueueConsumerDraft[]
  /** T31c: Cloudflare-compatible assets routing mode — `null`/absent is
   * the legacy worker-first behavior. */
  readonly assetsRouting?: 'ASSETS_FIRST' | 'WORKER_FIRST' | null
  /** T31c: `run_worker_first` glob rules (zod-bounded at deploy). */
  readonly assetsRunWorkerFirst?: readonly string[]
  readonly assetsBasePath?: string | null
  /** W3-r2: exports extracted from the in-memory bundle at deploy —
   * persisted metadata for bundle-free rollback revalidation. */
  readonly exportedClassNames?: readonly string[]
  /** M2.2: signed-wire container declarations (absent ⇒ none). */
  readonly containers?: readonly OfContainerView[]
  readonly createdById: string
  /** RV-R142: per-team stored-bundle byte quota, enforced inside the
   * version-insert tx under a per-team advisory lock (409
   * TEAM_BUNDLE_QUOTA_EXCEEDED). Absent → not enforced (legacy callers). */
  readonly teamBundleQuotaBytes?: number
}

/** T21 / RV-R58: capability bits a cell self-reports in its ACK. `null`
 * (absent) means "unsupported" — gates fail closed. The key set has ONE
 * source: ./ofCapabilities.ts. */
export type { OfCellCapabilities }

/** RV-R53.1: one signed DO deletion tombstone (see OfDoTombstone).
 * `workerId`/`classKey` nullable for the wider scopes. */
export interface OfDoTombstoneView {
  readonly tenantId: string
  readonly workerId: string | null
  readonly classKey: string | null
  readonly revision: number
}

export { OF_DO_TOMBSTONE_MAX, OF_DO_TOMBSTONE_RETENTION_MS } from './domainTypes.js'

/** RV-R138: a cross-worker reference an activating version carries
 * (SERVICE binding / DO declaring worker / workflow defining worker). */
export interface OfCrossWorkerTarget {
  readonly workerId: string
  /** SERVICE targets must be serving (ACTIVE version); DO/workflow
   * declaring workers only need to exist (class rowset is
   * version-independent). */
  readonly requireActive: boolean
  readonly kind: 'service' | 'durableObject' | 'workflow'
}

/** Single typed collector shared by both stores: stored binding rows +
 * workflow declaration rows -> cross-worker targets (self excluded;
 * deploy admission owns self-SERVICE rejection). Deduped. */
export function collectCrossWorkerTargets(
  selfWorkerId: string,
  bindings: readonly { type: string; resourceId: string }[],
  workflowServiceWorkerIds: readonly (string | null | undefined)[]
): OfCrossWorkerTarget[] {
  const seen = new Map<string, OfCrossWorkerTarget>()
  const put = (t: OfCrossWorkerTarget): void => {
    if (t.workerId === selfWorkerId) return
    const key = `${t.kind}:${t.workerId}`
    if (!seen.has(key)) seen.set(key, t)
  }
  for (const b of bindings) {
    if (b.type === 'SERVICE') {
      put({ workerId: b.resourceId, requireActive: true, kind: 'service' })
    } else if (b.type === 'DO') {
      const sep = b.resourceId.lastIndexOf(':')
      if (sep > 0) {
        put({ workerId: b.resourceId.slice(0, sep), requireActive: false, kind: 'durableObject' })
      }
    }
  }
  for (const id of workflowServiceWorkerIds) {
    if (typeof id === 'string') put({ workerId: id, requireActive: false, kind: 'workflow' })
  }
  return [...seen.values()]
}

/** Serialized per-cell transaction surface. Implementations must guarantee
 * that everything inside the transaction either commits fully or not at all,
 * and that `allocateRevision` serializes concurrent transactions. */
/** RV-R170: the ONE definition of "other workers still depend on this
 * worker" — shared by the delete pre-check and the in-lock re-check.
 * Mirrors the activation-side `crossWorkerEdges` kinds: SERVICE binding
 * (ACTIVE versions of OTHER workers), DO binding whose declaring worker is
 * this one (resourceId `<workerId>:<class>`, ACTIVE versions of OTHER
 * workers; the DO class data would be tombstoned by the delete) and
 * workflow declarations of OTHER workers whose `script_name` resolves here.
 * Self-references never count. */
export interface OfCrossWorkerDependents {
  readonly service: number
  readonly durableObject: number
  readonly workflow: number
}

export interface OfCellTx {
  readonly cellId: string
  readonly clusterId: string
  /** RV-R45: take the per-cell publish mutex (row lock on the cell-state
   * row, held to commit) WITHOUT allocating a revision. Callers that must
   * read "latest publication" and decide (renewal due-check) do it AFTER
   * this call so the decision is made under the lock. Returns false when
   * the cell has never published (no row; nothing is created). */
  lockCell(): Promise<boolean>
  /** Allocate the next compute.desired revision (monotone per cell). */
  allocateRevision(): Promise<number>
  /** CF Flagship: every team's `{appId, config}` — tenant-level flag model
   * that rides the desired document so a flag edit republishes without a
   * redeploy. Empty when no app exists. */
  flagshipApps(): Promise<readonly { tenantId: string; appId: string; config: string }[]>
  /** Standalone containers: networks, worker network membership, serving
   * containers and container tombstones. Optional — stores without
   * standalone containers omit it. MUST throw 409
   * `OF_CELL_CAPABILITY_MISSING` when the state is non-empty and the
   * cell has not ACKed the `standaloneContainers` capability (never a silent
   * drop). */
  standaloneState?(now: Date): Promise<OfStandaloneState>
  /** Enabled, capability-checked HTTP policies keyed by tenant ID. */
  edgePolicies?(
    workers: readonly OfCellWorkerView[],
    standalone?: OfStandaloneState
  ): Promise<ReadonlyMap<string, unknown>>
  /** Mark the container-deletion rows carried by `revision` as delivered.
   * The store emits at most `OF_MAX_CONTAINER_DELETIONS` rows per snapshot
   * (`standaloneState`) and re-emits the same batch while that publication is
   * PENDING. Once it is APPLIED/ACKED the next publication carries the
   * remainder; a rejected/expired/superseded publication releases the rows
   * for retry. Optional: a store that does not batch container tombstones
   * omits it. */
  recordContainerDeletionDelivery?(revision: number, deletionIds: readonly number[]): Promise<void>
  /** Activate `versionId` for `workerId`: supersede the worker's other ACTIVE
   * versions and point `workers.activeOfVersionId` at it. Single-version
   * activation always clears any weighted traffic split — rollback from a
   * mid-rollout split is this one operation. */
  activateVersion(workerId: string, versionId: string): Promise<void>
  /** Gradual deployment: activate a weighted set of versions (percentages
   * already validated to total 100, 2+ entries) for `workerId`. Every
   * member version becomes ACTIVE, the worker's other ACTIVE versions are
   * superseded, the persisted split is stored on the worker row and
   * `workers.activeOfVersionId` points at the primary member (the
   * highest-percentage entry, input order breaking ties) — the version
   * whose worker-level config the snapshot renders, which is
   * configuration-identical across the set by admission rule. */
  activateVersionSet(
    workerId: string,
    entries: readonly { versionId: string; percentage: number }[]
  ): Promise<void>
  /** P3c-1: apply DO class migrations to `workerId`'s rowset inside
   * the cell transaction — atomic with activation; a failed publish
   * mutates nothing (the old version keeps its exact class set). */
  applyDoClasses(
    workerId: string,
    migrations: readonly OfDoMigrationInput[],
    actorId: string,
    /** RV-R53.1: publication revision — required for class-deletion
     * tombstones; omitted ⇒ deletions are applied but emit no
     * tombstone (test paths / non-publication contexts retain data). */
    revision?: number
  ): Promise<readonly OfDoClassRow[]>
  /** W2: reconcile `workerId`'s workflow declaration rowset inside the
   * cell transaction — atomic with activation; a failed publish mutates
   * nothing. uniqueKey is always server-minted (never client-supplied). */
  applyWorkflowDeclarations(
    workerId: string,
    declared: readonly OfWorkflowInput[],
    actorId: string,
    serviceWorkerIds?: ReadonlyMap<string, string | null>
  ): Promise<readonly OfWorkflowRow[]>
  /** Delete a worker row (cascades versions/bindings/secrets/hostnames).
   * RV-R53.1: when `tombstone` is provided (explicit control-plane
   * deletion inside a publication tx), signed tombstones are minted for
   * the worker scope + every DO class BEFORE the rows are removed —
   * the ONLY authority under which a cell destroys DO data. Omitting
   * `tombstone` means "not published / never reached a cell" — cells
   * then retain any data they may hold (fail closed). */
  deleteWorker(
    workerId: string,
    survivingOpKinds?: readonly string[],
    tombstone?: { revision: number; actorId: string }
  ): Promise<void>
  /** RV-R53.1: pending signed DO deletion tombstones for this cell,
   * bounded + retention-GC'd inside the call. Emitted on EVERY
   * publication until expiry — a cell that missed the window retains
   * the data (fail safe), never deletes wrongly. */
  pendingDoTombstones(now: Date): Promise<readonly OfDoTombstoneView[]>
  /** RV-R138: re-read, INSIDE the cell lock, every cross-worker target
   * (SERVICE / DO declaring worker / workflow defining worker) that
   * `versionId` of `workerId` carries; throws 409 `SERVICE_TARGET_GONE`
   * when any is missing/deleted/foreign/non-OF/(SERVICE) not serving.
   * Must run BEFORE `activateVersion` so the old version is never
   * superseded on failure. Standalone-container SERVICE targets are
   * migration-checked even when `validateCrossWorkerTargets` is false:
   * an unpublished activation still changes the active version that a
   * later publication will serve. */
  assertServiceTargetsInTx(
    workerId: string,
    versionId: string,
    opts?: { validateCrossWorkerTargets?: boolean }
  ): Promise<void>
  /** RV-R138: serving-worker census for tenant-capacity admission:
   * `count` = this team's OF workers with an active version on this
   * cell; `selfServing` = whether `workerId` is among them. */
  tenantServingWorkers(
    teamId: string,
    workerId: string
  ): Promise<{ count: number; selfServing: boolean }>
  /** Recount ACTIVE-version SERVICE dependents INSIDE the cell lock (F3). */
  countServiceDependents(workerId: string): Promise<number>
  /** RV-R170: all cross-worker dependents (service + DO + workflow), same
   * semantics as the store-level counter; used for the in-lock re-check. */
  countCrossWorkerDependents(workerId: string): Promise<OfCrossWorkerDependents>
  /** RV-R170: re-read the worker row INSIDE the cell lock (null = gone). */
  readWorkerForDelete(
    workerId: string
  ): Promise<{ id: string; activeOfVersionId: string | null } | null>
  /** MIG-5: re-read (status, statusReason, activeOfVersionId) inside the
   * cell lock — the auto-rollback CAS must evaluate the row as it is
   * serialized under this lock, never a pre-lock snapshot. */
  readWorkerState(workerId: string): Promise<{
    status: string
    statusReason: string | null
    activeOfVersionId: string | null
  } | null>
  /** MIG-5: clear a cell-apply FAILED mark only while (status,
   * statusReason) still match exactly — a compare-and-set so a NEWER
   * mark or a user-side write landing mid-transaction is never
   * clobbered back to ACTIVE. `false` = nothing matched (mark moved). */
  clearCellApplyMark(input: { workerId: string; expectStatusReason: string }): Promise<boolean>
  /** MIG-5: flip a NON-SERVING version row to FAILED with `statusReason`
   * — the auto-rollback path marks the failed version AFTER
   * `activateVersion` superseded it (status IN UPLOADED/FAILED/
   * SUPERSEDED only; an ACTIVE or currently-served row is untouched). */
  markVersionApplyFailed(versionId: string, statusReason: string): Promise<void>
  /** MIG-5: `activateVersion` for the system rollback — identical
   * semantics (queue-conflict advisory lock, supersede, activate) but
   * the worker-row write itself carries the CAS predicate
   * `(status='FAILED', statusReason=mark, activeOfVersionId=failed)`:
   * a user deploy/lock or a NEWER mark committed mid-transaction makes
   * the update a no-op → returns `false` (the caller aborts the tx)
   * instead of overwriting the winner. `readWorkerState` alone cannot
   * close that gap cross-pod (READ COMMITTED staleness inside our own
   * tx). */
  activateVersionForAutoRollback(input: {
    workerId: string
    versionId: string
    expectStatusReason: string
    expectActiveVersionId: string
  }): Promise<boolean>
  /** W7: count OTHER workers' workflow declarations whose `script_name`
   * resolved to `workerId` — same team/cluster enforced at deploy, so
   * dependents are same-tenant siblings. */
  countWfDependents(workerId: string): Promise<number>
  /** Insert a hostname row. The implementation must claim the
   * `hostname:` advisory lock and check the hostname registry inside
   * this transaction (H2) — concurrent claims are serialized by the
   * lock, and whichever commits second observes the winner's row and
   * must throw HttpError 409 `OF_HOSTNAME_TAKEN`. */
  insertHostname(input: {
    workerId: string
    teamId: string
    hostname: string
    createdById: string
    kind?: 'MANAGED' | 'CUSTOM'
    status?: OfStoreHostnameStatus
    verifiedAt?: Date
  }): Promise<OfStoreHostname>
  /** RV-R61: upgrade THIS worker's own non-VERIFIED row for `hostname`
   * (PENDING/FAILED custom claim) to MANAGED+VERIFIED inside the cell
   * transaction. Same lock/occupancy rules as `insertHostname`: another
   * worker's VERIFIED row -> 409 `OF_HOSTNAME_TAKEN` (nothing mutated);
   * other workers' PENDING rows for the name are failed (they can never
   * win now). Never touches another worker's row otherwise. Returns null
   * when the worker has no such row (caller inserts instead). */
  promoteHostnameToManaged(input: {
    workerId: string
    hostname: string
    verifiedAt: Date
  }): Promise<OfStoreHostname | null>
  deleteHostname(workerId: string, hostnameId: string): Promise<void>
  /** Latest publication for this cell INSIDE the lock — renewal
   * idempotency depends on re-reading remaining lifetime here, not on a
   * stale view from before the lock. */
  latestPublication(): Promise<OfStorePublicationDetail | null>
  /** Raise the stored revision floor toward a cell-reported fence value.
   * Bounded by OF_FENCE_RAISE_MAX_DELTA unless `proven` (a verified fence
   * attestation, issue #63) — T11/F5. */
  raiseRevisionFloor(
    reported: number,
    opts?: { proven?: boolean }
  ): Promise<'raised' | 'ok' | 'rejected'>
  /** T21: persist the latest ACK-reported capability bits (last write
   * wins — capabilities only ever change with a cell binary rollout).
   * Updater-owned keys (`nodeUpdater`, `trainVersion`) are carried over
   * from the stored set, never cleared by an ACK. */
  setCapabilities(caps: OfCellCapabilities): Promise<void>
  /** Mark one D1 op terminal inside the cell transaction. Returns the op
   * identity only when this call transitioned PENDING -> terminal (a replay
   * returns null). Used by the PROMOTE side-effect path. */
  ackD1Op(input: {
    seq: number
    status: string
    result: unknown
    error: string | null
    bookmark?: string | null
  }): Promise<{ databaseId: string; kind: string; payload: unknown } | null>
  /** Monotonic writer update for a D1 database. Returns false for an older or
   * equal epoch, so a late ACK can never roll a newer promotion back. */
  applyD1Writer(input: {
    databaseId: string
    epoch: number
    writerAddr?: string | null
    lsn?: number | null
  }): Promise<boolean>
  /** The desired-state view of the cell AFTER in-transaction mutations:
   * every OF worker on the cell whose activeOfVersionId is set. */
  cellView(): Promise<readonly OfCellWorkerView[]>
  createPublication(input: {
    cause: string
    workerId?: string | null
    versionId?: string
    publishedById: string | null
    publishedBySource?: 'USER' | 'SYSTEM_RENEWAL'
    revision: number
    envelope: Record<string, unknown>
    payloadDigest: string
    envelopeDigest: string
    issuedAt: Date
    expiresAt: Date
  }): Promise<OfStorePublication>
}

export interface OfControlStore {
  getWorker(workerId: string, teamId: string): Promise<OfStoreWorker | null>
  /** Unscoped-by-requester lookup used ONLY for server-side ownership checks
   * (service-binding target, hostname uniqueness) — never to grant access. */
  findWorkerById(workerId: string): Promise<OfStoreWorker | null>
  findWorkerByName(teamId: string, clusterId: string, name: string): Promise<OfStoreWorker | null>
  /** PG binding ownership check — returns the database's teamId (or null). */
  findDatabaseTeamId(databaseId: string): Promise<string | null>
  /** T35: D1 binding ownership check — returns the OfD1Database's
   * (teamId, clusterId) or null. Both must match the worker's: a database
   * is team-owned AND cell-scoped (data plane lives on one cluster). */
  findOfD1DatabaseScope(databaseId: string): Promise<{ teamId: string; clusterId: string } | null>
  /** T37: queue ownership probe — same no-oracle discipline. */
  findOfQueueScope(queueId: string): Promise<{ teamId: string; clusterId: string } | null>
  /** CF K2: stream ownership probe — returns the stream's
   * (teamId, clusterId) or null (same no-oracle discipline as D1/queue). */
  findOfK2Scope(streamId: string): Promise<{ teamId: string; clusterId: string } | null>
  /** P3c-1: DO class rows declared by `workerId` (deploy-time
   * pre-check; the authoritative mutation runs inside the cell tx). */
  listDoClasses(workerId: string): Promise<readonly OfDoClassRow[]>
  /** W2: workflow declarations of `workerId` (deploy-time pre-check and
   * the management read API; authoritative mutation runs in the cell tx). */
  listWorkflowDeclarations(workerId: string): Promise<readonly OfWorkflowRow[]>
  /** RV-R58: number of queue consumers persisted on a version (rollback
   * capability gate — consumers need a cell reporting `queue`). */
  countVersionQueueConsumers(versionId: string): Promise<number>
  getVersionByVersionId(workerId: string, versionId: string): Promise<OfStoreVersion | null>
  findVersionByContent(
    workerId: string,
    bundleSha256: string,
    bindingsFingerprint: string
  ): Promise<OfStoreVersion | null>
  /** RV-R142: `limit` bounds the list (newest first); `alwaysIncludeVersionId`
   * (the serving version) is appended when the window misses it. */
  listVersions(
    workerId: string,
    opts?: { limit?: number; alwaysIncludeVersionId?: string | null }
  ): Promise<readonly OfStoreVersion[]>
  listVars(workerId: string): Promise<readonly { key: string; value: string }[]>
  /** Secret names only — values never leave the encrypted store. */
  listSecretKeys(workerId: string): Promise<readonly string[]>
  listHostnames(workerId: string): Promise<readonly OfStoreHostname[]>
  /** True when `hostname` is already claimed by an OF hostname row. */
  isHostnameTaken(hostname: string, opts?: { excludeWorkerId?: string }): Promise<boolean>
  /** W3-r2: heal a legacy row whose `exportedClassNames` is NULL by
   * writing the exports extracted from its (already in-memory) bundle
   * during a same-config redeploy. No-op when the row changed. */
  setVersionExportedClassNames(
    versionId: string,
    exportedClassNames: readonly string[]
  ): Promise<void>
  createVersionWithBindings(input: OfCreateVersionInput): Promise<{
    version: OfStoreVersion
    created: boolean
  }>
  /** GC1: upsert the global bundle-object registry row and refresh
   * `lastReferencedAt`. Deploy MUST call this BEFORE `bundleStore.put`
   * and before the version-row insert: the row is also the advisory
   * lock that serializes deploy vs a concurrent bundle-GC delete for
   * this digest (GC takes FOR UPDATE on it). */
  registerBundleObject(input: {
    digest: string
    bytes: number
    createdById?: string | null
  }): Promise<void>
  markVersionFailed(versionId: string, reason: string): Promise<void>
  /** MIG-1b: mark the deploy status of the named workers FAILED —
   * each entry already passed the server's changed-set∩ack-candidate
   * check (`recordDesiredAck`); this write re-verifies `teamId ==
   * tenant` in the WHERE clause (a cell can never fail a foreign
   * team's worker) and never clobbers DEPLOYING/DELETED rows.
   * Writes `statusReason = OF_CELL_APPLY_FAILED:<code>:r<rev>` and a
   * `worker.deploy.cell_failed` op-log per marked row; also attempts
   * `markVersionFailed` on the published version (the CAS inside
   * keeps an actively-served version ACTIVE). */
  markWorkersDeployFailed(input: {
    tenant: string
    workers: readonly { workerId: string; versionId: string }[]
    code: string
    revision: number
  }): Promise<readonly string[]>
  /** MIG-1b: recover workers whose FAILED status was ONLY written by a
   * cell apply mark — `statusReason` parses to a mark revision `<=
   * ackRevision` — when the newer ack no longer names them. Single
   * conditional updateMany per worker (status + exact statusReason in
   * the WHERE) so a concurrent re-mark or user-side failure is never
   * overwritten; `worker.deploy.cell_recovered` op-log per row. */
  /** MIG-1b/MIG-7: lift `OF_CELL_APPLY_FAILED:` marks the ack no
   * longer names. Marks with `markRev <= ackRevision` are eligible;
   * `markRevision` (MIG-7, PARTIAL-scope recovery) narrows that to an
   * EXACT match — a same-revision PARTIAL may only undo marks its own
   * revision wrote, never an older revision's. */
  recoverCellDeployFailures(input: {
    clusterId: string
    ackRevision: number
    excludeWorkerIds: ReadonlySet<string>
    excludeTeamIds: ReadonlySet<string>
    markRevision?: number
  }): Promise<readonly string[]>
  /** MIG-5: audit entry for one automatic-rollback decision — the
   * idempotency key is (workerId, failedVersionId, markRevision) and
   * the actor is the system (createdById null), never a user. Outcome:
   * `rolled-back` a new revision was published on the fallback;
   * `declined` no safe fallback exists (stays FAILED); `superseded` a
   * newer user-side operation won the CAS (untouched).
   * MIG-6: `reason` is the TYPED decision reason (whitelist slug —
   * `no-applied-baseline`, `baseline-failed`, `rollback-target-failed`,
   * `admission-declined`, `publish-declined`, ...); `detailCode` is the
   * bounded typed error code for the declined-by-check variants. */
  recordAutoRollback(input: {
    workerId: string
    outcome: 'rolled-back' | 'declined' | 'superseded'
    /** MIG-6 typed decision reason — never a concatenated message. */
    reason: string
    /** Typed detail for revalidation/publish declines (error code). */
    detailCode?: string | null
    failedVersionId: string
    rollbackVersionId: string | null
    code: string
    markRevision: number
    publicationRevision?: number
    detail?: string | null
  }): Promise<void>
  /** MIG-6: was this worker's `OF_CELL_APPLY_FAILED:` mark cleared by
   * the ack that landed at `ackRevision`? The `worker.deploy.cell_recovered`
   * op-log entry is the server-side proof the baseline revision's own
   * verdict saw the worker serving — used by the rollback baseline
   * provenance check so stale diagnostics on an old row cannot poison
   * a fallback the cell actually proved. */
  workerCellApplyRecoveredAtRevision(workerId: string, ackRevision: number): Promise<boolean>
  /** MIG-6: the most recent `worker.auto_rollback` decision for the
   * describe diagnostics surface — whitelisted fields only (never the
   * raw detail text). */
  latestAutoRollbackDecision(workerId: string): Promise<{
    outcome: 'rolled-back' | 'declined' | 'superseded'
    reason: string | null
    detailCode: string | null
    failedVersionId: string | null
    rollbackVersionId: string | null
    code: string | null
    markRevision: number | null
    publicationRevision: number | null
    decidedAt: Date | null
  } | null>
  /** Latest APPLIED publication strictly below `belowRevision` — the
   * "last known-good cell state" the MIG-1b changed set diffs against.
   * `null` ⇒ no applied baseline: caller must not mark any worker. */
  latestAppliedPublicationBelow(
    cellId: string,
    belowRevision: number
  ): Promise<OfStorePublicationDetail | null>
  /** Latest publication for `cellId` (by revision), or null when the cell
   * has never been published to. Used by the cell desired-pull route. */
  latestPublication(cellId: string): Promise<OfStorePublicationDetail | null>
  /** T15/B2: newest `limit` publications for `cellId` (any ack state —
   * active, pending, superseded). Used by the cell bundle route to
   * derive the set of artifact digests this cell may fetch; envelopes
   * are trusted server-side content, never client input. */
  recentPublications(cellId: string, limit: number): Promise<readonly OfStorePublicationDetail[]>
  /** One publication row bound by `(cellId, revision)`. */
  findPublication(cellId: string, revision: number): Promise<OfStorePublicationDetail | null>
  /** Write the cell-controller ACK onto the `(cellId, revision)` row.
   * Callers are responsible for the digest/revision checks — this only
   * persists the verdict. State machine is enforced atomically:
   * PENDING/PARTIAL are the only writable predecessors; APPLIED and
   * REJECTED are terminal. Same-status rewrite → `idempotent`,
   * cross-status terminal rewrite → `terminal` (callers map to 409). */
  recordPublicationAck(
    cellId: string,
    revision: number,
    ack: {
      status: OfAckStatus
      ackedAt: Date
      envelopeDigest: string
      reason?: string | null
      /** MIG-1: tenant-level diagnostics for this verdict — `undefined`
       * (field absent on the wire) leaves the stored set alone, so a
       * pre-MIG-1 controller never clobbers a newer report. */
      tenantFailures?: readonly OfAckTenantFailure[]
    }
  ): Promise<OfAckWriteResult>
  /** Count ACTIVE-version SERVICE bindings across the cell that target
   * `workerId` — deletion of a still-referenced worker is a 409
   * (T9/M5). Count only; dependents' identities stay server-side. */
  countServiceDependents(workerId: string): Promise<number>
  /** RV-R170: typed all-kinds dependent counter (see OfCrossWorkerDependents). */
  countCrossWorkerDependents(workerId: string): Promise<OfCrossWorkerDependents>
  /** W7: count OTHER workers' workflow declarations defining via
   * `serviceWorkerId` = `workerId` — deletion 409, same shape as
   * countServiceDependents. */
  countWfDependents(workerId: string): Promise<number>
  /** First-claim ownership of an ASSETS manifest digest (T9/M8): returns
   * the owning teamId — the caller compares it to the worker's team. The
   * unique PK is the cross-team race arbiter. */
  /** Claim (teamId, digest), record the manifest's object references
   *  AND register/touch the object rows — all in one transaction.
   *  T23/H3: the claim (refs) commits BEFORE the object bytes upload,
   *  so GC can never delete a just-claimed object.
   *  T23/H4: when `quotaBytes` is set, the quota check runs INSIDE the
   *  transaction under a per-team advisory lock — concurrent uploads
   *  serialize on the lock and cannot jointly overshoot. */
  claimAssetsManifest(input: {
    digest: string
    teamId: string
    workerId: string
    createdById?: string
    /** digest+bytes of every object the manifest lists. */
    objects?: readonly { digest: string; bytes: number }[]
    /** the manifest's own totalBytes (persisted for SQL quota sums). */
    totalBytes?: number
    /** per-team quota in bytes; undefined = unlimited. */
    quotaBytes?: number
    /** conservative per-manifest fallback for legacy NULL totalBytes. */
    legacyManifestBytes?: number
    /** Optional manifest-byte persistence invoked inside the same claim lock,
     * so retention cannot delete the bytes of an expired same-digest row in
     * the gap between the caller's pre-lock write and the claim. */
    persistManifest?: () => Promise<void>
  }): Promise<void>
  /** T21: does a (teamId, digest) manifest claim exist — deploy-time
   * existence/ownership check (rollback revalidates the same). A
   * digest claimed by several teams independently must not resolve to
   * "the first claimant" — ownership is a per-team predicate. */
  isAssetsManifestClaimed(digest: string, teamId: string): Promise<boolean>
  /** Latest publication that activated `versionId` on `cellId` — the
   * describe-time "is this version actually effective" read.
   * MIG-5: `cause` tells the auto-rollback bound whether the version
   * was activated by a previous automatic rollback (max one step). */
  latestPublicationForVersion(
    cellId: string,
    versionId: string
  ): Promise<{
    revision: number
    ackStatus: string
    ackedAt: Date | null
    ackReason: string | null
    cause: string
    /** MIG-1: tenant-level failures on the publication's latest ack. */
    ackTenantFailures: readonly OfAckTenantFailure[] | null
  } | null>
  runCellTransaction<T>(clusterId: string, fn: (tx: OfCellTx) => Promise<T>): Promise<T>
  /** Raise the stored revision floor toward a cell-reported fence value,
   * bounded (T11/F5) — called from the ACK path. */
  raiseCellRevisionFloor(
    clusterId: string,
    reported: number,
    opts?: { proven?: boolean }
  ): Promise<'raised' | 'ok' | 'rejected'>
  /** T21: latest ACK-reported capability bits, or null when the cell has
   * never declared any (pre-T21 cells → every capability is unsupported). */
  cellCapabilities(clusterId: string): Promise<OfCellCapabilities | null>
  /** T21: persist capabilities inside the cell lock (ACK path). */
  recordCellCapabilities(clusterId: string, caps: OfCellCapabilities): Promise<void>
  /** T11/F2 retention: delete resolved publications beyond the newest
   * `keepPerCell` revisions per cell, in bounded batches under a deadline.
   * Every status except PENDING is eligible once it falls outside the keep
   * window, but a cell's latest publication and its latest APPLIED one are
   * always retained. PENDING rows are never deleted — the cell may still
   * resolve them. */
  pruneTerminalPublications(opts: {
    keepPerCell: number
    batchSize: number
    maxRows: number
    deadlineMs: number
  }): Promise<{ deletedRows: number; truncated: boolean }>
  /** Number of cell-state rows (diagnostics / retention scan size). */
  countCellStates(): Promise<number>
}
