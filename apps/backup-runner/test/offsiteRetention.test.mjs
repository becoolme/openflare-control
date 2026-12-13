// Regression coverage for recorded-key offsite retention pruning: deletion
// must target the object keys recorded at upload time, reach disabled
// destinations whose credentials are still stored, and loudly flag copies
// stranded in deleted destinations — never silently let them outlive the
// retention policy.
//
//   node --test apps/backup-runner/test/offsiteRetention.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  pruneOffsiteRecorded,
  readPendingOffsite,
  writePendingOffsite,
} from '../lib/offsiteRetention.mjs'

const scrub = (v) => v

function mockS3({ failDeletes = () => false } = {}) {
  const deleted = []
  const server = createServer((req, res) => {
    if (req.method === 'DELETE') {
      const path = new URL(req.url, 'http://x').pathname
      if (failDeletes(path)) {
        res.writeHead(500)
        res.end('InternalError')
        return
      }
      deleted.push(path)
      res.writeHead(204)
      res.end()
      return
    }
    res.writeHead(200)
    res.end()
  })
  return { server, deleted }
}

async function listening(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${server.address().port}`
}

const dest = (id, endpoint, prefix = 'openflare-backups') => ({
  id,
  name: `dest-${id}`,
  endpoint,
  bucket: 'backups',
  accessKey: 'AKID',
  secretKey: 'secret',
  region: 'auto',
  prefix,
})

const baseInput = (overrides) => ({
  names: ['ofplane-2024-01-01-jobabc1234567890.tar'],
  jobIdOf: () => 'jobabc1234567890',
  fetchJobUploads: async () => null,
  fetchDestinations: async () => [],
  errorLog: () => {},
  scrubUrlCredentials: scrub,
  ...overrides,
})

test('deletion targets the recorded key, not a recomputation under the current prefix', async () => {
  const { server, deleted } = mockS3()
  const endpoint = await listening(server)
  try {
    // The destination was re-pointed: uploads were written under 'old-prefix'
    // but the destination now says 'new-prefix'. Recomputation would delete
    // new-prefix/<name> — nothing — and leave the copy behind forever.
    const result = await pruneOffsiteRecorded(
      baseInput({
        fetchJobUploads: async () => [
          {
            destinationId: 'd1',
            name: 'dest-d1',
            status: 'done',
            key: 'old-prefix/ofplane-2024-01-01-jobabc1234567890.tar',
          },
        ],
        fetchDestinations: async () => [dest('d1', endpoint, 'new-prefix')],
      })
    )
    assert.ok(
      deleted.some((p) => p.endsWith('/old-prefix/ofplane-2024-01-01-jobabc1234567890.tar')),
      `recorded key not among deletes: ${deleted}`
    )
    assert.ok(
      deleted.some((p) => p.endsWith('/old-prefix/ofplane-2024-01-01-jobabc1234567890.tar.sha256')),
      'sidecar follows the recorded key'
    )
    assert.ok(
      !deleted.some((p) => p.includes('new-prefix')),
      `recomputed keys must not be deleted: ${deleted}`
    )
    assert.equal(result.orphaned, 0)
  } finally {
    server.close()
  }
})

test('copies on deleted destinations are flagged for manual cleanup, not silently kept', async () => {
  const { server, deleted } = mockS3()
  const endpoint = await listening(server)
  const errors = []
  try {
    const result = await pruneOffsiteRecorded(
      baseInput({
        fetchJobUploads: async () => [
          {
            destinationId: 'gone',
            name: 'retired-bucket',
            status: 'done',
            key: 'p/ofplane-2024-01-01-jobabc1234567890.tar',
          },
          {
            destinationId: 'd1',
            name: 'dest-d1',
            status: 'done',
            key: 'p/ofplane-2024-01-01-jobabc1234567890.tar',
          },
        ],
        fetchDestinations: async () => [dest('d1', endpoint)],
        errorLog: (m) => errors.push(m),
      })
    )
    assert.equal(result.orphaned, 1)
    assert.ok(
      errors.some((m) => m.includes('no longer exists') && m.includes('NOT be pruned')),
      `missing operator-facing flag: ${errors}`
    )
    // The surviving destination still gets its copies deleted by recorded key.
    assert.ok(deleted.some((p) => p.endsWith('/p/ofplane-2024-01-01-jobabc1234567890.tar')))
  } finally {
    server.close()
  }
})

test('failed uploads are not deleted (nothing reached the bucket)', async () => {
  const { server, deleted } = mockS3()
  const endpoint = await listening(server)
  try {
    await pruneOffsiteRecorded(
      baseInput({
        fetchJobUploads: async () => [
          { destinationId: 'd1', name: 'dest-d1', status: 'failed', error: 'boom' },
        ],
        fetchDestinations: async () => [dest('d1', endpoint)],
      })
    )
    assert.equal(deleted.length, 0)
  } finally {
    server.close()
  }
})

test('without recorded keys the legacy recompute fallback still applies', async () => {
  const { server, deleted } = mockS3()
  const endpoint = await listening(server)
  try {
    await pruneOffsiteRecorded(
      baseInput({
        fetchJobUploads: async () => null,
        fetchDestinations: async () => [dest('d1', endpoint, 'cur-prefix')],
      })
    )
    assert.ok(
      deleted.some((p) => p.endsWith('/cur-prefix/ofplane-2024-01-01-jobabc1234567890.tar')),
      `fallback recompute missing: ${deleted}`
    )
  } finally {
    server.close()
  }
})

const httpError = (status) => Object.assign(new Error(`plane GET: HTTP ${status}`), { status })

test('a transient job fetch error keeps the row and recomputes nothing', async () => {
  const transient = [
    httpError(503),
    Object.assign(new Error('plane GET: timeout after 15000 ms'), {
      code: 'HTTP_REQUEST_TIMEOUT',
    }),
  ]
  for (const failure of transient) {
    const { server, deleted } = mockS3()
    const endpoint = await listening(server)
    const rowDeletes = []
    try {
      const result = await pruneOffsiteRecorded(
        baseInput({
          fetchJobUploads: async () => {
            throw failure
          },
          fetchDestinations: async () => [dest('d1', endpoint, 'cur-prefix')],
          deleteJobRow: async (jobId) => rowDeletes.push(jobId),
        })
      )
      assert.deepEqual(deleted, [], `nothing may be recomputed after: ${failure.message}`)
      assert.deepEqual(rowDeletes, [], `row must survive: ${failure.message}`)
      assert.deepEqual(result.pending, ['ofplane-2024-01-01-jobabc1234567890.tar'])
    } finally {
      server.close()
    }
  }
})

test('only a 404 (job row gone) falls back to recomputation and drops the row', async () => {
  const { server, deleted } = mockS3()
  const endpoint = await listening(server)
  const rowDeletes = []
  try {
    const result = await pruneOffsiteRecorded(
      baseInput({
        fetchJobUploads: async () => {
          throw httpError(404)
        },
        fetchDestinations: async () => [dest('d1', endpoint, 'cur-prefix')],
        deleteJobRow: async (jobId) => rowDeletes.push(jobId),
      })
    )
    assert.ok(
      deleted.some((p) => p.endsWith('/cur-prefix/ofplane-2024-01-01-jobabc1234567890.tar')),
      `fallback recompute missing: ${deleted}`
    )
    assert.deepEqual(rowDeletes, ['jobabc1234567890'])
    assert.deepEqual(result.pending, [])
  } finally {
    server.close()
  }
})

test('a failed offsite delete keeps the job row for the next sweep', async () => {
  // The sidecar delete fails for job A only; job B is fully pruned.
  const { server } = mockS3({ failDeletes: (p) => p.endsWith('/p/a.tar.sha256') })
  const endpoint = await listening(server)
  const rowDeletes = []
  const keyOf = { 'a.tar': 'jobaaaaaaaaaaaaaa', 'b.tar': 'jobbbbbbbbbbbbbbb' }
  try {
    const result = await pruneOffsiteRecorded(
      baseInput({
        names: ['a.tar', 'b.tar'],
        jobIdOf: (name) => keyOf[name],
        fetchJobUploads: async (jobId) => [
          {
            destinationId: 'd1',
            status: 'done',
            key: jobId === keyOf['a.tar'] ? 'p/a.tar' : 'p/b.tar',
          },
        ],
        fetchDestinations: async () => [dest('d1', endpoint)],
        deleteJobRow: async (jobId) => rowDeletes.push(jobId),
      })
    )
    assert.equal(result.failed, 1)
    assert.deepEqual(rowDeletes, [keyOf['b.tar']], 'only the fully pruned job loses its row')
    assert.deepEqual(result.pending, ['a.tar'])
  } finally {
    server.close()
  }
})

test('a destination fetch failure keeps every row and leaves all names pending', async () => {
  const rowDeletes = []
  const result = await pruneOffsiteRecorded(
    baseInput({
      fetchDestinations: async () => {
        throw httpError(502)
      },
      deleteJobRow: async (jobId) => rowDeletes.push(jobId),
    })
  )
  assert.deepEqual(rowDeletes, [])
  assert.deepEqual(result.pending, ['ofplane-2024-01-01-jobabc1234567890.tar'])
})

test('the pending list survives between sweeps and is removed once empty', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'of-offsite-pending-'))
  try {
    assert.deepEqual(await readPendingOffsite(dir), [])
    await writePendingOffsite(dir, ['a.tar', 'b.tar', 'a.tar'])
    assert.deepEqual(await readPendingOffsite(dir), ['a.tar', 'b.tar'])
    await writePendingOffsite(dir, [])
    assert.deepEqual(await readdir(dir), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
