/**
 * RV-R58: single typed source for the capability bits a cell reports in its
 * desired-state ACK, plus the pure "what does this config need" gate shared by
 * deploy and rollback.
 *
 * Rules (fail closed):
 *  - Every consumer (ACK zod schema, Prisma read path, in-memory store,
 *    change detection) derives from `OF_CELL_CAPABILITY_KEYS`; adding a bit
 *    here is the only edit needed for it to survive a store round trip.
 *  - A missing / non-`true` bit is "unsupported", never "supported".
 */

import { z } from 'zod'

export const OF_CELL_CAPABILITY_KEYS = [
  'cron',
  'assets',
  'd1',
  'queue',
  'workflows',
  'workflowsOps',
  'workflowsCrossWorker',
  /** `WorkflowDesired.admissionMode` and `queue_depth_limit` are understood.
   * Older cells reject the unknown workflow fields and refuse the whole
   * snapshot, so declarations that set either field are admitted and
   * published only onto cells that claim this bit (fail closed). */
  'workflowsQueueAdmission',
  'd1CellOps',
  /**
   * `TAKEOVER` D1 ops execute on this cell: its local writer can rebuild a
   * database image from the shared object store and advance the writer epoch
   * without a follower. Absent ⇒ the plane refuses to send a takeover op.
   */
  'd1Takeover',
  /** D1 EXPORT/IMPORT transfer executor wired end-to-end on the cell:
   * of-sql transfer endpoints plus the control-plane artifact channel.
   * Transfer ops dispatch only onto cells that claim it (fail closed). */
  'd1Transfer',
  'storagePurge',
  /** `[storage_purge.vectorize]` wired: a cell may purge Vectorize index files. */
  'vectorizePurge',
  /** KV namespaces served (cell reports it only when a KV backend is wired). */
  'kv',
  /** R2 object data ops served (cell reports it only when an R2 backend is wired). */
  'r2',
  /** SERVICE bindings that name a `WorkerEntrypoint` export are rendered. */
  'serviceEntrypoint',
  /** `workerLoader` bindings render to the pinned workerd fork's loader cap. */
  'workerLoader',
  /** Per-worker quotas render into workerd's `limits` block. */
  'quotas',
  /**
   * The pinned workerd fork accepts and enforces
   * `limits.outboundConnections` (`@24`). A SUB-bit of `quotas`: an older
   * fork renders `limits` but its capnp schema rejects `@24`, so the whole
   * config fails to assemble. A separate bit lets the control plane roll the
   * new fork per cell without pretending every `quotas`-capable cell can
   * enforce an outbound budget.
   */
  'quotasOutboundConnections',
  /** SERVICE `props` (`ctx.props`) is understood by this cell generation. */
  'serviceProps',
  /** Queue-level `deliveryDelaySeconds` is understood by this cell generation. */
  'queueDeliveryDelay',
  /** `QUEUE_CONFIG` queue message-retention ops execute on this cell. An older
   * cell does not know the op, so retention changes are refused unless the cell
   * reports this bit. */
  'queueMessageRetention',
  // Runtime generations may understand features this control plane does not
  // emit yet. They MUST still be accepted in an ACK: a strict schema that
  // rejects a newer cell's capability bit would fail the whole publication
  // (the cell is healthy; the control plane is simply older). Deploy gating
  // for these features is added here when the corresponding desired fields
  // are implemented.
  'analyticsEngine',
  'flagship',
  'email',
  'images',
  'k2',
  'vectorize',
  'observability',
  /** `{"type":"secretsStore"}` bindings render to the bundled
   * `/workerd/secrets-store.js` worker; the control plane does not emit the
   * wire variant yet, so the bit is accepted (never required) for now. */
  'secretsStore',
  'tailConsumers',
  'streamingTailConsumers',
  'unsafeEval',
  /** `{"type":"versionMetadata"}` bindings plus the `activeVersion`
   * `tag`/`createdAt` wire fields. */
  'versionMetadata',
  /** Generic JSON literal bindings (`{"type":"json"}`). */
  'jsonBindings',
  /** `{"type":"browser"}` bindings render a service binding to the
   * `facade-browser` system worker (Browser Rendering `/v1/*` over the
   * vendored kitesurf engine). */
  'browser',
  /** `{"type":"ai"}` bindings render a wrapped `cloudflare-internal:ai-api`
   * binding over facade-ai; inference relays to the cell's configured
   * upstream provider. */
  'ai',
  /** `BROWSER_RUN` control-plane quick-action ops are wired through the
   * tenant-local runner bridge. Separate from browser binding serving. */
  'browserRun',
  /** `[cache_purge]` wired: the cell accepts CACHE_PURGE ops and fans
   * them out to every pod's loopback purge endpoint. Recognized here so
   * an older control plane never rejects a newer cell's ACK — the bit is
   * required only when a purge is actually enqueued. */
  'cachePurge',
  'queueHttpPull',
  'queueHttpDlq',
  /** Workers Cache serving — the `cache` per-worker desired field renders
   * on this cell generation. A pre-cache cell rejects the unknown worker
   * field via `deny_unknown_fields`, so cache-enabled workers are admitted
   * only onto cells that claim it (same gate shape as `observability`). */
  'cache',
  /** Container-enabled DO declarations render on this cell generation. */
  'containers',
  /** Version-scoped container instance resource ceilings (`containers[].instance`)
   * are understood by this cell generation and projected into agent enforcement. */
  'containerInstanceTypes',
  /** Default-policy container concurrency ceilings (`containers[].maxInstances`)
   * are understood by this cell generation and enforced at the agent create boundary. */
  'containerMaxInstances',
  /** Signed container credential provenance (`imageCredentialRef` /
   * `namedImages[].credentialRef`) is understood and consumed host-side by this
   * cell generation. A pre-contract cell rejects the unknown signed-wire keys. */
  'containerRegistryCredentials',
  /** Standalone containers (`networks`, `standaloneContainers`, worker
   * `networkId`, `containerService` bindings, `containerDeletions`) are
   * delivered to the cell's runner. Reported only when cell-controller has a
   * `[standalone]` section; publishing any of them without it is refused. */
  'standaloneContainers',
  'edgeSecurity',
  /** Edge-security v2 rules (scoped firewall exceptions and rate-limit
   * dimensions, becoolme/openflare#1219) render on this cell generation. */
  'edgeSecurityV2',
  /** Standalone container ports may declare `protocol: "tcp"` (raw TCP,
   * never routed or HTTP-probed). An older cell rejects the protocol. */
  'containerTcpPorts',
  /** `CONTAINER_VOLUME_BACKUP` cell ops: the runner archives a standalone
   * container volume, seals it with age and the controller uploads it
   * straight to the plane-presigned S3 multipart upload. Reported only when
   * both cell-controller and of-container-runner support it; the plane
   * refuses to mint a volume backup op onto a cell without it. */
  'containerVolumeBackup',
  /** A `CONTAINER_VOLUME_BACKUP` op can archive a volume whose owning
   * standalone container is stopped and has no business instance, without
   * starting that business process. Until the runtime reports this bit the
   * plane must refuse stopped-volume backups up front: the older archive
   * path requires a running instance. */
  'containerStoppedVolumeArchive',
  /** `CONTAINER_EXEC` mediated read-only fixed-template ops execute on this cell. */
  'containerExec',
  /** `CONTAINER_VOLUME_RESTORE` staged prepare/apply ops execute on this cell. */
  'containerVolumeRestore',
  /** `CONTAINER_MIGRATION_PREPARE` ops execute on this cell: it pre-pulls the
   * frozen image digest, generates the ephemeral migration age recipient and
   * reports target-volume evidence. Without it a cross-cell container
   * migration targeting the cell would freeze the container and never get an
   * answer, so creation is refused up front. */
  'containerMigrationPrepare',
  /** `StandaloneContainerDesired.stopped` is understood: the runner
   * converges stopped containers to zero instances without removing them
   * from desired state. Reported with `standaloneContainers`; an older
   * cell rejects the unknown field and refuses the whole snapshot. */
  'containerStoppedState',
  /** `StandaloneContainerDesired.stopTimeoutSecs` is understood: the runner
   * stops a retiring instance with the image stop signal and waits out this
   * grace before SIGKILL. Reported with `standaloneContainers`; an older
   * cell rejects the unknown field and refuses the whole snapshot, so the
   * plane omits the field for cells that do not report it and the cell
   * default grace applies instead. */
  'containerStopTimeout',
  /** Gradual/percentage deployments: the cell router understands
   * `WorkerDesired.trafficSplit` and picks a version per request by weight.
   * Absent ⇒ only the single `activeVersion` model is safe to publish. */
  'versionTrafficSplits',
  /** `{"type":"mtlsCertificate"}` bindings render on this cell generation:
   * the provider presents the referenced client certificate on outbound
   * fetches and enforces the revision fence against the render-inputs
   * credential file. A pre-mTLS cell rejects the unknown binding variant
   * via `deny_unknown_fields` — failing the WHOLE cell snapshot — so the
   * control plane only admits or publishes them onto cells that claim it. */
  'mtlsCertificates',
  /** `DO_PRE_DEPLOY_SNAPSHOT_LIST` and `DO_PRE_DEPLOY_RESTORE` cell ops are
   * relayed to the host pre-deploy snapshot endpoints on this cell. */
  'doPreDeployRestore',
  /** `DO_EXPORT` cell ops rebuild one Durable Object's SQLite database from
   * cold storage and upload it as a transfer artifact. */
  'doExport',
  /** The node runs the opt-in updater container and accepts `NODE_UPGRADE`
   * cell ops. Absent ⇒ the plane refuses to enqueue a node upgrade. */
  'nodeUpdater',
  /** The cell runs `DO_FAILOVER_FENCE` cell ops: it fences a LOST cell's
   * Durable Object placement lease in the shared placement store and
   * reserves the next epoch for itself. Absent ⇒ the plane refuses a Durable
   * Object failover onto it. */
  'doFailoverFence',
  /** `WorkerDesired.placementGeneration` is understood: the cell fences
   * shared object-store Cron leases by the worker's cross-cell placement
   * generation. An older cell rejects the unknown field via
   * `deny_unknown_fields` and refuses the WHOLE snapshot, so the plane omits
   * the field for cells that do not report it; lease handover after a move
   * then falls back to lease expiry. */
  'placementGeneration',
  /** Inbound TCP for Workers: the cell serves `WorkerDesired.tcpRoutes` on
   * the host port range it reports in the non-boolean `tcpIngressPorts`
   * capability. Reported only when the node operator configured a range; an
   * older cell rejects the unknown worker field and refuses the WHOLE
   * snapshot, so routes are published only onto cells that claim it. */
  'tcpIngress',
] as const

