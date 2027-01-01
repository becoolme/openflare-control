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
    const writes = Object.entries(other?.permissions ?? {})
      .filter(([, level]) => level === 'write')
      .map(([permission]) => permission)
    if (writes.length > 0) {
      assert.equal(
        other.if,
        MAIN_GUARD,
        `${name} holds write permissions (${writes.join(', ')}) and must be main-only`
      )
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

function checkAppBaseImagesJob(doc) {
  const job = doc.jobs['app-base-images']
  assert.ok(job, 'app-base-images job missing')
  assert.equal(job.if, MAIN_GUARD)
  assert.deepEqual(
    job.permissions,
    { contents: 'read', issues: 'write' },
    'the workflow token must stay read-only except for the failure issue'
  )
  assert.deepEqual(job.concurrency, {
    group: 'app-base-image-digest-refresh',
    'cancel-in-progress': false,
  })
  assert.equal(job.env, undefined, 'job-level env must not carry the token to every step')

  const steps = stepsOf(job)
  const checkoutIndex = steps.findIndex((step) => step.uses?.startsWith('actions/checkout@'))
  assert.ok(checkoutIndex >= 0, 'app-base-images checkout missing')
  assert.equal(steps[checkoutIndex].with?.['persist-credentials'], false)
  assert.equal(
    steps[checkoutIndex].with?.['fetch-depth'],
    0,
    'the refresh branch comparison needs a complete checkout'
  )
  const installIndex = steps.findIndex((step) =>
    String(step.run ?? '').includes('pnpm install --frozen-lockfile')
  )
  assert.ok(installIndex > checkoutIndex, 'install must follow the credential-free checkout')
  assert.equal(
    steps[installIndex].env?.HUSKY,
    '0',
    'automation install must not create local commit hooks it does not need'
  )

  const credentialGuardIndex = steps.findIndex(
    (step) => step.name === 'Require refresh GitHub App credentials'
  )
  assert.ok(
    credentialGuardIndex > installIndex,
    'GitHub App credentials must be checked after install'
  )
  assert.match(steps[credentialGuardIndex].run, /APP_BASE_IMAGE_REFRESH_CLIENT_ID/)
  assert.match(steps[credentialGuardIndex].run, /APP_BASE_IMAGE_REFRESH_PRIVATE_KEY/)
  assert.doesNotMatch(steps[credentialGuardIndex].run, /echo[^\n]*\$(?:CLIENT_ID|PRIVATE_KEY)/)

  const tokenIndex = steps.findIndex((step) =>
    step.uses?.startsWith('actions/create-github-app-token@')
  )
  assert.ok(
    tokenIndex > credentialGuardIndex,
    'the app token must be minted after the credential check'
  )
  assert.match(
    steps[tokenIndex].uses,
    /^actions\/create-github-app-token@[0-9a-f]{40}$/,
    'the app-token action must stay commit-pinned'
  )
  assert.equal(
    steps[tokenIndex].with?.['client-id'],
    '${{ secrets.APP_BASE_IMAGE_REFRESH_CLIENT_ID }}'
  )
  assert.equal(
    steps[tokenIndex].with?.['private-key'],
    '${{ secrets.APP_BASE_IMAGE_REFRESH_PRIVATE_KEY }}'
  )
  const permissionInputs = Object.keys(steps[tokenIndex].with ?? {})
    .filter((key) => key.startsWith('permission-'))
    .sort()
  assert.deepEqual(
    permissionInputs,
    ['permission-contents', 'permission-pull-requests'],
    'the installation token must request only branch and pull-request write access'
  )
  assert.equal(steps[tokenIndex].with?.['permission-contents'], 'write')
  assert.equal(steps[tokenIndex].with?.['permission-pull-requests'], 'write')

  const refreshIndex = steps.findIndex(
    (step) => String(step.run ?? '').trim() === 'node scripts/app-build/refresh-base-image-pr.mjs'
  )
  assert.ok(refreshIndex > tokenIndex, 'refresh publication must run after the app token is minted')
  assert.equal(
    steps[refreshIndex].env?.GH_TOKEN,
    '${{ steps.app-token.outputs.token }}',
    'the pull request must be opened as a GitHub App installation so pull_request CI starts normally'
  )

  const issueStep = steps.find((step) => step.name === 'Open or keep the failure issue')
  assert.ok(issueStep, 'app-base-images failure-issue step missing')
  assert.equal(issueStep.if, 'failure()')
  assert.equal(issueStep.env?.GH_TOKEN, '${{ secrets.GITHUB_TOKEN }}')
  assert.match(issueStep.run, /base image digest refresh failed/)
}

test('app base-image refresh publishes exactly one reviewed PR with least privilege', () => {
  checkAppBaseImagesJob(loadWorkflow())
})

for (const [name, mutate, message] of [
  [
    'publication token reverted to GITHUB_TOKEN',
    (doc) => {
      const step = doc.jobs['app-base-images'].steps.find((entry) =>
        String(entry.run ?? '').includes('refresh-base-image-pr.mjs')
      )
      step.env.GH_TOKEN = '${{ secrets.GITHUB_TOKEN }}'
    },
    /opened as a GitHub App installation/,
  ],
  [
    'app-token action pin weakened',
    (doc) => {
      const step = doc.jobs['app-base-images'].steps.find((entry) =>
        entry.uses?.startsWith('actions/create-github-app-token@')
      )
      step.uses = 'actions/create-github-app-token@v3'
    },
    /must stay commit-pinned/,
  ],
  [
    'app token granted an extra permission',
    (doc) => {
      const step = doc.jobs['app-base-images'].steps.find((entry) =>
        entry.uses?.startsWith('actions/create-github-app-token@')
      )
      step.with['permission-actions'] = 'write'
    },
    /only branch and pull-request write access/,
  ],
]) {
  test(`app base-image refresh policy rejects ${name}`, () => {
    const doc = loadWorkflow()
    mutate(doc)
    assert.throws(() => checkAppBaseImagesJob(doc), message)
  })
}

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
    'second unguarded job granted a write permission',
    (doc) => {
      doc.jobs.extra = { 'runs-on': 'ubuntu-24.04', permissions: { issues: 'write' }, steps: [] }
    },
    /holds write permissions .* and must be main-only/,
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
