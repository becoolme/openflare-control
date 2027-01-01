import test from 'node:test'
import assert from 'node:assert/strict'
import {
  describeReleaseImageSweep,
  runReleaseImageSweep,
  startReleaseImageSweep,
} from '../lib/releaseImageSweep.mjs'

const registry = 'ghcr.io/becoolme'
const imageId = (char) => `sha256:${char.repeat(64)}`

function fakeDocker(images) {
  const calls = []
  const present = new Map(images.map((image) => [image.id, image]))
  const tags = new Set(images.map((image) => `${image.repository}:${image.tag}`))
  const execTextImpl = async (cmd, args) => {
    calls.push({ cmd, args })
    if (args[0] === 'image' && args[1] === 'ls') {
      return {
        stdout: images
          .filter((image) => tags.has(`${image.repository}:${image.tag}`))
          .map((image) => `${image.repository}|${image.tag}|${image.id}`)
          .join('\n'),
      }
    }
    if (args[0] === 'ps') return { stdout: '' }
    if (args[0] === 'image' && args[1] === 'inspect') {
      const image = present.get(args[2])
      if (!image) throw new Error(`Error: No such image: ${args[2]}`)
      return { stdout: `${image.id}|${image.size}` }
    }
    if (args[0] === 'image' && args[1] === 'rm') {
      tags.delete(args[2])
      const [repository, tag] = args[2].split(/:(?=[^:]+$)/)
      const image = images.find((entry) => entry.repository === repository && entry.tag === tag)
      const stillTagged = images.some(
        (entry) => entry.id === image.id && tags.has(`${entry.repository}:${entry.tag}`)
      )
      if (!stillTagged) present.delete(image.id)
      return { stdout: '' }
    }
    throw new Error(`unexpected docker call: ${args.join(' ')}`)
  }
  return { calls, execTextImpl }
}

const succeededJob = (overrides = {}) => ({
  id: 'job-1',
  kind: 'update',
  status: 'SUCCEEDED',
  createdAt: '2026-12-24T00:00:00.000Z',
  targetVersion: 'v0.8.0',
  result: { previousVersion: 'v0.7.4' },
  ...overrides,
})

const storeWith = (jobs, active = null) => ({
  active: async () => active,
  list: async () => jobs,
})

const onVersion = (version) => async () => ({ version, valid: true })

const images = [
  { repository: `${registry}/openflare-plane`, tag: 'v0.6.0', id: imageId('1'), size: 1000 },
  { repository: `${registry}/openflare-plane`, tag: 'v0.7.4', id: imageId('2'), size: 2000 },
  { repository: `${registry}/openflare-plane`, tag: 'v0.8.0', id: imageId('3'), size: 3000 },
  { repository: 'postgres', tag: '16', id: imageId('4'), size: 4000 },
]

test('the sweep prunes release images older than the recorded previous release', async () => {
  const docker = fakeDocker(images)
  const result = await runReleaseImageSweep({
    store: storeWith([succeededJob()]),
    readEnvText: async () => '',
    currentVersion: onVersion('v0.8.0'),
    execTextImpl: docker.execTextImpl,
  })
  assert.equal(result.ran, true)
  assert.deepEqual(result.removedTags, [`${registry}/openflare-plane:v0.6.0`])
  assert.equal(result.bytesReclaimed, 1000)
  assert.match(describeReleaseImageSweep(result), /removed 1 tag\(s\)/)
})

test('the sweep does nothing while an update job is active', async () => {
  const docker = fakeDocker(images)
  const result = await runReleaseImageSweep({
    store: storeWith([succeededJob()], { id: 'running' }),
    readEnvText: async () => '',
    currentVersion: onVersion('v0.8.0'),
    execTextImpl: docker.execTextImpl,
  })
  assert.deepEqual(result, { ran: false, reason: 'job-active' })
  assert.equal(docker.calls.length, 0)
})

test('the sweep honors --keep-images from the latest upgrade', async () => {
  const docker = fakeDocker(images)
  const result = await runReleaseImageSweep({
    store: storeWith([succeededJob({ keepImages: true })]),
    readEnvText: async () => '',
    currentVersion: onVersion('v0.8.0'),
    execTextImpl: docker.execTextImpl,
  })
  assert.equal(result.reason, 'keep-images')
  assert.equal(docker.calls.length, 0)
})

test('the sweep skips when the deployment moved away from the last update target', async () => {
  const docker = fakeDocker(images)
  const result = await runReleaseImageSweep({
    store: storeWith([succeededJob()]),
    readEnvText: async () => '',
    currentVersion: onVersion('v0.7.4'),
    execTextImpl: docker.execTextImpl,
  })
  assert.equal(result.reason, 'deployment-moved-since-last-update')
  assert.equal(docker.calls.length, 0)
})

test('the sweep skips without a succeeded update or a readable version', async () => {
  const docker = fakeDocker(images)
  const none = await runReleaseImageSweep({
    store: storeWith([]),
    readEnvText: async () => '',
    currentVersion: onVersion('v0.8.0'),
    execTextImpl: docker.execTextImpl,
  })
  assert.equal(none.reason, 'no-succeeded-update')
  const unreadable = await runReleaseImageSweep({
    store: storeWith([succeededJob()]),
    readEnvText: async () => '',
    currentVersion: async () => ({ version: null, valid: false }),
    execTextImpl: docker.execTextImpl,
  })
  assert.equal(unreadable.reason, 'current-version-unavailable')
  assert.equal(docker.calls.length, 0)
})

test('the sweep reports docker failures as data and never throws', async () => {
  const result = await runReleaseImageSweep({
    store: storeWith([succeededJob()]),
    readEnvText: async () => '',
    currentVersion: onVersion('v0.8.0'),
    execTextImpl: async () => {
      throw new Error('Cannot connect to the Docker daemon secret-token')
    },
    redact: (message) => message.replace('secret-token', '[redacted]'),
  })
  assert.equal(result.ran, false)
  assert.equal(result.reason, 'error')
  assert.equal(result.error, 'Cannot connect to the Docker daemon [redacted]')
})

test('the timer runs after the initial delay, then on the interval, and stops cleanly', async () => {
  const scheduled = []
  const logs = []
  const docker = fakeDocker(images)
  const stop = startReleaseImageSweep({
    intervalMs: 1000,
    initialDelayMs: 10,
    log: (line) => logs.push(line),
    setTimeoutImpl: (fn, delay) => {
      const handle = { fn, delay, cleared: false }
      scheduled.push(handle)
      return handle
    },
    clearTimeoutImpl: (handle) => {
      handle.cleared = true
    },
    store: storeWith([succeededJob()]),
    readEnvText: async () => '',
    currentVersion: onVersion('v0.8.0'),
    execTextImpl: docker.execTextImpl,
  })
  assert.equal(scheduled.length, 1)
  assert.equal(scheduled[0].delay, 10)
  await scheduled[0].fn()
  assert.equal(scheduled.length, 2)
  assert.equal(scheduled[1].delay, 1000)
  assert.equal(logs.length, 1)
  assert.match(logs[0], /release image sweep: removed 1 tag/)
  // A second run with nothing left still logs a line and keeps the timer.
  await scheduled[1].fn()
  assert.equal(scheduled.length, 3)
  assert.equal(logs.length, 2)
  assert.match(logs[1], /nothing to remove/)
  stop()
  assert.equal(scheduled[2].cleared, true)
})
