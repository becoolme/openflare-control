import { createHash } from 'node:crypto'
import { chmod, lchown, mkdir, open, rm, symlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { PassThrough, Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import { RunnerError } from 'openflare-runner-core'

/**
 * Streaming extraction of an untrusted build context
 * (docs/image-build-pipeline.md §5.2, §5.4). The context is a
 * gzip-compressed tar. The extractor verifies the pinned SHA-256 over the
 * compressed bytes while it writes files, and rejects anything that could
 * escape the extraction root:
 *
 * - absolute paths, `..` components, NUL bytes and non-UTF-8 paths;
 * - device nodes, FIFOs, hard links and every unknown tar entry type;
 * - symlinks whose target is absolute or resolves outside the root, and any
 *   later entry that would write through a symlink created earlier;
 * - setuid, setgid and sticky bits; extracted entries get a fixed owner and
 *   mode.
 *
 * The whole extraction is bounded: compressed bytes, decompressed tar bytes,
 * file and metadata payload bytes, archive objects and path length are
 * checked before and during streaming. A breach is a terminal
 * `BUILD_LIMIT_EXCEEDED`, never a partial tree: the destination is removed on
 * every failure path.
 */

const TAR_BLOCK = 512
const MAX_PAX_BYTES = 64 * 1024
const MAX_PAX_GLOBAL_KEYS = 256
const MAX_PAX_GLOBAL_BYTES = 64 * 1024
const TAR_ENTRY_OVERHEAD_BYTES = TAR_BLOCK * 2
const TAR_END_PADDING_BYTES = TAR_BLOCK * 20

export const DEFAULT_CONTEXT_LIMITS = Object.freeze({
  maxCompressedBytes: 100 * 1024 * 1024,
  maxExtractedBytes: 1024 * 1024 * 1024,
  maxEntries: 100_000,
  maxPathBytes: 512,
})

/**
 * @typedef {object} ContextLimits
 * @property {number} maxCompressedBytes
 * @property {number} maxExtractedBytes uncompressed file and metadata payload byte cap
 * @property {number} maxEntries object cap covering tar headers and created directories
 * @property {number} maxPathBytes
 */

/**
 * @param {Partial<ContextLimits>} [options]
 * @returns {ContextLimits}
 */
export function normalizeContextLimits(options = {}) {
  const limits = {
    maxCompressedBytes: options.maxCompressedBytes ?? DEFAULT_CONTEXT_LIMITS.maxCompressedBytes,
    maxExtractedBytes: options.maxExtractedBytes ?? DEFAULT_CONTEXT_LIMITS.maxExtractedBytes,
    maxEntries: options.maxEntries ?? DEFAULT_CONTEXT_LIMITS.maxEntries,
    maxPathBytes: options.maxPathBytes ?? DEFAULT_CONTEXT_LIMITS.maxPathBytes,
  }
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new RunnerError('BUILD_CONTEXT_INVALID', `build context limit ${name} is invalid`, {
        step: 'prepare',
      })
    }
  }
  return limits
}

/** @param {string} message */
function invalidContext(message) {
  return new RunnerError('BUILD_CONTEXT_INVALID', message, { step: 'prepare' })
}

/** @param {string} message */
function limitExceeded(message) {
  return new RunnerError('BUILD_LIMIT_EXCEEDED', message, { step: 'prepare' })
}

/** @param {string} message */
function contextIntegrity(message) {
  return new RunnerError('BUILD_CONTEXT_INTEGRITY', message, { step: 'prepare' })
}

/**
 * A response that ends cleanly before the pinned compressed length is not a
 * gzip or object-store verdict: the bytes never crossed the runner's HTTP
 * transport boundary. Keep that class distinct so it can be retried without
 * hiding a corrupt or hostile archive.
 */
