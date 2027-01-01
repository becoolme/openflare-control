import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { gunzipSync } from 'node:zlib'
import { RunnerError } from 'openflare-runner-core'
import { packRepositoryContext, produceBuildContext } from '../lib/buildContext.mjs'
import { PlaneClient } from '../lib/planeClient.mjs'
import { testCommitSha, testInstallationToken, testToken } from './helpers.mjs'

/** @param {string} dir @param {string[]} args @returns {Promise<{ stdout: string, stderr: string }>} */
function git(dir, args) {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      'git',
      args,
      { cwd: dir, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } },
      (error, stdout, stderr) => {
        if (error) rejectPromise(error)
        else resolvePromise({ stdout: String(stdout), stderr: String(stderr) })
      }
    )
  })
}

async function gitAvailable() {
  try {
    await git('.', ['--version'])
    return true
  } catch {
    return false
  }
}

/** Collecting sink for packed bytes. */
function collector() {
  /** @type {Buffer[]} */
  const chunks = []
  const sink = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      callback()
    },
  })
  return { sink, bytes: () => Buffer.concat(chunks) }
}

/**
 * Minimal tar reader for assertions: returns entries keyed by path with their
 * content, mode, typeflag and linkname. Pax `path`/`linkpath` records are
 * applied to the following entry, mirroring real extractors.
 *
 * @param {Buffer} gz
 * @returns {Map<string, { content: Buffer, mode: number, type: string, linkname: string }>}
 */
function readTarGz(gz) {
  const tar = gunzipSync(gz)
  /** @type {Map<string, { content: Buffer, mode: number, type: string, linkname: string }>} */
  const entries = new Map()
  /** @type {{ path?: string, linkpath?: string }} */
  let pax = {}
  for (let offset = 0; offset + 512 <= tar.length; offset += 512) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    const field = (/** @type {number} */ start, /** @type {number} */ length) => {
      const raw = Buffer.from(header.subarray(start, start + length)).toString('utf8')
      const end = raw.indexOf('\0')
      return (end >= 0 ? raw.slice(0, end) : raw).trim()
    }
    const name = field(0, 100)
    const mode = Number.parseInt(field(100, 8), 8)
    const size = Number.parseInt(field(124, 12), 8)
    const type = String.fromCharCode(header[156] ?? 0)
    const linkname = field(157, 100)
    const prefix = field(345, 155)
    const data = tar.subarray(offset + 512, offset + 512 + size)
    if (type === 'x') {
      pax = {}
      for (const line of Buffer.from(data).toString('utf8').split('\n')) {
        if (!line) continue
        const match = /^(\d+) ([^=]+)=(.*)$/.exec(line)
        if (match) {
          if (match[2] === 'path') pax.path = match[3]
          if (match[2] === 'linkpath') pax.linkpath = match[3]
        }
      }
    } else {
      const path = pax.path ?? (prefix ? `${prefix}/${name}` : name)
      entries.set(path, {
        content: Buffer.from(data),
        mode,
        type,
        linkname: pax.linkpath ?? linkname,
      })
      pax = {}
    }
    offset += Math.ceil(size / 512) * 512
  }
  return entries
}

/**
 * Build a two-commit fixture repository and check out the first commit into a
 * fresh directory, the same shape `GitCloner.cloneExactCommit` leaves behind.
 *
 * @param {import('node:test').TestContext} t
 * @returns {Promise<{ checkout: string, firstCommit: string, files: Record<string, string> }>}
 */
