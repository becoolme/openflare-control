import { randomUUID } from 'node:crypto'
/**
 * Scoped trusted-runner logical resource resolution.
 *
 * The openflare artifact format intentionally carries LOGICAL binding
 * references (`resolution: plane-resources-unresolved`): KV titles or ids,
 * R2 bucket names, D1 database names or ids, queue names or ids, service
 * worker names, secrets-store coordinates, logical queue-consumer queue
 * references and tail-consumer worker names. The trusted runner cannot
 * invent plane resource ids, so this endpoint is the ONE plane-side
 * translation boundary: it resolves those logical references against the
 * claimed job's exact cell+team+worker scope, creating the missing
 * data-plane resources that are safe to auto-provision (KV namespaces, R2
 * buckets, D1 databases, queues) and validating the references that must
 * already exist (service/tail target workers, secrets-store secrets).
 *
 * Contract rules:
 *  - Everything happens in ONE transaction that holds the job row lock in
 *    UPLOADING/DEPLOYING, so creation is fenced by the same lease/state/
 *    cancellation rules as artifact upload, and a call either resolves
 *    completely or leaves no partial creation behind. Created resources
 *    are durable even when the deployment later fails — they are ordinary
 *    team resources visible through the management API, never hidden job
 *    state, and re-resolution is idempotent because their ids are
 *    resolved by scoped name. KV and R2 receive fresh storage IDs on recreation.
 *  - References shaped like a server-minted id (26 lowercase alphanumerics)
 *    never trigger creation: a missing id means the caller pointed at a
 *    resource that does not exist in this team/cell, which fails closed
 *    instead of silently provisioning a lookalike resource.
 *  - Secret values never cross this API. Secrets-store coordinates and
 *    worker-level secret names must already exist; nothing here creates
 *    them. Worker-level secret existence is enforced by the deploy
 *    endpoint itself.
 *  - Unsupported binding families (k2/pg/hyperdrive/assets/vectorize/
 *    flagship) fail closed — accepting them would silently drop behavior
 *    the runtime bundle expects.
 *  - The output is shaped so the runner copies it verbatim into the
 *    version body of the deploy call: bindings sorted by name, queue
 *    consumers in input order, tail consumers as resolved worker ids.
 *
 * Deliberate non-goals (the deploy endpoint remains the authority):
 *  - Env-name collisions against vars/secrets/versionMetadata are only
 *    knowable once the runner composes the full activation input; they
 *    are enforced by createVersion at deploy time, not here.
 *  - SERVICE targets are checked for existence in the team/cell. The
 *    deeper "is serving" semantics (active version, cycle exclusion) is
 *    desired-state build behavior shared with the management path.
 */
import type { Hono } from 'hono'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import {
  OfControlError,
  canonicalJson,
  validOfBucketName,
  validOfEmailAddress,
  validOfServiceEntrypoint,
} from 'openflare-control'
import {
  appendGitDeploymentEvent,
  lockGitDeploymentForArtifactAccess,
  type GitDeploymentStatus,
} from '../gitDeployments.js'
import { assertPreviewResolveAllowed, previewForWorker } from '../gitPreviews.js'
import {
  applyFlagshipApps,
  applyHostnameArchive,
  applyWorkflowArchive,
  normalizeDurableObjectBindings,
  normalizeDurableObjectMigrations,
  translateDurableObjectBindings,
  type DurableObjectBindingInput,
  type DurableObjectClassDeclaration,
} from './gitDeploymentExtras.js'
import { type AdminDeps, generatedId, parse, readJson, resourceId } from './context.js'
import { findD1DestinationConflict, lockD1Name } from '../d1Names.js'
import { sqlFragment } from '../sqlFragment.js'

const runnerId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/)

const resolveBody = z
  .object({
    runnerId,
    /** Exact artifact `deployment.bindings` object (may be empty). */
    bindings: z.record(z.string(), z.unknown()),
    /** Exact artifact `deployment.queueConsumers` array (may be empty). */
    queueConsumers: z.array(z.unknown()).max(100),
    /** Exact artifact `deployment.tailConsumers` array (may be empty). */
    tailConsumers: z.array(z.unknown()).max(16),
    /** Exact artifact `deployment.streamingTailConsumers` array (may be empty). */
    streamingTailConsumers: z.array(z.unknown()).max(16),
    /** Optional artifact deployment capability fields. */
    workflows: z.array(z.unknown()).max(32).optional(),
    durableObjectBindings: z.array(z.unknown()).max(64).optional(),
    durableObjectMigrations: z.array(z.unknown()).max(64).optional(),
    hostnames: z.unknown().optional(),
    flagshipApps: z.array(z.unknown()).max(64).optional(),
  })
  .strict()

function invalid(message: string): never {
  throw new OfControlError(400, message, 'OF_GIT_RESOURCE_RESOLUTION_INVALID')
}

function notFound(message: string): never {
  throw new OfControlError(409, message, 'OF_GIT_RESOURCE_NOT_FOUND')
}

function conflict(message: string): never {
  throw new OfControlError(409, message, 'OF_GIT_RESOURCE_CONFLICT')
}

const BINDING_NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/
const MAX_RESOURCE_BINDINGS = 64

const RESOURCE_ID_SHAPE = /^[a-z0-9]{26}$/
// Canonical worker name (no `--`, no leading/trailing hyphen, ≤63 chars).
const PLANE_WORKER_NAME = /^(?=.{1,63}$)[a-z0-9]+(?:-[a-z0-9]+)*$/
const SERVICE_RESOURCE_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/
const SECRETS_STORE_IDENTIFIER = /^[A-Za-z0-9_.-]{1,100}$/