class ContextTransportError extends RunnerError {
  /**
   * @param {number} expectedBytes
   * @param {number} receivedBytes
   */
  constructor(expectedBytes, receivedBytes) {
    super(
      'BUILD_CONTEXT_TRANSPORT',
      `build context download ended after ${receivedBytes} of ${expectedBytes} compressed bytes`,
      {
        step: 'prepare',
        metadata: { expectedBytes, receivedBytes },
      }
    )
    this.name = 'ContextTransportError'
  }
}

/**
 * Count the compressed bytes crossing the download boundary and turn a clean,
 * early EOF into a transport error. This must sit before gunzip: a detached
 * or otherwise lost transport chunk can otherwise look like an empty gzip
 * stream even though the plane advertised a non-empty object.
 *
 * @param {AsyncIterable<Uint8Array>} source
 * @param {number} expectedBytes
 * @param {AbortSignal} signal
 * @returns {AsyncIterable<Uint8Array>}
 */
async function* transportBoundedSource(source, expectedBytes, signal) {
  let receivedBytes = 0
  for await (const chunk of source) {
    receivedBytes += chunk.byteLength
    yield chunk
  }
  if (receivedBytes < expectedBytes) {
    if (signal.aborted) throw new Error('build context download aborted')
    throw new ContextTransportError(expectedBytes, receivedBytes)
  }
}

/**
 * Node reports zlib failures with an `errno` and a `code` from the zlib error
 * table (Z_BUF_ERROR, Z_DATA_ERROR, ...). Recognising them here keeps a
 * truncated context from being reported as an internal runner fault.
 *
 * @param {unknown} error
 * @returns {error is { code: string, errno?: number }}
 */
function isZlibError(error) {
  if (!error || typeof error !== 'object') return false
  const code = /** @type {{ code?: unknown }} */ (error).code
  return typeof code === 'string' && /^Z_[A-Z_]+$/.test(code)
}

/**
 * @typedef {object} ExtractedContext
 * @property {string} sha256 verified lowercase hex SHA-256 of the compressed bytes
 * @property {number} bytes compressed byte count
 * @property {number} entries filesystem entries extracted
 * @property {number} extractedBytes regular-file bytes written
 */

/**
 * @param {Uint8Array} block
 * @param {number} offset
 * @param {number} length
 * @returns {string}
 */
function cString(block, offset, length) {
  let end = offset + length
  for (let index = offset; index < end; index += 1) {
    if (block[index] === 0) {
      end = index
      break
    }
  }
  return Buffer.from(block.subarray(offset, end)).toString('utf8')
}

/**
 * @param {Uint8Array} block
 * @param {number} offset
 * @param {number} length
 * @returns {number}
 */
function octalField(block, offset, length) {
  const slice = block.subarray(offset, offset + length)
  // GNU base-256 numeric fields set the high bit. The build pipeline writes
  // ustar headers only, so an untrusted context cannot need this encoding.
  if (slice[0] & 0x80) throw invalidContext('tar header uses an unsupported numeric encoding')
  const text = Buffer.from(slice).toString('ascii').replace(/\0.*$/s, '').trim()
  if (!/^[0-7]*$/.test(text)) throw invalidContext('tar header has an invalid numeric field')
  if (text === '') return 0
  return Number.parseInt(text, 8)
}

/**
 * @param {Uint8Array} block
 * @returns {boolean}
 */
function verifyChecksum(block) {
  const declared = octalField(block, 148, 8)
  let unsigned = 0
  let signed = 0
  for (let index = 0; index < TAR_BLOCK; index += 1) {
    const byte = index >= 148 && index < 156 ? 0x20 : block[index]
    unsigned += byte
    signed += byte > 127 ? byte - 256 : byte
  }
  return declared === unsigned || declared === signed
}

/**
 * @param {Uint8Array} data
 * @returns {Map<string, string>}
 */
