// CI security policy (#1982): the static security gate and the production
// dependency audit must run before merge, not only when a release is cut.
// The full runtime matrix stays release-only; the lightweight lane runs on
// every pull request, main push and merge-queue entry. Dependabot must also
// watch npm dependencies while keeping the Node-major ignore policy.
//
//   node --test scripts/test/ci-security-policy.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parse } from 'yaml'

const load = () => ({
  ci: parse(readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8')),
  releaseSecurity: parse(
    readFileSync(new URL('../../.github/workflows/release-security.yml', import.meta.url), 'utf8')
  ),
  dependabot: parse(readFileSync(new URL('../../.github/dependabot.yml', import.meta.url), 'utf8')),
})

const commands = (job) => (job?.steps ?? []).map((step) => step.run ?? '').join('\n')

function checkPolicy({ ci, releaseSecurity, dependabot }) {
  const triggers = ci.on ?? {}
  assert.ok(triggers.pull_request !== undefined, 'CI must run on pull requests')
  assert.ok(triggers.merge_group !== undefined, 'CI must run for merge-queue entries')
  assert.ok(
    [triggers.push?.branches ?? []].flat().includes('main'),
    'CI must run on pushes to main'
  )

  const job = ci.jobs?.['security-static']
  assert.ok(job, 'security-static job missing from ci.yml')
  assert.equal(job.if, undefined, 'security-static must not be conditional')
  assert.equal(job['continue-on-error'], undefined, 'security-static must not be allowed to fail')
  assert.equal(job.uses, undefined, 'security-static must not call a reusable workflow')
  assert.equal(job.permissions, undefined, 'security-static must inherit read-only permissions')
  assert.doesNotMatch(JSON.stringify(job), /secrets\./, 'security-static must not use secrets')
  const jobCommands = commands(job)
  assert.match(
    jobCommands,
    /(?:^|\n)pnpm check:release-security(?:\s|$)/,
    'security-static must run pnpm check:release-security'
  )
  assert.match(
    jobCommands,
    /(?:^|\n)pnpm audit --prod --audit-level=high(?:\s|$)/,
    'security-static must run pnpm audit --prod --audit-level=high'
  )
  for (const step of job.steps ?? []) {
    if (!step.run) continue
    assert.equal(step.if, undefined, 'security static and audit steps must not be conditional')
    assert.notEqual(
      step['continue-on-error'],
      true,
      'security static and audit steps must not be allowed to fail'
    )
    assert.doesNotMatch(
      step.run,
      /\|\|\s*true\b/,
      'security static and audit steps must not swallow failures'
    )
  }

  const releaseJob = releaseSecurity.jobs?.['static-invariants']
  assert.ok(releaseJob, 'release-security must keep its static-invariants lane')
  const releaseCommands = commands(releaseJob)
  for (const command of [
    'node scripts/release/security-static-gate.mjs',
    'pnpm audit --prod --audit-level=high',
  ]) {
    assert.ok(
      releaseCommands.includes(command),
      `release security gate must retain ${command} for self-certification`
    )
  }

  const updates = dependabot.updates ?? []
  const npm = updates.find(
    (update) => update['package-ecosystem'] === 'npm' && update.directory === '/'
  )
  assert.ok(npm, 'dependabot npm entry for / missing')
  assert.equal(npm.schedule?.interval, 'weekly', 'npm dependabot updates must be weekly')
  const groups = Object.values(npm.groups ?? {})
  assert.ok(groups.length > 0, 'npm dependabot updates must be grouped')
  assert.ok(
    groups.some((group) => [group.patterns ?? []].flat().includes('*')),
    'npm dependabot group must cover all packages with *'
  )
  const nodeMajor = (npm.ignore ?? []).find((entry) => entry['dependency-name'] === 'node')
  assert.ok(nodeMajor, 'npm dependabot must keep the Node-major ignore policy')
  assert.ok(
    [nodeMajor['update-types'] ?? []].flat().includes('version-update:semver-major'),
    'npm dependabot must keep the Node-major ignore policy'
  )
  const x509Major = (npm.ignore ?? []).find(
    (entry) => entry['dependency-name'] === '@peculiar/x509'
  )
  assert.ok(x509Major, 'npm dependabot must hold @peculiar/x509 major 3 until #2113')
  assert.deepEqual(
    [x509Major.versions ?? []].flat(),
    ['3.x'],
    'npm dependabot must hold @peculiar/x509 major 3 until #2113'
  )
  assert.equal(
    x509Major['update-types'],
    undefined,
    'npm dependabot must hold only @peculiar/x509 major 3'
  )
}

test('PR CI runs the static security gate and production audit, and dependabot watches npm', () =>
  checkPolicy(load()))

for (const [name, mutate, message] of [
  [
    'security-static job removed',
    (files) => {
      delete files.ci.jobs['security-static']
    },
    /security-static job missing/,
  ],
  [
    'security-static job made conditional',
    (files) => {
      files.ci.jobs['security-static'].if = "github.event_name == 'push'"
    },
    /must not be conditional/,
  ],
  [
    'security-static job allowed to fail',
    (files) => {
      files.ci.jobs['security-static']['continue-on-error'] = true
    },
    /must not be allowed to fail/,
  ],
  [
    'security-static job widened to write permissions',
    (files) => {
      files.ci.jobs['security-static'].permissions = { contents: 'write' }
    },
    /inherit read-only permissions/,
  ],
  [
    'static gate removed from PR CI',
    (files) => {
      const job = files.ci.jobs['security-static']
      job.steps = job.steps.filter((step) => step.run !== 'pnpm check:release-security')
    },
    /must run pnpm check:release-security/,
  ],
  [
    'production audit removed from PR CI',
    (files) => {
      const job = files.ci.jobs['security-static']
      job.steps = job.steps.filter((step) => step.run !== 'pnpm audit --prod --audit-level=high')
    },
    /must run pnpm audit --prod --audit-level=high/,
  ],
  [
    'security step skipped with an if condition',
    (files) => {
      const job = files.ci.jobs['security-static']
      job.steps.find((step) => step.run === 'pnpm check:release-security').if = 'false'
    },
    /must not be conditional/,
  ],
  [
    'production audit allowed to fail',
    (files) => {
      const job = files.ci.jobs['security-static']
      job.steps.find((step) => step.run === 'pnpm audit --prod --audit-level=high')[
        'continue-on-error'
      ] = true
    },
    /must not be allowed to fail/,
  ],
  [
    'production audit failure swallowed',
    (files) => {
      const job = files.ci.jobs['security-static']
      job.steps.find((step) => step.run === 'pnpm audit --prod --audit-level=high').run +=
        ' || true'
    },
    /must not swallow failures/,
  ],
  [
    'merge queue trigger removed',
    (files) => {
      delete files.ci.on.merge_group
    },
    /merge-queue/,
  ],
  [
    'pull request trigger removed',
    (files) => {
      delete files.ci.on.pull_request
    },
    /pull requests/,
  ],
  [
    'push main trigger removed',
    (files) => {
      files.ci.on.push.branches = ['develop']
    },
    /pushes to main/,
  ],
  [
    'release gate loses its production audit',
    (files) => {
      const job = files.releaseSecurity.jobs['static-invariants']
      job.steps = job.steps.filter((step) => step.run !== 'pnpm audit --prod --audit-level=high')
    },
    /release security gate must retain pnpm audit/,
  ],
  [
    'dependabot npm entry removed',
    (files) => {
      files.dependabot.updates = files.dependabot.updates.filter(
        (update) => update['package-ecosystem'] !== 'npm'
      )
    },
    /dependabot npm entry for \/ missing/,
  ],
  [
    'dependabot npm updates not weekly',
    (files) => {
      files.dependabot.updates.find((update) => update['package-ecosystem'] === 'npm').schedule = {
        interval: 'daily',
      }
    },
    /must be weekly/,
  ],
  [
    'dependabot npm updates ungrouped',
    (files) => {
      delete files.dependabot.updates.find((update) => update['package-ecosystem'] === 'npm').groups
    },
    /must be grouped/,
  ],
  [
    'dependabot npm group drops package coverage',
    (files) => {
      const npm = files.dependabot.updates.find((update) => update['package-ecosystem'] === 'npm')
      npm.groups = { limited: { patterns: ['lodash'] } }
    },
    /cover all packages/,
  ],
  [
    'dependabot Node-major ignore removed from npm',
    (files) => {
      delete files.dependabot.updates.find((update) => update['package-ecosystem'] === 'npm').ignore
    },
    /Node-major ignore policy/,
  ],
  [
    'dependabot Node-major ignore weakened for npm',
    (files) => {
      const npm = files.dependabot.updates.find((update) => update['package-ecosystem'] === 'npm')
      npm.ignore = [{ 'dependency-name': 'node', 'update-types': ['version-update:semver-minor'] }]
    },
    /Node-major ignore policy/,
  ],
  [
    'dependabot x509 major hold removed from npm',
    (files) => {
      const npm = files.dependabot.updates.find((update) => update['package-ecosystem'] === 'npm')
      npm.ignore = npm.ignore.filter((entry) => entry['dependency-name'] !== '@peculiar/x509')
    },
    /hold @peculiar\/x509 major 3/,
  ],
  [
    'dependabot x509 hold weakened for npm',
    (files) => {
      const npm = files.dependabot.updates.find((update) => update['package-ecosystem'] === 'npm')
      const entry = npm.ignore.find((item) => item['dependency-name'] === '@peculiar/x509')
      entry.versions = ['2.x']
    },
    /hold @peculiar\/x509 major 3/,
  ],
]) {
  test(`security CI policy rejects ${name}`, () => {
    const files = load()
    mutate(files)
    assert.throws(() => checkPolicy(files), message)
  })
}
