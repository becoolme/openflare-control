// Release authorization policy for the two publishing workflows (#828).
//
// Enforcement must not live only in the workflow copy carried by the ref
// being released: a tag push, or a dispatch from a branch/tag, runs that
// ref's workflow revision, which could omit the gate entirely. The image
// workflow therefore has no tag-push trigger and runs only when
// dispatched from `main` with the release tag as input; its
// authorization job (the default-branch copy) verifies the actor, that
// the named tag exists, and that it resolves to a commit on `main`, and
// every downstream job checks out that exact commit. The npm dispatcher
// references its publish workflow at a full commit SHA; the pinned copy
// re-checks the ref and actor. Both paths additionally require approval of the
// protected `release-publish` GitHub environment (required reviewers
// plus a deployment-ref policy restricted to `main`, configured in
// repository settings — see docs/security/release-authorization.md).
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
const NPM_PUBLISH_WORKFLOW_PIN =
  'becoolme/openflare-control/.github/workflows/release-publish-npm.yml@710374e23e714f173685ea7e30764c1f8ccb0178'

const load = () => ({
  images: parse(
    readFileSync(new URL('../../.github/workflows/release-images.yml', import.meta.url), 'utf8')
  ),
  npm: parse(
    readFileSync(new URL('../../.github/workflows/release-npm.yml', import.meta.url), 'utf8')
  ),
  npmPublish: parse(
    readFileSync(
      new URL('../../.github/workflows/release-publish-npm.yml', import.meta.url),
      'utf8'
    )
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
  assert.equal(
    images.on.push,
    undefined,
    'release images must not trigger on a tag push (the running workflow copy would come from the tagged commit)'
  )
  assert.ok(images.on.workflow_dispatch, 'release images stay manually dispatchable')
  assert.equal(
    images.on.workflow_dispatch.inputs?.tag?.required,
    true,
    'the release tag must be an explicit dispatch input, not derived from the dispatch or tag ref'
  )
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
  assert.match(
    gateRuns,
    /refs\/heads\/main/,
    'release authorization must require a dispatch from the default branch'
  )
  assert.match(
    gateRuns,
    /git\/ref\/tags\/\$RELEASE_TAG/,
    'release authorization must verify the named tag exists as a tag ref'
  )
  assert.match(
    gateRuns,
    /commits\/\$RELEASE_TAG/,
    'release authorization must resolve the tag to its exact commit'
  )
  assert.match(
    gateRuns,
    /compare\/main\.\.\.\$release_sha/,
    'release authorization must verify the tagged commit is on main'
  )
  assert.match(
    gateRuns,
    /^\s*behind\|identical\) ;;$/m,
    "release authorization must accept exactly the compare statuses GitHub returns for a commit on main ('behind', 'identical')"
  )
  assert.doesNotMatch(
    gateRuns,
    /\bequal\)/,
    "GitHub's compare API reports 'identical', never 'equal', for main's HEAD"
  )
  assert.match(
    gateRuns,
    /is not on main/,
    'release authorization must refuse a tagged commit that is not on main'
  )
  assert.equal(
    stepsOf(gate)[0].env?.RELEASE_TAG,
    '${{ inputs.tag }}',
    'the release tag input must reach the authorization step through env'
  )
  for (const step of stepsOf(gate)) {
    assert.doesNotMatch(
      step.run ?? '',
      /\$\{\{/,
      'release authorization inputs must arrive through env, not inline expressions'
    )
  }
  assert.equal(
    gate.outputs?.release_sha,
    '${{ steps.authorize.outputs.release_sha }}',
    'release authorization must output the validated release commit'
  )
  assert.equal(
    stepsOf(gate)[0].id,
    'authorize',
    'the authorization step must expose the validated tag and commit as outputs'
  )
  assert.ok(
    needsOf(images.jobs.security).includes('release-authorization'),
    'the security gate must wait for release authorization'
  )
  assert.equal(
    images.jobs.security.with?.source_sha,
    '${{ needs.release-authorization.outputs.release_sha }}',
    'the security gate must test the exact validated release commit'
  )
  assert.ok(
    needsOf(images.jobs.prepare).includes('release-authorization'),
    'prepare must receive the validated release commit directly'
  )
  assert.equal(
    images.jobs.prepare.outputs?.release_sha,
    '${{ needs.release-authorization.outputs.release_sha }}',
    'prepare must re-export the validated release commit for downstream jobs'
  )
  // Every first-party checkout downstream of authorization must pin the
  // validated commit; the only exception is the pinned Runtime checkout
  // in the cells leg, which names its own repository.
  for (const [jobName, job] of Object.entries(images.jobs)) {
    if (jobName === 'release-authorization' || jobName === 'security') continue
    for (const step of stepsOf(job).filter((s) => s.uses?.startsWith('actions/checkout@'))) {
      if (step.with?.repository === 'becoolme/openflare') continue
      assert.match(
        step.with?.ref ?? '',
        /release_sha/,
        `${jobName} checkout must use the validated release commit, not the dispatch ref`
      )
    }
  }
  assert.match(
    images.jobs['release-assets'].if ?? '',
    /github\.ref == 'refs\/heads\/main'/,
    'release assets must publish only from a default-branch dispatch'
  )
  assert.doesNotMatch(
    images.jobs['release-assets'].if ?? '',
    /ref_type == 'tag'/,
    'release assets must not key on a tag ref'
  )
  for (const publishJob of ['images', 'manifests', 'release-assets']) {
    assert.ok(
      transitiveNeeds(images, publishJob).has('release-authorization'),
      `${publishJob} must wait for release authorization`
    )
  }
}

function checkNpm(npm, npmPublish) {
  // The dispatcher must reference the publish workflow at an immutable
  // commit, so a later default-branch change cannot silently replace the
  // guards or publish logic executed by future dispatches.
  assert.equal(
    npm.jobs.publish.uses,
    NPM_PUBLISH_WORKFLOW_PIN,
    'npm dispatcher must call the publish workflow pinned to a full commit SHA'
  )
  assert.equal(
    npm.jobs.publish.if,
    MAIN_GUARD,
    'npm dispatcher must be main-only (github.ref == refs/heads/main)'
  )
  assert.equal(
    npm.jobs.publish.secrets?.NPM_TOKEN,
    '${{ secrets.NPM_TOKEN }}',
    'npm dispatcher must pass NPM_TOKEN by name to the reusable publish workflow, never secrets: inherit'
  )
  assert.notEqual(
    npm.jobs.publish.secrets,
    'inherit',
    'npm dispatcher must not inherit every repository secret into the publish workflow'
  )
  assert.equal(
    npmPublish.jobs.security.if,
    MAIN_GUARD,
    'npm security gate must be main-only (github.ref == refs/heads/main)'
  )
  assert.equal(
    npmPublish.jobs.security.with?.source_sha,
    '${{ github.sha }}',
    'npm security gate must test the exact dispatch commit'
  )
  assert.equal(
    npmPublish.jobs.publish.if,
    MAIN_GUARD,
    'npm publication must be main-only (github.ref == refs/heads/main)'
  )
  assert.equal(
    npmPublish.jobs.publish['continue-on-error'],
    undefined,
    'npm publication must block failures'
  )
  assert.equal(
    npmPublish.jobs.publish.environment,
    ENVIRONMENT,
    'npm publication must deploy to the protected release-publish environment'
  )
  assert.ok(
    needsOf(npmPublish.jobs.publish).includes('security'),
    'npm publication must wait for the security gate'
  )

  const steps = stepsOf(npmPublish.jobs.publish)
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
    JSON.stringify(npmPublish),
    /no-git-checks/,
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
  checkNpm(workflows.npm, workflows.npmPublish)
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
        '  *"/git/ref/tags/"*) printf "%s\\n" "${STUB_TAG_OBJECT_TYPE:-commit}" ;;',
        '  *"/commits/"*) printf "%s\\n" "${STUB_TAG_SHA:-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa}" ;;',
        '  *"/compare/"*) printf "%s\\n" "${STUB_COMPARE_STATUS:-behind}" ;;',
        '  *) echo "unexpected gh invocation: $*" >&2; exit 9 ;;',
        'esac',
        '',
      ].join('\n')
    )
    chmodSync(stub, 0o755)
    const scriptPath = join(dir, 'verify.sh')
    writeFileSync(scriptPath, script)
    const outputPath = join(dir, 'github-output')
    const result = spawnSync('bash', [scriptPath], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        GH_TOKEN: 'dummy-token',
        GITHUB_REPOSITORY: 'example/example',
        GITHUB_OUTPUT: outputPath,
        STUB_ROLE: role,
        ...env,
      },
    })
    let githubOutput = ''
    try {
      githubOutput = readFileSync(outputPath, 'utf8')
    } catch {
      githubOutput = ''
    }
    return { ...result, githubOutput }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const imageEnv = (overrides = {}) => ({
  EVENT_NAME: 'workflow_dispatch',
  REF: 'refs/heads/main',
  ACTOR: 'dummy-admin',
  RELEASE_TAG: 'v1.2.3',
  ...overrides,
})

