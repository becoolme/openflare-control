// Every env key the installer writes must have a declared, automatic upgrade
// path (scripts/upgrade/env-sources.json), consistent with the installer,
// compose, reconcile and the updater release manifest.
//
//   node --test scripts/test/upgrade-env-sources.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  evaluateEnvSources,
  parseBashArray,
  renderedKeyConditions,
} from '../upgrade/env-sources.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (path) => readFileSync(join(root, path), 'utf8')

function realInput() {
  return {
    sources: JSON.parse(read('scripts/upgrade/env-sources.json')),
    configSh: read('scripts/install/lib/config.sh'),
    manifest: JSON.parse(read('apps/updater/release-requirements.json')),
    compose: read('docker-compose.all-in-one.yml'),
    overlays: [
      read('docker-compose.all-in-one.containers.yml'),
      read('docker-compose.all-in-one.standalone-containers.yml'),
    ],
    reconcile: [
      read('scripts/all-in-one-reconcile.mjs'),
      read('scripts/lib/all-in-one-reconcile-ingress.mjs'),
    ].join('\n'),
    fixture: read('scripts/upgrade/fixture.mjs'),
    setup: read('scripts/all-in-one-setup.mjs'),
  }
}

/** Deep-copy the sources so a case can mutate one declaration. */
function withSources(input, mutate) {
  const sources = structuredClone(input.sources)
  mutate(sources.keys)
  return { ...input, sources }
}

test('every installer-written env key has a consistent automatic upgrade source', () => {
  assert.deepEqual(evaluateEnvSources(realInput()), [])
})

test('the record covers both installer key lists and every rendered key', () => {
  const input = realInput()
  const declared = new Set(Object.keys(input.sources.keys))
  for (const name of ['INSTALLER_ENV_KNOWN_KEY_LIST', 'INSTALLER_BUILTIN_SECRET_KEY_LIST']) {
    const keys = parseBashArray(input.configSh, name)
    assert.ok(keys.length > 5, `${name} parsed`)
    for (const key of keys) assert.ok(declared.has(key), `${key} declared`)
  }
  const rendered = renderedKeyConditions(input.configSh)
  assert.ok(rendered.size > 50, 'render_env_content writes parsed')
})

test('a new installer key without a declared upgrade source fails', () => {
  const input = realInput()
  const configSh = input.configSh.replace(
    'INSTALLER_ENV_KNOWN_KEY_LIST=(\n',
    'INSTALLER_ENV_KNOWN_KEY_LIST=(\n  OPENFLARE_NEW_FEATURE_FLAG\n'
  )
  assert.notEqual(configSh, input.configSh)
  const errors = evaluateEnvSources({ ...input, configSh })
  assert.ok(
    errors.some((error) => error.startsWith('OPENFLARE_NEW_FEATURE_FLAG: the installer writes it'))
  )
})

test('a stale declaration fails', () => {
  const input = withSources(realInput(), (keys) => {
    keys.OPENFLARE_REMOVED_KEY = { source: 'default', reason: 'Removed long ago, kept by mistake.' }
  })
  assert.ok(
    evaluateEnvSources(input).some((error) => error.startsWith('OPENFLARE_REMOVED_KEY: declared'))
  )
})

test('an installer-generated secret declared as a default fails', () => {
  const input = realInput()
  const secret = parseBashArray(input.configSh, 'INSTALLER_BUILTIN_SECRET_KEY_LIST').find(
    (key) => input.sources.keys[key].source === 'generated'
  )
  assert.ok(secret, 'at least one secret is generated on upgrade')
  const errors = evaluateEnvSources(
    withSources(input, (keys) => {
      keys[secret] = { source: 'default', reason: 'Pretend the compose fallback is fine.' }
    })
  )
  assert.ok(errors.some((error) => error.includes('must be required or generated')))
  assert.ok(errors.some((error) => error.includes('generates it, so declare it generated')))
})

test('a generated secret missing from the manifest fails', () => {
  const input = realInput()
  const secret = Object.entries(input.sources.keys).find(
    ([, entry]) => entry.source === 'generated'
  )[0]
  const manifest = {
    ...input.manifest,
    generatedSecrets: input.manifest.generatedSecrets.filter((entry) => entry.key !== secret),
  }
  assert.ok(
    evaluateEnvSources({ ...input, manifest }).some((error) =>
      error.startsWith(`${secret} (generated): not in release-requirements.json generatedSecrets`)
    )
  )
})

test('a default key that compose requires fails', () => {
  const input = realInput()
  const compose = `${input.compose}\n# appended\nx-probe:\n  value: \${OF_PORT:?must be set}\n`
  assert.ok(
    evaluateEnvSources({ ...input, compose }).some((error) =>
      error.startsWith('OF_PORT (default): compose requires a value')
    )
  )
})

test('a feature key written outside its switch block fails', () => {
  const input = withSources(realInput(), (keys) => {
    keys.PLANE_IMAGE_BUILDS = {
      ...keys.PLANE_IMAGE_BUILDS,
      enabledBy: 'OPENFLARE_ENABLE_CONTAINERS',
    }
  })
  assert.ok(
    evaluateEnvSources(input).some((error) =>
      error.startsWith('PLANE_IMAGE_BUILDS (feature): render_env_content writes it outside')
    )
  )
})

test('an installer-only key that compose interpolates fails', () => {
  const input = realInput()
  const compose = `${input.compose}\nx-probe:\n  value: \${OPENFLARE_UPDATE_CHANNEL:-stable}\n`
  assert.ok(
    evaluateEnvSources({ ...input, compose }).some((error) =>
      error.startsWith('OPENFLARE_UPDATE_CHANNEL (installer): compose interpolates it')
    )
  )
})

test('a derived key reconcile never mentions fails', () => {
  const input = realInput()
  const reconcile = input.reconcile.replaceAll('OF_DOCKER_SOCKET_GID', 'REDACTED')
  assert.ok(
    evaluateEnvSources({ ...input, reconcile }).some((error) =>
      error.startsWith('OF_DOCKER_SOCKET_GID (derived): reconcile does not mention it')
    )
  )
})

test('manifest-derived setup and fixture secret coverage cannot silently disappear', () => {
  const input = realInput()
  const withoutSetupPlanner = evaluateEnvSources({
    ...input,
    setup: input.setup.replaceAll('planGeneratedSecrets', 'missingGeneratedSecretPlanner'),
  })
  assert.ok(
    withoutSetupPlanner.some((error) =>
      error.startsWith('PLANE_ADMIN_TOKEN (generated): all-in-one-setup.mjs does not generate it')
    ),
    withoutSetupPlanner.join('\n')
  )

  const withoutFixtureDerivation = evaluateEnvSources({
    ...input,
    fixture: input.fixture.replaceAll('secretEnvKeys', 'disabledSecretEnvKeys'),
  })
  assert.ok(
    withoutFixtureDerivation.some((error) =>
      error.startsWith(
        'POSTGRES_PASSWORD (required): missing from the upgrade fixture secret materialization'
      )
    ),
    withoutFixtureDerivation.join('\n')
  )
})
