// Every feature switch whose new-install default can differ from what an
// existing install stored must declare what an upgrade does with it
// (scripts/upgrade/feature-defaults.json). Features kept off on upgrade must
// be named, with their enable command, by doctor and the console.
//
//   node --test scripts/test/upgrade-feature-defaults.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  enableCommand,
  evaluateFeatureDefaults,
  freshDefaultsSkipExistingInstalls,
  freshInstallDefaultSwitches,
  installerLongOptions,
} from '../upgrade/feature-defaults.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (path) => readFileSync(join(root, path), 'utf8')

function consoleSources() {
  const out = []
  const walk = (dir) => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const rel = join(dir, entry.name)
      if (entry.isDirectory()) walk(rel)
      else if (/\.(vue|ts)$/.test(entry.name)) out.push(read(rel))
    }
  }
  walk('apps/console/app/pages')
  walk('apps/console/app/components')
  return out.join('\n')
}

function realInput() {
  return {
    policies: JSON.parse(read('scripts/upgrade/feature-defaults.json')),
    sources: JSON.parse(read('scripts/upgrade/env-sources.json')),
    argsSh: read('scripts/install/lib/args.sh'),
    doctorSh: read('scripts/install/lib/doctor.sh'),
    console: consoleSources(),
    converge: [read('scripts/all-in-one-reconcile.mjs'), read('apps/updater/lib/update.mjs')].join(
      '\n'
    ),
  }
}

/** Real input with one feature policy changed. */
function withFeature(key, change) {
  const input = realInput()
  input.policies = structuredClone(input.policies)
  if (change === undefined) delete input.policies.features[key]
  else input.policies.features[key] = { ...input.policies.features[key], ...change }
  return input
}

const ARGS = `
installer_apply_fresh_install_feature_defaults() {
  INSTALLER_APPS_DEFAULTED=0
  [[ \${INSTALLER_RECONFIGURE:-0} != 1 ]] || return 0
  [[ ! -e \${OPENFLARE_ENV_FILE:-} ]] || return 0
  OPENFLARE_ENABLE_A=1
  local follow=\${OPENFLARE_ENABLE_A:-0}
  if x; then
    OPENFLARE_ENABLE_B=$follow
  else
    OPENFLARE_ENABLE_B=0
  fi
  OPENFLARE_ENABLE_C=0
}
`

test('the repository declares an upgrade policy for every feature switch, consistently', () => {
  assert.deepEqual(evaluateFeatureDefaults(realInput()), [])
})

test('today every feature switch keeps the stored value on upgrade', () => {
  const { features } = JSON.parse(read('scripts/upgrade/feature-defaults.json'))
  for (const [key, feature] of Object.entries(features)) {
    assert.equal(feature.upgrade, 'keep', key)
  }
})

test('freshInstallDefaultSwitches reads the switches the installer turns on for new installs', () => {
  assert.deepEqual([...freshInstallDefaultSwitches(ARGS)].sort(), [
    'OPENFLARE_ENABLE_A',
    'OPENFLARE_ENABLE_B',
  ])
  assert.deepEqual([...freshInstallDefaultSwitches(read('scripts/install/lib/args.sh'))].sort(), [
    'OPENFLARE_ENABLE_BUILDS',
    'OPENFLARE_ENABLE_CONTAINERS',
    'OPENFLARE_ENABLE_STANDALONE_CONTAINERS',
  ])
  assert.throws(() => freshInstallDefaultSwitches('nothing here'), /not found/)
})

test('freshDefaultsSkipExistingInstalls needs both the env-file and the reconfigure guard', () => {
  assert.equal(freshDefaultsSkipExistingInstalls(ARGS), true)
  assert.equal(
    freshDefaultsSkipExistingInstalls(ARGS.replace(/^.*OPENFLARE_ENV_FILE.*$/m, '')),
    false
  )
  assert.equal(
    freshDefaultsSkipExistingInstalls(ARGS.replace(/^.*INSTALLER_RECONFIGURE.*$/m, '')),
    false
  )
})

