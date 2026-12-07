// NODE_PLANE_URL transport gate in install-node-render.mjs. Plaintext is only
// acceptable when the plane URL is genuinely loopback; the host must be
// compared exactly after URL parsing, never by prefix, or a hostname such as
// `localhost.evil.com` would be rendered with allow_insecure_http = true and a
// remote node would talk to its control plane in the clear.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const root = new URL('../..', import.meta.url).pathname

function render(planeUrl) {
  const out = mkdtempSync(join(tmpdir(), 'node-plane-url-'))
  const r = spawnSync('node', [join(root, 'scripts/install-node-render.mjs')], {
    env: {
      ...process.env,
      OPENFLARE_SCALE_TO_ZERO: '',
      OPENFLARE_SCALE_TO_ZERO_IDLE_MS: '',
      OF_CELL_ID: 'edge-eu-1',
      OF_SIGNING_KEY_ID: 'k-1',
      OF_SIGNING_PUBLIC_KEY: 'pubkey-test',
      NODE_PLANE_URL: planeUrl,
      NODE_TRUSTED_CIDRS: '10.8.0.1/32',
      NODE_TEMPLATE_DIR: join(root, 'deploy/docker/all-in-one/config'),
      NODE_OUT_DIR: out,
    },
    encoding: 'utf8',
  })
  return { status: r.status, stderr: r.stderr, out }
}

const insecure = (out) =>
  /allow_insecure_http\s*=\s*true/.test(readFileSync(join(out, 'cell-controller.toml'), 'utf8'))

test('https plane URLs render with allow_insecure_http = false', () => {
  const r = render('https://api.example.com/')
  assert.equal(r.status, 0, r.stderr)
  assert.equal(insecure(r.out), false)
})

for (const url of ['http://127.0.0.1:8789', 'http://localhost:8789/', 'http://[::1]:8789']) {
  test(`loopback plaintext plane URL is accepted: ${url}`, () => {
    const r = render(url)
    assert.equal(r.status, 0, r.stderr)
    assert.equal(insecure(r.out), true)
  })
}

for (const url of [
  'http://localhost.evil.com',
  'http://localhost.evil.com:8789',
  'http://127.0.0.1.nip.io:8789',
  'http://127.0.0.1@evil.com',
  'http://localhost:x@evil.com',
  'http://[::1].evil.com',
  'http://10.0.0.5:8789',
  'http://api.example.com',
]) {
  test(`non-loopback plaintext plane URL is refused: ${url}`, () => {
    const r = render(url)
    assert.notEqual(r.status, 0, `rendered ${url}`)
    assert.match(r.stderr, /NODE_PLANE_URL must use https/)
  })
}
