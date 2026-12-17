import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BASELINE_PURPOSE,
  THRESHOLD_LINES,
  evaluateFileSizes,
  isScopedSourceFile,
  listSourceFiles,
  listStagedFiles,
  main,
  measureFiles,
  measureStagedFiles,
  readBaseline,
  writeBaseline,
} from '../check-file-size.mjs'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))

function tempRoot(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'file-size-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function writeLines(root, file, lines) {
  const full = path.join(root, file)
  mkdirSync(path.dirname(full), { recursive: true })
  writeFileSync(
    full,
    Array.from({ length: lines }, (_, index) => `// line ${index + 1}`).join('\n') + '\n'
  )
}

test('scopes source files and applies the explicit data/build output exclusions', (t) => {
  const root = tempRoot(t)
  for (const file of [
    'apps/kept.ts',
    'packages/kept.tsx',
    'scripts/kept.mjs',
    'apps/node_modules/package/ignored.ts',
    'apps/dist/ignored.ts',
    'apps/console/.nuxt/types/imports.d.ts',
    'apps/console/.output/server/index.mjs',
    'apps/plane/src/template.generated.ts',
    'apps/console/app/types/generated/api.ts',
    'apps/console/app/locales/en.ts',
    'scripts/test/fixtures/input.ts',
    'apps/plain-javascript.js',
    'docs/outside-scope.ts',
  ]) {
    writeLines(root, file, 1)
  }

  assert.deepEqual(listSourceFiles(root), ['apps/kept.ts', 'packages/kept.tsx', 'scripts/kept.mjs'])
  assert.equal(isScopedSourceFile('apps/console/app/locales/en.ts'), false)
  assert.equal(isScopedSourceFile('scripts/test/fixtures/input.ts'), false)
})

test('counts final lines without a trailing newline like wc plus the partial line', (t) => {
  const root = tempRoot(t)
  writeLines(root, 'apps/trailing.ts', 3)
  writeFileSync(path.join(root, 'apps/partial.ts'), 'one\ntwo')
  writeFileSync(path.join(root, 'apps/empty.ts'), '')

  assert.deepEqual(measureFiles(root, ['apps/trailing.ts', 'apps/partial.ts', 'apps/empty.ts']), [
    { file: 'apps/empty.ts', lines: 0 },
    { file: 'apps/partial.ts', lines: 2 },
    { file: 'apps/trailing.ts', lines: 3 },
  ])
})

test('evaluation reports new over-budget files and growth beyond recorded baseline counts', () => {
  const result = evaluateFileSizes(
    [
      { file: 'apps/new.ts', lines: THRESHOLD_LINES + 1 },
      { file: 'apps/at-budget.ts', lines: THRESHOLD_LINES },
      { file: 'apps/grown.ts', lines: 1601 },
      { file: 'apps/shrunk.ts', lines: 1550 },
      { file: 'apps/unchanged.ts', lines: 1600 },
    ],
    {
      schemaVersion: 1,
      purpose: BASELINE_PURPOSE,
      thresholdLines: THRESHOLD_LINES,
      entries: [
        { file: 'apps/grown.ts', lines: 1600 },
        { file: 'apps/shrunk.ts', lines: 1600 },
        { file: 'apps/unchanged.ts', lines: 1600 },
        { file: 'apps/deleted.ts', lines: 1600 },
      ],
    }
  )

  assert.deepEqual(result.newOverBudget, [{ file: 'apps/new.ts', lines: THRESHOLD_LINES + 1 }])
  assert.deepEqual(result.grown, [{ file: 'apps/grown.ts', lines: 1601, baselineLines: 1600 }])
  assert.deepEqual(result.shrinkable, [
    { file: 'apps/shrunk.ts', lines: 1550, baselineLines: 1600 },
  ])
  assert.deepEqual(result.stale, [{ file: 'apps/deleted.ts', lines: 1600 }])
})

test('baseline generation keeps only over-budget files, round-trips, and records the shrink-only purpose', (t) => {
  const root = tempRoot(t)
  const baselinePath = path.join(root, 'baseline.json')
  const entries = writeBaseline(baselinePath, [
    { file: 'z.ts', lines: THRESHOLD_LINES + 10 },
    { file: 'a.ts', lines: THRESHOLD_LINES + 1 },
    { file: 'small.ts', lines: THRESHOLD_LINES },
  ])

  assert.deepEqual(entries, [
    { file: 'a.ts', lines: THRESHOLD_LINES + 1 },
    { file: 'z.ts', lines: THRESHOLD_LINES + 10 },
  ])
  const parsed = readBaseline(baselinePath)
  assert.equal(parsed.schemaVersion, 1)
  assert.equal(parsed.purpose, BASELINE_PURPOSE)
  assert.match(parsed.purpose, /never grow/)
  assert.equal(parsed.thresholdLines, THRESHOLD_LINES)
  assert.deepEqual(parsed.entries, entries)
})