async function fixtureCheckout(t) {
  const root = await mkdtemp(join(tmpdir(), 'build-context-fixture-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const repo = join(root, 'repo')
  await mkdir(join(repo, 'src', 'nested'), { recursive: true })
  await git(root, ['init', '--quiet', '-b', 'main', repo])
  await git(repo, ['config', 'user.email', 'fixture@example.test'])
  await git(repo, ['config', 'user.name', 'Fixture'])
  const files = {
    Dockerfile: 'FROM scratch\nCOPY src /src\n',
    'src/index.ts': 'export const value = 1\n',
    'src/nested/deep.txt': 'deep content\n',
    '.env.example': 'EXAMPLE=1\n',
  }
  for (const [path, content] of Object.entries(files)) {
    await writeFile(join(repo, path), content)
  }
  await writeFile(join(repo, 'run.sh'), '#!/bin/sh\necho run\n', { mode: 0o755 })
  await symlink(join('src', 'index.ts'), join(repo, 'link-to-index'))
  await git(repo, ['add', '-A'])
  await git(repo, ['commit', '--quiet', '-m', 'first'])
  const { stdout: firstCommitRaw } = await git(repo, ['rev-parse', 'HEAD'])
  const firstCommit = firstCommitRaw.trim()
  await writeFile(join(repo, 'src/index.ts'), 'export const value = 2\n')
  await git(repo, ['add', '-A'])
  await git(repo, ['commit', '--quiet', '-m', 'second'])

  const checkout = join(root, 'checkout')
  await git(root, ['clone', '--quiet', '--depth=1', repo, checkout])
  await git(checkout, ['checkout', '--quiet', firstCommit])
  // A credential sentinel in the clone config must never enter the context.
  await writeFile(
    join(checkout, '.git', 'config'),
    (await readFile(join(checkout, '.git', 'config'), 'utf8')) +
      `\n# sentinel ${testInstallationToken}\n`
  )
  return { checkout, firstCommit, files }
}

test('packed context matches the tree at the commit and excludes .git', async (t) => {
  if (!(await gitAvailable())) return t.skip('git binary unavailable')
  const { checkout, files } = await fixtureCheckout(t)
  const { sink, bytes } = collector()
  const packed = await packRepositoryContext(checkout, sink)
  const archive = bytes()
  assert.equal(packed.sha256, createHash('sha256').update(archive).digest('hex'))
  assert.equal(packed.bytes, archive.byteLength)
  assert.equal(archive.toString('latin1').includes(testInstallationToken), false)
  assert.deepEqual([...archive.subarray(4, 8)], [0, 0, 0, 0], 'gzip mtime is zero')

  const entries = readTarGz(archive)
  assert.equal(
    [...entries.keys()].some((name) => name.split('/').includes('.git')),
    false
  )
  for (const [path, content] of Object.entries(files)) {
    assert.equal(entries.get(path)?.content.toString('utf8'), content, path)
  }
  assert.equal(entries.get('run.sh')?.mode, 0o755, 'executable bit is preserved')
  assert.equal(entries.get('index.ts'), undefined)
  assert.equal(entries.get('link-to-index')?.type, '2', 'symlink stays a symlink')
  assert.equal(entries.get('link-to-index')?.linkname, join('src', 'index.ts'))
  assert.equal(entries.get('src/')?.type, '5')
  assert.equal(
    packed.extractedBytes,
    Object.values(files).join('').length + '#!/bin/sh\necho run\n'.length
  )
})

test('packing the same checkout twice is byte-identical', async (t) => {
  if (!(await gitAvailable())) return t.skip('git binary unavailable')
  const { checkout } = await fixtureCheckout(t)
  const first = collector()
  const second = collector()
  const one = await packRepositoryContext(checkout, first.sink)
  const two = await packRepositoryContext(checkout, second.sink)
  assert.equal(one.sha256, two.sha256)
  assert.deepEqual(first.bytes(), second.bytes())
})

test('produceBuildContext clones first, then packs the verified tree', async (t) => {
  if (!(await gitAvailable())) return t.skip('git binary unavailable')
  const { checkout } = await fixtureCheckout(t)
  const prepared = join(checkout, '..', 'prepared')
  await cp(checkout, prepared, { recursive: true, verbatimSymlinks: true })
  const { sink, bytes } = collector()
  const result = await produceBuildContext({
    cloner: {
      async cloneExactCommit(input) {
        const destination = /** @type {{ destination: string }} */ (input).destination
        await cp(prepared, destination, { recursive: true, verbatimSymlinks: true })
      },
    },
    cloneInput: { commitSha: testCommitSha, destination: join(checkout, '..', 'clone-dest') },
    sink,
  })
  assert.equal(result.commitSha, testCommitSha)
  assert.match(result.sha256, /^[0-9a-f]{64}$/)
  assert.equal(
    readTarGz(bytes()).get('Dockerfile')?.content.toString().includes('FROM scratch'),
    true
  )
})

test('packed bytes uploaded through the plane client hash to the produced digest', async (t) => {
  if (!(await gitAvailable())) return t.skip('git binary unavailable')
  const { checkout } = await fixtureCheckout(t)
  const { sink, bytes } = collector()
  const packed = await packRepositoryContext(checkout, sink)
  const archive = bytes()

  /** @type {Uint8Array | null} */
  let received = null
  const client = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: testToken,
    fetchImpl: async (_url, init) => {
      const body = /** @type {ReadableStream<Uint8Array>} */ (init?.body)
      received = new Uint8Array(await new Response(body).arrayBuffer())
      return new Response(
        JSON.stringify({
          data: { uploadId: 'upl_x', sha256: packed.sha256, bytes: packed.bytes, expiresAt: null },
        }),
        { status: 201, headers: { 'content-type': 'application/json' } }
      )
    },
  })
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(archive)
      controller.close()
    },
  })
  const stored = await client.putGitBuildContext(
    { teamId: 'team-a', cellId: 'cell-a', containerName: 'web', runnerId: 'runner-test' },
    stream
  )
  assert.equal(stored.sha256, packed.sha256)
  assert.ok(received)
  assert.equal(
    createHash('sha256')
      .update(/** @type {Uint8Array} */ (received))
      .digest('hex'),
    packed.sha256
  )
})

test('a commit mismatch fails before any context bytes are written', async () => {
  const { sink, bytes } = collector()
  await assert.rejects(
    produceBuildContext({
      cloner: {
        async cloneExactCommit() {
          throw new RunnerError('GIT_COMMIT_MISMATCH', 'checked out commit does not match', {
            step: 'clone',
          })
        },
      },
      cloneInput: { commitSha: testCommitSha, destination: '/unused' },
      sink,
    }),
    (error) => error instanceof RunnerError && error.code === 'GIT_COMMIT_MISMATCH'
  )
  assert.equal(bytes().byteLength, 0)
})

