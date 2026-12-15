import { gzipSync } from 'node:zlib'
import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import {
  ContainerUploadArchiveError,
  ContainerUploadDetectionAbortedError,
  detectUploadedAppBuild,
} from './containerUploadDetection.js'

interface TarFile {
  name: string
  content?: string | Buffer
  type?: string
  prefix?: string
  sizeOverride?: number
  mutateHeader?: (header: Buffer) => void
}

function octal(value: number, width: number): string {
  return value.toString(8).padStart(width - 1, '0') + '\0'
}

function header(file: TarFile): Buffer {
  const content = Buffer.from(file.content ?? '')
  const block = Buffer.alloc(512)
  block.write(file.name, 0, 100, 'utf8')
  block.write(octal(0o644, 8), 100, 'ascii')
  block.write(octal(0, 8), 108, 'ascii')
  block.write(octal(0, 8), 116, 'ascii')
  block.write(octal(file.sizeOverride ?? content.byteLength, 12), 124, 'ascii')
  block.write(octal(0, 12), 136, 'ascii')
  block.write('        ', 148, 'ascii')
  block.write(file.type ?? '0', 156, 'ascii')
  block.write('ustar\0', 257, 'ascii')
  block.write('00', 263, 'ascii')
  if (file.prefix) block.write(file.prefix, 345, 155, 'utf8')
  file.mutateHeader?.(block)
  block.fill(0x20, 148, 156)
  let sum = 0
  for (const byte of block) sum += byte
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
  return block
}

function tar(files: TarFile[]): Buffer {
  const blocks: Buffer[] = []
  for (const file of files) {
    const content = Buffer.from(file.content ?? '')
    blocks.push(header(file))
    if (content.length > 0) {
      const padded = Buffer.alloc(Math.ceil(content.length / 512) * 512)
      content.copy(padded)
      blocks.push(padded)
    }
  }
  blocks.push(Buffer.alloc(1024))
  return Buffer.concat(blocks)
}

function gzip(files: TarFile[]): Buffer {
  return gzipSync(tar(files))
}

function stream(body: Buffer): Readable {
  return Readable.from([body])
}

describe('uploaded app build detection', () => {
  it('detects a generated plan from root files and ignores nested manifests', async () => {
    const body = gzip([
      {
        name: 'package.json',
        content: JSON.stringify({
          scripts: { build: 'next build', start: 'next start' },
          dependencies: { next: '^15.0.0', react: '^19.0.0' },
        }),
      },
      { name: 'pnpm-lock.yaml', content: 'lockfileVersion: 9\n' },
      {
        name: 'next.config.js',
        content: 'module.exports = { output: "standalone" }\n',
      },
      { name: 'src/index.ts', content: 'export const value = 1\n' },
      {
        name: 'packages/app/package.json',
        content: JSON.stringify({ dependencies: { nuxt: '^3.0.0' } }),
      },
    ])

    const result = await detectUploadedAppBuild(stream(body))

    expect(result.dockerfilePresent).toBe(false)
    expect(result.portHint).toBe(3000)
    expect(result.portHintSource).toBe('detection')
    expect(result.plan.ok).toBe(true)
    if (!result.plan.ok) throw new Error('expected a plan')
    expect(result.plan.plan.strategy).toBe('generated')
    expect(result.plan.plan.detection?.framework).toBe('next')
    expect(result.plan.plan.detection?.packageManager).toBe('pnpm')
  })

  it('keeps a user Dockerfile and reports its EXPOSE port', async () => {
    const result = await detectUploadedAppBuild(
      stream(
        gzip([
          {
            name: 'Dockerfile',
            content: 'FROM node:22-alpine\nWORKDIR /app\nEXPOSE 4567\nCMD ["node", "index.js"]\n',
          },
          { name: 'index.js', content: 'console.log("ok")\n' },
        ])
      )
    )

    expect(result.plan.ok).toBe(true)
    if (!result.plan.ok) throw new Error('expected a plan')
    expect(result.plan.plan.strategy).toBe('dockerfile')
    expect(result.dockerfilePresent).toBe(true)
    expect(result.portHint).toBe(4567)
    expect(result.portHintSource).toBe('dockerfile')
  })

  it('accepts root files written with a leading ./', async () => {
    const result = await detectUploadedAppBuild(
      stream(
        gzip([
          {
            name: './package.json',
            content: JSON.stringify({ dependencies: { vite: '^6.0.0' } }),
          },
          { name: './index.html', content: '<div id="app"></div>\n' },
        ])
      )
    )

    expect(result.plan.ok).toBe(true)
    if (!result.plan.ok) throw new Error('expected a plan')
    expect(result.plan.plan.detection?.framework).toBe('vite-spa')
  })

  it('refuses data that is not a gzip-compressed tar', async () => {
    await expect(
      detectUploadedAppBuild(stream(gzipSync(Buffer.from('not a tar'))))
    ).rejects.toThrow(ContainerUploadArchiveError)
    await expect(detectUploadedAppBuild(stream(Buffer.from('not gzip')))).rejects.toThrow(
      ContainerUploadArchiveError
    )
  })

  it('refuses a tar entry whose header checksum does not match', async () => {
    const body = tar([{ name: 'package.json', content: '{}' }])
    body[0] = body[0]! ^ 0x01
    await expect(detectUploadedAppBuild(stream(gzipSync(body)))).rejects.toMatchObject({
      failure: 'invalid',
    })
  })

  it('refuses an archive that exceeds the decompressed byte cap', async () => {
    const body = gzip([{ name: 'big.bin', content: 'x'.repeat(4096) }])
    await expect(
      detectUploadedAppBuild(stream(body), { maxExpandedBytes: 1024 })
    ).rejects.toMatchObject({ failure: 'too-large' })
  })

  it('refuses an archive with more entries than the cap', async () => {
    const body = gzip([
      { name: 'package.json', content: '{}' },
      { name: 'src/a.ts', content: 'a' },
      { name: 'src/b.ts', content: 'b' },
    ])
    await expect(detectUploadedAppBuild(stream(body), { maxEntries: 2 })).rejects.toMatchObject({
      failure: 'too-large',
    })
  })
})

