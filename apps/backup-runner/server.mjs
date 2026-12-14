import {
  backupEncryptionRefusal,
  effectiveSettings,
  loadConfig,
  scheduleDue,
} from './lib/config.mjs'
import {
  ARTIFACT_JOB_ID,
  checksumSidecarName,
  checkAgeRecipients,
  executeBackup,
  sweepRetention,
  sweepStale,
} from './lib/backup.mjs'
import { scrubCredentialValues, scrubUrlCredentials, uploadToS3 } from './lib/s3.mjs'
import {
  destinationStillEnabled,
  loadRetentionSettings,
  pruneOffsite,
  throttledDestinationCheck,
} from './lib/retentionOps.mjs'
import { mkdir } from 'node:fs/promises'
import { sweepDeletedBackups } from './lib/deletedSweep.mjs'
import { startJobHeartbeat } from './lib/heartbeat.mjs'
import { createPlaneApi } from './lib/planeApi.mjs'
import { createBackupJobPoller } from './lib/poll.mjs'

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

// Encryption is all-or-nothing per configuration. Without a recipient and
// without the explicit plaintext opt-in, every job fails before it stages or
// writes anything (executeBackup enforces the same policy), because the
// artifact would carry PLANE_SECRETS_KEY beside the ciphertexts it opens.
// The process itself stays up: the installer and the updater both wait for
// this service to be healthy, so a crash loop here would fail fresh installs
// and roll back every upgrade of an install that has not configured a key
// yet. Failed jobs are visible in the console and in `ofctl doctor` instead.
// With recipients set, one age cannot use is still a startup failure (crash
// loop, visible), never a silent fallback to plaintext artifacts.
const encryptionRefusal = backupEncryptionRefusal(config)
if (encryptionRefusal) {
  console.error(`[backup-runner] backups are DISABLED, every job will fail: ${encryptionRefusal}`)
} else if (config.ageRecipients.length > 0) {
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
    '[backup-runner] WARNING: backup artifacts are NOT encrypted because BACKUP_ALLOW_PLAINTEXT=1. ' +
      'They contain PLANE_SECRETS_KEY, the signing secret and every stored credential.'
  )
}

const api = createPlaneApi(config)

