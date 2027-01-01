import { randomBytes, randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { OfControlError } from 'openflare-control'
import { insertAuditEvent } from './audit.js'
import { logPlaneEvent } from './observability.js'
import { CellCapabilityMissingError, cellCapabilityMissingError } from './capabilityMissing.js'
import { volumeBackupPayload } from './backupPayloads.js'
import { RESTORE_PREPARE_ACTIVE, expireStuckVolumeRestores } from './volumeRestores.js'
import { enqueueNotification } from './notifications/outbox.js'
import {
  abortMultipartUpload,
  deleteObject,
  prefixedKey,
  type S3Destination,
  type S3TransportOptions,
} from './s3Client.js'
import type { SecretsCipher } from './secretsCipher.js'
import { secretContexts } from './secretContexts.js'
import { sqlFragment } from './sqlFragment.js'

/**
 * Container volume backups (volume-backup design §2–§4). The plane owns
 * policy, scheduling, S3 credentials and retention; the cell archives the
 * volume, seals it with age and uploads straight to S3 through presigned
 * part URLs the plane hands out one at a time. No S3 credential or URL is
 * ever part of the op payload.
 */

export const VOLUME_BACKUP_OP_KIND = 'CONTAINER_VOLUME_BACKUP'
export const VOLUME_BACKUP_CAPABILITY = 'containerVolumeBackup'
export const VOLUME_BACKUP_STOPPED_CAPABILITY = 'containerStoppedVolumeArchive'
export const VOLUME_BACKUP_OP_TTL_MS = 6 * 60 * 60_000
export const VOLUME_BACKUP_PART_URL_TTL_SEC = 15 * 60
export const VOLUME_BACKUP_DOWNLOAD_URL_TTL_SEC = 60 * 60
export const VOLUME_BACKUP_MAX_PARTS = 10_000
const MIB = 1024 * 1024
const MIN_PART_BYTES = 64 * MIB
/** The cell buffers one part in memory before its PUT and refuses ops whose
 * partSizeBytes is outside 5 MiB..=256 MiB (runtime volume_backup.rs). */
export const VOLUME_BACKUP_MAX_PART_BYTES = 256 * MIB
const MAX_PART_BYTES = VOLUME_BACKUP_MAX_PART_BYTES
/** Templates whose data files are only crash-consistent while running. */
export const DATABASE_TEMPLATES: ReadonlySet<string> = new Set(['postgres', 'redis'])
export const ACTIVE_STATUSES = ['PENDING', 'RUNNING', 'UPLOADING'] as const

export interface VolumeBackupDeps {
  pool: Pool
  secrets: SecretsCipher
  /** age X25519 recipients (`age1…`) every volume archive is sealed to. */
  backupAgeRecipients?: readonly string[]
  /** Test-only S3 transport override (e.g. a loopback stub server).
      Absent: plane-dialed S3 requests resolve through the pinned
      `private-network` lookup at connect time. */
  backupS3Transport?: S3TransportOptions
}

type Db = Pool | PoolClient
type Row = Record<string, unknown>

// ------------------------------------------------------------ age recipients

const AGE_RECIPIENT = /^age1[02-9ac-hj-np-z]{58}$/
// Recipients the installer / backup-runner also accept (SSH keys, plugin
// recipients) but cells do not encrypt volume archives to.
const OTHER_RECIPIENT = /^(?:age1[0-9a-z]{58,}|ssh-(?:ed25519|rsa) [A-Za-z0-9+/]+={0,2})$/

/**
 * Parse `OPENFLARE_BACKUP_AGE_RECIPIENTS` — the installer's comma (or
 * newline) separated list shared with backup-runner. Volume backups use the
 * native X25519 recipients (`age1…`); SSH / plugin recipients are valid for
 * system backups and are skipped here (reported via `onSkip`), so a value the
 * installer accepted never crash-loops the plane. An identity (private key)
 * is a configuration accident that would leak the decryption key to every
 * cell — refuse it, without echoing it.
 */
export function parseAgeRecipients(
  raw: string | undefined,
  onSkip: (recipient: string) => void = () => undefined
): string[] {
  const out: string[] = []
  for (const piece of (raw ?? '').split(/[\n,]/)) {
    const line = piece.trim()
    if (!line || line.startsWith('#')) continue
    const value = line.startsWith('ssh-') ? line.split(/\s+/).slice(0, 2).join(' ') : line
    if (/^AGE-SECRET-KEY-/i.test(value)) {
      throw new Error(
        'OPENFLARE_BACKUP_AGE_RECIPIENTS contains an age identity (private key); ' +
          'configure the public recipient (age1…) and keep the identity offline'
      )
    }
    if (AGE_RECIPIENT.test(value)) {
      if (!out.includes(value)) out.push(value)
      continue
    }
    if (OTHER_RECIPIENT.test(value)) {
      onSkip(value.slice(0, 16))
      continue
    }
    throw new Error(
      `OPENFLARE_BACKUP_AGE_RECIPIENTS entry is not an age recipient (age1…): ${value.slice(0, 12)}…`
    )
  }
  return out
}

// --------------------------------------------------------------- schedules

export interface PolicyCadence {
  interval_hours: number | null
  daily_at_utc: number | null
}

/** Next run strictly after `from`. */
export function nextRunAt(policy: PolicyCadence, from: Date): Date {
  if (policy.interval_hours != null) {
    return new Date(from.getTime() + Number(policy.interval_hours) * 3_600_000)
  }
  const hour = Number(policy.daily_at_utc ?? 0)
  const next = new Date(
    Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate(), hour, 0, 0, 0)
  )
  if (next.getTime() <= from.getTime()) next.setUTCDate(next.getUTCDate() + 1)
  return next
}

export function partSizeFor(sizeGb: number): number {
  const needed = Math.ceil((sizeGb * 1024 * MIB) / (VOLUME_BACKUP_MAX_PARTS - 1000) / MIB) * MIB
  return Math.min(MAX_PART_BYTES, Math.max(MIN_PART_BYTES, needed))
}

// ------------------------------------------------------------ destinations

