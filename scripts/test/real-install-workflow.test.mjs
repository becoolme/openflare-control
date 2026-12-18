import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

const root = fileURLToPath(new URL('../..', import.meta.url))
const MAIN_GUARD = "github.ref == 'refs/heads/main'"
const VERIFY_STEP = 'Verify the real-install actor and ref'

const loadWorkflow = () =>
  parse(readFileSync(join(root, '.github', 'workflows', 'real-install.yml'), 'utf8'))
const stepsOf = (job) => job?.steps ?? []

test('real-machine installer workflow is manual, env-gated and checksum-pinned', () => {
  const doc = loadWorkflow()
  assert.equal(doc.name, 'Real-machine installer verification')
  assert.deepEqual(Object.keys(doc.on), ['workflow_dispatch'])
  assert.equal(doc.on.workflow_dispatch.inputs.mode.default, 'preflight')
  assert.equal(doc.on.workflow_dispatch.inputs.release_tag.required, true)
  assert.equal(doc.on.workflow_dispatch.inputs.confirm.required, false)
  assert.equal(
    doc.on.workflow_dispatch.inputs.remote_config_file.default,
    '~/.openflare-test/answers.env'
  )
  assert.equal(doc.permissions.contents, 'read')

  const job = doc.jobs['real-install']
  assert.ok(job, 'real-install job missing')
  assert.equal(job.if, MAIN_GUARD, 'real-install must be main-only (github.ref == refs/heads/main)')
  assert.equal(job.environment, 'real-install')
  assert.equal(job['timeout-minutes'], 90)
  assert.equal(doc.concurrency.group, 'real-machine-install')
  assert.equal(doc.concurrency['cancel-in-progress'], false)

  const steps = stepsOf(job)
  const verifyIndex = steps.findIndex((step) => step.name === VERIFY_STEP)
  const checkoutIndex = steps.findIndex((step) => step.uses?.startsWith('actions/checkout@'))
  assert.ok(verifyIndex >= 0, 'real-install must verify the actor in-workflow')
  assert.equal(verifyIndex, 0, 'actor verification must run before inputs or secrets are used')
  assert.ok(checkoutIndex >= 0, 'real-install checkout missing')
  assert.ok(verifyIndex < checkoutIndex, 'actor verification must run before checkout')

  const verifyStep = steps[verifyIndex]
  assert.deepEqual(verifyStep.env, {
    GH_TOKEN: '${{ secrets.GITHUB_TOKEN }}',
    EVENT_NAME: '${{ github.event_name }}',
    REF: '${{ github.ref }}',
    ACTOR: '${{ github.actor }}',
  })
  const verifyRun = verifyStep.run ?? ''
  assert.match(
    verifyRun,
    /collaborators\/\$ACTOR\/permission/,
    'real-install must verify the dispatcher repository permission'
  )
  assert.match(verifyRun, /admin\|maintain/, 'real-install requires an admin or maintain actor')
  assert.match(verifyRun, /refs\/heads\/main/, 'real-install must check the dispatch ref')
  assert.match(verifyRun, /workflow_dispatch/, 'real-install must check the dispatch event')
  assert.doesNotMatch(
    verifyRun,
    /\$\{\{/,
    'real-install actor verification inputs must arrive through env, not inline expressions'
  )

  for (const [name, value] of Object.entries(job.env ?? {})) {
    assert.doesNotMatch(
      String(value),
      /secrets\.REAL_INSTALL/,
      `REAL_INSTALL secret ${name} must be scoped to the steps that use it, not the whole job`
    )
  }
  const byName = Object.fromEntries(steps.map((step) => [step.name, step]))
  assert.deepEqual(byName['Validate inputs and required secrets']?.env, {
    REMOTE_HOST: '${{ secrets.REAL_INSTALL_HOST }}',
    REMOTE_USER: '${{ secrets.REAL_INSTALL_USER }}',
    SSH_KEY: '${{ secrets.REAL_INSTALL_SSH_KEY }}',
    KNOWN_HOSTS: '${{ secrets.REAL_INSTALL_KNOWN_HOSTS }}',
  })
  for (const step of steps.filter((step) => step.uses)) {
    assert.doesNotMatch(
      JSON.stringify(step.env ?? {}),
      /secrets\.REAL_INSTALL/,
      `${step.uses} must not receive REAL_INSTALL secrets`
    )
  }
  assert.equal(
    byName['Prepare SSH trust and key']?.env?.SSH_KEY,
    '${{ secrets.REAL_INSTALL_SSH_KEY }}',
    'SSH key must be scoped to the key-preparation step'
  )
  assert.equal(
    byName['Prepare SSH trust and key']?.env?.KNOWN_HOSTS,
    '${{ secrets.REAL_INSTALL_KNOWN_HOSTS }}',
    'known_hosts must be scoped to the key-preparation step'
  )
  assert.equal(
    byName['Download and verify the published operator CLI and installer']?.env?.GH_TOKEN,
    '${{ secrets.GITHUB_TOKEN }}',
    'the token used for release download must be step-scoped'
  )
  for (const name of [
    'Copy the release assets and confirm the bytes on the host',
    'Preflight the real host',
    'Resolve the remote env and answer-file paths',
    'Run the operator CLI on the real host',
    'Remove the copied release assets',
  ]) {
    assert.equal(
      byName[name]?.env?.REMOTE_HOST,
      '${{ secrets.REAL_INSTALL_HOST }}',
      `${name} must receive REMOTE_HOST as a step-scoped secret`
    )
    assert.equal(
      byName[name]?.env?.REMOTE_USER,
      '${{ secrets.REAL_INSTALL_USER }}',
      `${name} must receive REMOTE_USER as a step-scoped secret`
    )
  }

  // Normalise the escaped quotes the remote shell command needs so the test
  // asserts on the command shape, not on shell quoting.
  const runs = steps
    .map((step) => (typeof step.run === 'string' ? step.run : ''))
    .join('\n')
    .replace(/\\"/g, '"')
  const text = JSON.stringify(job)

  for (const needle of [
    'REAL_INSTALL_SSH_KEY',
    'REAL_INSTALL_KNOWN_HOSTS',
    'ofctl.sha256',
    'install.sh.sha256',
    'sha256sum -c ofctl.sha256',
    'sha256sum -c install.sh.sha256',
    'StrictHostKeyChecking=yes',
    '--stage preflight',
    '--non-interactive',
    '--install-docker',
    'install:$TAG',
    'actions/upload-artifact',
    'remote_env_file must be an absolute or ~/ path',
    'remote_config_file must be an absolute or ~/ path',
  ]) {
    assert.ok(text.includes(needle), `workflow missing ${needle}`)
  }

  assert.ok(
    runs.includes('install --non-interactive --config "$REMOTE_CONFIG_FILE" --release-tag "$TAG"'),
    'install mode must run ofctl install with the answer file'
  )
  assert.ok(
    runs.includes('bash "$remote_ofctl" install --release-tag "$TAG" --stage preflight'),
    'preflight mode must use ofctl'
  )
  assert.ok(runs.includes('bash "$remote_ofctl" doctor'), 'workflow must run ofctl doctor')
  assert.ok(
    runs.includes('bash "$remote_ofctl" status --json'),
    'workflow must run ofctl status --json'
  )
  assert.ok(
    runs.includes('bash "$remote_install" doctor'),
    'install mode must still exercise the install.sh compatibility path once'
  )
  assert.ok(
    !/bash "\$remote_install"\s+(--release-tag|--stage)/.test(runs),
    'install and preflight must not use install.sh anymore'
  )

  assert.ok(!text.includes('push:'), 'real-machine workflow must not run on push')
  assert.ok(!text.includes('schedule:'), 'real-machine workflow must not run on a schedule')
})

test('real-machine installer doc follows the operator CLI path', () => {
  const doc = readFileSync(join(root, 'docs', 'real-machine-install.md'), 'utf8').toLowerCase()
  for (const needle of [
    'ofctl install --stage preflight',
    'ofctl install --non-interactive --config',
    'ofctl doctor',
    'ofctl status --json',
    'install.sh doctor',
    'remote_config_file',
    'deployment branches',
    'environment secrets',
    'not repository secrets',
  ]) {
    assert.ok(doc.includes(needle), `doc missing ${needle}`)
  }
})

// Execute the real in-workflow verification block against dummy actors and
// refs, with `gh` stubbed to report a chosen repository role. This is the
// step that must fail before checkout or any SSH secret is used.
function runVerification(script, env, role) {
  const dir = mkdtempSync(join(tmpdir(), 'real-install-authorization-'))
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

function verificationScript() {
  const job = loadWorkflow().jobs['real-install']
  const script = stepsOf(job).find((step) => step.name === VERIFY_STEP)?.run ?? ''
  assert.ok(script, 'real-install actor verification script missing')
  return script
}

test('real-install authorization refuses a non-main dispatch and a write-role dispatcher', () => {
  const script = verificationScript()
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
  const push = runVerification(
    script,
    { EVENT_NAME: 'push', REF: 'refs/heads/main', ACTOR: 'dummy-admin' },
    'admin'
  )
  assert.notEqual(
    push.status,
    0,
    `non-dispatch events must be refused:\n${push.stdout}${push.stderr}`
  )
  const malformedActor = runVerification(
    script,
    { EVENT_NAME: 'workflow_dispatch', REF: 'refs/heads/main', ACTOR: 'bad actor' },
    'admin'
  )
  assert.notEqual(
    malformedActor.status,
    0,
    `malformed actors must be refused before the permission lookup:\n${malformedActor.stdout}${malformedActor.stderr}`
  )
  assert.match(
    malformedActor.stdout + malformedActor.stderr,
    /refusing to authorize real-machine installer verification/
  )
})

test('real-install authorization accepts an admin or maintain dispatcher on main', () => {
  const script = verificationScript()
  for (const [actor, role] of [
    ['dummy-admin', 'admin'],
    ['dummy-maintain', 'maintain'],
  ]) {
    const authorized = runVerification(
      script,
      { EVENT_NAME: 'workflow_dispatch', REF: 'refs/heads/main', ACTOR: actor },
      role
    )
    assert.equal(
      authorized.status,
      0,
      `${role} main dispatch must be authorized:\n${authorized.stdout}${authorized.stderr}`
    )
  }
})

test('real-install authorization fails closed when the actor role cannot be read', () => {
  const script = verificationScript()
  const dir = mkdtempSync(join(tmpdir(), 'real-install-authorization-'))
  try {
    const stub = join(dir, 'gh')
    writeFileSync(stub, '#!/bin/sh\nexit 1\n')
    chmodSync(stub, 0o755)
    const scriptPath = join(dir, 'verify.sh')
    writeFileSync(scriptPath, script)
    const refused = spawnSync('bash', [scriptPath], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        GH_TOKEN: 'dummy-token',
        GITHUB_REPOSITORY: 'example/example',
        EVENT_NAME: 'workflow_dispatch',
        REF: 'refs/heads/main',
        ACTOR: 'dummy-admin',
      },
    })
    assert.notEqual(
      refused.status,
      0,
      `actor lookup failure must be refused:\n${refused.stdout}${refused.stderr}`
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
