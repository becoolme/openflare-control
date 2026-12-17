import { readFileSync } from 'node:fs'

const readSecretFile = (path, name) => {
  const value = readFileSync(path, 'utf8').trim()
  if (!value) throw new Error(`${name} is empty`)
  return value
}

/** File-first secret resolution, same contract as every OpenFlare service. */
const envSecret = (name, env) => {
  const file = env[`${name}_FILE`]
  if (file) return readSecretFile(file, `${name}_FILE`)
  return env[name] ?? ''
}

// The compose deployment mounts the Postgres password as a file-backed secret
// under BACKUP_PG_PASSWORD_FILE. PGPASSWORD_FILE/PGPASSWORD remain accepted
// for existing standalone installer setups, but never override a configured
// file; an empty configured file fails closed instead of falling back.
const pgPasswordSecret = (env) => {
  if (env.BACKUP_PG_PASSWORD_FILE) {
    return readSecretFile(env.BACKUP_PG_PASSWORD_FILE, 'BACKUP_PG_PASSWORD_FILE')
  }
  if (env.PGPASSWORD_FILE) return readSecretFile(env.PGPASSWORD_FILE, 'PGPASSWORD_FILE')
  return env.PGPASSWORD ?? ''
}

// Wedged backup children must not hold the single-flight runner forever. The
// defaults are deliberately far beyond healthy runtimes; operators with very
// large installations can raise them in deployment configuration. Zero is not
// accepted: every child keeps a finite deadline.
export const BACKUP_PG_DUMP_TIMEOUT_DEFAULT_MS = 60 * 60_000
export const BACKUP_ARCHIVE_TIMEOUT_DEFAULT_MS = 6 * 60 * 60_000
// Fast-fail budgets for the two pg_dump phases that otherwise burn the whole
// dump deadline doing nothing: a connect is a network operation measured in
// seconds, and a lock wait means another transaction holds the schema, not
// that this database needs hours to read. PGCONNECT_TIMEOUT is whole seconds;
// the millisecond budget is rounded up so it never truncates to zero.
export const BACKUP_PG_CONNECT_TIMEOUT_DEFAULT_MS = 30_000
export const BACKUP_PG_LOCK_TIMEOUT_DEFAULT_MS = 5 * 60_000
// Absolute wall-clock budget for one local backup pipeline, dump start to
// published artifact. The default exceeds the sum of the per-phase defaults
// (1h dump + 6h archive, plus margin for checksum and publish), so it never
// clips a run that is healthy under the default phase budgets; it exists for
// the phases that carry no budget of their own and as the master cap an
// operator can lower without retuning every phase. Operators who raise a
// phase budget beyond this ceiling must raise it too.
export const BACKUP_JOB_TIMEOUT_DEFAULT_MS = 8 * 60 * 60_000
const BACKUP_JOB_TIMEOUT_MIN_MS = 60_000
const BACKUP_JOB_TIMEOUT_MAX_MS = 7 * 24 * 60 * 60_000
const BACKUP_TIMEOUT_MIN_MS = 1000
const BACKUP_TIMEOUT_MAX_MS = 24 * 60 * 60_000
const BACKUP_CONNECT_TIMEOUT_MAX_MS = 10 * 60_000

const booleanFlag = (value, name) => {
  if (value === undefined || value === '') return false
  if (value === '1') return true
  if (value === '0') return false
  throw new Error(`${name} must be 1 or 0`)
}

const integerInRange = (value, name, fallback, min, max) => {
  if (value === undefined || value === '') return fallback
  if (!/^[0-9]+$/.test(value)) throw new Error(`${name} must be an integer`)
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be between ${min} and ${max}`)
  }
  return parsed
}

// age recipients: native X25519 (`age1…`, bech32 lowercase) or an SSH public
// key age accepts directly. Plugin recipients (`age1yubikey1…`) match the
// first shape; the startup self-check in server.mjs is what proves age can
// actually use them.
const AGE_RECIPIENT = /^(?:age1[0-9a-z]{58,}|ssh-(?:ed25519|rsa) [A-Za-z0-9+/]+={0,2})$/

/**
 * Parse an age recipient list. Accepts newlines or commas as separators,
 * ignores blank lines and `#` comments (the recipients-file format age
 * itself uses), and strips an SSH key's trailing comment — age does not need
 * it and a comment may contain anything. Exported for the tests.
 */