function parsePaxRecords(data) {
  const records = new Map()
  let offset = 0
  while (offset < data.byteLength) {
    let space = -1
    for (let index = offset; index < Math.min(data.byteLength, offset + 16); index += 1) {
      if (data[index] === 0x20) {
        space = index
        break
      }
    }
    if (space <= offset) throw invalidContext('tar pax record has an invalid length prefix')
    const length = Number.parseInt(Buffer.from(data.subarray(offset, space)).toString('ascii'), 10)
    if (!Number.isSafeInteger(length) || length <= space - offset + 1) {
      throw invalidContext('tar pax record has an invalid length')
    }
    const end = offset + length
    if (end > data.byteLength || data[end - 1] !== 0x0a) {
      throw invalidContext('tar pax record is truncated')
    }
    const body = Buffer.from(data.subarray(space + 1, end - 1)).toString('utf8')
    const separator = body.indexOf('=')
    if (separator <= 0) throw invalidContext('tar pax record has an invalid shape')
    records.set(body.slice(0, separator), body.slice(separator + 1))
    offset = end
  }
  return records
}

/**
 * @param {string} value
 * @param {number} maxPathBytes
 * @returns {{ relative: string, parts: string[] }}
 */
function normalizeArchivePath(value, maxPathBytes) {
  if (value.includes('\0')) throw invalidContext('tar entry path contains a NUL byte')
  if (value.startsWith('/')) throw invalidContext('tar entry uses an absolute path')
  if (/^[A-Za-z]:/.test(value) || value.includes('\\')) {
    throw invalidContext('tar entry uses a non-POSIX path')
  }
  /** @type {string[]} */
  const parts = []
  for (const part of value.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') throw invalidContext('tar entry escapes the extraction root')
    parts.push(part)
  }
  if (parts.length === 0) throw invalidContext('tar entry has an empty path')
  const relative = parts.join('/')
  if (Buffer.byteLength(relative, 'utf8') > maxPathBytes) {
    throw limitExceeded(`tar entry path exceeds the ${maxPathBytes}-byte cap`)
  }
  return { relative, parts }
}

/**
 * Resolve a relative symlink target against its directory without touching the
 * filesystem. A target that pops above the extraction root is an escape.
 *
 * @param {string[]} parentParts
 * @param {string} target
 * @returns {string[]}
 */
function resolveSymlinkTarget(parentParts, target) {
  if (target.includes('\0')) throw invalidContext('tar symlink target contains a NUL byte')
  if (target.startsWith('/') || /^[A-Za-z]:/.test(target) || target.includes('\\')) {
    throw invalidContext('tar symlink target is absolute or non-POSIX')
  }
  /** @type {string[]} */
  const parts = [...parentParts]
  for (const part of target.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (parts.length === 0) throw invalidContext('tar symlink target escapes the extraction root')
      parts.pop()
      continue
    }
    parts.push(part)
  }
  return parts
}

const MAX_SYMLINK_HOPS = 40

/**
 * Resolve a path inside the extracted tree, following the symlinks recorded
 * so far. Lexical resolution of one target is not enough: `a/b -> ..`
 * followed by `c -> a/b/..` stays inside the root lexically but escapes it
 * on the filesystem, and a later symlink can change what an earlier target
 * resolves to. Running this over every symlink once the tree is complete
 * catches both, plus symlink loops.
 *
 * @param {string[]} start already-resolved directory parts
 * @param {string} target
 * @param {Map<string, string>} links relative symlink path -> link target
 */
function resolveInTree(start, target, links) {
  /** @type {string[]} */
  const stack = [...start]
  const queue = target.split('/')
  let hops = 0
  while (queue.length > 0) {
    const part = /** @type {string} */ (queue.shift())
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (stack.length === 0) {
        throw invalidContext('tar symlink target escapes the extraction root')
      }
      stack.pop()
      continue
    }
    stack.push(part)
    const link = links.get(stack.join('/'))
    if (link === undefined) continue
    hops += 1
    if (hops > MAX_SYMLINK_HOPS) throw invalidContext('tar symlinks form a loop')
    stack.pop()
    queue.unshift(...link.split('/'))
  }
}

/**
 * @typedef {object} TarHeader
 * @property {string} name
 * @property {string} prefix
 * @property {string} linkname
 * @property {number} mode
 * @property {number} size
 * @property {string} type
 */

