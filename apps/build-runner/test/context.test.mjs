import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readlink, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RunnerError } from 'openflare-runner-core'
import { BuildContextExtractor, extractBuildContext } from '../lib/context.mjs'
import { buildClaim, BUILD_ID, RUNNER_ID } from './helpers.mjs'
import { gzipContext, paxRecord, tar, tarEntry } from './tarFixtures.mjs'

/** @param {Buffer} data @returns {AsyncIterable<Uint8Array>} */
function source(data) {
  return (async function* () {
    yield data
  })()
}

/** @returns {AsyncIterable<Uint8Array>} an async source that ends without any chunks */
function emptySource() {
  return /** @type {AsyncIterable<Uint8Array>} */ ({
    [Symbol.asyncIterator]: () => ({
      next: async () => ({ done: true, value: undefined }),
    }),
  })
}

/** @param {Buffer} data */
function sha256(data) {
  return createHash('sha256').update(data).digest('hex')
}

/**
 * @param {string} destination
 * @param {Buffer} data
 * @param {Partial<import('../lib/context.mjs').ContextLimits>} [limits]
 */
async function extract(destination, data, limits) {
  return extractBuildContext({
    source: source(data),
    destination,
    expectedSha256: sha256(data),
    expectedBytes: data.byteLength,
    limits,
  })
}