export function parseAgeRecipients(raw) {
  const out = []
  for (const piece of String(raw ?? '').split(/[\n,]/)) {
    const line = piece.trim()
    if (!line || line.startsWith('#')) continue
    const recipient = line.startsWith('ssh-') ? line.split(/\s+/).slice(0, 2).join(' ') : line
    if (/^AGE-SECRET-KEY-/i.test(recipient)) {
      // Never echo any part of an identity into logs.
      throw new Error(
        'BACKUP_AGE_RECIPIENTS: holds an age identity (AGE-SECRET-KEY-…); configure the public recipient only and keep the identity offline'
      )
    }
    if (!AGE_RECIPIENT.test(recipient)) {
      throw new Error(
        `BACKUP_AGE_RECIPIENTS: not an age recipient: ${recipient.slice(0, 24)}… (expected age1… or ssh-ed25519/ssh-rsa public key)`
      )
    }
    if (!out.includes(recipient)) out.push(recipient)
  }
  return out
}

/**
 * backup-runner configuration. The runner holds exactly the credentials its
 * job requires and no more: the scoped plane backup token (queue access),
 * the postgres password (pg_dump). Upload destinations arrive at execution time from the plane — they are database rows, not env config.
 * It has no docker socket and no host access beyond the two read-only state
 * mounts — the backup target directory is the only writable path.
 */
