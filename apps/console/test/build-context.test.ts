import { gunzipSync, zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import {
  BUILD_CONTEXT_MAX_ENTRIES,
  BUILD_CONTEXT_MAX_EXPANDED_BYTES,
  BuildContextTooLargeError,
  createDockerignoreMatcher,
  encodeBuildContextTar,
  packBuildContextArchive,
  packBuildContextEntries,
  packBuildContextFiles,
  packDroppedBuildContext,
  type BuildContextEntry,
} from '../app/utils/buildContext'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function file(path: string, content: string | Uint8Array, mode?: number): BuildContextEntry {
  return {
    path,
    kind: 'file',
    data: typeof content === 'string' ? encoder.encode(content) : content,
    mode: mode ?? null,
  }
}

function cString(bytes: Uint8Array): string {
  const end = bytes.indexOf(0)
  return decoder.decode(bytes.subarray(0, end < 0 ? bytes.byteLength : end))
}

function octal(bytes: Uint8Array): number {
  const text = cString(bytes).trim()
  return text ? Number.parseInt(text, 8) : 0
}

function parsePaxPath(data: Uint8Array): string | null {
  for (const line of decoder.decode(data).split('\n')) {
    const space = line.indexOf(' ')
    const record = space >= 0 ? line.slice(space + 1) : line
    if (record.startsWith('path=')) return record.slice('path='.length)
  }
  return null
}

function unpackedTar(
  gzip: Uint8Array
): { path: string; kind: string; data: string; mode: number }[] {
  const tar = gunzipSync(gzip)
  const entries: { path: string; kind: string; data: string; mode: number }[] = []
  let offset = 0
  let paxPath: string | null = null
  while (offset + 512 <= tar.byteLength) {
    const header = tar.subarray(offset, offset + 512)
    offset += 512
    if (header.every((byte) => byte === 0)) break
    const size = octal(header.subarray(124, 136))
    const mode = octal(header.subarray(100, 108))
    const type = String.fromCharCode(header[156] ?? 0)
    const body = tar.slice(offset, offset + size)
    offset += Math.ceil(size / 512) * 512
    if (type === 'x') {
      paxPath = parsePaxPath(body)
      continue
    }
    if (type !== '0' && type !== '5') continue
    entries.push({
      path: (paxPath ?? cString(header.subarray(0, 100))).replace(/\/+$/, ''),
      kind: type === '5' ? 'directory' : 'file',
      data: decoder.decode(body),
      mode,
    })
    paxPath = null
  }
  return entries
}

function paths(gzip: Uint8Array): string[] {
  return unpackedTar(gzip).map((entry) => entry.path)
}

describe('build context packer .dockerignore semantics', () => {
  it('applies root-anchored globs, double-star patterns and last-match negation', async () => {
    const packed = packBuildContextEntries([
      file(
        '.dockerignore',
        ['# comment', 'node_modules', '**/dist', '*.log', 'assets/**', '!assets/keep.txt'].join(
          '\n'
        )
      ),
      file('node_modules/pkg/index.js', 'dependency'),
      file('src/node_modules/local.js', 'nested node_modules is not matched by a root pattern'),
      file('dist/app.js', 'root dist'),
      file('src/dist/app.js', 'nested dist'),
      file('debug.log', 'root log'),
      file('logs/debug.log', 'nested log'),
      file('assets/drop.txt', 'drop'),
      file('assets/keep.txt', 'keep'),
      file('src/index.js', 'source'),
    ])

    expect(packed.dockerignoreApplied).toBe(true)
    expect(paths(packed.archive)).toEqual([
      '.dockerignore',
      'assets/keep.txt',
      'logs/debug.log',
      'src/index.js',
      'src/node_modules/local.js',
    ])
    expect(packed.excludedFiles.map((entry) => entry.path)).toEqual([
      'assets/drop.txt',
      'debug.log',
      'dist/app.js',
      'node_modules/pkg/index.js',
      'src/dist/app.js',
    ])
    expect(packed.files.map((entry) => entry.path)).toEqual(paths(packed.archive))
  })

  it('follows Docker per-pattern parent propagation for negated paths', () => {
    const packed = packBuildContextEntries([
      file('.dockerignore', 'foo\n!foo/bar.txt\n'),
      file('foo/bar.txt', 'bar'),
      file('foo/nested/baz.txt', 'baz'),
      file('root.txt', 'root'),
    ])
    expect(paths(packed.archive)).toEqual(['.dockerignore', 'foo/bar.txt', 'root.txt'])

    const matcher = createDockerignoreMatcher('**\n!util/docker/web\n')
    expect(matcher.ignores('util/docker/web')).toBe(false)
    expect(matcher.ignores('util/docker/web/foo')).toBe(false)
    const specific = createDockerignoreMatcher('**\n!util/docker/web\nutil/docker/web/foo\n')
    expect(specific.ignores('util/docker/web/foo')).toBe(true)

    expect(createDockerignoreMatcher('/foo/bar/').ignores('foo/bar')).toBe(true)
    expect(createDockerignoreMatcher('a\\*b').ignores('a*b')).toBe(true)
    expect(createDockerignoreMatcher('[!a]').ignores('!')).toBe(true)
    expect(createDockerignoreMatcher('[!a]').ignores('b')).toBe(false)
  })

  it('matches wildcard-heavy patterns against long paths without backtracking', () => {
    // An attacker-controlled archive must not freeze the operator's tab: as
    // backtracking regexes, many `**` groups cost exponential time and many
    // `*` runs a high power of the path length on a non-matching path.
    const doubleStars = createDockerignoreMatcher(
      Array.from({ length: 12 }, (_, index) => `**/x${index}`).join('/')
    )
    const stars = createDockerignoreMatcher(`${'*a'.repeat(40)}*b`)
    const longPath = Array.from({ length: 200 }, () => 'x1').join('/')
    const longSegment = 'a'.repeat(4000)
    const started = performance.now()
    expect(doubleStars.ignores(longPath)).toBe(false)
    expect(stars.ignores(longSegment)).toBe(false)
    expect(stars.ignores(`${longSegment}b`)).toBe(true)
    expect(stars.ignores(`${longSegment}/b`)).toBe(false)
    expect(performance.now() - started).toBeLessThan(2000)
    // More than two `**` segments are legitimate and keep Docker semantics.
    const nested = createDockerignoreMatcher('**/a/**/b/**\n')
    expect(nested.ignores('x/a/y/z/b/c')).toBe(true)
    expect(nested.ignores('a/b/c')).toBe(true)
    expect(nested.ignores('x/a/y/c')).toBe(false)
  })

  it('rejects dockerignore input beyond the size safety bounds', () => {
    expect(() =>
      createDockerignoreMatcher(`${'a'.repeat(600)}
`)
    ).toThrowError(/safety bound/)
    expect(() => createDockerignoreMatcher('x\n'.repeat(600))).toThrowError(/rules/)
    expect(() => createDockerignoreMatcher('x\n'.repeat(40 * 1024))).toThrowError(/byte/)
    expect(() => createDockerignoreMatcher('a[b\n')).toThrowError(/character class/)
  })

  it('keeps Dockerfile and .dockerignore available to the builder even when ignored', () => {
    const packed = packBuildContextEntries([
      file('.dockerignore', '*\n'),
      file('Dockerfile', 'FROM scratch\n'),
      file('src/index.js', 'source'),
    ])
    expect(paths(packed.archive)).toEqual(['.dockerignore', 'Dockerfile'])
  })
})

describe('secret-file detection', () => {
  const secretInputs = () => [
    file('.env', 'TOKEN=root'),
    file('config/.env.production', 'TOKEN=prod'),
    file('.env.example', 'TOKEN='),
    file('keys/id_rsa', 'not really a key'),
    file('keys/tls.pem', 'certificate-shaped'),
    file(
      'keys/content.txt',
      '-----BEGIN OPENSSH PRIVATE KEY-----\nsecret\n-----END OPENSSH PRIVATE KEY-----'
    ),
    file('src/index.js', 'source'),
  ]

  it('flags obvious secret files and excludes them by default', () => {
    const packed = packBuildContextEntries(secretInputs())
    expect(packed.secretFiles).toEqual([
      { path: '.env', kind: 'env-file', evidence: 'name' },
      { path: '.env.example', kind: 'env-file', evidence: 'name' },
      { path: 'config/.env.production', kind: 'env-file', evidence: 'name' },
      { path: 'keys/content.txt', kind: 'private-key', evidence: 'content' },
      { path: 'keys/id_rsa', kind: 'private-key', evidence: 'name' },
      { path: 'keys/tls.pem', kind: 'private-key', evidence: 'name' },
    ])
    expect(paths(packed.archive)).toEqual(['src/index.js'])
    expect(packed.excludedFiles.every((entry) => entry.reason === 'secret')).toBe(true)
    expect(packed.sourceFileCount).toBe(7)
    expect(packed.fileCount).toBe(1)
  })

  it('can include a flagged secret only when the caller explicitly opts in', () => {
    const packed = packBuildContextEntries(secretInputs(), { excludeSecrets: false })
    expect(paths(packed.archive)).toContain('.env')
    expect(paths(packed.archive)).toContain('keys/id_rsa')
    expect(packed.secretFiles.length).toBe(6)
    expect(packed.excludedFiles).toEqual([])
  })
})

describe('packing limits and determinism', () => {
  it('refuses a compressed archive over the upload cap before upload', async () => {
    const input = [file('src/index.js', 'export default 1'), file('package.json', '{}')]
    const packed = packBuildContextEntries(input)
    await expect(
      Promise.resolve().then(() =>
        packBuildContextEntries(input, { maxUploadBytes: packed.packedBytes - 1 })
      )
    ).rejects.toMatchObject({
      name: 'BuildContextTooLargeError',
      code: 'BUILD_CONTEXT_TOO_LARGE',
      maxBytes: packed.packedBytes - 1,
    })
    await expect(
      Promise.resolve().then(() =>
        packBuildContextEntries(input, { maxUploadBytes: packed.packedBytes })
      )
    ).resolves.toMatchObject({ packedBytes: packed.packedBytes })
  })

  it('produces deterministic gzip bytes for the same input', () => {
    const input = [file('b.txt', 'b'), file('a.txt', 'a')]
    const first = packBuildContextEntries(input)
    const second = packBuildContextEntries([...input].reverse())
    expect(first.archive).toEqual(second.archive)
    expect(first.packedBytes).toBe(first.archive.byteLength)
    expect(first.fileCount).toBe(2)
  })

  it('exposes the typed too-large error class', () => {
    try {
      packBuildContextEntries([file('a.txt', 'a')], { maxUploadBytes: 1 })
      expect.unreachable('packing should fail')
    } catch (error) {
      expect(error).toBeInstanceOf(BuildContextTooLargeError)
    }
  })
})

describe('archive inputs', () => {
  it('unpacks a zip, applies dockerignore and repacks a gzip tar', async () => {
    const zip = zipSync({
      '.dockerignore': encoder.encode('node_modules\n'),
      Dockerfile: encoder.encode('FROM scratch\n'),
      'node_modules/pkg/index.js': encoder.encode('dependency'),
      'src/index.js': encoder.encode('source'),
    })
    const packed = await packBuildContextArchive({ name: 'context.zip', data: zip })
    expect(paths(packed.archive)).toEqual(['.dockerignore', 'Dockerfile', 'src/index.js'])
    expect(packed.fileCount).toBe(3)
  })

  it('preserves executable modes and long paths when repacking a tar.gz', async () => {
    const longPath = `very/${'long/'.repeat(24)}script.sh`
    const original = encodeBuildContextTar([
      file(longPath, '#!/bin/sh\nexit 0\n', 0o755),
      file('README.md', 'readme'),
    ])
    const compressed = (await import('fflate')).gzipSync(original, { mtime: 0 })
    const packed = await packBuildContextArchive({ name: 'context.tar.gz', data: compressed })
    const entries = unpackedTar(packed.archive)
    const script = entries.find((entry) => entry.path === longPath)
    expect(script).toBeTruthy()
    expect(script?.mode).toBe(0o755)
    expect(script?.data).toBe('#!/bin/sh\nexit 0\n')
  })

  it('rejects archive paths that escape the context root', async () => {
    const zip = zipSync({ '../escape.txt': encoder.encode('escape') })
    await expect(packBuildContextArchive({ name: 'bad.zip', data: zip })).rejects.toMatchObject({
      code: 'BUILD_CONTEXT_PATH_INVALID',
    })
  })
})

describe('dropped browser inputs', () => {
  function dropFile(path: string, content: string) {
    return {
      name: path.slice(path.lastIndexOf('/') + 1),
      path,
      data: encoder.encode(content),
    }
  }

  function itemForEntry(entry: unknown) {
    return { kind: 'file', webkitGetAsEntry: () => entry }
  }

  function fileEntry(name: string, content: string) {
    return {
      isFile: true,
      isDirectory: false,
      name,
      file: (success: (value: unknown) => void) => success(dropFile(name, content)),
    }
  }

  function directoryEntry(name: string, children: unknown[]) {
    return {
      isFile: false,
      isDirectory: true,
      name,
      createReader: () => {
        let emitted = false
        return {
          readEntries: (success: (entries: unknown[]) => void) => {
            if (emitted) success([])
            else {
              emitted = true
              success(children)
            }
          },
        }
      },
    }
  }

  it('packs a dropped folder with its root directory stripped', async () => {
    const root = directoryEntry('app', [
      fileEntry('Dockerfile', 'FROM scratch\n'),
      directoryEntry('src', [fileEntry('index.js', 'source')]),
      directoryEntry('empty', []),
    ])
    const packed = await packDroppedBuildContext([itemForEntry(root) as never])
    expect(unpackedTar(packed.archive).map((entry) => `${entry.kind}:${entry.path}`)).toEqual([
      'file:Dockerfile',
      'directory:empty',
      'directory:src',
      'file:src/index.js',
    ])
  })

  it('treats a single dropped zip file as an archive input', async () => {
    const zip = zipSync({ 'src/index.js': encoder.encode('source') })
    const packed = await packDroppedBuildContext([
      {
        kind: 'file',
        getAsFile: () => ({ name: 'context.zip', data: zip }),
      } as never,
    ])
    expect(paths(packed.archive)).toEqual(['src/index.js'])
  })

  it('prefers the item file over a file entry that cannot be read', async () => {
    // WebKit returns a FileSystemFileEntry for a synthesized drop, but its
    // file() callback rejects with NotFoundError. The item's own File is valid.
    const packed = await packDroppedBuildContext([
      {
        kind: 'file',
        getAsFile: () => ({
          name: 'Dockerfile',
          webkitRelativePath: '',
          data: encoder.encode('FROM scratch\n'),
        }),
        webkitGetAsEntry: () => ({
          isFile: true,
          isDirectory: false,
          name: 'Dockerfile',
          file: (_success: (value: unknown) => void, error?: (error: unknown) => void) =>
            error?.(new Error('NotFoundError: Path does not exist')),
        }),
      } as never,
    ])
    expect(paths(packed.archive)).toEqual(['Dockerfile'])
  })

  it('falls back to the file name when webkitRelativePath is empty', async () => {
    // Chromium's DataTransferItem has no entry for a synthesized drop and a
    // plain File reports `webkitRelativePath` as ''. The name is the path.
    const packed = await packDroppedBuildContext([
      {
        kind: 'file',
        getAsFile: () => ({
          name: 'Dockerfile',
          webkitRelativePath: '',
          data: encoder.encode('FROM scratch\n'),
        }),
      } as never,
      {
        kind: 'file',
        getAsFile: () => ({
          name: 'index.js',
          webkitRelativePath: '',
          data: encoder.encode('source'),
        }),
      } as never,
    ])
    expect(paths(packed.archive)).toEqual(['Dockerfile', 'index.js'])
  })

  function unreadableFileEntry(name: string, size = 1) {
    return {
      isFile: true,
      isDirectory: false,
      name,
      file: (success: (value: unknown) => void) =>
        success({
          name,
          size,
          arrayBuffer: () => Promise.reject(new Error(`${name} must not be read`)),
        }),
    }
  }

  it('does not walk or read directories ignored by .dockerignore', async () => {
    let listed = false
    const nodeModules = {
      isFile: false,
      isDirectory: true,
      name: 'node_modules',
      createReader: () => {
        listed = true
        throw new Error('ignored directory must not be listed')
      },
    }
    const root = directoryEntry('app', [
      fileEntry('.dockerignore', 'node_modules\n'),
      fileEntry('Dockerfile', 'FROM scratch\n'),
      nodeModules,
    ])
    const packed = await packDroppedBuildContext([itemForEntry(root) as never])
    expect(listed).toBe(false)
    expect(paths(packed.archive)).toEqual(['.dockerignore', 'Dockerfile'])
  })

  it('does not read ignored files when a negation rule prevents pruning', async () => {
    const root = directoryEntry('app', [
      fileEntry('.dockerignore', 'build\n!build/keep.txt\n'),
      fileEntry('Dockerfile', 'FROM scratch\n'),
      directoryEntry('build', [unreadableFileEntry('huge.bin'), fileEntry('keep.txt', 'kept')]),
    ])
    const packed = await packDroppedBuildContext([itemForEntry(root) as never])
    expect(paths(packed.archive)).toEqual(['.dockerignore', 'Dockerfile', 'build/keep.txt'])
    expect(packed.excludedFiles).toContainEqual({ path: 'build/huge.bin', reason: 'dockerignore' })
  })

  it('rejects an oversized folder from file sizes before reading any bytes', async () => {
    const root = directoryEntry('app', [
      unreadableFileEntry('a.bin', BUILD_CONTEXT_MAX_EXPANDED_BYTES),
      unreadableFileEntry('b.bin', 1),
    ])
    await expect(packDroppedBuildContext([itemForEntry(root) as never])).rejects.toBeInstanceOf(
      BuildContextTooLargeError
    )
  })
})

describe('build context entry limit', () => {
  it('matches the plane upload detector cap on packed entries', async () => {
    const many = Array.from({ length: BUILD_CONTEXT_MAX_ENTRIES + 1 }, (_, i) => ({
      path: `f/${i}.txt`,
      data: new Uint8Array(0),
    }))
    await expect(packBuildContextFiles(many)).rejects.toMatchObject({
      code: 'BUILD_CONTEXT_ENTRY_LIMIT',
    })
  })

  it('allows ignored inputs beyond the packed entry cap', async () => {
    const many = Array.from({ length: BUILD_CONTEXT_MAX_ENTRIES + 1 }, (_, i) => ({
      path: `node_modules/${i}.js`,
      data: new Uint8Array(0),
    }))
    const packed = await packBuildContextFiles([
      { path: '.dockerignore', data: encoder.encode('node_modules\n') },
      { path: 'Dockerfile', data: encoder.encode('FROM scratch\n') },
      ...many,
    ])
    expect(packed.fileCount).toBe(2)
  })
})
