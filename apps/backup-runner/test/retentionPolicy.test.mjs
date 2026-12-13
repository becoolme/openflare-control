// Regression coverage for fail-closed retention resolution: the sweep must
// delete nothing when the authoritative plane settings cannot be confirmed,
// and may fall back to env defaults only when the plane confirms it predates
// the settings endpoint (404).
//
//   node --test apps/backup-runner/test/retentionPolicy.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolveRetentionPolicy } from '../lib/retentionPolicy.mjs'

const config = {
  retentionCount: 14,
  retentionDays: 0,
}

const failing =
  (status, message = 'boom') =>
  async () => {
    const error = new Error(message)
    error.status = status
    throw error
  }

test('a plane error fails closed: no policy, nothing may be deleted', async () => {
  const errors = []
  for (const status of [500, 502, undefined]) {
    const policy = await resolveRetentionPolicy(failing(status), config, (m) => errors.push(m))
    assert.equal(policy, null, `status ${status} must not yield a deletion policy`)
  }
  assert.ok(
    errors.some((m) => m.includes('failing closed')),
    `missing fail-closed operator log: ${errors}`
  )
})

test('a network-level failure (no status) fails closed too', async () => {
  const policy = await resolveRetentionPolicy(
    async () => {
      throw new Error('connect ETIMEDOUT')
    },
    config,
    () => {}
  )
  assert.equal(policy, null)
})

test('only a confirmed 404 licenses the env defaults', async () => {
  const policy = await resolveRetentionPolicy(failing(404), config, () => {})
  assert.equal(policy?.retentionCount, 14)
  assert.equal(policy?.retentionDays, 0)
  assert.equal(policy?.source, 'env')
})

test('plane settings win when the fetch succeeds', async () => {
  const policy = await resolveRetentionPolicy(
    async () => ({ settings: { retentionCount: 100, retentionDays: 3650 } }),
    config,
    () => {}
  )
  assert.equal(policy?.retentionCount, 100)
  assert.equal(policy?.retentionDays, 3650)
  assert.equal(policy?.source, 'plane')
})
