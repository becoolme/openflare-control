import test from 'node:test'
import assert from 'node:assert/strict'
import {
  compareReleaseChainTags,
  normalizeUpgradeChain,
  parseUpgradeChainValue,
} from '../upgrade/chain.mjs'

test('upgrade chain targets are the intermediate releases followed by the candidate', () => {
  assert.deepEqual(
    normalizeUpgradeChain({ baseline: 'v1.0.0', via: ['v1.1.0'], candidate: 'v1.2.0' }),
    {
      baseline: 'v1.0.0',
      candidate: 'v1.2.0',
      via: ['v1.1.0'],
      hops: ['v1.0.0', 'v1.1.0', 'v1.2.0'],
      targets: ['v1.1.0', 'v1.2.0'],
    }
  )
  assert.deepEqual(normalizeUpgradeChain({ baseline: 'v1.1.0', candidate: 'v1.2.0' }).targets, [
    'v1.2.0',
  ])
})

test('upgrade chain ordering follows semantic release order including rc tags', () => {
  assert.equal(compareReleaseChainTags('v1.2.3', 'v1.2.10'), -1)
  assert.equal(compareReleaseChainTags('v1.2.3-rc.2', 'v1.2.3-rc.10'), -1)
  assert.equal(compareReleaseChainTags('v1.2.3-rc.10', 'v1.2.3'), -1)
  assert.equal(compareReleaseChainTags('v1.2.3', 'v1.2.3'), 0)
  assert.deepEqual(
    normalizeUpgradeChain({
      baseline: 'v1.2.3-rc.1',
      via: ['v1.2.3-rc.2', 'v1.2.3'],
      candidate: 'v1.2.4',
    }).targets,
    ['v1.2.3-rc.2', 'v1.2.3', 'v1.2.4']
  )
})

test('comma-separated --via values trim whitespace and drop empty items', () => {
  assert.deepEqual(parseUpgradeChainValue(' v1.1.0, ,v1.2.0 '), ['v1.1.0', 'v1.2.0'])
  assert.deepEqual(parseUpgradeChainValue(''), [])
})

test('upgrade chain rejects transposed, repeated and malformed releases', () => {
  for (const [input, pattern] of [
    [
      { baseline: 'v1.2.0', via: ['v1.1.0'], candidate: 'v1.3.0' },
      /v1\.2\.0 is not before v1\.1\.0/,
    ],
    [{ baseline: 'v1.1.0', via: ['v1.2.0'], candidate: 'v1.2.0' }, /repeats release v1\.2\.0/],
    [{ baseline: 'v1.1.0', candidate: 'candidate' }, /vX\.Y\.Z/],
    [{ baseline: 'v1.1.0', via: ['v1.2.0-beta'], candidate: 'v1.3.0' }, /vX\.Y\.Z/],
  ]) {
    assert.throws(() => normalizeUpgradeChain(input), pattern)
  }
})
