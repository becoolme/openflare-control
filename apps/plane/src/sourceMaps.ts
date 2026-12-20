/**
 * Worker source map validation, decoding and stack-trace remapping.
 *
 * Source maps are untrusted uploads. Parsing is bounded by the upload ceiling
 * and a decoded-segment budget; any malformed or mismatched map returns the
 * original stack trace so log ingestion never drops an event because a map
 * could not be decoded.
 */

/** Largest accepted source map JSON text (UTF-8 bytes). */
export const MAX_SOURCE_MAP_BYTES = 8 * 1024 * 1024
/** Version endpoints carry a JSON envelope around the source map; allow headroom. */
export const MAX_VERSION_BODY_BYTES = MAX_SOURCE_MAP_BYTES + 4 * 1024 * 1024

/** Upper bound on decoded mapping segments per map. */
const MAX_DECODED_SEGMENTS = 1_000_000
const MAX_VLQ_ENCODED_VALUE = 0xffffffff
/** Stored log messages are bounded to this many characters at ingest. */
const MAX_REMAP_MESSAGE_CHARS = 4096
const MAX_SOURCE_NAME_CHARS = 512

const CACHE_MAX_ENTRIES = 32
const CACHE_MAX_WEIGHT = 32 * 1024 * 1024

interface SourceMapSegment {
  /** Generated column, zero-based. */
  readonly genCol: number
  /** Index into `sources`, or -1 for an explicit unmapped segment. */
  readonly sourceIndex: number
  /** Zero-based original line. */
  readonly origLine: number
  /** Zero-based original column. */
  readonly origCol: number
}

export interface DecodedSourceMap {
  readonly file: string | null
  readonly sources: readonly string[]
  readonly lines: readonly (readonly SourceMapSegment[])[]
}

interface RawSourceMap {
  version?: unknown
  file?: unknown
  sourceRoot?: unknown
  sources?: unknown
  names?: unknown
  mappings?: unknown
  sections?: unknown
}

type ParseSourceMapResult = { error: string } | { map: RawSourceMap }