/** Body of the non-boolean `standaloneContainersPublicTcp` capability: the
 * cell serves `publicTcp` exposures on `address` from the inclusive host port
 * pool `portRange`. Absent ⇒ public TCP unsupported (default off). */
export interface OfPublicTcpCapability {
  readonly address: string
  readonly portRange: readonly [number, number]
}

const publicTcpCapabilitySchema = z
  .object({
    address: z
      .string()
      .min(1)
      .max(253)
      .regex(/^[A-Za-z0-9.:-]+$/),
    portRange: z.tuple([
      z.number().int().min(1024).max(65_535),
      z.number().int().min(1024).max(65_535),
    ]),
  })
  // Unknown nested fields are forward compatibility, not malformed input:
  // strip them while every known field above stays strictly typed/bounded.
  .strip()
  .refine((v) => v.portRange[0] <= v.portRange[1], { message: 'portRange start > end' })

/** Body of the non-boolean `tcpIngressPorts` capability: the inclusive host
 * port range a `tcpIngress` cell accepts Worker TCP routes from. */
export interface OfTcpIngressCapability {
  readonly portRange: readonly [number, number]
}

const tcpIngressCapabilitySchema = z
  .object({
    portRange: z.tuple([
      z.number().int().min(1024).max(65_535),
      z.number().int().min(1024).max(65_535),
    ]),
  })
  .strip()
  .refine((v) => v.portRange[0] <= v.portRange[1], { message: 'portRange start > end' })

