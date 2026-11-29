import test from 'node:test'
import assert from 'node:assert/strict'
import {
  RELEASE_IMAGE_NAMES,
  UpdateCheckError,
  ghcrRepository,
  queryReleaseUpdate,
} from '../lib/registry.mjs'

function mockRegistry(tagsByRepo) {
  return async (url, options = {}) => {
    if (url.startsWith('https://ghcr.io/token?')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ token: 'anonymous-token' }),
      }
    }
    const match = /^https:\/\/ghcr\.io\/v2\/(.+)\/tags\/list$/.exec(url)
    assert.ok(match, `unexpected url ${url}`)
    assert.equal(options.headers?.authorization, 'Bearer anonymous-token')
    const repository = decodeURIComponent(match[1])
    const tags = tagsByRepo[repository]
    if (!tags) return { ok: false, status: 404, json: async () => ({}) }
    return { ok: true, status: 200, json: async () => ({ name: repository, tags }) }
  }
}

function reposFor(tagMap) {
  const out = {}
  for (const image of RELEASE_IMAGE_NAMES) {
    out[`becoolme/${image}`] = tagMap[image] ?? tagMap.default ?? []
  }
  return out
}

test('ghcrRepository strips the host and validates the namespace', () => {
  assert.equal(ghcrRepository('ghcr.io/becoolme', 'openflare-plane'), 'becoolme/openflare-plane')
  assert.equal(ghcrRepository('ghcr.io/becoolme/', 'openflare-plane'), 'becoolme/openflare-plane')
  assert.throws(() => ghcrRepository('registry.example.com/x', 'openflare-plane'), UpdateCheckError)
})

test('latest update is the newest strict semver tag present on every release image', async () => {
  const fetchImpl = mockRegistry(
    reposFor({ default: ['v0.7.3', 'v0.7.4', 'v0.7.5', 'dev-contract-x', 'latest'] })
  )
  const result = await queryReleaseUpdate({
    registry: 'ghcr.io/becoolme',
    currentVersion: 'v0.7.4',
    fetchImpl,
  })
  assert.equal(result.latestVersion, 'v0.7.5')
  assert.equal(result.updateAvailable, true)
  assert.equal(result.incompleteVersion, null)
})

test('a tag missing from any image is never offered as an update', async () => {
  const tags = reposFor({ default: ['v0.7.4', 'v0.7.5'] })
  tags['becoolme/openflare-sql'] = ['v0.7.4']
  const result = await queryReleaseUpdate({
    registry: 'ghcr.io/becoolme',
    currentVersion: 'v0.7.4',
    fetchImpl: mockRegistry(tags),
  })
  assert.equal(result.latestVersion, 'v0.7.4')
  assert.equal(result.updateAvailable, false)
  assert.equal(result.incompleteVersion, 'v0.7.5')
})

test('a registry HTTP failure fails closed', async () => {
  const result = queryReleaseUpdate({
    registry: 'ghcr.io/becoolme',
    currentVersion: 'v0.7.4',
    fetchImpl: mockRegistry({}),
  })
  await assert.rejects(result, (error) => error.code === 'REGISTRY_HTTP')
})
