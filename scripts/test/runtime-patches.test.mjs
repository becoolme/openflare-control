import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const patchDir = join(root, 'contract/runtime-patches')

test('runtime patch manifests may only target the pinned contract revision', () => {
  if (!existsSync(patchDir)) return
  const pin = readFileSync(join(root, 'OPENFLARE_CONTRACT_REV'), 'utf8').trim()
  const manifests = readdirSync(patchDir).filter((name) => name.endsWith('.json'))
  for (const name of manifests) {
    const manifest = JSON.parse(readFileSync(join(patchDir, name), 'utf8'))
    assert.equal(
      manifest.baseRevision,
      pin,
      `${name} must target OPENFLARE_CONTRACT_REV or be retired`
    )
    assert.ok(
      existsSync(join(patchDir, manifest.patch)),
      `${name} references missing patch ${manifest.patch}`
    )
  }
})

test('contract matrix docs do not tell readers to apply runtime patches', () => {
  for (const file of [
    'docs/contract-test-matrix.md',
    'docs/contract-test-matrix-complete.md',
    'docs/contract-test-matrix-audit.md',
  ]) {
    const text = readFileSync(join(root, file), 'utf8')
    assert.doesNotMatch(
      text,
      /contract\/runtime-patches\//,
      `${file} must not reference retired runtime patch files`
    )
    assert.doesNotMatch(
      text,
      /git apply(?:\s+--check)?/,
      `${file} must not instruct readers to patch the pinned Runtime source`
    )
  }

  const matrix = readFileSync(join(root, 'docs/contract-test-matrix.md'), 'utf8')
  assert.match(matrix, /Do not apply local Runtime source patches/)
  assert.match(matrix, /Leave OPENFLARE_RUNTIME_PATCH_SHA256 unset/)
})