/**
 * @param {Uint8Array} block
 * @returns {TarHeader}
 */
function parseTarHeader(block) {
  const magic = cString(block, 257, 6)
  const typeByte = block[156]
  const type = typeByte === 0 ? '0' : String.fromCharCode(typeByte)
  return {
    name: cString(block, 0, 100),
    prefix: magic === 'ustar' ? cString(block, 345, 155) : '',
    linkname: cString(block, 157, 100),
    mode: octalField(block, 100, 8),
    size: octalField(block, 124, 12),
    type,
  }
}

/** @param {number} size */
function paddingLength(size) {
  return (TAR_BLOCK - (size % TAR_BLOCK)) % TAR_BLOCK
}

/** @param {number[]} parts */
function saturatingByteCap(parts) {
  let total = 0
  for (const part of parts) {
    if (part >= Number.MAX_SAFE_INTEGER - total) return Number.MAX_SAFE_INTEGER
    total += part
  }
  return total
}

/**
 * Derive the largest tar stream that can still satisfy the configured entry
 * and payload limits. Each entry contributes at most one header block plus
 * one padding block; the fixed tail allowance covers the end marker and the
 * record padding written by common tar implementations.
 *
 * @param {ContextLimits} limits
 */
function tarStreamByteCap(limits) {
  const entryOverhead =
    limits.maxEntries > Math.floor(Number.MAX_SAFE_INTEGER / TAR_ENTRY_OVERHEAD_BYTES)
      ? Number.MAX_SAFE_INTEGER
      : limits.maxEntries * TAR_ENTRY_OVERHEAD_BYTES
  return saturatingByteCap([limits.maxExtractedBytes, entryOverhead, TAR_END_PADDING_BYTES])
}

class TarExtractor {
  /**
   * @param {{ destination: string, limits: ContextLimits, signal?: AbortSignal }} options
   */
  constructor(options) {
    this.destination = options.destination
    this.limits = options.limits
    this.signal = options.signal
    /** @type {Buffer} */
    this.buffer = Buffer.alloc(0)
    /** @type {'header' | 'body' | 'padding' | 'meta' | 'done'} */
    this.state = 'header'
    this.bodyRemaining = 0
    this.paddingRemaining = 0
    this.extractedBytes = 0
    this.payloadBytes = 0
    this.entries = 0
    this.budgetedObjects = 0
    this.tarBytes = 0
    this.maxTarBytes = tarStreamByteCap(this.limits)
    this.zeroBlocks = 0
    this.sawEnd = false
    /** @type {Map<string, 'file' | 'dir' | 'symlink'>} */
    this.existing = new Map()
    /** @type {Map<string, string>} */
    this.symlinks = new Map()
    /** @type {Map<string, string>} */
    this.paxGlobal = new Map()
    this.paxGlobalBytes = 0
    /** @type {Map<string, string>} */
    this.paxNext = new Map()
    /** @type {string | null} */
    this.longName = null
    /** @type {string | null} */
    this.longLink = null
    /** @type {{ handle: import('node:fs/promises').FileHandle, path: string, mode: number, size: number } | null} */
    this.current = null
    /** @type {{ type: string, chunks: Buffer[], remaining: number, size: number } | null} */
    this.meta = null
  }