/** @param {(destination: string) => Promise<void>} body */
async function withDestination(body) {
  const root = await mkdtemp(join(tmpdir(), 'build-context-'))
  const destination = join(root, 'context')
  try {
    await body(destination)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

/** @param {unknown} error @param {string} code */
function isRunnerError(error, code) {
  return error instanceof RunnerError && error.code === code
}

test('extracts regular files, directories and safe symlinks with fixed modes', async () => {
  await withDestination(async (destination) => {
    const dockerfile = Buffer.from('FROM scratch\n')
    const script = Buffer.from('#!/bin/sh\n')
    const archive = gzipContext(
      tar([
        tarEntry({ name: 'app/', type: '5', mode: 0o777 }),
        tarEntry({ name: 'app/Dockerfile' }, dockerfile),
        tarEntry({ name: 'app/run.sh', mode: 0o4755 }, script),
        tarEntry({ name: 'app/link', type: '2', mode: 0o777, linkname: 'Dockerfile' }),
      ])
    )

    const result = await extract(destination, archive)

    assert.equal(result.entries, 4)
    assert.equal(result.extractedBytes, dockerfile.byteLength + script.byteLength)
    assert.equal(result.bytes, archive.byteLength)
    assert.equal(result.sha256, sha256(archive))
    assert.equal(await readFile(join(destination, 'app/Dockerfile'), 'utf8'), 'FROM scratch\n')
    assert.equal(await readFile(join(destination, 'app/run.sh'), 'utf8'), '#!/bin/sh\n')
    assert.equal((await stat(join(destination, 'app'))).mode & 0o7777, 0o755)
    assert.equal((await stat(join(destination, 'app/Dockerfile'))).mode & 0o7777, 0o644)
    // setuid is stripped from the archived mode.
    assert.equal((await stat(join(destination, 'app/run.sh'))).mode & 0o7777, 0o755)
    assert.equal(await readlink(join(destination, 'app/link')), 'Dockerfile')
  })
})

test('honours pax long paths used by the pipeline packer', async () => {
  await withDestination(async (destination) => {
    const longName = `${'a'.repeat(150)}.txt`
    const data = Buffer.from('long path\n')
    const pax = paxRecord('path', longName)
    const archive = gzipContext(
      tar([
        tarEntry({ name: 'PaxHeaders/0', type: 'x' }, pax),
        tarEntry({ name: 'placeholder' }, data),
      ])
    )

    const result = await extract(destination, archive)

    assert.equal(result.entries, 1)
    assert.equal(result.extractedBytes, data.byteLength)
    assert.equal(await readFile(join(destination, longName), 'utf8'), 'long path\n')
  })
})

/** @type {[string, Buffer][]} */
const maliciousArchives = [
  ['traversal', tar([tarEntry({ name: '../escape.txt' }, Buffer.from('x'))])],
  ['absolute path', tar([tarEntry({ name: '/etc/passwd' }, Buffer.from('x'))])],
  ['symlink escape', tar([tarEntry({ name: 'link', type: '2', linkname: '../../outside' })])],
  ['absolute symlink', tar([tarEntry({ name: 'link', type: '2', linkname: '/etc/passwd' })])],
  ['device node', tar([tarEntry({ name: 'dev', type: '3' })])],
  ['block device', tar([tarEntry({ name: 'dev', type: '4' })])],
  ['fifo', tar([tarEntry({ name: 'pipe', type: '6' })])],
  ['hard link', tar([tarEntry({ name: 'copy', type: '1', linkname: 'original' })])],
  [
    'write through a symlink',
    tar([
      tarEntry({ name: 'dir', type: '2', linkname: 'safe' }),
      tarEntry({ name: 'dir/file' }, Buffer.from('x')),
    ]),
  ],
  [
    'chained symlink escape',
    tar([
      tarEntry({ name: 'a', type: '5' }),
      tarEntry({ name: 'a/b', type: '2', linkname: '..' }),
      tarEntry({ name: 'c', type: '2', linkname: 'a/b/..' }),
    ]),
  ],
  [
    'symlink escape through a later symlink',
    tar([
      tarEntry({ name: 'c', type: '2', linkname: 'a/b/..' }),
      tarEntry({ name: 'a', type: '5' }),
      tarEntry({ name: 'a/b', type: '2', linkname: '..' }),
    ]),
  ],
  [
    'symlink loop',
    tar([
      tarEntry({ name: 'x', type: '2', linkname: 'y' }),
      tarEntry({ name: 'y', type: '2', linkname: 'x' }),
    ]),
  ],
  [
    'NUL byte in a pax path',
    tar([
      tarEntry({ name: 'PaxHeaders/0', type: 'x' }, paxRecord('path', 'bad\0name')),
      tarEntry({ name: 'placeholder' }, Buffer.from('x')),
    ]),
  ],
  [
    'duplicate entry',
    tar([
      tarEntry({ name: 'file' }, Buffer.from('one')),
      tarEntry({ name: 'file' }, Buffer.from('two')),
    ]),
  ],
]

for (const [label, archive] of maliciousArchives) {
  test(`rejects ${label} and removes the extraction directory`, async () => {
    await withDestination(async (destination) => {
      await assert.rejects(
        () => extract(destination, gzipContext(archive)),
        (error) => isRunnerError(error, 'BUILD_CONTEXT_INVALID')
      )
      await assert.rejects(() => stat(destination))
    })
  })
}

test('a limit breach is BUILD_LIMIT_EXCEEDED and leaves no partial tree', async () => {
  const cases = [
    {
      label: 'extracted bytes',
      archive: tar([tarEntry({ name: 'file' }, Buffer.alloc(2048, 0x61))]),
      limits: { maxExtractedBytes: 1024 },
    },
    {
      label: 'entry count',
      archive: tar([
        tarEntry({ name: 'one' }, Buffer.from('1')),
        tarEntry({ name: 'two' }, Buffer.from('2')),
      ]),
      limits: { maxEntries: 1 },
    },
    {
      label: 'path length',
      archive: tar([tarEntry({ name: 'a'.repeat(32) }, Buffer.from('x'))]),
      limits: { maxPathBytes: 16 },
    },
    {
      label: 'compressed bytes',
      archive: tar([tarEntry({ name: 'file' }, Buffer.from('x'))]),
      limits: { maxCompressedBytes: 8 },
    },
  ]
  for (const { label, archive, limits } of cases) {
    await withDestination(async (destination) => {
      await assert.rejects(
        () => extract(destination, gzipContext(archive), limits),
        (error) => isRunnerError(error, 'BUILD_LIMIT_EXCEEDED'),
        label
      )
      await assert.rejects(() => stat(destination))
    })
  }
})

test('a digest or size mismatch is BUILD_CONTEXT_INTEGRITY', async () => {
  const archive = gzipContext(tar([tarEntry({ name: 'file' }, Buffer.from('x'))]))
  await withDestination(async (destination) => {
    await assert.rejects(
      () =>
        extractBuildContext({
          source: source(archive),
          destination,
          expectedSha256: 'f'.repeat(64),
          expectedBytes: archive.byteLength,
        }),
      (error) => isRunnerError(error, 'BUILD_CONTEXT_INTEGRITY')
    )
    await assert.rejects(() => stat(destination))
  })
  await withDestination(async (destination) => {
    await assert.rejects(
      () =>
        extractBuildContext({
          source: source(archive),
          destination,
          expectedSha256: sha256(archive),
          expectedBytes: archive.byteLength + 1,
        }),
      (error) => isRunnerError(error, 'BUILD_CONTEXT_INTEGRITY')
    )
    await assert.rejects(() => stat(destination))
  })
})

test('a truncated archive is rejected', async () => {
  const archive = gzipContext(tarEntry({ name: 'file' }, Buffer.from('partial')))
  await withDestination(async (destination) => {
    await assert.rejects(
      () => extract(destination, archive),
      (error) => isRunnerError(error, 'BUILD_CONTEXT_INVALID')
    )
    await assert.rejects(() => stat(destination))
  })
})

test('a gzip stream cut short is a bounded transport failure, not an internal error', async () => {
  // A body that stops mid-stream is what a truncated transfer looks like.
  // The pinned length lets the extractor recognize that EOF before gunzip
  // turns it into a bare zlib error; after the bounded retries the plane
  // receives a transport verdict instead of RUNNER_INTERNAL_ERROR.
  const archive = gzipContext(tar([tarEntry({ name: 'file' }, Buffer.from('body'))]))
  const truncated = archive.subarray(0, Math.floor(archive.byteLength / 2))
  const claim = buildClaim({
    context: { sha256: sha256(archive), bytes: archive.byteLength },
  })
  await withDestination(async (destination) => {
    const extractor = new BuildContextExtractor()
    let downloads = 0
    await assert.rejects(
      () =>
        extractor.extract({
          claim,
          destination,
          signal: new AbortController().signal,
          download: async () => {
            downloads += 1
            return { stream: source(truncated), sha256: null, bytes: archive.byteLength }
          },
        }),
      (error) => isRunnerError(error, 'BUILD_CONTEXT_TRANSPORT')
    )
    assert.equal(downloads, 3)
    await assert.rejects(() => stat(destination))
  })
})

test('retries a cleanly empty context download and extracts the retry', async () => {
  const dockerfile = Buffer.from('FROM scratch\n')
  const archive = gzipContext(tar([tarEntry({ name: 'Dockerfile' }, dockerfile)]))
  const claim = buildClaim({
    context: { sha256: sha256(archive), bytes: archive.byteLength },
  })
  await withDestination(async (destination) => {
    const extractor = new BuildContextExtractor()
    let downloads = 0
    const result = await extractor.extract({
      claim,
      destination,
      signal: new AbortController().signal,
      download: async () => {
        downloads += 1
        return {
          // Reproduce the shape the failing lane saw: the response ends
          // cleanly before any compressed bytes reach the extractor.
          stream: downloads === 1 ? emptySource() : source(archive),
          sha256: null,
          bytes: archive.byteLength,
        }
      },
    })

    assert.equal(downloads, 2)
    assert.equal(result.bytes, archive.byteLength)
    assert.equal(await readFile(join(destination, 'Dockerfile'), 'utf8'), 'FROM scratch\n')
  })
})

test('does not retry a download ended by cancellation', async () => {
  const archive = gzipContext(tar([tarEntry({ name: 'file' }, Buffer.from('body'))]))
  const claim = buildClaim({
    context: { sha256: sha256(archive), bytes: archive.byteLength },
  })
  await withDestination(async (destination) => {
    const extractor = new BuildContextExtractor()
    const controller = new AbortController()
    let downloads = 0
    await assert.rejects(
      () =>
        extractor.extract({
          claim,
          destination,
          signal: controller.signal,
          download: async () => {
            downloads += 1
            return {
              stream: (async function* () {
                yield Buffer.alloc(0)
                controller.abort()
              })(),
              sha256: null,
              bytes: archive.byteLength,
            }
          },
        }),
      (error) => isRunnerError(error, 'BUILD_ABORTED')
    )
    assert.equal(downloads, 1)
    await assert.rejects(() => stat(destination))
  })
})

test('does not retry a corrupt gzip object with the pinned length', async () => {
  const archive = gzipContext(tar([tarEntry({ name: 'file' }, Buffer.from('body'))]))
  const corrupt = Buffer.from(archive)
  corrupt[0] = 0
  const claim = buildClaim({
    context: { sha256: sha256(corrupt), bytes: corrupt.byteLength },
  })
  await withDestination(async (destination) => {
    const extractor = new BuildContextExtractor()
    let downloads = 0
    await assert.rejects(
      () =>
        extractor.extract({
          claim,
          destination,
          signal: new AbortController().signal,
          download: async () => {
            downloads += 1
            return { stream: source(corrupt), sha256: null, bytes: corrupt.byteLength }
          },
        }),
      (error) => isRunnerError(error, 'BUILD_CONTEXT_INTEGRITY')
    )
    assert.equal(downloads, 1)
    await assert.rejects(() => stat(destination))
  })
})

test('does not retry an object that fails integrity after a complete download', async () => {
  const archive = gzipContext(tar([tarEntry({ name: 'file' }, Buffer.from('body'))]))
  const claim = buildClaim({
    context: { sha256: 'f'.repeat(64), bytes: archive.byteLength },
  })
  await withDestination(async (destination) => {
    const extractor = new BuildContextExtractor()
    let downloads = 0
    await assert.rejects(
      () =>
        extractor.extract({
          claim,
          destination,
          signal: new AbortController().signal,
          download: async () => {
            downloads += 1
            return { stream: source(archive), sha256: null, bytes: archive.byteLength }
          },
        }),
      (error) => isRunnerError(error, 'BUILD_CONTEXT_INTEGRITY')
    )
    assert.equal(downloads, 1)
    await assert.rejects(() => stat(destination))
  })
})

test('the extractor checks the advertised digest and size before writing', async () => {
  const archive = gzipContext(tar([tarEntry({ name: 'file' }, Buffer.from('x'))]))
  const claim = buildClaim({ context: { sha256: sha256(archive), bytes: archive.byteLength } })
  await withDestination(async (destination) => {
    const extractor = new BuildContextExtractor()
    await assert.rejects(
      () =>
        extractor.extract({
          claim,
          destination,
          signal: new AbortController().signal,
          download: async () => ({
            stream: source(archive),
            sha256: 'f'.repeat(64),
            bytes: archive.byteLength,
          }),
        }),
      (error) => isRunnerError(error, 'BUILD_CONTEXT_INTEGRITY')
    )
    await assert.rejects(() => stat(destination))
  })
  assert.equal(claim.buildId, BUILD_ID)
  assert.equal(claim.runnerId, RUNNER_ID)
})

test('rejects a highly compressible decompression bomb', async () => {
  const bomb = gzipContext(tar([tarEntry({ name: 'bomb' }, Buffer.alloc(4 * 1024 * 1024))]))
  assert.ok(bomb.byteLength < 64 * 1024)
  await withDestination(async (destination) => {
    await assert.rejects(
      () => extract(destination, bomb, { maxExtractedBytes: 64 * 1024 }),
      (error) => isRunnerError(error, 'BUILD_LIMIT_EXCEEDED')
    )
    await assert.rejects(() => stat(destination))
  })
})

test('metadata headers count against the entry cap', async () => {
  for (const type of ['x', 'g', 'L', 'K']) {
    await withDestination(async (destination) => {
      const data = type === 'x' || type === 'g' ? paxRecord('path', 'file') : Buffer.from('name\0')
      const archive = gzipContext(
        tar([
          tarEntry({ name: 'Meta/1', type }, data),
          tarEntry({ name: 'Meta/2', type }, data),
          tarEntry({ name: 'Meta/3', type }, data),
        ])
      )
      await assert.rejects(
        extract(destination, archive, { maxEntries: 2 }),
        (error) => isRunnerError(error, 'BUILD_LIMIT_EXCEEDED'),
        `type ${type} metadata must consume the entry budget`
      )
      await assert.rejects(() => stat(destination))
    })
  }
})

test('metadata payload bytes share the extracted byte budget', async () => {
  await withDestination(async (destination) => {
    const record = paxRecord('path', 'file')
    const archive = gzipContext(
      tar([
        tarEntry({ name: 'PaxHeaders/0', type: 'x' }, record),
        tarEntry({ name: 'file' }, Buffer.from('x')),
      ])
    )
    await assert.rejects(
      extract(destination, archive, { maxExtractedBytes: record.byteLength }),
      (error) => isRunnerError(error, 'BUILD_LIMIT_EXCEEDED')
    )
    await assert.rejects(() => stat(destination))
  })
})

test('global pax records are bounded in aggregate keys and bytes', async () => {
  const cases = [
    {
      label: 'bytes',
      entries: Array.from({ length: 40 }, (_, index) =>
        tarEntry(
          { name: `PaxHeaders/bytes-${index}`, type: 'g' },
          paxRecord(`byte-key-${index}`, 'v'.repeat(2048))
        )
      ),
    },
    {
      label: 'keys',
      entries: Array.from({ length: 300 }, (_, index) =>
        tarEntry({ name: `PaxHeaders/key-${index}`, type: 'g' }, paxRecord(`k${index}`, 'v'))
      ),
    },
  ]
  for (const { label, entries } of cases) {
    await withDestination(async (destination) => {
      const archive = gzipContext(tar([...entries, tarEntry({ name: 'file' }, Buffer.from('x'))]))
      await assert.rejects(
        extract(destination, archive),
        (error) => isRunnerError(error, 'BUILD_LIMIT_EXCEEDED'),
        label
      )
      await assert.rejects(() => stat(destination))
    })
  }
})

test('replacing one global pax key stays within the aggregate caps', async () => {
  await withDestination(async (destination) => {
    const entries = Array.from({ length: 300 }, (_, index) =>
      tarEntry(
        { name: `PaxHeaders/replace-${index}`, type: 'g' },
        paxRecord('same-key', 'v'.repeat(256))
      )
    )
    const archive = gzipContext(tar([...entries, tarEntry({ name: 'file' }, Buffer.from('x'))]))
    const result = await extract(destination, archive)
    assert.equal(result.entries, 1)
    assert.equal(await readFile(join(destination, 'file'), 'utf8'), 'x')
  })
})

test('implicit ancestor directories count against the entry cap', async () => {
  await withDestination(async (destination) => {
    const deep = Array.from({ length: 60 }, (_, index) => `d${index}`).join('/')
    const archive = gzipContext(tar([tarEntry({ name: `${deep}/file` }, Buffer.from('x'))]))
    await assert.rejects(extract(destination, archive, { maxEntries: 20 }), (error) =>
      isRunnerError(error, 'BUILD_LIMIT_EXCEEDED')
    )
    await assert.rejects(() => stat(destination))
  })
})

test('decompressed tar padding cannot bypass the extraction budgets', async () => {
  await withDestination(async (destination) => {
    const archive = gzipContext(Buffer.concat([tar([]), Buffer.alloc(1024 * 1024)]))
    await assert.rejects(
      extract(destination, archive, {
        maxEntries: 10,
        maxExtractedBytes: 1024,
      }),
      (error) => isRunnerError(error, 'BUILD_LIMIT_EXCEEDED')
    )
    await assert.rejects(() => stat(destination))
  })
})