function bindingName(value: unknown, label: string): string {
  if (typeof value !== 'string' || !BINDING_NAME.test(value)) {
    invalid(`${label} is not a valid binding name`)
  }
  return value
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function objectEntries(value: unknown, label: string): [string, unknown][] {
  if (value === undefined || value === null) return []
  if (!isPlainObject(value)) invalid(`${label} must be a binding-to-target object`)
  return Object.entries(value)
}

/** Reject unknown object keys so a runner/artifact drift fails closed. */
function exactKeys(object: Record<string, unknown>, keys: readonly string[], label: string): void {
  for (const key of Object.keys(object)) {
    if (!keys.includes(key)) invalid(`${label} has unknown field '${key}'`)
  }
}

type ResourceKind = 'KV' | 'R2' | 'D1' | 'QUEUE'

interface ResourceReportEntry {
  type: ResourceKind
  name: string
  resourceId: string
}

interface ResolutionOutcome {
  resourceId: string
  /** Display identity (title/bucket/database/queue name) of the resource. */
  name: string
  created: boolean
}

function compareReportEntries(a: ResourceReportEntry, b: ResourceReportEntry): number {
  if (a.type !== b.type) return a.type < b.type ? -1 : 1
  if (a.name !== b.name) return a.name < b.name ? -1 : 1
  return a.resourceId < b.resourceId ? -1 : a.resourceId > b.resourceId ? 1 : 0
}

/**
 * Resolution memo + creation bookkeeping for one call. Memoizing per
 * (kind, value) keeps repeated references consistent and makes the
 * created/existing report accurate even when several bindings share one
 * logical resource.
 */
class ResourceResolution {
  private readonly memo = new Map<string, Promise<ResolutionOutcome>>()
  private readonly report = new Map<string, { entry: ResourceReportEntry; created: boolean }>()

  memoize(key: string, resolve: () => Promise<ResolutionOutcome>): Promise<ResolutionOutcome> {
    const hit = this.memo.get(key)
    if (hit !== undefined) return hit
    const pending = resolve()
    this.memo.set(key, pending)
    return pending
  }

  track(kind: ResourceKind, outcome: ResolutionOutcome): void {
    const key = `${kind}:${outcome.resourceId}`
    if (!this.report.has(key)) {
      this.report.set(key, {
        entry: { type: kind, name: outcome.name, resourceId: outcome.resourceId },
        created: outcome.created,
      })
    }
  }

  createdEntries(): ResourceReportEntry[] {
    return [...this.report.values()]
      .filter((row) => row.created)
      .map((row) => row.entry)
      .sort(compareReportEntries)
  }

  existingEntries(): ResourceReportEntry[] {
    return [...this.report.values()]
      .filter((row) => !row.created)
      .map((row) => row.entry)
      .sort(compareReportEntries)
  }
}

interface Scope {
  cellId: string
  teamId: string
  workerId: string
  workerName: string
}

interface NamedResourceSpec {
  kind: ResourceKind
  label: string
  table: string
  idColumn: string
  nameColumn: string
  selectColumns: string
  validName: (value: string) => boolean
  seedPrefix: string
  insert: (id: string, value: string) => Promise<void>
}

/**
 * Shared resolve-or-create core for the id-or-name resource kinds. The
 * lookup order is the CLI rule exactly: an existing in-scope id wins over
 * any display-name match, then a unique name match, then (only for values
 * not shaped like an id) idempotent creation by scoped name.
 */
async function resolveNamedOrCreate(
  client: PoolClient,
  scope: Scope,
  spec: NamedResourceSpec,
  value: string
): Promise<ResolutionOutcome> {
  const scoped = `select ${spec.selectColumns} from ${spec.table} where team_id=$1 and cluster_id=$2`
  const idShaped = RESOURCE_ID_SHAPE.test(value)
  if (idShaped) {
    const byId = await client.query(`${sqlFragment(scoped)} and ${sqlFragment(spec.idColumn)}=$3`, [
      scope.teamId,
      scope.cellId,
      value,
    ])
    const row = byId.rows[0] as Record<string, unknown> | undefined
    if (row) {
      return {
        resourceId: String(row[spec.idColumn]),
        name: String(row[spec.nameColumn]),
        created: false,
      }
    }
  }
  const byName = await client.query(
    `${sqlFragment(scoped)} and ${sqlFragment(spec.nameColumn)}=$3`,
    [scope.teamId, scope.cellId, value]
  )
  const named = byName.rows[0] as Record<string, unknown> | undefined
  if (named) {
    return {
      resourceId: String(named[spec.idColumn]),
      name: String(named[spec.nameColumn]),
      created: false,
    }
  }
  if (idShaped) {
    notFound(
      `${spec.label} id does not exist in this team/cell and id-shaped references are never auto-created: ${value}`
    )
  }
  if (!spec.validName(value)) {
    invalid(`${spec.label} '${value}' is not a valid ${spec.kind} resource name`)
  }
  const id = generatedId(
    spec.kind === 'KV'
      ? randomUUID()
      : `${scope.cellId}:${scope.teamId}:${spec.seedPrefix}:${value}`
  )
  await spec.insert(id, value)
  const createdRow = await client.query(
    `${sqlFragment(scoped)} and ${sqlFragment(spec.nameColumn)}=$3`,
    [scope.teamId, scope.cellId, value]
  )
  const row = createdRow.rows[0] as Record<string, unknown> | undefined
  if (!row) {
    // The scoped name is unique; a missing row afterwards
    // means a concurrent delete raced this transaction — fail honestly.
    conflict(`${spec.label} could not be prepared: ${value}`)
  }
  return {
    resourceId: String(row[spec.idColumn]),
    name: String(row[spec.nameColumn]),
    created: true,
  }
}

function kvSpec(client: PoolClient, scope: Scope): NamedResourceSpec {
  return {
    kind: 'KV',
    label: 'KV namespace',
    table: 'plane_kv_namespaces',
    idColumn: 'namespace_id',
    nameColumn: 'title',
    selectColumns: 'namespace_id, title',
    validName: (value) => value.length >= 1 && value.length <= 63,
    seedPrefix: 'kv',
    insert: async (id, value) => {
      await client.query(
        `insert into plane_kv_namespaces (namespace_id, physical_id, team_id, cluster_id, title, shared_storage)
         values ($1,$2,$3,$4,$5,true) on conflict do nothing`,
        [id, `ofkv_${id}`, scope.teamId, scope.cellId, value]
      )
    },
  }
}

function d1Spec(client: PoolClient, scope: Scope): NamedResourceSpec {
  return {
    kind: 'D1',
    label: 'D1 database',
    table: 'plane_d1_databases',
    idColumn: 'database_id',
    nameColumn: 'name',
    selectColumns: 'database_id, name',
    validName: (value) => SERVICE_RESOURCE_NAME.test(value),
    seedPrefix: 'd1',
    insert: async (id, value) => {
      await lockD1Name(client, scope.teamId, scope.cellId, value)
      const nameConflict = await findD1DestinationConflict(client, {
        teamId: scope.teamId,
        cellId: scope.cellId,
        name: value,
      })
      if (nameConflict) {
        conflict(
          nameConflict.kind === 'takeover'
            ? `D1 database name is reserved by an active takeover on this cell: ${value}`
            : `D1 database name already exists on this cell: ${value}`
        )
      }
      await client.query(
        `insert into plane_d1_databases (database_id, team_id, cluster_id, name)
         values ($1,$2,$3,$4) on conflict (database_id) do nothing`,
        [id, scope.teamId, scope.cellId, value]
      )
    },
  }
}

function queueSpec(client: PoolClient, scope: Scope): NamedResourceSpec {
  return {
    kind: 'QUEUE',
    label: 'queue',
    table: 'plane_queues',
    idColumn: 'queue_id',
    nameColumn: 'name',
    selectColumns: 'queue_id, name',
    validName: (value) => SERVICE_RESOURCE_NAME.test(value),
    seedPrefix: 'queue',
    insert: async (id, value) => {
      await client.query(
        `insert into plane_queues (queue_id, team_id, cluster_id, name, delivery_delay_seconds)
         values ($1,$2,$3,$4,null) on conflict (queue_id) do nothing`,
        [id, scope.teamId, scope.cellId, value]
      )
    },
  }
}

/**
 * R2 differs from the other kinds: bucket names are globally unique across
 * the plane and the wire resourceId IS the bucket name, so there is no
 * id-or-name duality — but an existing row owned by another team/cell must
 * fail closed instead of silently binding or shadowing it.
 */
async function resolveR2(
  client: PoolClient,
  scope: Scope,
  value: string
): Promise<ResolutionOutcome> {
  if (!validOfBucketName(value)) {
    invalid(`R2 bucket name is invalid: ${value}`)
  }
  const existing = await client.query(
    'select team_id, cluster_id from plane_r2_buckets where bucket_name=$1',
    [value]
  )
  const found = existing.rows[0] as Record<string, unknown> | undefined
  if (found) {
    if (String(found.team_id) !== scope.teamId || String(found.cluster_id) !== scope.cellId) {
      conflict(`R2 bucket name is owned by a different team or cell: ${value}`)
    }
    return { resourceId: value, name: value, created: false }
  }
  const physical = `of-${generatedId(randomUUID())}`
  await client.query(
    `insert into plane_r2_buckets (bucket_name, bucket_id, team_id, cluster_id, shared_storage)
     values ($1,$2,$3,$4,true) on conflict (bucket_name) do nothing`,
    [value, physical, scope.teamId, scope.cellId]
  )
  const selected = await client.query(
    'select team_id, cluster_id from plane_r2_buckets where bucket_name=$1',
    [value]
  )
  const row = selected.rows[0] as Record<string, unknown> | undefined
  if (!row) {
    conflict(`R2 bucket could not be prepared: ${value}`)
  }
  if (String(row.team_id) !== scope.teamId || String(row.cluster_id) !== scope.cellId) {
    // A concurrent creation by another team/cell won the global name race.
    conflict(`R2 bucket name is owned by a different team or cell: ${value}`)
  }
  return { resourceId: value, name: value, created: true }
}

interface BindingOut {
  record: Record<string, unknown>
  name: string
}

interface TranslationContext {
  client: PoolClient
  scope: Scope
  resolution: ResourceResolution
  preview: boolean
  memoized: {
    kv: (value: string) => Promise<ResolutionOutcome>
    r2: (value: string) => Promise<ResolutionOutcome>
    d1: (value: string) => Promise<ResolutionOutcome>
    queue: (value: string) => Promise<ResolutionOutcome>
  }
}

function stringTarget(value: unknown, label: string): string {
  if (typeof value !== 'string') invalid(`${label} must be a string`)
  return value
}

async function translateKvFamily(
  ctx: TranslationContext,
  entries: [string, unknown][],
  push: (binding: BindingOut) => void
): Promise<void> {
  for (const [rawName, target] of entries) {
    const name = bindingName(rawName, 'bindings.kv binding name')
    const value = stringTarget(target, `bindings.kv.${name}`)
    const resolved = await ctx.memoized.kv(value)
    ctx.resolution.track('KV', resolved)
    push({ name, record: { name, type: 'KV', resourceId: resolved.resourceId } })
  }
}

async function translateR2Family(
  ctx: TranslationContext,
  entries: [string, unknown][],
  push: (binding: BindingOut) => void
): Promise<void> {
  for (const [rawName, target] of entries) {
    const name = bindingName(rawName, 'bindings.r2 binding name')
    const value = stringTarget(target, `bindings.r2.${name}`)
    const resolved = await ctx.memoized.r2(value)
    ctx.resolution.track('R2', resolved)
    push({ name, record: { name, type: 'R2', resourceId: resolved.resourceId } })
  }
}

async function translateD1Family(
  ctx: TranslationContext,
  entries: [string, unknown][],
  push: (binding: BindingOut) => void
): Promise<void> {
  for (const [rawName, target] of entries) {
    const name = bindingName(rawName, 'bindings.d1 binding name')
    const value = stringTarget(target, `bindings.d1.${name}`)
    const resolved = await ctx.memoized.d1(value)
    ctx.resolution.track('D1', resolved)
    push({ name, record: { name, type: 'D1', resourceId: resolved.resourceId } })
  }
}

export interface GitQueueBindingTarget {
  name: string
  queue: string
  deliveryDelaySeconds?: number
}

/** Pure validation/projection for one `[bindings.queue]` entry. Exported so
 * contract-matrix structural tests exercise the production parser instead of
 * a copied schema; resolution side effects stay in translateQueueFamily. */
export function parseGitQueueBindingTarget(
  rawName: unknown,
  target: unknown
): GitQueueBindingTarget {
  const name = bindingName(rawName, 'bindings.queue binding name')
  if (typeof target === 'string') return { name, queue: target }
  if (!isPlainObject(target)) invalid(`bindings.queue.${name} must be a queue name or a table`)
  exactKeys(target, ['queue', 'deliveryDelaySeconds'], `bindings.queue.${name}`)
  if (typeof target.queue !== 'string' || target.queue.length === 0) {
    invalid(`bindings.queue.${name}.queue must be a non-empty string`)
  }
  const out: GitQueueBindingTarget = { name, queue: target.queue }
  const raw = target.deliveryDelaySeconds
  if (raw !== undefined && raw !== null) {
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > 86_400) {
      invalid(`bindings.queue.${name}.deliveryDelaySeconds must be an integer within 0..86400`)
    }
    out.deliveryDelaySeconds = raw
  }
  return out
}

