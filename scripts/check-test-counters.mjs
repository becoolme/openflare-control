#!/usr/bin/env node
/** J executable minimum counters for fast contract-critical lanes. These are
 * not inventory claims: each command is executed and its machine-visible pass
 * count must meet the approved minimum. */
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const minimums = JSON.parse(
  readFileSync(path.join(root, 'contract/test-counter-minimums.v1.json'), 'utf8')
)
// ESC [ ... m (SGR). Built from a string so lint's no-control-regex stays quiet.
const ANSI_SGR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g')
const results = []
const errors = []

// Shrink-only guard: once this file exists at HEAD, no lane may disappear and
// no minimum may decrease without git showing the old contract as absent.
const base = spawnSync('git', ['show', 'HEAD:contract/test-counter-minimums.v1.json'], {
  cwd: root,
  encoding: 'utf8',
})
const shrinkGuard = { baselinePresent: base.status === 0, violations: [] }
if (base.status === 0) {
  const previous = JSON.parse(base.stdout)
  const current = new Map(minimums.lanes.map((lane) => [lane.id, lane.minimumPassed]))
  for (const lane of previous.lanes ?? []) {
    const now = current.get(lane.id)
    if (now === undefined) shrinkGuard.violations.push(`lane removed: ${lane.id}`)
    else if (now < lane.minimumPassed) {
      shrinkGuard.violations.push(`minimum lowered for ${lane.id}: ${lane.minimumPassed} -> ${now}`)
    }
  }
  errors.push(...shrinkGuard.violations)
}

for (const lane of minimums.lanes) {
  const started = Date.now()
  let output = ''
  let exitCode = 0
  try {
    output = execFileSync(lane.command[0], lane.command.slice(1), {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
      env: { ...process.env, CI: process.env.CI ?? '1' },
    })
  } catch (error) {
    exitCode = error.status ?? 1
    output = `${error.stdout ?? ''}${error.stderr ?? ''}`
  }
  // Runners such as vitest colorize their summary on CI (GitHub Actions forces
  // color), which would hide the count from the plain-text pass pattern.
  const plain = output.replace(ANSI_SGR, '')
  const passed = plain.match(new RegExp(lane.passPattern, 'm'))?.[1] ?? null
  const passedCount = passed === null ? null : Number(passed)
  const ok = exitCode === 0 && passedCount !== null && passedCount >= lane.minimumPassed
  if (!ok)
    errors.push(`${lane.id}: exit=${exitCode} passed=${passedCount} minimum=${lane.minimumPassed}`)
  results.push({
    id: lane.id,
    command: lane.command.join(' '),
    minimumPassed: lane.minimumPassed,
    passed: passedCount,
    exitCode,
    durationMs: Date.now() - started,
    outputTail: plain.split('\n').slice(-12).join('\n'),
    ok,
  })
}
const report = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  mechanism: 'J-executable-test-counters',
  shrinkGuard,
  results,
  ok: errors.length === 0,
  errors,
}
mkdirSync(path.join(root, 'contract/reports'), { recursive: true })
writeFileSync(
  path.join(root, 'contract/reports/test-counters.json'),
  `${JSON.stringify(report, null, 2)}\n`
)
console.log(
  JSON.stringify(
    {
      ok: report.ok,
      lanes: results.map((r) => ({ id: r.id, passed: r.passed, minimum: r.minimumPassed })),
    },
    null,
    2
  )
)
if (!report.ok) process.exit(1)
