import { describe, expect, it } from 'vitest'
import {
  decodeObject,
  encodeObject,
  maxR2ObjectBytes,
  parseCustomMetadata,
  previewText,
  publicR2ObjectUrl,
  r2PrefixCrumbs,
  r2PrefixFromRoute,
  r2PrefixLocation,
  r2RelativeName,
} from '../app/utils/r2Object'

describe('R2 object transfer', () => {
  it('preserves an empty file and all byte values across chunk boundaries', async () => {
    expect(decodeObject(await encodeObject(new Blob()))).toHaveLength(0)
    const input = Uint8Array.from({ length: 65539 }, (_, index) => index % 256)
    const result = decodeObject(await encodeObject(new Blob([input])))
    expect(Buffer.from(result).equals(Buffer.from(input))).toBe(true)
  })

  it('rejects files over the management channel limit', async () => {
    await expect(encodeObject(new Blob([new Uint8Array(maxR2ObjectBytes + 1)]))).rejects.toThrow(
      '4 MiB'
    )
  })

  it('builds public object URLs without losing key hierarchy or escaping delimiters', () => {
    expect(publicR2ObjectUrl('files.example.com', 'docs/hello world.txt')).toBe(
      'https://files.example.com/docs/hello%20world.txt'
    )
    expect(publicR2ObjectUrl('files.example.com', 'a/b?c#d/\u96ea.txt')).toBe(
      'https://files.example.com/a/b%3Fc%23d/%E9%9B%AA.txt'
    )
  })
})

describe('R2 object preview text', () => {
  it('keeps multi-byte text that the preview cap splits mid-character', () => {
    const text = '\u96ea'.repeat(20_000) // 3 bytes each → 60 000 bytes
    const out = previewText(new TextEncoder().encode(text), 32 * 1024)
    expect(out).not.toBeNull()
    expect(out!.truncated).toBe(true)
    expect(out!.text).toBe('\u96ea'.repeat(Math.floor((32 * 1024) / 3)))
  })

  it('returns short text whole and rejects real binary', () => {
    expect(previewText(new TextEncoder().encode('hi'))).toEqual({ text: 'hi', truncated: false })
    expect(previewText(Uint8Array.from([0xff, 0xfe, 0x00]))).toBeNull()
  })
})

describe('R2 custom metadata validation', () => {
  it('accepts empty input and flat string maps', () => {
    expect(parseCustomMetadata('  ')).toEqual({ ok: true, value: undefined })
    expect(parseCustomMetadata('{"owner":"e2e"}')).toEqual({ ok: true, value: { owner: 'e2e' } })
  })

  it('rejects invalid JSON, non-objects and non-string values', () => {
    expect(parseCustomMetadata('{owner}').ok).toBe(false)
    expect(parseCustomMetadata('[]').ok).toBe(false)
    expect(parseCustomMetadata('"x"').ok).toBe(false)
    const r = parseCustomMetadata('{"n": 1}')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('"n"')
  })
})

describe('R2 folder prefixes', () => {
  it('uses the path form for plain prefixes and ?prefix= for empty segments', () => {
    expect(r2PrefixLocation('b', '')).toBe('/r2/b/objects')
    expect(r2PrefixLocation('b', 'docs/a b/')).toBe('/r2/b/objects/docs/a%20b')
    expect(r2PrefixLocation('b', 'a//b/')).toBe('/r2/b/objects?prefix=a%2F%2Fb%2F')
    expect(r2PrefixLocation('b', '/')).toBe('/r2/b/objects?prefix=%2F')
    expect(r2PrefixLocation('b', '/x/')).toBe('/r2/b/objects?prefix=%2Fx%2F')
    // the browser would normalize `.`/`..` path segments away
    expect(r2PrefixLocation('b', './')).toBe('/r2/b/objects?prefix=.%2F')
    expect(r2PrefixLocation('b', 'a/../')).toBe('/r2/b/objects?prefix=a%2F..%2F')
    expect(r2PrefixLocation('b', '.hidden/..x/')).toBe('/r2/b/objects/.hidden/..x')
  })

  it('reads the prefix back from the route', () => {
    expect(r2PrefixFromRoute(undefined, undefined)).toBe('')
    expect(r2PrefixFromRoute(['docs', 'x'], undefined)).toBe('docs/x/')
    expect(r2PrefixFromRoute([], undefined)).toBe('')
    expect(r2PrefixFromRoute(undefined, 'a//b/')).toBe('a//b/')
  })

  it('round-trips prefixes through location and route', () => {
    for (const prefix of ['docs/', 'a//b/', '/', '//x/', 'x/y/', './', 'a/../b/']) {
      const url = new URL(r2PrefixLocation('b', prefix), 'http://h')
      const parts = url.pathname
        .replace('/r2/b/objects', '')
        .split('/')
        .filter(Boolean)
        .map(decodeURIComponent)
      expect(r2PrefixFromRoute(parts, url.searchParams.get('prefix') ?? undefined)).toBe(prefix)
    }
  })

  it('builds breadcrumbs that keep empty segments', () => {
    expect(r2PrefixCrumbs('')).toEqual([])
    expect(r2PrefixCrumbs('a//b/')).toEqual([
      { label: 'a', prefix: 'a/' },
      { label: '∅', prefix: 'a//' },
      { label: 'b', prefix: 'a//b/' },
    ])
    expect(r2PrefixCrumbs('/')).toEqual([{ label: '∅', prefix: '/' }])
  })

  it('strips only a leading prefix from names', () => {
    expect(r2RelativeName('docs/docs/a', 'docs/')).toBe('docs/a')
    expect(r2RelativeName('x/docs/a', 'docs/')).toBe('x/docs/a')
  })
})
