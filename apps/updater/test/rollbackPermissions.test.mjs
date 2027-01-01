import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  LEGACY_ACME_CA_DIR_MODE,
  LEGACY_CONFIG_DIR_MODE,
  LEGACY_CONFIG_ROOT_MODE,
  LEGACY_ENV_FILE_MODE,
  LEGACY_SECRET_FILE_MODE,
  LEGACY_SECRETS_DIR_MODE,
  restoreLegacyConfigPermissions,
} from '../lib/rollbackPermissions.mjs'

const helperPath = fileURLToPath(new URL('../lib/rollbackPermissionsHelper.mjs', import.meta.url))
const mode = (path) => statSync(path).mode & 0o7777
const uid = process.getuid()

function makeLayout() {
  const dir = mkdtempSync(join(tmpdir(), 'openflare-rollback-permissions-'))
  const configRoot = join(dir, 'config')
  const envFile = join(configRoot, '.env')
  const secrets = join(configRoot, 'secrets')
  const config = join(configRoot, 'config')
  const dynamic = join(config, 'traefik-dynamic')
  const acmeCa = join(configRoot, 'acme-ca')
  mkdirSync(dynamic, { recursive: true })
  mkdirSync(secrets, { recursive: true })
  mkdirSync(acmeCa, { recursive: true })
  writeFileSync(envFile, 'OPENFLARE_IMAGE_TAG=v1.0.0\n', { mode: 0o600 })
  writeFileSync(join(secrets, 'cloudflare_zone_api_token'), 'zone-token\n', { mode: 0o600 })
  writeFileSync(join(secrets, 'postgres_password'), 'postgres-password\n', { mode: 0o600 })
  writeFileSync(join(config, 'traefik.yml'), 'providers: {}\n', { mode: 0o600 })
  writeFileSync(join(config, 'edge-routes.yml'), 'http: {}\n', { mode: 0o600 })
  writeFileSync(join(acmeCa, 'ca.pem'), 'certificate\n', { mode: 0o600 })
  for (const path of [
    envFile,
    join(secrets, 'cloudflare_zone_api_token'),
    join(secrets, 'postgres_password'),
    join(config, 'traefik.yml'),
    join(config, 'edge-routes.yml'),
    join(acmeCa, 'ca.pem'),
  ]) {
    chmodSync(path, 0o640)
  }
  chmodSync(configRoot, 0o770)
  chmodSync(secrets, 0o750)
  chmodSync(config, 0o775)
  chmodSync(dynamic, 0o775)
  chmodSync(acmeCa, 0o750)
  return {
    dir,
    configRoot,
    envFile,
    secrets,
    config,
    dynamic,
    acmeCa,
    edgeRoutes: join(config, 'edge-routes.yml'),
  }
}

test('restores legacy config ownership and modes without touching symlink targets', () => {
  const layout = makeLayout()
  try {
    const outside = join(layout.dir, 'outside-secret')
    writeFileSync(outside, 'outside\n', { mode: 0o600 })
    chmodSync(outside, 0o644)
    const link = join(layout.secrets, 'planted-link')
    symlinkSync(outside, link)

    const summary = restoreLegacyConfigPermissions({
      configRoot: layout.configRoot,
      envFile: layout.envFile,
      uid,
      warn: () => {},
    })

    assert.equal(mode(layout.envFile), LEGACY_ENV_FILE_MODE)
    assert.equal(mode(layout.configRoot), LEGACY_CONFIG_ROOT_MODE)
    assert.equal(mode(layout.secrets), LEGACY_SECRETS_DIR_MODE)
    assert.equal(mode(join(layout.secrets, 'cloudflare_zone_api_token')), LEGACY_SECRET_FILE_MODE)
    assert.equal(mode(join(layout.secrets, 'postgres_password')), LEGACY_SECRET_FILE_MODE)
    assert.equal(mode(layout.config), LEGACY_CONFIG_DIR_MODE)
    assert.equal(mode(layout.dynamic), LEGACY_CONFIG_DIR_MODE)
    assert.equal(mode(layout.acmeCa), LEGACY_ACME_CA_DIR_MODE)
    assert.equal(mode(layout.edgeRoutes), 0o640, 'config file modes are preserved')
    assert.equal(mode(join(layout.acmeCa, 'ca.pem')), 0o640, 'ACME CA file modes are preserved')
    assert.equal(mode(outside), 0o644, 'symlink target is untouched')
    assert.ok(lstatSync(link).isSymbolicLink())
    assert.ok(summary.skippedSymlinks >= 1)
    assert.equal(readFileSync(layout.envFile, 'utf8'), 'OPENFLARE_IMAGE_TAG=v1.0.0\n')
  } finally {
    chmodSync(layout.configRoot, 0o700)
    chmodSync(layout.secrets, 0o700)
    rmSync(layout.dir, { recursive: true, force: true })
  }
})

