// Regression fence for #949. The npm publish job executes third-party
// actions before the build, in the same job that holds NPM_TOKEN. A mutable
// action tag such as pnpm/action-setup@v6 can be repointed by its upstream
// owner, so every external action in that job must be pinned to a reviewed
// full commit SHA. The token itself must stay scoped to the publish step.
//
//   node --test scripts/test/release-npm-pinning.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parse } from 'yaml'

const source = readFileSync(
  new URL('../../.github/workflows/release-publish-npm.yml', import.meta.url),
  'utf8'
)
const workflow = parse(source)
const publishJob = workflow.jobs?.publish
const steps = publishJob?.steps ?? []

test('npm dispatcher calls the publish workflow pinned to main', () => {
  const dispatcher = parse(
    readFileSync(new URL('../../.github/workflows/release-npm.yml', import.meta.url), 'utf8')
  )
  assert.equal(
    dispatcher.jobs?.publish?.uses,
    'becoolme/openflare-control/.github/workflows/release-publish-npm.yml@main',
    'the publish workflow must be referenced at the default-branch ref'
  )
  assert.equal(
    dispatcher.jobs?.publish?.steps,
    undefined,
    'the dispatcher must not carry its own publish steps'
  )
  assert.deepEqual(
    dispatcher.jobs?.publish?.secrets,
    { NPM_TOKEN: '${{ secrets.NPM_TOKEN }}' },
    'the dispatcher must pass only NPM_TOKEN, by name, to the reusable workflow'
  )
  assert.equal(
    workflow.on?.workflow_call?.secrets?.NPM_TOKEN?.required,
    false,
    'the reusable workflow must declare NPM_TOKEN as optional: the release-publish environment secret supplies it, and the caller value is empty once the repository copy is deleted'
  )
})

const externalUses = steps
  .map((step) => step.uses)
  .filter((uses) => typeof uses === 'string' && !uses.startsWith('./'))

test('npm publish actions are pinned to full commit SHAs', () => {
  assert.ok(publishJob, 'npm publish job missing')
  assert.ok(externalUses.length >= 3, 'expected checkout, pnpm and node setup actions')

  for (const uses of externalUses) {
    assert.match(
      uses,
      /^[^@\s]+@[0-9a-f]{40}$/,
      `${uses} must be pinned to a reviewed full commit SHA, not a mutable ref`
    )
  }

  const actions = externalUses.map((uses) => uses.slice(0, uses.lastIndexOf('@')))
  for (const action of ['actions/checkout', 'pnpm/action-setup', 'actions/setup-node']) {
    assert.ok(actions.includes(action), `${action} pin missing from the publish job`)
  }
})

test('NPM_TOKEN is scoped to the publish step only', () => {
  const withToken = steps.filter((step) => JSON.stringify(step).includes('secrets.NPM_TOKEN'))
  assert.equal(withToken.length, 1, 'NPM_TOKEN must be referenced by exactly one step')

  const [publishStep] = withToken
  assert.match(
    publishStep.run ?? '',
    /pnpm --filter openflare-control publish --access public --provenance/,
    'NPM_TOKEN must belong to the npm publish command'
  )
  assert.deepEqual(
    publishStep.env,
    { NODE_AUTH_TOKEN: '${{ secrets.NPM_TOKEN }}' },
    'NPM_TOKEN must reach the publish step as NODE_AUTH_TOKEN only'
  )
  assert.equal(publishJob.env, undefined, 'NPM_TOKEN must not be scoped to the whole publish job')
})
