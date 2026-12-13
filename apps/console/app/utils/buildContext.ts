/**
 * In-browser build-context packer for local app uploads.
 *
 * The module accepts files collected from a drop or directory picker, a ZIP
 * archive, or a gzip-compressed tar archive, and produces the normalized
 * gzip tar accepted by `POST .../containers/:name/uploads`. It applies the
 * root `.dockerignore`, reports exact input/output sizes, and refuses a result
 * over the plane-supplied compressed upload cap before any upload is started.
 *
 * The module is deliberately UI-independent: pages own drag/drop wiring and
 * the decision shown to the user, while this pure module owns archive format,
 * filtering and size-accounting behavior.
 */
import { Gunzip, gzipSync, unzipSync } from 'fflate'

/**
 * Maximum file + directory entries in the packed output. This mirrors the
 * plane upload detector (`APP_BUILD_MAX_FILES` in `openflare-app-build`), which
 * rejects larger contexts after the bytes are already uploaded.
 */
export const BUILD_CONTEXT_MAX_ENTRIES = 20_000
/**
 * Sanity cap on raw input entries before `.dockerignore` filtering. Inputs
 * past `.dockerignore` are only file handles, so this is deliberately larger
 * than the output cap: a project whose ignored `node_modules` holds 100k
 * files must still pack.
 */
export const BUILD_CONTEXT_MAX_INPUT_ENTRIES = 500_000
export const BUILD_CONTEXT_MAX_PATH_BYTES = 4096
export const BUILD_CONTEXT_MAX_EXPANDED_BYTES = 1024 * 1024 * 1024

const TAR_BLOCK = 512
const DEFAULT_FILE_MODE = 0o644
const DEFAULT_DIRECTORY_MODE = 0o755
const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8')

export type BuildContextErrorCode =
  | 'BUILD_CONTEXT_ARCHIVE_INVALID'
  | 'BUILD_CONTEXT_ARCHIVE_UNSUPPORTED'
  | 'BUILD_CONTEXT_ENTRY_LIMIT'
  | 'BUILD_CONTEXT_DOCKERIGNORE_INVALID'
  | 'BUILD_CONTEXT_PATH_INVALID'
  | 'BUILD_CONTEXT_TOO_LARGE'
  | 'BUILD_CONTEXT_EMPTY'

export class BuildContextError extends Error {
  constructor(
    readonly code: BuildContextErrorCode,
    message: string,
    readonly path?: string
  ) {
    super(message)
    this.name = 'BuildContextError'
  }
}

export class BuildContextTooLargeError extends BuildContextError {
  constructor(
    message: string,
    readonly bytes: number,
    readonly maxBytes: number
  ) {
    super('BUILD_CONTEXT_TOO_LARGE', message)
    this.name = 'BuildContextTooLargeError'
  }
}

export interface BuildContextFileInput {
  /** Slash-separated context path. Falls back to `webkitRelativePath`, then `name`. */
  readonly path?: string
  readonly name?: string
  readonly webkitRelativePath?: string
  readonly kind?: 'file' | 'directory'
  readonly mode?: number | null
  /** Byte size when known without reading (browser `File.size`). */
  readonly size?: number
  readonly data?: Uint8Array | ArrayBuffer
  readonly arrayBuffer?: () => Promise<ArrayBuffer>
}

/** Materialized input entry. `data` is empty for directories. */
export interface BuildContextEntry {
  readonly path: string
  readonly kind: 'file' | 'directory'
  readonly data: Uint8Array
  readonly mode?: number | null
}

export interface BuildContextSecretFile {
  readonly path: string
  readonly kind: 'env-file' | 'private-key'
  readonly evidence: 'name' | 'content'
}

export interface BuildContextExcludedFile {
  readonly path: string
  readonly reason: 'dockerignore' | 'secret'
}

export interface BuildContextSkippedFile {
  readonly path: string
  readonly reason: 'unsupported-entry'
}

/** A regular file that passed `.dockerignore` and secret filtering. */
export interface BuildContextPackedFile {
  readonly path: string
  readonly data: Uint8Array
}

export interface PackedBuildContext {
  /** Exact gzip tar bytes ready for `Content-Type: application/gzip`. */
  readonly archive: Uint8Array
  /** Compressed archive byte count; this is the value capped by the upload API. */
  readonly packedBytes: number
  /** Uncompressed tar byte count. */
  readonly tarBytes: number
  /** Number of regular files included in the archive. */
  readonly fileCount: number
  /** Number of regular input files before `.dockerignore` and secret filtering. */
  readonly sourceFileCount: number
  /** Obvious secret-bearing files found after `.dockerignore` filtering. */
  readonly secretFiles: readonly BuildContextSecretFile[]
  /** Files omitted by `.dockerignore` or by explicit secret exclusion. */
  readonly excludedFiles: readonly BuildContextExcludedFile[]
  /** Archive entries that cannot be represented safely in the output tar. */
  readonly skippedFiles: readonly BuildContextSkippedFile[]
  /**
   * Regular files included in the archive, with their context paths. Callers
   * use this to inspect the exact uploaded file list before sending any bytes.
   */
  readonly files: readonly BuildContextPackedFile[]
  /** Whether a root `.dockerignore` was applied. */
  readonly dockerignoreApplied: boolean
}

export interface PackBuildContextOptions {
  /**
   * Compressed upload cap read from `GET /api/v1/image-builds/settings`.
   * When set, an oversized result throws `BuildContextTooLargeError` before
   * the caller can start an upload.
   */
  readonly maxUploadBytes?: number
  /**
   * Omit detected `.env*` and private-key files. The default is true so a
   * drag-and-drop never silently uploads an obvious secret; a UI can set this
   * to false only after an explicit user choice.
   */
  readonly excludeSecrets?: boolean
}

interface NormalizedEntry extends BuildContextEntry {
  readonly path: string
}

function invalidArchive(message: string): BuildContextError {
  return new BuildContextError('BUILD_CONTEXT_ARCHIVE_INVALID', message)
}

function toUint8Array(data: Uint8Array | ArrayBuffer): Uint8Array {
  return data instanceof Uint8Array ? data : new Uint8Array(data)
}

function byteLength(text: string): number {
  return textEncoder.encode(text).byteLength
}

/** Normalize one user/archive path to a safe slash-separated context path. */
export function normalizeBuildContextPath(value: string): string {
  if (!value) throw new BuildContextError('BUILD_CONTEXT_PATH_INVALID', 'context path is empty')
  if (value.includes('\0'))
    throw new BuildContextError(
      'BUILD_CONTEXT_PATH_INVALID',
      'context path contains a NUL byte',
      value
    )
  if (value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value))
    throw new BuildContextError(
      'BUILD_CONTEXT_PATH_INVALID',
      `context path must be relative: ${value}`,
      value
    )
  const parts: string[] = []
  for (const part of value.replace(/\\/g, '/').split('/')) {
    if (!part || part === '.') continue
    if (part === '..')
      throw new BuildContextError(
        'BUILD_CONTEXT_PATH_INVALID',
        `context path escapes the root: ${value}`,
        value
      )
    parts.push(part)
  }
  const path = parts.join('/')
  if (!path)
    throw new BuildContextError('BUILD_CONTEXT_PATH_INVALID', 'context path is empty', value)
  if (byteLength(path) > BUILD_CONTEXT_MAX_PATH_BYTES)
    throw new BuildContextError(
      'BUILD_CONTEXT_PATH_INVALID',
      `context path exceeds ${BUILD_CONTEXT_MAX_PATH_BYTES} bytes: ${path}`,
      path
    )
  return path
}

