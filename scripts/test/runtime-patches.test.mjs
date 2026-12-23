import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const patchDir = join(root, 'contract/runtime-patches')

test('runtime patch manifests may only target the pinned contract revision', () => {
  if (!existsSync(patchDir)) return
  const pin = readFileSync(join(root, 'OPENFLARE_CONTRACT_REV'), 'utf8').trim()
  const entries = readdirSync(patchDir)
  const manifests = entries.filter((name) => name.endsWith('.json'))
  assert.ok(manifests.length > 0, 'runtime patches must have a verified manifest')
  const verifiedEntries = new Set(manifests)

  for (const name of manifests) {
    const manifest = JSON.parse(readFileSync(join(patchDir, name), 'utf8'))
    assert.equal(
      manifest.baseRevision,
      pin,
      `${name} must target OPENFLARE_CONTRACT_REV or be retired`
    )
    assert.equal(typeof manifest.patch, 'string', `${name} must name a patch file`)
    assert.equal(
      manifest.patch,
      basename(manifest.patch),
      `${name} must not reference a patch outside the patch directory`
    )
    assert.ok(manifest.patch.endsWith('.patch'), `${name} must reference a .patch file`)
    verifiedEntries.add(manifest.patch)

    const patchPath = join(patchDir, manifest.patch)
    assert.ok(existsSync(patchPath), `${name} references missing patch ${manifest.patch}`)
    const digest = createHash('sha256').update(readFileSync(patchPath)).digest('hex')
    assert.equal(manifest.sha256, digest, `${name} sha256 must match its patch`)
  }

  for (const entry of entries) {
    assert.ok(
      verifiedEntries.has(entry),
      `${entry} is not a verified patch manifest or referenced patch`
    )
  }
})

test('contract matrix docs do not tell readers to apply runtime patches', () => {
  for (const file of [
    'docs/contract-test-matrix.md',
    'docs/archive/contract-test-matrix-complete.md',
    'docs/archive/contract-test-matrix-audit.md',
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

  const complete = readFileSync(join(root, 'docs/archive/contract-test-matrix-complete.md'), 'utf8')
  assert.match(complete, /不要应用任何本地 Runtime 补丁/)
  assert.match(complete, /不要设置 `OPENFLARE_RUNTIME_PATCH_SHA256`/)

  const audit = readFileSync(join(root, 'docs/archive/contract-test-matrix-audit.md'), 'utf8')
  assert.match(audit, /当前验证必须使用 `OPENFLARE_CONTRACT_REV` 本身/)
})
