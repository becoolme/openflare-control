// Container volume backups (Backups → Apps): wire types from
// /api/v1/backups/volumes* and pure helpers the page and tests share.

export interface VolumeBackupPolicy {
  enabled: boolean
  intervalHours: number | null
  dailyAtUtc: number | null
  stopContainer: boolean
  beforeDeploy: boolean
  beforeDeployMode: 'always' | 'image-major'
  retentionCount: number
  retentionDays: number
  destinationId: string | null
  nextRunAt: string | null
  updatedAt: string
  updatedBy: string | null
}

export interface PayloadFacts {
  description: string
  needsLiveContainer: boolean
  restartAfterWrite: boolean
  consistencyMode: string
  restore: {
    strategy: 'volume-swap' | 'logical-import'
    validation: string
    stage: 'docker-volume' | 'database'
  }
}

export interface VolumeBackup {
  id: string
  volumeId: string
  teamId: string
  cellId: string
  containerId: string
  volumeName: string
  containerName: string
  kind: string
  status: string
  destinationId: string | null
  objectKey: string | null
  bytes: number | null
  sha256: string | null
  stoppedContainer: boolean | null
  error: string | null
  errorCode: string | null
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  deletedAt: string | null
  protected: boolean
  protectedAt: string | null
  protectedBy: string | null
  payloadKind: string
  payloadFacts: PayloadFacts
  downloadUrl?: string | null
}

export interface BackupableVolume {
  volumeId: string
  teamId: string
  cellId: string
  containerId: string
  containerName: string
  name: string
  sizeGb: number
  /** On-disk usage last reported by the cell; null before the first report. */
  usedBytes?: number | null
  usedBytesAt?: string | null
  mountPath: string | null
  templateId: string | null
  deleted: boolean
  purged: boolean
  capability: boolean
  defaultStopContainer: boolean
  policy: VolumeBackupPolicy | null
  lastBackup: VolumeBackup | null
  lastSuccessAt: string | null
  active: boolean
}

export interface VolumeBackupReadiness {
  encryption: boolean
  destinations: { id: string; name: string }[]
}

export interface BackupSettings {
  scheduleHours: number | null
  retentionCount: number | null
  retentionDays: number | null
  updatedAt: string | null
}

const pad = (n: number) => String(n).padStart(2, '0')

export type MessageTranslator = (key: string, params?: Record<string, string | number>) => string

/** One-line policy summary for the table: "every 6h · keep 7 / 30d". */
export function policySummary(policy: VolumeBackupPolicy | null, t?: MessageTranslator): string {
  if (!policy) return t ? t('volumeBackups.policy.none') : 'No policy'
  if (!policy.enabled) return t ? t('volumeBackups.policy.disabled') : 'Disabled'
  const cadence =
    policy.dailyAtUtc != null
      ? t
        ? t('volumeBackups.policy.daily', { time: `${pad(policy.dailyAtUtc)}:00` })
        : `daily ${pad(policy.dailyAtUtc)}:00 UTC`
      : t
        ? t('volumeBackups.policy.interval', { hours: policy.intervalHours ?? '' })
        : `every ${policy.intervalHours}h`
  const keep =
    policy.retentionDays > 0
      ? t
        ? t('volumeBackups.policy.keepDays', {
            count: policy.retentionCount,
            days: policy.retentionDays,
          })
        : `keep ${policy.retentionCount} / ${policy.retentionDays}d`
      : t
        ? t('volumeBackups.policy.keep', { count: policy.retentionCount })
        : `keep ${policy.retentionCount}`
  const gate = policy.beforeDeploy
    ? t
      ? t(
          policy.beforeDeployMode === 'image-major'
            ? 'volumeBackups.policy.summary.beforeMajor'
            : 'volumeBackups.policy.summary.beforeDeploy'
        )
      : `backup before ${policy.beforeDeployMode === 'image-major' ? 'major upgrades' : 'deploys'}`
    : ''
  const stops = policy.stopContainer
    ? t
      ? t('volumeBackups.policy.stopsContainer')
      : 'stops container'
    : ''
  if (!t) return [cadence, keep, stops, gate].filter(Boolean).join(' · ')
  const key =
    stops && gate
      ? 'volumeBackups.policy.summaryStopsGate'
      : stops
        ? 'volumeBackups.policy.summaryStops'
        : gate
          ? 'volumeBackups.policy.summaryGate'
          : 'volumeBackups.policy.summaryBase'
  return t(key, { cadence, keep, stops, gate })
}

