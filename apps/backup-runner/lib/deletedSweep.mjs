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
import { scrubUrlCredentials } from './s3.mjs'

/**
 * @param {object} input
 * @param {string} input.backupDir
 * @param {(method: string, path: string) => Promise<any>} input.api plane internal API caller
 * @param {(names: string[]) => Promise<void>} input.pruneOffsite offsite-copy deletion (best effort inside)
 * @param {{ error: (msg: string) => void }} [input.logger]
 */
export async function sweepDeletedBackups({ backupDir, api, pruneOffsite, logger = console }) {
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
    await pruneOffsite([file])
    await api('DELETE', `/api/internal/backup/jobs/${row.id}`).catch((error) => {
      logger.error(
        `[backup-runner] deleted-backup sweep: row drop for ${row.id} failed: ${error.message}`
      )
    })
  }
}
