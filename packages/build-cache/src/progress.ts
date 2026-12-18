import { TextDecoder } from 'node:util'

/**
 * Streaming parser for BuildKit `--progress rawjson` output.
 *
 * BuildKit emits one compact `client.SolveStatus` JSON object per line. The
 * parser merges vertex updates by digest, decodes vertex log bytes back into
 * human-readable stdout/stderr, and counts only completed Dockerfile
 * instruction vertices. A malformed stream never fails a build: the result is
 * marked `cacheStatsUnavailable` and partial counts are deliberately not
 * exposed as measurements.
 */

export interface BuildKitCacheProgressResult {
  readonly hitSteps: number
  readonly missSteps: number
  /** Completed cacheable vertices; zero also means no ratio is available. */
  readonly cacheableSteps: number
  readonly cacheStatsUnavailable: boolean
  /** Human-readable rendering reconstructed from vertex lifecycle and logs. */
  readonly stdout: string
  readonly stderr: string
}

interface VertexState {
  name: string
  cached: boolean
  completed: boolean
  failed: boolean
  completionRendered: boolean
  errorRendered: boolean
  displayIndex: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// FROM is deliberately absent: BuildKit resolves the base image on every
// solve and reports that vertex as DONE, never CACHED, even when every later
// layer is reused. Counting it would cap an unchanged rebuild below 100%.
const INSTRUCTION =
  /^(RUN|COPY|ADD|WORKDIR|ENV|ARG|EXPOSE|USER|VOLUME|ENTRYPOINT|CMD|LABEL|HEALTHCHECK|SHELL|STOPSIGNAL)\b/
const NUMBERED_STEP = /^\[(?:[^\]\s]+\s+)?\d+\/\d+\]\s+(\S+)/

/**
 * Whether a completed BuildKit vertex represents a cacheable Dockerfile
 * instruction. BuildKit's bookkeeping vertices (`[internal] load ...`, image
 * resolution, exporter and naming vertices) and the base-image `FROM` source
 * are not cacheable build steps and would otherwise make the user-facing hit
 * ratio systematically misleading.
 */
export function isBuildKitCacheableVertexName(name: string): boolean {
  const trimmed = name.trim()
  if (trimmed.length === 0) return false
  const lower = trimmed.toLowerCase()
  for (const prefix of [
    '[internal]',
    '[auth]',
    'exporting ',
    'naming ',
    'sending ',
    'unpacking ',
    'pulling ',
    'resolving ',
  ]) {
    if (lower.startsWith(prefix)) return false
  }
  const numbered = NUMBERED_STEP.exec(trimmed)
  if (numbered !== null) return INSTRUCTION.test(numbered[1] ?? '')
  return INSTRUCTION.test(trimmed)
}

function validBase64(value: string): boolean {
  return value.length % 4 !== 1 && /^[A-Za-z0-9+/]*={0,2}$/.test(value)
}

/** Incremental newline-delimited JSON parser. */
export class BuildKitRawJsonProgressParser {
  private buffer = ''
  private readonly decoder = new TextDecoder()
  private parseFailed = false
  private readonly vertices = new Map<string, VertexState>()
  private readonly stdoutParts: string[] = []
  private readonly stderrParts: string[] = []
  private nextDisplayIndex = 0

