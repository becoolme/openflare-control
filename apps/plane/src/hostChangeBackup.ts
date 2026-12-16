/**
 * One-shot CLI for host-change volume backups (issue #552). The installer
 * runs it inside the plane container with `docker compose exec`, so it uses
 * the plane's own database and at-rest key and never needs a network API or
 * new credentials:
 *
 *   node dist/hostChangeBackup.js --change 'runtime: runsc -> runc' \
 *     [--mode stop|live] [--cell-id local] [--timeout-ms N] [--json]
 *
 * stdout carries one machine-readable `HOST_CHANGE_BACKUP …` line per volume
 * and a final `HOST_CHANGE_BACKUP_OK` line; failures exit non-zero and print
 * the reason on stderr.
 */
import { Pool } from 'pg'
import { OfControlError } from 'openflare-control'
import { requireEnvSecret } from './envSecret.js'
import { createSecretsCipher } from './secretsCipher.js'
import { parseAgeRecipients } from './volumeBackups.js'
import { takeHostChangeBackups } from './hostChangeBackups.js'

interface CliOptions {
  change: string
  live: boolean
  cellId?: string
  timeoutMs?: number
  json: boolean
}

function usage(message?: string): never {
  if (message) console.error(`host-change-backup: ${message}`)
  console.error(
    'usage: hostChangeBackup.js --change SUMMARY [--mode stop|live] [--cell-id ID] [--timeout-ms N] [--json]'
  )
  process.exit(2)
}

function parseArgs(argv: string[]): CliOptions {
  let change: string | undefined
  let mode = 'stop'
  let cellId: string | undefined
  let timeoutMs: number | undefined
  let json = false
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!
    if (arg === '--change' || arg === '--mode' || arg === '--cell-id' || arg === '--timeout-ms') {
      const value = argv[++index]
      if (!value) usage(`${arg} requires a value`)
      if (arg === '--change') change = value
      else if (arg === '--mode') mode = value
      else if (arg === '--cell-id') cellId = value
      else {
        const parsed = Number(value)
        if (!Number.isFinite(parsed)) usage('--timeout-ms must be a number')
        timeoutMs = parsed
      }
      continue
    }
    if (arg.startsWith('--change=')) {
      change = arg.slice('--change='.length)
      continue
    }
    if (arg.startsWith('--mode=')) {
      mode = arg.slice('--mode='.length)
      continue
    }
    if (arg.startsWith('--cell-id=')) {
      cellId = arg.slice('--cell-id='.length)
      continue
    }
    if (arg.startsWith('--timeout-ms=')) {
      const parsed = Number(arg.slice('--timeout-ms='.length))
      if (!Number.isFinite(parsed)) usage('--timeout-ms must be a number')
      timeoutMs = parsed
      continue
    }
    if (arg === '--live') {
      mode = 'live'
      continue
    }
    if (arg === '--json') {
      json = true
      continue
    }
    if (arg === '--help' || arg === '-h') usage()
    if (arg.startsWith('--')) usage(`unknown option ${arg}`)
    usage(`unexpected argument ${arg}`)
  }
  if (!change || !change.trim()) usage('--change is required')
  if (mode !== 'stop' && mode !== 'live') usage('--mode must be stop or live')
  return { change, live: mode === 'live', cellId, timeoutMs, json }
}

function envTimeoutMs(): number | undefined {
  const raw = process.env.PLANE_PRE_DEPLOY_BACKUP_TIMEOUT_MS
  if (!raw) return undefined
  const parsed = Number(raw)
  return Number.isFinite(parsed) ? parsed : undefined
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2))
  const pool = new Pool({ connectionString: requireEnvSecret('DATABASE_URL') })
  const secretsKey = requireEnvSecret('PLANE_SECRETS_KEY')
  if (secretsKey.length < 32) {
    throw new Error('PLANE_SECRETS_KEY must be at least 32 characters')
  }
  const recipients = parseAgeRecipients(process.env.OPENFLARE_BACKUP_AGE_RECIPIENTS, (recipient) =>
    console.error(
      `host-change-backup: ${recipient}… is not an X25519 age1 recipient; ` +
        'volume backups only accept native age1… recipients'
    )
  )
  try {
    const result = await takeHostChangeBackups({
      deps: {
        pool,
        secrets: createSecretsCipher(secretsKey),
        backupAgeRecipients: recipients,
      },
      change: options.change,
      stopContainer: !options.live,
      cellId: options.cellId,
      timeoutMs: options.timeoutMs ?? envTimeoutMs(),
      log: (message) => console.error(message),
    })
    if (options.json) {
      console.log(JSON.stringify(result))
      return
    }
    for (const backup of result.backups) {
      console.log(
        `HOST_CHANGE_BACKUP volume=${backup.volumeId} backup=${backup.backupId} ` +
          `status=${backup.status} bytes=${backup.bytes ?? ''} sha256=${backup.sha256 ?? ''}`
      )
    }
    console.log(
      `HOST_CHANGE_BACKUP_OK count=${result.backups.length} mode=${result.mode} ` +
        `durationMs=${result.durationMs}`
    )
  } finally {
    await pool.end()
  }
}

main().catch((error) => {
  if (error instanceof OfControlError) {
    console.error(`host-change-backup: ${error.message} (${error.errorCode ?? 'error'})`)
  } else {
    console.error(`host-change-backup: ${error instanceof Error ? error.message : String(error)}`)
  }
  process.exitCode = 1
})
