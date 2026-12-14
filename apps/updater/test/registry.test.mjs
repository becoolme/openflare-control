/* global Headers */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  RELEASE_EVIDENCE_GATE,
  RELEASE_IMAGE_NAMES,
  UpdateCheckError,
  ghcrRepository,
  listGhcrTags,
  paginationNextLink,
  queryReleaseUpdate,
} from '../lib/registry.mjs'
import { RELEASE_TRAIN_IMAGE_NAMES } from '../lib/releaseImageDigests.mjs'

const hex = (seed) => createHash('sha256').update(seed).digest('hex')

function releaseEvidenceRecord(tag, { omit = [], extra = '' } = {}) {
  const lines = RELEASE_TRAIN_IMAGE_NAMES.filter((name) => !omit.includes(name)).map(
    (name) => `ghcr.io/becoolme/${name}@sha256:${hex(`${name}:${tag}`)}`
  )
  return `# fixture release evidence\n${lines.join('\n')}${extra}\n`
}

function releaseEvidenceResponse(tag, evidence = {}) {
  if (evidence.throw instanceof Error) throw evidence.throw
  const status = evidence.status ?? 200
  if (status !== 200) return { ok: false, status, text: async () => '' }
  return {
    ok: true,
    status,
    text: async () => evidence.text ?? releaseEvidenceRecord(tag, evidence),
  }
}

function evidenceTagFromUrl(url) {
  const match =
    /^https:\/\/github\.com\/becoolme\/openflare-control\/releases\/download\/([^/]+)\/image-digests\.txt$/.exec(
      url
    )
  return match ? decodeURIComponent(match[1]) : null
}

function bundleTagFromUrl(url) {
  const match =
    /^https:\/\/github\.com\/becoolme\/openflare-control\/releases\/download\/([^/]+)\/image-digests\.txt\.sigstore\.json$/.exec(
      url
    )
  return match ? decodeURIComponent(match[1]) : null
}

// Discovery validates bundle presence and shape only (the cryptographic
// verification happens pre-mutation in performUpdate), so a shape-valid
// fixture bundle is honest for these tests.
const FIXTURE_BUNDLE_JSON = JSON.stringify({
  mediaType: 'application/vnd.dev.sigstore.bundle.v0.3+json',
  verificationMaterial: {},
  dsseEnvelope: {},
})

function bundleResponse(tag, bundles = {}) {
  const spec = bundles[tag] ?? bundles.default ?? {}
  if (spec.throw instanceof Error) throw spec.throw
  const status = spec.status ?? 200
  if (status !== 200) return { ok: false, status, text: async () => '' }
  return { ok: true, status, text: async () => spec.text ?? FIXTURE_BUNDLE_JSON }
}

