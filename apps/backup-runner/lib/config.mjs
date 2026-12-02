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

/**
 * backup-runner configuration. The runner holds exactly the credentials its
 * job requires and no more: the scoped plane backup token (queue access),
 * the postgres password (pg_dump), and optionally the S3 upload credential.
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

  // S3 upload is optional. When any S3 variable is present the whole set is
  // required — half-configured object storage must fail loudly at boot, not
  // silently skip the offsite copy the operator believes exists.
  const s3Any =
    env.S3_ENDPOINT || env.S3_BUCKET || env.S3_ACCESS_KEY || envSecret('S3_SECRET_KEY', env)
  let s3 = null
  if (s3Any) {
    const missing = []
    for (const k of ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY']) {
      if (!env[k]) missing.push(k)
    }
    const secret = envSecret('S3_SECRET_KEY', env)
    if (!secret) missing.push('S3_SECRET_KEY(_FILE)')
    if (missing.length > 0)
      throw new Error(`incomplete S3 configuration: missing ${missing.join(', ')}`)
    if (!/^https?:\/\//.test(env.S3_ENDPOINT)) throw new Error('S3_ENDPOINT must be http(s)')
    s3 = {
      endpoint: env.S3_ENDPOINT.replace(/\/+$/, ''),
      bucket: env.S3_BUCKET,
      accessKey: env.S3_ACCESS_KEY,
      secretKey: secret,
      region: env.S3_REGION ?? 'auto',
      prefix: (env.S3_PREFIX ?? 'openflare-backups').replace(/^\/+|\/+$/g, ''),
    }
  }

  return {
    planeUrl,
    backupToken,
    backupDir,
    stateDir,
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
    s3,
  }
}