describe('tar parser edge cases', () => {
  function paxRecord(text: string, newline = true): Buffer {
    let length = text.length + 2
    for (;;) {
      const needed = String(length).length + 1 + text.length + 1
      if (needed === length) break
      length = needed
    }
    return Buffer.from(`${length} ${text}${newline ? '\n' : ''}`, 'utf8')
  }

  function pax(records: string[]): Buffer {
    return Buffer.concat(records.map((record) => paxRecord(record)))
  }

  it('applies PAX path and size records to the following entry', async () => {
    const manifest = JSON.stringify({ dependencies: { vite: '^6.0.0' } })
    const result = await detectUploadedAppBuild(
      stream(
        gzip([
          {
            name: 'PaxHeaders/package',
            type: 'x',
            content: pax(['path=package.json', `size=${Buffer.byteLength(manifest)}`]),
          },
          { name: 'generated-name', content: manifest },
          { name: 'index.html', content: '<div id="app"></div>\n' },
        ])
      )
    )

    expect(result.plan.ok).toBe(true)
    if (!result.plan.ok) throw new Error('expected a plan')
    expect(result.plan.plan.detection?.framework).toBe('vite-spa')
  })

  it('accepts GNU long names, global PAX data and non-file listing entries', async () => {
    const manifest = JSON.stringify({ dependencies: { vite: '^6.0.0' } })
    const result = await detectUploadedAppBuild(
      stream(
        gzip([
          { name: 'global', type: 'g', content: pax(['comment=fixture']) },
          { name: 'link-target', type: 'K', content: 'target\0' },
          { name: 'long-name', type: 'L', content: 'package.json\0' },
          { name: 'short', content: manifest },
          { name: 'docs/README.md', type: '5' },
          { name: 'README.md', type: '2' },
          { name: 'index.html', type: ' ', content: '<div id="app"></div>\n' },
        ])
      )
    )

    expect(result.plan.ok).toBe(true)
    if (!result.plan.ok) throw new Error('expected a plan')
    expect(result.plan.plan.detection?.framework).toBe('vite-spa')
  })

  it('accepts base-256 tar sizes and archives without a zero-block terminator', async () => {
    const manifest = JSON.stringify({ dependencies: { vite: '^6.0.0' } })
    const size = Buffer.byteLength(manifest)
    const body = tar([
      {
        name: 'package.json',
        content: JSON.stringify({ dependencies: { vite: '^6.0.0' } }),
        mutateHeader: (block) => {
          const field = Buffer.alloc(12)
          field[0] = 0x80
          field[11] = size
          field.copy(block, 124)
        },
      },
      { name: 'index.html', content: '<div id="app"></div>\n' },
    ]).subarray(0, -1024)

    const result = await detectUploadedAppBuild(stream(gzipSync(body)))
    expect(result.dockerfilePresent).toBe(false)
    expect(result.plan.ok).toBe(true)
  })

  it('uses ustar prefixes for listing while keeping nested files out of the root detector input', async () => {
    const result = await detectUploadedAppBuild(
      stream(
        gzip([
          {
            name: 'package.json',
            content: JSON.stringify({ dependencies: { vite: '^6.0.0' } }),
          },
          { name: 'index.html', content: '<div id="app"></div>\n' },
          { name: 'package.json', prefix: 'nested', content: '{}' },
        ])
      )
    )
    expect(result.plan.ok).toBe(true)
  })

  it('caps captured file bytes and still skips the remainder of the entry', async () => {
    const result = await detectUploadedAppBuild(
      stream(
        gzip([
          {
            name: 'Dockerfile',
            content: `FROM node:22-alpine\n${'# padding\n'.repeat(100)}EXPOSE 4567\n`,
          },
        ])
      ),
      { maxReadBytes: 64 }
    )
    expect(result.dockerfilePresent).toBe(true)
    expect(result.portHint).toBeNull()
  })

  it('skips unsafe or unusable entry names without extraction', async () => {
    const result = await detectUploadedAppBuild(
      stream(
        gzip([
          { name: '/absolute/package.json', content: '{}' },
          { name: 'C:/package.json', content: '{}' },
          { name: `${'x'.repeat(300)}/package.json`, content: '{}' },
          {
            name: 'package.json',
            content: JSON.stringify({ dependencies: { vite: '^6.0.0' } }),
          },
          { name: 'index.html', content: '<div id="app"></div>\n' },
        ])
      )
    )
    expect(result.plan.ok).toBe(true)
  })

  it('rejects malformed PAX records with precise archive failures', async () => {
    const malformed: Array<[string, Buffer, ContainerUploadArchiveError['failure']]> = [
      ['missing separator', Buffer.from('abc'), 'invalid'],
      ['non-numeric length', Buffer.from('x path=x\n'), 'invalid'],
      ['too-small length', Buffer.from('1 x\n'), 'invalid'],
      ['out-of-bounds length', Buffer.from('99 path=x\n'), 'invalid'],
      ['unterminated record', paxRecord('path=x', false), 'invalid'],
      ['missing key', paxRecord('=x'), 'invalid'],
      ['invalid size', paxRecord('size=abc'), 'invalid'],
      ['unsafe size', paxRecord(`size=${Number.MAX_SAFE_INTEGER + 1}`), 'too-large'],
    ]
    for (const [label, content, failure] of malformed) {
      await expect(
        detectUploadedAppBuild(stream(gzip([{ name: 'PaxHeaders/x', type: 'x', content }]))),
        label
      ).rejects.toMatchObject({ failure })
    }
  })

  it('rejects oversized extended entries and unsupported sparse entries', async () => {
    for (const [type, sizeOverride, failure] of [
      ['x', 64 * 1024 + 1, 'too-large'],
      ['g', 64 * 1024 + 1, 'too-large'],
      ['L', 4097, 'too-large'],
      ['S', 0, 'invalid'],
    ] as const) {
      await expect(
        detectUploadedAppBuild(stream(gzip([{ name: 'entry', type, sizeOverride, content: '' }])))
      ).rejects.toMatchObject({ failure })
    }
  })

  it('rejects truncated headers, entry data and unapplied extended headers', async () => {
    const complete = tar([{ name: 'package.json', content: '{"scripts":{"build":"echo ok"}}' }])
    const withoutTerminator = complete.subarray(0, -1024)
    await expect(
      detectUploadedAppBuild(stream(gzipSync(withoutTerminator.subarray(0, 600))))
    ).rejects.toMatchObject({ failure: 'invalid' })
    await expect(
      detectUploadedAppBuild(stream(gzipSync(withoutTerminator.subarray(0, 520))))
    ).rejects.toMatchObject({ failure: 'invalid' })

    const danglingPax = gzip([
      { name: 'PaxHeaders/x', type: 'x', content: pax(['path=package.json']) },
    ])
    await expect(detectUploadedAppBuild(stream(danglingPax))).rejects.toMatchObject({
      failure: 'invalid',
    })
  })

  it('rejects invalid numeric fields and logical entries above the byte cap', async () => {
    await expect(
      detectUploadedAppBuild(
        stream(
          gzip([
            {
              name: 'package.json',
              content: '{}',
              mutateHeader: (block) => {
                block.write('12x45\0\0\0\0\0\0\0', 124, 'ascii')
              },
            },
          ])
        )
      )
    ).rejects.toMatchObject({ failure: 'invalid' })

    await expect(
      detectUploadedAppBuild(
        stream(gzip([{ name: 'large.bin', sizeOverride: 2048, content: '' }])),
        { maxExpandedBytes: 1024 }
      )
    ).rejects.toMatchObject({ failure: 'too-large' })
  })

  it('propagates the original source read error', async () => {
    const source = new Readable({
      read() {
        this.destroy(new Error('upload stream failed'))
      },
    })
    await expect(detectUploadedAppBuild(source)).rejects.toThrow('upload stream failed')
  })

  it('cancels promptly when the caller signal aborts mid-stream', async () => {
    // A source that never emits: without the abort wiring the pending read
    // would wait forever (and a real highly-compressible upload would keep
    // inflating to the decompressed cap instead).
    const source = new Readable({
      read() {
        // Intentionally stall: the abort must destroy the stream.
      },
    })
    const controller = new AbortController()
    const started = Date.now()
    const detection = detectUploadedAppBuild(source, { signal: controller.signal })
    const rejection = expect(detection).rejects.toBeInstanceOf(ContainerUploadDetectionAbortedError)
    setTimeout(() => controller.abort(), 20)
    await rejection
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(source.destroyed).toBe(true)
  })

  it('cancels when the signal aborts after the first bytes of a compressible archive', async () => {
    // One real entry whose entry data expands far beyond its compressed
    // size, delivered slowly: aborting must win over finishing the entry.
    let releaseSecondRead: (() => void) | undefined
    const secondRead = new Promise<void>((resolve) => {
      releaseSecondRead = resolve
    })
    const body = gzip([{ name: 'zeros.bin', content: Buffer.alloc(1024 * 1024) }])
    const source = Readable.from(
      (async function* () {
        yield body.subarray(0, 64)
        await secondRead
        yield body.subarray(64)
      })()
    )
    const controller = new AbortController()
    const detection = detectUploadedAppBuild(source, { signal: controller.signal })
    const rejection = expect(detection).rejects.toBeInstanceOf(ContainerUploadDetectionAbortedError)
    await new Promise((resolve) => setTimeout(resolve, 50))
    controller.abort()
    await rejection
    expect(source.destroyed).toBe(true)
    releaseSecondRead?.()
  })

  it('rejects before reading when the signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const source = stream(gzip([{ name: 'package.json', content: '{}' }]))
    await expect(
      detectUploadedAppBuild(source, { signal: controller.signal })
    ).rejects.toBeInstanceOf(ContainerUploadDetectionAbortedError)
    expect(source.destroyed).toBe(true)
  })

  it('returns the identical result when the signal never aborts', async () => {
    const body = gzip([
      {
        name: 'package.json',
        content: JSON.stringify({ dependencies: { vite: '^6.0.0' } }),
      },
      { name: 'index.html', content: '<div id="app"></div>\n' },
    ])
    const controller = new AbortController()
    const withSignal = await detectUploadedAppBuild(stream(body), { signal: controller.signal })
    const withoutSignal = await detectUploadedAppBuild(stream(body))
    expect(withSignal).toEqual(withoutSignal)
    expect(withSignal.plan.ok).toBe(true)
  })
})
