import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { materializeDeploymentEnv } from '../e2e-upgrade.mjs'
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
      track: 'stable',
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
  const rcChain = normalizeUpgradeChain({
    baseline: 'v1.2.3-rc.1',
    via: ['v1.2.3-rc.2', 'v1.2.4-rc.1'],
    candidate: 'v1.2.4-rc.2',
  })
  assert.deepEqual(rcChain.targets, ['v1.2.3-rc.2', 'v1.2.4-rc.1', 'v1.2.4-rc.2'])
  assert.equal(rcChain.track, 'rc')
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

function materializedEnvText(t, updateChannel) {
  const root = mkdtempSync(join(tmpdir(), 'openflare-upgrade-chain-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const checkoutDir = join(root, 'checkout')
  const configRoot = join(root, 'config')
  const envFile = join(configRoot, '.env')
  materializeDeploymentEnv({
    fixture: {
      envTemplate: {
        text: [
          'OPENFLARE_IMAGE_TAG=__VERSION__',
          'OPENFLARE_INSTALL_DIR=__INSTALL_DIR__',
          'OPENFLARE_CONFIG_ROOT=__CONFIG_ROOT__',
          'OPENFLARE_ENV_FILE=__ENV_FILE__',
          'OPENFLARE_TRAEFIK_STATIC_CONFIG=__TRAEFIK_STATIC_CONFIG__',
          'OPENFLARE_TRAEFIK_DYNAMIC_DIR=__TRAEFIK_DYNAMIC_DIR__',
          'OPENFLARE_BASE_DOMAIN=__BASE_DOMAIN__',
          'OPENFLARE_WORKER_BASE_DOMAIN=__WORKER_BASE_DOMAIN__',
          'OPENFLARE_CONSOLE_HOST=__CONSOLE_HOST__',
          'OPENFLARE_API_HOST=__API_HOST__',
          'OPENFLARE_ACME_EMAIL=__ACME_EMAIL__',
          '',
        ].join('\n'),
      },
      version: 'v1.2.3-rc.1',
      compose: { text: 'services: {}\n' },
    },
    checkoutDir,
    configRoot,
    envFile,
    ofctlPath: join(root, 'bin', 'ofctl'),
    updateChannel,
  })
  return readFileSync(envFile, 'utf8')
}

test('only rc upgrade chains materialize the rc updater channel', (t) => {
  assert.match(materializedEnvText(t, 'rc'), /^OPENFLARE_UPDATE_CHANNEL=rc$/m)
  assert.doesNotMatch(materializedEnvText(t, 'stable'), /^OPENFLARE_UPDATE_CHANNEL=/m)
})

test('the historical chain runner is valid and fails closed around the updater job engine', () => {
  const runner = fileURLToPath(new URL('../upgrade/chain-update-runner.mjs', import.meta.url))
  const syntax = spawnSync(process.execPath, ['--check', runner], { encoding: 'utf8' })
  assert.equal(syntax.status, 0, syntax.stderr)
  const source = readFileSync(runner, 'utf8')
  assert.match(source, /refusing to start .* already active/)
  assert.match(source, /interruptedBlockingJob\(\)/)
  assert.match(source, /interrupted updater job .* unacknowledged/)
  assert.match(source, /detectConfiguredVersion\(repoDir, composeFile, envFile, updateChannel\)/)
  assert.match(source, /versionTrack\(targetVersion\)/)
  assert.match(source, /stable and rc release trains are never mixed/)
  assert.match(source, /store\.create\(targetVersion\)/)
  assert.match(source, /performUpdate\(job, store/)
  assert.match(source, /updateChannelFromEnvText/)
  assert.match(source, /current\.status === 'QUEUED' \|\| current\.status === 'RUNNING'/)
  assert.match(source, /process\.exitCode = 1/)
})