/** Why a volume cannot be backed up right now, or null when it can. */
export function unavailableReason(
  v: BackupableVolume,
  readiness: VolumeBackupReadiness | null,
  t?: MessageTranslator
): string | null {
  if (v.deleted) return t ? t('volumeBackups.unavailable.deleted') : 'Volume deleted'
  if (!v.capability)
    return t ? t('volumeBackups.unavailable.capability') : 'Cell does not support volume backups'
  if (readiness && !readiness.encryption)
    return t ? t('volumeBackups.unavailable.encryption') : 'No age recipients configured'
  if (readiness && readiness.destinations.length === 0)
    return t ? t('volumeBackups.unavailable.destination') : 'No S3 destination'
  return null
}

export interface PolicyForm {
  enabled: boolean
  cadence: 'interval' | 'daily'
  intervalHours: number
  dailyAtUtc: number
  stopContainer: boolean
  beforeDeploy: boolean
  beforeDeployMode: 'always' | 'image-major'
  retentionCount: number
  retentionDays: number
  destinationId: string
}

/** Dialog defaults: the first selected volume's policy, else sane defaults. */
export function policyFormFrom(volumes: BackupableVolume[]): PolicyForm {
  const p = volumes.find((v) => v.policy)?.policy ?? null
  return {
    enabled: p ? p.enabled : true,
    cadence: p?.dailyAtUtc != null ? 'daily' : 'interval',
    intervalHours: p?.intervalHours ?? 24,
    dailyAtUtc: p?.dailyAtUtc ?? 3,
    // Stop-container defaults per template (on for postgres/redis); a mixed
    // selection follows "any database in it", the safe side.
    stopContainer: p ? p.stopContainer : volumes.some((v) => v.defaultStopContainer),
    beforeDeploy: p?.beforeDeploy ?? false,
    beforeDeployMode: p?.beforeDeployMode ?? 'always',
    retentionCount: p?.retentionCount ?? 7,
    retentionDays: p?.retentionDays ?? 0,
    destinationId: p?.destinationId ?? '',
  }
}

const int = (n: unknown) => typeof n === 'number' && Number.isInteger(n)

export type PolicyFieldErrorKey =
  'intervalHours' | 'dailyAtUtc' | 'retentionCount' | 'retentionDays' | 'beforeDeployMode'
export type SettingsFieldErrorKey = 'scheduleHours' | 'retentionCount' | 'retentionDays'
type FieldErrors<K extends string> = Partial<Record<K, string>>
type ValidationResult<Body, K extends string> =
  | { body: Body; errors: []; fieldErrors: FieldErrors<K> }
  | { body: null; errors: string[]; fieldErrors: FieldErrors<K> }

function fieldError<K extends string>(
  fieldErrors: FieldErrors<K>,
  errors: string[],
  field: K,
  message: string
) {
  fieldErrors[field] = message
  errors.push(message)
}

/** Validate the dialog and build the PUT body, or return the errors. */
export function policyPayload(
  form: PolicyForm,
  volumeIds: string[],
  t?: MessageTranslator
): ValidationResult<Record<string, unknown>, PolicyFieldErrorKey> {
  const errors: string[] = []
  const fieldErrors: FieldErrors<PolicyFieldErrorKey> = {}
  const text = (key: string, fallback: string) => (t ? t(key) : fallback)
  if (volumeIds.length === 0)
    errors.push(text('volumeBackups.error.selectVolume', 'Select at least one volume.'))
  if (
    form.cadence === 'interval' &&
    !(int(form.intervalHours) && form.intervalHours >= 1 && form.intervalHours <= 720)
  ) {
    fieldError(
      fieldErrors,
      errors,
      'intervalHours',
      text('volumeBackups.error.intervalHours', 'Interval must be 1–720 hours.')
    )
  }
  if (
    form.cadence === 'daily' &&
    !(int(form.dailyAtUtc) && form.dailyAtUtc >= 0 && form.dailyAtUtc <= 23)
  ) {
    fieldError(
      fieldErrors,
      errors,
      'dailyAtUtc',
      text('volumeBackups.error.dailyHour', 'Daily hour must be 0–23 (UTC).')
    )
  }
  if (!(int(form.retentionCount) && form.retentionCount >= 1 && form.retentionCount <= 1000)) {
    fieldError(
      fieldErrors,
      errors,
      'retentionCount',
      text('volumeBackups.error.retentionCount', 'Keep count must be 1–1000.')
    )
  }
  if (!(int(form.retentionDays) && form.retentionDays >= 0 && form.retentionDays <= 3650)) {
    fieldError(
      fieldErrors,
      errors,
      'retentionDays',
      text('volumeBackups.error.retentionDays', 'Keep days must be 0–3650 (0 = no age limit).')
    )
  }
  if (form.beforeDeployMode !== 'always' && form.beforeDeployMode !== 'image-major') {
    fieldError(
      fieldErrors,
      errors,
      'beforeDeployMode',
      text('volumeBackups.error.beforeDeployMode', 'Choose when a backup runs before a deploy.')
    )
  }
  if (errors.length) return { body: null, errors, fieldErrors }
  return {
    body: {
      volumeIds,
      enabled: form.enabled,
      ...(form.cadence === 'interval'
        ? { intervalHours: form.intervalHours }
        : { dailyAtUtc: form.dailyAtUtc }),
      stopContainer: form.stopContainer,
      beforeDeploy: form.beforeDeploy,
      beforeDeployMode: form.beforeDeployMode,
      retentionCount: form.retentionCount,
      retentionDays: form.retentionDays,
      destinationId: form.destinationId || null,
    },
    errors: [],
    fieldErrors: {},
  }
}

