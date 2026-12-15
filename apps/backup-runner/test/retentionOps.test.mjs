// Regression coverage for the backup retention lifecycle fixes:
// #901 the destructive sweep fails closed when settings are unconfirmed,
// #919 uploads revalidate their destination instead of trusting a stale snapshot,
// #872 offsite deletion follows the keys uploads were recorded under.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  destinationStillEnabled,
  loadRetentionSettings,
  pruneOffsite,
  throttledDestinationCheck,
} from '../lib/retentionOps.mjs'

const fakeApi = (routes) => async (method, path) => {
  for (const [m, p, responder] of routes) {
    if (m === method && path.startsWith(p)) {
      const value = typeof responder === 'function' ? await responder() : responder
      if (value instanceof Error) throw value
      return value
    }
  }
  throw new Error(`unexpected ${method} ${path}`)
}

const err404 = () => Object.assign(new Error('HTTP 404'), { status: 404 })

test('#901 sweep settings fail closed on any fetch error but the confirmed-absent 404', async () => {
  const env = { retentionCount: 3, retentionDays: 7 }
  const effective = (plane) => plane ?? env

  // Confirmed legacy plane: env defaults are legitimate.
  const legacy = await loadRetentionSettings({
    api: fakeApi([['GET', '/api/internal/backup/settings', err404()]]),
    effective,
    log: () => {},
  })
  assert.deepEqual(legacy, env)

  // Plane-confirmed settings win.
  const plane = await loadRetentionSettings({
    api: fakeApi([
      [
        'GET',
        '/api/internal/backup/settings',
        { settings: { retentionCount: 9, retentionDays: 2 } },
      ],
    ]),
    effective,
    log: () => {},
  })
  assert.deepEqual(plane, { retentionCount: 9, retentionDays: 2 })

  // Any other failure — timeout, 500, network — yields null: nothing may be deleted.
  for (const failure of [
    Object.assign(new Error('HTTP 500'), { status: 500 }),
    new Error('socket hangup'),
    Object.assign(new Error('HTTP 403'), { status: 403 }),
  ]) {
    const verdict = await loadRetentionSettings({
      api: fakeApi([['GET', '/api/internal/backup/settings', failure]]),
      effective,
      log: () => {},
    })
    assert.equal(verdict, null)
  }
})

const SNAPSHOT = {
  id: 'd1',
  name: 'primary',
  endpoint: 'https://s3.example',
  bucket: 'backups',
  accessKey: 'access-key',
  secretKey: 'secret-key',
  region: 'auto',
  prefix: 'p',
}

test('#919 revalidation requires the unchanged snapshot and fails closed', async () => {
  const enabledOnly = fakeApi([
    ['GET', '/api/internal/backup/destinations', { destinations: [SNAPSHOT] }],
  ])
  assert.equal(await destinationStillEnabled(enabledOnly, SNAPSHOT), true)
  // A destination no longer in the enabled list was disabled or deleted.
  assert.equal(await destinationStillEnabled(enabledOnly, { ...SNAPSHOT, id: 'd2' }), false)

  // Same id but a changed target: not the destination that was fetched.
  for (const field of ['endpoint', 'bucket', 'accessKey', 'secretKey', 'region', 'prefix']) {
    const changed = fakeApi([
      [
        'GET',
        '/api/internal/backup/destinations',
        { destinations: [{ ...SNAPSHOT, [field]: 'changed-value' }] },
      ],
    ])
    assert.equal(
      await destinationStillEnabled(changed, SNAPSHOT),
      false,
      `${field} change must fail revalidation`
    )
  }

  // A display-only rename does not retarget the upload.
  const renamed = fakeApi([
    [
      'GET',
      '/api/internal/backup/destinations',
      { destinations: [{ ...SNAPSHOT, name: 'renamed' }] },
    ],
  ])
  assert.equal(await destinationStillEnabled(renamed, SNAPSHOT), true)

  // An incomplete snapshot cannot prove the target is unchanged.
  assert.equal(await destinationStillEnabled(enabledOnly, { id: 'd1' }), false)
  assert.equal(await destinationStillEnabled(enabledOnly, 'd1'), false)

  // Fail closed: an uncompleted recheck must not let the caller proceed.
  const failing = fakeApi([['GET', '/api/internal/backup/destinations', new Error('timeout')]])
  assert.equal(await destinationStillEnabled(failing, SNAPSHOT), false)

  // Fail closed on a malformed reply too.
  for (const reply of [{}, { destinations: null }, { destinations: 'd1' }]) {
    const malformed = fakeApi([['GET', '/api/internal/backup/destinations', reply]])
    assert.equal(await destinationStillEnabled(malformed, SNAPSHOT), false)
  }
})

