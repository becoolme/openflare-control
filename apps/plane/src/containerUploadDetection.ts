/**
 * Detection preview for an uploaded build context.
 *
 * The stored object is a gzip-compressed tar. This module streams the tar
 * listing through a bounded parser, keeps only root-level files the detector
 * may read plus the Dockerfile, and never extracts the archive to disk. The
 * result is advisory: build-time detection remains authoritative.
 */
import { Readable } from 'node:stream'
import { createGunzip } from 'node:zlib'
import {
  APP_BUILD_MAX_FILES,
  APP_BUILD_MAX_PATH_BYTES,
  dockerfileExposePort,
  isAppBuildReadableFile,
  planAppBuild,
  type AppBuildPlanResult,
} from 'openflare-app-build'

export const DEFAULT_CONTAINER_UPLOAD_MAX_EXPANDED_BYTES = 1024 * 1024 * 1024
export const DEFAULT_CONTAINER_UPLOAD_MAX_READ_BYTES = 256 * 1024
const MAX_PAX_BYTES = 64 * 1024
const MAX_LONG_NAME_BYTES = 4096
const HEADER_BYTES = 512

export type ContainerUploadArchiveFailure = 'invalid' | 'too-large'

export class ContainerUploadArchiveError extends Error {
  constructor(
    readonly failure: ContainerUploadArchiveFailure,
    message: string
  ) {
    super(message)
    this.name = 'ContainerUploadArchiveError'
  }
}

/** The preview was cancelled before it finished — the caller aborted (its
 * deadline fired or the HTTP client disconnected) instead of the archive
 * being refused. Kept distinct from `ContainerUploadArchiveError` so callers
 * do not report a cancellation as a malformed upload. */
export class ContainerUploadDetectionAbortedError extends Error {
  constructor(message = 'Build context detection preview was cancelled') {
    super(message)
    this.name = 'ContainerUploadDetectionAbortedError'
  }
}

export interface ContainerUploadDetectionOptions {
  /** Decompressed tar bytes accepted before the archive is refused. */
  maxExpandedBytes?: number
  /** Number of real entries (files and directories) accepted. */
  maxEntries?: number
  /** Per-file capture cap for the detector allowlist and Dockerfile. */
  maxReadBytes?: number
  /** Cancellation from the caller: an overall deadline, an HTTP client
   * disconnect, or both combined by the caller. Firing it destroys the
   * source and gunzip streams so a pending read settles at once instead of
   * inflating to the decompressed cap; the detection rejects with
   * {@link ContainerUploadDetectionAbortedError}. */
  signal?: AbortSignal
}

export interface ContainerUploadDetectionResult {
  plan: AppBuildPlanResult
  dockerfilePresent: boolean
  portHint: number | null
  portHintSource: 'detection' | 'dockerfile' | null
}

const invalid = (message: string): ContainerUploadArchiveError =>
  new ContainerUploadArchiveError('invalid', message)

const tooLarge = (message: string): ContainerUploadArchiveError =>
  new ContainerUploadArchiveError('too-large', message)

interface TarEntry {
  name: string
  type: string
  size: number
}

interface PendingEntry {
  path: string | null
  size: number | null
}

class ByteReader {
  private buffer: Buffer = Buffer.alloc(0)
  private ended = false
  private readonly iterator: AsyncIterator<Buffer>

  constructor(chunks: AsyncIterable<Buffer>) {
    this.iterator = chunks[Symbol.asyncIterator]()
  }

  /** Read exactly `size` bytes; return `null` only for a clean EOF at a block boundary. */
  async readOptional(size: number): Promise<Buffer | null> {
    await this.fill(size)
    if (this.buffer.length === 0 && this.ended) return null
    if (this.buffer.length < size) throw invalid('tar archive ended inside an entry header')
    const out = this.buffer.subarray(0, size)
    this.buffer = this.buffer.subarray(size)
    return out
  }

  async read(size: number): Promise<Buffer> {
    const out = await this.readOptional(size)
    if (!out) throw invalid('tar archive ended before the entry data')
    return out
  }

