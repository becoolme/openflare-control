import test from 'node:test'
import assert from 'node:assert/strict'
import {
  compareReleaseVersions,
  compareStableVersions,
  isReleaseVersion,
  isStableVersion,
  isVersionInChannel,
  latestStableVersion,
  sortReleaseVersions,
  sortStableVersions,
  versionTrack,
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

test('rc release coordinates are strict, ordered numerically, and channel-scoped', () => {
  for (const tag of ['v0.8.0-rc.1', 'v1.2.3-rc.10']) {
    assert.equal(isReleaseVersion(tag), true, tag)
    assert.equal(versionTrack(tag), 'rc')
    assert.equal(isVersionInChannel(tag, 'rc'), true, tag)
    assert.equal(isVersionInChannel(tag, 'stable'), false, tag)
  }
  for (const tag of ['v1.2.3-rc.01', 'v1.2.3-beta.1', 'v1.2.3-rc.x', 'v1.2.3+build']) {
    assert.equal(isReleaseVersion(tag), false, tag)
  }
  assert.equal(versionTrack('v1.2.3'), 'stable')
  assert.equal(compareReleaseVersions('v1.2.3-rc.9', 'v1.2.3-rc.10'), -1)
  assert.equal(compareReleaseVersions('v1.2.3-rc.10', 'v1.2.3'), -1)
  assert.equal(compareReleaseVersions('v1.2.3', 'v1.2.4-rc.1'), -1)
  assert.deepEqual(sortReleaseVersions(['v1.2.3', 'v1.2.4-rc.10', 'v1.2.4-rc.9'], 'asc', 'rc'), [
    'v1.2.3',
    'v1.2.4-rc.9',
    'v1.2.4-rc.10',
  ])
  assert.deepEqual(sortReleaseVersions(['v1.2.3', 'v1.2.4-rc.1'], 'asc', 'stable'), ['v1.2.3'])
})