export interface LoadedDestination {
  id: string
  name: string
  enabled: boolean
  dest: S3Destination
}

function toDestination(row: Row, secrets: SecretsCipher): LoadedDestination {
  return {
    id: String(row.id),
    name: String(row.name),
    enabled: row.enabled === true,
    dest: {
      endpoint: String(row.endpoint),
      bucket: String(row.bucket),
      accessKey: String(row.access_key),
      secretKey: secrets.decrypt(
        String(row.secret_key),
        secretContexts.backupDestinationSecretKey(String(row.id))
      ),
      region: String(row.region || 'auto'),
      prefix: String(row.prefix ?? ''),
    },
  }
}

/** A specific destination (any state — retention must still reach a
 * disabled one), or null when it no longer exists. */
export async function loadDestination(
  db: Db,
  secrets: SecretsCipher,
  id: string
): Promise<LoadedDestination | null> {
  const { rows } = await db.query('select * from plane_backup_destinations where id=$1', [id])
  return rows[0] ? toDestination(rows[0] as Row, secrets) : null
}

const recordedText = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null

const normalizeEndpoint = (endpoint: string): string => endpoint.replace(/\/+$/, '')

/**
 * Where a recorded object deletion may go. The row's snapshot names the
 * endpoint/bucket/region the object was written to; the live destination
 * row supplies credentials. A bucket change at the same endpoint still
 * deletes from the recorded bucket. An endpoint change — or a recorded
 * bucket with no recorded endpoint to confirm against — cannot be managed
 * through the live row and is reported as orphaned instead of deleting in
 * a bucket the object was never written to. Rows without a snapshot
 * (written before snapshot recording) keep the legacy live-row behaviour.
 */
export type RecordedDestinationDisposition =
  | { kind: 'current'; dest: S3Destination }
  | { kind: 'recorded-bucket'; dest: S3Destination }
  | {
      kind: 'orphaned'
      snapshot: { endpoint: string | null; bucket: string | null; region: string | null }
    }
  | {
      kind: 'missing'
      snapshot: { endpoint: string | null; bucket: string | null; region: string | null }
    }

export function resolveRecordedDestination(
  row: Row,
  live: LoadedDestination | null
): RecordedDestinationDisposition {
  const snapshot = {
    endpoint: recordedText(row.destination_endpoint),
    bucket: recordedText(row.destination_bucket),
    region: recordedText(row.destination_region),
  }
  if (!live) return { kind: 'missing', snapshot }
  const endpointDiffers =
    snapshot.endpoint !== null &&
    normalizeEndpoint(snapshot.endpoint) !== normalizeEndpoint(live.dest.endpoint)
  const bucketDiffers = snapshot.bucket !== null && snapshot.bucket !== live.dest.bucket
  if (endpointDiffers || (bucketDiffers && snapshot.endpoint === null)) {
    return { kind: 'orphaned', snapshot }
  }
  const dest: S3Destination = {
    ...live.dest,
    bucket: snapshot.bucket ?? live.dest.bucket,
    region: snapshot.region ?? live.dest.region,
  }
  return dest.bucket === live.dest.bucket && dest.region === live.dest.region
    ? { kind: 'current', dest }
    : { kind: 'recorded-bucket', dest }
}

/** The destination a new backup goes to: the policy's (when enabled) or
 * the first enabled one. */
export async function resolveTargetDestination(
  db: Db,
  secrets: SecretsCipher,
  id: string | null
): Promise<LoadedDestination | null> {
  const { rows } = id
    ? await db.query('select * from plane_backup_destinations where id=$1 and enabled', [id])
    : await db.query(
        'select * from plane_backup_destinations where enabled order by created_at asc, id asc limit 1'
      )
  return rows[0] ? toDestination(rows[0] as Row, secrets) : null
}

// --------------------------------------------------- capture evidence

export const CAPTURE_CONSISTENCIES = ['offline', 'crash-consistent'] as const
export type CaptureConsistency = (typeof CAPTURE_CONSISTENCIES)[number]

/** Capture timing a cell may report when opening an upload (and optionally
 * repeating in the terminal ack). It describes the archive, not the upload:
 * `startedAtMs` is when reading the volume began; `finishedAtMs` is when the
 * archive was sealed and the workload could resume. `consistency` is
 * `offline` only when the workload was stopped for the whole capture. */
export interface CaptureEvidence {
  startedAtMs: number
  finishedAtMs: number
  consistency: CaptureConsistency
}

/** Shape/order check for cell-reported capture evidence. Evidence that
 * finishes after the plane observed the upload (more than a small clock-skew
 * tolerance) is not trusted. */
export function captureEvidenceValid(
  capture: CaptureEvidence | null | undefined,
  nowMs = Date.now()
): capture is CaptureEvidence {
  return (
    !!capture &&
    Number.isSafeInteger(capture.startedAtMs) &&
    capture.startedAtMs >= 0 &&
    Number.isSafeInteger(capture.finishedAtMs) &&
    capture.finishedAtMs >= capture.startedAtMs &&
    capture.finishedAtMs <= nowMs + 60_000 &&
    (CAPTURE_CONSISTENCIES as readonly string[]).includes(capture.consistency)
  )
}

export type RecoveryPointBasis = 'captured' | 'capture-window' | 'legacy-bound'

export interface VolumeBackupRecoveryPoint {
  /** Conservative boundary: data written after this instant may be absent
   * from the archive. */
  at: Date
  /** How the boundary was established. */
  basis: RecoveryPointBasis
  /** True when the archive is not a proven point-in-time offline copy, or
   * when only a conservative bound (not a reported capture instant) exists. */
  uncertain: boolean
  consistency: CaptureConsistency | null
  /** Reported or plane-bounded capture interval, null for legacy rows. */
  capturedAt: Date | null
  capturedUntil: Date | null
}

const asDate = (value: unknown): Date | null => {
  if (value == null) return null
  const date = value instanceof Date ? value : new Date(String(value))
  return Number.isNaN(date.getTime()) ? null : date
}

function storedConsistency(value: unknown): CaptureConsistency | null {
  return value === 'offline' || value === 'crash-consistent' ? value : null
}

