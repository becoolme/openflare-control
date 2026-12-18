import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sweepDeletedBackups } from '../lib/deletedSweep.mjs'
import { pruneOffsite } from '../lib/retentionOps.mjs'

const ARTIFACT = 'openflare-backup-20261213T000000Z-manual-abcdefghijklmnop.tar.gz.age'
const RECORDED_KEY = `old-prefix/${ARTIFACT}`

const DESTINATIONS = [
  {
    id: 'd1',
    name: 'primary',
    endpoint: 'https://s3.example',
    bucket: 'backups',
    accessKey: 'a',
    secretKey: 'b',
    region: 'auto',
    // Edited after the upload: only the recorded key still finds the copy.
    prefix: 'new-prefix',
  },
]

async function fixture(files) {
  const dir = await mkdtemp(join(tmpdir(), 'deleted-sweep-'))
  for (const name of files) await writeFile(join(dir, name), 'x')
  return dir
}

/**
 * A fake plane plus the REAL retentionOps pruneOffsite, with only the S3
 * transport swapped out — so the sweep is held to pruneOffsite's actual
 * `({ api, names, recorded, log })` contract, not a permissive stub.
 */
function harness({ feed, failDelete = false, failDestinations = false, failS3 = false } = {}) {
  const calls = { deletes: [], s3: [], logs: [] }
  const api = async (method, path) => {
    if (method === 'GET' && path === '/api/internal/backup/jobs/deleted') return { deleted: feed }
    if (method === 'GET' && path === '/api/internal/backup/destinations') {
      if (failDestinations) throw new Error('plane hiccup')
      return { destinations: DESTINATIONS }
    }
    if (method === 'DELETE') {
      if (failDelete) throw new Error('plane unreachable')
      calls.deletes.push(path)
      return { deleted: true, uploads: [] }
    }
    throw new Error(`unexpected ${method} ${path}`)
  }
  const prune = (input) =>
    pruneOffsite({
      ...input,
      deleteImpl: async (target, name) => {
        calls.s3.push({ by: 'name', object: `${target.prefix}/${name}` })
        if (failS3) throw new Error('s3 503')
      },
      deleteKeyImpl: async (target, key) => {
        calls.s3.push({ by: 'key', object: key, bucket: target.bucket, endpoint: target.endpoint })
        if (failS3) throw new Error('s3 503')
      },
    })
  const logger = {
    error: (m) => calls.logs.push(m),
    warn: (m) => calls.logs.push(m),
  }
  return { calls, api, pruneOffsite: prune, logger }
}

const sweep = (dir, h) =>
  sweepDeletedBackups({
    backupDir: dir,
    api: h.api,
    pruneOffsite: h.pruneOffsite,
    logger: h.logger,
  })

