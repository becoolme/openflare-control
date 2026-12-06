// Golden regression test for install-node-render.mjs. The renderer shares
// the all-in-one config templates, so any new placeholder added for
// single-node reasons silently breaks remote-node rendering — exactly what
// happened with __SCALE_TO_ZERO_*__ (node rendering was broken on main
// until the substitution was added). This test exists so template drift
// fails CI the day it is introduced, not the day someone installs a node.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const root = new URL('../..', import.meta.url).pathname

function render(env) {
  const out = mkdtempSync(join(tmpdir(), 'node-render-'))
  execFileSync('node', [join(root, 'scripts/install-node-render.mjs')], {
    env: {
      ...process.env,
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

test('scale-to-zero placeholders substitute empty by default and honor env overrides', () => {
  const off = render({})
  assert.ok(!off['of-host.toml'].includes('__SCALE_TO_ZERO'), 'scale-to-zero placeholders resolved')
  const on = render({ OPENFLARE_SCALE_TO_ZERO: 'true', OPENFLARE_SCALE_TO_ZERO_IDLE_MS: '300000' })
  assert.ok(on['of-host.toml'].includes('300000'), 'idle override rendered')
})

test('plaintext plane urls are refused at render time', () => {
  assert.throws(
    () => render({ NODE_PLANE_URL: 'http://api.example.com' }),
    /must use https/,
    'remote cells fail closed on plaintext non-loopback planes — render must refuse them'
  )
})