test('image authorization refuses a write-role actor dispatching from main', () => {
  const script = stepsOf(load().images.jobs['release-authorization'])[0].run
  const refused = runVerification(script, imageEnv({ ACTOR: 'dummy-writer' }), 'write')
  assert.notEqual(
    refused.status,
    0,
    `write-role dispatcher must be refused:\n${refused.stdout}${refused.stderr}`
  )
})

test('image authorization refuses a dispatch from a feature branch', () => {
  const script = stepsOf(load().images.jobs['release-authorization'])[0].run
  const refused = runVerification(script, imageEnv({ REF: 'refs/heads/feature-work' }), 'admin')
  assert.notEqual(
    refused.status,
    0,
    `feature-branch dispatch must be refused:\n${refused.stdout}${refused.stderr}`
  )
})

test('image authorization refuses a tag push event', () => {
  const script = stepsOf(load().images.jobs['release-authorization'])[0].run
  const refused = runVerification(
    script,
    imageEnv({ EVENT_NAME: 'push', REF: 'refs/tags/v1.2.3' }),
    'admin'
  )
  assert.notEqual(
    refused.status,
    0,
    `tag push events must be refused:\n${refused.stdout}${refused.stderr}`
  )
})

test('image authorization refuses a tag whose commit is not on main', () => {
  const script = stepsOf(load().images.jobs['release-authorization'])[0].run
  for (const status of ['diverged', 'ahead']) {
    const refused = runVerification(script, imageEnv({ STUB_COMPARE_STATUS: status }), 'admin')
    assert.notEqual(
      refused.status,
      0,
      `off-main tag commit (${status}) must be refused:\n${refused.stdout}${refused.stderr}`
    )
    assert.match(
      `${refused.stdout}${refused.stderr}`,
      /is not on main/,
      `off-main refusal must name the reason:\n${refused.stdout}${refused.stderr}`
    )
  }
})