/** Non-boolean `storageDomain` capability: an opaque fingerprint of the shared
 * object store + Kvrocks a cell runs against (becoolme/openflare#1383). Two
 * cells reporting the same value share storage, so stateful workers can move
 * between them. Absent ⇒ the cell uses local storage and shares no domain.
 * Lowercase hex, 16–64 chars (a full or truncated sha256); no credentials. */
const storageDomainCapabilitySchema = z.string().regex(/^[0-9a-f]{16,64}$/)

/** Non-boolean `doPlacementStore` capability: an opaque fingerprint of the
 * object store a cell uses as its Durable Object placement authority, plus the
 * durability mechanisms it runs there. The fingerprint is derived from
 * non-secret store coordinates (bucket/prefix for object stores), never from
 * credentials. Equal non-null fingerprints mean two cells can fence and take
 * over each other's placement leases. Absent ⇒ local placement, which no
 * other cell can take over. Unknown nested fields are stripped for forward
 * compatibility while the three contract fields stay strictly typed. */
export interface OfDoPlacementStoreCapability {
  readonly fingerprint: string
  readonly snapshotsEnabled: boolean
  readonly walEnabled: boolean
}

const doPlacementStoreCapabilitySchema = z
  .object({
    fingerprint: z.string().regex(/^[0-9a-f]{16,64}$/),
    snapshotsEnabled: z.boolean(),
    walEnabled: z.boolean(),
  })
  .strip()

