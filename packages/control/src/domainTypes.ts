/**
 * Pure domain types shared by the control-store port, the desired-state
 * builder and both store implementations (Prisma on the product side,
 * SQL on the OSS plane side).
 *
 * These are wire/row shapes only — no Prisma types, no platform policy.
 * Origin modules re-export them so existing imports keep working.
 */

import type { OfWorkflowAdmissionMode } from './workflowConstants.js'

/** Binding row shape shared by the control store implementations. */
export interface OfBindingRecord {
  readonly name: string
  readonly type:
    | 'VAR'
    | 'SECRET'
    | 'KV'
    | 'R2'
    | 'PG'
    | 'SERVICE'
    | 'ASSETS'
    | 'D1'
    | 'QUEUE'
    | 'DO'
    | 'HYPERDRIVE'
    | 'RATELIMIT'
    | 'WORKER_LOADER'
    | 'UNSAFE_EVAL'
    | 'ANALYTICS_ENGINE'
    | 'FLAGSHIP'
    | 'K2'
    | 'SEND_EMAIL'
    | 'IMAGES'
    | 'VECTORIZE'
    | 'SECRETS_STORE'
    | 'BROWSER'
    | 'AI'
    | 'CONTAINER_SERVICE'
    | 'MTLS_CERTIFICATE'
  readonly resourceId: string
  readonly permissionRead: boolean
  readonly permissionWrite: boolean
  /** D1 only: live writer epoch injected from `plane_d1_databases` during
   * publication (never trusted from a deploy request). */
  readonly epoch?: number
  /** D1 only: live writer endpoint injected from `plane_d1_databases`. */
  readonly writerAddr?: string
  /** D1 only: operator-enabled Query Insights shape capture, injected
   * from `plane_d1_databases` during publication. */
  readonly queryInsights?: boolean
  /** SERVICE only: named `WorkerEntrypoint` export; null/absent = default. */
  readonly entrypoint?: string | null
  /** SERVICE only: canonical JSON **text** for `ctx.props` (the DB column
   * stores text; the cell embeds it verbatim). Absent/null keeps the signed
   * bytes unchanged; the text must parse to a JSON object and is bounded by
   * `OF_MAX_SERVICE_PROPS_BYTES`. */
  readonly props?: string | null
  /** QUEUE only: queue-level default delivery delay in seconds
   * (0..86400). Absent = no default; explicit `0` is a real value. */
  readonly deliveryDelaySeconds?: number | null
  /** SEND_EMAIL only: CF send-bindings restriction set (signed into the
   * desired document, enforced provider-side). `destinationAddress`
   * and `allowedDestinationAddresses` are mutually exclusive. */
  readonly destinationAddress?: string
  readonly allowedDestinationAddresses?: readonly string[]
  readonly allowedSenderAddresses?: readonly string[]
  /** VECTORIZE only: index spec signed at deploy. */
  readonly indexName?: string
  readonly dimensions?: number
  readonly metric?: 'cosine' | 'euclidean' | 'dot-product'
  /** SECRETS_STORE only: account/tenant store + secret name. */
  readonly storeId?: string
  readonly secretName?: string
  /** CONTAINER_SERVICE only: target port name on the standalone container
   * (`resourceId` is the containerId). Absent = first http port. */
  readonly portName?: string
  /** MTLS_CERTIFICATE only: rotation fence injected from
   * `plane_mtls_certificates` during publication (never trusted from a
   * deploy request — same injection shape as the D1 writer epoch). The
   * signed revision must match the render-inputs credential payload or the
   * provider fails the binding closed. */
  readonly certificateRevision?: number
}

/** P3c-1: a DO class DECLARED by the worker — the rowset member the
 * cell turns into a `durableObjectNamespaces` entry. `uniqueKey` is
 * the server-minted storage identity (32-lower-hex); `enableSql`
 * exposes `state.storage.sql` (platform DOs are always SQLite). */
export interface OfDoClassView {
  readonly className: string
  readonly uniqueKey: string
  readonly enableSql: boolean
  /** DO1: worker the class was transferred out of — emitted as
   * `fromWorkerId` so the cell moves the source data dir in place
   * (never opens an empty one). Omitted on the wire when unset. */
  readonly transferFromWorkerId?: string | null
}

/** M2.2: one container-enabled DO class in the signed runtime wire.
 * Images are immutable digest references only; Dockerfile paths and mutable
 * tags must be resolved by the deploy supply chain before publication. */
export interface OfContainerInstanceView {
  readonly vcpuMicros: number
  readonly memoryMib: number
  readonly diskMb: number
}