export function loadConfig(env = process.env) {
  const planeUrl = (env.PLANE_URL ?? 'http://plane:8787').replace(/\/+$/, '')
  if (!/^https?:\/\//.test(planeUrl)) throw new Error('PLANE_URL must be http(s)')

  const backupToken = envSecret('BACKUP_TOKEN', env)
  if (!backupToken) throw new Error('BACKUP_TOKEN_FILE/BACKUP_TOKEN is required')
  if (backupToken.length < 32) throw new Error('BACKUP_TOKEN must be at least 32 characters')

  const pgPassword = pgPasswordSecret(env)
  if (!pgPassword) {
    throw new Error('BACKUP_PG_PASSWORD_FILE/PGPASSWORD_FILE/PGPASSWORD is required')
  }

  const backupDir = env.BACKUP_DIR ?? '/backups'
  const stateDir = env.OPENFLARE_STATE_DIR ?? '/state'

  // Archive encryption. The artifact holds the installer state — including
  // PLANE_SECRETS_KEY next to the ciphertexts it decrypts, and the snapshot
  // signing key — so an unencrypted artifact is a full compromise for anyone
  // who reads it. Only PUBLIC recipients live here: the runner can seal a
  // backup but never open one, so neither this host nor an offsite bucket
  // holds anything that decrypts the archive. The identity stays offline
  // with the operator and is only needed by scripts/restore.sh.
  const ageRecipients = parseAgeRecipients(envSecret('BACKUP_AGE_RECIPIENTS', env))

  // Secure by default: without a recipient the archive would carry the master
  // key in plaintext, so the runner refuses to write any artifact. This override
  // is the only way to accept that trade-off, and it must be explicit.
  const allowPlaintext = booleanFlag(env.BACKUP_ALLOW_PLAINTEXT, 'BACKUP_ALLOW_PLAINTEXT')

  // Group that may read finished artifacts: the plane's, so it can stream
  // downloads from its read-only mount of the backup volume. Unset keeps
  // artifacts readable by the runner alone.
  const artifactGid = integerInRange(
    env.BACKUP_ARTIFACT_GID,
    'BACKUP_ARTIFACT_GID',
    null,
    0,
    2 ** 31 - 2
  )

  return {
    planeUrl,
    backupToken,
    backupDir,
    stateDir,
    ageRecipients,
    allowPlaintext,
    artifactGid,
    ageBin: env.BACKUP_AGE_BIN || 'age',
    pg: {
      host: env.PGHOST ?? 'postgres',
      port: integerInRange(env.PGPORT, 'PGPORT', 5432, 1, 65535),
      user: env.PGUSER ?? 'of',
      database: env.PGDATABASE ?? 'of_plane',
      password: pgPassword,
    },
    pollIntervalMs: integerInRange(
      env.BACKUP_POLL_INTERVAL_MS,
      'BACKUP_POLL_INTERVAL_MS',
      3000,
      500,
      60_000
    ),
    // Scheduled cadence in hours; 0 disables the timer (manual/pre-upgrade
    // jobs still run). Restarting the service restarts the cadence — a
    // slightly early extra backup is harmless, retention bounds storage.
    scheduleHours: integerInRange(
      env.BACKUP_SCHEDULE_HOURS,
      'BACKUP_SCHEDULE_HOURS',
      24,
      0,
      24 * 30
    ),
    // Retention: keep at most this many artifact files; anything older is
    // unlinked and its row dropped. Failure rows prune with the same count.
    retentionCount: integerInRange(
      env.BACKUP_RETENTION_COUNT,
      'BACKUP_RETENTION_COUNT',
      14,
      1,
      1000
    ),
    // Retention by age in days; 0 disables the age rule. Either rule prunes,
    // the newest artifact always survives.
    retentionDays: integerInRange(env.BACKUP_RETENTION_DAYS, 'BACKUP_RETENTION_DAYS', 0, 0, 3650),
    // Wall-clock bounds for the two local execution phases. These are wedge
    // bounds, not healthy-operation targets: a child that is making progress
    // still gets hours, while one stuck in a read cannot block every later
    // backup indefinitely.
    pgDumpTimeoutMs: integerInRange(
      env.BACKUP_PG_DUMP_TIMEOUT_MS,
      'BACKUP_PG_DUMP_TIMEOUT_MS',
      BACKUP_PG_DUMP_TIMEOUT_DEFAULT_MS,
      BACKUP_TIMEOUT_MIN_MS,
      BACKUP_TIMEOUT_MAX_MS
    ),
    archiveTimeoutMs: integerInRange(
      env.BACKUP_ARCHIVE_TIMEOUT_MS,
      'BACKUP_ARCHIVE_TIMEOUT_MS',
      BACKUP_ARCHIVE_TIMEOUT_DEFAULT_MS,
      BACKUP_TIMEOUT_MIN_MS,
      BACKUP_TIMEOUT_MAX_MS
    ),
    pgConnectTimeoutMs: integerInRange(
      env.BACKUP_PG_CONNECT_TIMEOUT_MS,
      'BACKUP_PG_CONNECT_TIMEOUT_MS',
      BACKUP_PG_CONNECT_TIMEOUT_DEFAULT_MS,
      BACKUP_TIMEOUT_MIN_MS,
      BACKUP_CONNECT_TIMEOUT_MAX_MS
    ),
    pgLockTimeoutMs: integerInRange(
      env.BACKUP_PG_LOCK_TIMEOUT_MS,
      'BACKUP_PG_LOCK_TIMEOUT_MS',
      BACKUP_PG_LOCK_TIMEOUT_DEFAULT_MS,
      BACKUP_TIMEOUT_MIN_MS,
      BACKUP_TIMEOUT_MAX_MS
    ),
    jobTimeoutMs: integerInRange(
      env.BACKUP_JOB_TIMEOUT_MS,
      'BACKUP_JOB_TIMEOUT_MS',
      BACKUP_JOB_TIMEOUT_DEFAULT_MS,
      BACKUP_JOB_TIMEOUT_MIN_MS,
      BACKUP_JOB_TIMEOUT_MAX_MS
    ),
  }
}

/**
 * Why the runner must not start, or null when its encryption policy is safe.
 * An empty recipient list is a startup failure rather than a warning: the
 * first artifact would otherwise be a plaintext copy of PLANE_SECRETS_KEY and
 * every credential it decrypts. BACKUP_ALLOW_PLAINTEXT=1 is the deliberate
 * opt-out for an operator who accepts that risk.
 */
export function backupEncryptionRefusal(config) {
  if ((config.ageRecipients?.length ?? 0) > 0) return null
  if (config.allowPlaintext) return null
  return (
    'backup encryption is not configured: the archive would contain PLANE_SECRETS_KEY and ' +
    'the signing secret in plaintext. Set BACKUP_AGE_RECIPIENTS ' +
    '(OPENFLARE_BACKUP_AGE_RECIPIENTS) to a public age key, or set ' +
    'BACKUP_ALLOW_PLAINTEXT=1 (OPENFLARE_BACKUP_ALLOW_PLAINTEXT) to accept unencrypted artifacts'
  )
}

const settingInRange = (value, min, max) =>
  Number.isSafeInteger(value) && value >= min && value <= max

/**
 * Effective schedule/retention. The control plane's backup settings (console
 * "系统备份" → settings) are authoritative; a field the plane leaves null —
 * or a plane that cannot be reached / predates the endpoint — falls back to
 * this runner's env. Out-of-range plane values are ignored, never trusted.
 * @param {{scheduleHours:number, retentionCount:number, retentionDays:number}} config
 * @param {{scheduleHours?:number|null, retentionCount?:number|null, retentionDays?:number|null}|null|undefined} plane
 */
export function effectiveSettings(config, plane) {
  const pick = (key, min, max) =>
    plane && settingInRange(plane[key], min, max) ? plane[key] : config[key]
  return {
    scheduleHours: pick('scheduleHours', 0, 24 * 30),
    retentionCount: pick('retentionCount', 1, 1000),
    retentionDays: pick('retentionDays', 0, 3650),
  }
}

/**
 * Whether the scheduled cadence is due. The first scheduled backup runs one
 * minute after boot (a fresh install deserves an early restore point), then
 * every `scheduleHours`; 0 disables the cadence. Evaluated every minute so
 * a settings change in the console applies without restarting the runner.
 */
export function scheduleDue({ now, bootAt, lastEnqueueAt, scheduleHours }) {
  if (!(scheduleHours > 0)) return false
  if (lastEnqueueAt == null) return now - bootAt >= 60_000
  return now - lastEnqueueAt >= scheduleHours * 3_600_000
}