test('#919 throttled multipart check queries at most once per interval', async () => {
  let calls = 0
  let live = [SNAPSHOT]
  const api = async () => {
    calls += 1
    return { destinations: live }
  }
  let nowMs = 1000
  const check = throttledDestinationCheck(api, SNAPSHOT, 5000, () => nowMs)
  assert.equal(await check(), true)
  assert.equal(await check(), true)
  assert.equal(calls, 1)
  // Within the interval the cached verdict is served even after revocation.
  live = []
  nowMs += 1000
  assert.equal(await check(), true)
  assert.equal(calls, 1)
  // Past the interval the revocation is observed.
  nowMs += 5000
  assert.equal(await check(), false)
  assert.equal(calls, 2)
})

test('#919 throttled multipart check fails closed when a revalidation cannot complete', async () => {
  let failing = false
  let live = [SNAPSHOT]
  const api = async () => {
    if (failing) throw new Error('plane timeout')
    return { destinations: live }
  }
  let nowMs = 1000
  const check = throttledDestinationCheck(api, SNAPSHOT, 5000, () => nowMs)
  assert.equal(await check(), true)
  // Past the interval a failed revalidation is a veto, not a cached allow.
  failing = true
  nowMs += 5000
  assert.equal(await check(), false)
  // A retargeted destination under the same id is likewise a veto.
  failing = false
  live = [{ ...SNAPSHOT, secretKey: 'rotated-secret' }]
  nowMs += 5000
  assert.equal(await check(), false)
})

test('#872 offsite deletion follows recorded keys and flags orphaned copies', async () => {
  const destinations = [
    {
      id: 'd1',
      name: 'primary',
      endpoint: 'https://s3.example',
      bucket: 'backups',
      accessKey: 'a',
      secretKey: 'b',
      region: 'auto',
      // The prefix was edited after the upload: recomputing would miss the copy.
      prefix: 'new-prefix/',
    },
  ]
  const api = fakeApi([['GET', '/api/internal/backup/destinations', { destinations }]])
  const deleted = []
  const deleteImpl = async (target, object) => {
    deleted.push({ by: 'name', prefix: target.prefix, object })
  }
  const deleteKeyImpl = async (target, object) => {
    deleted.push({ by: 'key', bucket: target.bucket, object })
  }
  const logs = []
  const result = await pruneOffsite({
    api,
    names: ['backup-2026-01-10-job1.tar.age'],
    recorded: [
      // Recorded at upload time under the ORIGINAL prefix.
      { destinationId: 'd1', key: 'old-prefix/backup-2026-01-10-job1.tar.age' },
      // A copy on a destination since removed: no deletion possible, but it must be flagged.
      { destinationId: 'd-gone', key: 'old-prefix/backup-2026-01-10-job1.tar.age' },
    ],
    deleteImpl,
    deleteKeyImpl,
    log: (m) => logs.push(m),
  })
  // Recorded key deleted by its exact key: the upload-time prefix travels inside it.
  assert.ok(
    deleted.some(
      (d) =>
        d.by === 'key' &&
        d.bucket === 'backups' &&
        d.object === 'old-prefix/backup-2026-01-10-job1.tar.age'
    ),
    JSON.stringify(deleted)
  )
  // Its sidecar derives from the recorded key, not the current prefix.
  assert.ok(
    deleted.some(
      (d) =>
        d.by === 'key' &&
        d.object.includes('old-prefix/') &&
        d.object !== 'old-prefix/backup-2026-01-10-job1.tar.age'
    )
  )
  // The bare-name fallback still applies the current prefix for legacy rows
  // and uncertain copies whose upload outcome never reached the runner.
  assert.ok(
    deleted.some(
      (d) =>
        d.by === 'name' &&
        d.prefix === 'new-prefix/' &&
        d.object === 'backup-2026-01-10-job1.tar.age'
    )
  )
  // The orphan on the removed destination is flagged, not silently dropped.
  assert.equal(result.orphans, 1)
  assert.ok(logs.some((m) => m.includes('d-gone')))
})

test('#872 a copy whose destination changed bucket still deletes from the old bucket at the same endpoint', async () => {
  const destinations = [
    {
      id: 'd1',
      name: 'primary',
      endpoint: 'https://s3.example',
      bucket: 'new-bucket',
      accessKey: 'a',
      secretKey: 'b',
      region: 'auto',
      prefix: 'new-prefix/',
    },
  ]
  const api = fakeApi([['GET', '/api/internal/backup/destinations', { destinations }]])
  const deleted = []
  const logs = []
  const result = await pruneOffsite({
    api,
    names: [],
    recorded: [
      {
        destinationId: 'd1',
        key: 'old-prefix/backup-1.tar.age',
        endpoint: 'https://s3.example',
        bucket: 'old-bucket',
        region: 'auto',
      },
    ],
    deleteKeyImpl: async (target, object) => {
      deleted.push({ bucket: target.bucket, endpoint: target.endpoint, object })
    },
    log: (m) => logs.push(m),
  })
  assert.equal(result.orphans, 0)
  assert.deepEqual(deleted, [
    { bucket: 'old-bucket', endpoint: 'https://s3.example', object: 'old-prefix/backup-1.tar.age' },
    {
      bucket: 'old-bucket',
      endpoint: 'https://s3.example',
      object: 'old-prefix/backup-1.tar.age.sha256',
    },
  ])
  assert.equal(
    logs.some((m) => m.includes('old-bucket')),
    false
  )
})

