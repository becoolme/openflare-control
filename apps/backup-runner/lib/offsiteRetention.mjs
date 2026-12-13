/** Retention deletion of offsite backup copies.
 *
 * The deletion is driven by the object key recorded for each upload at
 * backup time — never by recomputation from the destination's current
 * prefix — because re-pointing the destination (prefix, endpoint, bucket)
 * means only the recorded key names where the copy actually is. Copies on
 * destinations that no longer exist cannot be reached at all: they are
 * flagged loudly for manual cleanup rather than silently outliving the
 * retention policy. */

import { deleteFromS3, deleteKeyFromS3 } from './s3.mjs'
import { checksumSidecarName } from './backup.mjs'

const scrub = (scrubUrlCredentials, error) =>
  scrubUrlCredentials(error instanceof Error ? error.message : String(error)).slice(0, 300)

/**
 * Delete the offsite copies of pruned artifacts.
 *
 * @param {object} input
 * @param {string[]} input.names artifact file names pruned locally
 * @param {(jobId: string) => Promise<{uploads?: unknown[]} | null>} input.fetchJobUploads
 *   recorded uploads for a job id, or null when the job row is gone/unreadable
 * @param {() => Promise<object[]>} input.fetchDestinations
 *   every destination row still present, disabled ones included — a disabled
 *   destination's credentials are stored, so its copies remain manageable
 * @param {(message: string) => void} input.errorLog
 * @param {(value: string) => string} input.scrubUrlCredentials
 * @param {string} input.jobIdOf regex exec helper result source — artifact name => job id or null
 * @returns counts describing what happened, for the sweep log
 */
export async function pruneOffsiteRecorded({
  names,
  jobIdOf,
  fetchJobUploads,
  fetchDestinations,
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
    return { deleted: 0, failed: 0, orphaned: 0 }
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
  const drop = async (dest, key) => {
    try {
      await deleteKeyFromS3(target(dest), key)
      deleted++
    } catch (error) {
      failed++
      errorLog(
        `[backup-runner] retention: delete of ${key} from '${dest.name}' failed: ` +
          scrub(scrubUrlCredentials, error)
      )
    }
  }
  for (const name of names) {
    const jobId = jobIdOf(name)
    const uploads = jobId ? await fetchJobUploads(jobId).catch(() => null) : null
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
        await drop(dest, upload.key)
        await drop(dest, `${upload.key}.sha256`)
      }
      continue
    }
    // No recorded keys (the job row is already gone, or the artifact predates
    // recording): fall back to recomputation against current destinations.
    // This still misses re-pointed prefixes — which is exactly why copies
    // must not outlive their job row in the first place.
    for (const dest of destinations) {
      for (const object of [name, checksumSidecarName(name)]) {
        try {
          await deleteFromS3(target(dest), object)
          deleted++
        } catch (error) {
          failed++
          errorLog(
            `[backup-runner] retention: delete of ${object} from '${dest.name}' failed: ` +
              scrub(scrubUrlCredentials, error)
          )
        }
      }
    }
  }
  return { deleted, failed, orphaned }
}