/* ---------- .dockerignore matching ---------- */

interface DockerignoreRule {
  readonly pattern: string
  readonly segments: readonly string[]
  readonly negated: boolean
}

export interface DockerignoreMatcher {
  readonly rules: readonly DockerignoreRule[]
  ignores(path: string): boolean
}

function invalidDockerignore(message: string, pattern?: string): BuildContextError {
  return new BuildContextError('BUILD_CONTEXT_DOCKERIGNORE_INVALID', message, pattern)
}

/** POSIX-path equivalent of the `filepath.Clean` preprocessing Docker applies
 * to ignore patterns. Unlike context entry paths, pattern `..` segments are
 * resolved rather than rejected. */
function cleanDockerPattern(value: string): string {
  const absolute = value.startsWith('/')
  const parts: string[] = []
  for (const part of value.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop()
      else if (!absolute) parts.push(part)
      continue
    }
    parts.push(part)
  }
  const cleaned = `${absolute ? '/' : ''}${parts.join('/')}`
  return cleaned || (absolute ? '/' : '.')
}

function dockerRegexEscapeNeeded(char: string): boolean {
  return char.length === 1 && '.+()|{}$'.includes(char)
}

type DockerPatternMatchType = 'exact' | 'prefix' | 'suffix' | 'regexp'

/**
 * One state of a compiled wildcard pattern. `star` is `*` (any run of non-`/`
 * characters) and `any` is a trailing `**` (anything). A non-trailing `**`
 * (empty, or anything ending in `/`) takes two states: `dirs` may be skipped,
 * and `dirsRun`, reached once it consumed a character, is left only through a
 * `/`. `unit` consumes exactly one UTF-16 code unit: a literal, `?` (any
 * non-`/`), or a character class.
 */
type DockerPatternToken =
  | { kind: 'unit'; test: (unit: string) => boolean }
  | { kind: 'star' }
  | { kind: 'dirs' }
  | { kind: 'dirsRun' }
  | { kind: 'any' }

/**
 * Match `path` against compiled tokens by simulating the pattern as an NFA,
 * one code unit at a time. JavaScript regular expressions backtrack, so the
 * equivalent `^[^/]*a[^/]*a…$` regex costs a power of the path length per
 * wildcard on a non-matching path; this walk is O(tokens × path) whatever
 * the pattern, which keeps attacker-controlled archive paths from freezing
 * the operator's tab.
 */
function matchDockerTokens(tokens: readonly DockerPatternToken[], path: string): boolean {
  const count = tokens.length
  let active = new Uint8Array(count + 1)
  let next = new Uint8Array(count + 1)
  // Follow the empty transitions: `*`, a trailing `**` and an unstarted
  // `**/` may match nothing. Indices only grow, so one pass suffices.
  const close = (states: Uint8Array) => {
    for (let index = 0; index < count; index++) {
      if (!states[index]) continue
      const kind = tokens[index]!.kind
      if (kind === 'star' || kind === 'any') states[index + 1] = 1
      else if (kind === 'dirs') states[index + 2] = 1
    }
  }
  active[0] = 1
  close(active)
  for (let offset = 0; offset < path.length; offset++) {
    const unit = path[offset]!
    next.fill(0)
    let alive = false
    for (let index = 0; index < count; index++) {
      if (!active[index]) continue
      const token = tokens[index]!
      if (token.kind === 'unit') {
        if (token.test(unit)) next[index + 1] = 1
      } else if (token.kind === 'star') {
        if (unit !== '/') next[index] = 1
      } else if (token.kind === 'any') {
        next[index] = 1
      } else {
        const run = token.kind === 'dirs' ? index + 1 : index
        next[run] = 1
        if (unit === '/') next[run + 1] = 1
      }
      alive = true
    }
    if (!alive) return false
    close(next)
    ;[active, next] = [next, active]
  }
  return active[count] === 1
}

const literalUnits = (char: string): DockerPatternToken[] =>
  Array.from({ length: char.length }, (_, index) => {
    const unit = char[index]!
    return { kind: 'unit' as const, test: (candidate: string) => candidate === unit }
  })

/**
 * Compile one Dockerignore glob using the same whole-path grammar as Docker:
 * `*` and `?` do not cross `/`; `**` crosses zero or more directories; exact,
 * trailing-prefix and leading-suffix forms keep Docker's optimized matching
 * behavior. Character classes are passed through as regular-expression
 * classes, including Docker's `^`-negation behavior; each class is tested
 * against a single code unit, so it cannot backtrack.
 */
function compileDockerPattern(pattern: string): (path: string) => boolean {
  const chars = Array.from(pattern)
  const tokens: DockerPatternToken[] = []
  let type: DockerPatternMatchType = 'exact'
  // Source of the character class being read, from its `[`, or null.
  let classSource: string | null = null
  const closeClass = (source: string) => {
    let compiled: RegExp
    try {
      compiled = new RegExp(`^${source}$`)
    } catch (error) {
      throw invalidDockerignore(
        `invalid dockerignore pattern ${pattern}: ${error instanceof Error ? error.message : String(error)}`,
        pattern
      )
    }
    tokens.push({ kind: 'unit', test: (unit) => compiled.test(unit) })
  }
  for (let index = 0; index < chars.length; index++) {
    const position = index
    const char = chars[index]!
    if (classSource !== null) {
      // Inside a class every wildcard and regex metacharacter is literal.
      if (char === ']') {
        closeClass(`${classSource}]`)
        classSource = null
      } else if (char === '\\') {
        if (index + 1 >= chars.length)
          throw invalidDockerignore(`dockerignore pattern ends with an escape: ${pattern}`, pattern)
        index++
        classSource += `\\${chars[index]!}`
      } else if (char === '*' || char === '?' || char === '[' || dockerRegexEscapeNeeded(char)) {
        classSource += `\\${char}`
      } else {
        classSource += char
      }
      continue
    }
    if (char === '*') {
      if (chars[index + 1] === '*') {
        index++
        if (chars[index + 1] === '/') index++
        if (index + 1 >= chars.length) {
          if (type === 'exact') type = 'prefix'
          else {
            tokens.push({ kind: 'any' })
            type = 'regexp'
          }
        } else {
          tokens.push({ kind: 'dirs' }, { kind: 'dirsRun' })
          type = 'regexp'
        }
        if (position === 0) type = 'suffix'
      } else {
        tokens.push({ kind: 'star' })
        type = 'regexp'
      }
      continue
    }
    if (char === '?') {
      tokens.push({ kind: 'unit', test: (unit) => unit !== '/' })
      type = 'regexp'
      continue
    }
    if (char === '\\') {
      if (index + 1 >= chars.length)
        throw invalidDockerignore(`dockerignore pattern ends with an escape: ${pattern}`, pattern)
      index++
      tokens.push(...literalUnits(chars[index]!))
      type = 'regexp'
      continue
    }
    if (char === '[') {
      classSource = '['
      type = 'regexp'
      continue
    }
    if (char === ']') type = 'regexp'
    tokens.push(...literalUnits(char))
  }
  if (classSource !== null) {
    throw invalidDockerignore(
      `invalid dockerignore pattern ${pattern}: unterminated character class`,
      pattern
    )
  }

  if (type === 'exact') return (path) => path === pattern
  if (type === 'prefix') {
    const prefix = pattern.slice(0, -2)
    return (path) => path.startsWith(prefix)
  }
  if (type === 'suffix') {
    const suffix = pattern.slice(2)
    return (path) => path.endsWith(suffix) || (suffix.startsWith('/') && path === suffix.slice(1))
  }
  return (path) => matchDockerTokens(tokens, path)
}