test('a tombstoned backup loses its artifact, sidecar, recorded offsite copies and row', async () => {
  const dir = await fixture([ARTIFACT, `${ARTIFACT}.sha256`])
  const h = harness({
    feed: [
      {
        id: 'job-1',
        artifactFile: ARTIFACT,
        uploads: [
          { destinationId: 'd1', name: 'primary', status: 'done', key: RECORDED_KEY },
          // A failed upload recorded no key: nothing to delete for it.
          { destinationId: 'd1', name: 'primary', status: 'failed', error: 'boom' },
        ],
      },
    ],
  })
  try {
    await sweep(dir, h)
    assert.deepEqual(await readdir(dir), [])
    // The recorded key is deleted exactly (upload-time prefix inside it),
    // with its sidecar; the bare name under the current prefix is the fallback.
    assert.deepEqual(
      h.calls.s3.filter((c) => c.by === 'key').map((c) => c.object),
      [RECORDED_KEY, `${RECORDED_KEY}.sha256`]
    )
    assert.deepEqual(
      h.calls.s3.filter((c) => c.by === 'name').map((c) => c.object),
      [`new-prefix/${ARTIFACT}`, `new-prefix/${ARTIFACT}.sha256`]
    )
    assert.deepEqual(h.calls.deletes, ['/api/internal/backup/jobs/job-1'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a tombstone whose destination changed endpoint flags the copy instead of deleting in the new bucket', async () => {
  const dir = await fixture([ARTIFACT])
  const h = harness({
    feed: [
      {
        id: 'job-repointed',
        artifactFile: ARTIFACT,
        uploads: [
          {
            destinationId: 'd1',
            name: 'primary',
            status: 'done',
            key: RECORDED_KEY,
            endpoint: 'https://old-s3.example',
            bucket: 'old-bucket',
            region: 'auto',
          },
        ],
      },
    ],
  })
  try {
    await sweep(dir, h)
    assert.deepEqual(
      h.calls.s3.filter((c) => c.by === 'key'),
      []
    )
    assert.ok(
      h.calls.logs.some((m) => m.includes('old-bucket')),
      JSON.stringify(h.calls.logs)
    )
    assert.deepEqual(h.calls.deletes, ['/api/internal/backup/jobs/job-repointed'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a tombstone without recorded uploads still prunes by name', async () => {
  const dir = await fixture([ARTIFACT])
  const h = harness({ feed: [{ id: 'job-legacy', artifactFile: ARTIFACT }] })
  try {
    await sweep(dir, h)
    assert.deepEqual(
      h.calls.s3.map((c) => c.object),
      [`new-prefix/${ARTIFACT}`, `new-prefix/${ARTIFACT}.sha256`]
    )
    assert.deepEqual(h.calls.deletes, ['/api/internal/backup/jobs/job-legacy'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an unreachable plane deletes nothing at all', async () => {
  const dir = await fixture([ARTIFACT, `${ARTIFACT}.sha256`])
  const api = async () => {
    throw new Error('connect ECONNREFUSED')
  }
  const prune = async () => assert.fail('offsite must not run')
  try {
    await sweepDeletedBackups({ backupDir: dir, api, pruneOffsite: prune, logger: { error() {} } })
    assert.equal((await readdir(dir)).length, 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a failed destination fetch keeps the tombstone for the next sweep', async () => {
  const dir = await fixture([ARTIFACT])
  const h = harness({
    feed: [{ id: 'job-4', artifactFile: ARTIFACT, uploads: [] }],
    failDestinations: true,
  })
  try {
    await sweep(dir, h)
    // No offsite delete was attempted, so the row must survive to retry it.
    assert.deepEqual(h.calls.s3, [])
    assert.deepEqual(h.calls.deletes, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a failed offsite object delete keeps the tombstone for the next sweep', async () => {
  const dir = await fixture([ARTIFACT, `${ARTIFACT}.sha256`])
  const h = harness({
    feed: [{ id: 'job-offsite-failure', artifactFile: ARTIFACT, uploads: [] }],
    failS3: true,
  })
  try {
    await sweep(dir, h)
    // The local propagation already happened, but the offsite copy may still
    // exist. The tombstone is the only retry mechanism, so the plane row must
    // survive even though the artifact files are gone locally.
    assert.deepEqual(await readdir(dir), [])
    assert.equal(h.calls.s3.length, 2)
    assert.deepEqual(h.calls.deletes, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a malformed artifact filename is refused and never unlinked', async () => {
  const evil = '../../etc/passwd'
  const dir = await fixture([ARTIFACT])
  const h = harness({ feed: [{ id: 'job-2', artifactFile: evil }] })
  try {
    await sweep(dir, h)
    assert.deepEqual(await readdir(dir), [ARTIFACT])
    assert.deepEqual(h.calls.s3, [])
    assert.deepEqual(h.calls.deletes, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a failed row drop keeps the tombstone for the next sweep', async () => {
  const dir = await fixture([ARTIFACT, `${ARTIFACT}.sha256`])
  const h = harness({
    feed: [{ id: 'job-3', artifactFile: ARTIFACT, uploads: [] }],
    failDelete: true,
  })
  try {
    await sweep(dir, h)
    // File and offsite copies are gone, but the row drop failed — the row
    // survives so the next sweep retries the acknowledgement.
    assert.deepEqual(await readdir(dir), [])
    assert.equal(h.calls.s3.length, 2)
    assert.deepEqual(h.calls.deletes, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