export interface OfContainerView {
  readonly className: string
  readonly schedulingPolicy: 'default' | 'durable_object'
  readonly instance?: OfContainerInstanceView
  /** Default-policy application concurrency ceiling. CF default is 20;
   * durable_object scheduling must not carry this field. */
  readonly maxInstances?: number
  readonly imageName?: string
  /** Signed host-only registry credential reference for `imageName`. */
  readonly imageCredentialRef?: string
  readonly namedImages?: readonly {
    readonly name: string
    readonly image: string
    /** Signed host-only registry credential reference for this image. */
    readonly credentialRef?: string
  }[]
}

export interface OfQueueConsumerView {
  readonly queueId: string
  readonly queueName: string
  readonly maxBatchSize: number | null
  readonly maxBatchTimeoutMs: number | null
  readonly maxRetries: number | null
  readonly retryDelaySeconds: number | null
  readonly deadLetterQueueId: string | null
  readonly maxConcurrency: number | null
}

export const OF_MAX_QUEUE_CONSUMERS_PER_WORKER = 100

export interface OfCronRecord {
  readonly scheduleId: string
  readonly expression: string
}

export interface OfQuotasRecord {
  readonly cpuMs: number
  readonly memoryMb: number
  readonly subrequests: number
  readonly outboundConnections: number
}

/** CF `[observability]` — effective Worker Logs gates + head sampling
 * stored on the serving version (`null` = collection defaults). The
 * `requestBody*` fields are the opt-in masked request body capture
 * settings (off by default); absent means the runtime defaults
 * (capture off, 8 KiB bound, contact masking on). */
export interface OfObservability {
  readonly enabled: boolean
  readonly logsEnabled: boolean
  readonly invocationLogs: boolean
  readonly headSamplingRatePpm: number
  readonly requestBodyCapture?: boolean
  readonly requestBodyMaxBytes?: number | null
  readonly requestBodyMaskContact?: boolean
}

/** Workers Cache (`[cache]`) — version-scoped entrypoint response cache.
 * `key` shapes the cache key (`cf.cacheKey`); absent = default key. */
export interface OfCacheDesired {
  readonly enabled: boolean
  readonly crossVersionCache: boolean
  readonly key?: OfCacheKeyDesired | null
}

/** Query-string shaping for the cache key. Empty `includeQuery` means
 * "all", `excludeQuery` always wins; computeDesired sorts + dedupes. */
export interface OfCacheKeyDesired {
  readonly includeQuery?: readonly string[] | null
  readonly excludeQuery?: readonly string[] | null
}

/** Wire shape emitted into WorkerDesired.workflows — uniqueKey included;
 * ordering is canonicalized in computeDesired. */
export interface OfWorkflowView {
  readonly name: string
  readonly binding: string
  readonly className: string
  readonly uniqueKey: string
  readonly limitsSteps: number | null
  readonly successRetentionMs?: number | null
  readonly errorRetentionMs?: number | null
  readonly concurrencyLimit?: number | null
  readonly admissionMode?: OfWorkflowAdmissionMode | null
  readonly queueDepthLimit?: number | null
  /** Emitted only when the workflow is defined by another worker —
   * `WorkerDesired.serviceWorkerId` (absent ⇒ same-worker, keeps
   * pre-W7 snapshots byte-identical). */
  readonly serviceWorkerId?: string | null
}

/** One worker's contribution to the cell's desired state — the materialized
 * view of "the version that should serve traffic". */

/** One public TCP port of a worker: accepted connections reach the
 * worker's `connect(socket)` handler. */