export type OfCellCapabilityKey = (typeof OF_CELL_CAPABILITY_KEYS)[number]

const d1FingerprintSchema = z.string().regex(/^[0-9a-f]{16,64}$/)

const d1WriterAddrSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => /^https?:\/\//.test(value) && !value.endsWith('/') && !/\s/.test(value), {
    message: 'd1 writer address must be an http(s) URL without a trailing slash',
  })

/** Non-boolean `d1Store` capability: an opaque fingerprint of the shared
 * `[persistence]` location a cell's D1 writer uses, optionally carrying the
 * cell's writer endpoint for takeover routing. A local filesystem store
 * reports nothing because no other cell can reach it. Never carries
 * credentials, bucket names or endpoints in the fingerprint. */
export interface OfD1StoreCapability {
  readonly fingerprint: string
  readonly writerAddr?: string
}

const d1StoreObjectSchema = z
  .object({
    fingerprint: d1FingerprintSchema,
    writerAddr: d1WriterAddrSchema.optional(),
  })
  .strip()

const d1StoreCapabilitySchema = z.union([d1FingerprintSchema, d1StoreObjectSchema])

const d1WriterAddrKey = (record: Record<string, unknown>): string | undefined => {
  for (const key of [
    'd1WriterAddr',
    'd1StoreWriterAddr',
    'd1StoreAddr',
    'd1WriterAddress',
    'd1WriterEndpoint',
    'd1Writer',
    'd1Addr',
    'd1Endpoint',
    'writerAddr',
    'writerAddress',
  ]) {
    const parsed = d1WriterAddrSchema.safeParse(record[key])
    if (parsed.success) return parsed.data
  }
  return undefined
}

const d1StoreWriterAddrKey = (record: Record<string, unknown>): string | undefined => {
  for (const key of ['writerAddr', 'writerAddress', 'addr', 'address', 'endpoint', 'url']) {
    const parsed = d1WriterAddrSchema.safeParse(record[key])
    if (parsed.success) return parsed.data
  }
  return undefined
}