const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

/** File name of the staged-restore plan, deterministic per backup so the
 * apply command from the console matches what prepare wrote. */
export const restorePlanName = (b: Pick<VolumeBackup, 'id'>) => `restore-plan-${b.id}.json`

/**
 * Phase one of a staged restore: download, verify, decrypt and extract into
 * a temporary volume, validating the result. Nothing the running workload
 * sees is touched. The apply command is handed out separately.
 */
export function restoreCommand(b: VolumeBackup): string | null {
  if (b.status !== 'DONE' || !b.sha256 || b.deletedAt) return null
  const source = b.downloadUrl ?? (b.objectKey ? b.objectKey.split('/').pop()! : null)
  if (!source) return null
  return [
    'sudo ./scripts/restore-volume.sh',
    shellQuote(source),
    `--sha256 ${b.sha256}`,
    '--identity /path/to/age-key.txt',
    `--volume-id ${b.volumeId}`,
    '--prepare',
    `--plan-out ${shellQuote(restorePlanName(b))}`,
  ].join(' \\\n  ')
}

/**
 * Phase two: the explicit confirmation step. The workload must already be
 * stopped; apply snapshots the current volume to an automatic pre-restore
 * backup, swaps the staged copy in, and rolls back on failure.
 */
export function restoreApplyCommand(b: Pick<VolumeBackup, 'id'>): string {
  return [
    'sudo ./scripts/restore-volume.sh',
    '--apply',
    `--plan ${shellQuote(restorePlanName(b))}`,
    '--confirm',
  ].join(' \\\n  ')
}

/** Whether the plane can admit this backup as a restore source. */
export function restorableBackup(
  b: Pick<VolumeBackup, 'status' | 'deletedAt' | 'objectKey' | 'destinationId' | 'sha256' | 'bytes'>
): boolean {
  return (
    b.status === 'DONE' &&
    !b.deletedAt &&
    !!b.objectKey &&
    !!b.destinationId &&
    !!b.sha256 &&
    b.bytes != null
  )
}

/** Verification evidence a cell returns for a restore prepare/apply. */
export function restoreEvidence(result: unknown): {
  bytes: number | null
  fileCount: number | null
  preRestoreVolume: string | null
} {
  const r = result && typeof result === 'object' ? (result as Record<string, unknown>) : {}
  return {
    bytes: typeof r.bytes === 'number' ? r.bytes : null,
    fileCount: typeof r.fileCount === 'number' ? r.fileCount : null,
    preRestoreVolume: typeof r.preRestoreVolume === 'string' ? r.preRestoreVolume : null,
  }
}

/** Failure text with the code split off: { code, message }. */
export function backupFailure(
  b: Pick<VolumeBackup, 'error' | 'errorCode'>
): { code: string | null; message: string } | null {
  if (!b.error) return null
  const code = b.errorCode
  const message =
    code && b.error.startsWith(`${code}:`) ? b.error.slice(code.length + 1).trim() : b.error
  return { code, message }
}

