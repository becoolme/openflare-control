import { gzipSync } from 'node:zlib'
import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { ContainerUploadArchiveError, detectUploadedAppBuild } from './containerUploadDetection.js'

interface TarFile {
  name: string
  content?: string
  type?: string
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
  block.write(octal(content.byteLength, 12), 124, 'ascii')
  block.write(octal(0, 12), 136, 'ascii')
  block.write('        ', 148, 'ascii')
  block.write(file.type ?? '0', 156, 'ascii')
  block.write('ustar\0', 257, 'ascii')
  block.write('00', 263, 'ascii')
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
