import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'

/**
 * KV lifecycle proof against the all-in-one cell's real RESP backend: a
 * management data op writes physical keys, namespace deletion submits
 * STORAGE_PURGE, the cell-controller executor drains the namespace, and the
 * backend itself no longer contains either the entry hashes or the indexes.
 */
export async function verifyKvPurge({ api, waitFor, composeArgs, cell, team, name }) {
  const root = '/api/v1/cells/' + cell
  async function data(method, url, body) {
    const res = await api(method, url, body)
    assert.ok([200, 201, 202].includes(res.status), JSON.stringify(res.body?.error))
    return res.body.data
  }
  const compose = (...args) =>
    execFileSync('docker', ['compose', ...composeArgs, ...args], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    })
  const scan = (pattern) =>
    compose('exec', '-T', 'redis', 'redis-cli', '--scan', '--pattern', pattern)
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)

  const title = `${name}-purge`.slice(0, 63)
  const { namespace } = await data('POST', root + '/kv/namespaces', { teamId: team, title })
  async function kvOp(kind, payload) {
    const { opId } = await data('POST', root + '/kv/namespaces/' + namespace.namespaceId + '/ops', {
      kind,
      payload,
    })
    const { op } = await data('GET', root + '/ops/' + opId + '?waitMs=30000')
    assert.equal(op.status, 'DONE', op.error)
    return op.result
  }
  await kvOp('KV_PUT', { key: 'purge/plain', value: 'present' })
  await kvOp('KV_PUT', { key: 'purge/ttl', value: 'present', expirationTtl: 3600 })
  assert.equal((await kvOp('KV_GET', { key: 'purge/plain' })).value, 'present')

  const physical = namespace.physicalId
  const entryPattern = `of:kv:${team}:${physical}:*`
  const lexIndex = `of:kx:${team}:${physical}`
  const expiryIndex = `of:ke:${team}:${physical}`
  assert.ok(scan(entryPattern).length >= 2, 'KV entries must physically exist before deletion')
  assert.deepEqual(scan(lexIndex), [lexIndex], 'the KV lex index must physically exist')
  assert.deepEqual(scan(expiryIndex), [expiryIndex], 'the KV expiry index must physically exist')

  const startedResponse = await api('DELETE', root + '/kv/namespaces/' + namespace.namespaceId)
  assert.equal(startedResponse.status, 202, JSON.stringify(startedResponse.body))
  const started = startedResponse.body.data
  assert.equal(started.status, 'PURGE_PENDING')
  assert.equal(started.channel, 'cell')
  assert.equal(typeof started.opId, 'string')

  const purgeOp = await waitFor(
    async () => {
      const { op } = await data('GET', root + '/ops/' + started.opId)
      if (op.status === 'FAILED') throw new Error('kv purge failed: ' + (op.error ?? 'no error'))
      return op.status !== 'PENDING' && op
    },
    'kv storage purge terminal',
    120000,
    1000
  )
  assert.equal(purgeOp.status, 'DONE')
  assert.equal(purgeOp.result?.complete, true)
  assert.ok(
    Number(purgeOp.result?.deletedKeys) >= 2,
    'kv purge deletes entries and index members: ' + JSON.stringify(purgeOp.result)
  )
  assert.deepEqual(scan(entryPattern), [], 'the backend retains no KV entry hashes')
  assert.deepEqual(scan(lexIndex), [], 'the backend retains no KV lex index')
  assert.deepEqual(scan(expiryIndex), [], 'the backend retains no KV expiry index')
  const namespaces = await data('GET', root + '/kv/namespaces')
  assert.ok(
    !namespaces.namespaces.some((row) => row.namespaceId === namespace.namespaceId),
    'the catalog row is retired after the completed purge'
  )
  console.log(
    'verify-kv-purge: management write, asynchronous STORAGE_PURGE, backend key/index removal OK'
  )
}
