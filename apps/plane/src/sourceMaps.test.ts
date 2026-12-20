import { describe, expect, it, vi } from 'vitest'
import {
  MAX_SOURCE_MAP_BYTES,
  cachedSourceMap,
  cachedSourceMapByDigest,
  clearSourceMapCache,
  decodeSourceMap,
  remapStackTrace,
  sourceMapTextError,
  sourceMapUploadError,
} from './sourceMaps.js'

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function vlq(value: number): string {
  const encoded = Math.abs(value) * 2 + (value < 0 ? 1 : 0)
  if (!Number.isSafeInteger(value) || !Number.isSafeInteger(encoded)) {
    throw new Error('VLQ test value must encode as a safe integer')
  }
  let remaining = encoded
  let out = ''
  do {
    let digit = remaining % 32
    remaining = Math.floor(remaining / 32)
    if (remaining > 0) digit += 32
    out += BASE64[digit]!
  } while (remaining > 0)
  return out
}

/** Encode absolute [genCol, sourceIndex, origLine, origCol] segments per line. */
function encodeMappings(lines: number[][][]): string {
  let source = 0
  let origLine = 0
  let origCol = 0
  return lines
    .map((segments) => {
      let genCol = 0
      return segments
        .map((segment) => {
          const parts = [vlq(segment[0]! - genCol)]
          genCol = segment[0]!
          if (segment.length > 1) {
            parts.push(vlq(segment[1]! - source))
            source = segment[1]!
            parts.push(vlq(segment[2]! - origLine))
            origLine = segment[2]!
            parts.push(vlq(segment[3]! - origCol))
            origCol = segment[3]!
          }
          return parts.join('')
        })
        .join(',')
    })
    .join(';')
}

function mapText(opts: { file?: string; sources?: string[]; lines?: number[][][] } = {}) {
  return JSON.stringify({
    version: 3,
    file: opts.file ?? 'worker.js',
    sources: opts.sources ?? ['src/foo.ts'],
    names: [],
    mappings: encodeMappings(
      opts.lines ?? [
        [
          [4, 0, 9, 2],
          [20, 0, 19, 0],
        ],
        [[0, 0, 29, 4]],
      ]
    ),
  })
}

describe('source map validation and decoding', () => {
  it('accepts a standard version 3 map and rejects malformed or oversized ones', () => {
    const valid = mapText()
    expect(sourceMapTextError(valid)).toBeNull()

    expect(sourceMapTextError('not json')).toBe('source map must be valid JSON')
    expect(sourceMapTextError('[]')).toBe('source map must be a JSON object')
    expect(sourceMapTextError(JSON.stringify({ version: 2, sources: [], mappings: '' }))).toBe(
      'source map version must be 3'
    )
    expect(
      sourceMapTextError(JSON.stringify({ version: 3, sources: [], mappings: '', sections: [] }))
    ).toBe('indexed source maps are not supported')
    expect(sourceMapTextError(JSON.stringify({ version: 3, sources: [1], mappings: '' }))).toBe(
      'source map sources must be an array of strings'
    )
    expect(sourceMapTextError(JSON.stringify({ version: 3, sources: [], mappings: 1 }))).toBe(
      'source map mappings must be a string'
    )
    expect(sourceMapTextError(valid.replace('src/foo.ts', 'src/foo\u0000.ts'))).toBe(
      'source map must not contain NUL characters'
    )
    expect(sourceMapTextError(' '.repeat(MAX_SOURCE_MAP_BYTES + 1))).toContain('exceeds')
  })

  it('parses the map text once when validating an upload', () => {
    const valid = mapText()
    const parseSpy = vi.spyOn(JSON, 'parse')
    try {
      expect(sourceMapUploadError(valid)).toBeNull()
      expect(parseSpy).toHaveBeenCalledTimes(1)
    } finally {
      parseSpy.mockRestore()
    }
  })

  it('rejects uploads whose mappings do not decode', () => {
    expect(sourceMapUploadError(mapText())).toBeNull()
    expect(
      sourceMapUploadError(JSON.stringify({ version: 3, sources: [], mappings: '' }))
    ).toBeNull()
    expect(sourceMapUploadError('not json')).toBe('source map must be valid JSON')
    for (const mappings of ['!!!', 'AAAA;!!', 'AAAA,,AAAA', 'AA', 'ACAA']) {
      const text = JSON.stringify({ version: 3, sources: ['src/foo.ts'], mappings })
      expect(sourceMapTextError(text), mappings).toBeNull()
      expect(sourceMapUploadError(text), mappings).toContain(
        'source map mappings must be valid VLQ'
      )
    }
  })

  it('returns null instead of throwing for corrupt mappings or section maps', () => {
    expect(decodeSourceMap('{')).toBeNull()
    expect(
      decodeSourceMap(JSON.stringify({ version: 3, sources: ['a.ts'], mappings: 'AAAA;!!' }))
    ).toBeNull()
    expect(
      decodeSourceMap(JSON.stringify({ version: 3, sources: ['a.ts'], mappings: 'AA' }))
    ).toBeNull()
    // Source index out of range.
    expect(
      decodeSourceMap(JSON.stringify({ version: 3, sources: ['a.ts'], mappings: 'ACAA' }))
    ).toBeNull()
  })

  it('decodes large VLQ deltas with exact parity', () => {
    const maxDelta = 2_147_483_647
    const decoded = decodeSourceMap(mapText({ lines: [[[maxDelta], [0]]] }))
    expect(decoded?.lines[0]?.map((segment) => segment.genCol)).toEqual([maxDelta, 0])
  })

  it('rejects VLQ values beyond 32 bits and excessive continuation shifts', () => {
    const textFor = (mappings: string) =>
      JSON.stringify({ version: 3, sources: ['a.ts'], mappings })
    expect(decodeSourceMap(textFor(vlq(2_147_483_648)))).toBeNull()
    expect(decodeSourceMap(textFor(`${'g'.repeat(7)}A`))).toBeNull()
    expect(sourceMapUploadError(textFor(`${'g'.repeat(7)}A`))).toContain(
      'source map mappings must be valid VLQ'
    )
  })

  it('caches decoded maps by digest and does not cache corrupt maps', () => {
    clearSourceMapCache()
    const first = cachedSourceMap('a'.repeat(64), mapText())
    expect(first).not.toBeNull()
    expect(cachedSourceMap('a'.repeat(64), 'corrupt')).toBe(first)
    expect(cachedSourceMapByDigest('a'.repeat(64))).toBe(first)
    expect(cachedSourceMapByDigest('b'.repeat(64))).toBeNull()
    expect(cachedSourceMap('b'.repeat(64), 'corrupt')).toBeNull()
  })
})