  async skip(size: number): Promise<void> {
    let remaining = size
    while (remaining > 0) {
      if (this.buffer.length > 0) {
        const take = Math.min(remaining, this.buffer.length)
        this.buffer = this.buffer.subarray(take)
        remaining -= take
        continue
      }
      if (this.ended) throw invalid('tar archive ended inside entry data')
      const next = await this.iterator.next()
      if (next.done) {
        this.ended = true
        throw invalid('tar archive ended inside entry data')
      }
      this.buffer = next.value
    }
  }

  async close(): Promise<void> {
    await this.iterator.return?.()
  }

  private async fill(size: number): Promise<void> {
    while (this.buffer.length < size && !this.ended) {
      const next = await this.iterator.next()
      if (next.done) {
        this.ended = true
        break
      }
      this.buffer = this.buffer.length
        ? Buffer.concat([this.buffer, next.value])
        : Buffer.from(next.value)
    }
  }
}

async function* cappedChunks(
  source: AsyncIterable<Buffer>,
  maxExpandedBytes: number
): AsyncGenerator<Buffer> {
  let total = 0
  for await (const chunk of source) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += bytes.byteLength
    if (total > maxExpandedBytes)
      throw tooLarge(`Build context exceeds the ${maxExpandedBytes}-byte decompressed limit`)
    yield bytes
  }
}

function cString(buffer: Buffer, start: number, length: number): string {
  let end = start
  const limit = start + length
  while (end < limit && buffer[end] !== 0) end++
  return buffer.toString('utf8', start, end)
}

function parseTarNumber(field: Buffer): number {
  if (field.length === 0) return 0
  if ((field[0]! & 0x80) !== 0) {
    // GNU base-256 encoding for values that do not fit in the octal field.
    let value = BigInt(field[0]! & 0x7f)
    for (let index = 1; index < field.length; index++) value = (value << 8n) | BigInt(field[index]!)
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw tooLarge('tar entry size is too large')
    return Number(value)
  }
  const nul = field.indexOf(0)
  const text = field.toString('ascii', 0, nul >= 0 ? nul : field.length).trim()
  if (!text) return 0
  if (!/^[0-7]+$/.test(text)) throw invalid('tar entry has a non-octal size field')
  const value = Number.parseInt(text, 8)
  if (!Number.isSafeInteger(value)) throw tooLarge('tar entry size is too large')
  return value
}

function headerChecksumValid(header: Buffer): boolean {
  let sum = 0
  for (let index = 0; index < header.length; index++) {
    sum += index >= 148 && index < 156 ? 0x20 : header[index]!
  }
  return parseTarNumber(header.subarray(148, 156)) === sum
}

function parseHeader(header: Buffer): TarEntry {
  if (!headerChecksumValid(header)) throw invalid('tar entry header checksum does not match')
  let name = cString(header, 0, 100)
  const prefix = cString(header, 345, 155)
  const magic = cString(header, 257, 6)
  if (prefix && magic.startsWith('ustar')) name = `${prefix}/${name}`
  if (!name) throw invalid('tar entry has an empty name')
  return {
    name,
    type: String.fromCharCode(header[156] ?? 0),
    size: parseTarNumber(header.subarray(124, 136)),
  }
}

