// Behavioral regression coverage for all-in-one-setup secret file
// permissions: freshly generated credentials must never be published under
// a permissive inherited .env mode (on either the --upgrade-env or the
// full-rewrite path), and the database_url/postgres_password secret files
// must be owner-only even when they pre-existed with group/other bits.
//
//   node --test scripts/test/all-in-one-setup.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const setupSource = join(root, 'scripts', 'all-in-one-setup.mjs')

// The script roots itself at its own location, so copy it into a fixture
// checkout layout instead of letting it anywhere near the real tree.
function fixtureCheckout(envMode = 0o600) {
  const dir = mkdtempSync(join(tmpdir(), 'openflare-aio-setup-'))
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  mkdirSync(join(dir, 'packages', 'control'), { recursive: true })
  mkdirSync(join(dir, 'apps', 'updater', 'lib'), { recursive: true })
  cpSync(setupSource, join(dir, 'scripts', 'all-in-one-setup.mjs'))
  cpSync(
    join(root, 'apps', 'updater', 'release-requirements.json'),
    join(dir, 'apps', 'updater', 'release-requirements.json')
  )
  for (const name of ['envFile.mjs', 'releaseRequirements.mjs']) {
    cpSync(join(root, 'apps', 'updater', 'lib', name), join(dir, 'apps', 'updater', 'lib', name))
  }
  writeFileSync(join(dir, 'packages', 'control', 'package.json'), '{"version":"0.15.2"}\n')
  writeFileSync(
    join(dir, '.env'),
    'POSTGRES_PASSWORD=fixture-password\nOF_CACHE_PURGE_TOKEN=existing\n',
    { mode: envMode }
  )
  chmodSync(join(dir, '.env'), envMode)
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

function runSetup(dir, ...args) {
  return spawnSync('node', [join(dir, 'scripts', 'all-in-one-setup.mjs'), ...args], {
    encoding: 'utf8',
    timeout: 30_000,
  })
}

function runUpgrade(dir) {
  return runSetup(dir, '--upgrade-env')
}

test('a permissive .env is tightened before secret additions are published', () => {
  const f = fixtureCheckout(0o644)
  try {
    const r = runUpgrade(f.dir)
    assert.equal(r.status, 0, `stdout: ${r.stdout}\nstderr: ${r.stderr}`)
    const mode = statSync(join(f.dir, '.env')).mode & 0o777
    assert.equal(mode & 0o077, 0, `group/other bits survived in mode ${mode.toString(8)}`)
    assert.match(readFileSync(join(f.dir, '.env'), 'utf8'), /OF_R2_SECRET_KEY=[0-9a-f]{64}/)
    assert.match(r.stdout + r.stderr, /tightened .*permissions/)
    const dbMode = statSync(join(f.dir, '.aio-config', 'secrets', 'database_url')).mode & 0o777
    assert.equal(dbMode & 0o077, 0)
  } finally {
    f.cleanup()
  }
})

test('--upgrade-env backfills exactly the manifest-generated secrets add-only', () => {
  const f = fixtureCheckout(0o600)
  try {
    const r = runUpgrade(f.dir)
    assert.equal(r.status, 0, `stdout: ${r.stdout}\nstderr: ${r.stderr}`)
    const manifest = JSON.parse(
      readFileSync(join(root, 'apps', 'updater', 'release-requirements.json'), 'utf8')
    )
    const envText = readFileSync(join(f.dir, '.env'), 'utf8')
    for (const entry of manifest.generatedSecrets) {
      if (entry.key === 'OF_CACHE_PURGE_TOKEN') {
        assert.match(envText, /^OF_CACHE_PURGE_TOKEN=existing$/m, 'existing values are preserved')
        continue
      }
      assert.match(
        envText,
        new RegExp(`^${entry.key}=[0-9a-f]{${entry.length}}$`, 'm'),
        `${entry.key} was not backfilled at its manifest length`
      )
    }
    for (const key of ['PLANE_SIGNING_SECRET', 'PLANE_SECRETS_KEY']) {
      assert.doesNotMatch(
        envText,
        new RegExp(`^${key}=`, 'm'),
        `${key} protects existing data and must not be invented on upgrade`
      )
    }

    const second = runUpgrade(f.dir)
    assert.equal(second.status, 0, `stdout: ${second.stdout}\nstderr: ${second.stderr}`)
    assert.equal(
      readFileSync(join(f.dir, '.env'), 'utf8'),
      envText,
      'a second --upgrade-env run must not rotate values or duplicate advice comments'
    )
    assert.match(second.stdout + second.stderr, /no changes made/)
  } finally {
    f.cleanup()
  }
})

test('--upgrade-env preserves an explicit empty traffic analytics opt-out', () => {
  const f = fixtureCheckout(0o600)
  try {
    const envPath = join(f.dir, '.env')
    writeFileSync(envPath, `${readFileSync(envPath, 'utf8')}OF_TRAFFIC_ANALYTICS_TOKEN=\n`, {
      mode: 0o600,
    })
    const r = runUpgrade(f.dir)
    assert.equal(r.status, 0, `stdout: ${r.stdout}\nstderr: ${r.stderr}`)
    assert.match(
      readFileSync(envPath, 'utf8'),
      /^OF_TRAFFIC_ANALYTICS_TOKEN=$/m,
      'an explicit empty assignment is operator state, not a missing key'
    )
  } finally {
    f.cleanup()
  }
})

test('a pre-existing permissive database_url is rewritten owner-only', () => {
  const f = fixtureCheckout(0o600)
  try {
    // plant the permissive secret file the first --upgrade-env run would
    // otherwise silently preserve: writeFileSync's mode is creation-only
    mkdirSync(join(f.dir, '.aio-config', 'secrets'), { recursive: true })
    writeFileSync(join(f.dir, '.aio-config', 'secrets', 'database_url'), 'postgresql://leaked\n')
    chmodSync(join(f.dir, '.aio-config', 'secrets', 'database_url'), 0o644)
    const r = runUpgrade(f.dir)
    assert.equal(r.status, 0, `stdout: ${r.stdout}\nstderr: ${r.stderr}`)
    const mode = statSync(join(f.dir, '.aio-config', 'secrets', 'database_url')).mode & 0o777
    assert.equal(mode & 0o077, 0, `database_url stayed permissive at mode ${mode.toString(8)}`)
    assert.match(
      readFileSync(join(f.dir, '.aio-config', 'secrets', 'database_url'), 'utf8'),
      /^postgresql:\/\/of:fixture-password@/
    )
  } finally {
    f.cleanup()
  }
})

test('a full rewrite under --force does not keep a permissive .env mode', () => {
  const f = fixtureCheckout(0o644)
  try {
    // also plant a permissive database_url so the rewrite must repair both
    // secret files it publishes, not only the .env
    mkdirSync(join(f.dir, '.aio-config', 'secrets'), { recursive: true })
    writeFileSync(join(f.dir, '.aio-config', 'secrets', 'database_url'), 'postgresql://leaked\n')
    chmodSync(join(f.dir, '.aio-config', 'secrets', 'database_url'), 0o644)
    const r = runSetup(f.dir, '--force')
    assert.equal(r.status, 0, `stdout: ${r.stdout}\nstderr: ${r.stderr}`)
    const envText = readFileSync(join(f.dir, '.env'), 'utf8')
    const mode = statSync(join(f.dir, '.env')).mode & 0o777
    assert.equal(mode, 0o600, `.env kept mode ${mode.toString(8)} after a full rewrite`)
    assert.match(envText, /PLANE_SIGNING_SECRET=[0-9a-f]{64}/)
    const password = /^POSTGRES_PASSWORD=([0-9a-f]{32})$/m.exec(envText)
    assert.ok(password, 'rewritten .env is missing its generated Postgres password')
    const dbMode = statSync(join(f.dir, '.aio-config', 'secrets', 'database_url')).mode & 0o777
    assert.equal(dbMode, 0o600, `database_url kept mode ${dbMode.toString(8)}`)
    assert.equal(
      readFileSync(join(f.dir, '.aio-config', 'secrets', 'database_url'), 'utf8'),
      `postgresql://of:${password[1]}@postgres:5432/of_plane`
    )
  } finally {
    f.cleanup()
  }
})

test('a --force rewrite of a read-only .env succeeds and leaves it owner-only', () => {
  // tightening only after writing would fail here: a read-only pre-existing
  // file cannot be overwritten until its mode is tightened first
  const f = fixtureCheckout(0o444)
  try {
    const r = runSetup(f.dir, '--force')
    assert.equal(r.status, 0, `stdout: ${r.stdout}\nstderr: ${r.stderr}`)
    assert.equal(statSync(join(f.dir, '.env')).mode & 0o777, 0o600)
    assert.match(readFileSync(join(f.dir, '.env'), 'utf8'), /PLANE_ADMIN_TOKEN=[0-9a-f]{64}/)
  } finally {
    f.cleanup()
  }
})

test('a freshly created .env is owner-only', () => {
  const f = fixtureCheckout(0o600)
  try {
    rmSync(join(f.dir, '.env'))
    const r = runSetup(f.dir, '--force')
    assert.equal(r.status, 0, `stdout: ${r.stdout}\nstderr: ${r.stderr}`)
    assert.equal(statSync(join(f.dir, '.env')).mode & 0o777, 0o600)
    const envText = readFileSync(join(f.dir, '.env'), 'utf8')
    const manifest = JSON.parse(
      readFileSync(join(root, 'apps', 'updater', 'release-requirements.json'), 'utf8')
    )
    for (const entry of manifest.generatedSecrets) {
      assert.match(
        envText,
        new RegExp(`^${entry.key}=[0-9a-f]{${entry.length}}$`, 'm'),
        `fresh setup did not generate ${entry.key} at its manifest length`
      )
    }
    const password = /^POSTGRES_PASSWORD=([0-9a-f]{32})$/m.exec(envText)
    assert.ok(password, 'fresh .env is missing its generated Postgres password')
    const postgresSecret = join(f.dir, '.aio-config', 'secrets', 'postgres_password')
    assert.equal(readFileSync(postgresSecret, 'utf8'), password[1])
    assert.equal(statSync(postgresSecret).mode & 0o777, 0o600)
    assert.equal(
      readFileSync(join(f.dir, '.aio-config', 'secrets', 'database_url'), 'utf8'),
      `postgresql://of:${password[1]}@postgres:5432/of_plane`
    )
    assert.match(r.stdout, /\/secrets\/postgres_password \(mode 0600\)/)
  } finally {
    f.cleanup()
  }
})

test('--upgrade-env repairs a permissive postgres_password secret file', () => {
  const f = fixtureCheckout(0o600)
  try {
    mkdirSync(join(f.dir, '.aio-config', 'secrets'), { recursive: true })
    const secret = join(f.dir, '.aio-config', 'secrets', 'postgres_password')
    writeFileSync(secret, 'leaked\n')
    chmodSync(secret, 0o644)
    const r = runUpgrade(f.dir)
    assert.equal(r.status, 0, `stdout: ${r.stdout}\nstderr: ${r.stderr}`)
    assert.equal(statSync(secret).mode & 0o077, 0)
    assert.equal(readFileSync(secret, 'utf8'), 'fixture-password')
  } finally {
    f.cleanup()
  }
})

test('fresh-setup next hints put the hello proof before the optional DNS step', () => {
  const f = fixtureCheckout(0o600)
  try {
    rmSync(join(f.dir, '.env'))
    const r = runSetup(f.dir)
    assert.equal(r.status, 0, `stdout: ${r.stdout}\nstderr: ${r.stderr}`)
    const hello = r.stdout.indexOf('hello-all-in-one.mjs')
    const dns = r.stdout.indexOf('all-in-one-local-dns.mjs')
    assert.ok(hello !== -1 && dns !== -1, `next hints missing a step:\n${r.stdout}`)
    assert.ok(hello < dns, 'the hello proof must be suggested before the DNS step')
    const optional = r.stdout.indexOf('optional')
    assert.ok(
      optional > hello && optional < dns,
      'the DNS step must be presented as the optional browser-testing step after the hello proof'
    )
    assert.doesNotMatch(
      r.stdout,
      /\.localhost/,
      'the hints must not send developers through *.localhost custom-hostname verification'
    )
    assert.match(
      r.stdout,
      /resolver or equivalent local DNS/,
      'the browser hostname prerequisite is explicit'
    )
    assert.match(
      r.stdout,
      /curl -H "Host: <worker-hostname>" http:\/\/127\.0\.0\.1:8080\//,
      'the no-DNS Host-header curl path stays actionable'
    )
  } finally {
    f.cleanup()
  }
})

test('manual-compose points at the supported local hostname flows only', () => {
  const manual = readFileSync(
    join(root, 'docs-site', 'src', 'content', 'docs', 'docker', 'manual-compose.md'),
    'utf8'
  )
  assert.doesNotMatch(manual, /<name>\.localhost/)
  assert.match(manual, /scripts\/all-in-one-local-dns\.mjs/)
  assert.match(manual, /curl -H "Host: <worker-hostname>" http:\/\/127\.0\.0\.1:8080\//)
})

test('an owner-only .env keeps its exact mode and gains no noise', () => {
  const f = fixtureCheckout(0o600)
  try {
    const r = runUpgrade(f.dir)
    assert.equal(r.status, 0, `stdout: ${r.stdout}\nstderr: ${r.stderr}`)
    assert.equal(statSync(join(f.dir, '.env')).mode & 0o777, 0o600)
    assert.doesNotMatch(r.stdout + r.stderr, /tightened/)
  } finally {
    f.cleanup()
  }
})
