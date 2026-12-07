// Container volume backups (Backups → Apps): wire types from
// /api/v1/backups/volumes* and pure helpers the page and tests share.

export interface VolumeBackupPolicy {
  enabled: boolean
  intervalHours: number | null
  dailyAtUtc: number | null
  stopContainer: boolean
  retentionCount: number
  retentionDays: number
  destinationId: string | null
  nextRunAt: string | null
  updatedAt: string
  updatedBy: string | null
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

/** One-line policy summary for the table: "every 6h · keep 7 / 30d". */
export function policySummary(policy: VolumeBackupPolicy | null): string {
  if (!policy) return 'No policy'
  if (!policy.enabled) return 'Disabled'
  const cadence =
    policy.dailyAtUtc != null
      ? `daily ${pad(policy.dailyAtUtc)}:00 UTC`
      : `every ${policy.intervalHours}h`
  const keep =
    policy.retentionDays > 0
      ? `keep ${policy.retentionCount} / ${policy.retentionDays}d`
      : `keep ${policy.retentionCount}`
  return `${cadence} · ${keep}${policy.stopContainer ? ' · stops container' : ''}`
}

/** Why a volume cannot be backed up right now, or null when it can. */
export function unavailableReason(
  v: BackupableVolume,
  readiness: VolumeBackupReadiness | null
): string | null {
  if (v.deleted) return 'Volume deleted'
  if (!v.capability) return 'Cell does not support volume backups'
  if (readiness && !readiness.encryption) return 'No age recipients configured'
  if (readiness && readiness.destinations.length === 0) return 'No S3 destination'
  return null
}

export interface PolicyForm {
  enabled: boolean
  cadence: 'interval' | 'daily'
  intervalHours: number
  dailyAtUtc: number
  stopContainer: boolean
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
    retentionCount: p?.retentionCount ?? 7,
    retentionDays: p?.retentionDays ?? 0,
    destinationId: p?.destinationId ?? '',
  }
}

const int = (n: unknown) => typeof n === 'number' && Number.isInteger(n)

/** Validate the dialog and build the PUT body, or return the errors. */
export function policyPayload(
  form: PolicyForm,
  volumeIds: string[]
): { body: Record<string, unknown>; errors: [] } | { body: null; errors: string[] } {
  const errors: string[] = []
  if (volumeIds.length === 0) errors.push('Select at least one volume.')
  if (
    form.cadence === 'interval' &&
    !(int(form.intervalHours) && form.intervalHours >= 1 && form.intervalHours <= 720)
  ) {
    errors.push('Interval must be 1–720 hours.')
  }
  if (
    form.cadence === 'daily' &&
    !(int(form.dailyAtUtc) && form.dailyAtUtc >= 0 && form.dailyAtUtc <= 23)
  ) {
    errors.push('Daily hour must be 0–23 (UTC).')
  }
  if (!(int(form.retentionCount) && form.retentionCount >= 1 && form.retentionCount <= 1000)) {
    errors.push('Keep count must be 1–1000.')
  }
  if (!(int(form.retentionDays) && form.retentionDays >= 0 && form.retentionDays <= 3650)) {
    errors.push('Keep days must be 0–3650 (0 = no age limit).')
  }
  if (errors.length) return { body: null, errors }
  return {
    body: {
      volumeIds,
      enabled: form.enabled,
      ...(form.cadence === 'interval'
        ? { intervalHours: form.intervalHours }
        : { dailyAtUtc: form.dailyAtUtc }),
      stopContainer: form.stopContainer,
      retentionCount: form.retentionCount,
      retentionDays: form.retentionDays,
      destinationId: form.destinationId || null,
    },
    errors: [],
  }
}

const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

/**
 * The copyable restore command for one finished backup. Uses the
 * short-lived download URL when the plane presigned one, else the object
 * key as a local file name the operator downloads themselves.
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
  ].join(' \\\n  ')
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

type Blankable = number | string | null | undefined
const blank = (v: Blankable) => v === '' || v == null

/**
 * Settings card: validate the system backup settings form. A blank field
 * stores null — backup-runner then uses its env default for that field.
 */
export function settingsPayload(form: {
  scheduleHours: Blankable
  retentionCount: Blankable
  retentionDays: Blankable
}): { body: Record<string, number | null>; errors: [] } | { body: null; errors: string[] } {
  const errors: string[] = []
  const check = (v: Blankable, min: number, max: number, msg: string) => {
    if (blank(v)) return null
    const n = Number(v)
    if (!(Number.isInteger(n) && n >= min && n <= max)) errors.push(msg)
    return n
  }
  const body = {
    scheduleHours: check(
      form.scheduleHours,
      0,
      720,
      'Interval must be 0–720 hours (0 turns scheduled backups off).'
    ),
    retentionCount: check(form.retentionCount, 1, 1000, 'Keep count must be 1–1000.'),
    retentionDays: check(
      form.retentionDays,
      0,
      3650,
      'Keep days must be 0–3650 (0 = no age limit).'
    ),
  }
  return errors.length ? { body: null, errors } : { body, errors: [] }
}