test('image authorization refuses a missing tag ref and a malformed tag input', () => {
  const script = stepsOf(load().images.jobs['release-authorization'])[0].run
  const missingTag = runVerification(script, imageEnv({ STUB_TAG_OBJECT_TYPE: 'blob' }), 'admin')
  assert.notEqual(
    missingTag.status,
    0,
    `a non-tag ref must be refused:\n${missingTag.stdout}${missingTag.stderr}`
  )
  const malformed = runVerification(script, imageEnv({ RELEASE_TAG: 'main' }), 'admin')
  assert.notEqual(
    malformed.status,
    0,
    `a non-v* tag input must be refused:\n${malformed.stdout}${malformed.stderr}`
  )
  const unresolved = runVerification(script, imageEnv({ STUB_TAG_SHA: 'not-a-sha' }), 'admin')
  assert.notEqual(
    unresolved.status,
    0,
    `a malformed resolved commit must be refused:\n${unresolved.stdout}${unresolved.stderr}`
  )
})

test('image authorization accepts an admin or maintain dispatch from main naming an on-main tag', () => {
  const script = stepsOf(load().images.jobs['release-authorization'])[0].run
  for (const [actor, role] of [
    ['dummy-admin', 'admin'],
    ['dummy-maintain', 'maintain'],
  ]) {
    const authorized = runVerification(script, imageEnv({ ACTOR: actor }), role)
    assert.equal(
      authorized.status,
      0,
      `${role} main dispatch must be authorized:\n${authorized.stdout}${authorized.stderr}`
    )
    assert.match(
      authorized.githubOutput,
      /release_sha=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/,
      'authorization must output the exact validated release commit'
    )
    assert.match(
      authorized.githubOutput,
      /tag=v1\.2\.3/,
      'authorization must output the validated release tag'
    )
  }
  // GitHub's compare API reports 'identical' (not 'equal') when the tagged
  // commit is main's HEAD, which is the usual case right after cut-release.
  const atHead = runVerification(script, imageEnv({ STUB_COMPARE_STATUS: 'identical' }), 'admin')
  assert.equal(
    atHead.status,
    0,
    `a tag at the main HEAD commit must be authorized:\n${atHead.stdout}${atHead.stderr}`
  )
  const unknown = runVerification(script, imageEnv({ STUB_COMPARE_STATUS: 'equal' }), 'admin')
  assert.notEqual(unknown.status, 0, 'an unrecognised compare status must be refused')
})

