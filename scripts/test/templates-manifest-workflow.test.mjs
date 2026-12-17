// The template-manifest job holds an `issues: write` token and runs
// `pnpm install`, which executes lifecycle scripts from the checked-out
// ref. A manual dispatch from any branch would therefore let anyone with
// write access run branch-controlled code with that token (issue #1381).
// The job must stay restricted to the reviewed `main` revision, like the
// sibling job in security-advisories.yml, and the checkout must not
// persist the job token for later steps: the manifest check talks to
// public registries and the issue step receives its token through env.
//
//   node --test scripts/test/templates-manifest-workflow.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

const root = fileURLToPath(new URL('../..', import.meta.url))
const MAIN_GUARD = "github.ref == 'refs/heads/main'"

const loadWorkflow = () =>
  parse(readFileSync(join(root, '.github', 'workflows', 'templates-manifest.yml'), 'utf8'))
const stepsOf = (job) => job?.steps ?? []
const checkoutStep = (doc) =>
  stepsOf(doc.jobs.manifests).find((step) => step.uses?.startsWith('actions/checkout@'))

function checkManifestsWorkflow(doc) {
  assert.deepEqual(
    Object.keys(doc?.on ?? {}).sort(),
    ['schedule', 'workflow_dispatch'],
    'template-manifest workflow must only run on its schedule and manual dispatch'
  )
  assert.equal(
    typeof doc.on.schedule?.[0]?.cron,
    'string',
    'the nightly schedule must stay (it runs on the default branch, so the main guard passes)'
  )
  assert.deepEqual(
    doc.permissions,
    { contents: 'read' },
    'workflow token must default to read-only with no other permission granted'
  )

  const job = doc.jobs?.manifests
  assert.ok(job, 'manifests job missing')
  assert.equal(
    job.if,
    MAIN_GUARD,
    'manifests job must be main-only (github.ref == refs/heads/main) before it can hold the issues:write token'
  )
  assert.deepEqual(
    job.permissions,
    { contents: 'read', issues: 'write' },
    'manifests job must keep only the read and issues:write permissions it needs to open the failure issue'
  )
  for (const [name, other] of Object.entries(doc.jobs)) {
    if (other?.permissions?.issues === 'write') {
      assert.equal(other.if, MAIN_GUARD, `${name} holds issues:write and must be main-only`)
    }
  }

  const steps = stepsOf(job)
  const checkoutIndex = steps.findIndex((step) => step.uses?.startsWith('actions/checkout@'))
  assert.ok(checkoutIndex >= 0, 'manifests checkout missing')
  assert.equal(
    steps[checkoutIndex].with?.['persist-credentials'],
    false,
    'checkout must not persist the job token where pnpm install lifecycle scripts can read it'
  )
  const installIndex = steps.findIndex((step) =>
    String(step.run ?? '').includes('pnpm install --frozen-lockfile')
  )
  assert.ok(installIndex >= 0, 'manifests pnpm install step missing')
  assert.ok(
    checkoutIndex < installIndex,
    'checkout must run before pnpm install so the non-persisted token setting applies first'
  )
  const checkIndex = steps.findIndex((step) =>
    String(step.run ?? '').includes('node scripts/templates/check-manifests.mjs --json')
  )
  assert.ok(checkIndex > installIndex, 'manifest check must run after install')

  const issueStep = steps.find((step) => step.name === 'Open or keep the failure issue')
  assert.ok(issueStep, 'failure-issue step missing')
  assert.equal(issueStep.if, 'failure()')
  assert.equal(
    issueStep.env?.GH_TOKEN,
    '${{ secrets.GITHUB_TOKEN }}',
    'the issue step must receive its token through step-scoped env, not a persisted checkout credential'
  )
  assert.equal(job.env, undefined, 'job-level env must not carry the token to every step')
}

test('template-manifest dispatch is restricted to the main branch', () => {
  checkManifestsWorkflow(loadWorkflow())
})

test('app base-image digest check stays main-only with the same safeguards', () => {
  const doc = loadWorkflow()
  const job = doc.jobs['app-base-images']
  assert.ok(job, 'app-base-images job missing')
  assert.equal(job.if, MAIN_GUARD)
  assert.deepEqual(job.permissions, { contents: 'read', issues: 'write' })
  const steps = stepsOf(job)
  const checkout = steps.find((step) => step.uses?.startsWith('actions/checkout@'))
  assert.equal(checkout?.with?.['persist-credentials'], false)
  assert.ok(
    steps.some((step) =>
      String(step.run ?? '').includes('node scripts/app-build/check-base-images.mjs --json')
    ),
    'app base-image digest check step missing'
  )
})

for (const [name, mutate, message] of [
  [
    'main guard removed',
    (doc) => {
      delete doc.jobs.manifests.if
    },
    /manifests job must be main-only/,
  ],
  [
    'main guard widened',
    (doc) => {
      doc.jobs.manifests.if = 'always()'
    },
    /manifests job must be main-only/,
  ],
  [
    'main guard keyed on the event instead of the ref',
    (doc) => {
      doc.jobs.manifests.if = "github.event_name == 'schedule'"
    },
    /manifests job must be main-only/,
  ],
  [
    'checkout credentials persisted',
    (doc) => {
      checkoutStep(doc).with['persist-credentials'] = true
    },
    /must not persist the job token/,
  ],
  [
    'checkout credential persistence removed',
    (doc) => {
      delete checkoutStep(doc).with['persist-credentials']
    },
    /must not persist the job token/,
  ],
  [
    'extra write permission granted to the manifests job',
    (doc) => {
      doc.jobs.manifests.permissions.packages = 'write'
    },
    /keep only the read and issues:write permissions/,
  ],
  [
    'second unguarded job granted issues:write',
    (doc) => {
      doc.jobs.extra = { 'runs-on': 'ubuntu-24.04', permissions: { issues: 'write' }, steps: [] }
    },
    /holds issues:write and must be main-only/,
  ],
  [
    'token moved to job-level env',
    (doc) => {
      doc.jobs.manifests.env = { GH_TOKEN: '${{ secrets.GITHUB_TOKEN }}' }
    },
    /must not carry the token to every step/,
  ],
]) {
  test(`template-manifest policy rejects ${name}`, () => {
    const doc = loadWorkflow()
    mutate(doc)
    assert.throws(() => checkManifestsWorkflow(doc), message)
  })
}
