import {
  backupEncryptionRefusal,
  effectiveSettings,
  loadConfig,
  scheduleDue,
} from './lib/config.mjs'
import { checkAgeRecipients, retentionVictims, sweepStale } from './lib/backup.mjs'
import { loadRetentionSettings, pruneOffsite } from './lib/retentionOps.mjs'
import { mkdir } from 'node:fs/promises'
import { sweepDeletedBackups } from './lib/deletedSweep.mjs'
import { createPlaneApi } from './lib/planeApi.mjs'
import { pruneRetainedArtifacts } from './lib/retentionPrune.mjs'
import { createBackupJobPoller } from './lib/poll.mjs'
import { executeBackupJob } from './lib/executeJob.mjs'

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
  await executeBackupJob({ config, job, api, sweepAfterAttempt })
}

async function sweepAfterAttempt() {
  // Pending journal entries and newly selected victims go through the same
  // prune pass. Journals represent prune decisions already confirmed by an
  // earlier sweep; finishing or retrying them is what makes a crash between
  // offsite, local and row deletion safe. New victim selection still fails
  // closed until retention settings are confirmed.
  const log = (message, level) =>
    level === 'error'
      ? console.error(`[backup-runner] ${message}`)
      : console.warn(`[backup-runner] ${message}`)
  try {
    const settings = await loadRetentionSettings({
      api,
      effective: (plane) => effectiveSettings(config, plane),
      log: (message, level) =>
        level === 'error'
          ? console.error(`[backup-runner] ${message}`)
          : console.log(`[backup-runner] ${message}`),
    })
    const victims = settings
      ? await retentionVictims({
          backupDir: config.backupDir,
          retentionCount: settings.retentionCount,
          retentionDays: settings.retentionDays,
        })
      : []
    await pruneRetainedArtifacts({
      backupDir: config.backupDir,
      api,
      names: victims,
      pruneOffsite,
      log,
    })
    // sweepRetention used to pair victim selection with stale cleanup. The
    // durable prune path is split now, but failed jobs still leave plaintext
    // work dirs and tmp artifacts that must not wait for the next restart.
    await sweepStale({ backupDir: config.backupDir })
    if (!settings) {
      console.error('[backup-runner] retention sweep skipped: settings unconfirmed')
      return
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
let stopping = false
setInterval(() => {
  if (!stopping) void jobPoller.pollOnce()
}, config.pollIntervalMs)
void jobPoller.pollOnce()

// Node running as PID 1 has no default SIGTERM action: without a handler
// `docker stop` (and every upgrade recreate) waits the whole stop grace and
// then SIGKILLs. Stop claiming new jobs and exit once the poller is idle; a
// job that is still running when the grace ends is killed exactly as before.
function stopWhenIdle(signal) {
  if (stopping) return
  stopping = true
  console.log(
    `[backup-runner] ${signal} received; exiting ${jobPoller.executing ? 'after the running job' : 'now'}`
  )
  const exitIfIdle = () => {
    if (!jobPoller.executing) process.exit(0)
  }
  exitIfIdle()
  setInterval(exitIfIdle, 250).unref()
}
process.once('SIGTERM', () => stopWhenIdle('SIGTERM'))
process.once('SIGINT', () => stopWhenIdle('SIGINT'))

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
