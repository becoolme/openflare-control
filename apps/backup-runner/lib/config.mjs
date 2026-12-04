import { readFileSync } from 'node:fs'

/** File-first secret resolution, same contract as every OpenFlare service. */
const envSecret = (name, env) => {
  const file = env[`${name}_FILE`]
  if (file) {
    const value = readFileSync(file, 'utf8').trim()
    if (!value) throw new Error(`${name}_FILE is empty`)
    return value
  }
  return env[name] ?? ''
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

  const pgPassword = envSecret('PGPASSWORD', env)
  if (!pgPassword) throw new Error('PGPASSWORD_FILE/PGPASSWORD is required')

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

  return {
    planeUrl,
    backupToken,
    backupDir,
    stateDir,
    ageRecipients,
    ageBin: env.BACKUP_AGE_BIN || 'age',
    pg: {
      host: env.PGHOST ?? 'postgres',
      port: integerInRange(env.PGPORT, 'PGPORT', 5432, 1, 65535),
      user: env.PGUSER ?? 'vrt',
      database: env.PGDATABASE ?? 'vrt_plane',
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
  }
}
