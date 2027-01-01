import test from 'node:test'
import assert from 'node:assert/strict'
import { makeDeployment, runUpdate, healthyRows } from './updateFixture.mjs'

test('a successful upgrade prunes release images older than the previous release and reports reclaimed bytes', async () => {
  const deployment = await makeDeployment()
  const registry = 'ghcr.io/becoolme'
  const imageId = (char) => `sha256:${char.repeat(64)}`
  const { job: finished, mock } = await runUpdate(deployment, 'v0.8.0', {
    localImages: [
      { repository: `${registry}/openflare-plane`, tag: 'v0.5.0', id: imageId('1'), size: 1000 },
      { repository: `${registry}/openflare-plane`, tag: 'v0.6.0', id: imageId('2'), size: 2000 },
      { repository: `${registry}/openflare-console`, tag: 'v0.6.0', id: imageId('3'), size: 3000 },
      { repository: `${registry}/openflare-plane`, tag: 'v0.7.4', id: imageId('4'), size: 4000 },
      { repository: `${registry}/openflare-plane`, tag: 'v0.8.0', id: imageId('5'), size: 5000 },
      { repository: `${registry}/openflare-plane`, tag: 'latest', id: imageId('6'), size: 6000 },
      { repository: '<none>', tag: '<none>', id: imageId('7'), size: 7000 },
      { repository: 'ghcr.io/tenant/app', tag: 'v0.5.0', id: imageId('8'), size: 8000 },
      { repository: 'postgres', tag: '16', id: imageId('9'), size: 9000 },
    ],
  })
  const { calls } = mock

  assert.equal(finished.status, 'SUCCEEDED')
  const removals = calls
    .filter((call) => call.cmd === 'docker' && call.args[0] === 'image' && call.args[1] === 'rm')
    .map((call) => call.args[2])
  assert.deepEqual(removals.sort(), [
    `${registry}/openflare-console:v0.6.0`,
    `${registry}/openflare-plane:v0.5.0`,
    `${registry}/openflare-plane:v0.6.0`,
  ])
  assert.ok(
    calls
      .filter((call) => call.cmd === 'docker' && call.args[0] === 'image' && call.args[1] === 'rm')
      .every((call) => !call.args.includes('-f') && !call.args.includes('--force')),
    'release image pruning never forces removal'
  )
  assert.deepEqual(finished.result.imagePrune.keptTags, ['v0.8.0', 'v0.7.4'])
  assert.equal(finished.result.imagePrune.bytesReclaimed, 6000)
  assert.deepEqual(finished.result.imagePrune.removedImages.sort(), [
    imageId('1'),
    imageId('2'),
    imageId('3'),
  ])
  assert.ok(
    finished.log.some((line) => line.includes('reclaimed 6000 bytes')),
    'the job log reports bytes reclaimed'
  )
  assert.ok(
    finished.log.some((line) =>
      line.includes('done: updated to v0.8.0; reclaimed 6000 bytes of old release images')
    ),
    'the upgrade completion summary reports bytes reclaimed'
  )
})

test('a failed and rolled-back upgrade prunes no release images', async () => {
  const deployment = await makeDeployment()
  const registry = 'ghcr.io/becoolme'
  const imageId = (char) => `sha256:${char.repeat(64)}`
  const { job: finished, mock } = await runUpdate(deployment, 'v0.8.0', {
    localImages: [
      { repository: `${registry}/openflare-plane`, tag: 'v0.5.0', id: imageId('1'), size: 1000 },
      { repository: `${registry}/openflare-plane`, tag: 'v0.7.4', id: imageId('2'), size: 2000 },
      { repository: `${registry}/openflare-plane`, tag: 'v0.8.0', id: imageId('3'), size: 3000 },
    ],
    psRows: (execCalls) =>
      healthyRows({
        failed: execCalls.some(
          (call) =>
            call.cmd === 'git' &&
            call.args.includes('checkout') &&
            call.args.at(-1) === 'refs/tags/v0.7.4'
        )
          ? []
          : ['of-host'],
      }),
  })

  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.rollback.verified, true)
  assert.equal(finished.result, undefined)
  assert.equal(
    mock.calls.filter(
      (call) =>
        call.cmd === 'docker' &&
        call.args[0] === 'image' &&
        (call.args[1] === 'ls' || call.args[1] === 'rm')
    ).length,
    0,
    'no image listing or removal runs when the upgrade does not succeed'
  )
})

test('a release image still referenced by a container is skipped without force-removal', async () => {
  const deployment = await makeDeployment()
  const registry = 'ghcr.io/becoolme'
  const imageId = (char) => `sha256:${char.repeat(64)}`
  const { job: finished, mock } = await runUpdate(deployment, 'v0.8.0', {
    localImages: [
      { repository: `${registry}/openflare-plane`, tag: 'v0.5.0', id: imageId('1'), size: 1000 },
      { repository: `${registry}/openflare-plane`, tag: 'v0.7.4', id: imageId('2'), size: 2000 },
      { repository: `${registry}/openflare-plane`, tag: 'v0.8.0', id: imageId('3'), size: 3000 },
    ],
    containerImageIds: [imageId('1')],
  })

  assert.equal(finished.status, 'SUCCEEDED')
  assert.equal(finished.result.imagePrune.bytesReclaimed, 0)
  assert.deepEqual(finished.result.imagePrune.removedTags, [])
  assert.deepEqual(finished.result.imagePrune.skippedTags, [
    { image: `${registry}/openflare-plane:v0.5.0`, reason: 'in-use' },
  ])
  assert.equal(
    mock.calls.filter(
      (call) => call.cmd === 'docker' && call.args[0] === 'image' && call.args[1] === 'rm'
    ).length,
    0,
    'an image referenced by a container is never force-removed'
  )
})

test('--keep-images skips release image pruning after a successful upgrade', async () => {
  const deployment = await makeDeployment()
  const registry = 'ghcr.io/becoolme'
  const imageId = (char) => `sha256:${char.repeat(64)}`
  const { job: finished, mock } = await runUpdate(deployment, 'v0.8.0', {
    keepImages: true,
    localImages: [
      { repository: `${registry}/openflare-plane`, tag: 'v0.5.0', id: imageId('1'), size: 1000 },
      { repository: `${registry}/openflare-plane`, tag: 'v0.7.4', id: imageId('2'), size: 2000 },
      { repository: `${registry}/openflare-plane`, tag: 'v0.8.0', id: imageId('3'), size: 3000 },
    ],
  })

  assert.equal(finished.status, 'SUCCEEDED')
  assert.equal(finished.result.imagePrune.ran, false)
  assert.equal(finished.result.imagePrune.reason, 'keep-images')
  assert.equal(finished.result.imagePrune.bytesReclaimed, 0)
  assert.ok(finished.log.some((line) => line.includes('skipped old release image cleanup')))
  assert.equal(
    mock.calls.filter(
      (call) =>
        call.cmd === 'docker' &&
        call.args[0] === 'image' &&
        (call.args[1] === 'ls' || call.args[1] === 'rm')
    ).length,
    0
  )
})