async function translateQueueFamily(
  ctx: TranslationContext,
  entries: [string, unknown][],
  push: (binding: BindingOut) => void
): Promise<void> {
  for (const [rawName, target] of entries) {
    const parsed = parseGitQueueBindingTarget(rawName, target)
    const resolved = await ctx.memoized.queue(parsed.queue)
    ctx.resolution.track('QUEUE', resolved)
    const record: Record<string, unknown> = {
      name: parsed.name,
      type: 'QUEUE',
      resourceId: resolved.resourceId,
    }
    if (parsed.deliveryDelaySeconds !== undefined) {
      record.deliveryDelaySeconds = parsed.deliveryDelaySeconds
    }
    push({ name: parsed.name, record })
  }
}

async function workerExists(
  client: PoolClient,
  scope: Scope,
  workerName: string
): Promise<boolean> {
  const found = await client.query(
    'select 1 from plane_workers where id=$1 and team_id=$2 and cluster_id=$3',
    [`${scope.teamId}:${workerName}`, scope.teamId, scope.cellId]
  )
  return (found.rowCount ?? 0) > 0
}

async function translateServiceFamily(
  ctx: TranslationContext,
  entries: [string, unknown][],
  push: (binding: BindingOut) => void
): Promise<void> {
  for (const [rawName, target] of entries) {
    const name = bindingName(rawName, 'bindings.service binding name')
    let service: string
    let entrypoint: string | undefined
    let propsCanonical: string | undefined
    if (typeof target === 'string') {
      service = target
    } else if (isPlainObject(target)) {
      exactKeys(target, ['service', 'entrypoint', 'props'], `bindings.service.${name}`)
      if (typeof target.service !== 'string' || target.service.length === 0) {
        invalid(`bindings.service.${name}.service must be a non-empty worker name`)
      }
      service = target.service
      if (target.entrypoint !== undefined && target.entrypoint !== null) {
        if (typeof target.entrypoint !== 'string') {
          invalid(`bindings.service.${name}.entrypoint must be a string`)
        }
        entrypoint = target.entrypoint
      }
      if (target.props !== undefined) {
        // The artifact verifier rejects an explicit null/non-object props
        // (it is not a JSON object); mirror that exactness instead of
        // treating null as absent.
        if (!isPlainObject(target.props)) {
          invalid(`bindings.service.${name}.props must be a JSON object`)
        }
        const canonical = canonicalJson(target.props)
        if (Buffer.byteLength(canonical, 'utf8') > 8 * 1024) {
          invalid(`bindings.service.${name}.props exceeds 8192 bytes`)
        }
        propsCanonical = canonical
      }
    } else {
      invalid(`bindings.service.${name} must be a worker name or a table`)
    }
    if (!PLANE_WORKER_NAME.test(service)) {
      invalid(`bindings.service.${name} target is not a valid control-plane worker name`)
    }
    if (entrypoint !== undefined && !validOfServiceEntrypoint(entrypoint)) {
      invalid(`bindings.service.${name}.entrypoint is invalid`)
    }
    if (!(await workerExists(ctx.client, ctx.scope, service))) {
      notFound(`service binding ${name} target worker does not exist in this team/cell: ${service}`)
    }
    const record: Record<string, unknown> = {
      name,
      type: 'SERVICE',
      resourceId: `${ctx.scope.teamId}:${service}`,
    }
    if (entrypoint !== undefined) record.entrypoint = entrypoint
    if (propsCanonical !== undefined) record.props = propsCanonical
    push({ name, record })
  }
}

