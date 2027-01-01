// Golden regression test for install-node-render.mjs. The renderer shares
// the all-in-one config templates, so any new placeholder added for
// single-node reasons silently breaks remote-node rendering — exactly what
// happened with __SCALE_TO_ZERO_*__ (node rendering was broken on main
// until the substitution was added, and the first fix substituted raw env
// text, rendering `enabled = ` — placeholder-free but invalid TOML). So the
// assertions here parse the output and check typed values, not just the
// absence of placeholders. This test exists so template drift fails CI the
// day it is introduced, not the day someone installs a node.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { parse as parseToml } from 'smol-toml'
import {
  SCALE_TO_ZERO_DEFAULT_ENABLED,
  SCALE_TO_ZERO_DEFAULT_IDLE_MS,
} from '../../deploy/docker/all-in-one/scale-zero-config.mjs'

const root = new URL('../..', import.meta.url).pathname

function render(env) {
  const out = mkdtempSync(join(tmpdir(), 'node-render-'))
  execFileSync('node', [join(root, 'scripts/install-node-render.mjs')], {
    env: {
      ...process.env,
      // Pin the operator knobs so an ambient export can't mask the defaults.
      OPENFLARE_SCALE_TO_ZERO: '',
      OPENFLARE_SCALE_TO_ZERO_IDLE_MS: '',
      OF_CELL_ID: 'edge-eu-1',
      OF_SIGNING_KEY_ID: 'k-1',
      OF_SIGNING_PUBLIC_KEY: 'pubkey-test',
      NODE_PLANE_URL: 'https://api.example.com/',
      NODE_TRUSTED_CIDRS: '10.8.0.1/32',
      NODE_TEMPLATE_DIR: join(root, 'deploy/docker/all-in-one/config'),
      NODE_OUT_DIR: out,
      ...env,
    },
    stdio: 'pipe',
  })
  return Object.fromEntries(readdirSync(out).map((f) => [f, readFileSync(join(out, f), 'utf8')]))
}

test('renders all four cell configs with no unresolved placeholders', () => {
  const files = render({})
  assert.deepEqual(Object.keys(files).sort(), [
    'cell-controller.toml',
    'of-host.toml',
    'of-provider.toml',
    'of-sql.toml',
  ])
  for (const [name, content] of Object.entries(files)) {
    assert.ok(!/__[A-Z0-9_]+__/.test(content), `${name} has unresolved placeholders`)
  }
})

test('plane transport, identity and signing key land in every config', () => {
  const files = render({})
  const all = Object.values(files).join('\n')
  assert.ok(
    all.includes('https://api.example.com'),
    'plane https url rendered (trailing slash stripped)'
  )
  assert.ok(
    !all.includes('https://api.example.com//'),
    'no double slash from unstripped trailing slash'
  )
  assert.ok(all.includes('edge-eu-1'), 'cell id rendered')
  assert.ok(all.includes('k-1') && all.includes('pubkey-test'), 'signing key material rendered')
  assert.ok(
    files['of-host.toml'].includes('trustedCidrs = ["10.8.0.1/32"]'),
    'trusted cidr union rendered into of-host'
  )
})

test('every rendered config is valid TOML', () => {
  // A placeholder-free file can still be unbootable (e.g. `enabled = `);
  // parse each one the way the cell binaries will.
  for (const [name, content] of Object.entries(render({}))) {
    assert.doesNotThrow(() => parseToml(content), `${name} must parse as TOML`)
  }
})

test('scale-to-zero renders typed defaults when the installer leaves env unset', () => {
  const { scaleToZero } = parseToml(render({})['of-host.toml'])
  assert.equal(scaleToZero.enabled, SCALE_TO_ZERO_DEFAULT_ENABLED)
  assert.equal(scaleToZero.enabled, true, 'default is on, matching all-in-one cell-init')
  assert.equal(scaleToZero.idleMs, SCALE_TO_ZERO_DEFAULT_IDLE_MS)
})

test('scale-to-zero honors the compose-contract 1|0 values as TOML booleans', () => {
  const on = parseToml(render({ OPENFLARE_SCALE_TO_ZERO: '1' })['of-host.toml']).scaleToZero
  assert.equal(on.enabled, true)
  const off = parseToml(render({ OPENFLARE_SCALE_TO_ZERO: '0' })['of-host.toml']).scaleToZero
  assert.equal(off.enabled, false)
  assert.equal(off.idleMs, SCALE_TO_ZERO_DEFAULT_IDLE_MS)
})

test('scale-to-zero idle override renders as an integer', () => {
  const { scaleToZero } = parseToml(
    render({ OPENFLARE_SCALE_TO_ZERO_IDLE_MS: '300000' })['of-host.toml']
  )
  assert.equal(scaleToZero.enabled, true)
  assert.equal(scaleToZero.idleMs, 300000)
})

test('invalid scale-to-zero values fail the render instead of writing broken config', () => {
  for (const [env, pattern] of [
    [{ OPENFLARE_SCALE_TO_ZERO: 'true' }, /OPENFLARE_SCALE_TO_ZERO must be 1 or 0/],
    [
      { OPENFLARE_SCALE_TO_ZERO_IDLE_MS: '10m' },
      /OPENFLARE_SCALE_TO_ZERO_IDLE_MS must be an integer/,
    ],
    [{ OPENFLARE_SCALE_TO_ZERO_IDLE_MS: '5' }, /OPENFLARE_SCALE_TO_ZERO_IDLE_MS must be 1000\.\./],
  ]) {
    assert.throws(
      () => render(env),
      (err) => pattern.test(String(err.stderr)),
      `${JSON.stringify(env)} must be rejected`
    )
  }
})

test('plaintext plane urls are refused at render time', () => {
  assert.throws(
    () => render({ NODE_PLANE_URL: 'http://api.example.com' }),
    /must use https/,
    'remote cells fail closed on plaintext non-loopback planes — render must refuse them'
  )
})
