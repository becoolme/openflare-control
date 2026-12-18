#!/usr/bin/env node
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { requireRuntimeRoot } from './contract-runtime-root.mjs'

const root = process.cwd()
const selected = process.argv
  .find((arg) => arg.startsWith('--only='))
  ?.slice(7)
  .split(',')
const cases = [
  {
    id: 'f3640222',
    caseId: 'schema.opExpiresAt.maximum',
    file: 'apps/plane/src/admin/context.ts',
    patch: 'contract/regressions/f3640222-expiry-bound.patch',
    probe: `import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { opExpiresAt } from './apps/plane/src/admin/context.ts'
assert.equal(opExpiresAt.safeParse(1e15).success, false, '[f3640222] expiry must be bounded')
`,
    marker: '[f3640222]',
  },
  {
    id: 'b2d6f146',
    caseId: 'wire.ack.analyticsEngine',
    file: 'packages/control/src/ofCapabilities.ts',
    patch: 'contract/regressions/b2d6f146-capability.patch',
    probe: `import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { ofDesiredAckSchema } from './packages/control/src/cellContract.ts'
const ack = JSON.parse(readFileSync(new URL('./packages/control/test/fixtures/desired-ack-partial.json', import.meta.url), 'utf8'))
ack.capabilities = { ...ack.capabilities, analyticsEngine: true }
assert.equal(ofDesiredAckSchema.safeParse(ack).success, true, '[b2d6f146] runtime capability must be accepted')
`,
    marker: '[b2d6f146]',
  },
  {
    id: 'e734ccbe',
    caseId: 'vrt-local.local_ops.pack_wrangler_hyperdrive_and_ratelimits_into_bindings',
    runtime: true,
    file: 'vrt-local/src/worker_pkg.rs',
    patch: 'contract/regressions/e734ccbe-hyperdrive-projection.patch',
    marker: 'hyperdrive binding',
    test: 'pack_wrangler_hyperdrive_and_ratelimits_into_bindings',
  },
].filter((row) => !selected || selected.includes(row.id))
assert.ok(cases.length > 0, 'no historical controls selected')
const results = []

function run(command, args, cwd, env = process.env) {
  return spawnSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  })
}
function success(result, label) {
  assert.equal(result.status, 0, `${label}\n${result.stdout}\n${result.stderr}`)
}

for (const control of cases) {
  const source = control.runtime ? requireRuntimeRoot(root) : root
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-history-'))
  try {
    if (control.runtime) {
      success(
        run(
          'rsync',
          [
            '-a',
            '--exclude',
            '.git',
            '--exclude',
            'target',
            '--exclude',
            'node_modules',
            '--exclude',
            'conformance/results',
            source + '/',
            temp + '/',
          ],
          root
        ),
        'copy runtime'
      )
    } else {
      for (const part of ['apps/plane', 'packages/control']) {
        fs.mkdirSync(path.join(temp, part), { recursive: true })
        for (const item of ['src', 'package.json']) {
          fs.cpSync(path.join(root, part, item), path.join(temp, part, item), { recursive: true })
        }
        fs.symlinkSync(path.join(root, part, 'node_modules'), path.join(temp, part, 'node_modules'))
      }
      fs.copyFileSync(path.join(root, 'package.json'), path.join(temp, 'package.json'))
      fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'))
      const fixtures = 'packages/control/test/fixtures'
      fs.mkdirSync(path.join(temp, fixtures), { recursive: true })
      fs.copyFileSync(
        path.join(root, fixtures, 'desired-ack-partial.json'),
        path.join(temp, fixtures, 'desired-ack-partial.json')
      )
      fs.writeFileSync(path.join(temp, 'probe.mts'), control.probe)
    }
    const command = control.runtime ? 'cargo' : 'pnpm'
    const args = control.runtime
      ? [
          'test',
          '-p',
          'vrt-local',
          '--test',
          'local_ops',
          control.test,
          '--offline',
          '--',
          '--exact',
        ]
      : ['--filter', 'openflare-plane', 'exec', 'tsx', path.join(temp, 'probe.mts')]
    const env = { ...process.env }
    if (control.runtime) {
      env.CARGO_TARGET_DIR =
        process.env.OPENFLARE_MUTATION_TARGET_DIR ??
        path.join(os.tmpdir(), 'openflare-history-target')
      if (!env.OF_BUNDLER) {
        env.OF_BUNDLER = ['debug', 'release']
          .map((profile) => path.join(source, 'of-bundler/target', profile, 'of-bundler'))
          .find((file) => fs.existsSync(file))
      }
      assert.ok(
        env.OF_BUNDLER,
        'Build the runtime bundler first with cargo build --manifest-path of-bundler/Cargo.toml'
      )
    }
    const cwd = control.runtime ? temp : root
    const baseline = run(command, args, cwd, env)
    success(baseline, control.id + ' baseline')
    if (control.runtime) {
      assert.ok(
        baseline.stdout.includes(control.test + ' ... ok'),
        control.id + ' baseline test did not execute'
      )
    }
    const sourceSha256 = createHash('sha256')
      .update(fs.readFileSync(path.join(temp, control.file)))
      .digest('hex')
    const patch = path.join(source, control.patch)
    success(run('git', ['apply', '--check', patch], temp), control.id + ' patch check')
    success(run('git', ['apply', patch], temp), control.id + ' patch apply')
    const mutated = run(command, args, cwd, env)
    const output = mutated.stdout + mutated.stderr
    assert.notEqual(mutated.status, 0, control.id + ' mutation survived')
    assert.ok(
      output.includes(control.marker),
      control.id + ' failed for an unrelated reason\n' + output
    )
    if (control.runtime) assert.ok(output.includes(control.test + ' ... FAILED'), output)
    results.push({
      id: control.id,
      caseId: control.caseId,
      sourceSha256,
      patchSha256: createHash('sha256').update(fs.readFileSync(patch)).digest('hex'),
      baselinePassed: true,
      detected: true,
      marker: control.marker,
    })
    console.log('PASS historical sensitivity', control.id)
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
}
fs.mkdirSync(path.join(root, 'contract/reports'), { recursive: true })
fs.writeFileSync(
  path.join(root, 'contract/reports/history-extra.json'),
  JSON.stringify({ schemaVersion: 1, generatedAt: new Date().toISOString(), results }, null, 2) +
    '\n'
)
