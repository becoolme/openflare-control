import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { RECONCILED_HOST_PATHS } from '../lib/all-in-one-reconcile-host-state.mjs'
import {
  composeHostPaths,
  doctorLabel,
  evaluateHostState,
  manifestHostPath,
  normalizeComposePath,
} from '../upgrade/host-state.mjs'

const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (path) => readFileSync(join(repo, path), 'utf8')
const readJson = (path) => JSON.parse(read(path))

function realInput() {
  return {
    census: readJson('scripts/upgrade/host-state.json'),
    compose: read('docker-compose.all-in-one.yml'),
    manifest: readJson('apps/updater/release-requirements.json'),
    envSources: readJson('scripts/upgrade/env-sources.json'),
    reconciled: RECONCILED_HOST_PATHS,
    doctor: read('scripts/install/lib/doctor.sh'),
    checkoutFileExists: (path) => existsSync(join(repo, path)),
  }
}

test('host-state.json matches compose, the manifest, env-sources, reconcile and doctor', () => {
  assert.deepEqual(evaluateHostState(realInput()), [])
})

test('every overlay host path is either declared or created by docker', () => {
  // Overlays only add short-form binds today; if one gains a
  // create_host_path: false bind or a file secret it must join the census.
  for (const overlay of [
    'docker-compose.all-in-one.containers.yml',
    'docker-compose.all-in-one.standalone-containers.yml',
  ]) {
    const census = readJson('scripts/upgrade/host-state.json')
    for (const path of composeHostPaths(read(overlay)).keys()) {
      assert.ok(Object.hasOwn(census.paths, path), `${overlay}: ${path} is not in host-state.json`)
    }
  }
})

test('normalizeComposePath strips compose defaults and required markers', () => {
  assert.equal(
    normalizeComposePath('${OPENFLARE_CONFIG_ROOT:-/var/lib/openflare}/acme-ca'),
    '${OPENFLARE_CONFIG_ROOT}/acme-ca'
  )
  assert.equal(normalizeComposePath('${A-x}/${B:?must be set}/${C}'), '${A}/${B}/${C}')
  assert.equal(normalizeComposePath('./relative/path'), './relative/path')
})

test('composeHostPaths keeps only paths docker will not create', () => {
  const paths = composeHostPaths(`
services:
  a:
    volumes:
      - ./short:/short
      - type: bind
        source: \${X:-/x}
        target: /x
      - type: bind
        source: \${Y:-/y}
        target: /y
        bind:
          create_host_path: false
      - type: volume
        source: named
        target: /named
secrets:
  env_secret:
    environment: TOKEN
  file_secret:
    file: \${Z:-./placeholder}
`)
  assert.deepEqual([...paths.keys()].sort(), ['${Y}', '${Z}'])
  assert.deepEqual([...paths.get('${Y}').kinds], ['bind'])
  assert.deepEqual([...paths.get('${Z}').kinds], ['secret'])
  assert.deepEqual([...paths.get('${Z}').raw], ['${Z:-./placeholder}'])
})

test('manifestHostPath and doctorLabel use the same keys as host-state.json', () => {
  assert.equal(
    manifestHostPath('secrets/database_url'),
    '${OPENFLARE_CONFIG_ROOT}/secrets/database_url'
  )
  assert.equal(
    manifestHostPath('${OPENFLARE_TRAEFIK_DYNAMIC_DIR}'),
    '${OPENFLARE_TRAEFIK_DYNAMIC_DIR}'
  )
  assert.equal(doctorLabel('${OPENFLARE_CONFIG_ROOT}/acme-ca'), 'acme-ca')
  assert.equal(doctorLabel('${OPENFLARE_TRAEFIK_STATIC_CONFIG}'), 'OPENFLARE_TRAEFIK_STATIC_CONFIG')
})

test('acme-ca is converged by reconcile, not left to the installer', () => {
  const { census } = realInput()
  assert.equal(census.paths['${OPENFLARE_CONFIG_ROOT}/acme-ca'].source, 'reconcile')
  assert.equal(census.paths['${OPENFLARE_CONFIG_ROOT}/acme-ca'].type, 'directory')
  assert.ok(RECONCILED_HOST_PATHS.includes('${OPENFLARE_CONFIG_ROOT}/acme-ca'))
})

test('the census is not part of the updater manifest, which older updaters parse with exact keys', () => {
  const manifest = readJson('apps/updater/release-requirements.json')
  assert.deepEqual(Object.keys(manifest).sort(), [
    'generatedSecrets',
    'reconcile',
    'requiredEnv',
    'requiredFiles',
    'schemaVersion',
  ])
})

// ----------------------------------------------------------------- failures

function mutate(fn) {
  const input = realInput()
  input.census = structuredClone(input.census)
  input.manifest = structuredClone(input.manifest)
  input.envSources = structuredClone(input.envSources)
  fn(input)
  return evaluateHostState(input)
}

function assertError(errors, pattern) {
  assert.ok(
    errors.some((error) => pattern.test(error)),
    `expected an error matching ${pattern}, got:\n${errors.join('\n')}`
  )
}

test('an undeclared compose host path fails', () => {
  const errors = mutate((input) => {
    delete input.census.paths['${OPENFLARE_CONFIG_ROOT}/acme-ca']
  })
  assertError(
    errors,
    /^\$\{OPENFLARE_CONFIG_ROOT\}\/acme-ca \(service traefik\): compose mounts it/
  )
})