describe('stack trace remapping', () => {
  it('maps generated frames to source locations and preserves unmapped or mismatched frames', () => {
    const map = decodeSourceMap(mapText())
    expect(map).not.toBeNull()
    const message = [
      'TypeError: boom',
      '    at handler (https://example.test/worker.js:1:5)',
      '    at worker.js:1:21',
      '    at other.js:1:5',
      '    at worker.js:2:5',
    ].join('\n')
    expect(remapStackTrace(message, map!)).toBe(
      [
        'TypeError: boom',
        '    at handler (src/foo.ts:10:3)',
        '    at src/foo.ts:20:1',
        '    at other.js:1:5',
        '    at src/foo.ts:30:5',
      ].join('\n')
    )
  })

  it('falls back per frame when a line or column has no mapping', () => {
    const map = decodeSourceMap(
      mapText({
        lines: [[[0, 0, 0, 0], [10]]],
      })
    )
    expect(map).not.toBeNull()
    const message =
      'Error: x\n    at a (worker.js:1:2)\n    at a (worker.js:1:12)\n    at a (worker.js:9:1)'
    // The explicit one-field segment at column 10 shadows the earlier mapping.
    const remapped = remapStackTrace(message, map!)
    expect(remapped).toBe(
      'Error: x\n    at a (src/foo.ts:1:1)\n    at a (worker.js:1:12)\n    at a (worker.js:9:1)'
    )
  })

  it('leaves non-stack lines alone and returns the original message when nothing maps', () => {
    const map = decodeSourceMap(mapText())!
    const message = 'TypeError: boom\nconsole says worker.js:1:5'
    expect(remapStackTrace(message, map)).toBe(message)

    const mismatched = decodeSourceMap(mapText({ file: 'bundle.js' }))!
    const stack = 'Error: x\n    at a (worker.js:1:5)'
    expect(remapStackTrace(stack, mismatched)).toBe(stack)
  })

  it('resolves sourceRoot and rejects unsafe mapped source names', () => {
    const withRoot = JSON.stringify({
      version: 3,
      sources: ['foo.ts'],
      sourceRoot: '../src',
      mappings: encodeMappings([[[0, 0, 0, 0]]]),
    })
    const map = decodeSourceMap(withRoot)!
    expect(remapStackTrace('Error\n    at a (app.js:1:1)', map)).toBe(
      'Error\n    at a (../src/foo.ts:1:1)'
    )

    const unsafe = JSON.stringify({
      version: 3,
      sources: ['bad\n.ts'],
      mappings: encodeMappings([[[0, 0, 0, 0]]]),
    })
    const unsafeMap = decodeSourceMap(unsafe)!
    const raw = 'Error\n    at a (app.js:1:1)'
    expect(remapStackTrace(raw, unsafeMap)).toBe(raw)
  })
})
