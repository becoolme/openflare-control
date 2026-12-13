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

test('metadata headers count against the entry and byte budgets', async () => {
  // #980: x/g/L/K headers used to bypass both caps, so a crafted archive of
  // metadata-only entries grew memory without ever tripping maxEntries.
  await withDestination(async (destination) => {
    const entries = []
    for (let i = 0; i < 40; i += 1) {
      entries.push(tarEntry({ name: `PaxHeaders/${i}`, type: 'x' }, paxRecord('path', `f${i}`)))
      entries.push(tarEntry({ name: `f${i}` }, Buffer.from('x')))
    }
    const archive = gzipContext(tar(entries))
    await assert.rejects(
      extract(destination, archive, { maxEntries: 40 }),
      (error) => isRunnerError(error, 'BUILD_LIMIT_EXCEEDED'),
      'metadata headers must consume the entry budget like file entries do'
    )
  })
})

test('global pax records are bounded in aggregate', async () => {
  // #980: one 'g' header is byte-capped, but a stream of small ones merged
  // into paxGlobal without limit — and every later entry copied the map.
  await withDestination(async (destination) => {
    const entries = []
    for (let i = 0; i < 40; i += 1) {
      entries.push(
        tarEntry({ name: `PaxHeaders/g${i}`, type: 'g' }, paxRecord(`k${i}`, 'v'.repeat(2048)))
      )
    }
    entries.push(tarEntry({ name: 'file' }, Buffer.from('x')))
    const archive = gzipContext(tar(entries))
    await assert.rejects(
      extract(destination, archive),
      (error) => isRunnerError(error, 'BUILD_CONTEXT_INVALID'),
      'global pax records must be bounded in aggregate, not only per header'
    )
  })
})

test('implicit ancestor directories count against the entry cap', async () => {
  // #980: ensureParents created host directories for deep crafted paths
  // without counting anything, exhausting inodes beyond maxEntries.
  await withDestination(async (destination) => {
    const deep = Array.from({ length: 60 }, (_, i) => `d${i}`).join('/')
    const archive = gzipContext(tar([tarEntry({ name: `${deep}/file` }, Buffer.from('x'))]))
    await assert.rejects(
      extract(destination, archive, { maxEntries: 20 }),
      (error) => isRunnerError(error, 'BUILD_LIMIT_EXCEEDED'),
      'created ancestor directories must consume the entry budget'
    )
  })
})
