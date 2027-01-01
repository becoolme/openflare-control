import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { checkBasisDocs } from '../lib/basis-docs.mjs'
test('documented smoke basis must resolve inside the selected Runtime docs', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-basis-'))
  try {
    fs.mkdirSync(path.join(root, 'docs'))
    fs.writeFileSync(path.join(root, 'docs/real.md'), 'basis')
    const defs = (ref) => [{ scenarios: [{ id: 'smoke', basis: { ref } }] }]
    assert.deepEqual(checkBasisDocs(defs('openflare:docs/real.md#section'), root), [])
    assert.equal(checkBasisDocs(defs('openflare:docs/missing.md'), root).length, 1)
    assert.equal(checkBasisDocs(defs('openflare:docs/../outside.md'), root).length, 1)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
