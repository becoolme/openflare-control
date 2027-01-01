import { createHash } from 'node:crypto'
import { readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ARTIFACT_FILE, ARTIFACT_JOB_ID, JOB_ID, removeLocalArtifact } from './backup.mjs'
import { pruneOffsite as defaultPruneOffsite, recordedUploads } from './retentionOps.mjs'

/**
 * Durable two-phase retention pruning. The upload keys needed to delete an
 * offsite copy live in the plane row that retention eventually removes, so
 * they are captured into a small journal in the backup directory before the
 * first destructive step. Every step after that is idempotent (S3 DELETE,
 * local rm -f, row DELETE): a runner that crashes anywhere simply re-runs the
 * journaled sequence on the next sweep instead of losing the only copy of
 * the keys.
 */

const JOURNAL_FILE = /^\.retention-prune-[0-9a-f]{64}\.json$/
const journalName = (file) =>
  `.retention-prune-${createHash('sha256').update(file).digest('hex')}.json`

const validArtifactFile = (file) =>
  typeof file === 'string' && ARTIFACT_FILE.test(file) && !file.includes('/')

function normalizeJournal(value) {
  if (value?.version !== 1 || !validArtifactFile(value.file)) return null
  const jobId = typeof value.jobId === 'string' && JOB_ID.test(value.jobId) ? value.jobId : null
  return {
    file: value.file,
    jobId,
    recorded: recordedUploads(value.recorded),
  }
}

async function writeJournal(backupDir, entry) {
  const path = join(backupDir, journalName(entry.file))
  const tmp = `${path}.${process.pid}.tmp`
  await writeFile(
    tmp,
    `${JSON.stringify({ version: 1, file: entry.file, jobId: entry.jobId, recorded: entry.recorded })}\n`,
    { mode: 0o600 }
  )
  await rename(tmp, path)
}

async function readJournals(backupDir, log) {
  const entries = []
  for (const name of await readdir(backupDir)) {
    if (!JOURNAL_FILE.test(name)) continue
    const path = join(backupDir, name)
    try {
      const parsed = normalizeJournal(JSON.parse(await readFile(path, 'utf8')))
      if (!parsed) throw new Error('journal shape is invalid')
      entries.push(parsed)
    } catch (error) {
      log(
        `retention: ignoring unreadable prune journal ${name}: ${
          error instanceof Error ? error.message : String(error)
        }`,
        'error'
      )
    }
  }
  return entries
}

const missingJob = (error) =>
  error?.status === 404 && error?.body?.error?.code === 'OF_BACKUP_JOB_NOT_FOUND'

/**
 * Drop the row only when the plane confirms deletion. The internal DELETE is
 * idempotent and answers deleted:false both for an already-absent row and for
 * a row outside the deletable states; only the former is completion. A live
 * row keeps the journal so a later sweep retries instead of silently
 * stranding backup history.
 */
async function dropJobRow(api, jobId) {
  const result = await api('DELETE', `/api/internal/backup/jobs/${jobId}`)
  if (result?.deleted === true) return
  try {
    await api('GET', `/api/internal/backup/jobs/${jobId}`)
  } catch (error) {
    if (missingJob(error)) return
    throw error
  }
  throw new Error('plane row delete was not confirmed')
}

/**
 * Capture, execute and retry retention pruning. `names` are newly selected
 * victims; journals already present in backupDir are always retried first,
 * even when their local artifact disappeared in an earlier partial pass.
 *
 * Ordering for every victim is deliberate:
 *   1. fetch recorded upload keys and persist them in the journal
 *   2. delete offsite copies; any failure stops this victim here
 *   3. unlink the local artifact and sidecar
 *   4. delete the plane row
 *   5. remove the journal
 */
export async function pruneRetainedArtifacts({
  backupDir,
  api,
  names = [],
  pruneOffsite = defaultPruneOffsite,
  removeArtifact = removeLocalArtifact,
  log = () => {},
}) {
  const pending = new Map()
  for (const entry of await readJournals(backupDir, log)) {
    if (!pending.has(entry.file)) pending.set(entry.file, entry)
  }

  let failed = 0
  for (const file of names) {
    if (!validArtifactFile(file)) {
      log('retention: refusing malformed artifact name in prune selection', 'error')
      failed += 1
      continue
    }
    if (pending.has(file)) continue
    const jobId = ARTIFACT_JOB_ID.exec(file)?.[1] ?? null
    let recorded = []
    if (jobId) {
      try {
        const data = await api('GET', `/api/internal/backup/jobs/${jobId}`)
        recorded = recordedUploads(data?.job?.uploads)
      } catch (error) {
        if (missingJob(error)) {
          log(
            `retention: plane row for ${file} is already gone; falling back to bare object names`,
            'error'
          )
        } else {
          failed += 1
          log(
            `retention: upload-key capture for ${file} failed before any delete: ${
              error instanceof Error ? error.message : String(error)
            }`,
            'error'
          )
          continue
        }
      }
    }
    const entry = { file, jobId, recorded }
    try {
      await writeJournal(backupDir, entry)
    } catch (error) {
      failed += 1
      log(
        `retention: prune journal for ${file} could not be persisted; nothing deleted: ${
          error instanceof Error ? error.message : String(error)
        }`,
        'error'
      )
      continue
    }
    pending.set(file, entry)
  }

  let completed = 0
  for (const entry of pending.values()) {
    let offsite
    try {
      offsite = await pruneOffsite({
        api,
        names: [entry.file],
        recorded: entry.recorded,
        log,
      })
    } catch (error) {
      offsite = { failed: true }
      log(
        `retention: offsite prune of ${entry.file} failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
        'error'
      )
    }
    if (offsite?.failed) {
      failed += 1
      continue
    }

    try {
      await removeArtifact({ backupDir, name: entry.file })
    } catch (error) {
      failed += 1
      log(
        `retention: local unlink of ${entry.file} failed after offsite prune: ${
          error instanceof Error ? error.message : String(error)
        }`,
        'error'
      )
      continue
    }

    if (entry.jobId) {
      try {
        await dropJobRow(api, entry.jobId)
      } catch (error) {
        if (!missingJob(error)) {
          failed += 1
          log(
            `retention: plane row delete for ${entry.file} failed; journal kept for retry: ${
              error instanceof Error ? error.message : String(error)
            }`,
            'error'
          )
          continue
        }
      }
    }

    try {
      await rm(join(backupDir, journalName(entry.file)), { force: true })
      completed += 1
    } catch (error) {
      failed += 1
      log(
        `retention: prune journal cleanup for ${entry.file} failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
        'error'
      )
    }
  }

  return { completed, failed, pending: pending.size - completed }
}