test('installerLongOptions lists the parser case labels', () => {
  const options = installerLongOptions(read('scripts/install/lib/args.sh'))
  for (const flag of ['--enable-containers', '--enable-standalone-containers', '--enable-builds']) {
    assert.ok(options.has(flag), flag)
  }
})

test('enableCommand adds required switches first and keeps the declared order', () => {
  const { features } = JSON.parse(read('scripts/upgrade/feature-defaults.json'))
  assert.equal(
    enableCommand(features, ['OPENFLARE_ENABLE_STANDALONE_CONTAINERS']),
    'install.sh --reconfigure --enable-containers --enable-standalone-containers'
  )
  assert.equal(
    enableCommand(features, [
      'OPENFLARE_ENABLE_BUILDS',
      'OPENFLARE_ENABLE_CONTAINERS',
      'OPENFLARE_ENABLE_STANDALONE_CONTAINERS',
    ]),
    'install.sh --reconfigure --enable-containers --enable-standalone-containers --enable-builds'
  )
})

test('the installer and console enable commands match the declared policy', () => {
  const { features } = JSON.parse(read('scripts/upgrade/feature-defaults.json'))
  const bundle = enableCommand(features, Object.keys(features))
  assert.match(
    read('scripts/install/lib/args.sh'),
    new RegExp(bundle.replace(/^install\.sh /, '').replace(/[.]/g, '\\.'))
  )
  assert.ok(read('scripts/install/lib/flow.sh').includes(bundle), 'install summary')
  const console = consoleSources()
  assert.ok(console.includes(enableCommand(features, ['OPENFLARE_ENABLE_STANDALONE_CONTAINERS'])))
  assert.ok(console.includes(enableCommand(features, ['OPENFLARE_ENABLE_CONTAINERS'])))
  assert.ok(console.includes(enableCommand(features, ['OPENFLARE_ENABLE_BUILDS'])))
})

test('a switch the installer turns on for new installs without a policy fails', () => {
  const errors = evaluateFeatureDefaults(withFeature('OPENFLARE_ENABLE_BUILDS'))
  assert.ok(
    errors.some((e) =>
      e.startsWith('OPENFLARE_ENABLE_BUILDS: a feature switch without an upgrade policy')
    ),
    errors.join('\n')
  )
})

test('an enabledBy switch without a policy fails even when new installs leave it off', () => {
  const errors = evaluateFeatureDefaults(withFeature('OPENFLARE_ENABLE_GIT_DEPLOY'))
  assert.ok(
    errors.some((e) => e.startsWith('OPENFLARE_ENABLE_GIT_DEPLOY: a feature switch without')),
    errors.join('\n')
  )
})

test('a fresh-install default that disagrees with the installer fails both ways', () => {
  let errors = evaluateFeatureDefaults(
    withFeature('OPENFLARE_ENABLE_BUILDS', { freshInstall: 'off' })
  )
  assert.ok(
    errors.some((e) => /OPENFLARE_ENABLE_BUILDS: .* turns it on for new installs/.test(e)),
    errors.join('\n')
  )
  errors = evaluateFeatureDefaults(
    withFeature('OPENFLARE_ENABLE_GIT_DEPLOY', {
      freshInstall: 'on',
      enable: '--enable-git-deploy',
    })
  )
  assert.ok(
    errors.some((e) => /OPENFLARE_ENABLE_GIT_DEPLOY: declared on for new installs but/.test(e)),
    errors.join('\n')
  )
})

