import test from 'node:test'
import assert from 'node:assert/strict'
import {
  containerRow,
  fixtureImage,
  healthyRows,
  makeDeployment,
  runUpdate,
} from './updateFixture.mjs'

test('preflight pulls a missing pull-only git-builder image before digest evidence capture', async () => {
  const deployment = await makeDeployment()
  const previousBuilder = fixtureImage('git-builder', 'v0.7.4')
  const targetBuilder = fixtureImage('git-builder', 'v0.8.0')
  const { job: finished, mock } = await runUpdate(deployment, 'v0.8.0', {
    extraExisting: ['git-runner'],
    serviceSetExtras: ['git-runner'],
    psRows: healthyRows({ extraRows: [containerRow('git-runner')] }),
    initiallyMissingImages: [previousBuilder],
  })

  assert.equal(finished.status, 'SUCCEEDED')
  assert.ok(finished.imageDigests.previous.images.includes(previousBuilder))
  assert.ok(finished.imageDigests.previous.entries.some((entry) => entry.image === previousBuilder))
  assert.ok(finished.imageDigests.target.images.includes(targetBuilder))

  const directPulls = mock.calls.filter((call) => call.cmd === 'docker' && call.args[0] === 'pull')
  assert.match(directPulls[0].args[1], /^localhost:5555\/openflare-plane@sha256:[0-9a-f]{64}$/)
  assert.deepEqual(
    directPulls.slice(1).map((call) => call.args[1]),
    [previousBuilder, targetBuilder],
    'preflight repairs the missing current builder evidence image; the pull step then pulls the target builder'
  )
  const previousPull = directPulls[1]
  assert.equal(previousPull.timeoutMs, 600_000, 'evidence-image pull is registry-pull bounded')
  const backupIndex = mock.calls.findIndex((call) => call.args.includes?.('pg_dump'))
  assert.ok(
    mock.calls.indexOf(previousPull) < backupIndex,
    'current evidence must exist before the first mutating stage'
  )
  const previousInspections = mock.calls.filter(
    (call) =>
      call.cmd === 'docker' &&
      call.args[0] === 'image' &&
      call.args[1] === 'inspect' &&
      call.args[2] === previousBuilder
  )
  assert.equal(
    previousInspections.length,
    2,
    'the failed preflight inspection is followed by the authoritative evidence inspection'
  )
})

test('preflight does not repull pull-only evidence images whose digests are already local', async () => {
  const deployment = await makeDeployment()
  const previousBuilder = fixtureImage('git-builder', 'v0.7.4')
  const targetBuilder = fixtureImage('git-builder', 'v0.8.0')
  const { job: finished, mock } = await runUpdate(deployment, 'v0.8.0', {
    extraExisting: ['git-runner'],
    serviceSetExtras: ['git-runner'],
    psRows: healthyRows({ extraRows: [containerRow('git-runner')] }),
  })

  assert.equal(finished.status, 'SUCCEEDED')
  const directPulls = mock.calls.filter((call) => call.cmd === 'docker' && call.args[0] === 'pull')
  assert.match(directPulls[0].args[1], /^localhost:5555\/openflare-plane@sha256:[0-9a-f]{64}$/)
  assert.deepEqual(
    directPulls.slice(1).map((call) => call.args[1]),
    [targetBuilder],
    'only the target pull step pulls a builder when current evidence is already inspectable'
  )
  assert.ok(!directPulls.some((call) => call.args[1] === previousBuilder))
})