function mockRegistry(tagsByRepo, { evidence = {}, bundles = {} } = {}) {
  return async (url, options = {}) => {
    if (url.startsWith('https://ghcr.io/token?')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ token: 'anonymous-token' }),
      }
    }
    const bundleTag = bundleTagFromUrl(url)
    if (bundleTag) {
      return bundleResponse(bundleTag, bundles)
    }
    const evidenceTag = evidenceTagFromUrl(url)
    if (evidenceTag) {
      return releaseEvidenceResponse(evidenceTag, evidence[evidenceTag] ?? evidence.default ?? {})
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

test('release discovery tracks the complete twelve-image train', () => {
  assert.equal(RELEASE_IMAGE_NAMES.length, 12)
  assert.deepEqual([...RELEASE_IMAGE_NAMES].sort(), [...RELEASE_TRAIN_IMAGE_NAMES].sort())
  for (const image of [
    'openflare-container-agent',
    'openflare-cell-router',
    'openflare-backup-runner',
  ]) {
    assert.ok(RELEASE_IMAGE_NAMES.includes(image), `${image} is part of release discovery`)
  }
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

test('the v0.10.2 partial-publish incident is not offered while container-agent is missing', async () => {
  // Regression fixture for the release-visibility incident: the mutable tag
  // exists on the application images the old nine-image intersection knew
  // about, but the cells leg has not published openflare-container-agent yet.
  const tags = reposFor({ default: ['v0.10.2'] })
  tags['becoolme/openflare-container-agent'] = []
  const result = await queryReleaseUpdate({
    registry: 'ghcr.io/becoolme',
    currentVersion: 'v0.10.1',
    // Evidence is complete here on purpose: the missing container-agent tag
    // alone must make the release incomplete, independently of the asset gate.
    fetchImpl: mockRegistry(tags),
  })
  assert.equal(result.latestVersion, null)
  assert.equal(result.updateAvailable, false)
  assert.equal(result.incompleteVersion, 'v0.10.2')
})

test('an all-image tag intersection is not offered while the digest asset is absent', async () => {
  const result = await queryReleaseUpdate({
    registry: 'ghcr.io/becoolme',
    currentVersion: 'v0.10.1',
    fetchImpl: mockRegistry(reposFor({ default: ['v0.10.1', 'v0.10.2'] }), {
      evidence: { 'v0.10.2': { status: 404 }, default: {} },
    }),
  })
  assert.equal(result.latestVersion, 'v0.10.1')
  assert.equal(result.updateAvailable, false)
  assert.equal(result.incompleteVersion, 'v0.10.2')
})

test('a broken newer evidence asset does not hide an older complete train', async () => {
  const result = await queryReleaseUpdate({
    registry: 'ghcr.io/becoolme',
    currentVersion: 'v0.10.0',
    fetchImpl: mockRegistry(reposFor({ default: ['v0.10.0', 'v0.10.1', 'v0.10.2'] }), {
      evidence: { 'v0.10.2': { status: 404 }, default: {} },
    }),
  })
  assert.equal(result.latestVersion, 'v0.10.1')
  assert.equal(result.updateAvailable, true)
  assert.equal(result.incompleteVersion, 'v0.10.2')
})

test('an evidence download failure fails closed without failing the whole check', async () => {
  const result = await queryReleaseUpdate({
    registry: 'ghcr.io/becoolme',
    currentVersion: 'v0.10.1',
    fetchImpl: mockRegistry(reposFor({ default: ['v0.10.1', 'v0.10.2'] }), {
      evidence: { 'v0.10.2': { throw: new Error('connection reset') }, default: {} },
    }),
  })
  assert.equal(result.latestVersion, 'v0.10.1')
  assert.equal(result.updateAvailable, false)
  assert.equal(result.incompleteVersion, 'v0.10.2')
})

test('a malformed digest asset is not offered as complete', async () => {
  const result = await queryReleaseUpdate({
    registry: 'ghcr.io/becoolme',
    currentVersion: 'v0.10.1',
    fetchImpl: mockRegistry(reposFor({ default: ['v0.10.1', 'v0.10.2'] }), {
      evidence: { 'v0.10.2': { text: 'not a digest line\n' }, default: {} },
    }),
  })
  assert.equal(result.latestVersion, 'v0.10.1')
  assert.equal(result.updateAvailable, false)
  assert.equal(result.incompleteVersion, 'v0.10.2')
})

test('a digest asset missing a train image is not offered as complete', async () => {
  const result = await queryReleaseUpdate({
    registry: 'ghcr.io/becoolme',
    currentVersion: 'v0.10.1',
    fetchImpl: mockRegistry(reposFor({ default: ['v0.10.1', 'v0.10.2'] }), {
      evidence: {
        'v0.10.2': { omit: ['openflare-container-agent'] },
        default: {},
      },
    }),
  })
  assert.equal(result.latestVersion, 'v0.10.1')
  assert.equal(result.updateAvailable, false)
  assert.equal(result.incompleteVersion, 'v0.10.2')
})

test('complete twelve-image digest evidence makes the v0.10.2 train available', async () => {
  const result = await queryReleaseUpdate({
    registry: 'ghcr.io/becoolme',
    currentVersion: 'v0.10.1',
    fetchImpl: mockRegistry(reposFor({ default: ['v0.10.1', 'v0.10.2'] })),
  })
  assert.equal(result.latestVersion, 'v0.10.2')
  assert.equal(result.updateAvailable, true)
  assert.equal(result.incompleteVersion, null)
  assert.equal(result.evidenceGate, RELEASE_EVIDENCE_GATE)
})

test('an image-complete release without digest evidence is invisible', async () => {
  // Backwards-compatibility decision: releases cut before the evidence asset
  // existed (or whose evidence cannot be downloaded) fail closed. They become
  // incomplete/invisible rather than weakening the new admission boundary.
  const result = await queryReleaseUpdate({
    registry: 'ghcr.io/becoolme',
    currentVersion: 'v0.7.3',
    fetchImpl: mockRegistry(reposFor({ default: ['v0.7.4'] }), {
      evidence: { 'v0.7.4': { status: 404 } },
    }),
  })
  assert.equal(result.latestVersion, null)
  assert.equal(result.updateAvailable, false)
  assert.equal(result.incompleteVersion, 'v0.7.4')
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

test('a never-resolving GHCR token request rejects after the configured timeout', async () => {
  const calls = []
  const fetchImpl = (url, options = {}) => {
    calls.push({ url, signal: options.signal })
    return new Promise(() => {})
  }

  await assert.rejects(
    listGhcrTags('becoolme/openflare-plane', { fetchImpl, timeoutMs: 20 }),
    (error) => {
      assert.equal(error.code, 'REGISTRY_TIMEOUT')
      assert.match(error.message, /ghcr token for becoolme\/openflare-plane/)
      assert.match(error.message, /timed out after 20ms/)
      return true
    }
  )
  assert.equal(calls.length, 1, 'only the hanging token request was attempted')
  assert.ok(calls[0].signal instanceof AbortSignal, 'the token request receives the abort signal')
})

test('a hanging GHCR tag page rejects after the configured timeout', async () => {
  const calls = []
  const startedAt = Date.now()
  const fetchImpl = (url, options = {}) => {
    calls.push({ url, signal: options.signal })
    if (url.startsWith('https://ghcr.io/token?')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ token: 'anonymous-token' }),
      })
    }
    // Never resolves and deliberately does not listen to the abort signal:
    // the caller-side deadline, not cooperative fixture behavior, must win.
    return new Promise(() => {})
  }

  await assert.rejects(
    listGhcrTags('becoolme/openflare-plane', { fetchImpl, timeoutMs: 20 }),
    (error) => {
      assert.equal(error.code, 'REGISTRY_TIMEOUT')
      assert.match(error.message, /ghcr tags for becoolme\/openflare-plane/)
      assert.match(error.message, /timed out after 20ms/)
      return true
    }
  )
  assert.ok(Date.now() - startedAt < 1_000, 'the hanging request did not wait for undici defaults')
  assert.equal(calls.length, 2, 'the token request and first tag page were attempted')
  assert.ok(
    calls.every(({ signal }) => signal instanceof AbortSignal),
    'both GHCR requests receive the shared abort signal'
  )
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
    const bundleTag = bundleTagFromUrl(url)
    if (bundleTag) return bundleResponse(bundleTag)
    const evidenceTag = evidenceTagFromUrl(url)
    if (evidenceTag) return releaseEvidenceResponse(evidenceTag)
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

test('the rc channel applies the same digest evidence gate to rc trains', async () => {
  const result = await queryReleaseUpdate({
    registry: 'ghcr.io/becoolme',
    currentVersion: 'v0.8.1-rc.1',
    channel: 'rc',
    fetchImpl: mockRegistry(reposFor({ default: ['v0.8.1-rc.1', 'v0.8.1-rc.2'] }), {
      evidence: { 'v0.8.1-rc.2': { status: 404 }, default: {} },
    }),
  })
  assert.equal(result.latestVersion, 'v0.8.1-rc.1')
  assert.equal(result.updateAvailable, false)
  assert.equal(result.incompleteVersion, 'v0.8.1-rc.2')
})

test('a tag without a sigstore bundle asset is not offered as complete', async () => {
  const fetchImpl = mockRegistry(reposFor({ default: ['v0.7.4', 'v0.7.5'] }), {
    bundles: { 'v0.7.5': { status: 404 } },
  })
  const result = await queryReleaseUpdate({
    registry: 'ghcr.io/becoolme',
    currentVersion: 'v0.7.4',
    fetchImpl,
  })
  // v0.7.5 is unsigned and therefore invisible; the older signed train is
  // the newest complete release instead.
  assert.equal(result.latestVersion, 'v0.7.4')
  assert.equal(result.updateAvailable, false)
})

test('a malformed sigstore bundle asset is not offered as complete', async () => {
  const fetchImpl = mockRegistry(reposFor({ default: ['v0.7.4', 'v0.7.5'] }), {
    bundles: { 'v0.7.5': { text: '{"mediaType":"application/json"}' } },
  })
  const result = await queryReleaseUpdate({
    registry: 'ghcr.io/becoolme',
    currentVersion: 'v0.7.4',
    fetchImpl,
  })
  assert.equal(result.latestVersion, 'v0.7.4')
})

test('every signed candidate invisible means no offer at all', async () => {
  const fetchImpl = mockRegistry(reposFor({ default: ['v0.7.4', 'v0.7.5'] }), {
    bundles: { default: { status: 404 } },
  })
  const result = await queryReleaseUpdate({
    registry: 'ghcr.io/becoolme',
    currentVersion: 'v0.7.3',
    fetchImpl,
  })
  assert.equal(result.latestVersion, null)
  assert.equal(result.updateAvailable, false)
})

test('the unsigned-evidence hatch restores legacy digest-only discovery', async () => {
  const fetchImpl = mockRegistry(reposFor({ default: ['v0.7.4', 'v0.7.5'] }), {
    bundles: { default: { status: 404 } },
  })
  const result = await queryReleaseUpdate({
    registry: 'ghcr.io/becoolme',
    currentVersion: 'v0.7.4',
    fetchImpl,
    allowUnsignedReleaseAssets: true,
  })
  assert.equal(result.latestVersion, 'v0.7.5')
  assert.equal(result.updateAvailable, true)
})

test('evidence probing stops at the candidate cap and keeps incompleteVersion', async () => {
  const evidenceRequests = []
  const base = mockRegistry(
    reposFor({ default: ['v0.1.0', 'v0.1.1', 'v0.1.2', 'v0.1.3', 'v0.1.4'] }),
    {
      evidence: {
        'v0.1.4': { status: 404 },
        'v0.1.3': { status: 404 },
        'v0.1.2': { status: 404 },
        default: {},
      },
    }
  )
  const fetchImpl = async (url, options) => {
    if (evidenceTagFromUrl(url)) evidenceRequests.push(evidenceTagFromUrl(url))
    return base(url, options)
  }
  const result = await queryReleaseUpdate({
    registry: 'ghcr.io/becoolme',
    currentVersion: 'v0.1.0',
    fetchImpl,
    maxEvidenceProbeCandidates: 2,
  })
  assert.deepEqual(
    evidenceRequests,
    ['v0.1.4', 'v0.1.3'],
    'only the capped newest candidates were probed'
  )
  assert.equal(result.latestVersion, null)
  assert.equal(result.incompleteVersion, 'v0.1.4')
})

test('evidence probing stops at the overall deadline on a degraded asset host', async () => {
  const evidenceRequests = []
  const base = mockRegistry(
    reposFor({ default: ['v0.2.0', 'v0.2.1', 'v0.2.2', 'v0.2.3', 'v0.2.4'] }),
    {
      evidence: {
        'v0.2.4': { status: 404 },
        'v0.2.3': { status: 404 },
        'v0.2.2': { status: 404 },
        'v0.2.1': { status: 404 },
        default: {},
      },
    }
  )
  const fetchImpl = async (url, options) => {
    if (evidenceTagFromUrl(url)) {
      evidenceRequests.push(evidenceTagFromUrl(url))
      // Each stalled evidence download burns ~60ms before failing; without
      // a phase deadline five candidates cost five stalls on every check.
      await new Promise((resolve) => setTimeout(resolve, 60))
    }
    return base(url, options)
  }
  const startedAt = Date.now()
  const result = await queryReleaseUpdate({
    registry: 'ghcr.io/becoolme',
    currentVersion: 'v0.2.0',
    fetchImpl,
    evidenceProbeBudgetMs: 100,
  })
  const elapsed = Date.now() - startedAt
  assert.ok(elapsed < 1_000, `probing stopped near the budget, took ${elapsed}ms`)
  assert.ok(
    evidenceRequests.length <= 2,
    `at most two stalled probes fit the budget, saw ${evidenceRequests}`
  )
  assert.equal(result.latestVersion, null)
  assert.equal(result.incompleteVersion, 'v0.2.4')
})

test('the evidence gate invalidates pre-signature cached checks', () => {
  assert.equal(RELEASE_EVIDENCE_GATE, 'image-digests-train-v2-sigstore')
  assert.notEqual(RELEASE_EVIDENCE_GATE, 'image-digests-train-v1')
})
