import test from 'node:test'
import assert from 'node:assert/strict'
import {
  formatByteCount,
  parseContainerImageIds,
  parseDockerImageList,
  parseImageInspectSize,
  pruneReleaseImages,
  releaseRegistryPrefix,
  selectPrunableReleaseImages,
} from '../lib/releaseImages.mjs'

const REGISTRY = 'ghcr.io/becoolme'
const id = (value) => `sha256:${value.repeat(64).slice(0, 64)}`

test('release image selection only names first-party release tags older than the previous release', () => {
  const entries = parseDockerImageList(
    [
      `${REGISTRY}/openflare-plane|v0.5.0|${id('a')}`,
      `${REGISTRY}/openflare-console|v0.6.0|${id('b')}`,
      `${REGISTRY}/openflare-plane|v0.7.4|${id('c')}`,
      `${REGISTRY}/openflare-plane|v0.8.0|${id('d')}`,
      `${REGISTRY}/openflare-plane|v0.9.0|${id('e')}`,
      `${REGISTRY}/openflare-plane|latest|${id('f')}`,
      `${REGISTRY}/openflare-plane|<none>|${id('0')}`,
      'ghcr.io/tenant/app|v0.5.0|'.concat(id('1')),
      'postgres|16|'.concat(id('2')),
      `mirror.example/openflare|openflare-plane:v0.5.0|${id('3')}`,
      `ghcr.io/becoolme/openflare-other/sub|v0.5.0|${id('4')}`,
    ].join('\n')
  )
  assert.deepEqual(
    selectPrunableReleaseImages(entries, {
      registry: REGISTRY,
      currentVersion: 'v0.8.0',
      previousVersion: 'v0.7.4',
    }).map((entry) => entry.image),
    [`${REGISTRY}/openflare-console:v0.6.0`, `${REGISTRY}/openflare-plane:v0.5.0`]
  )
})

test('release image selection honours rc ordering and refuses missing release tags', () => {
  const entries = parseDockerImageList(
    [
      `${REGISTRY}/openflare-plane|v0.8.0-rc.1|${id('a')}`,
      `${REGISTRY}/openflare-plane|v0.8.0-rc.2|${id('b')}`,
      `${REGISTRY}/openflare-plane|v0.7.9|${id('c')}`,
    ].join('\n')
  )
  assert.deepEqual(
    selectPrunableReleaseImages(entries, {
      registry: REGISTRY,
      currentVersion: 'v0.8.0-rc.3',
      previousVersion: 'v0.8.0-rc.2',
    }).map((entry) => entry.tag),
    ['v0.7.9', 'v0.8.0-rc.1']
  )
  assert.deepEqual(
    selectPrunableReleaseImages(entries, {
      registry: REGISTRY,
      currentVersion: 'dev',
      previousVersion: 'v0.8.0',
    }),
    []
  )
})

test('release image parsers reject malformed Docker evidence', () => {
  assert.throws(() => parseDockerImageList('repo|tag'), /malformed image list/)
  assert.throws(() => parseDockerImageList('repo||id'), /incomplete image list/)
  assert.throws(() => parseContainerImageIds('sha256:abc'), /malformed container image/)
  assert.throws(() => parseImageInspectSize('sha256:abc'), /malformed image size/)
  assert.deepEqual(parseImageInspectSize(`${id('a')}|123\n`), { id: id('a'), size: 123 })
  assert.equal(
    releaseRegistryPrefix('OPENFLARE_REGISTRY=localhost:5555/openflare\n'),
    'localhost:5555/openflare'
  )
  assert.equal(releaseRegistryPrefix(''), 'ghcr.io/becoolme')
  assert.throws(
    () => releaseRegistryPrefix('OPENFLARE_REGISTRY=ghcr.io/becoolme extra\n'),
    /registry prefix/
  )
})