async function translateSecretsStoreFamily(
  ctx: TranslationContext,
  entries: [string, unknown][],
  push: (binding: BindingOut) => void
): Promise<void> {
  for (const [rawName, target] of entries) {
    const name = bindingName(rawName, 'bindings.secretsStore binding name')
    if (!isPlainObject(target)) {
      invalid(`bindings.secretsStore.${name} must be a {storeId, secretName} object`)
    }
    exactKeys(target, ['storeId', 'secretName'], `bindings.secretsStore.${name}`)
    const storeId = target.storeId
    const secretName = target.secretName
    if (
      typeof storeId !== 'string' ||
      typeof secretName !== 'string' ||
      !SECRETS_STORE_IDENTIFIER.test(storeId) ||
      !SECRETS_STORE_IDENTIFIER.test(secretName) ||
      `secrets-store:${storeId}:${secretName}`.length > 256
    ) {
      invalid(`bindings.secretsStore.${name} has invalid store/secret coordinates`)
    }
    // Secret values can never cross this API, so the pair must already be
    // declared for the team. There is no creation path here by design.
    const found = await ctx.client.query(
      'select 1 from plane_secrets_store where team_id=$1 and store_id=$2 and secret_name=$3',
      [ctx.scope.teamId, storeId, secretName]
    )
    if ((found.rowCount ?? 0) === 0) {
      notFound(
        `secrets-store secret is not declared for this team: ${storeId}:${secretName} (binding ${name})`
      )
    }
    push({
      name,
      record: {
        name,
        type: 'SECRETS_STORE',
        resourceId: `${storeId}:${secretName}`,
        storeId,
        secretName,
      },
    })
  }
}