  /** @param {Uint8Array} chunk */
  async push(chunk) {
    this.assertActive()
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    this.chargeDecompressedBytes(incoming.byteLength)
    this.buffer = this.buffer.byteLength === 0 ? incoming : Buffer.concat([this.buffer, incoming])
    for (;;) {
      this.assertActive()
      if (this.state === 'done') {
        if (this.buffer.byteLength > 0) {
          for (const byte of this.buffer) {
            if (byte !== 0) throw invalidContext('tar archive has data after its end marker')
          }
          this.buffer = Buffer.alloc(0)
        }
        return
      }
      if (this.state === 'header') {
        if (this.buffer.byteLength < TAR_BLOCK) return
        const block = this.buffer.subarray(0, TAR_BLOCK)
        this.buffer = this.buffer.subarray(TAR_BLOCK)
        await this.onHeader(block)
        continue
      }
      if (this.state === 'meta') {
        if (this.buffer.byteLength === 0) return
        const meta = this.meta
        if (meta === null) throw invalidContext('tar metadata state is invalid')
        const take = Math.min(meta.remaining, this.buffer.byteLength)
        meta.chunks.push(Buffer.from(this.buffer.subarray(0, take)))
        meta.remaining -= take
        this.buffer = this.buffer.subarray(take)
        if (meta.remaining === 0) {
          await this.finishMeta(meta)
          this.meta = null
          const padding = paddingLength(meta.size)
          this.paddingRemaining = padding
          this.state = padding > 0 ? 'padding' : 'header'
        }
        continue
      }
      if (this.state === 'body') {
        const current = this.current
        if (current === null) throw invalidContext('tar body state is invalid')
        if (this.buffer.byteLength === 0) return
        const take = Math.min(this.bodyRemaining, this.buffer.byteLength)
        const slice = this.buffer.subarray(0, take)
        this.buffer = this.buffer.subarray(take)
        await current.handle.write(slice)
        this.extractedBytes += take
        this.bodyRemaining -= take
        if (this.bodyRemaining === 0) {
          await current.handle.close()
          this.current = null
          await chmod(current.path, current.mode)
          await this.applyOwner(current.path)
          const padding = paddingLength(current.size)
          this.paddingRemaining = padding
          this.state = padding > 0 ? 'padding' : 'header'
        }
        continue
      }
      if (this.state === 'padding') {
        if (this.buffer.byteLength === 0) return
        const take = Math.min(this.paddingRemaining, this.buffer.byteLength)
        this.buffer = this.buffer.subarray(take)
        this.paddingRemaining -= take
        if (this.paddingRemaining === 0) this.state = 'header'
        continue
      }
      throw invalidContext('tar parser is in an unknown state')
    }
  }

  assertActive() {
    if (this.signal?.aborted) {
      throw new RunnerError('BUILD_ABORTED', 'build context extraction canceled', {
        step: 'prepare',
      })
    }
  }

  /** @param {Uint8Array} block */
  async onHeader(block) {
    let empty = true
    for (const byte of block) {
      if (byte !== 0) {
        empty = false
        break
      }
    }
    if (empty) {
      this.zeroBlocks += 1
      if (this.zeroBlocks === 1) {
        this.sawEnd = true
        this.state = 'done'
      }
      return
    }
    this.zeroBlocks = 0
    if (!verifyChecksum(block)) throw invalidContext('tar header checksum does not match')
    const header = parseTarHeader(block)
    if (!Number.isSafeInteger(header.mode) || header.mode < 0) {
      throw invalidContext('tar header has an invalid mode')
    }
    if (!Number.isSafeInteger(header.size) || header.size < 0) {
      throw invalidContext('tar header has an invalid size')
    }
    this.budgetObject()

    if (header.type === 'x' || header.type === 'g' || header.type === 'L' || header.type === 'K') {
      if (header.size > MAX_PAX_BYTES) {
        throw invalidContext('tar metadata header exceeds its size cap')
      }
      this.chargePayloadBytes(header.size)
      this.meta = { type: header.type, chunks: [], remaining: header.size, size: header.size }
      this.state = 'meta'
      if (header.size === 0) {
        await this.finishMeta(this.meta)
        this.meta = null
        this.state = 'header'
      }
      return
    }

    if (header.type !== '0' && header.type !== '5' && header.type !== '2') {
      throw invalidContext(`tar entry uses an unsupported type: ${JSON.stringify(header.type)}`)
    }

    const paxPath = this.paxNext.has('path') ? this.paxNext.get('path') : this.paxGlobal.get('path')
    const paxLink = this.paxNext.has('linkpath')
      ? this.paxNext.get('linkpath')
      : this.paxGlobal.get('linkpath')
    this.paxNext = new Map()
    let rawName = paxPath ?? this.longName ?? header.name
    if (paxPath === undefined && this.longName === null && header.prefix) {
      rawName = `${header.prefix}/${header.name}`
    }
    const linkname = paxLink ?? this.longLink ?? header.linkname
    this.longName = null
    this.longLink = null

    await this.processEntry(header.type, rawName, linkname, header.mode, header.size)
  }