/** The D1 persistence-store descriptor a cell reports, or null (local store /
 * malformed). Equal non-null fingerprints identify cells whose writers share
 * the same object-store persistence location. */
export function d1StoreOf(raw: unknown): OfD1StoreCapability | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const candidate = record.d1Store
  const topLevelWriterAddr = d1WriterAddrKey(record)
  if (typeof candidate === 'string') {
    if (!d1FingerprintSchema.safeParse(candidate).success) return null
    return {
      fingerprint: candidate,
      ...(topLevelWriterAddr ? { writerAddr: topLevelWriterAddr } : {}),
    }
  }
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null
  const store = candidate as Record<string, unknown>
  const parsed = d1StoreCapabilitySchema.safeParse(candidate)
  if (!parsed.success || typeof parsed.data === 'string') return null
  const objectWriterAddr = d1StoreWriterAddrKey(store)
  return {
    fingerprint: parsed.data.fingerprint,
    ...((objectWriterAddr ?? topLevelWriterAddr)
      ? { writerAddr: objectWriterAddr ?? topLevelWriterAddr }
      : {}),
  }
}

/** Release-tag vocabulary shared with the updater: stable `vMAJOR.MINOR.PATCH`
 * plus opt-in `-rc.N` release candidates. */
export const OF_CELL_TRAIN_VERSION_PATTERN =
  /^v(0|[1-9]\d{0,9})\.(0|[1-9]\d{0,9})\.(0|[1-9]\d{0,9})(?:-rc\.(0|[1-9]\d{0,9}))?$/

export function isOfCellTrainVersion(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length <= 64 && OF_CELL_TRAIN_VERSION_PATTERN.test(value)
  )
}

/** `cron` / `assets` predate the optional bits and stay mandatory on the wire. */
export type OfCellCapabilities = Record<'cron' | 'assets', boolean> &
  Partial<Record<Exclude<OfCellCapabilityKey, 'cron' | 'assets'>, boolean>> & {
    readonly standaloneContainersPublicTcp?: OfPublicTcpCapability
    readonly tcpIngressPorts?: OfTcpIngressCapability
    /** Release train the cell node runs, as self-reported by the node
     * updater (a desired-state ACK never writes or clears it). Used for skew
     * visibility and placement gating. */
    readonly trainVersion?: string
    /** False while an updater cannot verify a consistent running release. */
    readonly trainVersionVerified?: boolean
    readonly storageDomain?: string
    readonly doPlacementStore?: OfDoPlacementStoreCapability
    readonly d1Store?: string | OfD1StoreCapability
    readonly d1WriterAddr?: string
  }

/** The storage-domain fingerprint a cell reports, or null (local storage /
 * malformed). Equal non-null values mean the two cells share storage. */
export function storageDomainOf(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const parsed = storageDomainCapabilitySchema.safeParse(
    (raw as Record<string, unknown>).storageDomain
  )
  return parsed.success ? parsed.data : null
}

/** The Durable Object placement-store descriptor a cell reports, or null
 * (local placement / malformed). Equal non-null fingerprints identify cells
 * that share the same placement authority. */
export function doPlacementStoreOf(raw: unknown): OfDoPlacementStoreCapability | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const parsed = doPlacementStoreCapabilitySchema.safeParse(
    (raw as Record<string, unknown>).doPlacementStore
  )
  return parsed.success ? parsed.data : null
}

/** The public TCP pool a cell reports, or null (unsupported / malformed). */
export function publicTcpCapabilityOf(raw: unknown): OfPublicTcpCapability | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const parsed = publicTcpCapabilitySchema.safeParse(
    (raw as Record<string, unknown>).standaloneContainersPublicTcp
  )
  return parsed.success
    ? {
        address: parsed.data.address,
        portRange: [parsed.data.portRange[0], parsed.data.portRange[1]],
      }
    : null
}

