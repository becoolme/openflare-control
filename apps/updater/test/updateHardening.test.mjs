import test from 'node:test'
import assert from 'node:assert/strict'
import { composeActionArgs, makeDeployment, runRollback, runUpdate } from './updateFixture.mjs'

function hasPullNever(args) {
  const index = args.indexOf('--pull')
  return index !== -1 && args[index + 1] === 'never'
}

function composeUps(calls) {
  return calls
    .filter((call) => call.cmd === 'docker' && call.args[0] === 'compose')
    .map((call) => composeActionArgs(call.args))
    .filter((args) => args[0] === 'up')
}

test('staged rollout recreates services with --pull never so it reuses local images', async () => {
  const deployment = await makeDeployment()
  const { job: finished, mock } = await runUpdate(deployment)

  assert.equal(finished.status, 'SUCCEEDED', finished.error)
  const ups = composeUps(mock.calls)
  assert.ok(ups.length >= 3, 'expected control, runtime and console stages')
  for (const up of ups) {
    assert.ok(hasPullNever(up), `staged up must pass --pull never: ${up.join(' ')}`)
    assert.ok(up.includes('--no-deps'), `staged up must keep --no-deps: ${up.join(' ')}`)
  }
})

test('operator rollback recreates services with --pull never so a missing image fails fast', async () => {
  const deployment = await makeDeployment({ pinTag: 'v0.8.0' })
  const { job: finished, mock } = await runRollback(deployment)

  assert.equal(finished.status, 'SUCCEEDED', finished.error)
  const ups = composeUps(mock.calls)
  assert.equal(ups.length, 3, 'rollback uses the staged rollout helper')
  for (const up of ups) {
    assert.ok(hasPullNever(up), `rollback up must pass --pull never: ${up.join(' ')}`)
  }
})

test('the update job warns clearly when the pre-upgrade dump is unencrypted', async () => {
  const deployment = await makeDeployment()
  const { job: finished } = await runUpdate(deployment)

  assert.equal(finished.status, 'SUCCEEDED', finished.error)
  const warning = finished.log.find((line) => /backup: WARNING .*is not set/.test(line))
  assert.ok(warning, 'the job log must warn that OPENFLARE_BACKUP_AGE_RECIPIENTS is missing')
  assert.match(warning, /OPENFLARE_BACKUP_AGE_RECIPIENTS is not set/)
  assert.match(warning, /unencrypted/)
  assert.match(warning, /plaintext/)
  assert.match(warning, /ofctl config set OPENFLARE_BACKUP_AGE_RECIPIENTS age1/)
  assert.match(warning, /--backup-age-recipients/)
  assert.equal(finished.result.backupEncrypted, false)
})
