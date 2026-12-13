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
import { pruneOffsiteRecorded } from '../lib/offsiteRetention.mjs'

const scrub = (v) => v

function mockS3() {
  const deleted = []
  const server = createServer((req, res) => {
    if (req.method === 'DELETE') {
      deleted.push(new URL(req.url, 'http://x').pathname)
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
