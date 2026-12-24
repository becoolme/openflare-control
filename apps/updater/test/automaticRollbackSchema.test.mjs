import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { healthyRows, makeDeployment, runUpdate } from './updateFixture.mjs'

function failUntilRollbackCheckout(execCalls) {
  return healthyRows({
    failed: execCalls.some(
      (call) =>
        call.cmd === 'git' &&
        call.args.includes('checkout') &&
        call.args.at(-1) === 'refs/tags/v0.7.4'
    )
      ? []
      : ['of-host'],
  })
}

test('automatic rollback refuses before mutation when the plane schema changed', async () => {
  const deployment = await makeDeployment()
  const {
    job: finished,
    mock,
    state,
  } = await runUpdate(deployment, 'v0.8.0', {
    schemaChanges: ['apps/plane/src/schema.sql'],
    psRows: failUntilRollbackCheckout,
  })

  const backupFile = join(state, 'backups', `${finished.id}-postgres.sql`)
  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'runtime')
  assert.match(finished.error, /services failed convergence: of-host/)
  assert.match(finished.error, /ROLLBACK REFUSED/)
  assert.match(finished.error, /refusing to roll back from v0\.8\.0 to v0\.7\.4/)
  assert.match(finished.error, /apps\/plane\/src\/schema\.sql changed in that release/)
  assert.match(finished.error, /database migrations/)
  assert.match(finished.error, /never restored automatically/)
  assert.ok(finished.error.includes(backupFile), 'the refusal points at the pre-upgrade backup')
  assert.equal(finished.rollback, undefined, 'no rollback state is recorded for a refused rollback')
  assert.equal(finished.imageDigests.rollback, undefined)
  assert.ok(
    finished.log.some((line) => line.includes('rollback: ROLLBACK REFUSED')),
    'the refusal is recorded in the job log'
  )

  const diffCall = mock.calls.find((call) => call.cmd === 'git' && call.args.includes('diff'))
  assert.ok(diffCall, 'the automatic rollback compares the plane schema between the releases')
  assert.deepEqual(diffCall.args.slice(-4), [
    'refs/tags/v0.8.0',
    'refs/tags/v0.7.4',
    '--',
    'apps/plane/src/schema.sql',
  ])
  const checkouts = mock.calls
    .filter((call) => call.cmd === 'git' && call.args.includes('checkout'))
    .map((call) => call.args.at(-1))
  assert.deepEqual(
    checkouts,
    ['refs/tags/v0.8.0'],
    'the refusal happens before the rollback checkout'
  )
  const reconcileVersions = mock.calls
    .filter((call) => call.cmd === 'node')
    .map((call) => call.args[call.args.indexOf('--target-version') + 1])
  assert.deepEqual(reconcileVersions, ['v0.8.0'], 'the older reconcile hook never runs')
  assert.match(await readFile(deployment.envFile, 'utf8'), /^OPENFLARE_IMAGE_TAG=v0\.8\.0$/m)
})

test('automatic rollback refuses when plane schema evidence cannot be gathered', async () => {
  const deployment = await makeDeployment()
  const {
    job: finished,
    mock,
    state,
  } = await runUpdate(deployment, 'v0.8.0', {
    schemaCompareError: 'unknown revision',
    psRows: failUntilRollbackCheckout,
  })

  const backupFile = join(state, 'backups', `${finished.id}-postgres.sql`)
  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'runtime')
  assert.match(finished.error, /ROLLBACK REFUSED/)
  assert.match(
    finished.error,
    /cannot compare the plane schema between v0\.8\.0 and v0\.7\.4: unknown revision/
  )
  assert.match(finished.error, /refusing to roll back without schema evidence/)
  assert.ok(finished.error.includes(backupFile), 'the refusal points at the pre-upgrade backup')
  assert.equal(finished.rollback, undefined, 'no rollback state is recorded for a refused rollback')
  assert.equal(finished.imageDigests.rollback, undefined)

  const checkouts = mock.calls
    .filter((call) => call.cmd === 'git' && call.args.includes('checkout'))
    .map((call) => call.args.at(-1))
  assert.deepEqual(
    checkouts,
    ['refs/tags/v0.8.0'],
    'the refusal happens before the rollback checkout'
  )
  assert.match(await readFile(deployment.envFile, 'utf8'), /^OPENFLARE_IMAGE_TAG=v0\.8\.0$/m)
})