function normalizeEntryName(value: string): string | null {
  let name = value
  while (name.startsWith('./')) name = name.slice(2)
  while (name.endsWith('/')) name = name.slice(0, -1)
  if (!name || name.startsWith('/') || /^[A-Za-z]:\//.test(name)) return null
  if (name.includes('\0')) return null
  if (Buffer.byteLength(name) > APP_BUILD_MAX_PATH_BYTES) return null
  return name
}

function rootFileName(name: string): string | null {
  const normalized = normalizeEntryName(name)
  if (!normalized || normalized.includes('/')) return null
  return normalized
}

const isRegularEntry = (type: string): boolean =>
  type === '0' || type === '\0' || type === ' ' || type === '7' || type === '1'

const isListedEntry = (type: string): boolean =>
  isRegularEntry(type) || type === '2' || type === '5'

function parsePax(data: Buffer): PendingEntry {
  const pending: PendingEntry = { path: null, size: null }
  let offset = 0
  while (offset < data.length) {
    let space = offset
    while (space < data.length && data[space] !== 0x20) space++
    if (space === data.length) throw invalid('PAX record is missing its length separator')
    const lengthText = data.toString('ascii', offset, space)
    if (!/^[0-9]+$/.test(lengthText)) throw invalid('PAX record length is invalid')
    const length = Number(lengthText)
    const end = offset + length
    if (!Number.isSafeInteger(length) || length <= space - offset || end > data.length)
      throw invalid('PAX record length is out of bounds')
    if (data[end - 1] !== 0x0a) throw invalid('PAX record is not newline-terminated')
    const record = data.subarray(space + 1, end - 1)
    const equals = record.indexOf(0x3d)
    if (equals <= 0) throw invalid('PAX record is missing a key')
    const key = record.toString('ascii', 0, equals)
    const value = record.toString('utf8', equals + 1)
    if (key === 'path') pending.path = value
    if (key === 'size') {
      if (!/^[0-9]+$/.test(value)) throw invalid('PAX size record is invalid')
      const size = Number(value)
      if (!Number.isSafeInteger(size)) throw tooLarge('PAX entry size is too large')
      pending.size = size
    }
    offset = end
  }
  return pending
}

function paddingFor(size: number): number {
  return (HEADER_BYTES - (size % HEADER_BYTES)) % HEADER_BYTES
}

async function readEntryData(
  reader: ByteReader,
  size: number,
  maxReadBytes: number
): Promise<Buffer> {
  const keep = Math.min(size, maxReadBytes)
  const data = keep > 0 ? await reader.read(keep) : Buffer.alloc(0)
  if (size > keep) await reader.skip(size - keep)
  const padding = paddingFor(size)
  if (padding > 0) await reader.skip(padding)
  return data
}

async function skipEntryData(reader: ByteReader, size: number): Promise<void> {
  if (size > 0) await reader.skip(size)
  const padding = paddingFor(size)
  if (padding > 0) await reader.skip(padding)
}

/**
 * Stream one gzip-compressed tar upload and run the shared app-build detector
 * on its root files. Only the detector allowlist and `Dockerfile` are captured;
 * every other entry is skipped without being buffered.
 */
export async function detectUploadedAppBuild(
  source: Readable,
  options: ContainerUploadDetectionOptions = {}
): Promise<ContainerUploadDetectionResult> {
  const maxExpandedBytes = options.maxExpandedBytes ?? DEFAULT_CONTAINER_UPLOAD_MAX_EXPANDED_BYTES
  const maxEntries = options.maxEntries ?? APP_BUILD_MAX_FILES
  const maxReadBytes = options.maxReadBytes ?? DEFAULT_CONTAINER_UPLOAD_MAX_READ_BYTES

  const signal = options.signal
  if (signal?.aborted) {
    source.destroy()
    throw new ContainerUploadDetectionAbortedError()
  }

  const gunzip = createGunzip()
  let sourceError: unknown
  let abortError: ContainerUploadDetectionAbortedError | null = null
  const onSourceError = (error: unknown) => {
    sourceError = error
    gunzip.destroy(error instanceof Error ? error : new Error(String(error)))
  }
  // Cancellation destroys both streams (without an error argument, so no
  // stream emits an `error` nobody is listening for): a pending chunk read
  // settles at once instead of waiting for a stalled source or inflating on
  // to the decompressed cap, and `abortError` — checked before the generic
  // invalid-archive conversion below — is what the caller sees, however the
  // interrupted read surfaces (clean EOF, truncated entry, or rejection).
  const onAbort = () => {
    if (abortError) return
    abortError = new ContainerUploadDetectionAbortedError()
    source.destroy()
    gunzip.destroy()
  }
  source.once('error', onSourceError)
  signal?.addEventListener('abort', onAbort, { once: true })
  if (signal?.aborted) onAbort()
  source.pipe(gunzip)

  const reader = new ByteReader(cappedChunks(gunzip, maxExpandedBytes))
  const files = new Set<string>()
  const contents = new Map<string, string>()
  const pending: PendingEntry = { path: null, size: null }
  let entries = 0

  try {
    for (;;) {
      const header = await reader.readOptional(HEADER_BYTES)
      if (!header) break
      if (header.every((byte) => byte === 0)) break
      const entry = parseHeader(header)

      if (entry.type === 'x') {
        if (entry.size > MAX_PAX_BYTES) throw tooLarge('PAX header is too large')
        const parsed = parsePax(await readEntryData(reader, entry.size, MAX_PAX_BYTES))
        if (parsed.path !== null) pending.path = parsed.path
        if (parsed.size !== null) pending.size = parsed.size
        continue
      }
      if (entry.type === 'g') {
        if (entry.size > MAX_PAX_BYTES) throw tooLarge('global PAX header is too large')
        await readEntryData(reader, entry.size, MAX_PAX_BYTES)
        continue
      }
      if (entry.type === 'L') {
        if (entry.size > MAX_LONG_NAME_BYTES) throw tooLarge('GNU long entry name is too large')
        const data = await readEntryData(reader, entry.size, MAX_LONG_NAME_BYTES)
        pending.path = cString(data, 0, data.length)
        continue
      }
      if (entry.type === 'K') {
        await skipEntryData(reader, entry.size)
        continue
      }
      if (entry.type === 'S') throw invalid('sparse tar entries are not supported')

      const name = pending.path ?? entry.name
      const size = pending.size ?? entry.size
      pending.path = null
      pending.size = null

      entries++
      if (entries > maxEntries) throw tooLarge(`Build context has more than ${maxEntries} entries`)
      if (size > maxExpandedBytes)
        throw tooLarge(
          `Build context entry exceeds the ${maxExpandedBytes}-byte decompressed limit`
        )

      const normalized = normalizeEntryName(name)
      if (normalized && isListedEntry(entry.type)) files.add(normalized)

      if (isRegularEntry(entry.type)) {
        const root = rootFileName(name)
        const capture = root !== null && (root === 'Dockerfile' || isAppBuildReadableFile(root))
        if (capture && root) {
          const data = await readEntryData(reader, size, maxReadBytes)
          contents.set(root, data.toString('utf8'))
        } else {
          await skipEntryData(reader, size)
        }
      } else {
        await skipEntryData(reader, size)
      }
    }
    if (pending.path !== null || pending.size !== null)
      throw invalid('tar archive ends with an unapplied extended header')
    // The abort may land after the last read (the streams are already at
    // EOF): a cancelled preview must not return a plan as if it completed.
    if (abortError) throw abortError
    if (signal?.aborted) throw new ContainerUploadDetectionAbortedError()
  } catch (error) {
    if (abortError) throw abortError
    if (signal?.aborted) throw new ContainerUploadDetectionAbortedError()
    if (sourceError) throw sourceError
    if (error instanceof ContainerUploadArchiveError) throw error
    throw invalid('Build context is not a valid gzip-compressed tar archive')
  } finally {
    signal?.removeEventListener('abort', onAbort)
    source.off('error', onSourceError)
    gunzip.destroy()
    source.destroy()
    await reader.close().catch(() => undefined)
  }

  if (abortError) throw abortError
  if (signal?.aborted) throw new ContainerUploadDetectionAbortedError()

  const fileList = [...files]
  const plan = await planAppBuild({
    files: fileList,
    read: async (path) => contents.get(path) ?? null,
  })
  // The abort listener was removed with the streams above, so an abort that
  // landed while the plan was being built is only visible on the signal.
  if (abortError) throw abortError
  if (signal?.aborted) throw new ContainerUploadDetectionAbortedError()
  const dockerfilePresent = fileList.includes('Dockerfile')
  const dockerfile = dockerfilePresent ? (contents.get('Dockerfile') ?? null) : null
  const detectionPort = plan.ok ? plan.plan.port : null
  const exposedPort = dockerfile ? dockerfileExposePort(dockerfile) : null

  return {
    plan,
    dockerfilePresent,
    portHint: detectionPort ?? exposedPort,
    portHintSource:
      detectionPort !== null ? 'detection' : exposedPort !== null ? 'dockerfile' : null,
  }
}