/** The Worker TCP ingress port range a cell reports, or null when the cell
 * does not claim `tcpIngress` or reports a malformed range. */
export function tcpIngressCapabilityOf(raw: unknown): OfTcpIngressCapability | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (record.tcpIngress !== true) return null
  const parsed = tcpIngressCapabilitySchema.safeParse(record.tcpIngressPorts)
  return parsed.success ? { portRange: [parsed.data.portRange[0], parsed.data.portRange[1]] } : null
}

/** Read a stored (untrusted JSON) capability object: every known key is
 * normalised to a strict boolean; unknown keys are dropped. */
export function normalizeOfCellCapabilities(raw: unknown): OfCellCapabilities | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const key of OF_CELL_CAPABILITY_KEYS) out[key] = obj[key] === true
  const publicTcp = publicTcpCapabilityOf(obj)
  if (publicTcp) out.standaloneContainersPublicTcp = publicTcp
  const tcpIngressPorts = tcpIngressCapabilitySchema.safeParse(obj.tcpIngressPorts)
  if (tcpIngressPorts.success) out.tcpIngressPorts = tcpIngressPorts.data
  if (isOfCellTrainVersion(obj.trainVersion)) out.trainVersion = obj.trainVersion
  if (obj.trainVersionVerified === false) out.trainVersionVerified = false
  const storageDomain = storageDomainOf(obj)
  if (storageDomain) out.storageDomain = storageDomain
  const doPlacementStore = doPlacementStoreOf(obj)
  if (doPlacementStore) out.doPlacementStore = doPlacementStore
  const d1Store = d1StoreCapabilitySchema.safeParse(obj.d1Store)
  if (d1Store.success) out.d1Store = d1Store.data
  const d1WriterAddr = d1WriterAddrKey(obj)
  if (d1WriterAddr) out.d1WriterAddr = d1WriterAddr
  return out as OfCellCapabilities
}

/** ACK wire schema, DERIVED from the key list so it cannot drift: `cron` /
 * `assets` mandatory (pre-T21 shape), every other bit optional and read as
 * unsupported when absent. Unknown bits/fields are dropped so a newer cell's
 * ACK still validates on an older plane; known bits keep their strict type. */
export const ofCellCapabilitiesSchema = z
  .object(
    Object.fromEntries(
      OF_CELL_CAPABILITY_KEYS.map((k) => [
        k,
        k === 'cron' || k === 'assets' ? z.boolean() : z.boolean().optional(),
      ])
    ) as Record<'cron' | 'assets', z.ZodBoolean> &
      Record<Exclude<OfCellCapabilityKey, 'cron' | 'assets'>, z.ZodOptional<z.ZodBoolean>>
  )
  .extend({
    standaloneContainersPublicTcp: publicTcpCapabilitySchema.optional(),
    tcpIngressPorts: tcpIngressCapabilitySchema.optional(),
    trainVersion: z.string().regex(OF_CELL_TRAIN_VERSION_PATTERN).optional(),
    trainVersionVerified: z.boolean().optional(),
    storageDomain: storageDomainCapabilitySchema.optional(),
    doPlacementStore: doPlacementStoreCapabilitySchema.optional(),
    d1Store: d1StoreCapabilitySchema.optional(),
    d1WriterAddr: d1WriterAddrSchema.optional(),
  })
  .strip()

