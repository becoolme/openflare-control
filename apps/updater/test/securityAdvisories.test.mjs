import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { advisoryFeedSigningBytes } from 'openflare-advisory-feed'
import {
  AdvisoryFeedStore,
  advisoryConfigFromEnv,
  normalizeAdvisoryFeedUrl,
} from '../lib/securityAdvisories.mjs'

const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const publicDer = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
const otherDer = generateKeyPairSync('ed25519')
  .publicKey.export({ format: 'der', type: 'spki' })
  .toString('base64')
const KEY_ID = 'updater-test-key'
const NOW = Date.parse('2026-12-07T12:00:00Z')
let dir

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'openflare-advisories-'))
})

after(async () => {
  await rm(dir, { recursive: true, force: true })
})

function advisory(overrides = {}) {
  return {
    id: 'OF-2026-0001',
    title: 'Upgrade required',
    summary: 'A remote issue affects this release.',
    severity: 'high',
    announce: 'banner',
    affects: '>=0.9.0 <0.11.2',
    ...overrides,
  }
}

function feed(overrides = {}) {
  return {
    schemaVersion: 1,
    revision: 3,
    issuedAt: new Date(NOW - 60_000).toISOString(),
    expiresAt: new Date(NOW + 24 * 60 * 60 * 1000).toISOString(),
    advisories: [advisory()],
    ...overrides,
  }
}

function signed(payload, key = privateKey) {
  const unsigned = { schemaVersion: 1, algorithm: 'ed25519', keyId: KEY_ID, payload }
  return {
    ...unsigned,
    signature: sign(null, advisoryFeedSigningBytes(unsigned), key).toString('base64url'),
  }
}

function config(overrides = {}) {
  return {
    enabled: true,
    feedUrl: 'https://advisories.example.test/feed.json',
    trustedKeys: { [KEY_ID]: publicDer },
    digests: [],
    refreshMs: 6 * 60 * 60 * 1000,
    ...overrides,
  }
}