test('#872 a copy whose destination changed endpoint is flagged, not deleted in the new bucket', async () => {
  const destinations = [
    {
      id: 'd1',
      name: 'primary',
      endpoint: 'https://s3.example',
      bucket: 'backups',
      accessKey: 'a',
      secretKey: 'b',
      region: 'auto',
      prefix: 'new-prefix/',
    },
  ]
  const api = fakeApi([['GET', '/api/internal/backup/destinations', { destinations }]])
  const deleted = []
  const logs = []
  const result = await pruneOffsite({
    api,
    names: [],
    recorded: [
      {
        destinationId: 'd1',
        key: 'old-prefix/backup-1.tar.age',
        endpoint: 'https://old-s3.example',
        bucket: 'old-bucket',
        region: 'auto',
      },
    ],
    deleteKeyImpl: async (target, object) => {
      deleted.push({ bucket: target.bucket, endpoint: target.endpoint, object })
    },
    log: (m) => logs.push(m),
  })
  // No delete may be issued against the new bucket/endpoint for a copy that
  // was never written there, and the copy must be reported for manual cleanup.
  assert.deepEqual(deleted, [])
  assert.equal(result.orphans, 1)
  assert.ok(
    logs.some((m) => m.includes('old-bucket')),
    JSON.stringify(logs)
  )
  assert.ok(
    logs.some((m) => m.includes('old-s3.example')),
    JSON.stringify(logs)
  )
  assert.ok(
    logs.some((m) => m.includes('old-prefix/backup-1.tar.age')),
    JSON.stringify(logs)
  )
})

test('#1609 offsite delete failures are reported as failed so retention can retry', async () => {
  const destinations = [
    {
      id: 'd1',
      name: 'primary',
      endpoint: 'https://s3.example',
      bucket: 'backups',
      accessKey: 'a',
      secretKey: 'b',
      region: 'auto',
      prefix: 'p',
    },
  ]
  const api = fakeApi([['GET', '/api/internal/backup/destinations', { destinations }]])
  const attempted = []
  const result = await pruneOffsite({
    api,
    names: ['backup-1.tar.age'],
    deleteImpl: async (_target, object) => {
      attempted.push(object)
      if (!object.endsWith('.sha256')) throw new Error('s3 503')
    },
    log: () => {},
  })
  assert.equal(result.failed, true)
  assert.deepEqual(attempted, ['backup-1.tar.age', 'backup-1.tar.age.sha256'])
})

test('#919 offsite prune revalidates before deleting and defers on failure', async () => {
  for (const secondReply of [
    new Error('plane timeout'),
    { destinations: [{ ...SNAPSHOT, endpoint: 'https://other.example' }] },
    { destinations: [] },
  ]) {
    let calls = 0
    const api = async () => {
      calls += 1
      if (calls === 1) return { destinations: [SNAPSHOT] }
      if (secondReply instanceof Error) throw secondReply
      return secondReply
    }
    let attempted = false
    const result = await pruneOffsite({
      api,
      names: ['backup-1.tar.age'],
      deleteImpl: async () => {
        attempted = true
      },
      deleteKeyImpl: async () => {
        attempted = true
      },
      log: () => {},
    })
    assert.equal(result.failed, true)
    assert.equal(attempted, false)
  }
})

test('#919 a malformed destination list attempts nothing and is failed', async () => {
  for (const reply of [{}, { destinations: null }, { destinations: 'd1' }]) {
    const api = fakeApi([['GET', '/api/internal/backup/destinations', reply]])
    let attempted = false
    const result = await pruneOffsite({
      api,
      names: ['backup-1.tar.age'],
      recorded: [{ destinationId: 'd1', key: 'p/backup-1.tar.age' }],
      deleteImpl: async () => {
        attempted = true
      },
      deleteKeyImpl: async () => {
        attempted = true
      },
      log: () => {},
    })
    assert.equal(result.failed, true)
    assert.equal(attempted, false)
  }
})

test('#919 malformed destination entries are ignored without blocking valid ones', async () => {
  const api = fakeApi([
    ['GET', '/api/internal/backup/destinations', { destinations: [null, SNAPSHOT] }],
  ])
  const deleted = []
  const result = await pruneOffsite({
    api,
    names: ['backup-1.tar.age'],
    deleteImpl: async (_target, object) => {
      deleted.push(object)
    },
    log: () => {},
  })
  assert.equal(result.failed, false)
  assert.deepEqual(deleted, ['backup-1.tar.age', 'backup-1.tar.age.sha256'])
})

test('#1609 a destination-list failure attempts nothing and is failed', async () => {
  const api = fakeApi([['GET', '/api/internal/backup/destinations', new Error('plane timeout')]])
  let attempted = false
  const result = await pruneOffsite({
    api,
    names: ['backup-1.tar.age'],
    deleteImpl: async () => {
      attempted = true
    },
    log: () => {},
  })
  assert.equal(result.failed, true)
  assert.equal(attempted, false)
})
