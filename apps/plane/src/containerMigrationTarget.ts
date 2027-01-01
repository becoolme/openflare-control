/**
 * Target-cell deploy/verify executors for cross-cell standalone container
 * migration. The executors are deliberately plane-mediate-only: deployment is
 * proved by a signed target publication plus target-scoped runtime evidence;
 * payload checks use the existing fixed-template CONTAINER_EXEC channel and
 * never carry arbitrary shell commands or secret values.
 */
import { createHash } from 'node:crypto'
import type { Pool } from 'pg'
import {
  OfControlError,
  type OfCellCapabilities,
  type OfControlStore,
  type SnapshotSigningContext,
} from 'openflare-control'
import type { Row } from './storeRows.js'
import {
  CONTAINER_EXEC_OP_KIND,
  CONTAINER_EXEC_OP_SLACK_MS,
  expireContainerExecs,
  parseContainerExecDoneResult,
  validateContainerExecCommand,
  type ContainerExecCommandInput,
} from './containerExec.js'
import {
  canonicalContainerMigrationJson,
  containerMigrationInputHash,
  type ContainerMigrationJsonObject,
  type ContainerMigrationRecord,
  type ContainerMigrationStepContext,
  type ContainerMigrationStepExecutors,
  type ContainerMigrationStepResult,
} from './containerMigrationDriver.js'
import {
  migrationEnvSecretMetaFromSnapshot,
  migrationEnvSecretMetaMatchesSnapshot,
  migrationShadowEnvKeys,
  parseMigrationEnvSecretMeta,
  type ContainerMigrationEnvSecretMeta,
} from './containerMigrationShadow.js'
import type { ContainerSpec } from './containerSpec.js'
import {
  decryptEnvSnapshot,
  specWithFrozenEnv,
  type FrozenContainerEnvSnapshot,
} from './containerRollbackState.js'
import { publishCell } from './publish.js'
import type { SecretsCipher } from './secretsCipher.js'

const defaultPayloadExecTimeoutMs = 30_000

export interface ContainerMigrationTargetExecutorDeps {
  pool: Pool
  store: OfControlStore
  secrets: SecretsCipher
  signing?: SnapshotSigningContext
  execTimeoutMs?: number
}

interface FrozenVolume {
  name: string
  volumeId: string
  mountPath: string
  readOnly: boolean
}

export interface MigrationShadowEvidence {
  migration: ContainerMigrationRecord
  containerName: string
  /** Canonical placement cell at load time (source before cutover, target after). */
  containerCellId: string
  /** Canonical active deployment at load time; rollback requires it to be the frozen one. */
  activeDeploymentId: string | null
  spec: ContainerSpec
  secretMeta: ContainerMigrationEnvSecretMeta
  volumes: FrozenVolume[]
  targetCapabilities: OfCellCapabilities | null
}

export class EvidenceError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly outcome: 'conflict' | 'infrastructure' = 'conflict'
  ) {
    super(message)
    this.name = 'EvidenceError'
  }
}

async function queryRows(pool: Pool, sql: string, params: unknown[] = []): Promise<Row[]> {
  const result = await pool.query(sql, params)
  return result.rows as Row[]
}

function digestOfImage(image: unknown): string | null {
  if (typeof image !== 'string') return null
  const match = image.match(/@sha256:([0-9a-f]{64})$/)
  return match?.[1] ?? null
}

function digestOfStoredImage(value: unknown): string | null {
  if (typeof value !== 'string') return null
  if (/^[0-9a-f]{64}$/.test(value)) return value
  const match = value.match(/^sha256:([0-9a-f]{64})$/)
  return match?.[1] ?? null
}

function sortedNames(entries: readonly { name: string }[]): string[] {
  return entries.map((entry) => entry.name).sort()
}

function sameEnvVars(
  specEnv: readonly { name: string; value: string }[],
  snapshotVars: readonly { name: string; value: string }[]
): boolean {
  if (specEnv.length !== snapshotVars.length) return false
  const snapshotByName = new Map(snapshotVars.map((entry) => [entry.name, entry.value]))
  if (
    snapshotByName.size !== snapshotVars.length ||
    new Set(specEnv.map((entry) => entry.name)).size !== specEnv.length
  )
    return false
  return specEnv.every((entry) => snapshotByName.get(entry.name) === entry.value)
}