test('a new create_host_path: false bind fails until declared', () => {
  const errors = mutate((input) => {
    input.compose = input.compose.replace(
      'services:\n',
      `services:
  newcomer:
    image: example
    volumes:
      - type: bind
        source: \${OPENFLARE_CONFIG_ROOT:-/var/lib/openflare}/new-dir
        target: /new
        bind:
          create_host_path: false
`
    )
  })
  assertError(errors, /new-dir \(service newcomer\): compose mounts it without creating it/)
})

test('a stale entry compose no longer mounts fails', () => {
  const errors = mutate((input) => {
    input.census.paths['${OPENFLARE_CONFIG_ROOT}/gone'] = {
      type: 'directory',
      source: 'reconcile',
      reason: 'x',
    }
    input.reconciled = [...input.reconciled, '${OPENFLARE_CONFIG_ROOT}/gone']
  })
  assertError(errors, /gone: compose no longer mounts it without creating it/)
})

test('schema problems fail', () => {
  const errors = mutate((input) => {
    input.census.schemaVersion = 2
    input.census.sources.extra = 'x'
    const entry = input.census.paths['${OPENFLARE_CONFIG_ROOT}/secrets/database_url']
    entry.type = 'socket'
    entry.enabledBy = 'X'
    entry.reason = ''
    input.census.paths['${OPENFLARE_CONFIG_ROOT}/acme-ca'].source = 'magic'
  })
  assertError(errors, /schemaVersion must be 1/)
  assertError(errors, /sources must be exactly required, reconcile, feature/)
  assertError(errors, /database_url: type must be file or directory/)
  assertError(errors, /database_url: field enabledBy is not valid for required/)
  assertError(errors, /database_url: reason is required/)
  assertError(errors, /acme-ca: unknown source "magic"/)
})

test('a secret declared as a directory fails', () => {
  const errors = mutate((input) => {
    input.census.paths['${OPENFLARE_CONFIG_ROOT}/secrets/postgres_password'].type = 'directory'
  })
  assertError(errors, /postgres_password: compose reads it as a secret file, so type must be file/)
})

test('a required entry must match a manifest requiredFiles path and type', () => {
  let errors = mutate((input) => {
    input.manifest.requiredFiles = input.manifest.requiredFiles.filter(
      (entry) => entry.path !== 'secrets/database_url'
    )
  })
  assertError(
    errors,
    /database_url: manifest secrets\/database_url is not in release-requirements.json/
  )

  errors = mutate((input) => {
    input.census.paths['${OPENFLARE_TRAEFIK_DYNAMIC_DIR}'].type = 'file'
  })
  assertError(
    errors,
    /OPENFLARE_TRAEFIK_DYNAMIC_DIR\}: type file disagrees with the manifest's directory/
  )
})

test('a required entry naming another manifest path needs a required env key', () => {
  const errors = mutate((input) => {
    input.envSources.keys.OPENFLARE_GIT_RUNNER_TOKEN_SOURCE.source = 'default'
  })
  assertError(
    errors,
    /OPENFLARE_GIT_RUNNER_TOKEN_SOURCE\}: names manifest secrets\/git_runner_token/
  )
})

test('a reconcile entry must be listed in RECONCILED_HOST_PATHS and vice versa', () => {
  let errors = mutate((input) => {
    input.reconciled = input.reconciled.filter((path) => !path.endsWith('/acme-ca'))
  })
  assertError(errors, /acme-ca: source reconcile, but RECONCILED_HOST_PATHS does not list it/)

  errors = mutate((input) => {
    input.reconciled = [...input.reconciled, '${OPENFLARE_CONFIG_ROOT}/secrets/database_url']
  })
  assertError(
    errors,
    /RECONCILED_HOST_PATHS .*database_url: host-state.json must declare it with source reconcile/
  )
})

test('a feature entry must match env-sources.json and fall back to a shipped placeholder', () => {
  let errors = mutate((input) => {
    input.census.paths['${OPENFLARE_BUILD_RUNNER_TOKEN_SOURCE}'].enabledBy =
      'OPENFLARE_ENABLE_GIT_DEPLOY'
  })
  assertError(
    errors,
    /env-sources.json must declare OPENFLARE_BUILD_RUNNER_TOKEN_SOURCE as a feature key enabled by OPENFLARE_ENABLE_GIT_DEPLOY/
  )

  errors = mutate((input) => {
    input.compose = input.compose.replaceAll(
      '${OPENFLARE_BUILD_RUNNER_TOKEN_SOURCE:-./scripts/install/builds-disabled-empty-secret}',
      '${OPENFLARE_BUILD_RUNNER_TOKEN_SOURCE:-/var/lib/openflare/secrets/build_runner_token}'
    )
  })
  assertError(
    errors,
    /BUILD_RUNNER_TOKEN_SOURCE\}: compose must fall back to a placeholder in the release checkout/
  )

  errors = mutate((input) => {
    input.checkoutFileExists = (path) => !path.endsWith('builds-disabled-empty-secret')
  })
  assertError(
    errors,
    /falls back to \.\/scripts\/install\/builds-disabled-empty-secret, which the release checkout does not ship/
  )

  errors = mutate((input) => {
    input.census.paths['${OPENFLARE_CONFIG_ROOT}/secrets/database_url'] = {
      type: 'file',
      source: 'feature',
      enabledBy: 'OPENFLARE_ENABLE_BUILDS',
      reason: 'x',
    }
  })
  assertError(errors, /database_url: a feature path must be exactly one \$\{VAR\}/)
})

test('required and reconcile entries must be checked by install.sh --doctor', () => {
  const errors = mutate((input) => {
    input.doctor = input.doctor.replace('"dir|reconcile|acme-ca|', '"dir|acme-ca|')
  })
  assertError(
    errors,
    /acme-ca: install.sh --doctor does not check it \(expected a "dir\|reconcile\|acme-ca\|"/
  )
})