export interface OfWorkerTcpRouteView {
  readonly port: number
  readonly allowCidrs: readonly string[]
}
export interface OfCellWorkerView {
  readonly workerId: string
  readonly teamId: string
  readonly name: string
  readonly versionId: string
  readonly artifactDigest: string
  readonly compatibilityDate: string
  readonly compatibilityFlags: readonly string[]
  readonly bindings: readonly OfBindingRecord[]
  readonly hostnames: readonly string[]
  readonly crons: readonly OfCronRecord[]
  /** Cross-cell placement fencing generation. Zero/absent is omitted from
   * the wire so unmoved workers keep byte-identical snapshots. */
  readonly placementGeneration?: number
  /** Inbound TCP routes (cell capability `tcpIngress`). Rendered only for
   * cells that claim the capability while the feature is on for the
   * worker's team; absent otherwise. */
  readonly tcpRoutes?: readonly OfWorkerTcpRouteView[]
  /** T37b: consumers declared by the serving version (rows from
   * `of_queue_consumers`); absent/empty ⇒ nothing dispatched. */
  readonly queueConsumers?: readonly OfQueueConsumerView[]
  /** P3c-1: DO classes the worker DECLARES (rows from `of_do_classes`
   * — worker-scoped, uniqueKey stable across versions). Absent ⇒ the
   * worker owns no namespace and any `durableObject` binding pointing
   * at it resolves to nothing (fail closed at validation). */
  readonly durableObjectClasses?: readonly OfDoClassView[]
  /** M2.2: container-enabled DO classes declared by the serving version.
   * Absent/empty keeps pre-container snapshots byte-identical. */
  readonly containers?: readonly OfContainerView[]
  /** W2: workflow declarations (rows from
   * `of_workflow_declarations` — worker-scoped, uniqueKey stable
   * across redeploys while the name persists). Absent ⇒ the worker
   * owns no workflow engine namespace. */
  readonly workflows?: readonly OfWorkflowView[]
  /** Tail Workers: resolved consumer workerIds; absent/empty ⇒ no tails. */
  readonly tailConsumers?: readonly string[]
  /** Streaming Tail Workers: resolved consumer workerIds. */
  readonly streamingTailConsumers?: readonly string[]
  /** CF deploy `--tag`; absent/empty = untagged. Projected onto activeVersion when
   * the Worker declares the native versionMetadata binding. */
  readonly tag?: string
  /** CF `[version_metadata]`: env binding name for `{id, tag, timestamp}`. */
  readonly versionMetadata?: string | null
  /** CF `[observability]`: gates + sampling; absent ⇒ defaults. */
  readonly observability?: OfObservability | null
  /** Workers Cache: absent/disabled ⇒ no `cache` wire field (byte-compat). */
  readonly cache?: OfCacheDesired | null
  /** CF typed `[vars]`: non-string values emitted as `{"type":"json"}`. */
  readonly jsonVars?: Readonly<Record<string, unknown>> | null
  readonly quotas: OfQuotasRecord
  /** T31c: Cloudflare-compatible assets routing for this version.
   * `null`/absent ⇒ legacy worker-first (no router service emitted). */
  readonly assetsRouting?: 'ASSETS_FIRST' | 'WORKER_FIRST' | null
  /** T31c: `run_worker_first` glob rules (bounded at deploy). */
  readonly assetsRunWorkerFirst?: readonly string[]
  readonly assetsBasePath?: string | null
  /** Active version's creation time — the tenant's last-change key used
   * for deterministic "most recently changed first" budget eviction
   * (T11/F1). Optional only so legacy test fixtures keep compiling. */
  readonly changedAt?: Date
  /** Gradual deployment: the weighted versions sharing this worker's
   * traffic, digests resolved at publication time. Absent ⇒ 100% of
   * traffic serves `versionId` (the single-active-version model). When
   * present the set always contains `versionId` — the primary pointer
   * remains the compatibility fallback for the worker-level config. */
  readonly trafficSplit?: readonly {
    readonly versionId: string
    readonly artifactDigest: string
    readonly percentage: number
  }[]
}

// --- store rows / mutation inputs -------------------------------------------

export interface OfWorkflowInput {
  readonly name: string
  readonly binding: string
  readonly className: string
  readonly limitsSteps?: number
  readonly successRetentionMs?: number
  readonly errorRetentionMs?: number
  readonly concurrencyLimit?: number
  readonly admissionMode?: OfWorkflowAdmissionMode
  readonly queueDepthLimit?: number
  /** W7 wrangler `script_name` — a worker NAME resolved server-side
   * (never a client-supplied id). */
  readonly scriptName?: string
}

export interface OfWorkflowRow {
  readonly workerId: string
  readonly name: string
  readonly binding: string
  readonly className: string
  readonly uniqueKey: string
  readonly limitsSteps: number | null
  readonly successRetentionMs: number | null
  readonly errorRetentionMs: number | null
  readonly concurrencyLimit: number | null
  readonly admissionMode?: OfWorkflowAdmissionMode | null
  readonly queueDepthLimit?: number | null
  /** Resolved defining-worker id (`script_name`); null = own worker. */
  readonly serviceWorkerId: string | null
}

export interface OfDoClassRow {
  readonly workerId: string
  readonly className: string
  readonly uniqueKey: string
  readonly enableSql: boolean
  /** DO1: set when this row arrived via `transferred_classes` — the
   * worker whose DO-storage segment may still hold the data dir.
   * Emitted to the cell as `fromWorkerId` so it moves the dir instead
   * of opening an empty one. Permanent on the row (rolling compat:
   * old cells fail closed on the field forever). */
  readonly transferFromWorkerId?: string | null
}