test('invalid or duplicate baseline entries fail validation', (t) => {
  const root = tempRoot(t)
  const baselinePath = path.join(root, 'baseline.json')
  writeFileSync(
    baselinePath,
    JSON.stringify({
      schemaVersion: 1,
      purpose: BASELINE_PURPOSE,
      thresholdLines: THRESHOLD_LINES,
      entries: [
        { file: 'apps/a.ts', lines: 1600 },
        { file: 'apps/a.ts', lines: 1600 },
      ],
    })
  )

  assert.throws(() => readBaseline(baselinePath), /invalid file-size baseline entry/)
})

test('main fails for a new over-budget file and for growth of a baselined file', (t) => {
  const root = tempRoot(t)
  mkdirSync(path.join(root, 'scripts'), { recursive: true })
  const baselinePath = path.join(root, 'scripts/file-size-baseline.json')
  writeLines(root, 'apps/new.ts', THRESHOLD_LINES + 1)
  writeLines(root, 'apps/grown.ts', THRESHOLD_LINES + 2)
  writeBaseline(baselinePath, [{ file: 'apps/grown.ts', lines: THRESHOLD_LINES + 1 }])
  const errors = []
  const logs = []
  const io = {
    error: (line) => errors.push(line),
    log: (line) => logs.push(line),
  }

  assert.equal(main(['--root', root, '--baseline', baselinePath], io), 1)
  assert.ok(errors.some((line) => line.includes('new over-budget file apps/new.ts')))
  assert.ok(errors.some((line) => line.includes('baselined file apps/grown.ts grew')))
})

test('main passes when measured files remain within their baseline counts', (t) => {
  const root = tempRoot(t)
  mkdirSync(path.join(root, 'scripts'), { recursive: true })
  const baselinePath = path.join(root, 'scripts/file-size-baseline.json')
  writeLines(root, 'apps/accepted.ts', THRESHOLD_LINES + 1)
  writeLines(root, 'apps/small.ts', 3)
  writeBaseline(baselinePath, [{ file: 'apps/accepted.ts', lines: THRESHOLD_LINES + 1 }])
  const errors = []
  const io = { error: (line) => errors.push(line), log: () => {} }

  assert.equal(main(['--root', root, '--baseline', baselinePath], io), 0)
  assert.deepEqual(errors, [])
})

test('staged measurement reads the index instead of unstaged working-tree lines', (t) => {
  const root = tempRoot(t)
  spawnSync('git', ['init'], { cwd: root, stdio: 'ignore' })
  writeLines(root, 'scripts/accepted.mjs', THRESHOLD_LINES + 100)
  spawnSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' })
  writeLines(root, 'scripts/accepted.mjs', THRESHOLD_LINES + 101)

  assert.deepEqual(measureStagedFiles(root, listStagedFiles(root)), [
    { file: 'scripts/accepted.mjs', lines: THRESHOLD_LINES + 100 },
  ])
  assert.deepEqual(measureFiles(root, ['scripts/accepted.mjs']), [
    { file: 'scripts/accepted.mjs', lines: THRESHOLD_LINES + 101 },
  ])
})

test('staged file collection reads NUL-separated git output and omits deleted files', (t) => {
  const root = tempRoot(t)
  spawnSync('git', ['init'], { cwd: root, stdio: 'ignore' })
  writeLines(root, 'scripts/with spaces.mjs', 1)
  writeLines(root, 'scripts/deleted.mjs', 1)
  spawnSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' })
  spawnSync('git', ['rm', '--cached', 'scripts/deleted.mjs'], { cwd: root, stdio: 'ignore' })

  assert.deepEqual(listStagedFiles(root), ['scripts/with spaces.mjs'])
})

test('the ratchet is wired into package scripts, the pre-commit hook, and the quality CI job', () => {
  const packageJson = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
  assert.equal(packageJson.scripts['check:file-size'], 'node scripts/check-file-size.mjs')
  assert.equal(packageJson.scripts['update:file-size'], 'node scripts/check-file-size.mjs --write')

  const hook = readFileSync(path.join(repoRoot, '.husky/pre-commit'), 'utf8')
  assert.match(hook, /node scripts\/check-file-size\.mjs --staged/)

  const workflow = readFileSync(path.join(repoRoot, '.github/workflows/ci.yml'), 'utf8')
  const quality = workflow.slice(
    workflow.indexOf('  quality:'),
    workflow.indexOf('\n  security-static:')
  )
  assert.match(quality, /- run: pnpm check:file-size/)
})
