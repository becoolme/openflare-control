import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

const root = fileURLToPath(new URL('../..', import.meta.url))

test('real-machine installer workflow is manual, env-gated and checksum-pinned', () => {
  const doc = parse(readFileSync(join(root, '.github', 'workflows', 'real-install.yml'), 'utf8'))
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
  assert.equal(job.environment, 'real-install')
  assert.equal(job['timeout-minutes'], 90)
  assert.match(String(doc.concurrency.group), /real-machine-install/)

  // Normalise the escaped quotes the remote shell command needs so the test
  // asserts on the command shape, not on shell quoting.
  const runs = job.steps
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
  const doc = readFileSync(join(root, 'docs', 'real-machine-install.md'), 'utf8')
  for (const needle of [
    'ofctl install --stage preflight',
    'ofctl install --non-interactive --config',
    'ofctl doctor',
    'ofctl status --json',
    'install.sh doctor',
    'remote_config_file',
  ]) {
    assert.ok(doc.includes(needle), `doc missing ${needle}`)
  }
})