export interface OfCapabilityNeeds {
  readonly cronCount: number
  /** Binding `type` strings of the version (only the typed subset matters). */
  readonly bindingTypes: readonly string[]
  readonly queueConsumerCount: number
  readonly workflowCount: number
  /** Workflow declarations that point at another worker (`script_name`). */
  readonly crossWorkerWorkflowCount: number
  /** At least one workflow declares `admissionMode` or `queueDepthLimit`. */
  readonly workflowQueueAdmissionDeclared?: boolean
  /** SERVICE bindings that name a non-default entrypoint. A cell that does
   * not understand the wire field would reject the WHOLE snapshot. */
  readonly serviceEntrypointCount: number
  /** SERVICE bindings that carry `props` (optional for older callers). */
  readonly servicePropsCount?: number
  /** QUEUE bindings with a queue-level `deliveryDelaySeconds`. */
  readonly queueDeliveryDelayCount?: number
  /** `workerLoader` bindings. */
  readonly workerLoaderCount?: number
  /** Workers declaring non-default quotas (limits block rendered). */
  readonly nonDefaultQuotaCount?: number
  /** The version declares an enforceable (non-default) quota dimension. */
  readonly quotaDeviation?: boolean
  /** The version declares a non-default `outboundConnections` value
   * (including `0`, which the newer fork renders as "unlimited"). */
  readonly quotaOutboundDeviation?: boolean
  /** Tail Workers declared by the version (`tail_consumers`). */
  readonly tailConsumerCount?: number
  /** Streaming Tail Workers declared by the version. */
  readonly streamingTailConsumerCount?: number
  /** `[observability]` declared on the version (worker-level wire field). */
  readonly observabilityDeclared?: boolean
  /** `[cache]` enabled on the version (worker-level wire field). */
  readonly cacheDeclared?: boolean
  /** Container declarations on the version (worker-level wire field). */
  readonly containersDeclared?: boolean
  /** At least one container carries an explicit version-scoped instance ceiling. */
  readonly containerInstanceTypesDeclared?: boolean
  /** At least one default-policy container carries a version-scoped concurrency ceiling. */
  readonly containerMaxInstancesDeclared?: boolean
  /** At least one immutable container image carries signed registry-credential provenance. */
  readonly containerRegistryCredentialsDeclared?: boolean
  /** `[version_metadata]` declared — emits the native versionMetadata binding. */
  readonly versionMetadata?: boolean
}