  budgetObject() {
    this.budgetedObjects += 1
    if (this.budgetedObjects > this.limits.maxEntries) {
      throw limitExceeded(`build context exceeds the ${this.limits.maxEntries}-entry cap`)
    }
  }

  /** @param {number} bytes */
  chargePayloadBytes(bytes) {
    if (bytes > this.limits.maxExtractedBytes - this.payloadBytes) {
      throw limitExceeded(
        `build context exceeds the ${this.limits.maxExtractedBytes}-byte extracted cap`
      )
    }
    this.payloadBytes += bytes
  }

  /** @param {number} bytes */
  chargeDecompressedBytes(bytes) {
    if (bytes > this.maxTarBytes - this.tarBytes) {
      throw limitExceeded(`build context exceeds the ${this.maxTarBytes}-byte decompressed tar cap`)
    }
    this.tarBytes += bytes
  }

  /**
   * @param {string} type
   * @param {string} rawName
   * @param {string} linkname
   * @param {number} mode
   * @param {number} size
   */
  async processEntry(type, rawName, linkname, mode, size) {
    this.entries += 1
    const { relative, parts } = normalizeArchivePath(rawName, this.limits.maxPathBytes)
    const existing = this.existing.get(relative)
    const kind = type === '5' ? 'dir' : type === '2' ? 'symlink' : 'file'
    if (existing !== undefined) {
      if (existing === 'dir' && kind === 'dir') return
      throw invalidContext(`tar archive contains a duplicate entry: ${relative}`)
    }
    for (let index = 1; index < parts.length; index += 1) {
      const ancestor = parts.slice(0, index).join('/')
      const ancestorKind = this.existing.get(ancestor)
      if (ancestorKind !== undefined && ancestorKind !== 'dir') {
        throw invalidContext(`tar entry writes through a non-directory: ${relative}`)
      }
    }
    if (kind !== 'file' && size !== 0) {
      throw invalidContext(`tar ${kind} entry has a body`)
    }
    await this.ensureParents(parts)
    const path = join(this.destination, ...parts)

    if (kind === 'dir') {
      await mkdir(path, { mode: 0o755 })
      await chmod(path, 0o755)
      await this.applyOwner(path)
      this.existing.set(relative, 'dir')
      return
    }
    if (kind === 'symlink') {
      resolveSymlinkTarget(parts.slice(0, -1), linkname)
      await symlink(linkname, path)
      await this.applyOwner(path)
      this.existing.set(relative, 'symlink')
      this.symlinks.set(relative, linkname)
      return
    }

    this.chargePayloadBytes(size)
    const fileMode = mode & 0o111 ? 0o755 : 0o644
    const handle = await open(path, 'w', fileMode)
    this.existing.set(relative, 'file')
    if (size === 0) {
      await handle.close()
      await chmod(path, fileMode)
      await this.applyOwner(path)
      return
    }
    this.current = { handle, path, mode: fileMode, size }
    this.bodyRemaining = size
    this.state = 'body'
  }

  /** @param {string[]} parts */
  async ensureParents(parts) {
    for (let index = 1; index < parts.length; index += 1) {
      const relative = parts.slice(0, index).join('/')
      if (this.existing.has(relative)) continue
      this.budgetObject()
      const path = join(this.destination, ...parts.slice(0, index))
      await mkdir(path, { mode: 0o755 })
      await chmod(path, 0o755)
      await this.applyOwner(path)
      this.existing.set(relative, 'dir')
    }
  }

  /** @param {string} path */
  async applyOwner(path) {
    if (process.getuid && process.getgid) {
      await lchown(path, process.getuid(), process.getgid())
    }
  }

