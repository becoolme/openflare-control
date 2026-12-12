// Release authorization policy for the two publishing workflows (#828).
//
// A v* tag push must not by itself publish signed images/assets, and a
// workflow_dispatch must not publish the npm package from an arbitrary
// ref. Both workflows therefore require approval of the protected
// `release-publish` GitHub environment (required reviewers plus a
// deployment-ref policy restricted to `main` and `v*` tags, configured in
// repository settings — see docs/security/release-authorization.md), and
// re-verify the triggering actor and ref in-workflow as defense in depth.
//
//   node --test scripts/test/release-authorization.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'

const ENVIRONMENT = 'release-publish'
const MAIN_GUARD = "github.ref == 'refs/heads/main'"

const load = () => ({
  images: parse(
    readFileSync(new URL('../../.github/workflows/release-images.yml', import.meta.url), 'utf8')
  ),
  npm: parse(
    readFileSync(new URL('../../.github/workflows/release-npm.yml', import.meta.url), 'utf8')
  ),
})

const needsOf = (job) => [job?.needs ?? []].flat()
const stepsOf = (job) => job?.steps ?? []
const runsOf = (job) =>
  stepsOf(job)
    .map((s) => s.run ?? '')
    .join('\n')

function transitiveNeeds(workflow, jobName) {
  const seen = new Set()
  const stack = [...needsOf(workflow.jobs[jobName])]
  while (stack.length > 0) {
    const next = stack.pop()
    if (seen.has(next)) continue
    seen.add(next)
    stack.push(...needsOf(workflow.jobs[next]))
  }
  return seen
}