async function translateMtlsCertificatesFamily(
  ctx: TranslationContext,
  entries: [string, unknown][],
  push: (binding: BindingOut) => void
): Promise<void> {
  for (const [rawName, target] of entries) {
    const name = bindingName(rawName, 'bindings.mtlsCertificates binding name')
    const certificateId = stringTarget(target, `bindings.mtlsCertificates.${name}`)
    if (!RESOURCE_ID_SHAPE.test(certificateId)) {
      invalid(`bindings.mtlsCertificates.${name} must be a 26-character certificate id`)
    }
    // Certificates are team-scoped credential material: like secrets-store
    // coordinates they must already exist, and there is no creation path
    // here by design — private keys can never cross this API.
    const found = await ctx.client.query(
      'select 1 from plane_mtls_certificates where team_id=$1 and certificate_id=$2',
      [ctx.scope.teamId, certificateId]
    )
    if ((found.rowCount ?? 0) === 0) {
      notFound(`mTLS certificate is not declared for this team: ${certificateId} (binding ${name})`)
    }
    push({
      name,
      record: { name, type: 'MTLS_CERTIFICATE', resourceId: certificateId },
    })
  }
}

function translateSendEmailFamily(
  entries: [string, unknown][],
  push: (binding: BindingOut) => void
): void {
  for (const [rawName, target] of entries) {
    const name = bindingName(rawName, 'bindings.sendEmail binding name')
    if (!isPlainObject(target)) invalid(`bindings.sendEmail.${name} must be a config object`)
    exactKeys(
      target,
      ['destinationAddress', 'allowedDestinationAddresses', 'allowedSenderAddresses'],
      `bindings.sendEmail.${name}`
    )
    let destination: string | undefined
    if (target.destinationAddress !== undefined && target.destinationAddress !== null) {
      if (typeof target.destinationAddress !== 'string') {
        invalid(`bindings.sendEmail.${name}.destinationAddress must be a string`)
      }
      destination = target.destinationAddress
    }
    const list = (key: 'allowedDestinationAddresses' | 'allowedSenderAddresses'): string[] => {
      const value = target[key]
      if (value === undefined || value === null) return []
      if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
        invalid(`bindings.sendEmail.${name}.${key} must be an array of strings`)
      }
      return value as string[]
    }
    const allowedDestinations = list('allowedDestinationAddresses')
    const allowedSenders = list('allowedSenderAddresses')
    if (destination !== undefined && allowedDestinations.length > 0) {
      invalid(
        `bindings.sendEmail.${name} cannot set both destinationAddress and allowedDestinationAddresses`
      )
    }
    for (const address of [destination, ...allowedDestinations, ...allowedSenders]) {
      if (address !== undefined && !validOfEmailAddress(address)) {
        invalid(`bindings.sendEmail.${name} has an invalid email address`)
      }
    }
    const record: Record<string, unknown> = { name, type: 'SEND_EMAIL', resourceId: name }
    if (destination !== undefined) record.destinationAddress = destination
    if (allowedDestinations.length > 0) record.allowedDestinationAddresses = allowedDestinations
    if (allowedSenders.length > 0) record.allowedSenderAddresses = allowedSenders
    push({ name, record })
  }
}

function translateRatelimitFamily(
  entries: [string, unknown][],
  push: (binding: BindingOut) => void
): void {
  for (const [rawName, target] of entries) {
    const name = bindingName(rawName, 'bindings.ratelimit binding name')
    if (!isPlainObject(target)) invalid(`bindings.ratelimit.${name} must be a config object`)
    exactKeys(target, ['namespaceId', 'limit', 'period'], `bindings.ratelimit.${name}`)
    const namespaceId = target.namespaceId
    if (
      typeof namespaceId !== 'string' ||
      namespaceId.length === 0 ||
      namespaceId.length > 32 ||
      !/^[0-9]+$/.test(namespaceId)
    ) {
      invalid(`bindings.ratelimit.${name}.namespaceId must be 1..32 decimal digits`)
    }
    const limit = target.limit
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 1_000_000) {
      invalid(`bindings.ratelimit.${name}.limit must be an integer within 1..1000000`)
    }
    const period = target.period
    if (period !== 10 && period !== 60) {
      invalid(`bindings.ratelimit.${name}.period must be 10 or 60`)
    }
    push({
      name,
      record: {
        name,
        type: 'RATELIMIT',
        resourceId: `${namespaceId}:${limit}:${period}`,
      },
    })
  }
}

function translateAnalyticsFamily(
  entries: [string, unknown][],
  push: (binding: BindingOut) => void
): void {
  for (const [rawName, target] of entries) {
    const name = bindingName(rawName, 'bindings.analyticsEngine binding name')
    const dataset = stringTarget(target, `bindings.analyticsEngine.${name}`)
    if (!/^[A-Za-z0-9_]{1,256}$/.test(dataset)) {
      invalid(`bindings.analyticsEngine.${name} dataset must match [A-Za-z0-9_]{1,256}`)
    }
    push({ name, record: { name, type: 'ANALYTICS_ENGINE', resourceId: dataset } })
  }
}

function translateFlagshipFamily(
  entries: [string, unknown][],
  push: (binding: BindingOut) => void
): void {
  for (const [rawName, target] of entries) {
    const name = bindingName(rawName, 'bindings.flagship binding name')
    const appId = stringTarget(target, `bindings.flagship.${name}`)
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(appId)) {
      invalid(`bindings.flagship.${name} must be a Flagship app id`)
    }
    push({ name, record: { name, type: 'FLAGSHIP', resourceId: appId } })
  }
}

function translateCapabilityArray(
  value: unknown,
  key: string,
  type: string,
  resourceIdValue: string,
  push: (binding: BindingOut) => void
): void {
  if (value === undefined || value === null) return
  if (!Array.isArray(value)) invalid(`bindings.${key} must be an array of binding names`)
  for (const [index, row] of value.entries()) {
    if (typeof row !== 'string') invalid(`bindings.${key}[${index}] must be a binding-name string`)
    const name = bindingName(row, `bindings.${key}[${index}]`)
    push({ name, record: { name, type, resourceId: resourceIdValue } })
  }
}

/**
 * Logical `[bindings]` families the control plane cannot resolve. Kept in
 * sync with the CLI's untranslated set: accepting them would silently drop
 * runtime behavior, so a non-empty object fails closed.
 */