  /**
   * @param {string} key
   * @param {string} value
   */
  setPaxGlobal(key, value) {
    const keyBytes = Buffer.byteLength(key, 'utf8')
    const valueBytes = Buffer.byteLength(value, 'utf8')
    let nextBytes = this.paxGlobalBytes + keyBytes + valueBytes
    if (this.paxGlobal.has(key)) {
      const previous = this.paxGlobal.get(key) ?? ''
      nextBytes -= keyBytes + Buffer.byteLength(previous, 'utf8')
    } else if (this.paxGlobal.size >= MAX_PAX_GLOBAL_KEYS) {
      throw limitExceeded('tar global pax records exceed the aggregate key cap')
    }
    if (nextBytes > MAX_PAX_GLOBAL_BYTES) {
      throw limitExceeded('tar global pax records exceed the aggregate byte cap')
    }
    this.paxGlobal.set(key, value)
    this.paxGlobalBytes = nextBytes
  }

  /** @param {{ type: string, chunks: Buffer[], size: number }} meta */
  async finishMeta(meta) {
    const data = Buffer.concat(meta.chunks)
    if (meta.type === 'x') {
      this.paxNext = parsePaxRecords(data)
    } else if (meta.type === 'g') {
      for (const [key, value] of parsePaxRecords(data)) this.setPaxGlobal(key, value)
    } else if (meta.type === 'L') {
      this.longName = Buffer.from(data).toString('utf8').replace(/\0.*$/s, '')
    } else if (meta.type === 'K') {
      this.longLink = Buffer.from(data).toString('utf8').replace(/\0.*$/s, '')
    } else {
      throw invalidContext('tar metadata header uses an unsupported type')
    }
  }

  async finish() {
    if (this.state === 'body' || this.state === 'meta' || this.state === 'padding') {
      throw invalidContext('compressed build context is truncated')
    }
    if (!this.sawEnd) throw invalidContext('compressed build context has no end marker')
    for (const [relative, target] of this.symlinks) {
      resolveInTree(relative.split('/').slice(0, -1), target, this.symlinks)
    }
  }

  async destroy() {
    if (this.current) {
      try {
        await this.current.handle.close()
      } catch {
        // The file may already be closed or removed; cleanup is best effort.
      }
      this.current = null
    }
    await rm(this.destination, { recursive: true, force: true })
  }
}

/**
 * Extract a gzip-compressed tar stream into `destination`. The destination is
 * created fresh and removed on every failure path. On success the caller owns
 * it and must remove it after the build.
 *
 * @param {{
 *   source: AsyncIterable<Uint8Array>,
 *   destination: string,
 *   expectedSha256: string,
 *   expectedBytes: number,
 *   limits?: Partial<ContextLimits>,
 *   signal?: AbortSignal,
 * }} input
 * @returns {Promise<ExtractedContext>}
 */
