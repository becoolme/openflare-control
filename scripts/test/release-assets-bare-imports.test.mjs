// The release-assets job in release-images.yml holds contents: write,
// id-token: write and attestations: write, so it deliberately never installs
// node_modules. Every script it runs must therefore resolve from a bare
// checkout: only node: builtins and relative files, transitively. v0.19.1's
// publish failed because scripts/upgrade/fixture.mjs reached the
// openflare-advisory-feed workspace package through a static import. Scripts
// that need workspace dependencies run in a separate read-only job instead
// (release-smoke).
//
//   node --test scripts/test/release-assets-bare-imports.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

const IMPORT_RE =
  /(?:^|[\s;])(?:import|export)\s[^'"]*?\bfrom\s*['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)|^\s*import\s*['"]([^'"]+)['"]/gm

/** Static import/export specifiers of a module. A dynamic import() is
 * deliberately not followed: it is how a module defers a dependency until the
 * code path that needs it runs (releaseImageDigests.mjs does this). */
function staticSpecifiers(source) {
  const out = []
  for (const match of source.matchAll(IMPORT_RE)) {
    if (match[1] ?? match[3]) out.push(match[1] ?? match[3])
  }
  return out
}

/** Bare (package) specifiers reachable through static imports from `entry`. */
export function bareImportClosure(entry) {
  const seen = new Set()
  const bare = []
  const walk = (file) => {
    if (seen.has(file)) return
    seen.add(file)
    for (const spec of staticSpecifiers(readFileSync(file, 'utf8'))) {
      if (spec.startsWith('node:')) continue
      if (spec.startsWith('.')) {
        const target = resolve(dirname(file), spec)
        assert.ok(existsSync(target), `${relative(root, file)} imports missing ${spec}`)
        walk(target)
        continue
      }
      bare.push(`${spec} <- ${relative(root, file)}`)
    }
  }
  walk(entry)
  return bare
}

export function releaseAssetsScripts(workflow) {
  const job = workflow.jobs?.['release-assets']
  assert.ok(job, 'release-images.yml must define the release-assets job')
  const scripts = new Set()
  for (const step of job.steps ?? []) {
    for (const match of (step.run ?? '').matchAll(/\bnode\s+(scripts\/\S+\.mjs)/g)) {
      // A command that is only echoed as an operator hint is not executed.
      const line = step.run.split('\n').find((l) => l.includes(match[0])) ?? ''
      if (/^\s*echo\b/.test(line)) continue
      scripts.add(match[1])
    }
  }
  return [...scripts]
}

const workflow = parse(readFileSync(resolve(root, '.github/workflows/release-images.yml'), 'utf8'))

test('release-assets runs release scripts that need no node_modules', () => {
  const scripts = releaseAssetsScripts(workflow)
  assert.ok(scripts.includes('scripts/upgrade/fixture.mjs'), 'fixture step must be covered')
  for (const script of scripts) {
    assert.deepEqual(
      bareImportClosure(resolve(root, script)),
      [],
      `${script} must import only node: builtins and relative files`
    )
  }
})

test('release-assets never installs dependencies', () => {
  const runs = (workflow.jobs['release-assets'].steps ?? []).map((s) => s.run ?? '').join('\n')
  assert.doesNotMatch(runs, /\b(pnpm|npm|yarn)\s+(install|ci|i)\b/)
  const uses = (workflow.jobs['release-assets'].steps ?? []).map((s) => s.uses ?? '')
  assert.ok(
    !uses.some((u) => u.startsWith('pnpm/action-setup')),
    'release-assets must not set up pnpm'
  )
})

test('the quickstart smoke runs read-only after publication', () => {
  const smoke = workflow.jobs['release-smoke']
  assert.ok(smoke, 'release-smoke job must exist')
  assert.deepEqual([smoke.needs].flat().sort(), ['prepare', 'release-assets'])
  assert.deepEqual(smoke.permissions, { contents: 'read' })
  const runs = (smoke.steps ?? []).map((s) => s.run ?? '').join('\n')
  assert.match(runs, /node scripts\/release\/smoke-published-release\.mjs/)
})

test('the closure check catches a static workspace import', () => {
  // releaseDownload.mjs statically imports the advisory-feed package; this
  // keeps the detector honest.
  const bare = bareImportClosure(resolve(root, 'apps/updater/lib/releaseDownload.mjs'))
  assert.ok(
    bare.some((b) => b.startsWith('openflare-advisory-feed ')),
    bare.join('\n')
  )
})
