import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, opendir, readlink } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGzip } from 'node:zlib'
import { isValidCommitSha, RunnerError } from 'openflare-runner-core'

/**
 * Deterministic build-context packing for git-sourced app builds (design in
 * `docs/app-git-sources.md` §5.3). The checkout already happened in
 * {@link import('./gitClone.mjs').GitCloner.cloneExactCommit}, which verifies
 * the exact commit (`GIT_COMMIT_MISMATCH`) and refuses persisted credential
 * material; this module only turns the verified working tree into the
 * canonical gzip-compressed tar the plane stores as the build context:
 *
 * - the complete repository tree at the commit, excluding every `.git`
 *   directory — the context is deliberately not filtered to a binding's
 *   `rootDirectory`, which is a routing input only;
 * - stable path ordering, zero timestamps and normalized owners/modes, so
 *   the same commit always packs to the same SHA-256;
 * - submodules and Git LFS inputs fail closed instead of packing empty
 *   directories or pointer files;
 * - symlinks are emitted as symlink entries, never followed, and only when
 *   their target stays inside the repository tree.
 */

/** Job kind a claimed app source job carries once the plane queues checkouts. */
export const BUILD_CONTEXT_JOB_KIND = 'build-context'

const TAR_BLOCK = 512
const DEFAULT_MAX_COMPRESSED_BYTES = 100 * 1024 * 1024
const DEFAULT_MAX_EXTRACTED_BYTES = 1024 * 1024 * 1024
const DEFAULT_MAX_ENTRIES = 100_000
const MAX_PATH_BYTES = 512
const LFS_POINTER_PREFIX = Buffer.from('version https://git-lfs.github.com/spec/v1\n', 'utf8')

/**
 * @typedef {object} BuildContextLimits
 * @property {number} maxCompressedBytes compressed tar.gz byte cap
 * @property {number} maxExtractedBytes uncompressed file and metadata payload byte cap
 * @property {number} maxEntries tar entry cap, including metadata headers
 */

/**
 * @typedef {object} PackedBuildContext
 * @property {string} sha256 lowercase hex SHA-256 over the exact compressed bytes
 * @property {number} bytes compressed byte count
 * @property {number} entries tar entries written (directories, files, symlinks)
 * @property {number} extractedBytes regular-file bytes written
 */

/**
 * @param {Partial<BuildContextLimits>} [options]
 * @returns {BuildContextLimits}
 */
function normalizeLimits(options = {}) {
  const limits = {
    maxCompressedBytes: options.maxCompressedBytes ?? DEFAULT_MAX_COMPRESSED_BYTES,
    maxExtractedBytes: options.maxExtractedBytes ?? DEFAULT_MAX_EXTRACTED_BYTES,
    maxEntries: options.maxEntries ?? DEFAULT_MAX_ENTRIES,
  }
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new RunnerError('GIT_CONTEXT_INPUT_INVALID', `build context limit ${name} is invalid`, {
        step: 'pack',
      })
    }
  }
  return limits
}

/** @param {string} message */
function unsupported(message) {
  return new RunnerError('GIT_CONTEXT_UNSUPPORTED_INPUT', message, { step: 'pack' })
}

/** @param {string} message */
function invalid(message) {
  return new RunnerError('GIT_CONTEXT_INVALID', message, { step: 'pack' })
}

/** @param {string} message */
function tooLarge(message) {
  return new RunnerError('GIT_CONTEXT_TOO_LARGE', message, { step: 'pack' })
}

/**
 * @param {Buffer} target
 * @param {string} value
 * @param {number} offset
 * @param {number} length
 */
function writeString(target, value, offset, length) {
  const bytes = Buffer.from(value, 'utf8')
  bytes.copy(target, offset, 0, Math.min(bytes.byteLength, length))
}

/**
 * @param {Buffer} target
 * @param {number} value
 * @param {number} offset
 * @param {number} length
 */
function writeOctal(target, value, offset, length) {
  const text = Math.trunc(value)
    .toString(8)
    .padStart(length - 1, '0')
  if (text.length > length - 1) throw invalid('tar numeric field is too large')
  writeString(target, text, offset, length - 1)
}