async function executeOne(job) {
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
      // A destination is a stale authorization snapshot: the operator can
      // disable it while a job — or a long multipart upload — is in flight.
      // Revalidate against the live list immediately before each upload and,
      // for multipart copies, between parts (throttled: one revalidation per
      // destination per few seconds, never one per part).
      const stillEnabled = (destinationId) => destinationStillEnabled(api, destinationId)
      const throttledContinue = (destinationId) => throttledDestinationCheck(api, destinationId)
      uploads = await Promise.all(
        destinations.map(async (dest) => {
          try {
            if (!(await stillEnabled(dest.id))) {
              console.log(
                `[backup-runner] job ${job.id}: destination '${dest.name}' disabled before upload, skipping`
              )
              return {
                destinationId: dest.id,
                name: dest.name,
                status: 'failed',
                error: 'destination disabled before upload',
              }
            }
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
              artifact.file,
              { shouldContinue: throttledContinue(dest.id) }
            )
            // The checksum sidecar travels with the offsite copy as a
            // corruption check only. It is uploaded under the same
            // credentials and prefix as the artifact, so it is not a trust
            // gate: scripts/restore.sh requires the independently recorded
            // console/API artifactSha256 (--sha256) for a root restore.
            if (!(await stillEnabled(dest.id))) {
              throw new Error('destination disabled while the artifact upload was in flight')
            }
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
            // Scrub with this destination's exact credentials, not only URL
            // userinfo: the plane-side scrub list is built from rows that
            // exist at completion time, so a destination deleted mid-job
            // would otherwise echo its keys into backup history. Exact-match
            // scrubbing here is race-free because the credentials in play are
            // the ones this attempt actually used.
            const message = scrubCredentialValues(
              scrubUrlCredentials(error instanceof Error ? error.message : String(error)),
              [dest.accessKey, dest.secretKey]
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
  }
  // Awaited so the retention sweep stays inside the poller's single-flight window;
  // every request it makes is now bounded by a timeout.
  await sweepAfterAttempt()
}

async function sweepAfterAttempt() {
  // Retention follows every attempt: artifact files pruned here, rows dropped
  // plane-side through the internal API (job ids ride in the filenames), and
  // the offsite copies deleted from every current destination. The sweep is
  // destructive, so it fails closed: unless the authoritative settings are
  // confirmed — or the plane is confirmed to predate the settings endpoint —
  // nothing is deleted on the strength of a guess.
  try {
    const settings = await loadRetentionSettings({
      api,
      effective: (plane) => effectiveSettings(config, plane),
      log: (message, level) =>
        level === 'error'
          ? console.error(`[backup-runner] ${message}`)
          : console.log(`[backup-runner] ${message}`),
    })
    if (!settings) {
      console.error('[backup-runner] retention sweep skipped: settings unconfirmed')
      return
    }
    const pruned = await sweepRetention({
      backupDir: config.backupDir,
      retentionCount: settings.retentionCount,
      retentionDays: settings.retentionDays,
    })
    if (pruned.length > 0) {
      // Row deletions return the upload keys the job actually recorded —
      // the only authoritative evidence of where the copies landed. They are
      // captured before the rows go away and drive the offsite deletion.
      const recorded = []
      for (const name of pruned) {
        const m = ARTIFACT_JOB_ID.exec(name)
        if (!m) continue
        const res = await api('DELETE', `/api/internal/backup/jobs/${m[1]}`).catch(() => null)
        for (const up of res?.uploads ?? []) {
          if (up && typeof up.key === 'string' && typeof up.destinationId === 'string') {
            recorded.push({ destinationId: up.destinationId, key: up.key })
          }
        }
      }
      await pruneOffsite({
        api,
        names: pruned,
        recorded,
        log: (message, level) =>
          level === 'error'
            ? console.error(`[backup-runner] ${message}`)
            : console.warn(`[backup-runner] ${message}`),
      })
    }
    await sweepDeletedBackups({ backupDir: config.backupDir, api, pruneOffsite })
  } catch (error) {
    console.error(`[backup-runner] retention sweep failed: ${error.message}`)
  }
}

const jobPoller = createBackupJobPoller({ api, executeOne })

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
setInterval(() => void jobPoller.pollOnce(), config.pollIntervalMs)
void jobPoller.pollOnce()

// Scheduled cadence, re-evaluated every minute against the effective
// settings so a console change applies without a restart. Restarting the
// service restarts the cadence — a slightly early extra backup is harmless,
// retention bounds storage.
const bootAt = Date.now()
let lastEnqueueAt = null
const scheduleTimer = setInterval(async () => {
  // Scheduling is not destructive: an unconfirmed settings fetch falls back
  // to env rather than deferring the cadence.
  const settings = await loadRetentionSettings({
    api,
    effective: (plane) => effectiveSettings(config, plane),
    log: (message, level) =>
      level === 'error'
        ? console.error(`[backup-runner] ${message}`)
        : console.log(`[backup-runner] ${message}`),
  })
  const scheduleHours = settings?.scheduleHours ?? config.scheduleHours
  if (!scheduleDue({ now: Date.now(), bootAt, lastEnqueueAt, scheduleHours })) return
  lastEnqueueAt = Date.now()
  await scheduleTick()
}, 60_000)
scheduleTimer.unref()

console.log(
  `openflare-backup-runner up; plane=${config.planeUrl} dir=${config.backupDir} ` +
    `env defaults: schedule=${config.scheduleHours}h retention=${config.retentionCount}/${config.retentionDays}d ` +
    `(plane settings override) destinations=dynamic(plane) ` +
    `encryption=${config.ageRecipients.length > 0 ? 'age' : 'none'}`
)