function responseFor(envelope) {
  return async () =>
    new Response(JSON.stringify(envelope), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
}

function storeFor(name, envelope, options = {}) {
  return new AdvisoryFeedStore(join(dir, `${name}.json`), config(options.config), {
    fetchImpl: responseFor(envelope),
    now: () => NOW,
  })
}

test('feed URLs must be credential-free https', () => {
  assert.equal(
    normalizeAdvisoryFeedUrl('https://example.test/feed.json'),
    'https://example.test/feed.json'
  )
  assert.throws(() => normalizeAdvisoryFeedUrl('http://example.test/feed.json'), /https/)
  assert.throws(
    () => normalizeAdvisoryFeedUrl('https://user:pass@example.test/feed.json'),
    /credentials/
  )
})

test('environment configuration carries trusted keys and installed digests', () => {
  const digest = `sha256:${'a'.repeat(64)}`
  const configValue = advisoryConfigFromEnv({
    OPENFLARE_ADVISORY_PUBLIC_KEYS: JSON.stringify({ [KEY_ID]: publicDer }),
    OPENFLARE_IMAGE_DIGESTS: JSON.stringify({ plane: digest }),
    OPENFLARE_ADVISORY_REFRESH_MS: '3600000',
  })
  assert.deepEqual(configValue.trustedKeys, { [KEY_ID]: publicDer })
  assert.deepEqual(configValue.digests, [digest])
  assert.equal(configValue.refreshMs, 3600000)
  assert.throws(
    () => advisoryConfigFromEnv({ OPENFLARE_ADVISORY_FEED_URL: 'http://example.test/feed.json' }),
    /https/
  )
})

test('does not issue a downgraded advisory redirect request', async () => {
  const calls = []
  const store = new AdvisoryFeedStore(join(dir, 'redirect-downgrade.json'), config(), {
    fetchImpl: async (url, init) => {
      calls.push({ url, redirect: init.redirect })
      return new Response(null, {
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data' },
      })
    },
    now: () => NOW,
  })
  await assert.rejects(store.fetchEnvelope(), /non-https/)
  assert.deepEqual(calls, [
    { url: 'https://advisories.example.test/feed.json', redirect: 'manual' },
  ])
})

test('caches a verified feed and evaluates it against the installed version', async () => {
  const store = storeFor('ok', signed(feed()))
  await store.refresh()
  const state = await store.current({ version: 'v0.10.4' })
  assert.equal(state.status, 'ok')
  assert.equal(state.feed.revision, 3)
  assert.deepEqual(
    state.advisories.map((item) => item.id),
    ['OF-2026-0001']
  )
  assert.equal((await store.current({ version: '0.11.2' })).advisories.length, 0)
})

test('rejects a revision rollback and keeps the stored floor', async () => {
  const store = storeFor('rollback', signed(feed({ revision: 5 })))
  await store.refresh()
  const rollback = storeFor('rollback', signed(feed({ revision: 4 })))
  await assert.rejects(rollback.refresh(), (error) => error.code === 'ADVISORY_FEED_ROLLBACK')
  const state = await rollback.current({ version: '0.10.4' })
  assert.equal(state.feed.revision, 5)
})

test('accepts the same document at the floor revision but rejects a different one', async () => {
  const store = storeFor('equal-revision', signed(feed({ revision: 6 })))
  await store.refresh()
  await storeFor('equal-revision', signed(feed({ revision: 6 }))).refresh()
  const swapped = storeFor(
    'equal-revision',
    signed(feed({ revision: 6, advisories: [advisory({ severity: 'low' })] }))
  )
  await assert.rejects(swapped.refresh(), (error) => error.code === 'ADVISORY_FEED_ROLLBACK')
  const state = await swapped.current({ version: '0.10.4' })
  assert.equal(state.status, 'ok')
  assert.equal(state.advisories[0].severity, 'high')
})

test('keeps the maximal revision when concurrent refreshes race', async () => {
  const stateFile = join(dir, 'race-revision.json')
  await storeFor('race-revision', signed(feed({ revision: 5 }))).refresh()
  let releaseOlder
  let releaseNewer
  const olderFetch = () =>
    new Promise((resolve) => {
      releaseOlder = resolve
    })
  const newerFetch = () =>
    new Promise((resolve) => {
      releaseNewer = resolve
    })
  const older = new AdvisoryFeedStore(stateFile, config(), {
    fetchImpl: olderFetch,
    now: () => NOW,
  })
  const newer = new AdvisoryFeedStore(stateFile, config(), {
    fetchImpl: newerFetch,
    now: () => NOW,
  })
  const olderRefresh = older.refresh().catch((error) => error)
  const newerRefresh = newer.refresh().catch((error) => error)
  while (!releaseOlder || !releaseNewer) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  releaseNewer(
    new Response(JSON.stringify(signed(feed({ revision: 7 }))), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  )
  assert.equal(await newerRefresh, undefined)
  releaseOlder(
    new Response(JSON.stringify(signed(feed({ revision: 6 }))), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  )
  assert.equal(await olderRefresh, undefined)
  const state = await newer.current({ version: '0.10.4' })
  assert.equal(state.status, 'ok')
  assert.equal(state.feed.revision, 7)
})

test('keeps the first payload when equal revisions with different digests race', async () => {
  const stateFile = join(dir, 'race-equal-revision.json')
  await storeFor('race-equal-revision', signed(feed({ revision: 5 }))).refresh()
  let releaseFirst
  let releaseReplacement
  const firstFetch = () =>
    new Promise((resolve) => {
      releaseFirst = resolve
    })
  const replacementFetch = () =>
    new Promise((resolve) => {
      releaseReplacement = resolve
    })
  const first = new AdvisoryFeedStore(stateFile, config(), {
    fetchImpl: firstFetch,
    now: () => NOW,
  })
  const replacement = new AdvisoryFeedStore(stateFile, config(), {
    fetchImpl: replacementFetch,
    now: () => NOW,
  })
  const firstRefresh = first.refresh().catch((error) => error)
  const replacementRefresh = replacement.refresh().catch((error) => error)
  while (!releaseFirst || !releaseReplacement) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  releaseFirst(
    new Response(
      JSON.stringify(
        signed(feed({ revision: 6, advisories: [advisory({ severity: 'critical' })] }))
      ),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )
  )
  assert.equal(await firstRefresh, undefined)
  releaseReplacement(
    new Response(
      JSON.stringify(signed(feed({ revision: 6, advisories: [advisory({ severity: 'low' })] }))),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )
  )
  const replacementOutcome = await replacementRefresh
  assert.equal(replacementOutcome?.code, 'ADVISORY_FEED_ROLLBACK')
  const state = await first.current({ version: '0.10.4' })
  assert.equal(state.status, 'ok')
  assert.equal(state.feed.revision, 6)
  assert.equal(state.advisories[0].severity, 'critical')
})

test('does not serve a lower cache pointer when a higher floor record exists', async () => {
  const stateFile = join(dir, 'floor-lower-pointer.json')
  const higherEnvelope = signed(feed({ revision: 7 }))
  const initial = new AdvisoryFeedStore(stateFile, config(), {
    fetchImpl: responseFor(higherEnvelope),
    now: () => NOW,
  })
  await initial.refresh()
  await writeFile(
    stateFile,
    JSON.stringify({
      revision: 6,
      envelope: signed(feed({ revision: 6 })),
      fetchedAt: new Date(NOW).toISOString(),
    })
  )
  const suppressed = await initial.current({ version: '0.10.4' })
  assert.equal(suppressed.status, 'unavailable')
  assert.equal(suppressed.feed, null)
  const repair = new AdvisoryFeedStore(stateFile, config(), {
    fetchImpl: responseFor(higherEnvelope),
    now: () => NOW,
  })
  await repair.refresh()
  const restored = await repair.current({ version: '0.10.4' })
  assert.equal(restored.status, 'ok')
  assert.equal(restored.feed.revision, 7)
})

test('does not serve a same-revision cache pointer with the wrong digest', async () => {
  const stateFile = join(dir, 'floor-digest-pointer.json')
  const acceptedEnvelope = signed(feed({ revision: 6 }))
  const initial = new AdvisoryFeedStore(stateFile, config(), {
    fetchImpl: responseFor(acceptedEnvelope),
    now: () => NOW,
  })
  await initial.refresh()
  const replacementEnvelope = signed(
    feed({ revision: 6, advisories: [advisory({ severity: 'low' })] })
  )
  await writeFile(
    stateFile,
    JSON.stringify({
      revision: 6,
      envelope: replacementEnvelope,
      fetchedAt: new Date(NOW).toISOString(),
    })
  )
  const suppressed = await initial.current({ version: '0.10.4' })
  assert.equal(suppressed.status, 'unavailable')
  assert.equal(suppressed.feed, null)
  const replacement = new AdvisoryFeedStore(stateFile, config(), {
    fetchImpl: responseFor(replacementEnvelope),
    now: () => NOW,
  })
  await assert.rejects(replacement.refresh(), (error) => error.code === 'ADVISORY_FEED_ROLLBACK')
  const repair = new AdvisoryFeedStore(stateFile, config(), {
    fetchImpl: responseFor(acceptedEnvelope),
    now: () => NOW,
  })
  await repair.refresh()
  const restored = await repair.current({ version: '0.10.4' })
  assert.equal(restored.status, 'ok')
  assert.equal(restored.feed.revision, 6)
  assert.equal(restored.advisories[0].severity, 'high')
})

test('a corrupt highest floor record fails closed and is not replaced', async () => {
  const stateFile = join(dir, 'corrupt-floor.json')
  const store = storeFor('corrupt-floor', signed(feed({ revision: 5 })))
  await store.refresh()
  await writeFile(join(`${stateFile}.floors`, '6.json'), '{not json')
  let fetchCalls = 0
  const blocked = new AdvisoryFeedStore(stateFile, config(), {
    fetchImpl: async (...args) => {
      fetchCalls += 1
      return responseFor(signed(feed({ revision: 7 })))(...args)
    },
    now: () => NOW,
  })
  await assert.rejects(blocked.refresh(), /corrupt; refusing to replace it/)
  assert.equal(fetchCalls, 0)
  const state = await blocked.current({ version: '0.10.4' })
  assert.equal(state.status, 'unavailable')
  assert.match(state.error, /state is corrupt/)
  assert.deepEqual(state.advisories, [])
})

test('corrupt state fails closed and is not replaced by a correctly signed feed', async () => {
  const stateFile = join(dir, 'corrupt.json')
  await writeFile(stateFile, '{not json')
  let fetchCalls = 0
  const store = new AdvisoryFeedStore(stateFile, config(), {
    fetchImpl: async (...args) => {
      fetchCalls += 1
      return responseFor(signed(feed({ revision: 7 })))(...args)
    },
    now: () => NOW,
  })
  await assert.rejects(store.refresh(), /corrupt; refusing to replace it/)
  assert.equal(fetchCalls, 0)
  await assert.rejects(store.readState(), /corrupt; refusing to replace it/)
  const state = await store.current({ version: '0.10.4' })
  assert.equal(state.status, 'unavailable')
  assert.match(state.error, /state is corrupt/)
  assert.deepEqual(state.advisories, [])
})

test('state without a valid revision fails closed and is not replaced', async () => {
  for (const [name, revision] of [
    ['zero', 0],
    ['string', '7'],
    ['boolean', true],
  ]) {
    const stateFile = join(dir, `invalid-revision-${name}.json`)
    await writeFile(stateFile, JSON.stringify({ revision, envelope: null }))
    let fetchCalls = 0
    const store = new AdvisoryFeedStore(stateFile, config(), {
      fetchImpl: async (...args) => {
        fetchCalls += 1
        return responseFor(signed(feed({ revision: 7 })))(...args)
      },
      now: () => NOW,
    })
    await assert.rejects(store.refresh(), /corrupt; refusing to replace it/)
    assert.equal(fetchCalls, 0)
  }
})

test('a torn cache pointer with a valid floor record self-heals on refresh', async () => {
  // The crash-durability failure mode: the rename landed but the bytes did
  // not survive, leaving a corrupt pointer next to a valid floor. The floor
  // still pins the accepted revision/digest, so refresh must verify against
  // it and rewrite the pointer instead of failing forever.
  const stateFile = join(dir, 'torn-pointer.json')
  await storeFor('torn-pointer', signed(feed({ revision: 5 }))).refresh()
  await writeFile(stateFile, '{"revision":5,"envelope":')
  const repair = storeFor('torn-pointer', signed(feed({ revision: 6 })))
  const before = await repair.current({ version: '0.10.4' })
  assert.equal(before.status, 'unavailable', 'the torn pointer serves nothing')
  await repair.refresh()
  const healed = await repair.current({ version: '0.10.4' })
  assert.equal(healed.status, 'ok')
  assert.equal(healed.feed.revision, 6)
  // A rollback attempt against the floor is still refused after healing.
  await assert.rejects(
    storeFor('torn-pointer', signed(feed({ revision: 5 }))).refresh(),
    (error) => error.code === 'ADVISORY_FEED_ROLLBACK'
  )
  const names = await readdir(dir)
  assert.equal(
    names.some((name) => name.endsWith('.tmp')),
    false,
    'durable writes leave no staging files behind'
  )
})

test('unreadable state fails closed and is not replaced by a correctly signed feed', async () => {
  const stateFile = join(dir, 'unreadable-state')
  await mkdir(stateFile)
  let fetchCalls = 0
  const store = new AdvisoryFeedStore(stateFile, config(), {
    fetchImpl: async (...args) => {
      fetchCalls += 1
      return responseFor(signed(feed({ revision: 7 })))(...args)
    },
    now: () => NOW,
  })
  await assert.rejects(store.refresh(), /unreadable; refusing to replace it/)
  assert.equal(fetchCalls, 0)
  const state = await store.current({ version: '0.10.4' })
  assert.equal(state.status, 'unavailable')
  assert.match(state.error, /state is unreadable/)
})

test('rejects feeds signed by an untrusted key and reports a neutral status', async () => {
  const store = new AdvisoryFeedStore(join(dir, 'wrong-key.json'), config(), {
    fetchImpl: responseFor(signed(feed())),
    now: () => NOW,
  })
  await assert.rejects(
    new AdvisoryFeedStore(
      join(dir, 'wrong-key-2.json'),
      config({ trustedKeys: { [KEY_ID]: otherDer } }),
      {
        fetchImpl: responseFor(signed(feed())),
        now: () => NOW,
      }
    ).refresh(),
    (error) => error.code === 'ADVISORY_FEED_BAD_SIGNATURE'
  )
  const state = await store.current({ version: '0.10.4' })
  assert.equal(state.status, 'unavailable')
  assert.match(state.error, /unavailable|not been fetched/)
  assert.deepEqual(state.advisories, [])
})

test('reports an expired stored feed as unavailable without deleting the revision floor', async () => {
  let clock = NOW - 3 * 24 * 60 * 60 * 1000
  const store = new AdvisoryFeedStore(join(dir, 'expired.json'), config(), {
    fetchImpl: responseFor(
      signed(
        feed({
          revision: 9,
          issuedAt: new Date(NOW - 4 * 24 * 60 * 60 * 1000).toISOString(),
          expiresAt: new Date(NOW - 24 * 60 * 60 * 1000).toISOString(),
        })
      )
    ),
    now: () => clock,
  })
  await store.refresh()
  clock = NOW
  const state = await store.current({ version: '0.10.4' })
  assert.equal(state.status, 'unavailable')
  assert.equal(state.advisories.length, 0)
  const rollback = new AdvisoryFeedStore(join(dir, 'expired.json'), config(), {
    fetchImpl: responseFor(signed(feed({ revision: 8 }))),
    now: () => NOW,
  })
  await assert.rejects(rollback.refresh(), (error) => error.code === 'ADVISORY_FEED_ROLLBACK')
})