function effectiveConsistency(
  row: Row,
  stored: CaptureConsistency | null
): CaptureConsistency | null {
  if (stored) return stored
  if (row.stopped_container === true) return 'offline'
  if (row.stopped_container === false) return 'crash-consistent'
  return null
}

/**
 * Derive the conservative data-loss boundary of one completed backup.
 *
 * - Cell-reported evidence (`capture_reported`): use the reported capture
 *   start. Only an `offline` capture is a reliable point-in-time copy; an
 *   online archive keeps its conservative bound and is marked uncertain.
 * - Plane-recorded capture window (upload start observed, no cell report):
 *   the window records the latest possible capture start (op delivery or
 *   creation) and the upload start that is after the archive was sealed.
 *   The start is a conservative bound and remains uncertain.
 * - Legacy rows with neither: earliest known timestamp (created, started or
 *   finished) is the only safe lower bound and is marked uncertain.
 */
export function volumeBackupRecoveryPoint(row: Row): VolumeBackupRecoveryPoint | null {
  if (row.status !== 'DONE') return null
  const started = asDate(row.capture_started_at)
  const finished = asDate(row.capture_finished_at)
  const completion = asDate(row.finished_at)
  const stored = storedConsistency(row.capture_consistency)
  const saneWindow =
    started !== null &&
    finished !== null &&
    started.getTime() <= finished.getTime() &&
    (completion === null || finished.getTime() <= completion.getTime())
  if (saneWindow) {
    const reported = row.capture_reported === true
    const consistency = reported ? stored : effectiveConsistency(row, stored)
    return {
      at: started,
      basis: reported ? 'captured' : 'capture-window',
      uncertain: !reported || consistency !== 'offline',
      consistency,
      capturedAt: started,
      capturedUntil: finished,
    }
  }
  const candidates = [asDate(row.created_at), asDate(row.started_at), completion].filter(
    (value): value is Date => value !== null
  )
  if (candidates.length === 0) return null
  return {
    at: new Date(Math.min(...candidates.map((value) => value.getTime()))),
    basis: 'legacy-bound',
    uncertain: true,
    consistency: effectiveConsistency(row, stored),
    capturedAt: null,
    capturedUntil: null,
  }
}

// -------------------------------------------------------------- wire maps

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null)

export function mapVolumeBackup(r: Row) {
  const recovery = volumeBackupRecoveryPoint(r)
  return {
    id: String(r.id),
    volumeId: String(r.volume_id),
    teamId: String(r.team_id),
    cellId: String(r.cluster_id),
    containerId: String(r.container_id),
    volumeName: String(r.volume_name ?? ''),
    containerName: String(r.container_name ?? ''),
    opId: r.op_id ? String(r.op_id) : null,
    kind: String(r.kind),
    status: String(r.status),
    destinationId: r.destination_id ? String(r.destination_id) : null,
    objectKey: r.object_key ? String(r.object_key) : null,
    bytes: r.bytes == null ? null : Number(r.bytes),
    sha256: r.sha256 ? String(r.sha256) : null,
    stoppedContainer: r.stopped_container == null ? null : r.stopped_container === true,
    error: r.error ? String(r.error) : null,
    // Cells report `E_VOLUME_BACKUP_<X>: message`; plane-side refusals
    // `OF_VOLUME_BACKUP_<X>: message`.
    errorCode: r.error ? (/^((?:E|OF)_[A-Z0-9_]+):/.exec(String(r.error))?.[1] ?? null) : null,
    createdAt: iso(r.created_at)!,
    startedAt: iso(r.started_at),
    finishedAt: iso(r.finished_at),
    deletedAt: iso(r.deleted_at),
    capturedAt: recovery?.capturedAt ? recovery.capturedAt.toISOString() : null,
    capturedUntil: recovery?.capturedUntil ? recovery.capturedUntil.toISOString() : null,
    captureConsistency: recovery?.consistency ?? storedConsistency(r.capture_consistency),
    recoveryPoint: recovery ? recovery.at.toISOString() : null,
    recoveryPointBasis: recovery?.basis ?? null,
    recoveryPointUncertain: recovery ? recovery.uncertain : null,
    protected: r.protected === true,
    protectedAt: iso(r.protected_at),
    protectedBy: r.protected_by ? String(r.protected_by) : null,
    ...volumeBackupPayload(),
  }
}

export function mapPolicy(r: Row) {
  return {
    enabled: r.enabled === true,
    intervalHours: r.interval_hours == null ? null : Number(r.interval_hours),
    dailyAtUtc: r.daily_at_utc == null ? null : Number(r.daily_at_utc),
    stopContainer: r.stop_container === true,
    beforeDeploy: r.before_deploy === true,
    beforeDeployMode: String(r.before_deploy_mode ?? 'always') as 'always' | 'image-major',
    retentionCount: Number(r.retention_count),
    retentionDays: Number(r.retention_days),
    destinationId: r.destination_id ? String(r.destination_id) : null,
    nextRunAt: iso(r.next_run_at),
    updatedAt: iso(r.updated_at)!,
    updatedBy: r.updated_by ? String(r.updated_by) : null,
  }
}

// ------------------------------------------------------------------- mint

export type MintFailure =
  | 'OF_VOLUME_BACKUP_BUSY'
  | 'OF_VOLUME_BACKUP_NO_ENCRYPTION'
  | 'OF_VOLUME_BACKUP_NO_DESTINATION'
  | 'OF_VOLUME_BACKUP_NOT_MOUNTED'

export class VolumeBackupRefused extends OfControlError {
  constructor(
    message: string,
    readonly reason: MintFailure
  ) {
    super(409, message, reason)
  }
}

export interface VolumeContext {
  volume_id: string
  team_id: string
  cluster_id: string
  container_id: string
  name: string
  size_gb: number
  container_name: string
  container_status: string
  template_id: string | null
  mount_path: string | null
  capabilities: Record<string, unknown> | null
}

