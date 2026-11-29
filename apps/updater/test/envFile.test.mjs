import test from 'node:test'
import assert from 'node:assert/strict'
import { readEnvValue, upsertEnvValue } from '../lib/envFile.mjs'

test('readEnvValue ignores commented lines', () => {
  assert.equal(readEnvValue('# OPENFLARE_IMAGE_TAG=v1\nA=b\n', 'OPENFLARE_IMAGE_TAG'), null)
  assert.equal(readEnvValue('OPENFLARE_IMAGE_TAG=v2\n', 'OPENFLARE_IMAGE_TAG'), 'v2')
})

test('upsert activates a commented image tag without touching secrets', () => {
  const input =
    '# Generated\nPLANE_ADMIN_TOKEN=secret-value\n# OPENFLARE_IMAGE_TAG=v0.7.4\nCONSOLE_AUTH_PASSWORD=secret\n'
  const out = upsertEnvValue(input, 'OPENFLARE_IMAGE_TAG', 'v0.7.5')
  assert.equal(readEnvValue(out, 'OPENFLARE_IMAGE_TAG'), 'v0.7.5')
  assert.ok(out.includes('PLANE_ADMIN_TOKEN=secret-value\n'))
  assert.ok(out.includes('CONSOLE_AUTH_PASSWORD=secret\n'))
  assert.ok(!out.includes('# OPENFLARE_IMAGE_TAG'))
})

test('upsert appends a missing key with trailing newline', () => {
  assert.equal(
    upsertEnvValue('A=b', 'OPENFLARE_IMAGE_TAG', 'v1.0.0'),
    'A=b\nOPENFLARE_IMAGE_TAG=v1.0.0\n'
  )
})