function parseSourceMapText(text: string): ParseSourceMapResult {
  if (typeof text !== 'string' || text.length === 0)
    return { error: 'source map must be non-empty text' }
  if (text.includes('\u0000')) return { error: 'source map must not contain NUL characters' }
  if (Buffer.byteLength(text, 'utf8') > MAX_SOURCE_MAP_BYTES) {
    return { error: `source map exceeds ${MAX_SOURCE_MAP_BYTES} UTF-8 bytes` }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    // ignore: invalid JSON is reported to the caller as a validation message
    return { error: 'source map must be valid JSON' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { error: 'source map must be a JSON object' }
  }
  const map = parsed as RawSourceMap
  if (map.version !== 3) return { error: 'source map version must be 3' }
  if (map.sections !== undefined) return { error: 'indexed source maps are not supported' }
  if (!Array.isArray(map.sources) || !map.sources.every((s) => typeof s === 'string')) {
    return { error: 'source map sources must be an array of strings' }
  }
  if (map.sourceRoot !== undefined && typeof map.sourceRoot !== 'string') {
    return { error: 'source map sourceRoot must be a string' }
  }
  if (map.file !== undefined && typeof map.file !== 'string') {
    return { error: 'source map file must be a string' }
  }
  if (
    map.names !== undefined &&
    (!Array.isArray(map.names) || !map.names.every((n) => typeof n === 'string'))
  ) {
    return { error: 'source map names must be an array of strings' }
  }
  if (typeof map.mappings !== 'string') return { error: 'source map mappings must be a string' }
  return { map }
}

/**
 * Return a validation error for source map text, or null when it is acceptable.
 * Kept separate from the zod schema so the API can share the exact message and
 * the decoder can rely on the same structural bounds.
 */
export function sourceMapTextError(text: string): string | null {
  const parsed = parseSourceMapText(text)
  return 'error' in parsed ? parsed.error : null
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const BASE64_VALUES = (() => {
  const table = new Int16Array(128).fill(-1)
  for (let i = 0; i < BASE64.length; i++) table[BASE64.charCodeAt(i)] = i
  return table
})()

function decodeVlqSegment(segment: string): number[] | null {
  const values: number[] = []
  let value = 0
  let shift = 0
  let continued = false
  for (let i = 0; i < segment.length; i++) {
    const code = segment.charCodeAt(i)
    const digit = code < 128 ? BASE64_VALUES[code]! : -1
    if (digit < 0) return null
    continued = (digit & 32) !== 0
    value += (digit & 31) * 2 ** shift
    if (continued) {
      shift += 5
      if (shift > 30) return null
    } else {
      if (value > MAX_VLQ_ENCODED_VALUE) return null
      const negative = value % 2 === 1
      const magnitude = Math.floor(value / 2)
      values.push(negative ? -magnitude : magnitude)
      value = 0
      shift = 0
    }
  }
  if (continued) return null
  return values
}

function resolveSource(sourceRoot: string, source: string): string {
  if (!sourceRoot) return source
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(source) || source.startsWith('/')) return source
  return sourceRoot.endsWith('/') ? `${sourceRoot}${source}` : `${sourceRoot}/${source}`
}

/**
 * Decode a validated source map. Returns null when the map is malformed or
 * exceeds the segment budget; callers treat that as "fall back to raw trace".
 */
export function decodeSourceMap(text: string): DecodedSourceMap | null {
  const parsed = parseSourceMapText(text)
  if ('error' in parsed) return null
  return decodeParsedSourceMap(parsed.map)
}

function decodeParsedSourceMap(raw: RawSourceMap): DecodedSourceMap | null {
  const sourceRoot = typeof raw.sourceRoot === 'string' ? raw.sourceRoot : ''
  const sources = (raw.sources as string[]).map((source) => resolveSource(sourceRoot, source))
  const file = typeof raw.file === 'string' && raw.file.length > 0 ? raw.file : null
  const mappings = raw.mappings as string
  const lines: SourceMapSegment[][] = []
  let sourceIndex = 0
  let origLine = 0
  let origCol = 0
  let segments = 0
  for (const encodedLine of mappings.split(';')) {
    const line: SourceMapSegment[] = []
    let genCol = 0
    if (encodedLine.length > 0) {
      for (const encodedSegment of encodedLine.split(',')) {
        if (encodedSegment.length === 0) return null
        const values = decodeVlqSegment(encodedSegment)
        if (!values || (values.length !== 1 && values.length !== 4 && values.length !== 5)) {
          return null
        }
        genCol += values[0]!
        if (!Number.isSafeInteger(genCol) || genCol < 0) return null
        if (values.length === 1) {
          line.push({ genCol, sourceIndex: -1, origLine: 0, origCol: 0 })
        } else {
          sourceIndex += values[1]!
          origLine += values[2]!
          origCol += values[3]!
          if (
            !Number.isSafeInteger(sourceIndex) ||
            sourceIndex < 0 ||
            sourceIndex >= sources.length ||
            !Number.isSafeInteger(origLine) ||
            origLine < 0 ||
            !Number.isSafeInteger(origCol) ||
            origCol < 0
          ) {
            return null
          }
          line.push({ genCol, sourceIndex, origLine, origCol })
        }
        if (++segments > MAX_DECODED_SEGMENTS) return null
      }
    }
    lines.push(line)
  }
  return { file, sources, lines }
}

/**
 * Validate an uploaded source map end to end: the text checks above plus a
 * full decode, so malformed VLQ mappings, out-of-range source indexes and
 * maps over the segment budget are rejected at upload instead of being stored
 * and silently never remapping anything.
 */
export function sourceMapUploadError(text: string): string | null {
  const parsed = parseSourceMapText(text)
  if ('error' in parsed) return parsed.error
  if (decodeParsedSourceMap(parsed.map) === null) {
    return `source map mappings must be valid VLQ referencing listed sources, with at most ${MAX_DECODED_SEGMENTS} segments`
  }
  return null
}

const cache = new Map<string, { map: DecodedSourceMap; weight: number }>()
let cacheWeight = 0

function touchCachedSourceMap(digest: string): DecodedSourceMap | null {
  const hit = cache.get(digest)
  if (!hit) return null
  cache.delete(digest)
  cache.set(digest, hit)
  return hit.map
}

/** Return a cached decoded map by content digest without loading the map text. */
export function cachedSourceMapByDigest(digest: string): DecodedSourceMap | null {
  return touchCachedSourceMap(digest)
}

/** Decode and cache a map by its content digest. Corrupt maps are not cached. */
export function cachedSourceMap(digest: string, text: string): DecodedSourceMap | null {
  const hit = touchCachedSourceMap(digest)
  if (hit) return hit
  const map = decodeSourceMap(text)
  if (!map) return null
  const segments = map.lines.reduce((total, line) => total + line.length, 0)
  const weight = Buffer.byteLength(text, 'utf8') + segments * 16
  if (weight <= CACHE_MAX_WEIGHT) {
    while (cache.size >= CACHE_MAX_ENTRIES || cacheWeight + weight > CACHE_MAX_WEIGHT) {
      const oldest = cache.keys().next().value as string | undefined
      if (oldest === undefined) break
      const evicted = cache.get(oldest)!
      cache.delete(oldest)
      cacheWeight -= evicted.weight
    }
    cache.set(digest, { map, weight })
    cacheWeight += weight
  }
  return map
}

/** Test helper: drop cached decoded maps. */
export function clearSourceMapCache(): void {
  cache.clear()
  cacheWeight = 0
}

const cleanFile = (value: string): string => value.split(/[?#]/, 1)[0]!.replaceAll('\\', '/')
const baseName = (value: string): string => {
  const clean = cleanFile(value)
  return clean.slice(clean.lastIndexOf('/') + 1)
}

function frameMatchesMapFile(frameFile: string, mapFile: string): boolean {
  const frame = cleanFile(frameFile)
  const mapped = cleanFile(mapFile)
  return frame === mapped || baseName(frame) === baseName(mapped) || frame.endsWith(`/${mapped}`)
}

function sanitizeSourceName(source: string): string | null {
  if (source.length === 0 || source.length > MAX_SOURCE_NAME_CHARS) return null
  for (let i = 0; i < source.length; i++) {
    const code = source.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return null
  }
  return source
}

function remapLocation(
  map: DecodedSourceMap,
  frameFile: string,
  line: number,
  column: number
): string | null {
  if (!Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(column) || column < 1) {
    return null
  }
  if (map.file && !frameMatchesMapFile(frameFile, map.file)) return null
  const segments = map.lines[line - 1]
  if (!segments || segments.length === 0) return null
  const target = column - 1
  let lo = 0
  let hi = segments.length - 1
  let best = -1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (segments[mid]!.genCol <= target) {
      best = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  if (best < 0) return null
  const segment = segments[best]!
  if (segment.sourceIndex < 0) return null
  const source = map.sources[segment.sourceIndex]
  if (typeof source !== 'string') return null
  const cleanSource = sanitizeSourceName(source)
  if (!cleanSource) return null
  return `${cleanSource}:${segment.origLine + 1}:${segment.origCol + 1}`
}

const STACK_LINE = /^[ \t]*at\s/
const FRAME_LOCATION = /([^\s()]+?):(\d+):(\d+)(?=[)\s]|$)/g

/**
 * Rewrite V8/workerd stack-frame locations using a decoded source map. Frames
 * that do not match the map or cannot be mapped are left verbatim; an empty
 * result means the message stayed unchanged.
 */
export function remapStackTrace(message: string, map: DecodedSourceMap): string {
  const lines = message.split('\n')
  let changed = false
  const out = lines.map((line) => {
    if (!STACK_LINE.test(line)) return line
    return line.replace(
      FRAME_LOCATION,
      (match, file: string, lineText: string, colText: string, offset: number, whole: string) => {
        // Keep the stack line's indentation/punctuation intact by only
        // replacing the matched `file:line:column` location token.
        const mapped = remapLocation(map, file, Number(lineText), Number(colText))
        if (!mapped) return match
        // Do not let a very long source path push the frame past the message cap.
        if (
          offset + mapped.length + (whole.length - offset - match.length) >
          MAX_REMAP_MESSAGE_CHARS
        ) {
          return match
        }
        changed = true
        return mapped
      }
    )
  })
  if (!changed) return message
  return out.join('\n').slice(0, MAX_REMAP_MESSAGE_CHARS)
}