const UNSUPPORTED_FAMILIES: Record<string, string> = {
  k2: 'K2 streams',
  pg: 'PostgreSQL bindings',
  hyperdrive: 'Hyperdrive bindings',
  assets: 'asset bindings',
  vectorize: 'Vectorize bindings',
}

const KNOWN_FAMILIES = new Set([
  'kv',
  'r2',
  'd1',
  'queue',
  'service',
  'sendEmail',
  'ratelimit',
  'analyticsEngine',
  'workerLoaders',
  'unsafeEvals',
  'images',
  'browser',
  'ai',
  'versionMetadata',
  'secretsStore',
  'mtlsCertificates',
  'flagship',
  ...Object.keys(UNSUPPORTED_FAMILIES),
])

async function translateBindings(
  ctx: TranslationContext,
  bindings: Record<string, unknown>,
  extras: {
    durableObjectBindings: DurableObjectBindingInput[]
    durableObjectDeclarations: DurableObjectClassDeclaration[]
  } = { durableObjectBindings: [], durableObjectDeclarations: [] }
): Promise<BindingOut[]> {
  for (const key of Object.keys(bindings)) {
    if (!KNOWN_FAMILIES.has(key)) invalid(`bindings has unknown field '${key}'`)
  }
  for (const [key, label] of Object.entries(UNSUPPORTED_FAMILIES)) {
    const value = bindings[key]
    if (value !== undefined && value !== null && !isPlainObject(value)) {
      invalid(`bindings.${key} must be an object`)
    }
    if (isPlainObject(value) && Object.keys(value).length > 0) {
      invalid(
        `control-plane deploy does not translate ${label} yet; refusing to drop them silently`
      )
    }
  }
  const versionMetadataValue = bindings.versionMetadata
  if (versionMetadataValue !== undefined && versionMetadataValue !== null) {
    // Carried on the version body itself rather than as a resource binding;
    // validate the shape here so a malformed artifact fails at one boundary.
    if (typeof versionMetadataValue !== 'string' || !BINDING_NAME.test(versionMetadataValue)) {
      invalid('bindings.versionMetadata must be a binding-name string')
    }
  }

  const out: BindingOut[] = []
  const names = new Set<string>()
  const push = (binding: BindingOut): void => {
    if (names.has(binding.name)) {
      invalid(`binding name '${binding.name}' is declared more than once`)
    }
    names.add(binding.name)
    out.push(binding)
  }

  // Count logical binding entries before any lookup or creation. Every
  // object-family entry and capability-array item either produces exactly
  // one output binding or rejects the request, so a total beyond the cap
  // can never be accepted — enforcing it up front keeps an oversized
  // manifest from costing a database round trip (or a resource creation)
  // per entry inside the job-row lock before the same rejection.
  let logicalEntries = 0
  for (const key of [
    'kv',
    'r2',
    'd1',
    'queue',
    'service',
    'secretsStore',
    'mtlsCertificates',
    'sendEmail',
    'ratelimit',
    'flagship',
    'analyticsEngine',
  ] as const) {
    const value = bindings[key]
    if (isPlainObject(value)) logicalEntries += Object.keys(value).length
  }
  for (const key of ['workerLoaders', 'unsafeEvals', 'images', 'browser', 'ai'] as const) {
    const value = bindings[key]
    if (Array.isArray(value)) logicalEntries += value.length
  }
  logicalEntries += extras.durableObjectBindings.length
  if (logicalEntries > MAX_RESOURCE_BINDINGS) {
    invalid(`control-plane deploy accepts at most ${MAX_RESOURCE_BINDINGS} resource bindings`)
  }

  await translateKvFamily(ctx, objectEntries(bindings.kv, 'bindings.kv'), push)
  await translateR2Family(ctx, objectEntries(bindings.r2, 'bindings.r2'), push)
  await translateD1Family(ctx, objectEntries(bindings.d1, 'bindings.d1'), push)
  await translateQueueFamily(ctx, objectEntries(bindings.queue, 'bindings.queue'), push)
  await translateServiceFamily(ctx, objectEntries(bindings.service, 'bindings.service'), push)
  await translateSecretsStoreFamily(
    ctx,
    objectEntries(bindings.secretsStore, 'bindings.secretsStore'),
    push
  )
  await translateMtlsCertificatesFamily(
    ctx,
    objectEntries(bindings.mtlsCertificates, 'bindings.mtlsCertificates'),
    push
  )
  translateSendEmailFamily(objectEntries(bindings.sendEmail, 'bindings.sendEmail'), push)
  translateRatelimitFamily(objectEntries(bindings.ratelimit, 'bindings.ratelimit'), push)
  translateAnalyticsFamily(
    objectEntries(bindings.analyticsEngine, 'bindings.analyticsEngine'),
    push
  )
  translateFlagshipFamily(objectEntries(bindings.flagship, 'bindings.flagship'), push)
  translateCapabilityArray(bindings.workerLoaders, 'workerLoaders', 'WORKER_LOADER', 'loader', push)
  translateCapabilityArray(bindings.unsafeEvals, 'unsafeEvals', 'UNSAFE_EVAL', 'unsafe-eval', push)
  translateCapabilityArray(bindings.images, 'images', 'IMAGES', 'images', push)
  translateCapabilityArray(bindings.browser, 'browser', 'BROWSER', 'browser', push)
  translateCapabilityArray(bindings.ai, 'ai', 'AI', 'ai', push)
  for (const binding of await translateDurableObjectBindings(
    ctx.client,
    ctx.scope,
    extras.durableObjectBindings,
    extras.durableObjectDeclarations,
    ctx.preview
  )) {
    push(binding)
  }

  // Backstop: unreachable while every entry yields exactly one binding,
  // but stays as the exactness guarantee should a family ever fan out.
  if (out.length > MAX_RESOURCE_BINDINGS) {
    invalid(`control-plane deploy accepts at most ${MAX_RESOURCE_BINDINGS} resource bindings`)
  }
  out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return out
}

function consumerU64(
  object: Record<string, unknown>,
  key: string,
  index: number,
  min: number,
  max: number
): number | undefined {
  const value = object[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    invalid(`queueConsumers[${index}].${key} must be an integer within ${min}..${max}`)
  }
  if (key === 'maxBatchTimeoutMs' && value % 1000 !== 0) {
    invalid(`queueConsumers[${index}].maxBatchTimeoutMs must be whole seconds`)
  }
  return value
}

