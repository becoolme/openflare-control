import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

const archivedDocs = [
  'contract-test-matrix-audit.md',
  'contract-test-matrix-complete.md',
  'contract-test-matrix-design.zh-CN.md',
  'contract-test-matrix-expanded.md',
  'one-click-install-review-2026-12-01.zh-CN.md',
]

test('superseded matrix documents and one-off review notes live in docs/archive', () => {
  assert.ok(existsSync(join(root, 'docs/contract-test-matrix.md')))

  for (const file of archivedDocs) {
    const archivedPath = join(root, 'docs/archive', file)
    assert.ok(existsSync(archivedPath), `${file} must exist in docs/archive`)
    assert.ok(
      !existsSync(join(root, 'docs', file)),
      `${file} must not remain at the docs top level`
    )

    const header = readFileSync(archivedPath, 'utf8').split('\n').slice(0, 4).join('\n')
    assert.match(header, /归档说明/, `${file} must explain its archived status`)
  }
})

test('the living matrix guide links to archived batch reports', () => {
  const matrix = readFileSync(join(root, 'docs/contract-test-matrix.md'), 'utf8')
  assert.match(matrix, /archive\/contract-test-matrix-complete\.md/)
  assert.match(matrix, /archive\/contract-test-matrix-expanded\.md/)
  assert.match(matrix, /docs\/archive\/contract-test-matrix-audit\.md/)
  assert.doesNotMatch(matrix, /\]\(contract-test-matrix-(?:complete|expanded)\.md\)/)
})

test('links affected by the archive move resolve from docs/archive', () => {
  const missing = []

  for (const file of archivedDocs) {
    const archivedPath = join(root, 'docs/archive', file)
    const text = readFileSync(archivedPath, 'utf8')

    for (const match of text.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
      const target = match[1].split('#')[0]
      if (!target || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) continue
      const relocated =
        /^(?:\.\.\/)+/.test(target) || (!target.includes('/') && target.endsWith('.md'))
      if (!relocated) continue

      if (!existsSync(join(dirname(archivedPath), target))) {
        missing.push(`${file}: ${target}`)
      }
    }
  }

  assert.deepEqual(missing, [])
})