export interface OfDoMigrationInput {
  readonly tag?: string
  readonly newClasses?: readonly string[]
  readonly newSqliteClasses?: readonly string[]
  readonly renamedClasses?: readonly { readonly from: string; readonly to: string }[]
  readonly deletedClasses?: readonly string[]
  /** DO1: wrangler `transferred_classes` — `{from, from_script, to}`
   * normalized to `fromScript`. The source worker resolves server-side
   * to a same team+cluster worker (never a client-supplied id). */
  readonly transferredClasses?: readonly {
    readonly from: string
    readonly fromScript: string
    readonly to: string
  }[]
}

export interface OfQueueConsumerDraft {
  readonly queueId: string
  readonly queueName: string
  readonly maxBatchSize: number | null
  readonly maxBatchTimeoutMs: number | null
  readonly maxRetries: number | null
  readonly retryDelaySeconds: number | null
  readonly deadLetterQueueId: string | null
  readonly maxConcurrency: number | null
}

/** Max tombstones emitted per compute.desired — must match the Rust
 * verifier bound (snapshot-protocol MAX_DELETIONS = 256). */
export const OF_DO_TOMBSTONE_MAX = 256
/** Signed tombstones stay emittable for 24h — generous over the cell
 * poll cadence; expiry only risks retention, never wrongful deletion. */
export const OF_DO_TOMBSTONE_RETENTION_MS = 24 * 60 * 60 * 1000

export type OfWorkflowOp = { kind: 'upsert'; row: OfWorkflowRow } | { kind: 'delete'; name: string }

/** Standalone containers (containers-unified-design §4): one container's
 * wire fields plus its tenant. Mirrors snapshot-protocol
 * `StandaloneContainerDesired`. */
export interface OfStandaloneContainerView {
  readonly tenantId: string
  readonly containerId: string
  readonly name: string
  readonly networkId: string
  readonly deploymentId: string
  readonly image: string
  readonly imageCredentialRef?: string
  readonly command?: readonly string[]
  readonly args?: readonly string[]
  readonly env: readonly {
    readonly name: string
    readonly value?: string
    readonly secretRef?: string
    readonly asFile?: boolean
  }[]
  readonly ports: readonly {
    readonly name: string
    readonly containerPort: number
    readonly protocol: 'http' | 'tcp'
  }[]
  readonly routes: readonly { readonly hostname: string; readonly portName: string }[]
  /** Public TCP exposures (capability `standaloneContainersPublicTcp`).
   * Already filtered to the cell's current port pool by the store. */
  readonly publicTcp?: readonly {
    readonly portName: string
    readonly hostPort: number
    readonly allowCidrs: readonly string[]
  }[]
  readonly instance: {
    readonly vcpuMicros: number
    readonly memoryMib: number
    readonly diskMb: number
  }
  readonly replicas: number
  readonly healthCheck?: {
    readonly kind: 'http' | 'tcp'
    readonly portName: string
    readonly path?: string
    readonly intervalSecs: number
    readonly timeoutSecs: number
    readonly retries: number
    readonly startPeriodSecs: number
  }
  readonly volumes: readonly {
    readonly volumeId: string
    readonly mountPath: string
    readonly readOnly: boolean
  }[]
  readonly restartPolicy: 'always' | 'onFailure'
  /** Grace in seconds between the stop signal (the image stop signal) and
   * SIGKILL when an instance is retired. Absent means the cell runner
   * default applies. Requires the cell `containerStopTimeout` capability;
   * the plane omits the field for cells that do not report it. */
  readonly stopTimeoutSecs?: number
  readonly readonlyRootfs?: boolean
  /** Stopped desired state: the runner holds every replica stopped and
   * starts no replacements, while the container (and its volumes) stays
   * in desired state. Requires the cell `containerStoppedState`
   * capability; omitted from the wire while false/absent. */
  readonly stopped?: boolean
}

/** Standalone-container publication input, fetched once per publication. */
export interface OfStandaloneState {
  /** Per-tenant networks (one per project environment holding containers). */
  readonly networks: readonly {
    readonly tenantId: string
    readonly networkId: string
    readonly egress: 'internet' | 'none'
  }[]
  /** workerId → networkId for workers that join a network. */
  readonly workerNetworks: Readonly<Record<string, string>>
  readonly containers: readonly OfStandaloneContainerView[]
  /** CONTRACT CHANGE 1: top-level container tombstones. */
  readonly containerDeletions: readonly {
    readonly tenantId: string
    readonly containerId: string
    readonly volumeId?: string
    readonly revision: number
  }[]
  /** Internal delivery bookkeeping, never serialized: the store row ids that
   * produced `containerDeletions`, in the same order. The plane marks this
   * batch as delivered so the next publication can carry the remainder
   * (runtime `MAX_CONTAINER_DELETIONS`). Omitted by in-memory callers. */
  readonly containerDeletionIds?: readonly number[]
}
