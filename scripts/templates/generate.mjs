#!/usr/bin/env node
// Validate templates/*/template.yaml and keep the generated TypeScript catalog
// and JSON index in sync.
//
//   node scripts/templates/generate.mjs           write generated artifacts
//   node scripts/templates/generate.mjs --check   fail if they are stale
import { readFileSync, writeFileSync } from 'node:fs'
import { relative } from 'node:path'
import { REPO_ROOT, loadTemplates, renderArtifacts } from './lib.mjs'

const check = process.argv.includes('--check')

let templates
try {
  templates = loadTemplates()
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}

const artifacts = renderArtifacts(templates)
const drift = []
for (const [path, content] of Object.entries(artifacts)) {
  let current = null
  try {
    current = readFileSync(path, 'utf8')
  } catch {
    current = null
  }
  if (current !== content) drift.push(relative(REPO_ROOT, path))
  if (!check) writeFileSync(path, content)
}

if (check && drift.length) {
  console.error(
    `template artifacts are stale: ${drift.join(', ')}\n` +
      'run `pnpm templates:generate` and commit the result'
  )
  process.exit(1)
}

if (check) console.log('templates: schema valid and generated artifacts are in sync')
else console.log(`templates: validated ${templates.length} templates and wrote generated artifacts`)