async function translateQueueConsumers(
  ctx: TranslationContext,
  rows: unknown[]
): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = []
  const seen = new Set<string>()
  for (const [index, row] of rows.entries()) {
    if (!isPlainObject(row)) invalid(`queueConsumers[${index}] must be an object`)
    exactKeys(
      row,
      [
        'queue',
        'deadLetterQueue',
        'maxBatchSize',
        'maxBatchTimeoutMs',
        'maxRetries',
        'retryDelaySeconds',
        'maxConcurrency',
      ],
      `queueConsumers[${index}]`
    )
    if (typeof row.queue !== 'string' || row.queue.length === 0) {
      invalid(`queueConsumers[${index}].queue must be a non-empty string`)
    }
    const queue = await ctx.memoized.queue(row.queue)
    ctx.resolution.track('QUEUE', queue)
    if (seen.has(queue.resourceId)) {
      invalid(`queueConsumers[${index}] duplicates queue '${queue.name}'`)
    }
    seen.add(queue.resourceId)
    let deadLetterQueueId: string | undefined
    if (row.deadLetterQueue !== undefined && row.deadLetterQueue !== null) {
      if (typeof row.deadLetterQueue !== 'string' || row.deadLetterQueue.length === 0) {
        invalid(`queueConsumers[${index}].deadLetterQueue must be a non-empty string`)
      }
      const dead = await ctx.memoized.queue(row.deadLetterQueue)
      ctx.resolution.track('QUEUE', dead)
      if (dead.resourceId === queue.resourceId) {
        invalid(`queueConsumers[${index}] deadLetterQueue must differ from queue`)
      }
      deadLetterQueueId = dead.resourceId
    }
    const translated: Record<string, unknown> = {
      queueId: queue.resourceId,
      queueName: queue.name,
    }
    if (deadLetterQueueId !== undefined) translated.deadLetterQueueId = deadLetterQueueId
    const maxBatchSize = consumerU64(row, 'maxBatchSize', index, 1, 100)
    if (maxBatchSize !== undefined) translated.maxBatchSize = maxBatchSize
    const maxBatchTimeoutMs = consumerU64(row, 'maxBatchTimeoutMs', index, 0, 60_000)
    if (maxBatchTimeoutMs !== undefined) translated.maxBatchTimeoutMs = maxBatchTimeoutMs
    const maxRetries = consumerU64(row, 'maxRetries', index, 0, 100)
    if (maxRetries !== undefined) translated.maxRetries = maxRetries
    const retryDelaySeconds = consumerU64(row, 'retryDelaySeconds', index, 0, 86_400)
    if (retryDelaySeconds !== undefined) translated.retryDelaySeconds = retryDelaySeconds
    const maxConcurrency = consumerU64(row, 'maxConcurrency', index, 1, 1000)
    if (maxConcurrency !== undefined) translated.maxConcurrency = maxConcurrency
    out.push(translated)
  }
  return out
}

async function translateTailConsumers(
  ctx: TranslationContext,
  rows: unknown[],
  label: string,
  seen: Set<string>
): Promise<string[]> {
  const out: string[] = []
  for (const [index, row] of rows.entries()) {
    if (!isPlainObject(row)) invalid(`${label}[${index}] must be an object`)
    exactKeys(row, ['service'], `${label}[${index}]`)
    if (typeof row.service !== 'string' || row.service.length === 0) {
      invalid(`${label}[${index}].service must be a worker name`)
    }
    const service = row.service
    if (!PLANE_WORKER_NAME.test(service)) {
      invalid(`${label}[${index}].service is not a valid control-plane worker name`)
    }
    if (service === ctx.scope.workerName) {
      invalid(`${label}[${index}] cannot target the deploying worker itself`)
    }
    const id = `${ctx.scope.teamId}:${service}`
    // Tail targets must be serving workers of the same team/cell — same rule
    // as createVersion, enforced early so a typo fails before activation.
    const found = await ctx.client.query(
      `select 1 from plane_workers
        where id=$1 and team_id=$2 and cluster_id=$3
          and runtime='OF' and status='ACTIVE' and active_version_id is not null`,
      [id, ctx.scope.teamId, ctx.scope.cellId]
    )
    if ((found.rowCount ?? 0) === 0) {
      notFound(
        `${label}[${index}] target worker is not an active deployed worker in this team/cell: ${service}`
      )
    }
    if (seen.has(id)) {
      invalid(`${label}[${index}] duplicates target worker '${service}'`)
    }
    seen.add(id)
    out.push(id)
  }
  return out
}

/**
 * Scoped trusted-runner resource resolution endpoint. Registered under the
 * `/api/internal/git-deploy/*` middleware in admin/gitDeployments.ts.
 */