test('submodules, LFS pointers, and escaping symlinks fail closed', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'build-context-reject-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const submodule = join(root, 'submodule')
  await mkdir(join(submodule, 'vendor'), { recursive: true })
  await writeFile(join(submodule, '.gitmodules'), '[submodule "vendor"]\n')
  await writeFile(join(submodule, 'index.txt'), 'x\n')
  await assert.rejects(
    packRepositoryContext(submodule, collector().sink),
    (error) => error instanceof RunnerError && error.code === 'GIT_CONTEXT_UNSUPPORTED_INPUT'
  )

  const lfs = join(root, 'lfs')
  await mkdir(lfs, { recursive: true })
  await writeFile(
    join(lfs, 'big.bin'),
    'version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 3\n'
  )
  await assert.rejects(
    packRepositoryContext(lfs, collector().sink),
    (error) => error instanceof RunnerError && error.code === 'GIT_CONTEXT_UNSUPPORTED_INPUT'
  )

  const escaping = join(root, 'escaping')
  await mkdir(escaping, { recursive: true })
  await writeFile(join(root, 'outside.txt'), 'outside\n')
  await symlink(join('..', 'outside.txt'), join(escaping, 'escape'))
  await assert.rejects(
    packRepositoryContext(escaping, collector().sink),
    (error) => error instanceof RunnerError && error.code === 'GIT_CONTEXT_INVALID'
  )
})

test('entry, extracted, and compressed caps are enforced while streaming', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'build-context-caps-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'a.txt'), 'a'.repeat(4096))
  await writeFile(join(root, 'b.txt'), 'b'.repeat(4096))

  await assert.rejects(
    packRepositoryContext(root, collector().sink, { maxEntries: 1 }),
    (error) => error instanceof RunnerError && error.code === 'GIT_CONTEXT_TOO_LARGE'
  )
  await assert.rejects(
    packRepositoryContext(root, collector().sink, { maxExtractedBytes: 4096 }),
    (error) => error instanceof RunnerError && error.code === 'GIT_CONTEXT_TOO_LARGE'
  )
  await assert.rejects(
    packRepositoryContext(root, collector().sink, { maxCompressedBytes: 64 }),
    (error) => error instanceof RunnerError && error.code === 'GIT_CONTEXT_TOO_LARGE'
  )
  await assert.rejects(
    packRepositoryContext(root, collector().sink, { maxEntries: 0 }),
    (error) => error instanceof RunnerError && error.code === 'GIT_CONTEXT_INPUT_INVALID'
  )
})

test('entry cap is enforced while scanning a directory before interpreting entries', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'build-context-scan-cap-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  // `.gitmodules` sorts before the regular files. If the scanner first
  // materializes and interprets the whole directory, this input fails as
  // unsupported submodule input. Once more names than the budget exist, the
  // scan itself must already have failed closed with the size cap instead.
  await writeFile(join(root, '.gitmodules'), '[submodule "vendor"]\n')
  await writeFile(join(root, 'a.txt'), 'a')
  await writeFile(join(root, 'b.txt'), 'b')
  await assert.rejects(
    packRepositoryContext(root, collector().sink, { maxEntries: 1 }),
    (error) => error instanceof RunnerError && error.code === 'GIT_CONTEXT_TOO_LARGE'
  )
})

test('pax headers count against entry and extracted caps while packing', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'build-context-pax-caps-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, `${'d'.repeat(120)}.txt`), '12345')

  await assert.rejects(
    packRepositoryContext(root, collector().sink, { maxEntries: 1 }),
    (error) => error instanceof RunnerError && error.code === 'GIT_CONTEXT_TOO_LARGE'
  )
  await assert.rejects(
    packRepositoryContext(root, collector().sink, { maxExtractedBytes: 5 }),
    (error) => error instanceof RunnerError && error.code === 'GIT_CONTEXT_TOO_LARGE'
  )
})

test('an empty tree still packs to a valid empty archive', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'build-context-empty-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, '.git'), { recursive: true })
  const { sink, bytes } = collector()
  const packed = await packRepositoryContext(root, sink)
  assert.equal(packed.entries, 0)
  assert.equal(readTarGz(bytes()).size, 0)
  assert.match(packed.sha256, /^[0-9a-f]{64}$/)
})

test('long and non-ASCII paths round-trip through pax records', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'build-context-pax-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const longName = `${'d'.repeat(120)}.txt`
  await writeFile(join(root, longName), 'long\n')
  await writeFile(join(root, 'café.txt'), 'unicode\n')
  await chmod(join(root, longName), 0o644)
  const { sink, bytes } = collector()
  await packRepositoryContext(root, sink)
  const entries = readTarGz(bytes())
  assert.equal(entries.get(longName)?.content.toString(), 'long\n')
  assert.equal(entries.get('café.txt')?.content.toString(), 'unicode\n')
})