test('prune removes older tags without force, skips container-referenced images and totals reclaimed bytes', async () => {
  const calls = []
  const entries = [
    { repository: `${REGISTRY}/openflare-plane`, tag: 'v0.5.0', id: id('1'), size: 500 },
    { repository: `${REGISTRY}/openflare-plane`, tag: 'v0.6.0', id: id('2'), size: 700 },
    { repository: `${REGISTRY}/openflare-redis`, tag: 'v0.6.0', id: id('3'), size: 300 },
    { repository: `${REGISTRY}/openflare-plane`, tag: 'v0.7.4', id: id('4'), size: 900 },
    { repository: `${REGISTRY}/openflare-plane`, tag: 'v0.8.0', id: id('5'), size: 1100 },
  ]
  const live = new Map(entries.map((entry) => [`${entry.repository}:${entry.tag}`, entry]))
  // The v0.6.0 plane image is still used by a stopped container and must stay.
  const referenced = id('2')
  const execTextImpl = async (cmd, args, options) => {
    calls.push({ cmd, args, timeoutMs: options.timeoutMs })
    if (args[0] === 'image' && args[1] === 'ls') {
      return {
        stdout: [...live.values()]
          .map((entry) => `${entry.repository}|${entry.tag}|${entry.id}`)
          .join('\n'),
        stderr: '',
      }
    }
    if (args[0] === 'ps' && args.includes('-aq')) return { stdout: 'ctr-1\n', stderr: '' }
    if (args[0] === 'inspect' && args.includes('image={{.Image}}')) {
      return { stdout: `image=${referenced}\n`, stderr: '' }
    }
    if (args[0] === 'image' && args[1] === 'inspect') {
      const found = [...live.values()].find((entry) => entry.id === args[2])
      if (!found) {
        const error = new Error(`Error response from daemon: No such image: ${args[2]}`)
        throw error
      }
      return { stdout: `${found.id}|${found.size}\n`, stderr: '' }
    }
    if (args[0] === 'image' && args[1] === 'rm') {
      assert.ok(!args.includes('-f') && !args.includes('--force'), 'never force-remove')
      const found = live.get(args[2])
      if (!found) throw new Error(`Error response from daemon: No such image: ${args[2]}`)
      live.delete(args[2])
      return { stdout: `Untagged: ${args[2]}\nDeleted: ${found.id}\n`, stderr: '' }
    }
    throw new Error(`unexpected command: ${cmd} ${args.join(' ')}`)
  }

  const result = await pruneReleaseImages({
    envText: 'OPENFLARE_REGISTRY=ghcr.io/becoolme\n',
    currentVersion: 'v0.8.0',
    previousVersion: 'v0.7.4',
    execTextImpl,
  })

  assert.deepEqual(result.keptTags, ['v0.8.0', 'v0.7.4'])
  assert.deepEqual(result.removedTags, [
    `${REGISTRY}/openflare-plane:v0.5.0`,
    `${REGISTRY}/openflare-redis:v0.6.0`,
  ])
  assert.deepEqual(result.skippedTags, [
    { image: `${REGISTRY}/openflare-plane:v0.6.0`, reason: 'in-use' },
  ])
  assert.deepEqual(result.removedImages, [id('1'), id('3')])
  assert.equal(result.bytesReclaimed, 800)
  assert.ok(
    calls.every((call) => typeof call.timeoutMs === 'number' && call.timeoutMs > 0),
    'every prune subprocess is deadline-bounded'
  )
  assert.ok(live.has(`${REGISTRY}/openflare-plane:v0.6.0`))
  assert.ok(live.has(`${REGISTRY}/openflare-plane:v0.7.4`))
  assert.ok(live.has(`${REGISTRY}/openflare-plane:v0.8.0`))
  assert.equal(formatByteCount(1536), '1.50 KiB')
})

test('prune refuses to remove anything when container references cannot be read', async () => {
  const calls = []
  const execTextImpl = async (cmd, args) => {
    calls.push({ cmd, args })
    if (args[0] === 'image' && args[1] === 'ls') {
      return {
        stdout: `${REGISTRY}/openflare-plane|v0.5.0|${id('a')}\n`,
        stderr: '',
      }
    }
    if (args[0] === 'ps') throw new Error('Error response from daemon: daemon unavailable')
    throw new Error(`unexpected command: ${cmd} ${args.join(' ')}`)
  }
  await assert.rejects(
    pruneReleaseImages({
      envText: '',
      currentVersion: 'v0.8.0',
      previousVersion: 'v0.7.4',
      execTextImpl,
    }),
    /daemon unavailable/
  )
  assert.ok(
    !calls.some((call) => call.args[0] === 'image' && call.args[1] === 'rm'),
    'nothing is removed when container references are unknown'
  )
})

test('prune reports a reclaim-check failure with the same skipped-entry shape', async () => {
  const oldId = id('1')
  const execTextImpl = async (cmd, args) => {
    if (args[0] === 'image' && args[1] === 'ls') {
      return { stdout: `${REGISTRY}/openflare-plane|v0.5.0|${oldId}\n`, stderr: '' }
    }
    if (args[0] === 'ps') return { stdout: '', stderr: '' }
    if (args[0] === 'image' && args[1] === 'inspect') {
      return { stdout: `${oldId}|400\n`, stderr: '' }
    }
    if (args[0] === 'image' && args[1] === 'rm') {
      return { stdout: `Untagged: ${args[2]}\n`, stderr: '' }
    }
    throw new Error(`unexpected command: ${cmd} ${args.join(' ')}`)
  }
  // After the successful removal, the post-removal inspect cannot tell
  // whether the image disappeared. The bytes stay unreported and the anomaly
  // is recorded, not counted as reclaimed.
  let inspectCount = 0
  const wrapped = async (cmd, args, options) => {
    if (args[0] === 'image' && args[1] === 'inspect') {
      inspectCount += 1
      if (inspectCount === 2) throw new Error('Error response from daemon: daemon busy')
    }
    return execTextImpl(cmd, args, options)
  }
  const result = await pruneReleaseImages({
    envText: '',
    currentVersion: 'v0.8.0',
    previousVersion: 'v0.7.4',
    execTextImpl: wrapped,
  })
  assert.equal(result.bytesReclaimed, 0)
  assert.deepEqual(result.skippedTags, [
    { image: oldId, reason: 'reclaim-check-failed: Error response from daemon: daemon busy' },
  ])
})
