// Guards the production cutover checklist against restating the runtime pin.
// The pin moves with the runtime contract, so the document must point operators
// at OPENFLARE_CONTRACT_REV instead of copying a revision that can drift.
//
//   node --test scripts/test/production-cutover.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

test('production cutover reads the runtime revision from the pin file only', () => {
  const doc = readFileSync(join(root, 'docs', 'production-cutover.md'), 'utf8')
  assert.ok(doc.includes('OPENFLARE_CONTRACT_REV'))
  assert.match(doc, /pinned revision/i)
  assert.doesNotMatch(
    doc,
    /\b[0-9a-f]{7,40}\b/i,
    'production-cutover.md must not restate a runtime revision; use OPENFLARE_CONTRACT_REV'
  )
})
