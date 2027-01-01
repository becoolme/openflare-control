import assert from 'node:assert/strict'
import test from 'node:test'
import { teamFixtures } from '../lib/team-fixture.mjs'
function fixture(workers, deleteStatus = 200) {
  const calls = []
  const registry = teamFixtures({
    plane: 'http://plane',
    token: 'test',
    cell: 'cell',
    fetchImpl: async (url, options) => {
      calls.push([options.method, url])
      return new Response(JSON.stringify(options.method === 'GET' ? { data: { workers } } : {}), {
        status: options.method === 'GET' ? 200 : deleteStatus,
      })
    },
  })
  return { registry, calls }
}
test('cleanup deletes only registered teams and their scoped workers', async () => {
  const { registry, calls } = fixture([{ teamId: 'owned', clusterId: 'cell', name: 'worker' }])
  assert.deepEqual(await registry.cleanup(), [])
  registry.created('owned')
  assert.deepEqual(await registry.cleanup(), [{ team: 'owned', status: 'passed' }])
  assert.equal(calls.length, 3)
  assert.match(calls[1][1], /teams\/owned\/workers\/worker$/)
  assert.deepEqual(await registry.cleanup(), [])
})
test('foreign worker evidence prevents every deletion', async () => {
  const { registry, calls } = fixture([{ teamId: 'other', name: 'worker' }])
  registry.created('owned')
  assert.equal((await registry.cleanup())[0].status, 'failed')
  assert.equal(calls.length, 1)
})
test('failed deletion is reported and ownership is retained for retry', async () => {
  const { registry } = fixture([], 409)
  registry.created('owned')
  assert.equal((await registry.cleanup())[0].status, 'failed')
  assert.equal((await registry.cleanup()).length, 1)
})