/** A live (not deleted) volume with what a backup needs to know about it. */
export async function loadLiveVolume(db: Db, volumeId: string): Promise<VolumeContext | null> {
  const { rows } = await db.query(
    `select v.volume_id, v.team_id, v.cluster_id, v.container_id, v.name, v.size_gb,
            c.name as container_name, c.status as container_status, c.template_id,
            d.spec, cl.capabilities
       from plane_container_volumes v
       join plane_containers c on c.container_id=v.container_id and c.deleted_at is null
       left join plane_container_deployments d on d.deployment_id=c.active_deployment_id
       left join plane_cells cl on cl.cluster_id=v.cluster_id
      where v.volume_id=$1 and v.deleted_at is null and v.purged_at is null`,
    [volumeId]
  )
  const r = rows[0] as Row | undefined
  if (!r) return null
  const spec = r.spec as { volumes?: { name: string; mountPath: string }[] } | null
  return {
    volume_id: String(r.volume_id),
    team_id: String(r.team_id),
    cluster_id: String(r.cluster_id),
    container_id: String(r.container_id),
    name: String(r.name),
    size_gb: Number(r.size_gb),
    container_name: String(r.container_name),
    container_status: String(r.container_status),
    template_id: r.template_id ? String(r.template_id) : null,
    mount_path: spec?.volumes?.find((m) => m.name === r.name)?.mountPath ?? null,
    capabilities: (r.capabilities as Record<string, unknown> | null) ?? null,
  }
}

export function defaultStopContainer(templateId: string | null): boolean {
  return templateId != null && DATABASE_TEMPLATES.has(templateId)
}

export interface MintOptions {
  kind: 'manual' | 'scheduled' | 'pre-deploy' | 'host-change' | 'migration'
  /** Policy settings, when the volume has one. */
  stopContainer?: boolean
  destinationId?: string | null
  /** Deterministic identity for an idempotent caller (migration attempts). */
  backupId?: string
  opId?: string
  /** Additional age recipients this backup must also be sealed to, merged
   * with the configured recipients (for example a migration target cell's
   * ephemeral recipient). */
  extraRecipients?: readonly string[]
}

interface PreparedVolumeBackup {
  id: string
  opId: string
  payload: {
    backupId: string
    tenant: string
    containerId: string
    volumeId: string
    mountPath: string
    stopContainer: boolean
    recipients: string[]
    compression: 'zstd'
    partSizeBytes: number
  }
  target: LoadedDestination
}

/**
 * Validate a mint request and resolve its destination. Every refusal is a
 * typed 409 so run-now can report it and the scheduler can record a failed
 * attempt; no database writes happen here.
 */
async function prepareVolumeBackup(
  deps: VolumeBackupDeps,
  db: Db,
  volume: VolumeContext,
  opts: MintOptions
): Promise<PreparedVolumeBackup> {
  if (volume.capabilities?.[VOLUME_BACKUP_CAPABILITY] !== true) {
    throw cellCapabilityMissingError(
      volume.cluster_id,
      [VOLUME_BACKUP_CAPABILITY],
      volume.capabilities,
      `Cell ${volume.cluster_id} lacks capability: ${VOLUME_BACKUP_CAPABILITY}`
    )
  }
  if (
    volume.container_status === 'STOPPED' &&
    volume.capabilities?.[VOLUME_BACKUP_STOPPED_CAPABILITY] !== true
  ) {
    throw cellCapabilityMissingError(
      volume.cluster_id,
      [VOLUME_BACKUP_STOPPED_CAPABILITY],
      volume.capabilities,
      `Cell ${volume.cluster_id} does not support volume backups of stopped containers ` +
        `(missing capability: ${VOLUME_BACKUP_STOPPED_CAPABILITY})`
    )
  }
  const baseRecipients = deps.backupAgeRecipients ?? []
  if (baseRecipients.length === 0) {
    throw new VolumeBackupRefused(
      'Volume backups need OPENFLARE_BACKUP_AGE_RECIPIENTS: volume data never leaves the host unencrypted',
      'OF_VOLUME_BACKUP_NO_ENCRYPTION'
    )
  }
  const extraRecipients = opts.extraRecipients ?? []
  if (extraRecipients.some((recipient) => !AGE_RECIPIENT.test(recipient))) {
    throw new VolumeBackupRefused(
      'Additional backup recipient is not an age X25519 recipient (age1…)',
      'OF_VOLUME_BACKUP_NO_ENCRYPTION'
    )
  }
  const recipients = [...new Set([...baseRecipients, ...extraRecipients])]
  const target = await resolveTargetDestination(db, deps.secrets, opts.destinationId ?? null)
  if (!target) {
    throw new VolumeBackupRefused(
      opts.destinationId
        ? 'The policy destination is missing or disabled'
        : 'No enabled S3 backup destination is configured',
      'OF_VOLUME_BACKUP_NO_DESTINATION'
    )
  }
  if (!volume.mount_path) {
    throw new VolumeBackupRefused(
      'The volume is not mounted by the container active deployment',
      'OF_VOLUME_BACKUP_NOT_MOUNTED'
    )
  }
  if (opts.backupId !== undefined && !/^vbk_[0-9a-f]{20}$/.test(opts.backupId)) {
    throw new Error('mintVolumeBackup: backupId must match vbk_<20 hex>')
  }
  if (opts.opId !== undefined && !/^[0-9a-f-]{36}$/.test(opts.opId)) {
    throw new Error('mintVolumeBackup: opId must be a UUID-shaped identity')
  }
  const id = opts.backupId ?? 'vbk_' + randomBytes(10).toString('hex')
  const opId = opts.opId ?? randomUUID()
  const stopContainer = opts.stopContainer ?? defaultStopContainer(volume.template_id)
  return {
    id,
    opId,
    payload: {
      backupId: id,
      tenant: volume.team_id,
      containerId: volume.container_id,
      volumeId: volume.volume_id,
      mountPath: volume.mount_path,
      stopContainer,
      recipients: [...recipients],
      compression: 'zstd',
      partSizeBytes: partSizeFor(volume.size_gb),
    },
    target,
  }
}

/**
 * Write the op and its PENDING backup row on the caller's open transaction.
 * The busy check locks any active attempt; callers commit or roll back the
 * whole transaction around this call.
 */