export async function loadFrozenEvidence(
  deps: ContainerMigrationTargetExecutorDeps,
  migration: ContainerMigrationRecord,
  options: { allowTargetPlacement?: boolean; requireTarget?: boolean } = {}
): Promise<MigrationShadowEvidence> {
  const [row] = await queryRows(
    deps.pool,
    `select c.name, c.cluster_id, c.status as container_status, c.deleted_at,
            c.active_deployment_id,
            d.spec, d.status as deployment_status, d.freeze_state, d.image_digest, d.env_snapshot_id,
            snap.ciphertext, mig.env_secret_meta,
            target.status as target_status, target.capabilities as target_capabilities
       from plane_container_migrations mig
       join plane_containers c on c.container_id=mig.container_id
       left join plane_container_deployments d
         on d.deployment_id=mig.deployment_id and d.container_id=mig.container_id
       left join plane_container_env_snapshots snap on snap.snapshot_id=mig.env_snapshot_id
       left join plane_cells target on target.cluster_id=mig.target_cell_id
      where mig.migration_id=$1`,
    [migration.migrationId]
  )
  if (!row) throw new EvidenceError('MIGRATION_NOT_FOUND', 'migration row is missing')
  // A migration stops the source during quiescing and keeps it stopped until
  // cutover or rollback, so stopped is a valid status for every later target
  // step. Planning refuses a manually stopped container, so STOPPED here can
  // only be the migration's own quiesced source.
  const containerStatus = String(row.container_status ?? 'ACTIVE')
  if (row.deleted_at != null || !['ACTIVE', 'STOPPED'].includes(containerStatus))
    throw new EvidenceError(
      'MIGRATION_CONTAINER_INACTIVE',
      'the migrated container is deleted or inactive'
    )
  // Before cutover the canonical row must still name the source cell. The
  // cutover executor opts into also accepting the target cell so a crash
  // after the placement transaction commits resumes instead of conflicting.
  const placementCellId = String(row.cluster_id)
  if (
    placementCellId !== migration.sourceCellId &&
    !(options.allowTargetPlacement === true && placementCellId === migration.targetCellId)
  )
    throw new EvidenceError(
      'MIGRATION_PLACEMENT_CHANGED',
      'canonical placement changed before cutover'
    )
  const requireTarget = options.requireTarget !== false
  if (requireTarget && row.target_status == null)
    throw new EvidenceError('MIGRATION_TARGET_MISSING', 'target cell is missing', 'infrastructure')
  if (requireTarget && String(row.target_status ?? 'ACTIVE') !== 'ACTIVE')
    throw new EvidenceError(
      'MIGRATION_TARGET_INACTIVE',
      `target cell is ${String(row.target_status)}`,
      'infrastructure'
    )
  if (row.spec == null)
    throw new EvidenceError(
      'MIGRATION_FROZEN_DEPLOYMENT_MISSING',
      'the frozen deployment row or resolved spec is missing'
    )
  if (!['ACTIVE', 'SUPERSEDED'].includes(String(row.deployment_status ?? 'ACTIVE')))
    throw new EvidenceError(
      'MIGRATION_FROZEN_DEPLOYMENT_INACTIVE',
      `the frozen deployment is ${String(row.deployment_status)}`
    )
  if (String(row.freeze_state) !== 'frozen')
    throw new EvidenceError(
      'MIGRATION_DEPLOYMENT_NOT_FROZEN',
      'the deployment is not marked frozen'
    )
  if (
    migration.envSnapshotId === null ||
    row.env_snapshot_id == null ||
    String(row.env_snapshot_id) !== migration.envSnapshotId ||
    typeof row.ciphertext !== 'string'
  )
    throw new EvidenceError(
      'MIGRATION_ENV_SNAPSHOT_MISSING',
      'the sealed frozen environment snapshot is missing or does not match the migration'
    )
  let snapshot: FrozenContainerEnvSnapshot
  try {
    snapshot = decryptEnvSnapshot(deps.secrets, row.ciphertext, String(row.env_snapshot_id))
  } catch {
    throw new EvidenceError(
      'MIGRATION_ENV_SNAPSHOT_INVALID',
      'the sealed frozen environment snapshot cannot be decrypted or parsed'
    )
  }
  const storedSpec = row.spec as ContainerSpec
  if (!sameEnvVars(storedSpec.env, snapshot.vars))
    throw new EvidenceError(
      'MIGRATION_ENV_SNAPSHOT_MISMATCH',
      'the frozen deployment spec environment does not match the sealed snapshot'
    )
  const spec = specWithFrozenEnv(storedSpec, snapshot)
  const specSha256 = containerMigrationInputHash(spec as unknown as ContainerMigrationJsonObject)
  if (specSha256 !== migration.specSha256)
    throw new EvidenceError(
      'MIGRATION_SPEC_DIGEST_MISMATCH',
      'the frozen deployment spec no longer matches the migration digest'
    )
  if (digestOfImage(spec.image) !== migration.imageDigest)
    throw new EvidenceError(
      'MIGRATION_IMAGE_DIGEST_MISMATCH',
      'the frozen deployment image does not match the migration digest'
    )
  const storedDigest = digestOfStoredImage(row.image_digest)
  if (storedDigest !== null && storedDigest !== migration.imageDigest)
    throw new EvidenceError(
      'MIGRATION_IMAGE_DIGEST_MISMATCH',
      'the stored deployment image digest does not match the migration digest'
    )
  let secretMeta = parseMigrationEnvSecretMeta(row.env_secret_meta)
  if (!secretMeta && row.env_secret_meta == null) {
    // Migrations planned before this column existed still carry the sealed
    // snapshot. Derive only key/file metadata from it once; plaintext values
    // remain confined to the render-input path.
    secretMeta = migrationEnvSecretMetaFromSnapshot(snapshot)
    await deps.pool.query(
      `update plane_container_migrations set env_secret_meta=$2::jsonb
        where migration_id=$1 and env_secret_meta is null`,
      [migration.migrationId, JSON.stringify(secretMeta)]
    )
  }
  if (!secretMeta || !migrationEnvSecretMetaMatchesSnapshot(secretMeta, snapshot))
    throw new EvidenceError(
      'MIGRATION_ENV_METADATA_MISMATCH',
      'the migration environment key metadata does not match the sealed snapshot'
    )
  if (JSON.stringify(sortedNames(secretMeta.vars)) !== JSON.stringify(sortedNames(spec.env)))
    throw new EvidenceError(
      'MIGRATION_ENV_METADATA_MISMATCH',
      'the migration environment variable metadata does not match the frozen spec'
    )

  const volumeRows = await queryRows(
    deps.pool,
    `select volume_id, name from plane_container_volumes
      where container_id=$1 and deleted_at is null order by name`,
    [migration.containerId]
  )
  const volumeIdByName = new Map(
    volumeRows.map((volume) => [String(volume.name), String(volume.volume_id)])
  )
  const volumes: FrozenVolume[] = []
  for (const volume of spec.volumes) {
    const volumeId = volumeIdByName.get(volume.name)
    if (!volumeId)
      throw new EvidenceError(
        'MIGRATION_VOLUME_MISSING',
        `the frozen volume ${volume.name} has no live volume identity`
      )
    volumes.push({
      name: volume.name,
      volumeId,
      mountPath: volume.mountPath,
      readOnly: volume.readOnly,
    })
  }
  return {
    migration,
    containerName: String(row.name),
    containerCellId: placementCellId,
    activeDeploymentId: row.active_deployment_id == null ? null : String(row.active_deployment_id),
    spec,
    secretMeta,
    volumes,
    targetCapabilities: (row.target_capabilities as OfCellCapabilities | null) ?? null,
  }
}