export async function extractBuildContext(input) {
  const limits = normalizeContextLimits(input.limits)
  if (!/^[0-9a-f]{64}$/.test(input.expectedSha256)) {
    throw invalidContext('expected build context SHA-256 is invalid')
  }
  if (!Number.isSafeInteger(input.expectedBytes) || input.expectedBytes < 1) {
    throw invalidContext('expected build context size is invalid')
  }
  const destination = resolve(input.destination)
  const extractor = new TarExtractor({ destination, limits, signal: input.signal })
  const hash = createHash('sha256')
  let compressedBytes = 0

  await rm(destination, { recursive: true, force: true })
  await mkdir(destination, { recursive: true, mode: 0o700 })

  try {
    const hashing = new Transform({
      transform(chunk, _encoding, callback) {
        try {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          compressedBytes += buffer.byteLength
          if (compressedBytes > limits.maxCompressedBytes) {
            throw limitExceeded(
              `build context exceeds the ${limits.maxCompressedBytes}-byte compressed cap`
            )
          }
          hash.update(buffer)
          callback(null, buffer)
        } catch (error) {
          callback(error instanceof Error ? error : new Error(String(error)))
        }
      },
    })
    const output = new PassThrough()
    const run = pipeline(
      Readable.from(input.source),
      hashing,
      createGunzip(),
      output,
      ...(input.signal ? [{ signal: input.signal }] : [])
    )
    try {
      for await (const chunk of output) await extractor.push(chunk)
      await run
    } catch (error) {
      output.destroy()
      await run.catch(() => {})
      // A gzip stream that ends early surfaces as a bare zlib error
      // (Z_BUF_ERROR, errno -5) and would otherwise reach the caller as
      // RUNNER_INTERNAL_ERROR. The context is corrupt or truncated, which is
      // an integrity verdict the plane and the operator can act on.
      if (!(error instanceof RunnerError) && isZlibError(error)) {
        throw contextIntegrity(
          `build context gzip stream is truncated or corrupt (${error.code}): ` +
            `${compressedBytes} compressed bytes read before the failure`
        )
      }
      throw error
    }
    await extractor.finish()
    if (compressedBytes !== input.expectedBytes) {
      throw contextIntegrity(
        `build context compressed size mismatch: expected ${input.expectedBytes}, received ${compressedBytes}`
      )
    }
    const sha256 = hash.digest('hex')
    if (sha256 !== input.expectedSha256) {
      throw contextIntegrity('build context SHA-256 does not match the claimed digest')
    }
    return {
      sha256,
      bytes: compressedBytes,
      entries: extractor.entries,
      extractedBytes: extractor.extractedBytes,
    }
  } catch (error) {
    await extractor.destroy()
    if (input.signal?.aborted && !(error instanceof RunnerError)) {
      throw new RunnerError('BUILD_ABORTED', 'build context extraction canceled', {
        step: 'prepare',
        cause: error,
      })
    }
    throw error
  }
}

/**
 * Download and extract the claimed build context. The caller passes the
 * stream returned by the plane client; an advertised digest or size that
 * disagrees with the claim fails before any bytes are written.
 *
 * @typedef {object} ContextDownload
 * @property {AsyncIterable<Uint8Array>} stream
 * @property {string | null} [sha256]
 * @property {number | null} [bytes]
 * @property {(() => void) | undefined} [close] release the stream without reading it
 */

const CONTEXT_DOWNLOAD_ATTEMPTS = 3

export class BuildContextExtractor {
  /** @param {{ limits?: Partial<ContextLimits> }} [options] */
  constructor(options = {}) {
    this.limits = normalizeContextLimits(options.limits)
  }

  /**
   * @param {{
   *   claim: import('./claim.mjs').BuildClaim,
   *   destination: string,
   *   download: (signal: AbortSignal) => Promise<ContextDownload>,
   *   signal: AbortSignal,
   * }} input
   * @returns {Promise<ExtractedContext>}
   */
  async extract(input) {
    for (let attempt = 1; attempt <= CONTEXT_DOWNLOAD_ATTEMPTS; attempt += 1) {
      const download = await input.download(input.signal)
      if (download.sha256 && download.sha256 !== input.claim.context.sha256) {
        download.close?.()
        throw contextIntegrity('downloaded build context does not match the claimed SHA-256')
      }
      if (
        typeof download.bytes === 'number' &&
        Number.isSafeInteger(download.bytes) &&
        download.bytes !== input.claim.context.bytes
      ) {
        download.close?.()
        throw contextIntegrity('downloaded build context does not match the claimed size')
      }
      try {
        return await extractBuildContext({
          source: transportBoundedSource(download.stream, input.claim.context.bytes, input.signal),
          destination: input.destination,
          expectedSha256: input.claim.context.sha256,
          expectedBytes: input.claim.context.bytes,
          limits: this.limits,
          signal: input.signal,
        })
      } catch (error) {
        download.close?.()
        if (
          !(error instanceof ContextTransportError) ||
          input.signal.aborted ||
          attempt === CONTEXT_DOWNLOAD_ATTEMPTS
        ) {
          throw error
        }
      }
    }
    throw new Error('unreachable build context download retry state')
  }
}
