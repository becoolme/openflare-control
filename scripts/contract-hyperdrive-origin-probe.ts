#!/usr/bin/env tsx
/* Machine-readable probe for the real Control Hyperdrive origin validator.
 * Input: JSON array of {id, origin}; output: JSON array with ok/error/parts. */
import fs from 'node:fs'
import { parseTcpOrigin } from '../apps/plane/src/hyperdriveOrigin.js'

const file = process.argv[2]
if (!file) throw new Error('usage: contract-hyperdrive-origin-probe.ts <cases.json>')
const cases = JSON.parse(fs.readFileSync(file, 'utf8')) as Array<{ id: string; origin: string }>
const out = cases.map((row) => {
  const parsed = parseTcpOrigin(row.origin)
  if ('error' in parsed) return { id: row.id, ok: false, error: parsed.error }
  return { id: row.id, ok: true, parts: parsed.parts }
})
process.stdout.write(`${JSON.stringify(out, null, 2)}\n`)