export function evidenceFailure(error: unknown): ContainerMigrationStepResult | null {
  if (!(error instanceof EvidenceError)) return null
  if (error.outcome === 'infrastructure') {
    return {
      status: 'FAILED',
      error: { code: error.code, message: error.message, retryable: true },
    }
  }
  return {
    status: 'CONFLICT',
    error: { code: error.code, message: error.message },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function arrayValue(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : []
}

function strictArrayValue(value: unknown): Record<string, unknown>[] | null {
  if (!Array.isArray(value) || value.some((entry) => !isRecord(entry))) return null
  return value as Record<string, unknown>[]
}

export function migrationShadowContainerInEnvelope(
  envelope: unknown,
  containerId: string,
  tenantId: string
): Record<string, unknown> | null {
  if (!isRecord(envelope) || !isRecord(envelope.payload)) return null
  let found: Record<string, unknown> | null = null
  for (const tenant of arrayValue(envelope.payload.tenants)) {
    if (tenant.tenantId !== tenantId) continue
    for (const container of arrayValue(tenant.standaloneContainers)) {
      if (container.containerId !== containerId) continue
      if (found) return null
      found = container
    }
  }
  return found
}

function canonical(value: unknown): string {
  return canonicalContainerMigrationJson(value ?? null)
}

function sameJson(left: unknown, right: unknown): boolean {
  return canonical(left) === canonical(right)
}

/** Return null when the signed desired container exactly carries the frozen
 * migration shadow, otherwise a bounded machine-readable mismatch reason.
 * Secret values are never compared here: the signed document must contain
 * references only. */
export function validateMigrationShadowContainer(
  container: Record<string, unknown> | null,
  evidence: Pick<
    MigrationShadowEvidence,
    'migration' | 'containerName' | 'spec' | 'secretMeta' | 'volumes' | 'targetCapabilities'
  >
): string | null {
  if (!container) return 'container-missing'
  const { migration, containerName, spec, secretMeta, volumes } = evidence
  const allowedKeys = new Set([
    'containerId',
    'name',
    'networkId',
    'deploymentId',
    'image',
    'imageCredentialRef',
    'command',
    'args',
    'env',
    'ports',
    'routes',
    'publicTcp',
    'instance',
    'replicas',
    'healthCheck',
    'volumes',
    'restartPolicy',
    'stopTimeoutSecs',
    'readonlyRootfs',
  ])
  if (Object.keys(container).some((key) => !allowedKeys.has(key))) return 'unknown-field'
  if (container.containerId !== migration.containerId) return 'container-id'
  if (container.name !== containerName) return 'name'
  if (container.networkId !== migration.environmentId) return 'network-id'
  if (container.deploymentId !== migration.deploymentId) return 'deployment-id'
  if (container.image !== spec.image) return 'image'
  if (container.replicas !== spec.replicas) return 'replicas'
  if (!sameJson(container.ports, spec.ports)) return 'ports'
  if (!sameJson(container.instance, spec.instance)) return 'instance'
  if (!sameJson(container.healthCheck ?? null, spec.healthCheck ?? null)) return 'health-check'
  if (container.restartPolicy !== spec.restartPolicy) return 'restart-policy'
  const expectedStopTimeout =
    spec.stopTimeoutSecs !== undefined && evidence.targetCapabilities?.containerStopTimeout === true
      ? spec.stopTimeoutSecs
      : null
  if (!sameJson(container.stopTimeoutSecs ?? null, expectedStopTimeout)) return 'stop-timeout'
  if ((spec.readonlyRootfs === true) !== (container.readonlyRootfs === true))
    return 'readonly-rootfs'
  if (spec.readonlyRootfs !== true && container.readonlyRootfs !== undefined)
    return 'readonly-rootfs'
  if ((container.imageCredentialRef ?? null) !== (spec.imageCredentialRef ?? null))
    return 'image-credential-ref'
  if (!sameJson(container.command ?? null, spec.command?.length ? spec.command : null))
    return 'command'
  if (!sameJson(container.args ?? null, spec.args?.length ? spec.args : null)) return 'args'

  const envEntries = strictArrayValue(container.env)
  if (container.env !== undefined && envEntries === null) return 'env-keys'
  const actualEnv = envEntries ?? []
  const expectedEnv = [
    ...spec.env.map((entry) => ({ kind: 'var' as const, ...entry })),
    ...secretMeta.secrets.map((entry) => ({ kind: 'secret' as const, ...entry })),
  ].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  if (actualEnv.length !== expectedEnv.length) return 'env-keys'
  for (const [index, expected] of expectedEnv.entries()) {
    const actual = actualEnv[index]!
    if (actual.name !== expected.name) return 'env-keys'
    if (expected.kind === 'var') {
      if (
        Object.keys(actual).some((key) => !['name', 'value'].includes(key)) ||
        actual.value !== expected.value
      )
        return 'env-value'
    } else {
      const secretKeys = expected.asFile ? ['name', 'secretRef', 'asFile'] : ['name', 'secretRef']
      if (Object.keys(actual).some((key) => !secretKeys.includes(key))) return 'env-ref'
      if (actual.secretRef !== `ctrsec:${migration.containerId}:${expected.name}`) return 'env-ref'
      if ((actual.asFile === true) !== expected.asFile) return 'env-file-mode'
    }
  }

  const volumeEntries = strictArrayValue(container.volumes)
  if (container.volumes !== undefined && volumeEntries === null) return 'volumes'
  const actualVolumes = volumeEntries ?? []
  const expectedVolumes = volumes
    .map((volume) => ({
      volumeId: volume.volumeId,
      mountPath: volume.mountPath,
      readOnly: volume.readOnly,
    }))
    .sort((a, b) => (a.volumeId < b.volumeId ? -1 : a.volumeId > b.volumeId ? 1 : 0))
  if (!sameJson(actualVolumes, expectedVolumes)) return 'volumes'

  if (container.routes !== undefined) {
    if (!Array.isArray(container.routes) || container.routes.length !== 0) return 'routes'
  }
  if (container.publicTcp !== undefined) {
    if (!Array.isArray(container.publicTcp) || container.publicTcp.length !== 0) return 'public-tcp'
  }
  return null
}

export interface PublicationRow {
  revision: number
  payloadDigest: string
  ackStatus: string
  cause: string
  envelope: Record<string, unknown>
}

function mapPublication(row: Row): PublicationRow {
  return {
    revision: Number(row.revision),
    payloadDigest: String(row.payload_digest),
    ackStatus: String(row.ack_status),
    cause: String(row.cause),
    envelope: row.envelope as Record<string, unknown>,
  }
}

export async function latestPublication(
  pool: Pool,
  cellId: string,
  statuses: readonly string[] | null = null
): Promise<PublicationRow | null> {
  const [row] = await queryRows(
    pool,
    `select revision, payload_digest, ack_status, cause, envelope
       from plane_publications
      where cell_id=$1 and ($2::text[] is null or ack_status = any($2::text[]))
      order by revision desc limit 1`,
    [cellId, statuses]
  )
  return row ? mapPublication(row) : null
}

export async function publicationByRevision(
  pool: Pool,
  cellId: string,
  revision: number
): Promise<PublicationRow | null> {
  const [row] = await queryRows(
    pool,
    `select revision, payload_digest, ack_status, cause, envelope
       from plane_publications where cell_id=$1 and revision=$2`,
    [cellId, revision]
  )
  return row ? mapPublication(row) : null
}

/** Newest publication minted under one exact cause (one driver attempt). */
export async function publicationByCause(
  pool: Pool,
  cellId: string,
  cause: string
): Promise<PublicationRow | null> {
  const [row] = await queryRows(
    pool,
    `select revision, payload_digest, ack_status, cause, envelope
       from plane_publications where cell_id=$1 and cause=$2 order by revision desc limit 1`,
    [cellId, cause]
  )
  return row ? mapPublication(row) : null
}

function validShadowPublication(
  publication: PublicationRow,
  evidence: MigrationShadowEvidence
): boolean {
  return (
    validateMigrationShadowContainer(
      migrationShadowContainerInEnvelope(
        publication.envelope,
        evidence.migration.containerId,
        evidence.migration.teamId
      ),
      evidence
    ) === null
  )
}

function publicationOutput(
  evidence: MigrationShadowEvidence,
  publication: PublicationRow,
  extra: ContainerMigrationJsonObject = {}
): ContainerMigrationJsonObject {
  return {
    publicationRevision: publication.revision,
    payloadDigest: publication.payloadDigest,
    deploymentId: evidence.migration.deploymentId,
    imageDigest: evidence.migration.imageDigest,
    envKeys: migrationShadowEnvKeys(evidence.spec.env, evidence.secretMeta),
    routes: [],
    publicTcp: [],
    ...extra,
  }
}

function conflictResult(
  code: string,
  message: string,
  details: ContainerMigrationJsonObject = {}
): ContainerMigrationStepResult {
  return { status: 'CONFLICT', error: { code, message, details } }
}

function infrastructureFailure(
  code: string,
  message: string,
  details: ContainerMigrationJsonObject = {}
): ContainerMigrationStepResult {
  return { status: 'FAILED', error: { code, message, retryable: true, details } }
}

function verificationFailure(
  code: string,
  message: string,
  details: ContainerMigrationJsonObject = {}
): ContainerMigrationStepResult {
  return {
    status: 'FAILED',
    error: { code, message, retryable: false, details },
    rollbackOnFailure: true,
  }
}

function withPublicationEvidence(
  result: ContainerMigrationStepResult,
  evidence: MigrationShadowEvidence,
  publication: PublicationRow
): ContainerMigrationStepResult {
  if (result.status !== 'FAILED' && result.status !== 'CONFLICT') return result
  return {
    ...result,
    publicationCellId: evidence.migration.targetCellId,
    publicationRevision: publication.revision,
  }
}

function deployCause(idempotencyKey: string): string {
  return `CONTAINER_MIGRATION_DEPLOY:${idempotencyKey}`
}

async function ensureTargetPublication(
  deps: ContainerMigrationTargetExecutorDeps,
  evidence: MigrationShadowEvidence,
  idempotencyKey: string
): Promise<PublicationRow | ContainerMigrationStepResult> {
  // APPLIED is terminal in the publication table rather than a moving
  // "current" flag, so an old shadow-bearing APPLIED revision proves nothing
  // once a newer revision exists. The newest desired revision must carry the
  // shadow; otherwise publish a newer complete projection that does.
  const cause = deployCause(idempotencyKey)
  const latest = await latestPublication(deps.pool, evidence.migration.targetCellId)
  if (latest && validShadowPublication(latest, evidence)) {
    if (['PENDING', 'ACKED', 'APPLIED'].includes(latest.ackStatus)) return latest
    // A terminal delivery failure is evidence for the attempt that minted it,
    // not a permanent verdict for the migration. The next attempt must mint
    // one replacement revision; otherwise a cell that was briefly offline
    // would keep re-reading the same EXPIRED row forever.
    if (latest.cause === cause) {
      if (latest.ackStatus === 'REJECTED') {
        return infrastructureFailure(
          'TARGET_PUBLICATION_REJECTED',
          'the target cell rejected the migration shadow publication',
          { publicationRevision: latest.revision }
        )
      }
      if (latest.ackStatus === 'EXPIRED') {
        return infrastructureFailure(
          'TARGET_PUBLICATION_EXPIRED',
          'the target cell did not pull the migration shadow publication before it expired',
          { publicationRevision: latest.revision }
        )
      }
      return infrastructureFailure(
        'TARGET_PUBLICATION_INCONCLUSIVE',
        'the newest migration shadow publication did not reach a usable applied state',
        { publicationRevision: latest.revision, ackStatus: latest.ackStatus }
      )
    }
  }

  const [causedRow] = await queryRows(
    deps.pool,
    `select revision, payload_digest, ack_status, cause, envelope
       from plane_publications
      where cell_id=$1 and cause=$2 order by revision desc limit 1`,
    [evidence.migration.targetCellId, cause]
  )
  const caused = causedRow ? mapPublication(causedRow) : null
  if (caused?.ackStatus === 'REJECTED') {
    return infrastructureFailure(
      'TARGET_PUBLICATION_REJECTED',
      'the target cell rejected the migration shadow publication',
      { publicationRevision: caused.revision }
    )
  }
  if (caused?.ackStatus === 'EXPIRED') {
    return infrastructureFailure(
      'TARGET_PUBLICATION_EXPIRED',
      'the target cell did not pull the migration shadow publication before it expired',
      { publicationRevision: caused.revision }
    )
  }
  // Terminal attempt publications are not minted again. If an earlier
  // non-terminal attempt publication fell behind a newer shadowless revision,
  // publishing below intentionally supersedes it with a fresh revision; the
  // immutable cause still makes crash/retry reuse bounded.
  if (caused && !validShadowPublication(caused, evidence)) {
    return conflictResult(
      'TARGET_SHADOW_PROJECTION_MISMATCH',
      'the publication minted for this migration attempt does not carry the exact frozen shadow',
      { publicationRevision: caused.revision }
    )
  }
  if (!deps.signing) {
    return infrastructureFailure(
      'SIGNING_UNAVAILABLE',
      'the plane cannot sign target-cell desired publications'
    )
  }
  let revision: number
  try {
    revision = await publishCell(deps.store, {
      cellId: evidence.migration.targetCellId,
      signing: deps.signing,
      cause,
      requestTeamId: evidence.migration.teamId,
      publishedById: 'system:container-migration-driver',
    })
  } catch (error) {
    if (error instanceof OfControlError && error.status >= 400 && error.status < 500) {
      return conflictResult(
        'TARGET_PUBLICATION_CONFLICT',
        'the target-cell projection refused the frozen migration shadow',
        { reason: error.errorCode ?? error.message }
      )
    }
    throw error
  }
  const publication = await publicationByRevision(
    deps.pool,
    evidence.migration.targetCellId,
    revision
  )
  if (!publication) throw new Error(`target publication missing after publish: ${revision}`)
  if (!validShadowPublication(publication, evidence)) {
    return conflictResult(
      'TARGET_SHADOW_PROJECTION_MISMATCH',
      'the signed target publication does not carry the exact frozen migration shadow',
      { publicationRevision: publication.revision }
    )
  }
  return publication
}

export interface RuntimeRow {
  deploymentId: string
  desiredReplicas: number
  readyReplicas: number
  /** Runner-confirmed stopped desired state from its latest status push. */
  stopped: boolean
  error: string | null
}

/** Latest runner-reported runtime row for one (container, cell) pair. */
export async function runtimeForCell(
  pool: Pool,
  containerId: string,
  cellId: string
): Promise<RuntimeRow | null> {
  const [row] = await queryRows(
    pool,
    `select deployment_id, desired_replicas, ready_replicas, stopped, error
       from plane_container_runtime
      where container_id=$1 and cluster_id=$2`,
    [containerId, cellId]
  )
  return row
    ? {
        deploymentId: String(row.deployment_id),
        desiredReplicas: Number(row.desired_replicas),
        readyReplicas: Number(row.ready_replicas),
        stopped: row.stopped === true,
        error: row.error == null ? null : String(row.error),
      }
    : null
}

async function targetRuntime(
  pool: Pool,
  migration: ContainerMigrationRecord
): Promise<RuntimeRow | null> {
  return runtimeForCell(pool, migration.containerId, migration.targetCellId)
}

async function targetHasCrashEvidence(
  pool: Pool,
  migration: ContainerMigrationRecord
): Promise<boolean> {
  const rows = await queryRows(
    pool,
    `select state, last_exit from plane_container_instances
      where container_id=$1 and cluster_id=$2`,
    [migration.containerId, migration.targetCellId]
  )
  return rows.some((row) => {
    const state = String(row.state)
    const exit = row.last_exit == null ? null : Number(row.last_exit)
    return ['backoff', 'exited', 'dead'].includes(state) || (exit !== null && exit !== 0)
  })
}

type PayloadCheckState = {
  volumeId: string
  mountPath: string
  opId: string
  status: 'pending' | 'passed'
  exitCode?: number
  stdoutBytes?: number
  stderrBytes?: number
  stdoutTruncated?: boolean
  stderrTruncated?: boolean
  durationMs?: number
}

function payloadOpId(idempotencyKey: string, volumeId: string): string {
  const digest = createHash('sha256').update(`${idempotencyKey}:payload:${volumeId}`).digest('hex')
  return `cmigop_${digest.slice(0, 48)}`
}

function payloadExecId(idempotencyKey: string, volumeId: string): string {
  const digest = createHash('sha256').update(`${idempotencyKey}:exec:${volumeId}`).digest('hex')
  return `cmigex_${digest.slice(0, 48)}`
}

function priorPayloadChecks(
  context: ContainerMigrationStepContext,
  expected: readonly { volumeId: string; opId: string }[]
): Map<string, PayloadCheckState> {
  const out = new Map<string, PayloadCheckState>()
  const raw = context.resumption?.output?.payloadChecks
  if (!Array.isArray(raw)) return out
  for (const entry of raw) {
    if (!isRecord(entry)) continue
    const volumeId = typeof entry.volumeId === 'string' ? entry.volumeId : ''
    const opId = typeof entry.opId === 'string' ? entry.opId : ''
    const wanted = expected.some((check) => check.volumeId === volumeId && check.opId === opId)
    if (!wanted) continue
    if (entry.status !== 'passed' && entry.status !== 'pending') continue
    out.set(volumeId, {
      volumeId,
      mountPath: typeof entry.mountPath === 'string' ? entry.mountPath : '',
      opId,
      status: entry.status,
      ...(typeof entry.exitCode === 'number' ? { exitCode: entry.exitCode } : {}),
      ...(typeof entry.stdoutBytes === 'number' ? { stdoutBytes: entry.stdoutBytes } : {}),
      ...(typeof entry.stderrBytes === 'number' ? { stderrBytes: entry.stderrBytes } : {}),
      ...(typeof entry.stdoutTruncated === 'boolean'
        ? { stdoutTruncated: entry.stdoutTruncated }
        : {}),
      ...(typeof entry.stderrTruncated === 'boolean'
        ? { stderrTruncated: entry.stderrTruncated }
        : {}),
      ...(typeof entry.durationMs === 'number' ? { durationMs: entry.durationMs } : {}),
    })
  }
  return out
}

async function mintPayloadOps(
  deps: ContainerMigrationTargetExecutorDeps,
  evidence: MigrationShadowEvidence,
  contextIdempotencyKey: string,
  checks: readonly PayloadCheckState[]
): Promise<void> {
  const timeoutMs = deps.execTimeoutMs ?? defaultPayloadExecTimeoutMs
  const client = await deps.pool.connect()
  try {
    await client.query('begin')
    for (const check of checks) {
      const command: ContainerExecCommandInput = {
        type: 'listDirectory',
        path: check.mountPath,
      }
      validateContainerExecCommand(command)
      const execId = payloadExecId(contextIdempotencyKey, check.volumeId)
      await client.query(
        `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, expires_at)
         values ($1,$2,null,$3,$4,$5::jsonb,now() + make_interval(secs => $6::double precision / 1000))
         on conflict (id) do nothing`,
        [
          check.opId,
          evidence.migration.targetCellId,
          evidence.migration.containerId,
          CONTAINER_EXEC_OP_KIND,
          JSON.stringify({
            execId,
            tenant: evidence.migration.teamId,
            containerId: evidence.migration.containerId,
            command,
            timeoutMs,
          }),
          timeoutMs + CONTAINER_EXEC_OP_SLACK_MS,
        ]
      )
      // The shared cell-op ack path refuses CONTAINER_EXEC without a lifecycle
      // row. Migration checks are internal, bounded uses of the same mediated
      // channel; `created_by` makes that provenance explicit and operator exec
      // reads filter this marker out of user-visible exec history.
      await client.query(
        `insert into plane_container_execs
           (id, op_id, team_id, cluster_id, container_id, container_name, command, replica, timeout_ms, created_by)
         values ($1,$2,$3,$4,$5,$6,$7::jsonb,null,$8,'system:container-migration-driver')
         on conflict (id) do nothing`,
        [
          execId,
          check.opId,
          evidence.migration.teamId,
          evidence.migration.targetCellId,
          evidence.migration.containerId,
          evidence.containerName,
          JSON.stringify(command),
          timeoutMs,
        ]
      )
    }
    await client.query('commit')
  } catch (error) {
    await client.query('rollback').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}

async function runPayloadChecks(
  deps: ContainerMigrationTargetExecutorDeps,
  evidence: MigrationShadowEvidence,
  context: ContainerMigrationStepContext
): Promise<
  | { kind: 'done'; checks: PayloadCheckState[] }
  | { kind: 'pending'; checks: PayloadCheckState[] }
  | { kind: 'result'; result: ContainerMigrationStepResult }
> {
  const planned = evidence.volumes.map((volume) => ({
    volumeId: volume.volumeId,
    mountPath: volume.mountPath,
    opId: payloadOpId(context.idempotencyKey, volume.volumeId),
  }))
  if (planned.length === 0) return { kind: 'done', checks: [] }
  if (evidence.targetCapabilities?.containerExec !== true) {
    return {
      kind: 'result',
      result: conflictResult(
        'CONTAINER_EXEC_UNSUPPORTED',
        'the target cell cannot execute fixed-template volume payload checks'
      ),
    }
  }
  const prior = priorPayloadChecks(context, planned)
  const checks: PayloadCheckState[] = planned.map((plan) => {
    const existing = prior.get(plan.volumeId)
    return (
      existing ?? {
        ...plan,
        status: 'pending' as const,
      }
    )
  })
  await mintPayloadOps(
    deps,
    evidence,
    context.idempotencyKey,
    checks.filter((check) => check.status === 'pending')
  )
  // The internal scan is also a maintenance point: a cell that never picks
  // up the fixed-template op must make verification inconclusive instead of
  // leaving the migration in `verifying` forever.
  await expireContainerExecs(deps.pool)
  const rows = await queryRows(
    deps.pool,
    `select id, status, result, error from plane_cell_ops where id = any($1::text[])`,
    [checks.filter((check) => check.status === 'pending').map((check) => check.opId)]
  )
  const byId = new Map(rows.map((row) => [String(row.id), row]))
  let pending = false
  for (const [index, check] of checks.entries()) {
    if (check.status === 'passed') continue
    const op = byId.get(check.opId)
    if (!op) {
      return {
        kind: 'result',
        result: infrastructureFailure(
          'PAYLOAD_CHECK_OP_MISSING',
          'a volume payload-check operation disappeared before producing evidence',
          { volumeId: check.volumeId, opId: check.opId }
        ),
      }
    }
    const status = String(op.status)
    if (status === 'PENDING') {
      pending = true
      continue
    }
    if (status === 'FAILED' || status === 'EXPIRED') {
      return {
        kind: 'result',
        result: infrastructureFailure(
          'PAYLOAD_CHECK_INCONCLUSIVE',
          'a volume payload-check operation did not complete',
          { volumeId: check.volumeId, opId: check.opId, opStatus: status }
        ),
      }
    }
    const result = parseContainerExecDoneResult(op.result)
    if (!result) {
      return {
        kind: 'result',
        result: infrastructureFailure(
          'PAYLOAD_CHECK_RESULT_INVALID',
          'a volume payload-check operation returned malformed evidence',
          { volumeId: check.volumeId, opId: check.opId }
        ),
      }
    }
    if (result.exitCode !== 0) {
      return {
        kind: 'result',
        result: verificationFailure(
          'PAYLOAD_CHECK_FAILED',
          'a target volume payload check failed',
          {
            volumeId: check.volumeId,
            mountPath: check.mountPath,
            opId: check.opId,
            exitCode: result.exitCode,
            stdoutBytes: result.stdoutBytes,
            stderrBytes: result.stderrBytes,
          }
        ),
      }
    }
    checks[index] = {
      ...check,
      status: 'passed',
      exitCode: result.exitCode,
      stdoutBytes: result.stdoutBytes,
      stderrBytes: result.stderrBytes,
      stdoutTruncated: result.stdoutTruncated,
      stderrTruncated: result.stderrTruncated,
      durationMs: result.durationMs,
    }
  }
  return pending ? { kind: 'pending', checks } : { kind: 'done', checks }
}

async function executeDeploy(
  deps: ContainerMigrationTargetExecutorDeps,
  context: ContainerMigrationStepContext
): Promise<ContainerMigrationStepResult> {
  let evidence: MigrationShadowEvidence
  try {
    evidence = await loadFrozenEvidence(deps, context.migration)
  } catch (error) {
    const classified = evidenceFailure(error)
    if (classified) return classified
    throw error
  }
  const publication = await ensureTargetPublication(deps, evidence, context.idempotencyKey)
  if ('status' in publication) return publication
  if (!validShadowPublication(publication, evidence)) {
    return conflictResult(
      'TARGET_SHADOW_PROJECTION_MISMATCH',
      'the target publication does not carry the exact frozen migration shadow',
      { publicationRevision: publication.revision }
    )
  }
  const output = (extra: ContainerMigrationJsonObject = {}) =>
    publicationOutput(evidence, publication, extra)
  if (publication.ackStatus !== 'APPLIED') {
    return {
      status: 'PENDING',
      output: output({ waiting: 'target-publication' }),
      publicationCellId: evidence.migration.targetCellId,
      publicationRevision: publication.revision,
    }
  }
  const runtime = await targetRuntime(deps.pool, evidence.migration)
  if (runtime?.error) {
    return infrastructureFailure(
      'TARGET_DEPLOY_RUNTIME_ERROR',
      'the target reported an error while starting the frozen deployment',
      { deploymentId: runtime.deploymentId }
    )
  }
  if (
    runtime &&
    runtime.deploymentId === evidence.migration.deploymentId &&
    runtime.desiredReplicas === evidence.spec.replicas
  ) {
    return {
      status: 'DONE',
      output: output({
        runtime: {
          deploymentId: runtime.deploymentId,
          desiredReplicas: runtime.desiredReplicas,
          readyReplicas: runtime.readyReplicas,
        },
      }),
      publicationCellId: evidence.migration.targetCellId,
      publicationRevision: publication.revision,
    }
  }
  return {
    status: 'PENDING',
    output: output({ waiting: 'target-runtime' }),
    publicationCellId: evidence.migration.targetCellId,
    publicationRevision: publication.revision,
  }
}

async function executeVerify(
  deps: ContainerMigrationTargetExecutorDeps,
  context: ContainerMigrationStepContext
): Promise<ContainerMigrationStepResult> {
  let evidence: MigrationShadowEvidence
  try {
    evidence = await loadFrozenEvidence(deps, context.migration)
  } catch (error) {
    const classified = evidenceFailure(error)
    if (classified) return classified
    throw error
  }
  // Verification owns the same current desired document as deployment. This
  // heals expired/rejected deliveries with one bounded replacement per retry
  // attempt, while exact-shadow validation still prevents an older terminal
  // APPLIED row from counting after a newer revision wins the race.
  const ensured = await ensureTargetPublication(deps, evidence, context.idempotencyKey)
  if ('status' in ensured) return ensured
  const publication = ensured
  if (!validShadowPublication(publication, evidence)) {
    return withPublicationEvidence(
      conflictResult(
        'TARGET_SHADOW_PROJECTION_MISMATCH',
        'the newest target publication does not carry the exact frozen shadow',
        { publicationRevision: publication.revision }
      ),
      evidence,
      publication
    )
  }
  if (publication.ackStatus !== 'APPLIED') {
    if (['PENDING', 'ACKED'].includes(publication.ackStatus)) {
      return {
        status: 'PENDING',
        output: publicationOutput(evidence, publication, { waiting: 'target-publication' }),
        publicationCellId: evidence.migration.targetCellId,
        publicationRevision: publication.revision,
      }
    }
    return withPublicationEvidence(
      infrastructureFailure(
        publication.ackStatus === 'REJECTED'
          ? 'TARGET_PUBLICATION_REJECTED'
          : publication.ackStatus === 'EXPIRED'
            ? 'TARGET_PUBLICATION_EXPIRED'
            : 'TARGET_PUBLICATION_INCONCLUSIVE',
        'the newest migration shadow publication did not reach a usable applied state',
        { publicationRevision: publication.revision, ackStatus: publication.ackStatus }
      ),
      evidence,
      publication
    )
  }
  const runtime = await targetRuntime(deps.pool, evidence.migration)
  if (!runtime || runtime.deploymentId !== evidence.migration.deploymentId) {
    return {
      status: 'PENDING',
      output: publicationOutput(evidence, publication, { waiting: 'target-runtime' }),
      publicationCellId: evidence.migration.targetCellId,
      publicationRevision: publication.revision,
    }
  }
  if (runtime.error) {
    return withPublicationEvidence(
      verificationFailure(
        'TARGET_HEALTH_CHECK_FAILED',
        'the target runtime reported an error for the frozen deployment',
        { deploymentId: runtime.deploymentId, publicationRevision: publication.revision }
      ),
      evidence,
      publication
    )
  }
  if (runtime.desiredReplicas !== evidence.spec.replicas) {
    return withPublicationEvidence(
      verificationFailure(
        'TARGET_REPLICA_MISMATCH',
        'the target runtime replica count does not match the frozen deployment',
        {
          deploymentId: runtime.deploymentId,
          desiredReplicas: runtime.desiredReplicas,
          expectedReplicas: evidence.spec.replicas,
        }
      ),
      evidence,
      publication
    )
  }
  if (runtime.readyReplicas !== runtime.desiredReplicas) {
    if (await targetHasCrashEvidence(deps.pool, evidence.migration)) {
      return withPublicationEvidence(
        verificationFailure(
          'TARGET_HEALTH_CHECK_FAILED',
          'the target frozen deployment is crash-looping or exited before becoming ready',
          {
            deploymentId: runtime.deploymentId,
            desiredReplicas: runtime.desiredReplicas,
            readyReplicas: runtime.readyReplicas,
          }
        ),
        evidence,
        publication
      )
    }
    return {
      status: 'PENDING',
      output: publicationOutput(evidence, publication, {
        waiting: 'target-health',
        desiredReplicas: runtime.desiredReplicas,
        readyReplicas: runtime.readyReplicas,
      }),
      publicationCellId: evidence.migration.targetCellId,
      publicationRevision: publication.revision,
    }
  }

  const payload = await runPayloadChecks(deps, evidence, context)
  if (payload.kind === 'result')
    return withPublicationEvidence(payload.result, evidence, publication)
  if (payload.kind === 'pending') {
    return {
      status: 'PENDING',
      output: publicationOutput(evidence, publication, {
        waiting: 'payload-checks',
        payloadChecks: payload.checks,
      }),
      publicationCellId: evidence.migration.targetCellId,
      publicationRevision: publication.revision,
    }
  }
  return {
    status: 'DONE',
    output: publicationOutput(evidence, publication, {
      health: {
        evidence: 'ready-replicas',
        kind: evidence.spec.healthCheck?.kind ?? 'readiness',
        desiredReplicas: runtime.desiredReplicas,
        readyReplicas: runtime.readyReplicas,
      },
      payloadChecks: payload.checks,
    }),
    publicationCellId: evidence.migration.targetCellId,
    publicationRevision: publication.revision,
  }
}

/** Real executors for the `deploying` and `verifying` saga states. Earlier
 * quiesce/data-move states remain separate slices; cutover and rollback
 * live in containerMigrationCutover.ts. This factory is intentionally
 * small so the reconciler can compose it with those executors. */
export function createContainerMigrationTargetExecutors(
  deps: ContainerMigrationTargetExecutorDeps
): Pick<ContainerMigrationStepExecutors, 'deploying' | 'verifying'> {
  return {
    deploying: (context) => executeDeploy(deps, context),
    verifying: (context) => executeVerify(deps, context),
  }
}
