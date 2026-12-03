// Atomic file materialization for the all-in-one cell bootstrap.
//
// The bootstrap seeds credentials and config files onto shared volumes
// exactly once (never rotating silently). A plain writeFile to the final
// path is not enough: a crash or power loss mid-write leaves a truncated
// file that the write-once check then treats as valid forever. Every write
// here is tmp-file + fsync + atomic rename + directory fsync instead, so a
// final path only ever appears complete or not at all, and `fileUsable`
// floors let recovery re-write files a pre-atomic bootstrap left truncated.

import { open, rename, stat, unlink } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'

// A rename is atomic in the directory entry cache the moment it happens,
// but durability of that entry needs the parent directory itself fsynced —
// otherwise a host crash can roll back to the pre-rename state.
const fsyncParentDir = async (path) => {
  const handle = await open(dirname(path), 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

// Write `content` to `path` atomically: exclusive tmp in the same directory
// (rename never crosses filesystems), fsync before rename, directory fsync
// after. `uid`/`gid` are applied with fchown before the fsync so ownership
// is part of the same durable metadata flush.
export const writeFileAtomic = async (path, content, { mode = 0o600, uid, gid } = {}) => {
  const tmp = join(dirname(path), `.write-tmp-${process.pid}-${randomBytes(6).toString('hex')}`)
  let handle
  try {
    handle = await open(tmp, 'wx', mode)
    await handle.writeFile(content)
    if (uid !== undefined) await handle.chown(uid, gid ?? uid)
    await handle.sync()
    await handle.close()
    handle = undefined
    await rename(tmp, path)
  } catch (err) {
    if (handle !== undefined) await handle.close().catch(() => {})
    // Best-effort: never leave a partial tmp behind, never mask the cause.
    await unlink(tmp).catch(() => {})
    throw err
  }
  await fsyncParentDir(path)
}

// A file counts as usable only when it exists as a regular file of at least
// `minBytes`. Anything smaller is treated as absent: a truncated write is
// never a valid credential, and rewriting it is repair, not rotation.
export const fileUsable = async (path, minBytes) => {
  try {
    const s = await stat(path)
    return s.isFile() && s.size >= minBytes
  } catch {
    return false
  }
}

// Write-once with truncation recovery. An existing file of at least
// `minBytes` is never touched (no silent rotation); anything absent or
// shorter is (re)written atomically. The default floor is the exact byte
// length of the content being written — correct for fixed-shape material
// like the hex secrets, where truncation always yields a strictly shorter
// file. Callers seeding files that someone else later owns pass a lower
// floor explicitly.
export const writeOnce = async (path, content, { mode = 0o600, uid, gid, minBytes } = {}) => {
  const floor = minBytes ?? Buffer.byteLength(content)
  if (await fileUsable(path, floor)) return false
  await writeFileAtomic(path, content, { mode, uid, gid })
  return true
}
