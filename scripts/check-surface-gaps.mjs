#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import {
  SURFACE_GAP_BASELINE,
  surfaceGapContext,
  validateSurfaceGapBaseline,
} from './lib/surface-gaps.mjs'

const root = process.cwd()
const readJson = (file) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'))
const baseline = readJson(SURFACE_GAP_BASELINE)
const context = surfaceGapContext({
  surface: readJson('contract/generated/surface.json'),
  resourcesCatalog: readJson('contract/resources.v1.json'),
  generatedResources: readJson('contract/generated/resources.json'),
  readRepositoryFile(file) {
    try {
      return fs.readFileSync(path.join(root, file), 'utf8')
    } catch {
      return null
    }
  },
})
const errors = validateSurfaceGapBaseline(baseline, context)
if (errors.length) {
  console.error('surface-gap audit failed:')
  for (const error of errors) console.error(`- ${error}`)
  process.exitCode = 1
} else {
  console.log(`surface-gap audit passed: ${baseline.entries.length} decisions, no unresolved gaps`)
}
