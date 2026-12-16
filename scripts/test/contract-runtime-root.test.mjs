import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { requireRuntimeRoot } from '../contract-runtime-root.mjs'

test('runtime discovery accepts both published crate naming conventions', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'matrix-runtime-root-'))
  const previous = process.env.OPENFLARE_CONTRACT_MATRIX_RUNTIME_DIR
  try {
    for (const name of ['vrt-config', 'of-config']) {
      const runtime = path.join(root, name)
      mkdirSync(path.join(runtime, 'snapshot-protocol'), { recursive: true })
      mkdirSync(path.join(runtime, name))
      process.env.OPENFLARE_CONTRACT_MATRIX_RUNTIME_DIR = runtime
      assert.equal(requireRuntimeRoot(), runtime)
    }
    process.env.OPENFLARE_CONTRACT_MATRIX_RUNTIME_DIR = root
    assert.throws(() => requireRuntimeRoot(), /invalid or incomplete/)
  } finally {
    if (previous === undefined) delete process.env.OPENFLARE_CONTRACT_MATRIX_RUNTIME_DIR
    else process.env.OPENFLARE_CONTRACT_MATRIX_RUNTIME_DIR = previous
    rmSync(root, { recursive: true, force: true })
  }
})
