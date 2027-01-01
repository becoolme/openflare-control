// Periodic sweep of old local release-train images.
//
// The post-upgrade prune in update.mjs covers the normal path, but an install
// can still collect old release images that the upgrade never cleaned up:
// images left over from updater versions without pruning, a prune that was
// skipped because Docker was busy, or images pulled by hand. The sweep reuses
// the same conservative selection (exact first-party release tags older than
// the previous release, never forced, never in use) on a daily timer so the
// root disk does not depend on the next upgrade to recover.

import { latestSucceededUpdateJob, recordedPreviousVersion } from './rollback.mjs'
import { formatByteCount, pruneReleaseImages } from './releaseImages.mjs'

export const RELEASE_IMAGE_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000
export const RELEASE_IMAGE_SWEEP_INITIAL_DELAY_MS = 15 * 60 * 1000

/**
 * Run one sweep. Never throws: every outcome is returned as data so the timer
 * cannot crash the updater. The sweep only runs when the deployment is still
 * on the target of the latest succeeded update job, because that job is the
 * only durable evidence of which release an offline rollback would need.
 */
export async function runReleaseImageSweep({
  store,
  readEnvText,
  currentVersion,
  execTextImpl,
  redact = (value) => value,
}) {
  try {
    if (await store.active()) return { ran: false, reason: 'job-active' }
    const job = latestSucceededUpdateJob(await store.list())
    if (!job) return { ran: false, reason: 'no-succeeded-update' }
    // An operator who upgraded with --keep-images asked to keep old images
    // until the next upgrade; the sweep honors that opt-out.
    if (job.keepImages === true) return { ran: false, reason: 'keep-images' }
    const version = await currentVersion()
    if (!version?.valid || typeof version.version !== 'string') {
      return { ran: false, reason: 'current-version-unavailable' }
    }
    if (job.targetVersion !== version.version) {
      return { ran: false, reason: 'deployment-moved-since-last-update' }
    }
    const previousVersion = recordedPreviousVersion(job)
    if (!previousVersion) return { ran: false, reason: 'previous-version-unknown' }
    return await pruneReleaseImages({
      envText: await readEnvText(),
      currentVersion: version.version,
      previousVersion,
      execTextImpl,
      redact,
    })
  } catch (error) {
    const message = redact(error instanceof Error ? error.message : String(error))
    return { ran: false, reason: 'error', error: message }
  }
}

export function describeReleaseImageSweep(result) {
  if (!result?.ran) {
    return `release image sweep skipped (${result?.reason ?? 'unknown'}${result?.error ? `: ${result.error}` : ''})`
  }
  const removed = result.removedTags?.length ?? 0
  const skipped = result.skippedTags?.length ?? 0
  if (removed === 0 && skipped === 0) return 'release image sweep: nothing to remove'
  return `release image sweep: removed ${removed} tag(s), kept ${skipped} that could not be removed; reclaimed ${result.bytesReclaimed} bytes (${formatByteCount(result.bytesReclaimed)})`
}

/**
 * Start the daily sweep. Returns a stop function. Runs are serialized: a slow
 * Docker daemon can never stack overlapping sweeps.
 */
export function startReleaseImageSweep({
  intervalMs = RELEASE_IMAGE_SWEEP_INTERVAL_MS,
  initialDelayMs = RELEASE_IMAGE_SWEEP_INITIAL_DELAY_MS,
  log = (line) => console.log(`[openflare-updater] ${line}`),
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  ...sweepOptions
}) {
  let timer = null
  let stopped = false
  const schedule = (delay) => {
    if (stopped) return
    timer = setTimeoutImpl(tick, delay)
    timer?.unref?.()
  }
  async function tick() {
    timer = null
    const result = await runReleaseImageSweep(sweepOptions)
    // Quiet skips (an update is running, nothing recorded yet) stay out of the
    // log; real work and failures are reported.
    if (result.ran || result.reason === 'error') {
      try {
        log(describeReleaseImageSweep(result))
      } catch {
        // Logging is best-effort like the sweep itself.
      }
    }
    schedule(intervalMs)
  }
  schedule(initialDelayMs)
  return () => {
    stopped = true
    if (timer) clearTimeoutImpl(timer)
    timer = null
  }
}
