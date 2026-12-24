/** Durable Object pre-deploy snapshot contract helpers. The plane validates
 * cell acknowledgements before exposing them; these parsers are the console's
 * last guard so a malformed op result can never be rendered as a restore
 * estimate or success receipt. */

export interface DoPreDeploySnapshot {
  epoch: number
  seq: number
  manifest: string
  files: number
  bytes: number
  snapshotAtMs: number
  pinnedAtMs: number
  expiresAtMs: number
  replacedVersion: string
  version: string
  writesLostMs: number
  writesLostMsAtMs: number
}

export interface DoPreDeployRestoreConfirmation {
  confirmationRequired: true
  writesLostMs: number
  snapshotAtMs: number
  replacedVersion: string
  version: string
}

export interface DoPreDeployRestored {
  epoch: number
  seq: number
  manifest: string
  writesLostMs: number
  replacedVersion: string
  version: string
  fencedEpoch: number
  resumedEpoch: number | null
  backupKept: boolean
}

const DATE_RANGE_MS = 8_640_000_000_000_000
const unsigned = (value: unknown, inDateRange = false): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= 0 &&
  value <= Number.MAX_SAFE_INTEGER &&
  (!inDateRange || value <= DATE_RANGE_MS)
const unsigned32 = (value: unknown): value is number => unsigned(value) && value <= 4_294_967_295
const text = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 1024
// Runtime identifiers use the compute.desired charset and are never empty.
const versionText = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 128 && /^[A-Za-z0-9_.:-]+$/.test(value)
const manifestMatches = (manifest: string, epoch: number, seq: number): boolean => {
  const match = /^do\/[0-9a-f]{64}\/([0-9]+)\/snap-([0-9]+)\.json$/.exec(manifest)
  return match?.[1] === String(epoch) && match?.[2] === String(seq)
}
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => {
  const actual = Object.keys(value)
  return actual.length === keys.length && actual.every((key) => keys.includes(key))
}

export function parseDoPreDeploySnapshot(value: unknown): DoPreDeploySnapshot | null {
  if (!record(value)) return null
  if (
    !exactKeys(value, [
      'epoch',
      'seq',
      'manifest',
      'files',
      'bytes',
      'snapshotAtMs',
      'pinnedAtMs',
      'expiresAtMs',
      'replacedVersion',
      'version',
      'writesLostMs',
      'writesLostMsAtMs',
    ])
  )
    return null
  if (
    !unsigned(value.epoch) ||
    !unsigned(value.seq) ||
    !text(value.manifest) ||
    !unsigned32(value.files) ||
    !unsigned(value.bytes) ||
    !unsigned(value.snapshotAtMs, true) ||
    !unsigned(value.pinnedAtMs, true) ||
    !unsigned(value.expiresAtMs, true) ||
    !versionText(value.replacedVersion) ||
    !versionText(value.version) ||
    !unsigned(value.writesLostMs) ||
    !unsigned(value.writesLostMsAtMs, true)
  )
    return null
  if (
    value.writesLostMsAtMs - value.snapshotAtMs !== value.writesLostMs ||
    value.pinnedAtMs < value.snapshotAtMs ||
    value.expiresAtMs <= value.pinnedAtMs ||
    !manifestMatches(value.manifest, value.epoch, value.seq)
  )
    return null
  return {
    epoch: value.epoch,
    seq: value.seq,
    manifest: value.manifest,
    files: value.files,
    bytes: value.bytes,
    snapshotAtMs: value.snapshotAtMs,
    pinnedAtMs: value.pinnedAtMs,
    expiresAtMs: value.expiresAtMs,
    replacedVersion: value.replacedVersion,
    version: value.version,
    writesLostMs: value.writesLostMs,
    writesLostMsAtMs: value.writesLostMsAtMs,
  }
}

export function parseDoPreDeployListResult(value: unknown): DoPreDeploySnapshot[] | null {
  if (
    !record(value) ||
    !exactKeys(value, ['snapshots']) ||
    !Array.isArray(value.snapshots) ||
    value.snapshots.length > 32
  )
    return null
  const snapshots: DoPreDeploySnapshot[] = []
  const identities = new Set<string>()
  for (const item of value.snapshots) {
    const parsed = parseDoPreDeploySnapshot(item)
    if (!parsed) return null
    const identity = `${parsed.epoch}/${parsed.seq}`
    if (identities.has(identity)) return null
    identities.add(identity)
    snapshots.push(parsed)
  }
  return snapshots
}

export function parseDoPreDeployRestoreConfirmation(
  value: unknown
): DoPreDeployRestoreConfirmation | null {
  if (!record(value)) return null
  if (
    !exactKeys(value, [
      'confirmationRequired',
      'writesLostMs',
      'snapshotAtMs',
      'replacedVersion',
      'version',
    ]) ||
    value.confirmationRequired !== true ||
    !unsigned(value.writesLostMs) ||
    !unsigned(value.snapshotAtMs, true) ||
    !versionText(value.replacedVersion) ||
    !versionText(value.version)
  )
    return null
  return {
    confirmationRequired: true,
    writesLostMs: value.writesLostMs,
    snapshotAtMs: value.snapshotAtMs,
    replacedVersion: value.replacedVersion,
    version: value.version,
  }
}

export function parseDoPreDeployRestored(value: unknown): DoPreDeployRestored | null {
  if (!record(value)) return null
  const keys = Object.keys(value)
  const required = [
    'epoch',
    'seq',
    'manifest',
    'writesLostMs',
    'replacedVersion',
    'version',
    'fencedEpoch',
    'backupKept',
  ]
  const allowed = [...required, 'resumedEpoch']
  if (
    !required.every((key) => keys.includes(key)) ||
    !keys.every((key) => allowed.includes(key)) ||
    !unsigned(value.epoch) ||
    !unsigned(value.seq) ||
    !text(value.manifest) ||
    !manifestMatches(value.manifest, value.epoch, value.seq) ||
    !unsigned(value.writesLostMs) ||
    !versionText(value.replacedVersion) ||
    !versionText(value.version) ||
    !unsigned(value.fencedEpoch) ||
    !(value.resumedEpoch === undefined || unsigned(value.resumedEpoch)) ||
    typeof value.backupKept !== 'boolean'
  )
    return null
  return {
    epoch: value.epoch,
    seq: value.seq,
    manifest: value.manifest,
    writesLostMs: value.writesLostMs,
    replacedVersion: value.replacedVersion,
    version: value.version,
    fencedEpoch: value.fencedEpoch,
    resumedEpoch: value.resumedEpoch === undefined ? null : value.resumedEpoch,
    backupKept: value.backupKept,
  }
}

/** The confirmation does not carry the probe's wall-clock time separately:
 * the runtime calculates writesLostMs as probe-time minus snapshot time. A
 * contradictory huge duration cannot be rendered as a valid Date; the
 * dialog renders the absent-value dash instead. */
export function confirmationAsOfMs(confirmation: DoPreDeployRestoreConfirmation): number | null {
  const atMs = confirmation.snapshotAtMs + confirmation.writesLostMs
  return Number.isSafeInteger(atMs) && atMs <= DATE_RANGE_MS ? atMs : null
}