test('refuses symlinked config root or env file', () => {
  const layout = makeLayout()
  try {
    const linkConfig = join(layout.dir, 'config-link')
    symlinkSync(layout.configRoot, linkConfig)
    assert.throws(
      () =>
        restoreLegacyConfigPermissions({
          configRoot: linkConfig,
          envFile: layout.envFile,
          uid,
        }),
      /config root must not be a symlink/
    )

    const envLink = join(layout.dir, 'env-link')
    symlinkSync(layout.envFile, envLink)
    assert.throws(
      () =>
        restoreLegacyConfigPermissions({
          configRoot: layout.configRoot,
          envFile: envLink,
          uid,
        }),
      /authoritative env file must not be a symlink/
    )

    assert.throws(
      () =>
        restoreLegacyConfigPermissions({
          configRoot: '/',
          envFile: layout.envFile,
          uid,
        }),
      /normalized non-root path/
    )
    assert.throws(
      () =>
        restoreLegacyConfigPermissions({
          configRoot: layout.configRoot,
          envFile: layout.envFile,
          uid: -1,
        }),
      /non-negative integer/
    )
  } finally {
    chmodSync(layout.configRoot, 0o700)
    chmodSync(layout.secrets, 0o700)
    rmSync(layout.dir, { recursive: true, force: true })
  }
})

test('the helper entrypoint restores the tree and reports invalid configuration', () => {
  const layout = makeLayout()
  try {
    const ok = spawnSync(process.execPath, [helperPath], {
      encoding: 'utf8',
      env: {
        ...process.env,
        OPENFLARE_ROLLBACK_CONFIG_ROOT: layout.configRoot,
        OPENFLARE_ROLLBACK_ENV_FILE: layout.envFile,
        OPENFLARE_ROLLBACK_UID: String(uid),
      },
    })
    assert.equal(ok.status, 0, ok.stderr)
    assert.match(ok.stdout, /restored legacy config permissions/)
    assert.equal(mode(layout.configRoot), LEGACY_CONFIG_ROOT_MODE)
    assert.equal(mode(layout.envFile), LEGACY_ENV_FILE_MODE)
    assert.equal(mode(layout.secrets), LEGACY_SECRETS_DIR_MODE)

    const bad = spawnSync(process.execPath, [helperPath], {
      encoding: 'utf8',
      env: {
        ...process.env,
        OPENFLARE_ROLLBACK_CONFIG_ROOT: layout.configRoot,
        OPENFLARE_ROLLBACK_ENV_FILE: layout.envFile,
        OPENFLARE_ROLLBACK_UID: 'not-a-uid',
      },
    })
    assert.equal(bad.status, 1)
    assert.match(bad.stderr, /OPENFLARE_ROLLBACK_UID must be a non-negative integer/)
  } finally {
    chmodSync(layout.configRoot, 0o700)
    chmodSync(layout.secrets, 0o700)
    rmSync(layout.dir, { recursive: true, force: true })
  }
})

test('restores ownership to the requested updater uid', { skip: uid !== 0 }, () => {
  const layout = makeLayout()
  try {
    restoreLegacyConfigPermissions({
      configRoot: layout.configRoot,
      envFile: layout.envFile,
      uid: 1000,
    })
    assert.equal(statSync(layout.configRoot).uid, 1000)
    assert.equal(statSync(layout.envFile).uid, 1000)
    assert.equal(statSync(layout.secrets).uid, 1000)
    assert.equal(statSync(layout.dynamic).uid, 1000)
    assert.equal(statSync(join(layout.secrets, 'postgres_password')).uid, 1000)
  } finally {
    rmSync(layout.dir, { recursive: true, force: true })
  }
})