async function insertMintedVolumeBackup(
  client: PoolClient,
  volume: VolumeContext,
  opts: MintOptions,
  prepared: PreparedVolumeBackup
): Promise<Row> {
  const busy = await client.query(
    `select 1 from plane_volume_backups where volume_id=$1 and status = any($2::text[]) for update`,
    [volume.volume_id, ACTIVE_STATUSES]
  )
  if (busy.rowCount) {
    throw new VolumeBackupRefused(
      'A backup of this volume is already in progress',
      'OF_VOLUME_BACKUP_BUSY'
    )
  }
  await client.query(
    `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, expires_at)
     values ($1,$2,'',$3,$4,$5,now() + make_interval(secs => $6::double precision / 1000))`,
    [
      prepared.opId,
      volume.cluster_id,
      volume.volume_id,
      VOLUME_BACKUP_OP_KIND,
      prepared.payload,
      VOLUME_BACKUP_OP_TTL_MS,
    ]
  )
  const { rows } = await client.query(
    `insert into plane_volume_backups
       (id, volume_id, team_id, cluster_id, container_id, volume_name, container_name,
        op_id, kind, status, destination_id, destination_endpoint, destination_bucket,
         destination_region)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,'PENDING',$10,$11,$12,$13)
     returning *`,
    [
      prepared.id,
      volume.volume_id,
      volume.team_id,
      volume.cluster_id,
      volume.container_id,
      volume.name,
      volume.container_name,
      prepared.opId,
      opts.kind,
      prepared.target.id,
      prepared.target.dest.endpoint,
      prepared.target.dest.bucket,
      prepared.target.dest.region,
    ]
  )
  return rows[0] as Row
}

/**
 * Create the backup row and its CONTAINER_VOLUME_BACKUP op atomically.
 * Every refusal is a typed 409 so run-now can report it and the scheduler
 * can record it as a failed attempt.
 */
export async function mintVolumeBackup(
  deps: VolumeBackupDeps,
  volume: VolumeContext,
  opts: MintOptions
) {
  const prepared = await prepareVolumeBackup(deps, deps.pool, volume, opts)
  const client = await deps.pool.connect()
  try {
    await client.query('begin')
    const row = await insertMintedVolumeBackup(client, volume, opts, prepared)
    await client.query('commit')
    return row
  } catch (error) {
    await client.query('rollback').catch(() => undefined)
    // Two concurrent mints: the partial unique index is the final word.
    if ((error as { code?: string }).code === '23505') {
      throw new VolumeBackupRefused(
        'A backup of this volume is already in progress',
        'OF_VOLUME_BACKUP_BUSY'
      )
    }
    throw error
  } finally {
    client.release()
  }
}

// ----------------------------------------------------------- protection

export interface ProtectionChange {
  backupId: string
  volumeId: string
  teamId: string
  protected: boolean
  actor: string
}

/**
 * Protect or unprotect one restore point. Only a successful, not-yet-pruned
 * backup is a restore point worth protecting; a failed attempt cannot be
 * protected. The audit row is written by the route (it needs the request
 * context), so this function only mutates and returns the row.
 */
export async function setVolumeBackupProtected(
  deps: VolumeBackupDeps,
  change: ProtectionChange
): Promise<Row | null> {
  const { rows } = await deps.pool.query(
    `update plane_volume_backups
        set protected=$3,
            protected_at=case when $3 then now() else null end,
            protected_by=case when $3 then $4 else null end
      where id=$1 and volume_id=$2 and deleted_at is null
        and (status='DONE' or not $3)
      returning *`,
    [change.backupId, change.volumeId, change.protected, change.actor]
  )
  return (rows[0] as Row | undefined) ?? null
}

// ----------------------------------------------------------- failure path

export async function notifyVolumeBackupFailed(db: Db, row: Row, outcome: string, error: string) {
  const id = String(row.id)
  await enqueueNotification(
    db,
    {
      type: 'backup.failed',
      teamId: null,
      title: `Volume backup of ${String(row.container_name || row.container_id)}/${String(row.volume_name || row.volume_id)} failed`,
      summary: error,
      data: {
        kind: 'volume',
        backupId: id,
        volumeId: String(row.volume_id),
        volumeName: String(row.volume_name ?? ''),
        containerId: String(row.container_id),
        containerName: String(row.container_name ?? ''),
        teamId: String(row.team_id),
        cellId: String(row.cluster_id),
        outcome,
        error,
      },
      dedupeKey: `volume-backup:${id}`,
    },
    { inTransaction: 'release' in db }
  )
}

const SYSTEM_ACTOR = 'volume-backup-scheduler'

type OrphanedDisposition = Extract<
  RecordedDestinationDisposition,
  { kind: 'orphaned' } | { kind: 'missing' }
>

/**
 * Record, durably and operator-visibly, that a stored copy can no longer be
 * managed through its destination row (the row is gone, or the destination
 * now points at another endpoint). The copy itself stays in the recorded
 * bucket until an operator empties it — flagging it is what keeps the
 * retention/release sweep from reporting it as deleted.
 */
