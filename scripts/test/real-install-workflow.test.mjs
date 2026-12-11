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
  assert.equal(doc.permissions.contents, 'read')

  const job = doc.jobs['real-install']
  assert.ok(job, 'real-install job missing')
  assert.equal(job.environment, 'real-install')
  assert.equal(job['timeout-minutes'], 90)
  assert.match(String(doc.concurrency.group), /real-machine-install/)

  const text = JSON.stringify(job)
  for (const needle of [
    'REAL_INSTALL_SSH_KEY',
    'REAL_INSTALL_KNOWN_HOSTS',
    'install.sh.sha256',
    'sha256sum -c',
    'StrictHostKeyChecking=yes',
    '--stage preflight',
    '--non-interactive',
    '--install-docker',
    'doctor',
    'install:$TAG',
    'actions/upload-artifact',
    'remote_env_file must be an absolute or ~/ path',
  ]) {
    assert.ok(text.includes(needle), `workflow missing ${needle}`)
  }
  assert.ok(!text.includes('push:'), 'real-machine workflow must not run on push')
  assert.ok(!text.includes('schedule:'), 'real-machine workflow must not run on a schedule')
})
