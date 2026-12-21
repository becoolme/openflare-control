import assert from 'node:assert/strict'
import test from 'node:test'
import { activateVersion } from '../lib/activate-version.mjs'

const path = '/api/v1/cells/c/teams/t/workers/w'
const fake = (status, data) => async (method, url) => {
  assert.equal(method, 'POST')
  assert.equal(url, path + '/versions/v-1/activate')
  return { status, body: status < 300 ? { data } : { error: data } }
}

test('activateVersion accepts an applied activation', async () => {
  const result = await activateVersion(
    fake(200, { versionId: 'v-1', revision: 3, activated: true }),
    path,
    'v-1'
  )
  assert.equal(result.revision, 3)
})

test('activateVersion accepts a pending ACK only when it is reported as not activated', async () => {
  const pending = { versionId: 'v-1', revision: 4, activated: false }
  assert.equal((await activateVersion(fake(202, pending), path, 'v-1')).revision, 4)
  await assert.rejects(activateVersion(fake(202, { ...pending, activated: true }), path, 'v-1'))
})

test('activateVersion rejects a rejected ACK, other statuses and unsigned activations', async () => {
  await assert.rejects(
    activateVersion(fake(409, { code: 'OF_ACTIVATION_REJECTED' }), path, 'v-1'),
    /409.*OF_ACTIVATION_REJECTED/
  )
  await assert.rejects(activateVersion(fake(201, { versionId: 'v-1', revision: 1 }), path, 'v-1'))
  await assert.rejects(
    activateVersion(fake(200, { versionId: 'v-1', revision: null }), path, 'v-1'),
    /must sign a publication/
  )
  await assert.rejects(activateVersion(fake(200, { versionId: 'v-2', revision: 1 }), path, 'v-1'))
})