export function registerGitDeploymentResources(app: Hono, deps: AdminDeps): void {
  const resolveStatuses: readonly GitDeploymentStatus[] = ['UPLOADING', 'DEPLOYING']

  app.post('/api/internal/git-deploy/jobs/:jobId/resources/resolve', async (c) => {
    const jobId = parse(resourceId, c.req.param('jobId'))
    const body = parse(resolveBody, await readJson(c, 1024 * 1024))

    const client = await deps.pool.connect()
    try {
      await client.query('begin')
      const row = await lockGitDeploymentForArtifactAccess(client, jobId, body.runnerId, {
        statuses: resolveStatuses,
        action: 'resolve resources for',
        rejectCancelRequested: true,
      })
      const scope: Scope = {
        cellId: String(row.cell_id),
        teamId: String(row.team_id),
        workerId: String(row.worker_id),
        workerName: String(row.worker_name),
      }
      // Refuse before any named resource is looked up or created on behalf
      // of a preview Worker.
      const previewPolicy = await previewForWorker(client, scope.workerId)
      assertPreviewResolveAllowed(
        previewPolicy,
        body as Parameters<typeof assertPreviewResolveAllowed>[1],
        scope.workerName
      )
      const durableObjectBindings =
        body.durableObjectBindings === undefined
          ? []
          : normalizeDurableObjectBindings(body.durableObjectBindings)
      const durableObjectDeclarations =
        body.durableObjectMigrations === undefined
          ? []
          : normalizeDurableObjectMigrations(body.durableObjectMigrations)

      const resolution = new ResourceResolution()
      const memoize = (
        kind: string,
        fn: (client: PoolClient, scope: Scope, value: string) => Promise<ResolutionOutcome>
      ): ((value: string) => Promise<ResolutionOutcome>) => {
        return (value: string) =>
          resolution.memoize(`${kind}:${value}`, () => fn(client, scope, value))
      }
      const ctx: TranslationContext = {
        client,
        scope,
        resolution,
        preview: previewPolicy !== null,
        memoized: {
          kv: memoize('kv', (cl, sc, value) => resolveNamedOrCreate(cl, sc, kvSpec(cl, sc), value)),
          r2: memoize('r2', resolveR2),
          d1: memoize('d1', (cl, sc, value) => resolveNamedOrCreate(cl, sc, d1Spec(cl, sc), value)),
          queue: memoize('queue', (cl, sc, value) =>
            resolveNamedOrCreate(cl, sc, queueSpec(cl, sc), value)
          ),
        },
      }
      const translatedBindings = await translateBindings(ctx, body.bindings, {
        durableObjectBindings,
        durableObjectDeclarations,
      })
      const queueConsumers = await translateQueueConsumers(ctx, body.queueConsumers)
      const tailSeen = new Set<string>()
      const tailConsumers = await translateTailConsumers(
        ctx,
        body.tailConsumers,
        'tailConsumers',
        tailSeen
      )
      const streamingTailConsumers = await translateTailConsumers(
        ctx,
        body.streamingTailConsumers,
        'streamingTailConsumers',
        tailSeen
      )

      // Validate optional deployment declarations with the same management
      // code paths used at deploy time, then roll their writes back inside
      // this resolution transaction. Resolution stays side-effect free for
      // declarations that only become live when the version activates.
      let normalizedWorkflows: Awaited<ReturnType<typeof applyWorkflowArchive>> = []
      let normalizedHostnames: Awaited<ReturnType<typeof applyHostnameArchive>> | null = null
      let normalizedFlagshipApps: Awaited<ReturnType<typeof applyFlagshipApps>> = []
      if (
        body.workflows !== undefined ||
        body.hostnames !== undefined ||
        body.flagshipApps !== undefined
      ) {
        await client.query('savepoint git_deploy_extras_validation')
        if (body.workflows !== undefined) {
          normalizedWorkflows = await applyWorkflowArchive(client, scope, body.workflows)
        }
        if (body.flagshipApps !== undefined) {
          normalizedFlagshipApps = await applyFlagshipApps(client, deps, scope, body.flagshipApps)
        }
        if (body.hostnames !== undefined) {
          normalizedHostnames = await applyHostnameArchive(client, deps, scope, body.hostnames)
        }
        await client.query('rollback to savepoint git_deploy_extras_validation')
        await client.query('release savepoint git_deploy_extras_validation')
      }

      // Every FLAGSHIP binding must name an app declared by this artifact or
      // already present for this team. Management version admission enforces
      // the same rule; checking here fails before upload/activation.
      const flagshipBindings = isPlainObject(body.bindings.flagship) ? body.bindings.flagship : {}
      const flagshipAppIds = new Set<string>()
      for (const appId of Object.values(flagshipBindings)) {
        if (typeof appId === 'string') flagshipAppIds.add(appId)
      }
      for (const app of normalizedFlagshipApps) flagshipAppIds.add(app.appId)
      if (flagshipAppIds.size > 0) {
        const existingApps = (
          await client.query(
            'select app_id from plane_flagship_apps where team_id=$1 and app_id=any($2::text[])',
            [scope.teamId, [...flagshipAppIds]]
          )
        ).rows as { app_id: string }[]
        const declared = new Set(existingApps.map((row) => String(row.app_id)))
        for (const app of normalizedFlagshipApps) declared.add(app.appId)
        const missing = [...flagshipAppIds].filter((appId) => !declared.has(appId))
        if (missing.length > 0) {
          notFound(`Flagship app is not declared: ${missing[0]}`)
        }
      }

      const created = resolution.createdEntries()
      const existing = resolution.existingEntries()
      if (created.length > 0) {
        await appendGitDeploymentEvent(client, jobId, {
          state: String(row.status) as GitDeploymentStatus,
          step: 'resolve-resources',
          message: `prepared ${created.length} logical resource(s) for deployment`,
          metadata: {
            created: created.slice(0, 64) as unknown as Record<string, unknown>[],
            createdTotal: created.length,
            truncated: created.length > 64,
          },
        })
      }
      // End-of-transaction lease fence: resolution may have run long enough
      // for the lease to expire underneath it. Mirror the artifact deploy
      // fence — commit the durable resource mutations only while the runner
      // still owns a live, uncanceled lease; otherwise roll everything back.
      const leaseFence = await client.query(
        `update plane_git_deployments
            set heartbeat_at=now(), updated_at=now()
          where deployment_id=$1
            and runner_id=$2
            and status in ('CLONING','BUILDING','UPLOADING','DEPLOYING','VERIFYING')
            and cancel_requested_at is null
            and lease_expires_at is not null
            and lease_expires_at > clock_timestamp()`,
        [jobId, body.runnerId]
      )
      if (leaseFence.rowCount !== 1) {
        throw new OfControlError(
          409,
          'deployment runner lease expired before resource resolution committed',
          'OF_GIT_DEPLOYMENT_LEASE_EXPIRED'
        )
      }
      await client.query('commit')

      return c.json({
        data: {
          jobId,
          bindings: translatedBindings.map((binding) => binding.record),
          queueConsumers,
          tailConsumers,
          streamingTailConsumers,
          workflows: normalizedWorkflows,
          durableObjectClasses: durableObjectDeclarations,
          hostnames: normalizedHostnames,
          flagshipApps: normalizedFlagshipApps,
          resources: { created, existing },
        },
      })
    } catch (error) {
      await client.query('rollback').catch(() => {})
      throw error
    } finally {
      client.release()
    }
  })
}