/** Pure: capability bits a config needs. Deploy and rollback both call it. */
export function requiredCapabilities(needs: OfCapabilityNeeds): OfCellCapabilityKey[] {
  const out = new Set<OfCellCapabilityKey>()
  if (needs.cronCount > 0) out.add('cron')
  if (needs.queueConsumerCount > 0) out.add('queue')
  for (const t of needs.bindingTypes) {
    if (t === 'ASSETS') out.add('assets')
    // D1 and QUEUE bindings are both served by of-sql.
    if (t === 'D1' || t === 'QUEUE') out.add('d1')
    // KV needs a KV backend behind the provider; v1 base cells have none.
    if (t === 'KV') out.add('kv')
    // R2 object ops need a wired R2 backend; without the gate an unbacked
    // r2 binding renders into the snapshot and fails the cell's config load.
    if (t === 'R2') out.add('r2')
    // K2 is served by of-sql too — `d1` proves the backend channel, `k2`
    // proves the cell can render + facade the binding.
    if (t === 'K2') {
      out.add('d1')
      out.add('k2')
    }
    // SEND_EMAIL renders `cloudflare-internal:send-email` wrapped over
    // facade-email — an old cell fails the whole config load.
    if (t === 'SEND_EMAIL') out.add('email')
    // IMAGES renders a wrapped binding into the images module + facade.
    if (t === 'IMAGES') out.add('images')
    if (t === 'VECTORIZE') out.add('vectorize')
    // FLAGSHIP reads `tenants[].flagshipApps` + a wrapped internal module.
    if (t === 'FLAGSHIP') out.add('flagship')
    // ANALYTICS_ENGINE renders the dataset external + host ingest socket.
    if (t === 'ANALYTICS_ENGINE') out.add('analyticsEngine')
    // SECRETS_STORE renders a service binding to the bundled worker.
    if (t === 'SECRETS_STORE') out.add('secretsStore')
    // UNSAFE_EVAL renders workerd's `unsafeEval` binding.
    if (t === 'UNSAFE_EVAL') out.add('unsafeEval')
    // WORKER_LOADER renders the fork's `maxWorkers` capnp.
    if (t === 'WORKER_LOADER') out.add('workerLoader')
    // BROWSER renders a service binding to facade-browser — a cell
    // predating it fails the snapshot parse or the manifest parse.
    if (t === 'BROWSER') out.add('browser')
    // AI renders a wrapped binding into cloudflare-internal:ai-api over
    // facade-ai — an old cell fails the whole config load.
    if (t === 'AI') out.add('ai')
    // MTLS_CERTIFICATE renders the certificate reference and presents the
    // render-inputs credential provider-side — an old cell rejects the
    // unknown binding variant and with it the whole snapshot.
    if (t === 'MTLS_CERTIFICATE') out.add('mtlsCertificates')
  }
  if (needs.workflowCount > 0) out.add('workflows')
  if (needs.crossWorkerWorkflowCount > 0) out.add('workflowsCrossWorker')
  if (needs.workflowQueueAdmissionDeclared) out.add('workflowsQueueAdmission')
  if (needs.serviceEntrypointCount > 0) out.add('serviceEntrypoint')
  if ((needs.servicePropsCount ?? 0) > 0) out.add('serviceProps')
  if ((needs.queueDeliveryDelayCount ?? 0) > 0) out.add('queueDeliveryDelay')
  if ((needs.workerLoaderCount ?? 0) > 0) out.add('workerLoader')
  if ((needs.nonDefaultQuotaCount ?? 0) > 0 || needs.quotaDeviation === true) out.add('quotas')
  if (needs.quotaOutboundDeviation === true) out.add('quotasOutboundConnections')
  if ((needs.tailConsumerCount ?? 0) > 0) out.add('tailConsumers')
  if ((needs.streamingTailConsumerCount ?? 0) > 0) out.add('streamingTailConsumers')
  if (needs.observabilityDeclared) out.add('observability')
  if (needs.cacheDeclared) out.add('cache')
  if (needs.containersDeclared) out.add('containers')
  if (needs.containerInstanceTypesDeclared) out.add('containerInstanceTypes')
  if (needs.containerMaxInstancesDeclared) out.add('containerMaxInstances')
  if (needs.containerRegistryCredentialsDeclared) out.add('containerRegistryCredentials')
  if (needs.versionMetadata) out.add('versionMetadata')
  return OF_CELL_CAPABILITY_KEYS.filter((k) => out.has(k))
}

/** Required bits the cell does not report as exactly `true` (null caps ⇒ all). */
export function missingCapabilities(
  required: readonly OfCellCapabilityKey[],
  caps: Partial<Record<OfCellCapabilityKey, boolean>> | null
): OfCellCapabilityKey[] {
  return required.filter((k) => caps?.[k] !== true)
}

/** Capability needs implied by a version's container declarations. Shared by
 * deploy admission and activation/rollback so both gate identically. */
export function containerCapabilityNeeds(
  containers:
    | readonly {
        readonly schedulingPolicy?: string
        readonly instance?: unknown
        readonly maxInstances?: number
        readonly imageCredentialRef?: string
        readonly namedImages?: readonly { readonly credentialRef?: string }[]
      }[]
    | null
    | undefined
): Pick<
  OfCapabilityNeeds,
  | 'containersDeclared'
  | 'containerInstanceTypesDeclared'
  | 'containerMaxInstancesDeclared'
  | 'containerRegistryCredentialsDeclared'
> {
  const list = containers ?? []
  return {
    containersDeclared: list.length > 0,
    containerInstanceTypesDeclared: list.some((c) => c.instance !== undefined),
    containerMaxInstancesDeclared: list.some((c) => c.maxInstances !== undefined),
    containerRegistryCredentialsDeclared: list.some(
      (c) =>
        c.imageCredentialRef !== undefined ||
        (c.namedImages ?? []).some((image) => image.credentialRef !== undefined)
    ),
  }
}
