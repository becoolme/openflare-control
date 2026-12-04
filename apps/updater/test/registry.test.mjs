/* global Headers */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  RELEASE_IMAGE_NAMES,
  UpdateCheckError,
  ghcrRepository,
  listGhcrTags,
  paginationNextLink,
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
    const parsed = new URL(url)
    const match = /^\/v2\/(.+)\/tags\/list$/.exec(parsed.pathname)
    assert.ok(match, `unexpected url ${url}`)
    assert.equal(options.headers?.authorization, 'Bearer anonymous-token')
    const repository = decodeURIComponent(match[1])
    const tags = tagsByRepo[repository]
    if (!tags) return { ok: false, status: 404, json: async () => ({}) }
    return { ok: true, status: 200, json: async () => ({ name: repository, tags }) }
  }
}

/** A faithful miniature OCI tags endpoint: serves `tags` (registry order)
 *  through the n/last cursor contract, emitting RFC 5988 rel=next Link
 *  headers when `linkHeaders` is set. `transform` can rewrite each response
 *  for the failure-mode tests. */
function mockPaginatedRegistry(
  repository,
  tags,
  { linkHeaders = true, transform = null, calls = [] } = {}
) {
  return async (url, options = {}) => {
    if (url.startsWith('https://ghcr.io/token?')) {
      return { ok: true, status: 200, json: async () => ({ token: 'anonymous-token' }) }
    }
    const parsed = new URL(url)
    assert.equal(parsed.pathname, `/v2/${repository}/tags/list`)
    assert.equal(options.headers?.authorization, 'Bearer anonymous-token')
    calls.push(url)
    const n = Number(parsed.searchParams.get('n') ?? 100)
    const last = parsed.searchParams.get('last')
    const start = last === null ? 0 : tags.indexOf(last) + 1
    const slice = tags.slice(start, start + n)
    const more = start + n < tags.length
    let body = { name: repository, tags: slice }
    let link =
      linkHeaders && more && slice.length
        ? `</v2/${repository}/tags/list?n=${n}&last=${encodeURIComponent(slice.at(-1))}>; rel="next"`
        : null
    if (transform) {
      ;({ body, link } = transform({ body, link, url, slice }) ?? { body, link })
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers(link ? { link } : {}),
      json: async () => body,
    }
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

function versionedTags(count, { newest = 'v1.0.0' } = {}) {
  // Registry order is lexicographic, NOT semver — this is exactly why the
  // newest release can fall off an unpaginated first page.
  const tags = []
  for (let i = 0; i < count - 1; i += 1) tags.push(`v0.0.${String(i).padStart(4, '0')}`)
  tags.push(newest)
  return tags.sort()
}

test('paginationNextLink parses RFC 5988 rel=next targets', () => {
  assert.equal(
    paginationNextLink('</v2/a/b/tags/list?n=100&last=v1>; rel="next"'),
    '/v2/a/b/tags/list?n=100&last=v1'
  )
  assert.equal(paginationNextLink(null), null)
  assert.equal(paginationNextLink('</v2/x>; rel="previous"'), null)
})

test('tags spanning multiple Link-paginated pages are all discovered', async () => {
  const calls = []
  // 230 lexicographically-sorted tags: newest stable release sits on page 3.
  const tags = versionedTags(230, { newest: 'v9.9.9' })
  const result = await listGhcrTags('becoolme/openflare-plane', {
    fetchImpl: mockPaginatedRegistry('becoolme/openflare-plane', tags, { calls }),
  })
  assert.equal(result.length, 230)
  assert.ok(result.includes('v9.9.9'), 'the newest release survives beyond page 1')
  assert.equal(new Set(result).size, result.length, 'no duplicate tags are accumulated')
  assert.equal(calls.length, 3, 'exactly three pages were fetched')
  assert.ok(calls[0].includes('n=100'), 'the client requests bounded pages')
  assert.ok(calls[1].includes('last='), 'continuation carries the cursor')
})

test('pagination works without Link headers through the n+last continuation', async () => {
  const calls = []
  const tags = versionedTags(230, { newest: 'v9.9.9' })
  const result = await listGhcrTags('becoolme/openflare-plane', {
    fetchImpl: mockPaginatedRegistry('becoolme/openflare-plane', tags, {
      linkHeaders: false,
      calls,
    }),
  })
  assert.equal(result.length, 230)
  assert.ok(result.includes('v9.9.9'))
  assert.equal(calls.length, 3)
})

test('an exact page-boundary tag count terminates cleanly', async () => {
  const calls = []
  const tags = versionedTags(200, { newest: 'v9.9.9' })
  const result = await listGhcrTags('becoolme/openflare-plane', {
    fetchImpl: mockPaginatedRegistry('becoolme/openflare-plane', tags, {
      linkHeaders: false,
      calls,
    }),
  })
  assert.equal(result.length, 200)
  assert.ok(result.includes('v9.9.9'))
  // Page 3 is empty: the clean end-of-pagination signal for a cursor that
  // was the final tag.
  assert.equal(calls.length, 3)
})

test('a pagination loop through a repeated Link target fails closed', async () => {
  const tags = versionedTags(230)
  const result = listGhcrTags('becoolme/openflare-plane', {
    fetchImpl: mockPaginatedRegistry('becoolme/openflare-plane', tags, {
      transform: ({ body, url }) => ({
        body,
        // Every page points back at itself: a hostile/broken registry loop.
        link: `<${new URL(url).pathname}${new URL(url).search}>; rel="next"`,
      }),
    }),
  })
  await assert.rejects(result, (error) => {
    assert.equal(error.code, 'REGISTRY_RESPONSE')
    assert.match(error.message, /pagination loop/)
    return true
  })
})

test('a continuation page of pure duplicates fails closed', async () => {
  const tags = versionedTags(230)
  const result = listGhcrTags('becoolme/openflare-plane', {
    fetchImpl: mockPaginatedRegistry('becoolme/openflare-plane', tags, {
      linkHeaders: false,
      transform: ({ body, url }) => {
        // A registry that ignores the `last` cursor entirely re-serves the
        // first page forever.
        if (new URL(url).searchParams.has('last')) {
          return { body: { name: body.name, tags: tags.slice(0, 100) }, link: null }
        }
        return { body, link: null }
      },
    }),
  })
  await assert.rejects(result, (error) => {
    assert.equal(error.code, 'REGISTRY_RESPONSE')
    assert.match(error.message, /duplicate/)
    return true
  })
})

test('an off-host pagination link is refused so the token cannot leak', async () => {
  const tags = versionedTags(230)
  const result = listGhcrTags('becoolme/openflare-plane', {
    fetchImpl: mockPaginatedRegistry('becoolme/openflare-plane', tags, {
      transform: ({ body }) => ({
        body,
        link: '<https://evil.example.com/collect>; rel="next"',
      }),
    }),
  })
  await assert.rejects(result, (error) => {
    assert.equal(error.code, 'REGISTRY_RESPONSE')
    assert.match(error.message, /off-host/)
    return true
  })
})

test('pagination beyond the defensive page cap fails closed', async () => {
  // Infinite tags: every full page honestly continues, so only the cap can
  // terminate the walk.
  const calls = []
  const infiniteFetch = async (url) => {
    if (url.startsWith('https://ghcr.io/token?')) {
      return { ok: true, status: 200, json: async () => ({ token: 'anonymous-token' }) }
    }
    calls.push(url)
    const parsed = new URL(url)
    const last = parsed.searchParams.get('last') ?? 'seed'
    const pageTags = []
    for (let i = 0; i < 100; i += 1) pageTags.push(`${last}.${i}`)
    const link = `</v2/becoolme/openflare-plane/tags/list?n=100&last=${encodeURIComponent(pageTags.at(-1))}>; rel="next"`
    return {
      ok: true,
      status: 200,
      headers: new Headers({ link }),
      json: async () => ({ name: 'becoolme/openflare-plane', tags: pageTags }),
    }
  }
  const result = listGhcrTags('becoolme/openflare-plane', { fetchImpl: infiniteFetch })
  await assert.rejects(result, (error) => {
    assert.equal(error.code, 'REGISTRY_RESPONSE')
    assert.match(error.message, /did not terminate/)
    return true
  })
  assert.equal(calls.length, 50, 'the walk stopped at the defensive cap')
})

test('a release train check discovers the newest version beyond the first page', async () => {
  const tags = versionedTags(230, { newest: 'v1.2.3' })
  const fetchImpl = async (url, options = {}) => {
    if (url.startsWith('https://ghcr.io/token?')) {
      return { ok: true, status: 200, json: async () => ({ token: 'anonymous-token' }) }
    }
    const parsed = new URL(url)
    const repository = decodeURIComponent(/^\/v2\/(.+)\/tags\/list$/.exec(parsed.pathname)[1])
    return mockPaginatedRegistry(repository, tags)(url, options)
  }
  const result = await queryReleaseUpdate({
    registry: 'ghcr.io/becoolme',
    currentVersion: 'v0.0.1',
    fetchImpl,
  })
  assert.equal(result.latestVersion, 'v1.2.3')
  assert.equal(result.updateAvailable, true)
})

test('the default stable channel ignores rc tags even when they are newer', async () => {
  const fetchImpl = mockRegistry(reposFor({ default: ['v0.7.4', 'v0.7.5-rc.1', 'v0.7.5-rc.10'] }))
  const result = await queryReleaseUpdate({
    registry: 'ghcr.io/becoolme',
    currentVersion: 'v0.7.4',
    fetchImpl,
  })
  assert.equal(result.channel, 'stable')
  assert.equal(result.latestVersion, 'v0.7.4')
  assert.equal(result.updateAvailable, false)
})

test('the rc channel orders rc trains numerically for an rc current version', async () => {
  const fetchImpl = mockRegistry(
    reposFor({ default: ['v0.8.0', 'v0.8.1-rc.1', 'v0.8.1-rc.9', 'v0.8.1-rc.10'] })
  )
  const result = await queryReleaseUpdate({
    registry: 'ghcr.io/becoolme',
    currentVersion: 'v0.8.1-rc.9',
    channel: 'rc',
    fetchImpl,
  })
  assert.equal(result.channel, 'rc')
  assert.equal(result.latestVersion, 'v0.8.1-rc.10')
  assert.equal(result.updateAvailable, true)
})

test('the rc channel never auto-suggests an rc train to a stable current version', async () => {
  const fetchImpl = mockRegistry(reposFor({ default: ['v0.8.0', 'v0.8.1-rc.1', 'v0.8.1-rc.10'] }))
  const result = await queryReleaseUpdate({
    registry: 'ghcr.io/becoolme',
    currentVersion: 'v0.8.0',
    channel: 'rc',
    fetchImpl,
  })
  assert.equal(result.latestVersion, 'v0.8.0')
  assert.equal(result.updateAvailable, false)
})
