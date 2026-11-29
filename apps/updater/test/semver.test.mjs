import test from 'node:test'
import assert from 'node:assert/strict'
import {
  compareStableVersions,
  isStableVersion,
  latestStableVersion,
  sortStableVersions,
} from '../lib/semver.mjs'

test('accepts only strict stable semver release tags', () => {
  for (const tag of ['v0.7.4', 'v1.0.0', 'v12.30.99']) {
    assert.equal(isStableVersion(tag), true, tag)
  }
  for (const tag of ['latest', '0.7.4', 'v0.7.4-rc.1', 'v01.2.3', 'v1.2', 'v1.2.3.4']) {
    assert.equal(isStableVersion(tag), false, tag)
  }
})

test('sorts versions numerically rather than lexicographically', () => {
  assert.deepEqual(sortStableVersions(['v0.10.0', 'v0.7.4', 'v1.0.0']), [
    'v0.7.4',
    'v0.10.0',
    'v1.0.0',
  ])
  assert.equal(latestStableVersion(['v0.10.0', 'v0.7.4', 'dev-x']), 'v0.10.0')
  assert.equal(compareStableVersions('v0.10.0', 'v0.7.4'), 1)
})
