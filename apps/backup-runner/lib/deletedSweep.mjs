/**
 * Operator-deleted backup propagation. An operator delete on the plane
 * tombstones the job row instead of dropping it; this sweep consumes the
 * feed — unlink the artifact and its checksum sidecar locally, prune the
 * offsite copies, then drop the row through the internal API. The row
 * stays until the propagation actually happened, so a crashed or offline
 * runner retries on every later sweep — and a plane that never answers
 * deletes nothing at all.
 */
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { ARTIFACT_FILE, checksumSidecarName } from './backup.mjs'
import { pruneOffsite as defaultPruneOffsite } from './retentionOps.mjs'
import { scrubUrlCredentials } from './s3.mjs'

/** Recorded per-destination upload keys from a job row's `uploads`. */
const recordedUploads = (uploads) =>
  (Array.isArray(uploads) ? uploads : [])
    .filter((up) => up && typeof up.key === 'string' && typeof up.destinationId === 'string')
    .map((up) => ({ destinationId: up.destinationId, key: up.key }))

/**
 * @param {object} input
 * @param {string} input.backupDir
 * @param {(method: string, path: string) => Promise<any>} input.api plane internal API caller
 * @param {typeof defaultPruneOffsite} [input.pruneOffsite] offsite-copy deletion
 *   (retentionOps' pruneOffsite; best effort inside)
 * @param {{ error: (msg: string) => void, warn?: (msg: string) => void }} [input.logger]
 */
export async function sweepDeletedBackups({
  backupDir,
  api,
  pruneOffsite = defaultPruneOffsite,
  logger = console,
}) {
  const log = (message, level) => {
    const line = `[backup-runner] deleted-backup sweep: ${message}`
    if (level !== 'error' && logger.warn) logger.warn(line)
    else logger.error(line)
  }
  let deleted = []
  try {
    deleted = (await api('GET', '/api/internal/backup/jobs/deleted'))?.deleted ?? []
  } catch (error) {
    logger.error(
      `[backup-runner] deleted-backup sweep: fetch failed: ${scrubUrlCredentials(error.message)}`
    )
    return
  }
  for (const row of deleted) {
    const file = typeof row?.artifactFile === 'string' ? row.artifactFile : ''
    // The filename round-trips through the plane database; validate it before
    // it becomes a filesystem path exactly like any other artifact input.
    if (!ARTIFACT_FILE.test(file) || file.includes('/')) {
      logger.error(`[backup-runner] deleted-backup sweep: refusing malformed file for ${row?.id}`)
      continue
    }
    let unlinked = true
    for (const name of [file, checksumSidecarName(file)]) {
      await rm(join(backupDir, name), { force: true }).catch((error) => {
        unlinked = false
        logger.error(
          `[backup-runner] deleted-backup sweep: unlink of ${name} failed: ${error.message}`
        )
      })
    }
    if (!unlinked) continue
    // Offsite copies go by the keys the job recorded at upload time (bare
    // names stay as the fallback for rows that predate key recording) —
    // the same contract as the retention path, read from the tombstone feed
    // so the row survives until the deletion has been attempted.
    const offsite = await pruneOffsite({
      api,
      names: [file],
      recorded: recordedUploads(row.uploads),
      log,
    })
    // No destination list means no offsite delete was even attempted: keep
    // the tombstone so the next sweep retries instead of stranding copies.
    if (offsite?.failed) continue
    await api('DELETE', `/api/internal/backup/jobs/${row.id}`).catch((error) => {
      logger.error(
        `[backup-runner] deleted-backup sweep: row drop for ${row.id} failed: ${error.message}`
      )
    })
  }
}
