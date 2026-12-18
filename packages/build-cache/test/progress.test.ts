import { describe, expect, it } from 'vitest'
import {
  BuildKitRawJsonProgressParser,
  formatBuildCacheSummaryLine,
  formatBuildCacheSize,
  isBuildKitCacheableVertexName,
  parseBuildKitRawJsonProgress,
} from '../src/index.js'

function event(value: Record<string, unknown>): string {
  return `${JSON.stringify(value)}\n`
}

function vertex(
  digest: string,
  name: string,
  update: { cached?: boolean; completed?: boolean; started?: boolean } = {}
): Record<string, unknown> {
  return {
    digest,
    name,
    ...(update.started ? { started: '2026-12-08T00:00:00Z' } : {}),
    ...(update.completed ? { completed: '2026-12-08T00:00:01Z' } : {}),
    ...(update.cached ? { cached: true } : {}),
  }
}

describe('BuildKit rawjson progress parser', () => {
  it('counts completed instruction hits and misses while excluding internal, base-image and exporter vertices', () => {
    const raw = [
      event({
        vertexes: [vertex('sha256:in', '[internal] load build definition from Dockerfile')],
      }),
      event({
        vertexes: [
          vertex('sha256:in', '[internal] load build definition from Dockerfile', {
            cached: true,
            completed: true,
          }),
        ],
      }),
      event({
        vertexes: [vertex('sha256:from', '[1/3] FROM docker.io/library/alpine', { started: true })],
      }),
      event({
        vertexes: [
          vertex('sha256:from', '[1/3] FROM docker.io/library/alpine', {
            cached: true,
            completed: true,
          }),
        ],
      }),
      event({
        vertexes: [vertex('sha256:copy', '[2/3] COPY . /app', { cached: true, completed: true })],
      }),
      event({ vertexes: [vertex('sha256:run', '[3/3] RUN npm run build', { started: true })] }),
      event({ vertexes: [vertex('sha256:run', '[3/3] RUN npm run build', { completed: true })] }),
      event({ vertexes: [vertex('sha256:export', 'exporting to image', { completed: true })] }),
    ].join('')

    expect(parseBuildKitRawJsonProgress(raw)).toMatchObject({
      hitSteps: 1,
      missSteps: 1,
      cacheableSteps: 2,
      cacheStatsUnavailable: false,
    })
  })

  it('parses incrementally across chunk boundaries and reconstructs log streams', () => {
    const stdoutText = 'dependency installed\n'
    const stderrText = 'compiler warning\n'
    const raw = [
      event({ vertexes: [vertex('sha256:run', '[1/1] RUN ./build', { started: true })] }),
      event({
        logs: [
          { vertex: 'sha256:run', stream: 1, data: Buffer.from(stdoutText).toString('base64') },
          { vertex: 'sha256:run', stream: 2, data: Buffer.from(stderrText).toString('base64') },
        ],
      }),
      event({ vertexes: [vertex('sha256:run', '[1/1] RUN ./build', { completed: true })] }),
    ].join('')
    const parser = new BuildKitRawJsonProgressParser()
    for (let at = 0; at < raw.length; at += 17) parser.write(raw.slice(at, at + 17))
    const result = parser.finish()

    expect(result).toMatchObject({ hitSteps: 0, missSteps: 1, cacheableSteps: 1 })
    expect(result.stdout).toContain('#1 [1/1] RUN ./build\n')
    expect(result.stdout).toContain(stdoutText)
    expect(result.stderr).toBe(stderrText)
    expect(result.stdout).not.toContain('"vertexes"')
  })

  it('keeps non-JSON process diagnostics visible without discarding valid events', () => {
    const result = parseBuildKitRawJsonProgress(
      `warning: registry certificate expired\n${event({
        vertexes: [vertex('sha256:run', '[1/1] RUN true', { cached: true, completed: true })],
      })}`
    )
    expect(result).toMatchObject({ hitSteps: 1, cacheableSteps: 1, cacheStatsUnavailable: false })
    expect(result.stderr).toContain('warning: registry certificate expired')
  })

  it('renders vertex errors without reporting the vertex as done', () => {
    const raw = event({
      vertexes: [
        {
          ...vertex('sha256:run', '[1/1] RUN false', { started: true }),
          error: 'process did not complete successfully',
          completed: '2026-12-08T00:00:01Z',
        },
      ],
    })
    const result = parseBuildKitRawJsonProgress(raw)
    expect(result.stdout).toContain('#1 ERROR: process did not complete successfully')
    expect(result.stdout).not.toContain('#1 DONE')
  })

  it('returns no ratio when there are no cacheable instruction vertices', () => {
    const raw = [
      event({
        vertexes: [
          vertex('sha256:in', '[internal] load build definition', {
            cached: true,
            completed: true,
          }),
        ],
      }),
      event({ vertexes: [vertex('sha256:out', 'exporting to image', { completed: true })] }),
    ].join('')
    expect(parseBuildKitRawJsonProgress(raw)).toMatchObject({
      hitSteps: 0,
      missSteps: 0,
      cacheableSteps: 0,
      cacheStatsUnavailable: false,
    })
  })

  it('marks malformed progress as unavailable instead of guessing counts', () => {
    const valid = event({
      vertexes: [vertex('sha256:run', '[1/1] RUN true', { cached: true, completed: true })],
    })
    const result = parseBuildKitRawJsonProgress(`${valid}{not json}\n`)
    expect(result.cacheStatsUnavailable).toBe(true)
    expect(result).toMatchObject({ hitSteps: 0, missSteps: 0, cacheableSteps: 0 })
  })

  it('keeps plain diagnostics that follow a malformed progress line', () => {
    const result = parseBuildKitRawJsonProgress(
      '{not json}\nerror: failed to solve: process did not complete successfully\n'
    )
    expect(result.cacheStatsUnavailable).toBe(true)
    expect(result.stderr).toContain('error: failed to solve: process did not complete successfully')
  })

  it('classifies numbered and instruction-shaped cacheable vertices', () => {
    // BuildKit never reports the base-image source as CACHED.
    expect(isBuildKitCacheableVertexName('[1/2] FROM docker.io/library/alpine')).toBe(false)
    expect(isBuildKitCacheableVertexName('FROM node:22-alpine AS deps')).toBe(false)
    expect(isBuildKitCacheableVertexName('[stage-1 2/2] RUN npm test')).toBe(true)
    expect(isBuildKitCacheableVertexName('COPY package.json ./')).toBe(true)
    expect(isBuildKitCacheableVertexName('[internal] load build context')).toBe(false)
    expect(isBuildKitCacheableVertexName('exporting layers')).toBe(false)
    expect(isBuildKitCacheableVertexName('sha256:runtime-layer')).toBe(false)
  })
})