/**
 * @param {{ name: string, kind: 'file' | 'directory' | 'symlink' | 'pax', size: number, mode: number, linkname?: string }} entry
 * @returns {Buffer}
 */
function tarHeader({ name, kind, size, mode, linkname }) {
  const header = Buffer.alloc(TAR_BLOCK)
  writeString(header, name || 'PaxHeader', 0, 100)
  writeOctal(header, mode, 100, 8)
  writeOctal(header, 0, 108, 8)
  writeOctal(header, 0, 116, 8)
  writeOctal(header, size, 124, 12)
  writeOctal(header, 0, 136, 12)
  for (let index = 148; index < 156; index++) header[index] = 0x20
  const type = kind === 'directory' ? '5' : kind === 'symlink' ? '2' : kind === 'pax' ? 'x' : '0'
  header[156] = type.charCodeAt(0)
  if (linkname) writeString(header, linkname, 157, 100)
  writeString(header, 'ustar', 257, 5)
  writeString(header, '00', 263, 2)
  let checksum = 0
  for (const byte of header) checksum += byte
  writeString(header, `${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8)
  return header
}

/** @param {number} size */
function paddingLength(size) {
  return (TAR_BLOCK - (size % TAR_BLOCK)) % TAR_BLOCK
}

/**
 * @param {string} key
 * @param {string} value
 * @returns {Buffer}
 */
function paxRecord(key, value) {
  const body = Buffer.from(`${key}=${value}\n`, 'utf8')
  let digits = 1
  for (;;) {
    const length = digits + 1 + body.byteLength
    const nextDigits = String(length).length
    if (nextDigits === digits) return Buffer.concat([Buffer.from(`${length} `, 'ascii'), body])
    digits = nextDigits
  }
}

/** @param {string} path */
function needsPax(path) {
  if (Buffer.byteLength(path, 'utf8') > 100) return true
  for (let index = 0; index < path.length; index++) if (path.charCodeAt(index) > 0x7f) return true
  return false
}

/** @param {string} path */
function fallbackTarName(path) {
  const basename = path.slice(path.lastIndexOf('/') + 1)
  const ascii = basename.replace(/[^\x20-\x7e]/g, '_')
  return ascii.slice(-90) || 'entry'
}

/**
 * @typedef {object} ContextEntry
 * @property {string} path repository-relative POSIX path, no leading `./`
 * @property {string} absolute filesystem path
 * @property {'file' | 'directory' | 'symlink'} kind
 * @property {number} size regular-file size (0 for directories and symlinks)
 * @property {number} mode normalized tar mode
 * @property {string} [linkname] symlink target, repository-internal only
 */

/**
 * Yield the entries of a checked-out tree in stable path order. The top-level
 * `.git` directory is skipped; any other `.git` entry and `.gitmodules` mean
 * submodule input, which phase 1 does not support.
 *
 * @param {string} root resolved repository root
 * @param {string} dirAbs absolute directory being listed
 * @param {string} prefix repository-relative prefix ('' at the root)
 * @param {() => void} chargeEntry shared entry-budget charge for every non-skipped tree entry
 * @returns {AsyncGenerator<ContextEntry>}
 */
async function* walkEntries(root, dirAbs, prefix, chargeEntry) {
  // Read directory names incrementally. readdir().sort() materializes an
  // attacker-controlled flat directory before the tar entry budget has seen
  // even one entry; charging while scanning keeps both the sorted buffer and
  // the total listing work bounded by maxEntries. The root .git directory is
  // inspected below but never becomes a tar entry, so it is not charged.
  const directory = await opendir(dirAbs)
  /** @type {string[]} */
  const names = []
  try {
    for (;;) {
      const entry = await directory.read()
      if (entry === null) break
      const name = entry.name
      const rel = prefix ? `${prefix}/${name}` : name
      if (rel !== '.git') chargeEntry()
      names.push(name)
    }
  } finally {
    await directory.close()
  }
  names.sort()
  for (const name of names) {
    const rel = prefix ? `${prefix}/${name}` : name
    const absolute = join(dirAbs, name)
    if (name === '.git') {
      if (rel !== '.git') {
        throw unsupported('submodule checkouts are not supported in a build context')
      }
      const stat = await lstat(absolute)
      if (!stat.isDirectory()) {
        throw unsupported('a .git file instead of a directory is not supported')
      }
      continue
    }
    if (name === '.gitmodules') {
      throw unsupported('submodule checkouts are not supported in a build context')
    }
    if (Buffer.byteLength(rel, 'utf8') > MAX_PATH_BYTES) {
      throw invalid(`build context path exceeds the ${MAX_PATH_BYTES}-byte cap: ${rel}`)
    }
    const stat = await lstat(absolute)
    if (stat.isDirectory()) {
      yield { path: rel, absolute, kind: 'directory', size: 0, mode: 0o755 }
      yield* walkEntries(root, absolute, rel, chargeEntry)
    } else if (stat.isSymbolicLink()) {
      const target = await readlink(absolute)
      if (target.startsWith('/') || /^[A-Za-z]:/.test(target) || target.includes('\0')) {
        throw invalid(`build context symlink escapes the repository tree: ${rel}`)
      }
      const resolved = resolve(dirname(absolute), target)
      if (resolved !== root && !resolved.startsWith(root + sep)) {
        throw invalid(`build context symlink escapes the repository tree: ${rel}`)
      }
      yield { path: rel, absolute, kind: 'symlink', size: 0, mode: 0o755, linkname: target }
    } else if (stat.isFile()) {
      yield {
        path: rel,
        absolute,
        kind: 'file',
        size: stat.size,
        mode: stat.mode & 0o111 ? 0o755 : 0o644,
      }
    } else {
      throw invalid(`build context entry is not a file, directory, or symlink: ${rel}`)
    }
  }
}

/**
 * Stream one regular file's bytes, rejecting LFS pointer files. The first
 * chunk is inspected before anything is emitted for the entry's content.
 *
 * @param {ContextEntry} entry
 * @returns {AsyncGenerator<Buffer>}
 */
async function* fileChunks(entry) {
  const stream = createReadStream(entry.absolute, { highWaterMark: 64 * 1024 })
  let total = 0
  let first = true
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    if (first) {
      first = false
      if (
        buffer.byteLength >= LFS_POINTER_PREFIX.byteLength &&
        Buffer.from(buffer.subarray(0, LFS_POINTER_PREFIX.byteLength)).equals(LFS_POINTER_PREFIX)
      ) {
        throw unsupported(`Git LFS inputs are not supported in a build context: ${entry.path}`)
      }
    }
    total += buffer.byteLength
    yield buffer
  }
  if (total !== entry.size) {
    throw invalid(`build context file changed while packing: ${entry.path}`)
  }
}

/**
 * Pack a checked-out repository tree as a deterministic gzip tar into `sink`.
 * No repository code executes; symlinks are never followed.
 *
 * @param {string} repoDir checked-out repository root (the context root)
 * @param {import('node:stream').Writable} sink compressed bytes destination
 * @param {{ maxCompressedBytes?: number, maxExtractedBytes?: number, maxEntries?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<PackedBuildContext>}
 */
export async function packRepositoryContext(repoDir, sink, options = {}) {
  const limits = normalizeLimits(options)
  const root = resolve(repoDir)
  const state = { entries: 0, budgetedObjects: 0, extractedBytes: 0, payloadBytes: 0 }
  const chargeObject = () => {
    state.budgetedObjects += 1
    if (state.budgetedObjects > limits.maxEntries) {
      throw tooLarge(`build context exceeds the ${limits.maxEntries}-entry cap`)
    }
  }
  /** @param {number} bytes */
  const chargePayload = (bytes) => {
    state.payloadBytes += bytes
    if (state.payloadBytes > limits.maxExtractedBytes) {
      throw tooLarge(`build context exceeds the ${limits.maxExtractedBytes}-byte extracted cap`)
    }
  }

  /** @returns {AsyncGenerator<Buffer>} */
  async function* tarStream() {
    let index = 0
    for await (const entry of walkEntries(root, root, '', chargeObject)) {
      if (options.signal?.aborted) {
        throw new RunnerError('GIT_CONTEXT_CANCELED', 'build context packing canceled', {
          step: 'pack',
        })
      }
      const path = entry.path + (entry.kind === 'directory' ? '/' : '')
      const pax = []
      if (needsPax(path)) pax.push(paxRecord('path', path))
      if (entry.linkname && needsPax(entry.linkname))
        pax.push(paxRecord('linkpath', entry.linkname))
      if (pax.length > 0) {
        const data = Buffer.concat(pax)
        chargeObject()
        chargePayload(data.byteLength)
        yield tarHeader({
          name: `PaxHeaders/${index}`,
          kind: 'pax',
          size: data.byteLength,
          mode: 0o644,
        })
        yield data
        const dataPadding = paddingLength(data.byteLength)
        if (dataPadding) yield Buffer.alloc(dataPadding)
      }
      state.entries += 1
      state.extractedBytes += entry.size
      chargePayload(entry.size)
      yield tarHeader({
        name: needsPax(path) ? fallbackTarName(path) : path,
        kind: entry.kind,
        size: entry.kind === 'file' ? entry.size : 0,
        mode: entry.mode,
        linkname: entry.linkname && !needsPax(entry.linkname) ? entry.linkname : undefined,
      })
      if (entry.kind === 'file') {
        yield* fileChunks(entry)
        const padding = paddingLength(entry.size)
        if (padding) yield Buffer.alloc(padding)
      }
      index += 1
    }
    yield Buffer.alloc(TAR_BLOCK * 2)
  }

  const hash = createHash('sha256')
  let bytes = 0
  const counting = new Transform({
    transform(chunk, _encoding, callback) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      bytes += buffer.byteLength
      if (bytes > limits.maxCompressedBytes) {
        callback(
          tooLarge(`build context exceeds the ${limits.maxCompressedBytes}-byte compressed cap`)
        )
        return
      }
      hash.update(buffer)
      callback(null, buffer)
    },
  })

  try {
    await pipeline(
      tarStream(),
      createGzip({ level: 9, mtime: 0 }),
      counting,
      sink,
      ...(options.signal ? [{ signal: options.signal }] : [])
    )
  } catch (error) {
    if (options.signal?.aborted && !(error instanceof RunnerError)) {
      throw new RunnerError('GIT_CONTEXT_CANCELED', 'build context packing canceled', {
        step: 'pack',
        cause: error,
      })
    }
    throw error
  }
  return {
    sha256: hash.digest('hex'),
    bytes,
    entries: state.entries,
    extractedBytes: state.extractedBytes,
  }
}

/**
 * The build-context job kind's checkout step: clone and verify the exact
 * commit, then pack the tree at that commit. A commit mismatch never reaches
 * the packer — the cloner throws `GIT_COMMIT_MISMATCH` first — so nothing is
 * written to `sink` for a moved branch.
 *
 * `cloneInput` is the {@link import('./gitClone.mjs').GitCloner.cloneExactCommit}
 * input; its `destination` is both the clone target and the context root.
 *
 * @param {{ cloner: { cloneExactCommit(input: object): Promise<void> }, cloneInput: { commitSha: string, destination: string }, sink: import('node:stream').Writable, packOptions?: Parameters<typeof packRepositoryContext>[2] }} input
 * @returns {Promise<PackedBuildContext & { commitSha: string }>}
 */
export async function produceBuildContext(input) {
  if (!input?.cloner || typeof input.cloner.cloneExactCommit !== 'function') {
    throw new RunnerError('GIT_CONTEXT_INPUT_INVALID', 'build context cloner is missing', {
      step: 'clone',
    })
  }
  if (!isValidCommitSha(input.cloneInput?.commitSha)) {
    throw new RunnerError('GIT_CONTEXT_INPUT_INVALID', 'build context commit is invalid', {
      step: 'clone',
    })
  }
  await input.cloner.cloneExactCommit(input.cloneInput)
  const packed = await packRepositoryContext(
    input.cloneInput.destination,
    input.sink,
    input.packOptions ?? {}
  )
  return { ...packed, commitSha: input.cloneInput.commitSha }
}
