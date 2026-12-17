// Guard the Console OpenAPI type generator's --check mode: stale output and
// orphaned files under the generated directory must both fail the check.
//
//   node --test scripts/test/console-generated-types.test.mjs

import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const script = join(root, 'scripts', 'generate-console-openapi-types.mjs')

function run(cwd, args = []) {
  return spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' })
}

test('the checked-in generated directory has no orphaned files', () => {
  const result = run(root, ['--check'])
  assert.equal(result.status, 0, result.stderr)
})

test('--check fails on an unexpected file under the generated directory', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'openflare-console-types-'))
  try {
    mkdirSync(join(workspace, 'docs'), { recursive: true })
    copyFileSync(join(root, 'docs', 'openapi.json'), join(workspace, 'docs', 'openapi.json'))
    const generated = run(workspace)
    assert.equal(generated.status, 0, generated.stderr)
    assert.equal(run(workspace, ['--check']).status, 0)

    const generatedDir = join(workspace, 'apps', 'console', 'app', 'types', 'generated')
    const orphan = join(generatedDir, 'plane-openapi-client.v1.ts')
    writeFileSync(orphan, '// orphaned generated client\n')

    const checked = run(workspace, ['--check'])
    assert.equal(checked.status, 1)
    assert.match(checked.stderr, /plane-openapi-client\.v1\.ts/)

    rmSync(orphan)
    assert.equal(run(workspace, ['--check']).status, 0)
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})
