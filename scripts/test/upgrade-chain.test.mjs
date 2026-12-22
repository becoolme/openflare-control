import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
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
      via: ['v1.2.3-rc.2', 'v1.2.4-rc.1'],
      candidate: 'v1.2.4-rc.2',
    }).targets,
    ['v1.2.3-rc.2', 'v1.2.4-rc.1', 'v1.2.4-rc.2']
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
    [
      { baseline: 'v1.2.3-rc.1', via: ['v1.2.3'], candidate: 'v1.2.4' },
      /must stay within one release train/,
    ],
  ]) {
    assert.throws(() => normalizeUpgradeChain(input), pattern)
  }
})

test('the historical chain runner is valid and fails closed around the updater job engine', () => {
  const runner = fileURLToPath(new URL('../upgrade/chain-update-runner.mjs', import.meta.url))
  const syntax = spawnSync(process.execPath, ['--check', runner], { encoding: 'utf8' })
  assert.equal(syntax.status, 0, syntax.stderr)
  const source = readFileSync(runner, 'utf8')
  assert.match(source, /refusing to start .* already active/)
  assert.match(source, /store\.create\(targetVersion\)/)
  assert.match(source, /performUpdate\(job, store/)
  assert.match(source, /updateChannelFromEnvText/)
  assert.match(source, /current\.status === 'QUEUED' \|\| current\.status === 'RUNNING'/)
  assert.match(source, /process\.exitCode = 1/)
})