function parseDockerignoreLine(line: string): DockerignoreRule | null {
  // Docker only treats `#` as a comment in column 1, before whitespace trim.
  if (line.startsWith('#')) return null
  let cleaned = line.trim()
  if (!cleaned) return null

  const inverted = cleaned.startsWith('!')
  if (inverted) cleaned = cleaned.slice(1).trim()
  if (cleaned) {
    cleaned = cleanDockerPattern(cleaned)
    if (cleaned.length > 1 && cleaned.startsWith('/')) cleaned = cleaned.slice(1)
  }
  if (inverted) cleaned = `!${cleaned}`

  cleaned = cleanDockerPattern(cleaned)
  let negated = false
  if (cleaned.startsWith('!')) {
    if (cleaned.length === 1)
      throw invalidDockerignore('dockerignore exclusion pattern is empty', cleaned)
    negated = true
    cleaned = cleaned.slice(1)
  }
  // Context-relative paths never equal `.` or `/`; Docker keeps these as
  // inert patterns for historical reasons, so dropping them is equivalent.
  if (cleaned === '.' || cleaned === '/') return null
  return { pattern: cleaned, segments: cleaned.split('/'), negated }
}

interface DockerignorePathResult {
  readonly ignored: boolean
  readonly patternMatches: readonly boolean[]
}

/**
 * Compile the Docker-style ignore grammar. Patterns are anchored to the
 * context root; `**` crosses directory boundaries; the last match wins; and
 * parent-directory matches are propagated independently for each pattern, as
 * in Docker's patternmatcher. The per-pattern propagation is what allows a
 * negated directory such as `!util/docker/web` to expose its children even
 * when an earlier `**` matched their parent directories.
 */
// The matcher runs in the operator's browser against attacker-controlled
// archives. Wildcards are matched without backtracking (see
// matchDockerTokens), so one match costs O(pattern × path); these caps on the
// file size, the rule count and the pattern length bound the remaining work
// per archive entry. Real .dockerignore files are far smaller, and anything
// beyond the caps is rejected as invalid input, which is what Docker itself
// does with malformed files.
export const DOCKERIGNORE_MAX_BYTES = 64 * 1024
export const DOCKERIGNORE_MAX_RULES = 512
export const DOCKERIGNORE_MAX_PATTERN_LENGTH = 512

export function createDockerignoreMatcher(text: string): DockerignoreMatcher {
  const withoutBom = text.startsWith('\uFEFF') ? text.slice(1) : text
  if (textEncoder.encode(withoutBom).byteLength > DOCKERIGNORE_MAX_BYTES) {
    throw invalidDockerignore(
      `dockerignore file exceeds the ${DOCKERIGNORE_MAX_BYTES}-byte safety bound`
    )
  }
  const lines = withoutBom.split(/\r?\n/)
  const rules = lines
    .map(parseDockerignoreLine)
    .filter((rule): rule is DockerignoreRule => rule !== null)
  if (rules.length > DOCKERIGNORE_MAX_RULES) {
    throw invalidDockerignore(`dockerignore file has more than ${DOCKERIGNORE_MAX_RULES} rules`)
  }
  for (const rule of rules) {
    if (rule.pattern.length > DOCKERIGNORE_MAX_PATTERN_LENGTH) {
      throw invalidDockerignore(
        `dockerignore pattern exceeds the ${DOCKERIGNORE_MAX_PATTERN_LENGTH}-character safety bound`,
        rule.pattern
      )
    }
  }
  const compiled = rules.map((rule) => ({ rule, matches: compileDockerPattern(rule.pattern) }))

  function evaluate(
    path: string,
    parentMatches: readonly boolean[] | null
  ): DockerignorePathResult {
    const patternMatches: boolean[] = []
    let ignored = false
    for (let index = 0; index < compiled.length; index++) {
      const { rule, matches } = compiled[index]!
      let match = parentMatches?.[index] ?? false
      if (!match) {
        // Once ignored, only negations can change the result; once included
        // again, only ordinary exclusions can change it. This is Docker's
        // ordered-pattern evaluation, not a first-match rule.
        if (rule.negated !== ignored) {
          patternMatches.push(false)
          continue
        }
        match = matches(path)
      }
      patternMatches.push(match)
      if (match) ignored = !rule.negated
    }
    return { ignored, patternMatches }
  }

  const cache = new Map<string, DockerignorePathResult>()
  return {
    rules,
    ignores(path: string): boolean {
      const segments = normalizeBuildContextPath(path).split('/')
      let parentMatches: readonly boolean[] | null = null
      let result: DockerignorePathResult = { ignored: false, patternMatches: [] }
      for (let depth = 1; depth <= segments.length; depth++) {
        const current = segments.slice(0, depth).join('/')
        result = cache.get(current) ?? evaluate(current, parentMatches)
        cache.set(current, result)
        parentMatches = result.patternMatches
      }
      return result.ignored
    },
  }
}

/* ---------- secret detection ---------- */

const PRIVATE_KEY_CONTENT = /-----BEGIN(?: [A-Z0-9]+)* PRIVATE KEY(?: BLOCK)?-----/
const PRIVATE_KEY_NAMES = new Set(['id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519'])
const PRIVATE_KEY_EXTENSIONS = /\.(pem|key|p12|pfx|jks|keystore)$/i

function detectSecret(path: string, data: Uint8Array): BuildContextSecretFile | null {
  const basename = path.slice(path.lastIndexOf('/') + 1).toLowerCase()
  if (basename.startsWith('.env')) return { path, kind: 'env-file', evidence: 'name' }
  if (PRIVATE_KEY_NAMES.has(basename) || PRIVATE_KEY_EXTENSIONS.test(basename))
    return { path, kind: 'private-key', evidence: 'name' }
  const prefix = textDecoder.decode(data.subarray(0, Math.min(data.byteLength, 16 * 1024)))
  if (PRIVATE_KEY_CONTENT.test(prefix)) return { path, kind: 'private-key', evidence: 'content' }
  return null
}

