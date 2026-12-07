import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parse } from 'yaml'

const files = ['ci', 'release-security', 'release-matrix', 'release-images', 'release-npm']
const load = () =>
  Object.fromEntries(
    files.map((name) => [
      name,
      parse(readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8')),
    ])
  )
const commands = (job) => (job.steps ?? []).map((s) => s.run ?? '').join('\n')
const needs = (job) => [job.needs ?? []].flat()
function mandatory(job, label) {
  assert.ok(job, `${label} missing`)
  assert.equal(job.if, undefined, `${label} must not be conditional`)
  assert.equal(job['continue-on-error'], undefined, `${label} must block failures`)
}
function checkPolicy(workflows) {
  const ci = workflows.ci
  assert.ok(
    commands(ci.jobs.quality).includes('pnpm check:contract-matrix'),
    'daily schema/catalog/structure checks required'
  )
  for (const job of Object.values(ci.jobs)) {
    assert.notEqual(
      job.uses,
      './.github/workflows/release-matrix.yml',
      'daily CI must not call full matrix'
    )
    assert.notEqual(
      job.uses,
      './.github/workflows/release-security.yml',
      'daily CI must not call release gate'
    )
    assert.doesNotMatch(
      commands(job),
      /pnpm test:contract-bindings|pnpm test:contract-metrics|contract-matrix-integrated\.mjs --require/,
      'daily CI must not run full real matrix'
    )
  }
  const matrix = workflows['release-matrix']
  assert.deepEqual(Object.keys(matrix.on), ['workflow_call'], 'full matrix is release-call-only')
  const real = matrix.jobs['e2e-all-in-one']
  mandatory(real, 'real resource matrix')
  const steps = commands(real)
  for (const command of [
    'pnpm check:contract-matrix',
    'pnpm test:contract-bindings',
    'pnpm test:contract-metrics',
    'node scripts/contract-matrix-integrated.mjs --require',
    'node scripts/e2e-all-in-one.mjs',
    'node scripts/e2e-d1-failover-docker.mjs',
  ]) {
    assert.ok(steps.includes(command), `release matrix must retain ${command}`)
  }
  for (const step of real.steps.filter((s) => s.name?.startsWith('Real ')))
    mandatory(step, step.name)
  assert.ok(
    real.steps.some((s) => s.name === 'Verify the exact Runtime source pin'),
    'release must verify Runtime identity'
  )
  assert.ok(
    real.steps.some((s) => s.name === 'Record matrix image identities'),
    'release must record image identity'
  )
  assert.ok(
    real.steps.some(
      (s) =>
        s.uses?.startsWith('actions/upload-artifact@') && s.with.name === 'contract-matrix-real'
    ),
    'release reports required'
  )
  assert.ok(
    real.steps.some((s) => s.if === 'always()' && s.run === 'docker compose down -v'),
    'release cleanup required'
  )
  const gate = workflows['release-security'].jobs['resource-matrix']
  mandatory(gate, 'release matrix caller')
  assert.equal(gate.uses, './.github/workflows/release-matrix.yml')
  for (const [name, target] of [
    ['release-images', 'prepare'],
    ['release-npm', 'publish'],
  ]) {
    const publisher = workflows[name]
    mandatory(publisher.jobs.security, `${name} gate`)
    assert.equal(publisher.jobs.security.uses, './.github/workflows/release-security.yml')
    mandatory(publisher.jobs[target], `${name} publication admission`)
    assert.ok(needs(publisher.jobs[target]).includes('security'), `${name} must wait for full gate`)
  }
}

test('daily CI keeps fast checks and release publication waits for full real matrices', () =>
  checkPolicy(load()))

for (const [name, mutate, message] of [
  [
    'real matrix reintroduced to daily CI',
    (w) => {
      w.ci.jobs.accidental = { steps: [{ run: 'pnpm test:contract-bindings' }] }
    },
    /daily CI must not run/,
  ],
  [
    'release gate removed',
    (w) => {
      delete w['release-security'].jobs['resource-matrix']
    },
    /release matrix caller missing/,
  ],
  [
    'conditional release gate',
    (w) => {
      w['release-security'].jobs['resource-matrix'].if = 'false'
    },
    /must not be conditional/,
  ],
  [
    'advisory release gate',
    (w) => {
      w['release-security'].jobs['resource-matrix']['continue-on-error'] = true
    },
    /must block failures/,
  ],
  [
    'npm publication bypass',
    (w) => {
      delete w['release-npm'].jobs.publish.needs
    },
    /must wait for full gate/,
  ],
  [
    'image publication bypass',
    (w) => {
      delete w['release-images'].jobs.prepare.needs
    },
    /must wait for full gate/,
  ],
  [
    'real test removed',
    (w) => {
      w['release-matrix'].jobs['e2e-all-in-one'].steps = w['release-matrix'].jobs[
        'e2e-all-in-one'
      ].steps.filter((s) => s.run !== 'pnpm test:contract-bindings')
    },
    /must retain pnpm test:contract-bindings/,
  ],
  [
    'unexpected daily trigger',
    (w) => {
      w['release-matrix'].on.pull_request = null
    },
    /release-call-only/,
  ],
  [
    'fast catalog check removed',
    (w) => {
      w.ci.jobs.quality.steps = w.ci.jobs.quality.steps.filter(
        (s) => s.run !== 'pnpm check:contract-matrix'
      )
    },
    /daily schema\/catalog\/structure checks required/,
  ],
]) {
  test(`policy rejects ${name}`, () => {
    const workflows = load()
    mutate(workflows)
    assert.throws(() => checkPolicy(workflows), message)
  })
}
