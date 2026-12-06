import { loadConfig } from './lib/config.mjs'
import {
  ARTIFACT_JOB_ID,
  checksumSidecarName,
  checkAgeRecipients,
  executeBackup,
  sweepRetention,
  sweepStale,
} from './lib/backup.mjs'
import { scrubUrlCredentials, uploadToS3 } from './lib/s3.mjs'
import { mkdir } from 'node:fs/promises'
import { startJobHeartbeat } from './lib/heartbeat.mjs'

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
// A previous run killed mid-job (OOM, SIGKILL) leaves its plaintext staging
// dir behind; drop it before anything else.
await sweepStale({ backupDir: config.backupDir })

// Encryption is all-or-nothing per configuration: with recipients set, a
// recipient age cannot use is a startup failure (crash loop, visible), never
// a silent fallback to plaintext artifacts.
if (config.ageRecipients.length > 0) {
  try {
    await checkAgeRecipients({ recipients: config.ageRecipients, ageBin: config.ageBin })
  } catch (error) {
    console.error(`[backup-runner] backup encryption misconfigured: ${error.message}`)
    process.exit(1)
  }
  console.log(
    `[backup-runner] artifacts are age-encrypted to ${config.ageRecipients.length} recipient(s)`
  )
} else {
  console.warn(
    '[backup-runner] WARNING: backup artifacts are NOT encrypted. They contain PLANE_SECRETS_KEY, ' +
      'the signing secret and every stored credential. Set OPENFLARE_BACKUP_AGE_RECIPIENTS.'
  )
}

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
  const heartbeat = startJobHeartbeat({ api, job })
  try {
    const artifact = await executeBackup({ config, kind: job.kind, jobId: job.id })
    // Offsite copies are dynamic: the destination set is pulled fresh for
    // every job, so operator changes through the console apply to the very
    // next backup without touching this service. Uploads run concurrently
    // and report per destination — the artifact decides done/failed, while
    // a failing target neither blocks nor hides the others; its red row is
    // the honest signal the operator acts on.
    let uploads = []
    try {
      const destinations =
        (await api('GET', '/api/internal/backup/destinations'))?.destinations ?? []
      uploads = await Promise.all(
        destinations.map(async (dest) => {
          try {
            const s3Target = {
              endpoint: dest.endpoint,
              bucket: dest.bucket,
              accessKey: dest.accessKey,
              secretKey: dest.secretKey,
              region: dest.region,
              prefix: dest.prefix,
            }
            const uploaded = await uploadToS3(
              s3Target,
              `${config.backupDir}/${artifact.file}`,
              artifact.file
            )
            // The checksum sidecar travels with the offsite copy so a restore
            // from the bucket can verify the archive before decrypting it.
            await uploadToS3(
              s3Target,
              `${config.backupDir}/${checksumSidecarName(artifact.file)}`,
              checksumSidecarName(artifact.file)
            )
            console.log(
              `[backup-runner] job ${job.id}: uploaded to '${dest.name}' s3://${dest.bucket}/${uploaded.key}`
            )
            return { destinationId: dest.id, name: dest.name, status: 'done', key: uploaded.key }
          } catch (error) {
            const message = scrubUrlCredentials(
              error instanceof Error ? error.message : String(error)
            ).slice(0, 500)
            console.error(
              `[backup-runner] job ${job.id}: upload to '${dest.name}' failed: ${message}`
            )
            return { destinationId: dest.id, name: dest.name, status: 'failed', error: message }
          }
        })
      )
    } catch (error) {
      // The destination LIST failing is not a backup failure — the artifact
      // exists locally. Report zero uploads and let the log carry the why.
      console.error(
        `[backup-runner] job ${job.id}: destination fetch failed: ${scrubUrlCredentials(error.message)}`
      )
    }
    await api('POST', `/api/internal/backup/jobs/${job.id}/complete`, {
      outcome: 'done',
      artifact,
      uploads,
    })
  } catch (error) {
    const message = scrubUrlCredentials(
      error instanceof Error ? error.message : String(error)
    ).slice(0, 2000)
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
    heartbeat.stop()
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
      const m = ARTIFACT_JOB_ID.exec(name)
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
    claimed = await api('POST', '/api/internal/backup/jobs/claim', { heartbeat: true })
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

// The poll timer is deliberately NOT unref'd: it is the daemon's keep-alive
// handle. With every timer unref'd the event loop drains right after boot and
// the process exits 0 — the restart policy then resurrects it forever, which
// poisons update convergence waits (a long-running service stuck in
// 'Restarting' never converges). The schedule timers below may stay unref'd —
// one ref'd handle is enough to keep the process alive.
setInterval(() => void pollOnce(), config.pollIntervalMs)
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
    `retention=${config.retentionCount} destinations=dynamic(plane) ` +
    `encryption=${config.ageRecipients.length > 0 ? 'age' : 'none'}`
)
