import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  decodeObject,
  encodeObject,
  maxR2ObjectBytes,
  parseCustomMetadata,
  previewText,
  publicR2ObjectUrl,
  r2ActiveMarkupType,
  r2PrefixCrumbs,
  r2PrefixFromRoute,
  r2PrefixLocation,
  r2ObjectViewerLocation,
  r2PreviewImageType,
  r2Previewable,
  r2RelativeName,
  r2SafeDownloadContentType,
  r2VerifiedInlineImageType,
  sniffR2PreviewImageType,
} from '../app/utils/r2Object'
import { en } from '~/locales/en'

const enMetadataMessages = {
  invalidJson: en['r2Objects.upload.errorMetadataJson'],
  notObject: en['r2Objects.upload.errorMetadataObject'],
  valueNotString: (key: string) => en['r2Objects.upload.errorMetadataValue'].replace('{key}', key),
}
const parseMetadata = (input: string) => parseCustomMetadata(input, enMetadataMessages)

describe('R2 object transfer', () => {
  it('preserves an empty file and all byte values across chunk boundaries', async () => {
    expect(
      decodeObject(await encodeObject(new Blob(), en['r2Objects.upload.errorFileTooLarge']))
    ).toHaveLength(0)
    const input = Uint8Array.from({ length: 65539 }, (_, index) => index % 256)
    const result = decodeObject(
      await encodeObject(new Blob([input]), en['r2Objects.upload.errorFileTooLarge'])
    )
    expect(Buffer.from(result).equals(Buffer.from(input))).toBe(true)
  })

  it('rejects files over the management channel limit', async () => {
    await expect(
      encodeObject(
        new Blob([new Uint8Array(maxR2ObjectBytes + 1)]),
        en['r2Objects.upload.errorFileTooLarge']
      )
    ).rejects.toThrow('4 MiB')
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

describe('R2 inline preview image allowlist', () => {
  const ascii = (s: string) => Uint8Array.from([...s].map((c) => c.charCodeAt(0)))
  const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
  const jpegBytes = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])
  const gifBytes = Uint8Array.from([...ascii('GIF89a'), 1, 2, 3])
  const webpBytes = Uint8Array.from([...ascii('RIFF'), 4, 0, 0, 0, ...ascii('WEBP'), 1])
  // The reported attack payload, as inert bytes: an SVG document carrying a
  // script, stored with an attacker-chosen content type.
  const svgBytes = new TextEncoder().encode(
    '<svg xmlns="http://www.w3.org/2000/svg"><script>owned()</script></svg>'
  )

  it('allows only the fixed raster types, normalizing case, parameters and the jpg alias', () => {
    expect(r2PreviewImageType('image/png')).toBe('image/png')
    expect(r2PreviewImageType('IMAGE/PNG; charset=binary')).toBe('image/png')
    expect(r2PreviewImageType(' image/jpeg ')).toBe('image/jpeg')
    expect(r2PreviewImageType('image/jpg')).toBe('image/jpeg')
    expect(r2PreviewImageType('image/gif')).toBe('image/gif')
    expect(r2PreviewImageType('image/webp')).toBe('image/webp')
    expect(r2PreviewImageType('image/svg+xml')).toBeNull()
    expect(r2PreviewImageType('image/avif')).toBeNull()
    expect(r2PreviewImageType('image/bmp')).toBeNull()
    expect(r2PreviewImageType('text/html')).toBeNull()
    expect(r2PreviewImageType('image/pngx')).toBeNull()
    expect(r2PreviewImageType(undefined)).toBeNull()
  })

  it('sniffs raster magic bytes and refuses truncated or non-image bodies', () => {
    expect(sniffR2PreviewImageType(pngBytes)).toBe('image/png')
    expect(sniffR2PreviewImageType(jpegBytes)).toBe('image/jpeg')
    expect(sniffR2PreviewImageType(gifBytes)).toBe('image/gif')
    expect(sniffR2PreviewImageType(webpBytes)).toBe('image/webp')
    expect(sniffR2PreviewImageType(svgBytes)).toBeNull()
    expect(sniffR2PreviewImageType(Uint8Array.from([0x89, 0x50]))).toBeNull()
    expect(sniffR2PreviewImageType(new Uint8Array())).toBeNull()
  })

  it('requires the declared type and the sniffed bytes to agree', () => {
    // The reported path: script-bearing SVG bytes must never yield a
    // preview type, whether declared honestly or mislabelled as a raster.
    expect(r2VerifiedInlineImageType('image/svg+xml', svgBytes)).toBeNull()
    expect(r2VerifiedInlineImageType('image/png', svgBytes)).toBeNull()
    expect(r2VerifiedInlineImageType('text/html', svgBytes)).toBeNull()
    expect(r2VerifiedInlineImageType('application/octet-stream', pngBytes)).toBeNull()
    expect(r2VerifiedInlineImageType('image/jpeg', pngBytes)).toBeNull()
    expect(r2VerifiedInlineImageType('image/png', pngBytes)).toBe('image/png')
    expect(r2VerifiedInlineImageType('IMAGE/PNG; x=y', pngBytes)).toBe('image/png')
    expect(r2VerifiedInlineImageType('image/jpg', jpegBytes)).toBe('image/jpeg')
    expect(r2VerifiedInlineImageType('image/webp', webpBytes)).toBe('image/webp')
  })

  it('flags SVG/HTML as active markup and keeps it out of inline preview', () => {
    expect(r2ActiveMarkupType('image/svg+xml')).toBe(true)
    expect(r2ActiveMarkupType('IMAGE/SVG+XML; charset=utf-8')).toBe(true)
    expect(r2ActiveMarkupType('text/html')).toBe(true)
    expect(r2ActiveMarkupType('application/xhtml+xml')).toBe(true)
    expect(r2ActiveMarkupType('image/png')).toBe(false)
    expect(r2ActiveMarkupType('text/plain')).toBe(false)
    expect(r2Previewable('image/svg+xml', 10)).toBe(false)
    expect(r2Previewable('text/html', 10)).toBe(false)
    expect(r2Previewable('image/png', 5 * 1024 * 1024)).toBe(true)
    expect(r2Previewable('text/plain', 5 * 1024 * 1024)).toBe(true)
    expect(r2Previewable('application/json', undefined)).toBe(true)
    expect(r2Previewable('application/octet-stream', 10)).toBe(true)
    expect(r2Previewable('application/octet-stream', 65 * 1024)).toBe(false)
  })

  it('types every download blob as octet-stream, never the stored content type', () => {
    expect(r2SafeDownloadContentType).toBe('application/octet-stream')
  })
})

describe('R2 object viewer blob wiring', () => {
  const src = readFileSync(
    join(process.cwd(), 'app/pages/r2/[bucket]/objects/[[...path]].vue'),
    'utf8'
  )

  it('creates preview blob URLs only for verified raster images', () => {
    expect(src).not.toContain("type.startsWith('image/')")
    expect(src).toContain('r2VerifiedInlineImageType(rowType(meta), bytes)')
    expect(src).toContain('inlineImageType ?? r2SafeDownloadContentType')
    // Exactly two blob URLs leave the page: the verified-raster preview
    // above, and the octet-stream download in saveBlob. A third call site
    // must be reviewed against the same rule before it is added.
    expect(src.match(/URL\.createObjectURL/g)).toHaveLength(2)
  })

  it('never types a download blob with the stored content type', () => {
    expect(src).not.toContain('type: rowType(')
    expect(src).toContain(
      'URL.createObjectURL(new Blob([blob], { type: r2SafeDownloadContentType }))'
    )
  })
})

describe('R2 custom metadata validation', () => {
  it('accepts empty input and flat string maps', () => {
    expect(parseMetadata('  ')).toEqual({ ok: true, value: undefined })
    expect(parseMetadata('{"owner":"e2e"}')).toEqual({ ok: true, value: { owner: 'e2e' } })
  })

  it('rejects invalid JSON, non-objects and non-string values', () => {
    expect(parseMetadata('{owner}').ok).toBe(false)
    expect(parseMetadata('[]').ok).toBe(false)
    expect(parseMetadata('"x"').ok).toBe(false)
    const r = parseMetadata('{"n": 1}')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('"n"')
  })

  it('uses caller-supplied validation messages', () => {
    const messages = {
      invalidJson: 'localized invalid JSON',
      notObject: 'localized not object',
      valueNotString: (key: string) => `localized value ${key}`,
    }
    const invalid = parseCustomMetadata('{owner}', messages)
    expect(invalid).toEqual({ ok: false, error: messages.invalidJson })
    const value = parseCustomMetadata('{"n": 1}', messages)
    expect(value).toEqual({ ok: false, error: 'localized value n' })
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

  it('builds object viewer locations that keep the folder and key', () => {
    expect(r2ObjectViewerLocation('b', '', 'a.txt')).toEqual({
      path: '/r2/b/objects',
      query: { key: 'a.txt' },
    })
    expect(r2ObjectViewerLocation('b', 'docs/', 'docs/a.txt')).toEqual({
      path: '/r2/b/objects/docs',
      query: { key: 'docs/a.txt' },
    })
    expect(r2ObjectViewerLocation('b', 'a//b/', 'a//b/x.txt')).toEqual({
      path: '/r2/b/objects',
      query: { prefix: 'a//b/', key: 'a//b/x.txt' },
    })
  })

  it('strips only a leading prefix from names', () => {
    expect(r2RelativeName('docs/docs/a', 'docs/')).toBe('docs/a')
    expect(r2RelativeName('x/docs/a', 'docs/')).toBe('x/docs/a')
  })
})