  write(chunk: string | Uint8Array): void {
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true })
    for (;;) {
      const newline = this.buffer.search(/\r?\n/)
      if (newline === -1) return
      const line = this.buffer.slice(0, newline)
      const newlineLength = this.buffer[newline] === '\r' ? 2 : 1
      this.buffer = this.buffer.slice(newline + newlineLength)
      this.consumeLine(line)
    }
  }

  finish(): BuildKitCacheProgressResult {
    this.buffer += this.decoder.decode()
    if (this.buffer.length > 0) {
      this.consumeLine(this.buffer)
      this.buffer = ''
    }

    let hitSteps = 0
    let missSteps = 0
    for (const vertex of this.vertices.values()) {
      if (!vertex.completed || !isBuildKitCacheableVertexName(vertex.name)) continue
      if (vertex.cached) hitSteps += 1
      else missSteps += 1
    }
    const cacheableSteps = hitSteps + missSteps
    const unavailable = this.parseFailed
    return {
      hitSteps: unavailable ? 0 : hitSteps,
      missSteps: unavailable ? 0 : missSteps,
      cacheableSteps: unavailable ? 0 : cacheableSteps,
      cacheStatsUnavailable: unavailable,
      stdout: this.stdoutParts.join(''),
      stderr: this.stderrParts.join(''),
    }
  }

  private fail(): void {
    this.parseFailed = true
  }

  private consumeLine(line: string): void {
    if (line.trim().length === 0) return
    // buildctl writes rawjson progress to stderr, where CLI warnings and
    // errors can share the stream. Only object lines are progress events;
    // other diagnostics remain visible as human-readable stderr, including
    // after a malformed event, so buildctl's final error is never dropped.
    if (!line.trimStart().startsWith('{')) {
      this.stderrParts.push(`${line}\n`)
      return
    }
    if (this.parseFailed) return
    let event: unknown
    try {
      event = JSON.parse(line)
    } catch {
      this.fail()
      return
    }
    if (!isRecord(event)) {
      this.fail()
      return
    }

    if (event.vertexes !== undefined) {
      if (!Array.isArray(event.vertexes)) {
        this.fail()
        return
      }
      for (const value of event.vertexes) this.consumeVertex(value)
      if (this.parseFailed) return
    }

    if (event.logs !== undefined) {
      if (!Array.isArray(event.logs)) {
        this.fail()
        return
      }
      for (const value of event.logs) this.consumeLog(value)
      if (this.parseFailed) return
    }
  }

  private consumeVertex(value: unknown): void {
    if (!isRecord(value) || typeof value.digest !== 'string' || value.digest.length === 0) {
      this.fail()
      return
    }
    const digest = value.digest
    let vertex = this.vertices.get(digest)
    if (vertex === undefined) {
      this.nextDisplayIndex += 1
      vertex = {
        name: '',
        cached: false,
        completed: false,
        failed: false,
        completionRendered: false,
        errorRendered: false,
        displayIndex: this.nextDisplayIndex,
      }
      this.vertices.set(digest, vertex)
    }
    if (typeof value.name === 'string' && value.name.length > 0) {
      const firstName = vertex.name.length === 0
      vertex.name = value.name
      if (firstName) this.stdoutParts.push(`#${vertex.displayIndex} ${value.name}\n`)
    }
    if (
      (value.cached !== undefined && typeof value.cached !== 'boolean') ||
      (value.error !== undefined && typeof value.error !== 'string') ||
      (value.name !== undefined && typeof value.name !== 'string') ||
      (value.started !== undefined &&
        value.started !== null &&
        typeof value.started !== 'string') ||
      (value.completed !== undefined &&
        value.completed !== null &&
        typeof value.completed !== 'string')
    ) {
      this.fail()
      return
    }
    if (value.cached === true) vertex.cached = true
    if (typeof value.error === 'string' && value.error.length > 0) {
      vertex.failed = true
      if (!vertex.errorRendered) {
        vertex.errorRendered = true
        this.stdoutParts.push(`#${vertex.displayIndex} ERROR: ${value.error}\n`)
      }
    }
    if (value.completed !== undefined && value.completed !== null) {
      vertex.completed = true
      if (!vertex.completionRendered && !vertex.failed) {
        vertex.completionRendered = true
        this.stdoutParts.push(`#${vertex.displayIndex} ${vertex.cached ? 'CACHED' : 'DONE'}\n`)
      }
    }
  }

  private consumeLog(value: unknown): void {
    if (
      !isRecord(value) ||
      typeof value.data !== 'string' ||
      !validBase64(value.data) ||
      (value.vertex !== undefined && typeof value.vertex !== 'string') ||
      (value.stream !== undefined && value.stream !== 1 && value.stream !== 2)
    ) {
      this.fail()
      return
    }
    const text = Buffer.from(value.data, 'base64').toString('utf8')
    if (value.stream === 2) this.stderrParts.push(text)
    else this.stdoutParts.push(text)
  }
}

/** Parse one complete rawjson capture. */
export function parseBuildKitRawJsonProgress(input: string): BuildKitCacheProgressResult {
  const parser = new BuildKitRawJsonProgressParser()
  parser.write(input)
  return parser.finish()
}

export function formatBuildCacheSize(sizeBytes: number): string {
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) return 'unknown'
  if (sizeBytes < 1024) return `${sizeBytes} B`
  const units = ['KiB', 'MiB', 'GiB', 'TiB'] as const
  let value = sizeBytes
  let unit: string = 'B'
  for (const next of units) {
    if (value < 1024) break
    value /= 1024
    unit = next
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${unit}`
}

/**
 * Redacted per-build cache summary (docs/build-cache.md §9.1). The public
 * scope is truncated; storage ids and secret generations are not inputs and
 * therefore cannot be emitted accidentally.
 */
export function formatBuildCacheSummaryLine(input: {
  readonly skipped?: boolean
  readonly cacheScope?: string | null
  readonly stats?: Pick<
    BuildKitCacheProgressResult,
    'hitSteps' | 'cacheableSteps' | 'cacheStatsUnavailable'
  > | null
  readonly sizeBytes?: number | null
  readonly secretGenerationChanged?: boolean
  readonly evictions?: number
}): string {
  const evictions = input.evictions ?? 0
  if (input.skipped === true) {
    return `cache: skipped (cache disabled), evictions this pass: ${evictions}`
  }
  const scope =
    typeof input.cacheScope === 'string' && /^[0-9a-f]{64}$/.test(input.cacheScope)
      ? input.cacheScope.slice(0, 12)
      : 'unknown'
  const size =
    typeof input.sizeBytes === 'number' && Number.isSafeInteger(input.sizeBytes)
      ? formatBuildCacheSize(input.sizeBytes)
      : 'unknown'
  const changed = input.secretGenerationChanged === true ? 'yes' : 'no'
  const tail = `owner scope ${scope}, size ${size}, secret generation changed: ${changed}, evictions this pass: ${evictions}`
  const stats = input.stats ?? null
  if (stats === null || stats.cacheStatsUnavailable) return `cache: cacheStatsUnavailable, ${tail}`
  if (stats.cacheableSteps === 0) return `cache: no cacheable steps, ${tail}`
  const percent = ((stats.hitSteps / stats.cacheableSteps) * 100).toFixed(1)
  return `cache: ${stats.hitSteps}/${stats.cacheableSteps} steps reused (${percent}%), ${tail}`
}
