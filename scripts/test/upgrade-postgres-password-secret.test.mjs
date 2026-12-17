import test from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { materializeDeploymentEnv } from '../e2e-upgrade.mjs'
import {
  assertPostgresPasswordSecretMaterialized,
  postgresPasswordSecretPath,
} from '../upgrade/postgres-password-secret.mjs'

function tempRoot(t) {
  const dir = mkdtempSync(join(tmpdir(), 'openflare-upgrade-postgres-secret-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function envTemplate() {
  return [
    '# upgrade fixture',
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
    'POSTGRES_PASSWORD=__SECRET__',
    'PLANE_ADMIN_TOKEN=__SECRET__',
    '',
  ].join('\n')
}

test('baseline deployment materialization leaves postgres_password absent', (t) => {
  const root = tempRoot(t)
  const checkoutDir = join(root, 'checkout')
  const configRoot = join(root, 'config')
  const envFile = join(configRoot, '.env')
  const env = materializeDeploymentEnv({
    fixture: {
      envTemplate: { text: envTemplate() },
      version: 'v1.2.3',
      compose: { text: 'services: {}\n' },
    },
    checkoutDir,
    configRoot,
    envFile,
    ofctlPath: join(root, 'bin', 'ofctl'),
  })

  assert.equal(existsSync(postgresPasswordSecretPath(configRoot)), false)
  assert.equal(existsSync(join(configRoot, 'secrets', 'database_url')), true)
  assert.match(readFileSync(envFile, 'utf8'), /^POSTGRES_PASSWORD=/m)
  assert.equal(typeof env.secretValues.get('POSTGRES_PASSWORD'), 'string')
  assert.equal(env.secretValues.get('POSTGRES_PASSWORD').length, 48)
})

test('materialized postgres_password assertion accepts exact content and mode 0600', (t) => {
  const root = tempRoot(t)
  const configRoot = join(root, 'config')
  const secretPath = postgresPasswordSecretPath(configRoot)
  mkdirSync(join(configRoot, 'secrets'), { recursive: true })
  writeFileSync(secretPath, 'exact-test-password', { mode: 0o600 })
  chmodSync(secretPath, 0o600)

  assert.deepEqual(
    assertPostgresPasswordSecretMaterialized({
      configRoot,
      expectedPassword: 'exact-test-password',
    }),
    { path: secretPath, mode: 0o600 }
  )
})

test('materialized postgres_password assertion rejects missing, malformed and wrong files', (t) => {
  const root = tempRoot(t)
  const configRoot = join(root, 'config')
  const secretPath = postgresPasswordSecretPath(configRoot)
  mkdirSync(join(configRoot, 'secrets'), { recursive: true })

  assert.throws(
    () =>
      assertPostgresPasswordSecretMaterialized({ configRoot, expectedPassword: 'expected-secret' }),
    /was not materialized/
  )

  writeFileSync(secretPath, 'expected-secret', { mode: 0o600 })
  chmodSync(secretPath, 0o640)
  assert.throws(
    () =>
      assertPostgresPasswordSecretMaterialized({ configRoot, expectedPassword: 'expected-secret' }),
    /mode is 640 \(gid \d+\), expected 600 or 640 with the state group 10002/
  )

  chmodSync(secretPath, 0o600)
  writeFileSync(secretPath, 'different-secret')
  assert.throws(
    () =>
      assertPostgresPasswordSecretMaterialized({ configRoot, expectedPassword: 'expected-secret' }),
    /content does not match POSTGRES_PASSWORD/
  )
  assert.equal(
    (() => {
      try {
        assertPostgresPasswordSecretMaterialized({
          configRoot,
          expectedPassword: 'expected-secret',
        })
      } catch (error) {
        return (
          error.message.includes('different-secret') || error.message.includes('expected-secret')
        )
      }
      return false
    })(),
    false,
    'password values must not appear in mismatch errors'
  )

  rmSync(secretPath)
  const target = join(root, 'target')
  writeFileSync(target, 'expected-secret', { mode: 0o600 })
  symlinkSync(target, secretPath)
  assert.throws(
    () =>
      assertPostgresPasswordSecretMaterialized({ configRoot, expectedPassword: 'expected-secret' }),
    /not a regular file/
  )
})
