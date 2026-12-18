import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  baselineEntries,
  compareCatchBaseline,
  scanCatches,
  writeBaseline,
  readBaseline,
} from '../lib/audit-catches.mjs'

function fixture(source) {
  const root = mkdtempSync(path.join(tmpdir(), 'catch-audit-'))
  mkdirSync(path.join(root, 'src'), { recursive: true })
  writeFileSync(path.join(root, 'src', 'sample.ts'), source)
  return path.join(root, 'src')
}

test('classifies empty, rethrowing, logging, reporting, and explicitly ignored catches', () => {
  const root = fixture(`
async function f(log: (msg: string) => void) {
  try {} catch {}
  try {} catch (error) { throw error }
  try {} catch (error) { log('failed') }
  try {} catch (error) { reportError(error) }
  try {} catch {
    // ignore: best-effort cleanup has no recovery action
    cleanup()
  }
}
`)
  const classes = scanCatches(root).map((record) => record.classification)
  assert.deepEqual(classes, [
    'unclassified',
    'rethrows',
    'logs',
    'reports',
    'intentionally-ignored',
  ])
})

test('nested callbacks inside a catch do not make an outer catch look handled', () => {
  const root = fixture(`
function f() {
  try {} catch {
    setTimeout(() => { try {} catch { console.error('nested') } }, 0)
  }
}
`)
  assert.deepEqual(
    scanCatches(root).map((record) => record.classification),
    ['unclassified', 'logs']
  )
})

test('baseline comparison reports only new unclassified and stale accepted entries', () => {
  const records = scanCatches(fixture('try {} catch {}\n'))
  const entries = baselineEntries(records)
  assert.equal(entries.length, 1)
  assert.deepEqual(compareCatchBaseline(records, { schemaVersion: 1, entries }), {
    newUnclassified: [],
    staleBaseline: [],
  })
  assert.equal(
    compareCatchBaseline(records, { schemaVersion: 1, entries: [] }).newUnclassified.length,
    1
  )
  assert.equal(compareCatchBaseline([], { schemaVersion: 1, entries }).staleBaseline.length, 1)
})

test('baseline files round-trip their schema and shrink-only entries', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'catch-audit-baseline-'))
  const file = path.join(dir, 'baseline.json')
  const records = scanCatches(fixture('try {} catch {}\n'))
  writeBaseline(file, records)
  const parsed = readBaseline(file)
  assert.equal(parsed.schemaVersion, 1)
  assert.equal(parsed.entries.length, 1)
  assert.equal(parsed.entries[0].file, 'sample.ts')
})
