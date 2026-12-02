import { loadConfig } from './lib/config.mjs'
import { executeBackup, sweepRetention } from './lib/backup.mjs'
import { uploadToS3 } from './lib/s3.mjs'
import { mkdir } from 'node:fs/promises'

/**
 * backup-runner composition. Pull model like every OpenFlare integration:
 * the loop claims queued jobs from the plane, executes them against local
 * binaries and read-only state mounts, reports the outcome. The scheduled
 * cadence is a second flow into the same queue — there is exactly one
 * execution path, so serialization is the plane's queue invariant rather
 * than a local discipline.
 */
const config = loadConfig()
await mkdir(config.backupDir, { recursive: true })

const api = async (method, path, body) => {
  const res = await fetch(`${config.planeUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${config.backupToken}`,
      'content-type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const json = await res.json().catch(() => null)
  if (!res.ok) {
    const error = new Error(`plane ${method} ${path}: HTTP ${res.status}`)
    error.status = res.status
    error.body = json
    throw error
  }
  return json?.data
}

let executing = false

async function executeOne(job) {
  executing = true
  try {
    const artifact = await executeBackup({ config, kind: job.kind, jobId: job.id })
    // The offsite copy is part of the backup's success contract when S3 is
    // configured: an upload failure fails the job (artifact kept locally —
    // the next prune treats it like any other file) instead of silently
    // recording a backup that exists only on one disk.
    if (config.s3) {
      const uploaded = await uploadToS3(
        config.s3,
        `${config.backupDir}/${artifact.file}`,
        artifact.file
      )
      console.log(
        `[backup-runner] job ${job.id}: uploaded s3://${config.s3.bucket}/${uploaded.key}`
      )
    }
    await api('POST', `/api/internal/backup/jobs/${job.id}/complete`, {
      outcome: 'done',
      artifact,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 2000) : String(error)
    console.error(`[backup-runner] job ${job.id} failed: ${message}`)
    await api('POST', `/api/internal/backup/jobs/${job.id}/complete`, {
      outcome: 'failed',
      error: message,
    }).catch((reportError) => {
      console.error(
        `[backup-runner] job ${job.id}: failure report itself failed: ${reportError.message}`
      )
    })
  } finally {
    executing = false
  }
  // Retention follows every attempt: artifact files pruned here, rows dropped
  // plane-side through the internal API (job ids ride in the filenames).
  try {
    const pruned = await sweepRetention({
      backupDir: config.backupDir,
      retentionCount: config.retentionCount,
    })
    for (const name of pruned) {
      const m = /-(?:manual|scheduled|pre-upgrade)-([0-9a-f]{26})\.tar\.gz$/.exec(name)
      if (m) {
        await api('DELETE', `/api/internal/backup/jobs/${m[1]}`).catch(() => {})
      }
    }
  } catch (error) {
    console.error(`[backup-runner] retention sweep failed: ${error.message}`)
  }
}

async function pollOnce() {
  if (executing) return
  let claimed
  try {
    claimed = await api('POST', '/api/internal/backup/jobs/claim')
  } catch (error) {
    console.error(`[backup-runner] claim poll failed: ${error.message}`)
    return
  }
  if (claimed?.job) await executeOne(claimed.job)
}

// Scheduled cadence: enqueue through the same queue. A 409 means a job is
// already active — the cadence simply yields to it, nothing is lost.
async function scheduleTick() {
  try {
    await api('POST', '/api/internal/backup/jobs', { kind: 'scheduled' })
    console.log('[backup-runner] scheduled backup enqueued')
  } catch (error) {
    if (error.status !== 409) {
      console.error(`[backup-runner] scheduled enqueue failed: ${error.message}`)
    }
  }
}

const pollTimer = setInterval(() => void pollOnce(), config.pollIntervalMs)
pollTimer.unref()
void pollOnce()

if (config.scheduleHours > 0) {
  const scheduleTimer = setInterval(() => void scheduleTick(), config.scheduleHours * 3_600_000)
  scheduleTimer.unref()
  // First scheduled backup runs one minute after boot, not a full cadence
  // later: a fresh install deserves an early restore point.
  const first = setTimeout(() => void scheduleTick(), 60_000)
  first.unref()
  console.log(`[backup-runner] scheduled cadence every ${config.scheduleHours}h`)
}

console.log(
  `openflare-backup-runner up; plane=${config.planeUrl} dir=${config.backupDir} ` +
    `retention=${config.retentionCount} s3=${config.s3 ? `${config.s3.bucket}` : 'disabled'}`
)