export const backupStatusTone = (status: string) =>
  status === 'DONE' ? 'ok' : status === 'FAILED' || status === 'EXPIRED' ? 'err' : ''

const VOLUME_BACKUP_STATUS_KEYS: Record<string, string> = {
  PENDING: 'volumeBackups.status.PENDING',
  RUNNING: 'volumeBackups.status.RUNNING',
  UPLOADING: 'volumeBackups.status.UPLOADING',
  DONE: 'volumeBackups.status.DONE',
  FAILED: 'volumeBackups.status.FAILED',
  EXPIRED: 'volumeBackups.status.EXPIRED',
}

/** Operator-facing volume-backup status. Unknown future statuses keep the
 * existing lowercase wire rendering rather than exposing a translation key. */
export function volumeBackupStatusLabel(status: string, t?: MessageTranslator): string {
  const fallback = status.toLowerCase()
  const key = VOLUME_BACKUP_STATUS_KEYS[status]
  return t && key ? t(key) : fallback
}

const VOLUME_BACKUP_KIND_KEYS: Record<string, string> = {
  manual: 'volumeBackups.kind.manual',
  scheduled: 'volumeBackups.kind.scheduled',
  'pre-deploy': 'volumeBackups.kind.preDeploy',
  'host-change': 'volumeBackups.kind.hostChange',
  migration: 'volumeBackups.kind.migration',
}

/** Operator-facing backup kind, with unknown future kinds left in wire form. */
export function volumeBackupKindLabel(kind: string, t?: MessageTranslator): string {
  const key = VOLUME_BACKUP_KIND_KEYS[kind]
  return t && key ? t(key) : kind
}

const VOLUME_RESTORE_STATUS_KEYS: Record<string, string> = {
  PREPARE_PENDING: 'volumeRestore.status.PREPARE_PENDING',
  PREPARING: 'volumeRestore.status.PREPARING',
  READY: 'volumeRestore.status.READY',
  APPLY_PENDING: 'volumeRestore.status.APPLY_PENDING',
  APPLYING: 'volumeRestore.status.APPLYING',
  DONE: 'volumeRestore.status.DONE',
  FAILED: 'volumeRestore.status.FAILED',
  EXPIRED: 'volumeRestore.status.EXPIRED',
}

/** Operator-facing staged-restore status. Unknown future statuses keep the
 * existing lowercase wire rendering with underscores expanded to spaces. */
export function volumeRestoreStatusLabel(status: string, t?: MessageTranslator): string {
  const fallback = status.toLowerCase().replaceAll('_', ' ')
  const key = VOLUME_RESTORE_STATUS_KEYS[status]
  return t && key ? t(key) : fallback
}

type Blankable = number | string | null | undefined
const blank = (v: Blankable) => v === '' || v == null

/**
 * Settings card: validate the system backup settings form. A blank field
 * stores null — backup-runner then uses its env default for that field.
 */
export function settingsPayload(
  form: {
    scheduleHours: Blankable
    retentionCount: Blankable
    retentionDays: Blankable
  },
  t?: MessageTranslator
): ValidationResult<Record<string, number | null>, SettingsFieldErrorKey> {
  const errors: string[] = []
  const fieldErrors: FieldErrors<SettingsFieldErrorKey> = {}
  const text = (key: string, fallback: string) => (t ? t(key) : fallback)
  const check = (
    field: SettingsFieldErrorKey,
    v: Blankable,
    min: number,
    max: number,
    msg: string
  ) => {
    if (blank(v)) return null
    const n = Number(v)
    if (!(Number.isInteger(n) && n >= min && n <= max)) fieldError(fieldErrors, errors, field, msg)
    return n
  }
  const body = {
    scheduleHours: check(
      'scheduleHours',
      form.scheduleHours,
      0,
      720,
      text(
        'backupSettings.error.scheduleHours',
        'Interval must be 0–720 hours (0 turns scheduled backups off).'
      )
    ),
    retentionCount: check(
      'retentionCount',
      form.retentionCount,
      1,
      1000,
      text('backupSettings.error.retentionCount', 'Keep count must be 1–1000.')
    ),
    retentionDays: check(
      'retentionDays',
      form.retentionDays,
      0,
      3650,
      text('backupSettings.error.retentionDays', 'Keep days must be 0–3650 (0 = no age limit).')
    ),
  }
  return errors.length ? { body: null, errors, fieldErrors } : { body, errors: [], fieldErrors: {} }
}
