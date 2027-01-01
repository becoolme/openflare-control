import { randomUUID } from 'node:crypto'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'

/** Stage the new cache under a name unique to this call. A shared
 *  `.${process.pid}.tmp` name is not safe: concurrent writers would truncate
 *  and rename the same file, so one rename could move the other writer's
 *  staging file away and fail with ENOENT. */
function stagedPath(file) {
  return `${file}.${process.pid}-${randomUUID()}.tmp`
}

/** A missing or corrupt cache is not an error: the next check replaces it. */
export async function readLastCheckFile(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return null
  }
}

/** Atomically replace the cached check. `tagsByImage` is discovery detail for
 *  admission, not part of the cached offer, so it is not persisted. */
export async function writeLastCheckFile(file, check) {
  const stored = { ...check, checkedAt: new Date().toISOString() }
  delete stored.tagsByImage
  const tmp = stagedPath(file)
  try {
    await writeFile(tmp, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o600 })
    await rename(tmp, file)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
  return stored
}

/** Serialize cache refreshes in one process so overlapping checks apply in
 *  call order and the last completed check wins deterministically. Each caller
 *  still receives its own result or error; a failed write does not poison the
 *  queue for later writes. */
export function createLastCheckWriter(file) {
  let pending = Promise.resolve()
  return (check) => {
    const write = pending.then(() => writeLastCheckFile(file, check))
    pending = write.catch(() => {})
    return write
  }
}