describe('build cache summary formatting', () => {
  it('formats the redacted hit summary without storage id or secret generation', () => {
    const cacheScope = 'a'.repeat(64)
    const storageId = 'b'.repeat(64)
    const secretGeneration = 'c'.repeat(64)
    const line = formatBuildCacheSummaryLine({
      cacheScope,
      stats: { hitSteps: 42, cacheableSteps: 50, cacheStatsUnavailable: false },
      sizeBytes: Math.round(3.2 * 1024 ** 3),
      secretGenerationChanged: false,
      evictions: 0,
    })
    expect(line).toBe(
      `cache: 42/50 steps reused (84.0%), owner scope ${cacheScope.slice(0, 12)}, size 3.2 GiB, secret generation changed: no, evictions this pass: 0`
    )
    expect(line).not.toContain(storageId)
    expect(line).not.toContain(secretGeneration)
  })

  it('has explicit unavailable, no-cacheable-step and skipped forms', () => {
    expect(
      formatBuildCacheSummaryLine({
        cacheScope: 'a'.repeat(64),
        stats: { hitSteps: 0, cacheableSteps: 0, cacheStatsUnavailable: true },
      })
    ).toContain('cache: cacheStatsUnavailable')
    expect(
      formatBuildCacheSummaryLine({
        cacheScope: 'a'.repeat(64),
        stats: { hitSteps: 0, cacheableSteps: 0, cacheStatsUnavailable: false },
      })
    ).toContain('cache: no cacheable steps')
    expect(formatBuildCacheSummaryLine({ skipped: true })).toBe(
      'cache: skipped (cache disabled), evictions this pass: 0'
    )
  })

  it('formats byte sizes in binary units', () => {
    expect(formatBuildCacheSize(0)).toBe('0 B')
    expect(formatBuildCacheSize(1023)).toBe('1023 B')
    expect(formatBuildCacheSize(1536)).toBe('1.5 KiB')
    expect(formatBuildCacheSize(Math.round(3.2 * 1024 ** 3))).toBe('3.2 GiB')
  })
})