function checkImages(images) {
  assert.deepEqual(images.on.push.tags, ['v*'], 'release images stay triggered by v* tags only')
  const gate = images.jobs['release-authorization']
  assert.ok(gate, 'release-authorization job missing')
  assert.equal(
    gate.environment,
    ENVIRONMENT,
    'release authorization must deploy to the protected release-publish environment'
  )
  assert.equal(gate.if, undefined, 'release authorization must not be conditional')
  assert.equal(gate['continue-on-error'], undefined, 'release authorization must block failures')
  assert.equal(gate.permissions?.contents, 'read', 'release authorization token must be read-only')
  for (const permission of ['packages', 'id-token', 'attestations']) {
    assert.notEqual(
      gate.permissions?.[permission],
      'write',
      `release authorization must not hold publishing permission ${permission}`
    )
  }
  assert.ok(stepsOf(gate).length > 0, 'release authorization must verify the actor in-workflow')
  for (const step of stepsOf(gate)) {
    assert.ok(
      !step.uses?.startsWith('actions/checkout@'),
      'release authorization must not check out the ref before approval'
    )
  }
  assert.doesNotMatch(
    runsOf(gate),
    /docker (?:push|build)|cosign sign|gh release|npm publish|publish --access/,
    'release authorization must not publish, sign, or release anything'
  )
  const gateRuns = runsOf(gate)
  assert.match(
    gateRuns,
    /collaborators\/\$ACTOR\/permission/,
    'release authorization must verify the triggering actor repository permission'
  )
  assert.match(
    gateRuns,
    /admin\|maintain/,
    'release authorization requires an admin or maintain actor'
  )
  assert.match(gateRuns, /refs\/heads\/main/, 'release authorization must check the dispatch ref')
  assert.match(gateRuns, /refs\/tags\/v\*/, 'release authorization must check the tag ref')
  for (const step of stepsOf(gate)) {
    assert.doesNotMatch(
      step.run ?? '',
      /\$\{\{/,
      'release authorization inputs must arrive through env, not inline expressions'
    )
  }
  assert.ok(
    needsOf(images.jobs.security).includes('release-authorization'),
    'the security gate must wait for release authorization'
  )
  for (const publishJob of ['images', 'manifests', 'release-assets']) {
    assert.ok(
      transitiveNeeds(images, publishJob).has('release-authorization'),
      `${publishJob} must wait for release authorization`
    )
  }
}

function checkNpm(npm) {
  assert.equal(
    npm.jobs.security.if,
    MAIN_GUARD,
    'npm security gate must be main-only (github.ref == refs/heads/main)'
  )
  assert.equal(
    npm.jobs.publish.if,
    MAIN_GUARD,
    'npm publication must be main-only (github.ref == refs/heads/main)'
  )
  assert.equal(
    npm.jobs.publish['continue-on-error'],
    undefined,
    'npm publication must block failures'
  )
  assert.equal(
    npm.jobs.publish.environment,
    ENVIRONMENT,
    'npm publication must deploy to the protected release-publish environment'
  )
  assert.ok(
    needsOf(npm.jobs.publish).includes('security'),
    'npm publication must wait for the security gate'
  )

  const steps = stepsOf(npm.jobs.publish)
  const verifyIndex = steps.findIndex((s) => s.name === 'Verify the release actor and ref')
  const checkoutIndex = steps.findIndex((s) => s.uses?.startsWith('actions/checkout@'))
  assert.ok(verifyIndex >= 0, 'npm publication must verify the release actor in-workflow')
  assert.ok(checkoutIndex >= 0, 'npm publication checkout missing')
  assert.ok(verifyIndex < checkoutIndex, 'npm actor verification must run before checkout')
  const verifyRun = steps[verifyIndex].run ?? ''
  assert.match(
    verifyRun,
    /collaborators\/\$ACTOR\/permission/,
    'npm publication must verify the triggering actor repository permission'
  )
  assert.match(verifyRun, /admin\|maintain/, 'npm publication requires an admin or maintain actor')
  assert.match(verifyRun, /refs\/heads\/main/, 'npm publication must check the dispatch ref')
  assert.doesNotMatch(
    verifyRun,
    /\$\{\{/,
    'npm actor verification inputs must arrive through env, not inline expressions'
  )

  assert.equal(
    steps[checkoutIndex].with?.ref,
    '${{ github.sha }}',
    'npm publication must check out the immutable validated commit, not a moving ref'
  )

  const publishIndex = steps.findIndex((s) => (s.run ?? '').includes('publish --access public'))
  assert.ok(publishIndex >= 0, 'npm publish step missing')
  const immutableIndex = steps.findIndex((s) => s.name === 'Verify the immutable release commit')
  assert.ok(immutableIndex >= 0, 'npm publication must verify the immutable release commit')
  assert.ok(
    immutableIndex > checkoutIndex && immutableIndex < publishIndex,
    'immutable commit verification must run after checkout and before publishing'
  )
  const immutableRun = steps[immutableIndex].run ?? ''
  assert.match(
    immutableRun,
    /git rev-parse HEAD/,
    'immutable commit check must resolve the checked-out HEAD'
  )
  assert.match(
    immutableRun,
    /EXPECTED_SHA/,
    'immutable commit check must compare against the validated SHA'
  )
  assert.match(
    immutableRun,
    /git status --porcelain/,
    'immutable commit check must require a clean tree'
  )

  const publishRun = steps[publishIndex].run ?? ''
  assert.match(
    publishRun,
    /--access public --provenance/,
    'npm publication must keep public provenance publishing'
  )
  assert.doesNotMatch(
    publishRun,
    /--no-git-checks/,
    'npm publication must keep pnpm git checks enabled (no --no-git-checks)'
  )
  assert.doesNotMatch(
    JSON.stringify(npm),
    /no-git-checks/,
    'npm publication must keep pnpm git checks enabled (no --no-git-checks)'
  )
}

function checkAuthorization(workflows) {
  checkImages(workflows.images)
  checkNpm(workflows.npm)
}

test('release workflows require protected-environment authorization before publishing', () =>
  checkAuthorization(load()))

// Execute the real in-workflow verification blocks against dummy actors
// and refs, with `gh` stubbed to report a chosen repository role. A
// refused authorization must fail before any checkout, build, or publish
// step can run — the verification steps are the first steps of their jobs.
function runVerification(script, env, role) {
  const dir = mkdtempSync(join(tmpdir(), 'release-authorization-'))
  try {
    const stub = join(dir, 'gh')
    writeFileSync(
      stub,
      [
        '#!/bin/sh',
        'case "$*" in',
        '  *"/collaborators/"*"/permission"*) printf "%s\\n" "$STUB_ROLE" ;;',
        '  *) echo "unexpected gh invocation: $*" >&2; exit 9 ;;',
        'esac',
        '',
      ].join('\n')
    )
    chmodSync(stub, 0o755)
    const scriptPath = join(dir, 'verify.sh')
    writeFileSync(scriptPath, script)
    return spawnSync('bash', [scriptPath], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        GH_TOKEN: 'dummy-token',
        GITHUB_REPOSITORY: 'example/example',
        STUB_ROLE: role,
        ...env,
      },
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('image authorization refuses a write-role actor pushing a tag', () => {
  const script = stepsOf(load().images.jobs['release-authorization'])[0].run
  const refused = runVerification(
    script,
    {
      EVENT_NAME: 'push',
      REF: 'refs/tags/v1.2.3',
      REF_TYPE: 'tag',
      REF_NAME: 'v1.2.3',
      ACTOR: 'dummy-writer',
    },
    'write'
  )
  assert.notEqual(
    refused.status,
    0,
    `write-role tag push must be refused:\n${refused.stdout}${refused.stderr}`
  )
})

test('image authorization refuses a dispatch from a feature branch', () => {
  const script = stepsOf(load().images.jobs['release-authorization'])[0].run
  const refused = runVerification(
    script,
    {
      EVENT_NAME: 'workflow_dispatch',
      REF: 'refs/heads/feature-work',
      REF_TYPE: 'branch',
      REF_NAME: 'feature-work',
      ACTOR: 'dummy-admin',
    },
    'admin'
  )
  assert.notEqual(
    refused.status,
    0,
    `feature-branch dispatch must be refused:\n${refused.stdout}${refused.stderr}`
  )
})

test('image authorization accepts an admin actor on a v* tag push and an admin on main dispatch', () => {
  const script = stepsOf(load().images.jobs['release-authorization'])[0].run
  const tagPush = runVerification(
    script,
    {
      EVENT_NAME: 'push',
      REF: 'refs/tags/v1.2.3',
      REF_TYPE: 'tag',
      REF_NAME: 'v1.2.3',
      ACTOR: 'dummy-admin',
    },
    'admin'
  )
  assert.equal(
    tagPush.status,
    0,
    `admin tag push must be authorized:\n${tagPush.stdout}${tagPush.stderr}`
  )
  const mainDispatch = runVerification(
    script,
    {
      EVENT_NAME: 'workflow_dispatch',
      REF: 'refs/heads/main',
      REF_TYPE: 'branch',
      REF_NAME: 'main',
      ACTOR: 'dummy-maintain',
    },
    'maintain'
  )
  assert.equal(
    mainDispatch.status,
    0,
    `maintain main dispatch must be authorized:\n${mainDispatch.stdout}${mainDispatch.stderr}`
  )
})

test('npm authorization refuses a non-main dispatch and a write-role dispatcher', () => {
  const workflows = load()
  const script = stepsOf(workflows.npm.jobs.publish).find(
    (s) => s.name === 'Verify the release actor and ref'
  ).run
  const feature = runVerification(
    script,
    { EVENT_NAME: 'workflow_dispatch', REF: 'refs/heads/feature-work', ACTOR: 'dummy-admin' },
    'admin'
  )
  assert.notEqual(
    feature.status,
    0,
    `feature-branch dispatch must be refused:\n${feature.stdout}${feature.stderr}`
  )
  const writeRole = runVerification(
    script,
    { EVENT_NAME: 'workflow_dispatch', REF: 'refs/heads/main', ACTOR: 'dummy-writer' },
    'write'
  )
  assert.notEqual(
    writeRole.status,
    0,
    `write-role dispatcher must be refused:\n${writeRole.stdout}${writeRole.stderr}`
  )
  const authorized = runVerification(
    script,
    { EVENT_NAME: 'workflow_dispatch', REF: 'refs/heads/main', ACTOR: 'dummy-admin' },
    'admin'
  )
  assert.equal(
    authorized.status,
    0,
    `admin main dispatch must be authorized:\n${authorized.stdout}${authorized.stderr}`
  )
})

for (const [name, mutate, message] of [
  [
    'image authorization environment removed',
    (w) => {
      delete w.images.jobs['release-authorization'].environment
    },
    /protected release-publish environment/,
  ],
  [
    'image authorization made conditional',
    (w) => {
      w.images.jobs['release-authorization'].if = 'false'
    },
    /must not be conditional/,
  ],
  [
    'image authorization made advisory',
    (w) => {
      w.images.jobs['release-authorization']['continue-on-error'] = true
    },
    /must block failures/,
  ],
  [
    'image authorization granted packages write',
    (w) => {
      w.images.jobs['release-authorization'].permissions.packages = 'write'
    },
    /publishing permission packages/,
  ],
  [
    'image authorization checks out the ref',
    (w) => {
      w.images.jobs['release-authorization'].steps.unshift({ uses: 'actions/checkout@v7' })
    },
    /must not check out/,
  ],
  [
    'image authorization publishes',
    (w) => {
      w.images.jobs['release-authorization'].steps.push({ run: 'docker push example/image:tag' })
    },
    /must not publish/,
  ],
  [
    'image actor verification removed',
    (w) => {
      w.images.jobs['release-authorization'].steps = [{ run: 'echo authorized' }]
    },
    /must verify the triggering actor/,
  ],
  [
    'security gate bypasses image authorization',
    (w) => {
      delete w.images.jobs.security.needs
    },
    /must wait for release authorization/,
  ],
  [
    'image build bypasses image authorization',
    (w) => {
      w.images.jobs.images.needs = []
    },
    /images must wait for release authorization/,
  ],
  [
    'image tag trigger widened',
    (w) => {
      w.images.on.push.tags = ['*']
    },
    /v\* tags only/,
  ],
  [
    'npm main guard removed from publish',
    (w) => {
      delete w.npm.jobs.publish.if
    },
    /npm publication must be main-only/,
  ],
  [
    'npm main guard widened',
    (w) => {
      w.npm.jobs.publish.if = 'always()'
    },
    /npm publication must be main-only/,
  ],
  [
    'npm security gate dispatchable from any ref',
    (w) => {
      delete w.npm.jobs.security.if
    },
    /npm security gate must be main-only/,
  ],
  [
    'npm publish environment removed',
    (w) => {
      delete w.npm.jobs.publish.environment
    },
    /protected release-publish environment/,
  ],
  [
    'npm publication bypasses the security gate',
    (w) => {
      delete w.npm.jobs.publish.needs
    },
    /must wait for the security gate/,
  ],
  [
    'npm actor verification removed',
    (w) => {
      w.npm.jobs.publish.steps = w.npm.jobs.publish.steps.filter(
        (s) => s.name !== 'Verify the release actor and ref'
      )
    },
    /must verify the release actor/,
  ],
  [
    'npm actor verification moved after checkout',
    (w) => {
      const steps = w.npm.jobs.publish.steps
      const [verify] = steps.splice(0, 1)
      steps.splice(1, 0, verify)
    },
    /must run before checkout/,
  ],
  [
    'npm checkout follows the moving branch',
    (w) => {
      const checkout = w.npm.jobs.publish.steps.find((s) => s.uses?.startsWith('actions/checkout@'))
      checkout.with.ref = '${{ github.ref }}'
    },
    /immutable validated commit/,
  ],
  [
    'npm immutable commit verification removed',
    (w) => {
      w.npm.jobs.publish.steps = w.npm.jobs.publish.steps.filter(
        (s) => s.name !== 'Verify the immutable release commit'
      )
    },
    /must verify the immutable release commit/,
  ],
  [
    'npm git checks disabled',
    (w) => {
      const publish = w.npm.jobs.publish.steps.find((s) =>
        (s.run ?? '').includes('publish --access public')
      )
      publish.run += ' --no-git-checks'
    },
    /keep pnpm git checks enabled/,
  ],
  [
    'npm provenance publication removed',
    (w) => {
      const publish = w.npm.jobs.publish.steps.find((s) =>
        (s.run ?? '').includes('publish --access public')
      )
      publish.run = publish.run.replace(' --provenance', '')
    },
    /public provenance/,
  ],
]) {
  test(`release authorization policy rejects ${name}`, () => {
    const workflows = load()
    mutate(workflows)
    assert.throws(() => checkAuthorization(workflows), message)
  })
}