async function flagOrphanedVolumeCopy(
  db: Db,
  row: Row,
  disposition: OrphanedDisposition,
  phase: 'prune' | 'release'
): Promise<void> {
  await insertAuditEvent(db, {
    actorKind: 'system',
    actorId: SYSTEM_ACTOR,
    teamId: String(row.team_id),
    action: 'backup.volume.orphaned_copy',
    resourceKind: 'volume_backup',
    resourceId: String(row.id),
    outcome: 'failed',
    details: {
      phase,
      volumeId: row.volume_id,
      objectKey: row.object_key,
      destinationId: row.destination_id,
      recordedEndpoint: disposition.snapshot.endpoint,
      recordedBucket: disposition.snapshot.bucket,
      reason: disposition.kind === 'missing' ? 'destination-removed' : 'destination-repointed',
    },
  })
  // Rows written before endpoint validation may carry userinfo in the
  // endpoint; the log line never echoes it.
  const loggedEndpoint = disposition.snapshot.endpoint?.replace(
    /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]*(?:@[^\s/?#@]*)*@/gi,
    '$1***@'
  )
  console.warn(
    `[openflare-plane] volume backup ${String(row.id)}: copy ${String(row.object_key)} ` +
      `in destination ${String(row.destination_id)} cannot be managed ` +
      `(s3://${disposition.snapshot.bucket ?? '?'}/${String(row.object_key)} at ` +
      `${loggedEndpoint ?? 'unknown endpoint'}); empty that bucket manually`
  )
}

/**
 * Release what a finished-unsuccessfully backup holds in S3: abort an
 * open multipart upload, or delete an object that was completed but never
 * verified by a DONE ack. Best effort — a failure is retried by the next
 * sweep through the `upload_id` still being set. A copy whose recorded
 * bucket is no longer reachable through the live destination row is
 * flagged as orphaned instead of being released in the wrong bucket.
 */
export async function releaseUpload(
  deps: VolumeBackupDeps,
  row: Row,
  opts: { clear?: boolean } = {}
): Promise<boolean> {
  if (!row.upload_id || !row.object_key) return true
  const target = row.destination_id
    ? await loadDestination(deps.pool, deps.secrets, String(row.destination_id))
    : null
  const disposition = resolveRecordedDestination(row, target)
  if (disposition.kind === 'orphaned' || disposition.kind === 'missing') {
    // No managed delete is possible: flag the copy for manual cleanup, then
    // stop tracking the upload so later sweeps do not retry a delete that
    // can never reach the recorded bucket through the live row.
    await flagOrphanedVolumeCopy(deps.pool, row, disposition, 'release')
  } else {
    try {
      if (row.upload_completed_at)
        await deleteObject(disposition.dest, String(row.object_key), deps.backupS3Transport)
      else
        await abortMultipartUpload(
          disposition.dest,
          String(row.object_key),
          String(row.upload_id),
          deps.backupS3Transport
        )
    } catch {
      return false
    }
  }
  if (opts.clear !== false) {
    await deps.pool.query(
      `update plane_volume_backups
          set upload_id=null, upload_verified_id=null, upload_verified_key=null
        where id=$1 and upload_id=$2 and object_key=$3`,
      [row.id, row.upload_id, row.object_key]
    )
  }
  return true
}

// ------------------------------------------------------------ sweeper tick

export interface VolumeBackupTickResult {
  expired: number
  released: number
  scheduled: number
  refused: number
  pruned: number
  restoresExpired: number
}

/** Active backups whose op can no longer complete: expired op, or an op
 * that left PENDING without the backup row being finalized. */
export async function expireStuckVolumeBackups(deps: VolumeBackupDeps): Promise<number> {
  const { rows } = await deps.pool.query(
    `update plane_volume_backups b
        set status='EXPIRED', finished_at=now(),
            error=coalesce(b.error, 'the cell did not finish this backup before its operation expired')
       from plane_cell_ops o
      where o.id=b.op_id and b.status in ('PENDING','RUNNING','UPLOADING')
        and (o.status<>'PENDING' or (o.expires_at is not null and o.expires_at <= now()))
      returning b.*`
  )
  for (const row of rows as Row[]) {
    await deps.pool.query(
      `update plane_cell_ops set status='EXPIRED', error='volume backup expired', finished_at=clock_timestamp()
        where id=$1 and status='PENDING'`,
      [row.op_id]
    )
    await notifyVolumeBackupFailed(deps.pool, row, 'expired', String(row.error))
  }
  return rows.length
}

/** Retry S3 cleanup for terminal, unsuccessful backups still holding an upload.
 *
 * Each pass claims a bounded batch of the least-recently-attempted rows
 * (never-attempted first, with finished_at/id as stable tie-breakers), so a
 * persistent error on the oldest 50 cannot pin the head of the queue and
 * later healthy objects wait only a bounded number of sweeps. The claim
 * marker keeps concurrent sweeps off the same in-flight batch; failed rows
 * keep `upload_id` and rotate back into the next pass. */
export async function releaseFailedUploads(deps: VolumeBackupDeps): Promise<number> {
  const { rows } = await deps.pool.query(
    `update plane_volume_backups b
        set upload_release_attempted_at = now(),
            upload_release_claimed_at = now()
      where b.id in (
        select id from plane_volume_backups
         where status in ('FAILED','EXPIRED') and upload_id is not null
           and (upload_release_claimed_at is null
                or upload_release_claimed_at <= now() - interval '1 hour')
         order by upload_release_attempted_at asc nulls first,
                  finished_at asc nulls first,
                  id asc
         limit 50
         for update skip locked
      )
     returning b.*, b.upload_release_claimed_at::text as upload_release_claim_token`
  )
  const claimed = rows as Row[]
  const clearClaim = (row: Row) =>
    deps.pool.query(
      `update plane_volume_backups set upload_release_claimed_at=null
        where id=$1 and upload_release_claimed_at=$2::timestamptz`,
      [row.id, row.upload_release_claim_token]
    )
  let released = 0
  let index = 0
  try {
    for (; index < claimed.length; index++) {
      const row = claimed[index]!
      try {
        if (await releaseUpload(deps, row)) released++
      } finally {
        await clearClaim(row).catch(() => undefined)
      }
    }
  } finally {
    // If one row throws, release the rest of the claimed batch from their
    // crash lease immediately instead of parking them for an hour.
    for (const row of claimed.slice(index + 1)) await clearClaim(row).catch(() => undefined)
  }
  return released
}

/**
 * Mint every due scheduled backup and advance its policy. A due policy's
 * advance, operation, backup row and audit event commit together, so a
 * failed or interrupted enqueue leaves the slot due for the next sweep.
 */
export async function scheduleDueVolumeBackups(
  deps: VolumeBackupDeps,
  now = new Date()
): Promise<{ scheduled: number; refused: number }> {
  const { rows } = await deps.pool.query(
    `select p.* from plane_volume_backup_policies p
       join plane_container_volumes v on v.volume_id=p.volume_id
      where p.enabled and p.next_run_at <= $1
        and v.deleted_at is null and v.purged_at is null
        -- A non-terminal migration owns the volume's write and backup
        -- boundary; a scheduled archive must not race its final backup.
        and not exists (
          select 1 from plane_container_migrations m
           where m.container_id=v.container_id
             and m.state not in ('done','rolled-back')
        )
      order by p.next_run_at limit 100`,
    [now]
  )
  let scheduled = 0
  let refused = 0
  const advanceDue = async (db: Db, volumeId: string, next: Date) =>
    db.query(
      `update plane_volume_backup_policies set next_run_at=$2
        where volume_id=$1 and next_run_at <= $3 and enabled`,
      [volumeId, next, now]
    )
  // An unexpected enqueue error rolls its slot back so the policy stays due.
  // That policy is then oldest in the next batch, so failing the whole sweep
  // on it would starve every policy behind it: finish the batch, then surface
  // the first error.
  let firstError: unknown = null
  for (const policy of rows as Row[]) {
    const volumeId = String(policy.volume_id)
    const next = nextRunAt(policy as unknown as PolicyCadence, now)
    const opts: MintOptions = {
      kind: 'scheduled',
      stopContainer: policy.stop_container === true,
      destinationId: policy.destination_id ? String(policy.destination_id) : null,
    }
    const client = await deps.pool.connect()
    try {
      await client.query('begin')
      // Claiming the slot and minting its operation share one transaction.
      // If the enqueue fails or the process stops, the advance rolls back
      // and the policy stays due for the next sweep. The conditional update
      // keeps concurrent replicas from claiming the same slot.
      const advanced = await advanceDue(client, volumeId, next)
      // Another plane replica already advanced this slot past `now`
      // (comparing by equality would break on JS millisecond vs Postgres
      // microsecond).
      if (!advanced.rowCount) {
        await client.query('rollback')
        continue
      }
      const volume = await loadLiveVolume(client, volumeId)
      if (!volume) {
        await client.query('commit')
        continue
      }
      try {
        const prepared = await prepareVolumeBackup(deps, client, volume, opts)
        const row = await insertMintedVolumeBackup(client, volume, opts, prepared)
        await insertAuditEvent(client, {
          actorKind: 'system',
          actorId: SYSTEM_ACTOR,
          teamId: volume.team_id,
          action: 'backup.volume.schedule',
          resourceKind: 'volume',
          resourceId: volume.volume_id,
          details: { backupId: row.id, opId: row.op_id, cellId: volume.cluster_id },
        })
        await client.query('commit')
        scheduled++
      } catch (error) {
        if (
          !(error instanceof VolumeBackupRefused) &&
          !(error instanceof CellCapabilityMissingError)
        ) {
          let rolledBack = true
          await client.query('rollback').catch(() => {
            rolledBack = false
          })
          if (rolledBack && (error as { code?: string }).code === '23505') {
            // A concurrent manual mint took the volume's active slot
            // between the check and insert: skip this slot like the
            // explicit busy refusal and advance the policy.
            await advanceDue(deps.pool, volumeId, next)
            continue
          }
          throw error
        }
        refused++
        // A still-running previous backup is not a failure; anything else
        // is an attempt that could not even start and must be visible.
        if (error instanceof VolumeBackupRefused && error.reason === 'OF_VOLUME_BACKUP_BUSY') {
          await client.query('commit')
          continue
        }
        const { rows: failed } = await client.query(
          `insert into plane_volume_backups
             (id, volume_id, team_id, cluster_id, container_id, volume_name, container_name,
              kind, status, error, finished_at)
           values ($1,$2,$3,$4,$5,$6,$7,'scheduled','FAILED',$8,now()) returning *`,
          [
            'vbk_' + randomBytes(10).toString('hex'),
            volume.volume_id,
            volume.team_id,
            volume.cluster_id,
            volume.container_id,
            volume.name,
            volume.container_name,
            `${error.errorCode}: ${error.message}`,
          ]
        )
        await notifyVolumeBackupFailed(client, failed[0] as Row, 'refused', error.message)
        await client.query('commit')
      }
    } catch (error) {
      await client.query('rollback').catch(() => undefined)
      logPlaneEvent('error', 'scheduled volume backup enqueue failed', {
        details: { volumeId, error: error instanceof Error ? error.message : String(error) },
      })
      firstError ??= error
    } finally {
      client.release()
    }
  }
  if (firstError) throw firstError
  return { scheduled, refused }
}

/**
 * Retention: per volume, a DONE backup is deleted when it is beyond the
 * newest `retention_count`, or older than `retention_days` (0 = off) —
 * except the newest successful backup, which is never deleted, and
 * protected restore points, which no retention rule may touch. Protected
 * backups still occupy a retention slot, so protecting one does not
 * silently multiply stored copies. The rules come from the volume's policy;
 * a volume without one (manual backups only, or purged) keeps its backups
 * until an operator sets a policy.
 */
export async function pruneVolumeBackups(
  deps: VolumeBackupDeps,
  now = new Date()
): Promise<number> {
  const { rows } = await deps.pool.query(
    `select b.*, p.retention_count as keep_count, p.retention_days as keep_days
       from (
         select b.*, row_number() over (partition by b.volume_id order by b.created_at desc, b.id desc) as rn
           from plane_volume_backups b
          where b.status='DONE' and b.deleted_at is null
       ) b
       join plane_volume_backup_policies p on p.volume_id=b.volume_id
      where b.rn > 1
        and not b.protected
        and not exists (
          select 1 from plane_volume_restores r
           where r.backup_id=b.id and r.status = any($2::text[])
        )
        and (b.rn > p.retention_count
             or (p.retention_days > 0 and b.created_at < $1::timestamptz - make_interval(days => p.retention_days)))
      order by b.created_at limit 200`,
    [now, [...RESTORE_PREPARE_ACTIVE]]
  )
  // The victim's current rank inside its volume, recomputed against the
  // live table: newer DONE rows (protected ones included — they occupy
  // retention slots) that order ahead of it, plus one.
  const rankAhead = `select count(*) from plane_volume_backups newer
    where newer.volume_id=victim.volume_id and newer.status='DONE' and newer.deleted_at is null
      and (newer.created_at > victim.created_at
           or (newer.created_at = victim.created_at and newer.id > victim.id))`
  let pruned = 0
  for (const row of rows as Row[]) {
    if (!(await pruneVictim(deps, row, now, rankAhead))) continue
    pruned++
    await insertAuditEvent(deps.pool, {
      actorKind: 'system',
      actorId: SYSTEM_ACTOR,
      teamId: String(row.team_id),
      action: 'backup.volume.prune',
      resourceKind: 'volume_backup',
      resourceId: String(row.id),
      details: { volumeId: row.volume_id, objectKey: row.object_key },
    })
  }
  return pruned
}

/**
 * Claim and delete one retention victim inside a single transaction.
 *
 * The snapshot the sweep selected from is stale by now: the operator may
 * have protected the backup, relaxed or removed the policy, or newer rows
 * may have been deleted, each of which makes the victim ineligible. The
 * claim re-checks all of that and takes the row lock; protection updates
 * require `deleted_at is null`, so they block on that lock and then
 * no-match, and a backup can never end up both protected and pruned.
 *
 * The tombstone only commits after the object is gone, or after the copy
 * has been flagged as orphaned because its recorded bucket is no longer
 * reachable through the live destination row. If the delete fails, the
 * plane crashes, or the connection drops mid-delete, the transaction rolls
 * back and the row stays visible for the next sweep to retry, so a stored
 * object is never left behind a tombstoned row without a flag.
 */
async function pruneVictim(
  deps: VolumeBackupDeps,
  row: Row,
  now: Date,
  rankAhead: string
): Promise<boolean> {
  const client = await deps.pool.connect()
  // The connection is held across the object-store call; losing it there
  // must surface as a failed query, not an unhandled client error.
  let broken: Error | undefined
  const onError = (error: Error) => {
    broken = error
  }
  client.on('error', onError)
  try {
    await client.query('begin')
    const { rows: lockedRows } = await client.query(
      'select * from plane_volume_backups where id=$1 for update',
      [row.id]
    )
    const victim = lockedRows[0] as Row | undefined
    if (!victim || victim.deleted_at != null || victim.protected === true) {
      await client.query('rollback')
      return false
    }
    // Every input to eligibility is read only after the victim row lock is
    // held. A restore admission therefore cannot commit in the middle: it
    // either committed before this lock (and is visible here) or blocks
    // until the delete commits (and then sees the tombstone).
    const { rows: eligibilityRows } = await client.query(
      `select p.retention_count as keep_count, p.retention_days as keep_days,
              (${sqlFragment(rankAhead)}) + 1 as live_rank,
              (p.retention_days > 0
               and victim.created_at < $3::timestamptz - make_interval(days => p.retention_days)) as age_exceeded,
              exists (
                select 1 from plane_volume_restores r
                 where r.backup_id=victim.id and r.status = any($2::text[])
              ) as restore_referenced
         from plane_volume_backups victim
         join plane_volume_backup_policies p on p.volume_id=victim.volume_id
        where victim.id=$1`,
      [row.id, [...RESTORE_PREPARE_ACTIVE], now]
    )
    const eligibility = eligibilityRows[0] as Row | undefined
    const liveRank = eligibility ? Number(eligibility.live_rank) : 1
    const retentionExceeded =
      eligibility != null &&
      (liveRank > Number(eligibility.keep_count) || eligibility.age_exceeded === true)
    if (
      !eligibility ||
      eligibility.restore_referenced === true ||
      liveRank <= 1 ||
      !retentionExceeded
    ) {
      await client.query('rollback')
      return false
    }
    const claimed = await client.query(
      'update plane_volume_backups set deleted_at=now() where id=$1 and deleted_at is null',
      [row.id]
    )
    if (!claimed.rowCount) {
      await client.query('rollback')
      return false
    }
    if (victim.object_key) {
      const target = victim.destination_id
        ? await loadDestination(client, deps.secrets, String(victim.destination_id))
        : null
      const disposition = resolveRecordedDestination(victim, target)
      if (disposition.kind === 'orphaned' || disposition.kind === 'missing') {
        // The copy sits in a bucket the live destination row no longer
        // points at (or the row is gone): deleting through the live row
        // would report success for a bucket the object was never written
        // to. Flag it durably in this transaction, then tombstone the row —
        // the copy stays flagged for manual emptying, not silently pruned.
        await flagOrphanedVolumeCopy(client, victim, disposition, 'prune')
      } else {
        try {
          await deleteObject(disposition.dest, String(victim.object_key), deps.backupS3Transport)
        } catch {
          // ignore: the object is still stored; roll back so the next sweep retries the delete
          await client.query('rollback')
          return false
        }
      }
    }
    await client.query('commit')
    return true
  } catch (error) {
    await client.query('rollback').catch(() => {})
    throw error
  } finally {
    client.removeListener('error', onError)
    client.release(broken)
  }
}

export async function runVolumeBackupTick(
  deps: VolumeBackupDeps,
  now = new Date()
): Promise<VolumeBackupTickResult> {
  const expired = await expireStuckVolumeBackups(deps)
  const released = await releaseFailedUploads(deps)
  const { scheduled, refused } = await scheduleDueVolumeBackups(deps, now)
  const pruned = await pruneVolumeBackups(deps, now)
  const restoresExpired = await expireStuckVolumeRestores(deps.pool)
  return { expired, released, scheduled, refused, pruned, restoresExpired }
}

/** Object key for a new archive: grouped by team and volume for operators
 * browsing the bucket. A fresh upload attempt includes a unique nonce so an
 * earlier attempt's late completion or failure cleanup can never address the
 * object key of the replacement upload. */
export function volumeObjectKey(
  dest: S3Destination,
  row: Row,
  now = new Date(),
  attemptNonce?: string
): string {
  const stamp = now.toISOString().replace(/[:.]/g, '-')
  const nonce = attemptNonce ? `${attemptNonce}-` : ''
  return prefixedKey(
    dest,
    `volumes/${String(row.team_id)}/${String(row.volume_id)}/${stamp}-${nonce}${String(row.id)}.tar.zst.age`
  )
}
