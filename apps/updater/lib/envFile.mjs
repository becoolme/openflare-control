// Minimal dotenv line editing. The updater only ever writes
// OPENFLARE_IMAGE_TAG; secrets and comments are preserved byte-for-byte
// outside that one logical line.

import { randomUUID } from 'node:crypto'
import { chmod, chown, lstat, open, rename, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'

const keyPattern = String.raw`[A-Za-z_][A-Za-z0-9_]*`

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Interpret the raw text after `=` with Compose dotenv semantics: a quoted
 * value ends at its closing quote and any trailing comment after it is
 * dropped (`"v1" # pinned` reads as `v1`), an unquoted value ends at a
 * whitespace-introduced `#` comment (`v1 # pinned` reads as `v1`, while
 * `v1#pinned` keeps the `#`), and a `#` right after `=` is an empty value
 * with a comment. Previously the whole remainder was returned after a plain
 * trim, so version detection saw `'v1.2.3 # pinned'` and reported a false
 * mismatch against the version Compose actually resolves.
 */
function parseEnvValue(value) {
  const trimmed = value.replace(/^[ \t]+/, '')
  if (trimmed.startsWith('#')) return ''
  const quote = trimmed[0]
  if (quote === '"' || quote === "'") {
    let end = -1
    for (let i = 1; i < trimmed.length; i++) {
      const ch = trimmed[i]
      // A backslash-escaped quote does not close a double-quoted value. The
      // escape itself is kept verbatim, matching the previous whole-string
      // unquoting this reader has always done.
      if (quote === '"' && ch === '\\') {
        i++
        continue
      }
      if (ch === quote) {
        end = i
        break
      }
    }
    if (end >= 0) return trimmed.slice(1, end)
    return trimmed.replace(/[ \t]+$/, '')
  }
  const comment = /[ \t]#/.exec(trimmed)
  const raw = comment ? trimmed.slice(0, comment.index) : trimmed
  return raw.replace(/[ \t]+$/, '')
}

/** Return the active (not commented) values for a key. This intentionally
 *  does not execute shell syntax; it supports the dotenv subset used by the
 *  installer (`KEY=value` and optional `export KEY=value`). */
export function readEnvValues(text, key) {
  if (!new RegExp(`^${keyPattern}$`).test(key)) {
    throw new Error(`invalid dotenv key: ${key}`)
  }
  const re = new RegExp(String.raw`^(?:export[ \t]+)?${escapeRegExp(key)}[ \t]*=(.*)$`)
  const values = []
  for (const rawLine of text.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (/^[ \t]*#/.test(line) || /^[ \t]*$/.test(line)) continue
    const match = re.exec(line)
    if (match) values.push(parseEnvValue(match[1]))
  }
  return values
}

export function readEnvValue(text, key) {
  const values = readEnvValues(text, key)
  return values.length ? values.at(-1) : null
}

/** Replace the one active image-tag line when present. A single commented
 *  tag line may be activated for legacy setup output, but duplicate active
 *  assignments are ambiguous and fail closed instead of being half-edited. */
export function upsertEnvValue(text, key, value) {
  if (!new RegExp(`^${keyPattern}$`).test(key)) {
    throw new Error(`invalid dotenv key: ${key}`)
  }
  if (/[\r\n]/.test(value)) throw new Error(`dotenv value for ${key} must be single-line`)

  const escaped = escapeRegExp(key)
  const activeRe = new RegExp(String.raw`^(?:export[ \t]+)?${escaped}[ \t]*=`)
  const commentedRe = new RegExp(String.raw`^#[ \t]*(?:export[ \t]+)?${escaped}[ \t]*=`)
  const lines = text.split('\n')
  const activeIndexes = []
  let commentedIndex = -1

  for (const [index, rawLine] of lines.entries()) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (activeRe.test(line)) {
      activeIndexes.push(index)
    } else if (commentedIndex === -1 && commentedRe.test(line)) {
      commentedIndex = index
    }
  }

  if (activeIndexes.length > 1) {
    throw new Error(`duplicate active ${key} entries in env file`)
  }

  const replacement = `${key}=${value}`
  const replaceAt = activeIndexes[0] ?? commentedIndex
  if (replaceAt !== undefined && replaceAt !== -1) {
    lines[replaceAt] = `${replacement}${lines[replaceAt].endsWith('\r') ? '\r' : ''}`
    const out = lines.join('\n')
    return out.endsWith('\n') ? out : `${out}\n`
  }

  const prefix = text.length === 0 ? '' : text.endsWith('\n') ? text : `${text}\n`
  return `${prefix}${replacement}\n`
}

async function fsyncDirectory(path) {
  let handle
  try {
    handle = await open(path, 'r')
    await handle.sync()
  } catch {
    // Some virtualized Docker filesystems do not support directory fsync.
    // Rename atomicity is still provided by the filesystem namespace.
  } finally {
    await handle?.close().catch(() => {})
  }
}

/** Atomically replace an existing env file while preserving its mode and
 *  ownership as far as the runtime filesystem permits. The temporary file is
 *  created in the same directory with a restrictive mode, written and fsynced
 *  before rename; a symlink target is never followed. */
export async function writeEnvAtomic(envPath, text) {
  const prior = await lstat(envPath)
  if (prior.isSymbolicLink()) {
    throw new Error(`refusing to replace symlink env file: ${envPath}`)
  }
  if (!prior.isFile()) {
    throw new Error(`env path is not a regular file: ${envPath}`)
  }

  const mode = prior.mode & 0o777 || 0o600
  const tmp = `${envPath}.updater-${process.pid}-${randomUUID()}.tmp`
  let handle
  try {
    // Create 0600 first so secret material is never exposed by a permissive
    // inherited umask, then chmod to the exact prior mode before rename.
    handle = await open(tmp, 'wx', 0o600)
    await handle.writeFile(text, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    try {
      await chown(tmp, prior.uid, prior.gid)
    } catch {
      // A non-root updater cannot take ownership of a host-root-owned file,
      // but it can still preserve the shared state group so backup-runner can
      // read the replaced env file.
      if (typeof process.getuid === 'function' && process.getuid() !== 0) {
        try {
          await chown(tmp, -1, prior.gid)
        } catch {
          // Docker Desktop filesystems may not expose chown semantics.
        }
      }
    }
    await chmod(tmp, mode)
    await rename(tmp, envPath)
    await fsyncDirectory(dirname(envPath))
  } catch (error) {
    await unlink(tmp).catch(() => {})
    throw error
  } finally {
    await handle?.close().catch(() => {})
  }
}