/* ---------- tar writing ---------- */

function writeString(target: Uint8Array, value: string, offset: number, length: number): void {
  const bytes = textEncoder.encode(value)
  target.set(bytes.subarray(0, Math.min(bytes.byteLength, length)), offset)
}

function writeOctal(target: Uint8Array, value: number, offset: number, length: number): void {
  const text = Math.trunc(value)
    .toString(8)
    .padStart(length - 1, '0')
  if (text.length > length - 1) throw invalidArchive('tar numeric field is too large')
  writeString(target, text, offset, length - 1)
}

function tarHeader(
  name: string,
  kind: 'file' | 'directory' | 'pax',
  size: number,
  mode: number
): Uint8Array {
  const header = new Uint8Array(TAR_BLOCK)
  writeString(header, name || 'PaxHeader', 0, 100)
  writeOctal(header, mode, 100, 8)
  writeOctal(header, 0, 108, 8)
  writeOctal(header, 0, 116, 8)
  writeOctal(header, size, 124, 12)
  writeOctal(header, 0, 136, 12)
  for (let index = 148; index < 156; index++) header[index] = 0x20
  header[156] = kind === 'directory' ? '5'.charCodeAt(0) : kind === 'pax' ? 'x'.charCodeAt(0) : 0x30
  writeString(header, 'ustar', 257, 5)
  writeString(header, '00', 263, 2)
  let checksum = 0
  for (const byte of header) checksum += byte
  writeString(header, `${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8)
  return header
}

function paddingLength(size: number): number {
  return (TAR_BLOCK - (size % TAR_BLOCK)) % TAR_BLOCK
}

function paxRecord(key: string, value: string): Uint8Array {
  const body = `${key}=${value}\n`
  const bodyBytes = byteLength(body)
  let digits = 1
  for (;;) {
    const length = digits + 1 + bodyBytes
    const nextDigits = String(length).length
    if (nextDigits === digits) return textEncoder.encode(`${length} ${body}`)
    digits = nextDigits
  }
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  let size = 0
  for (const chunk of chunks) size += chunk.byteLength
  const output = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    output.set(chunk, offset)
    offset += chunk.byteLength
  }
  return output
}

function needsPax(path: string): boolean {
  if (byteLength(path) > 100) return true
  for (let index = 0; index < path.length; index++) if (path.charCodeAt(index) > 0x7f) return true
  return false
}

function fallbackTarName(path: string): string {
  const basename = path.slice(path.lastIndexOf('/') + 1)
  const ascii = basename.replace(/[^\x20-\x7e]/g, '_')
  return ascii.slice(-90) || 'entry'
}

/** Encode entries as a deterministic POSIX tar with PAX names when needed. */
export function encodeBuildContextTar(entries: readonly BuildContextEntry[]): Uint8Array {
  const chunks: Uint8Array[] = []
  entries.forEach((entry, index) => {
    const path = entry.path + (entry.kind === 'directory' ? '/' : '')
    const mode =
      entry.mode == null
        ? entry.kind === 'directory'
          ? DEFAULT_DIRECTORY_MODE
          : DEFAULT_FILE_MODE
        : entry.mode & 0o777
    if (needsPax(path)) {
      const pax = paxRecord('path', path)
      chunks.push(tarHeader(`PaxHeaders/${index}`, 'pax', pax.byteLength, DEFAULT_FILE_MODE))
      chunks.push(pax)
      if (paddingLength(pax.byteLength)) chunks.push(new Uint8Array(paddingLength(pax.byteLength)))
    }
    const headerName = needsPax(path) ? fallbackTarName(path) : path
    chunks.push(
      tarHeader(
        headerName,
        entry.kind,
        entry.kind === 'file' ? entry.data.byteLength : 0,
        mode || (entry.kind === 'directory' ? DEFAULT_DIRECTORY_MODE : DEFAULT_FILE_MODE)
      )
    )
    if (entry.kind === 'file') {
      chunks.push(entry.data)
      if (paddingLength(entry.data.byteLength))
        chunks.push(new Uint8Array(paddingLength(entry.data.byteLength)))
    }
  })
  chunks.push(new Uint8Array(TAR_BLOCK * 2))
  return concatBytes(chunks)
}

/** Decompress gzip while enforcing the decompressed-context cap chunk by
 * chunk. The input archive is already in memory, but this still prevents a
 * small gzip bomb from materializing an over-cap tar before validation. */
function gunzipBuildContext(compressed: Uint8Array): Uint8Array {
  const chunks: Uint8Array[] = []
  let total = 0
  let exceeded = false
  const gunzip = new Gunzip((chunk) => {
    total += chunk.byteLength
    if (total > BUILD_CONTEXT_MAX_EXPANDED_BYTES) {
      exceeded = true
      return
    }
    chunks.push(chunk.slice())
  })
  try {
    gunzip.push(compressed, true)
  } catch (error) {
    throw invalidArchive(
      `build context is not valid gzip data: ${error instanceof Error ? error.message : String(error)}`
    )
  }
  if (exceeded)
    throw new BuildContextTooLargeError(
      `build context exceeds the ${BUILD_CONTEXT_MAX_EXPANDED_BYTES}-byte decompressed limit`,
      total,
      BUILD_CONTEXT_MAX_EXPANDED_BYTES
    )
  return concatBytes(chunks)
}

/* ---------- tar reading ---------- */

function tarString(data: Uint8Array, offset: number, length: number): string {
  let end = offset
  const limit = Math.min(offset + length, data.byteLength)
  while (end < limit && data[end] !== 0) end++
  return textDecoder.decode(data.subarray(offset, end))
}

function tarNumber(data: Uint8Array, offset: number, length: number): number {
  if (length === 0 || offset >= data.byteLength) return 0
  if ((data[offset]! & 0x80) !== 0) {
    let value = BigInt(data[offset]! & 0x7f)
    for (let index = 1; index < length; index++)
      value = (value << 8n) | BigInt(data[offset + index] ?? 0)
    if (value > BigInt(Number.MAX_SAFE_INTEGER))
      throw new BuildContextTooLargeError(
        'tar entry is too large',
        Number.MAX_SAFE_INTEGER,
        BUILD_CONTEXT_MAX_EXPANDED_BYTES
      )
    return Number(value)
  }
  const text = tarString(data, offset, length).trim()
  if (!text) return 0
  if (!/^[0-7]+$/.test(text)) throw invalidArchive('tar entry has a non-octal numeric field')
  return Number.parseInt(text, 8)
}

function verifyTarChecksum(header: Uint8Array): void {
  let sum = 0
  for (let index = 0; index < TAR_BLOCK; index++)
    sum += index >= 148 && index < 156 ? 0x20 : header[index]!
  if (tarNumber(header, 148, 8) !== sum)
    throw invalidArchive('tar entry header checksum does not match')
}

function parsePax(data: Uint8Array): { path: string | null; size: number | null } {
  const pending = { path: null as string | null, size: null as number | null }
  let offset = 0
  while (offset < data.byteLength) {
    let space = offset
    while (space < data.byteLength && data[space] !== 0x20) space++
    if (space === data.byteLength) throw invalidArchive('PAX record is missing its separator')
    const lengthText = textDecoder.decode(data.subarray(offset, space))
    if (!/^[0-9]+$/.test(lengthText)) throw invalidArchive('PAX record length is invalid')
    const length = Number(lengthText)
    const end = offset + length
    if (!Number.isSafeInteger(length) || end > data.byteLength || end <= space)
      throw invalidArchive('PAX record length is out of bounds')
    if (data[end - 1] !== 0x0a) throw invalidArchive('PAX record is not newline-terminated')
    const record = textDecoder.decode(data.subarray(space + 1, end - 1))
    const equals = record.indexOf('=')
    if (equals <= 0) throw invalidArchive('PAX record is missing a key')
    const key = record.slice(0, equals)
    const value = record.slice(equals + 1)
    if (key === 'path') pending.path = value
    if (key === 'size') {
      if (!/^[0-9]+$/.test(value)) throw invalidArchive('PAX size record is invalid')
      pending.size = Number(value)
    }
    offset = end
  }
  return pending
}

interface ArchiveReadResult {
  entries: BuildContextEntry[]
  skipped: BuildContextSkippedFile[]
}

function readTar(tar: Uint8Array): ArchiveReadResult {
  const entries: BuildContextEntry[] = []
  const skipped: BuildContextSkippedFile[] = []
  let offset = 0
  let expanded = 0
  let pendingPath: string | null = null
  let pendingSize: number | null = null
  while (offset < tar.byteLength) {
    if (tar.byteLength - offset < TAR_BLOCK)
      throw invalidArchive('tar archive ends inside a header')
    const header = tar.subarray(offset, offset + TAR_BLOCK)
    offset += TAR_BLOCK
    if (header.every((byte) => byte === 0)) break
    verifyTarChecksum(header)
    let name = tarString(header, 0, 100)
    const prefix = tarString(header, 345, 155)
    const magic = tarString(header, 257, 6)
    if (prefix && magic.startsWith('ustar')) name = `${prefix}/${name}`
    const type = String.fromCharCode(header[156] ?? 0)
    const size = tarNumber(header, 124, 12)
    const mode = tarNumber(header, 100, 8) & 0o777
    const padded = Math.ceil(size / TAR_BLOCK) * TAR_BLOCK
    if (offset + padded > tar.byteLength) throw invalidArchive('tar archive ends inside entry data')
    const body = tar.slice(offset, offset + size)
    offset += padded

    if (type === 'x') {
      const parsed = parsePax(body)
      pendingPath = parsed.path
      pendingSize = parsed.size
      continue
    }
    if (type === 'g') continue
    if (type === 'L') {
      pendingPath = tarString(body, 0, body.byteLength)
      continue
    }
    if (type === 'K') continue
    if (type === 'S') throw invalidArchive('sparse tar entries are not supported')

    const rawPath = pendingPath ?? name
    const actualSize = pendingSize ?? size
    pendingPath = null
    pendingSize = null
    if (!rawPath) throw invalidArchive('tar entry has an empty name')
    if (actualSize !== size) throw invalidArchive('PAX size does not match the tar entry size')
    if (entries.length + skipped.length >= BUILD_CONTEXT_MAX_INPUT_ENTRIES)
      throw new BuildContextError(
        'BUILD_CONTEXT_ENTRY_LIMIT',
        `build context has more than ${BUILD_CONTEXT_MAX_INPUT_ENTRIES} entries`
      )
    expanded += TAR_BLOCK + padded
    if (expanded > BUILD_CONTEXT_MAX_EXPANDED_BYTES)
      throw new BuildContextTooLargeError(
        `build context exceeds the ${BUILD_CONTEXT_MAX_EXPANDED_BYTES}-byte decompressed limit`,
        expanded,
        BUILD_CONTEXT_MAX_EXPANDED_BYTES
      )

    const path = normalizeBuildContextPath(rawPath)
    if (type === '5') {
      entries.push({ path, kind: 'directory', data: new Uint8Array(0), mode })
    } else if (type === '0' || type === '\0' || type === ' ' || type === '7') {
      entries.push({ path, kind: 'file', data: body, mode })
    } else {
      skipped.push({ path, reason: 'unsupported-entry' })
    }
  }
  if (pendingPath !== null || pendingSize !== null)
    throw invalidArchive('tar archive ends with an unapplied extended header')
  return { entries, skipped }
}

/* ---------- ZIP reading ---------- */

interface ZipEntryInfo {
  readonly rawName: string
  readonly path: string
  readonly directory: boolean
  readonly symlink: boolean
  readonly mode: number
}

function endOfCentralDirectory(zip: Uint8Array): number {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength)
  const earliest = Math.max(0, zip.byteLength - 22 - 65_535)
  for (let offset = zip.byteLength - 22; offset >= earliest; offset--) {
    if (view.getUint32(offset, true) === 0x06054b50) return offset
  }
  throw invalidArchive('ZIP end of central directory is missing')
}

/**
 * Scan central-directory metadata before extraction. The sizes in this scan
 * are authoritative ZIP metadata, so a zip bomb that honestly declares huge
 * output is refused before fflate spends time or memory inflating it. fflate
 * still validates local headers, compression and CRC for every selected file.
 */
function scanZipEntries(zip: Uint8Array): ZipEntryInfo[] {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength)
  const eocd = endOfCentralDirectory(zip)
  if (view.getUint16(eocd + 4, true) !== 0 || view.getUint16(eocd + 6, true) !== 0)
    throw invalidArchive('multi-disk ZIP archives are not supported')
  const count = view.getUint16(eocd + 10, true)
  const centralSize = view.getUint32(eocd + 12, true)
  let central = view.getUint32(eocd + 16, true)
  if (count === 0xffff || centralSize === 0xffffffff || central === 0xffffffff)
    throw invalidArchive('ZIP64 archives are not supported')
  const centralEnd = central + centralSize
  if (centralEnd > zip.byteLength) throw invalidArchive('ZIP central directory is out of bounds')
  if (count > BUILD_CONTEXT_MAX_INPUT_ENTRIES)
    throw new BuildContextError(
      'BUILD_CONTEXT_ENTRY_LIMIT',
      `build context has more than ${BUILD_CONTEXT_MAX_INPUT_ENTRIES} entries`
    )

  const infos: ZipEntryInfo[] = []
  const seen = new Set<string>()
  let claimedExpanded = 0
  for (let index = 0; index < count; index++) {
    if (central + 46 > centralEnd || view.getUint32(central, true) !== 0x02014b50)
      throw invalidArchive('ZIP central directory entry is malformed')
    const flags = view.getUint16(central + 8, true)
    const method = view.getUint16(central + 10, true)
    const uncompressedSize = view.getUint32(central + 24, true)
    const nameLength = view.getUint16(central + 28, true)
    const extraLength = view.getUint16(central + 30, true)
    const commentLength = view.getUint16(central + 32, true)
    const attributes = view.getUint32(central + 38, true)
    if ((flags & 1) !== 0) throw invalidArchive('encrypted ZIP entries are not supported')
    if (method !== 0 && method !== 8)
      throw invalidArchive(`ZIP compression method ${method} is not supported`)
    const nameStart = central + 46
    if (nameStart + nameLength > centralEnd) throw invalidArchive('ZIP entry name is out of bounds')
    const rawName = textDecoder.decode(zip.subarray(nameStart, nameStart + nameLength))
    central = nameStart + nameLength + extraLength + commentLength
    if (central > centralEnd) throw invalidArchive('ZIP central directory entry is out of bounds')
    claimedExpanded += uncompressedSize
    if (claimedExpanded > BUILD_CONTEXT_MAX_EXPANDED_BYTES)
      throw new BuildContextTooLargeError(
        `build context exceeds the ${BUILD_CONTEXT_MAX_EXPANDED_BYTES}-byte decompressed limit`,
        claimedExpanded,
        BUILD_CONTEXT_MAX_EXPANDED_BYTES
      )

    const directory = rawName.endsWith('/')
    const path = normalizeBuildContextPath(rawName.replace(/\/+$/, '') || rawName)
    if (seen.has(path))
      throw new BuildContextError(
        'BUILD_CONTEXT_PATH_INVALID',
        `duplicate context path: ${path}`,
        path
      )
    seen.add(path)
    const unixMode = (attributes >>> 16) & 0xffff
    const symlink = (unixMode & 0o170000) === 0o120000
    infos.push({
      rawName,
      path,
      directory,
      symlink,
      mode: unixMode & 0o777 || (directory ? DEFAULT_DIRECTORY_MODE : DEFAULT_FILE_MODE),
    })
  }
  if (central !== centralEnd) throw invalidArchive('ZIP central directory size does not match')
  return infos
}

function readZip(zip: Uint8Array): ArchiveReadResult {
  const infos = scanZipEntries(zip)
  const wanted = new Map(
    infos
      .filter((info) => !info.directory && !info.symlink)
      .map((info) => [info.rawName, info] as const)
  )
  let unzipped: Record<string, Uint8Array>
  try {
    unzipped = unzipSync(zip, {
      filter: (file) => wanted.has(file.name),
    })
  } catch (error) {
    throw invalidArchive(
      `build context is not a valid ZIP archive: ${error instanceof Error ? error.message : String(error)}`
    )
  }

  const entries: BuildContextEntry[] = []
  const skipped: BuildContextSkippedFile[] = []
  for (const info of infos) {
    if (info.symlink) {
      skipped.push({ path: info.path, reason: 'unsupported-entry' })
      continue
    }
    if (info.directory) {
      entries.push({ path: info.path, kind: 'directory', data: new Uint8Array(0), mode: info.mode })
      continue
    }
    const data = unzipped[info.rawName]
    if (!data) throw invalidArchive(`ZIP entry did not extract: ${info.rawName}`)
    entries.push({ path: info.path, kind: 'file', data, mode: info.mode })
  }
  return { entries, skipped }
}

/* ---------- input materialization and archive detection ---------- */

async function materializeFile(input: BuildContextFileInput): Promise<BuildContextEntry> {
  const rawPath = input.path ?? input.webkitRelativePath ?? input.name
  if (!rawPath)
    throw new BuildContextError('BUILD_CONTEXT_PATH_INVALID', 'input file has no context path')
  const kind = input.kind ?? 'file'
  let data: Uint8Array = new Uint8Array(0)
  if (kind === 'file') {
    if (input.data !== undefined) data = toUint8Array(input.data)
    else if (input.arrayBuffer) data = new Uint8Array(await input.arrayBuffer())
    else throw invalidArchive(`input file has no bytes: ${rawPath}`)
  }
  return { path: rawPath, kind, data, mode: input.mode ?? null }
}

function inputPath(input: BuildContextFileInput): string {
  const rawPath = input.path ?? input.webkitRelativePath ?? input.name
  if (!rawPath)
    throw new BuildContextError('BUILD_CONTEXT_PATH_INVALID', 'input file has no context path')
  return rawPath
}

function tooLargeExpanded(bytes: number): BuildContextTooLargeError {
  return new BuildContextTooLargeError(
    `build context exceeds the ${BUILD_CONTEXT_MAX_EXPANDED_BYTES}-byte decompressed limit`,
    bytes,
    BUILD_CONTEXT_MAX_EXPANDED_BYTES
  )
}

/**
 * Read only the inputs that survive the root `.dockerignore`. Ignored files are
 * passed on with empty data so `packNormalized` still reports them as
 * excluded, and known sizes are summed before any byte is read so an
 * oversized folder fails fast instead of exhausting tab memory.
 */
async function materializeFiltered(
  inputs: readonly BuildContextFileInput[],
  preloadedMatcher?: DockerignoreMatcher | null
): Promise<BuildContextEntry[]> {
  if (inputs.length > BUILD_CONTEXT_MAX_INPUT_ENTRIES)
    throw new BuildContextError(
      'BUILD_CONTEXT_ENTRY_LIMIT',
      `build context has more than ${BUILD_CONTEXT_MAX_INPUT_ENTRIES} entries`
    )
  const paths = inputs.map((input) => normalizeBuildContextPath(inputPath(input)))
  let matcher = preloadedMatcher ?? null
  if (preloadedMatcher === undefined) {
    const index = paths.findIndex(
      (path, i) => path === '.dockerignore' && (inputs[i]!.kind ?? 'file') === 'file'
    )
    if (index >= 0) {
      const file = await materializeFile(inputs[index]!)
      matcher = createDockerignoreMatcher(textDecoder.decode(file.data))
    }
  }

  const keep: boolean[] = []
  let knownBytes = 0
  for (let i = 0; i < inputs.length; i++) {
    const input = inputs[i]!
    const path = paths[i]!
    const preserved = path === 'Dockerfile' || path === '.dockerignore'
    const kept = preserved || !matcher?.ignores(path)
    keep.push(kept)
    if (kept && (input.kind ?? 'file') === 'file') {
      knownBytes += input.size ?? input.data?.byteLength ?? 0
      if (knownBytes > BUILD_CONTEXT_MAX_EXPANDED_BYTES) throw tooLargeExpanded(knownBytes)
    }
  }

  const entries: BuildContextEntry[] = []
  for (let i = 0; i < inputs.length; i++) {
    const input = inputs[i]!
    if (keep[i]) entries.push(await materializeFile(input))
    else
      entries.push({
        path: paths[i]!,
        kind: input.kind ?? 'file',
        data: new Uint8Array(0),
        mode: input.mode ?? null,
      })
  }
  return entries
}

function archiveKind(name: string, data: Uint8Array): 'zip' | 'tar.gz' {
  const lower = name.toLowerCase()
  if (
    lower.endsWith('.zip') ||
    (data[0] === 0x50 && data[1] === 0x4b && (data[2] === 3 || data[2] === 5 || data[2] === 7))
  )
    return 'zip'
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz') || (data[0] === 0x1f && data[1] === 0x8b))
    return 'tar.gz'
  throw new BuildContextError(
    'BUILD_CONTEXT_ARCHIVE_UNSUPPORTED',
    `only .zip and .tar.gz build-context archives are supported: ${name}`
  )
}

function readArchive(name: string, compressed: Uint8Array): ArchiveReadResult {
  const kind = archiveKind(name, compressed)
  if (kind === 'zip') return readZip(compressed)
  return readTar(gunzipBuildContext(compressed))
}

/* ---------- packing ---------- */

function normalizeEntries(entries: readonly BuildContextEntry[]): NormalizedEntry[] {
  const normalized = new Map<string, NormalizedEntry>()
  for (const entry of entries) {
    const path = normalizeBuildContextPath(entry.path)
    if (normalized.has(path))
      throw new BuildContextError(
        'BUILD_CONTEXT_PATH_INVALID',
        `duplicate context path: ${path}`,
        path
      )
    normalized.set(path, { ...entry, path })
  }
  if (normalized.size > BUILD_CONTEXT_MAX_INPUT_ENTRIES)
    throw new BuildContextError(
      'BUILD_CONTEXT_ENTRY_LIMIT',
      `build context has more than ${BUILD_CONTEXT_MAX_INPUT_ENTRIES} entries`
    )
  return [...normalized.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

function packNormalized(
  inputs: readonly BuildContextEntry[],
  options: PackBuildContextOptions,
  skipped: readonly BuildContextSkippedFile[] = []
): PackedBuildContext {
  const entries = normalizeEntries(inputs)
  const dockerignore = entries.find(
    (entry) => entry.kind === 'file' && entry.path === '.dockerignore'
  )
  const matcher = dockerignore
    ? createDockerignoreMatcher(textDecoder.decode(dockerignore.data))
    : null
  const secretFiles: BuildContextSecretFile[] = []
  const excludedFiles: BuildContextExcludedFile[] = []
  const included: BuildContextEntry[] = []
  let sourceFileCount = 0

  for (const entry of entries) {
    if (entry.kind === 'file') sourceFileCount++
    // Dockerfile and .dockerignore are part of the build instructions. Docker
    // still transmits them even when ignored; they just cannot be copied into
    // the image. Preserve that behavior so ignoring `Dockerfile` cannot make
    // the uploaded context unbuildable.
    const preserveBuildFile = entry.path === 'Dockerfile' || entry.path === '.dockerignore'
    if (matcher?.ignores(entry.path) && !preserveBuildFile) {
      if (entry.kind === 'file') excludedFiles.push({ path: entry.path, reason: 'dockerignore' })
      continue
    }
    if (entry.kind === 'file') {
      const secret = detectSecret(entry.path, entry.data)
      if (secret) {
        secretFiles.push(secret)
        if (options.excludeSecrets !== false) {
          excludedFiles.push({ path: entry.path, reason: 'secret' })
          continue
        }
      }
    }
    included.push(entry)
  }

  if (included.length > BUILD_CONTEXT_MAX_ENTRIES)
    throw new BuildContextError(
      'BUILD_CONTEXT_ENTRY_LIMIT',
      `build context has ${included.length} entries after .dockerignore; the upload limit is ${BUILD_CONTEXT_MAX_ENTRIES}`
    )
  const tar = encodeBuildContextTar(included)
  if (tar.byteLength > BUILD_CONTEXT_MAX_EXPANDED_BYTES)
    throw new BuildContextTooLargeError(
      `build context exceeds the ${BUILD_CONTEXT_MAX_EXPANDED_BYTES}-byte decompressed limit`,
      tar.byteLength,
      BUILD_CONTEXT_MAX_EXPANDED_BYTES
    )
  const archive = gzipSync(tar, { level: 9, mtime: 0 })
  if (options.maxUploadBytes !== undefined && archive.byteLength > options.maxUploadBytes)
    throw new BuildContextTooLargeError(
      `packed build context is ${archive.byteLength} bytes, over the ${options.maxUploadBytes}-byte upload limit`,
      archive.byteLength,
      options.maxUploadBytes
    )
  return {
    archive,
    packedBytes: archive.byteLength,
    tarBytes: tar.byteLength,
    fileCount: included.filter((entry) => entry.kind === 'file').length,
    sourceFileCount,
    secretFiles,
    excludedFiles,
    skippedFiles: skipped,
    files: included
      .filter((entry) => entry.kind === 'file')
      .map((entry) => ({ path: entry.path, data: entry.data })),
    dockerignoreApplied: matcher !== null,
  }
}

/** Pack already materialized entries. Mainly useful to tests and archive adapters. */
export function packBuildContextEntries(
  entries: readonly BuildContextEntry[],
  options: PackBuildContextOptions = {}
): PackedBuildContext {
  return packNormalized(entries, options)
}

/** Pack file-like objects, including browser `File` objects with explicit paths. */
export async function packBuildContextFiles(
  files: readonly BuildContextFileInput[],
  options: PackBuildContextOptions = {}
): Promise<PackedBuildContext> {
  return packNormalized(await materializeFiltered(files), options)
}

/** Unpack a `.zip` or `.tar.gz` and repack it as the canonical upload gzip tar. */
export async function packBuildContextArchive(
  input: BuildContextFileInput,
  options: PackBuildContextOptions = {}
): Promise<PackedBuildContext> {
  if (input.size !== undefined && input.size > BUILD_CONTEXT_MAX_EXPANDED_BYTES)
    throw tooLargeExpanded(input.size)
  const file = await materializeFile(input)
  const name = input.path ?? input.name ?? file.path
  const scanned = readArchive(name, file.data)
  return packNormalized(scanned.entries, options, scanned.skipped)
}

/* ---------- browser drop traversal ---------- */

export interface FileSystemEntryLike {
  readonly isFile: boolean
  readonly isDirectory: boolean
  readonly name: string
  file?: (
    success: (file: BuildContextFileInput & { readonly name: string }) => void,
    error?: (error: unknown) => void
  ) => void
  createReader?: () => {
    readEntries(
      success: (entries: FileSystemEntryLike[]) => void,
      error?: (error: unknown) => void
    ): void
  }
}

export interface DataTransferItemLike {
  readonly kind?: string
  getAsFile?: () => (BuildContextFileInput & { readonly name: string }) | null
  webkitGetAsEntry?: () => FileSystemEntryLike | null
}

function entryFile(
  entry: FileSystemEntryLike
): Promise<BuildContextFileInput & { readonly name: string }> {
  return new Promise((resolve, reject) => {
    if (!entry.file) {
      reject(new Error('file system entry cannot be read'))
      return
    }
    entry.file(resolve, reject)
  })
}

async function readDirectoryEntries(entry: FileSystemEntryLike): Promise<FileSystemEntryLike[]> {
  const createReader = entry.createReader
  if (!createReader) throw new Error('directory entry cannot be read')
  const reader = createReader.call(entry)
  const entries: FileSystemEntryLike[] = []
  for (;;) {
    const batch = await new Promise<FileSystemEntryLike[]>((resolve, reject) => {
      reader.readEntries(resolve, reject)
    })
    if (batch.length === 0) return entries
    entries.push(...batch)
  }
}

type DroppedFile = BuildContextFileInput & { readonly name: string; readonly size?: number }

/**
 * Wrap a browser `File` as a lazy input. Spreading a real `File` would drop its
 * prototype getters and `arrayBuffer()`, so copy the needed members explicitly.
 */
function lazyFileInput(file: DroppedFile, path: string): BuildContextFileInput {
  return {
    path,
    kind: 'file',
    mode: file.mode ?? null,
    size: typeof file.size === 'number' ? file.size : undefined,
    data: file.data,
    arrayBuffer: file.arrayBuffer ? () => file.arrayBuffer!.call(file) : undefined,
  }
}

interface WalkState {
  readonly matcher: DockerignoreMatcher | null
  /** Directories can be pruned only when no `!` rule could re-include a child. */
  readonly prune: boolean
  count: number
}

async function walkFileSystemEntry(
  entry: FileSystemEntryLike,
  path: string,
  state: WalkState,
  out: BuildContextFileInput[]
): Promise<void> {
  if (++state.count > BUILD_CONTEXT_MAX_INPUT_ENTRIES)
    throw new BuildContextError(
      'BUILD_CONTEXT_ENTRY_LIMIT',
      `build context has more than ${BUILD_CONTEXT_MAX_INPUT_ENTRIES} entries`
    )
  if (entry.isFile) {
    out.push(lazyFileInput(await entryFile(entry), path))
    return
  }
  if (!entry.isDirectory) return
  if (path) {
    // An ignored directory with no negation rules cannot contribute anything;
    // skip walking it (node_modules, .git) instead of listing every child.
    if (state.prune && state.matcher?.ignores(path)) return
    out.push({ path, kind: 'directory', mode: null })
  }
  for (const child of await readDirectoryEntries(entry)) {
    await walkFileSystemEntry(child, path ? `${path}/${child.name}` : child.name, state, out)
  }
}

async function rootDockerignore(entry: FileSystemEntryLike): Promise<DockerignoreMatcher | null> {
  if (!entry.isDirectory) return null
  for (const child of await readDirectoryEntries(entry)) {
    if (child.isFile && child.name === '.dockerignore') {
      const file = await materializeFile(lazyFileInput(await entryFile(child), '.dockerignore'))
      return createDockerignoreMatcher(textDecoder.decode(file.data))
    }
  }
  return null
}

function entryList(items: readonly DataTransferItemLike[] | ArrayLike<DataTransferItemLike>) {
  return Array.from(items as ArrayLike<DataTransferItemLike>)
}

interface DroppedInputs {
  readonly inputs: BuildContextFileInput[]
  /** Root `.dockerignore` matcher already read during traversal, if any. */
  readonly matcher: DockerignoreMatcher | null | undefined
}

/**
 * Collect browser drop items as lazy inputs without reading file bytes. A
 * dropped directory becomes the context root (the directory's own name is not
 * included in entry paths); a single dropped directory's root `.dockerignore`
 * is read first so ignored subtrees are never walked.
 */
export async function readDroppedBuildContextInputs(
  items: readonly DataTransferItemLike[] | ArrayLike<DataTransferItemLike>
): Promise<DroppedInputs> {
  const list = entryList(items)
  const inputs: BuildContextFileInput[] = []
  const roots = list.map((item) => item.webkitGetAsEntry?.() ?? null)
  const singleDirectory = list.length === 1 && roots[0]?.isDirectory === true
  const matcher = singleDirectory ? await rootDockerignore(roots[0]!) : undefined
  const state: WalkState = {
    matcher: matcher ?? null,
    prune: !!matcher && !matcher.rules.some((rule) => rule.negated),
    count: 0,
  }
  for (let i = 0; i < list.length; i++) {
    const entry = roots[i]
    // Prefer the file content the item carries unless it is a directory.
    // WebKit reports a file-system entry for a synthesized drop but
    // `entry.file()` rejects for it, so reading the entry first would break a
    // drop WebKit can otherwise deliver. A directory still needs the walk (its
    // own name is not a path).
    const file = list[i]!.getAsFile?.() as DroppedFile | null | undefined
    if (file && entry?.isDirectory !== true) {
      // Browsers report `webkitRelativePath` as an empty string on a plain File
      // (and synthesized drops have no path at all), so an empty value must
      // fall through to `name` instead of becoming an empty context path.
      const relative = file.webkitRelativePath || file.path || file.name
      const parts = relative.split('/').filter(Boolean)
      const path = file.webkitRelativePath && parts.length > 1 ? parts.slice(1).join('/') : relative
      inputs.push(lazyFileInput(file, path))
      continue
    }
    if (entry) await walkFileSystemEntry(entry, entry.isDirectory ? '' : entry.name, state, inputs)
  }
  return { inputs, matcher }
}

/**
 * Pack a browser drop. A single dropped `.zip`/`.tar.gz` file is treated as
 * an archive; a dropped folder is traversed and its contents become the root.
 * File bytes are read only after `.dockerignore` filtering and size checks.
 */
export async function packDroppedBuildContext(
  items: readonly DataTransferItemLike[] | ArrayLike<DataTransferItemLike>,
  options: PackBuildContextOptions = {}
): Promise<PackedBuildContext> {
  const list = entryList(items)
  const firstEntry = list.length === 1 ? (list[0]!.webkitGetAsEntry?.() ?? null) : null
  const singlePlainFile = list.length === 1 && (!firstEntry || firstEntry.isFile)
  const { inputs, matcher } = await readDroppedBuildContextInputs(list)
  if (inputs.length === 0)
    throw new BuildContextError('BUILD_CONTEXT_EMPTY', 'the dropped folder contains no files')
  if (singlePlainFile && inputs.length === 1 && (inputs[0]!.kind ?? 'file') === 'file') {
    const input = inputs[0]!
    if (input.size !== undefined && input.size > BUILD_CONTEXT_MAX_EXPANDED_BYTES)
      throw tooLargeExpanded(input.size)
    const file = await materializeFile(input)
    try {
      const scanned = readArchive(file.path, file.data)
      return packNormalized(scanned.entries, options, scanned.skipped)
    } catch (error) {
      if (
        !(error instanceof BuildContextError) ||
        error.code !== 'BUILD_CONTEXT_ARCHIVE_UNSUPPORTED'
      )
        throw error
      // A plain source file that merely shares an archive extension is packed
      // as a file rather than failing the whole drop.
    }
    return packNormalized([file], options)
  }
  return packNormalized(await materializeFiltered(inputs, matcher), options)
}