test('unknown policy values, missing labels and missing reasons fail', () => {
  assert.ok(
    evaluateFeatureDefaults(withFeature('OPENFLARE_ENABLE_BUILDS', { upgrade: 'maybe' })).some(
      (e) => /upgrade must be one of/.test(e)
    )
  )
  assert.ok(
    evaluateFeatureDefaults(
      withFeature('OPENFLARE_ENABLE_BUILDS', { freshInstall: 'sometimes' })
    ).some((e) => /freshInstall must be one of/.test(e))
  )
  assert.ok(
    evaluateFeatureDefaults(withFeature('OPENFLARE_ENABLE_BUILDS', { label: '' })).some((e) =>
      /needs a label/.test(e)
    )
  )
  assert.ok(
    evaluateFeatureDefaults(withFeature('OPENFLARE_ENABLE_BUILDS', { reason: 'short' })).some((e) =>
      /needs a reason/.test(e)
    )
  )
  assert.ok(
    evaluateFeatureDefaults(
      withFeature('OPENFLARE_ENABLE_BUILDS', { requires: 'OPENFLARE_ENABLE_NOPE' })
    ).some((e) => /requires OPENFLARE_ENABLE_NOPE, which has no policy/.test(e))
  )
})

test('a policy for a key the installer does not write fails', () => {
  const input = realInput()
  input.policies = structuredClone(input.policies)
  input.policies.features.OPENFLARE_ENABLE_NOPE = {
    label: 'nope',
    freshInstall: 'off',
    upgrade: 'keep',
    reason: 'not a real switch at all',
  }
  assert.ok(
    evaluateFeatureDefaults(input).some((e) =>
      e.startsWith('OPENFLARE_ENABLE_NOPE: not an env key')
    )
  )
})

test('upgrade "enable" is refused while nothing converges the switch', () => {
  const errors = evaluateFeatureDefaults(
    withFeature('OPENFLARE_ENABLE_BUILDS', { upgrade: 'enable' })
  )
  assert.ok(
    errors.some((e) =>
      /OPENFLARE_ENABLE_BUILDS: upgrade "enable" needs reconcile or the updater/.test(e)
    ),
    errors.join('\n')
  )
  const input = withFeature('OPENFLARE_ENABLE_BUILDS', { upgrade: 'enable' })
  input.converge += '\n// upgrade-enables: OPENFLARE_ENABLE_BUILDS'
  assert.deepEqual(evaluateFeatureDefaults(input), [])
})

test('a feature kept off on upgrade needs a real installer option to enable it', () => {
  assert.ok(
    evaluateFeatureDefaults(withFeature('OPENFLARE_ENABLE_BUILDS', { enable: undefined })).some(
      (e) => /needs the installer option that enables it/.test(e)
    )
  )
  assert.ok(
    evaluateFeatureDefaults(
      withFeature('OPENFLARE_ENABLE_BUILDS', { enable: '--enable-everything' })
    ).some((e) => /--enable-everything is not an installer option/.test(e))
  )
})

test('a feature kept off on upgrade must be reported by doctor and shown in the console', () => {
  let input = realInput()
  input.doctorSh = input.doctorSh.replaceAll('--enable-builds', '--x')
  assert.ok(
    evaluateFeatureDefaults(input).some(
      (e) => e === 'OPENFLARE_ENABLE_BUILDS: doctor does not print --enable-builds'
    )
  )
  input = realInput()
  input.doctorSh = input.doctorSh.replaceAll('OPENFLARE_ENABLE_BUILDS', 'X')
  assert.ok(
    evaluateFeatureDefaults(input).some((e) =>
      /OPENFLARE_ENABLE_BUILDS: doctor does not report it/.test(e)
    )
  )
  input = realInput()
  input.console = input.console.replaceAll('--enable-standalone-containers', '--x')
  assert.ok(
    evaluateFeatureDefaults(input).some(
      (e) =>
        e ===
        'OPENFLARE_ENABLE_STANDALONE_CONTAINERS: the console does not show --enable-standalone-containers'
    )
  )
})

test('fresh-install defaults that also apply to existing installs fail while a feature is kept', () => {
  const input = realInput()
  input.argsSh = input.argsSh.replace('  [[ ! -e ${OPENFLARE_ENV_FILE:-} ]] || return 0\n', '')
  assert.ok(
    evaluateFeatureDefaults(input).some((e) => /must return early for an existing env file/.test(e))
  )
})
