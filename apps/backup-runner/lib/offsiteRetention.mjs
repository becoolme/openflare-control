/** Retention deletion of offsite backup copies.
 *
 * The deletion is driven by the object key recorded for each upload at
 * backup time — never by recomputation from the destination's current
 * prefix — because re-pointing the destination (prefix, endpoint, bucket)
 * means only the recorded key names where the copy actually is. Copies on
 * destinations that no longer exist cannot be reached at all: they are
 * flagged loudly for manual cleanup rather than silently outliving the
 * retention policy. */

import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { deleteFromS3, deleteKeyFromS3 } from './s3.mjs'
import { checksumSidecarName } from './backup.mjs'

const scrub = (scrubUrlCredentials, error) =>
  scrubUrlCredentials(error instanceof Error ? error.message : String(error)).slice(0, 300)

/** Pruned artifacts whose offsite pruning has not finished yet. The local
 * file is already unlinked by then, so without this list the next sweep
 * would never see the name again and the copies would outlive retention. */
export const PENDING_OFFSITE_FILE = '.offsite-retention-pending.json'

/** Names left pending by an earlier sweep; an unreadable list is empty. */
export async function readPendingOffsite(backupDir, { errorLog = () => {} } = {}) {
  let text
  try {
    text = await readFile(join(backupDir, PENDING_OFFSITE_FILE), 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      errorLog(`[backup-runner] retention: pending offsite list unreadable: ${error.message}`)
    }
    return []
  }
  try {
    const names = JSON.parse(text)
    return Array.isArray(names) ? names.filter((n) => typeof n === 'string' && n) : []
  } catch (error) {
    errorLog(`[backup-runner] retention: pending offsite list corrupt: ${error.message}`)
    return []
  }
}

/** Replace the pending list (write + rename, so a crash never truncates it). */
export async function writePendingOffsite(backupDir, names) {
  const file = join(backupDir, PENDING_OFFSITE_FILE)
  if (names.length === 0) {
    await rm(file, { force: true })
    return
  }
  await writeFile(`${file}.tmp`, JSON.stringify([...new Set(names)]))
  await rename(`${file}.tmp`, file)
}

/**
 * Delete the offsite copies of pruned artifacts, then drop each job row whose
 * copies are all handled.
 *
 * A job row is dropped only when its recorded uploads were read (or are
 * truly gone, HTTP 404) and every offsite delete for it succeeded. Any other
 * outcome keeps the row — its recorded keys are the only way to reach copies
 * under a since-changed prefix — and returns the name in `pending` so the
 * caller retries it on the next sweep.
 *
 * @param {object} input
 * @param {string[]} input.names artifact file names pruned locally (or left pending)
 * @param {(name: string) => string | null} input.jobIdOf artifact name => job id or null
 * @param {(jobId: string) => Promise<unknown[] | null>} input.fetchJobUploads
 *   recorded uploads for a job id (null when none are recorded); rejects on
 *   failure, with `status: 404` when the job row is gone
 * @param {() => Promise<object[]>} input.fetchDestinations
 *   every destination row still present, disabled ones included — a disabled
 *   destination's credentials are stored, so its copies remain manageable
 * @param {(jobId: string) => Promise<unknown>} [input.deleteJobRow]
 *   drop the job row once its offsite copies are handled (best effort)
 * @param {(message: string) => void} input.errorLog
 * @param {(value: string) => string} input.scrubUrlCredentials
 * @returns counts describing what happened, plus the names still pending
 */
export async function pruneOffsiteRecorded({
  names,
  jobIdOf,
  fetchJobUploads,
  fetchDestinations,
  deleteJobRow = async () => {},
  errorLog,
  scrubUrlCredentials,
}) {
  let destinations = []
  try {
    destinations = (await fetchDestinations()) ?? []
  } catch (error) {
    errorLog(
      `[backup-runner] retention: destination fetch failed: ${scrub(scrubUrlCredentials, error)}`
    )
    // Nothing was pruned offsite and no row may go: retry everything later.
    return { deleted: 0, failed: 0, orphaned: 0, pending: [...names] }
  }
  const byId = new Map(destinations.map((dest) => [dest.id, dest]))
  const target = (dest) => ({
    endpoint: dest.endpoint,
    bucket: dest.bucket,
    accessKey: dest.accessKey,
    secretKey: dest.secretKey,
    region: dest.region,
    prefix: dest.prefix,
  })
  let deleted = 0
  let failed = 0
  let orphaned = 0
  const pending = []
  // Each delete reports success so a job knows whether it finished.
  const attempt = async (dest, object, remove) => {
    try {
      await remove(target(dest), object)
      deleted++
      return true
    } catch (error) {
      failed++
      errorLog(
        `[backup-runner] retention: delete of ${object} from '${dest.name}' failed: ` +
          scrub(scrubUrlCredentials, error)
      )
      return false
    }
  }
  for (const name of names) {
    const jobId = jobIdOf(name)
    let uploads = null
    if (jobId) {
      try {
        uploads = await fetchJobUploads(jobId)
      } catch (error) {
        if (error?.status !== 404) {
          // A transient plane error is not "row gone": recomputing here would
          // miss re-pointed prefixes and the row (with its keys) would then be
          // dropped. Leave everything as is and retry next sweep.
          errorLog(
            `[backup-runner] retention: recorded uploads of job ${jobId} unavailable, ` +
              `retrying next sweep: ${scrub(scrubUrlCredentials, error)}`
          )
          pending.push(name)
          continue
        }
      }
    }
    let complete = true
    if (Array.isArray(uploads)) {
      // The job row exists: its recorded uploads are the complete truth of
      // what reached buckets — including an empty array (nothing was
      // uploaded) and failed entries (nothing reached that destination).
      // Never fall back to recomputation here.
      const recorded = uploads.filter(
        (u) => u && typeof u === 'object' && u.status === 'done' && u.key
      )
      for (const upload of recorded) {
        const dest = byId.get(upload.destinationId)
        if (!dest) {
          orphaned++
          // The explicit flag the audit requires: these copies are now
          // outside every lifecycle sweep and must be emptied by hand.
          errorLog(
            `[backup-runner] retention: backup copy ${upload.key} (job ${jobId}) sits in a ` +
              `destination that no longer exists ('${upload.name ?? upload.destinationId}'); ` +
              `it will NOT be pruned — delete it manually from the bucket`
          )
          continue
        }
        for (const key of [upload.key, `${upload.key}.sha256`]) {
          if (!(await attempt(dest, key, deleteKeyFromS3))) complete = false
        }
      }
    } else {
      // No recorded keys (the job row is gone, or the artifact predates
      // recording): fall back to recomputation against current destinations.
      // This still misses re-pointed prefixes — which is exactly why copies
      // must not outlive their job row in the first place.
      for (const dest of destinations) {
        for (const object of [name, checksumSidecarName(name)]) {
          if (!(await attempt(dest, object, deleteFromS3))) complete = false
        }
      }
    }
    if (!complete) {
      pending.push(name)
      continue
    }
    if (jobId) {
      try {
        await deleteJobRow(jobId)
      } catch {
        // Best effort: a row left behind is only extra history.
      }
    }
  }
  return { deleted, failed, orphaned, pending }
}