test('npm authorization refuses a non-main dispatch and a write-role dispatcher', () => {
  const workflows = load()
  const script = stepsOf(workflows.npmPublish.jobs.publish).find(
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
    'image tag push trigger restored',
    (w) => {
      w.images.on.push = { tags: ['v*'] }
    },
    /must not trigger on a tag push/,
  ],
  [
    'image on-main verification removed',
    (w) => {
      const step = w.images.jobs['release-authorization'].steps[0]
      step.run = step.run.replace('compare/main...$release_sha', 'compare/main...main')
    },
    /verify the tagged commit is on main/,
  ],
  [
    'security gate not pinned to the release commit',
    (w) => {
      delete w.images.jobs.security.with.source_sha
    },
    /exact validated release commit/,
  ],
  [
    'image build checkout follows the dispatch ref',
    (w) => {
      const checkout = w.images.jobs.images.steps.find((s) =>
        s.uses?.startsWith('actions/checkout@')
      )
      checkout.with.ref = '${{ github.sha }}'
    },
    /checkout must use the validated release commit/,
  ],
  [
    'release assets keyed on the tag ref',
    (w) => {
      w.images.jobs['release-assets'].if = "github.ref_type == 'tag'"
    },
    /only from a default-branch dispatch/,
  ],
  [
    'npm dispatcher main guard removed',
    (w) => {
      delete w.npm.jobs.publish.if
    },
    /npm dispatcher must be main-only/,
  ],
  [
    'npm publish workflow pin replaced by a mutable ref',
    (w) => {
      w.npm.jobs.publish.uses =
        'becoolme/openflare-control/.github/workflows/release-publish-npm.yml@v1'
    },
    /pinned to a full commit SHA/,
  ],
  [
    'npm dispatcher does not pass NPM_TOKEN to the reusable workflow',
    (w) => {
      delete w.npm.jobs.publish.secrets
    },
    /pass NPM_TOKEN by name/,
  ],
  [
    'npm dispatcher inherits every secret',
    (w) => {
      w.npm.jobs.publish.secrets = 'inherit'
    },
    /must pass NPM_TOKEN by name/,
  ],
  [
    'npm main guard removed from publish',
    (w) => {
      delete w.npmPublish.jobs.publish.if
    },
    /npm publication must be main-only/,
  ],
  [
    'npm main guard widened',
    (w) => {
      w.npmPublish.jobs.publish.if = 'always()'
    },
    /npm publication must be main-only/,
  ],
  [
    'npm security gate dispatchable from any ref',
    (w) => {
      delete w.npmPublish.jobs.security.if
    },
    /npm security gate must be main-only/,
  ],
  [
    'npm security gate not pinned to the dispatch commit',
    (w) => {
      delete w.npmPublish.jobs.security.with.source_sha
    },
    /exact dispatch commit/,
  ],
  [
    'npm publish environment removed',
    (w) => {
      delete w.npmPublish.jobs.publish.environment
    },
    /protected release-publish environment/,
  ],
  [
    'npm publication bypasses the security gate',
    (w) => {
      delete w.npmPublish.jobs.publish.needs
    },
    /must wait for the security gate/,
  ],
  [
    'npm actor verification removed',
    (w) => {
      w.npmPublish.jobs.publish.steps = w.npmPublish.jobs.publish.steps.filter(
        (s) => s.name !== 'Verify the release actor and ref'
      )
    },
    /must verify the release actor/,
  ],
  [
    'npm actor verification moved after checkout',
    (w) => {
      const steps = w.npmPublish.jobs.publish.steps
      const [verify] = steps.splice(0, 1)
      steps.splice(1, 0, verify)
    },
    /must run before checkout/,
  ],
  [
    'npm checkout follows the moving branch',
    (w) => {
      const checkout = w.npmPublish.jobs.publish.steps.find((s) =>
        s.uses?.startsWith('actions/checkout@')
      )
      checkout.with.ref = '${{ github.ref }}'
    },
    /immutable validated commit/,
  ],
  [
    'npm immutable commit verification removed',
    (w) => {
      w.npmPublish.jobs.publish.steps = w.npmPublish.jobs.publish.steps.filter(
        (s) => s.name !== 'Verify the immutable release commit'
      )
    },
    /must verify the immutable release commit/,
  ],
  [
    'npm git checks disabled',
    (w) => {
      const publish = w.npmPublish.jobs.publish.steps.find((s) =>
        (s.run ?? '').includes('publish --access public')
      )
      publish.run += ' --no-git-checks'
    },
    /keep pnpm git checks enabled/,
  ],
  [
    'npm provenance publication removed',
    (w) => {
      const publish = w.npmPublish.jobs.publish.steps.find((s) =>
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
