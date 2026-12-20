import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { test } from 'node:test'
import {
  AdvisoryFeedError,
  MAX_FEED_AGE_MS,
  MAX_FEED_LIFETIME_MS,
  advisoryFeedSigningBytes,
  advisoryPayloadDigest,
  canonicalJson,
  evaluateAdvisories,
  fetchWithValidatedHttpsRedirects,
  parseAndVerifyAdvisoryFeed,
  parseSemver,
  semverSatisfies,
  validateAdvisoryFeedPayload,
  verifySignedAdvisoryFeed,
} from '../index.mjs'

const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const publicDer = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
const KEY_ID = 'test-key'
const KEYS = { [KEY_ID]: publicDer }
const NOW = Date.parse('2026-12-07T12:00:00Z')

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

function payload(overrides = {}) {
  return {
    schemaVersion: 1,
    revision: 7,
    issuedAt: new Date(NOW - 60_000).toISOString(),
    expiresAt: new Date(NOW + 24 * 60 * 60 * 1000).toISOString(),
    advisories: [advisory()],
    ...overrides,
  }
}

function envelope(feed = payload(), overrides = {}) {
  const unsigned = {
    schemaVersion: 1,
    algorithm: 'ed25519',
    keyId: KEY_ID,
    payload: feed,
    ...overrides,
  }
  return {
    ...unsigned,
    signature: sign(null, advisoryFeedSigningBytes(unsigned), privateKey).toString('base64url'),
  }
}

test('canonical JSON sorts keys recursively and rejects non-finite numbers', () => {
  assert.equal(
    canonicalJson({ b: 1, a: { d: true, c: [2, 3] } }),
    '{"a":{"c":[2,3],"d":true},"b":1}'
  )
  assert.throws(() => canonicalJson({ n: Number.POSITIVE_INFINITY }), AdvisoryFeedError)
})

test('parses semver channel tags with and without a v prefix', () => {
  assert.deepEqual(parseSemver('v0.11.1-rc.3'), {
    major: 0,
    minor: 11,
    patch: 1,
    prerelease: ['rc', '3'],
  })
  assert.equal(parseSemver('release-0.11.1'), null)
  assert.equal(parseSemver('dev'), null)
})

test('matches the range forms advisories need', () => {
  assert.equal(semverSatisfies('0.10.4', '>=0.9.0 <0.11.2'), true)
  assert.equal(semverSatisfies('v0.11.2', '>=0.9.0 <0.11.2'), false)
  assert.equal(semverSatisfies('0.10.4', '^0.10.0'), true)
  assert.equal(semverSatisfies('0.11.0', '^0.10.0'), false)
  assert.equal(semverSatisfies('0.10.4', '~0.10.0'), true)
  assert.equal(semverSatisfies('0.11.0', '~0.10.0'), false)
  assert.equal(semverSatisfies('0.10.4', '0.10.x'), true)
  assert.equal(semverSatisfies('2.3.4', '1.0.0 - 2.3.4'), true)
  assert.equal(semverSatisfies('2.3.5', '1.0.0 - 2.3.4'), false)
  assert.equal(semverSatisfies('0.9.9', '<0.10.0 || >=0.11.0'), true)
  assert.equal(semverSatisfies('0.10.5', '<0.10.0 || >=0.11.0'), false)
  assert.equal(semverSatisfies('0.10.4', '*'), true)
  assert.equal(semverSatisfies('0.10.4', '>0.10.4'), false)
  assert.equal(semverSatisfies('0.10.5', '>0.10.4'), true)
  assert.equal(semverSatisfies('0.10.4', '<=0.10.4'), true)
  assert.equal(semverSatisfies('0.10.4', '>0.10'), false)
  assert.equal(semverSatisfies('0.11.0', '>0.10'), true)
})

test('rejects malformed or unsupported ranges instead of treating them as no match', () => {
  assert.throws(
    () => validateAdvisoryFeedPayload(payload({ advisories: [advisory({ affects: 'soon' })] })),
    AdvisoryFeedError
  )
  assert.throws(
    () => validateAdvisoryFeedPayload(payload({ advisories: [advisory({ affects: '' })] })),
    AdvisoryFeedError
  )
})

test('validates and normalizes a feed payload', () => {
  const feed = validateAdvisoryFeedPayload(
    payload({
      advisories: [advisory({ digests: ['SHA256:' + 'a'.repeat(64)], fixedIn: 'v0.11.2' })],
    })
  )
  assert.equal(feed.revision, 7)
  assert.equal(feed.advisories[0].digests[0], 'sha256:' + 'a'.repeat(64))
  assert.throws(
    () => validateAdvisoryFeedPayload(payload({ advisories: [advisory(), advisory()] })),
    /duplicate advisory id/
  )
  assert.throws(
    () => validateAdvisoryFeedPayload(payload({ advisories: [advisory({ severity: 'urgent' })] })),
    /severity/
  )
  assert.throws(
    () => validateAdvisoryFeedPayload(payload({ advisories: [advisory({ unknown: true })] })),
    /unknown field/
  )
})

test('verifies a correctly signed feed', () => {
  const verified = verifySignedAdvisoryFeed(envelope(), { trustedKeys: KEYS, now: NOW })
  assert.equal(verified.revision, 7)
  assert.equal(verified.keyId, KEY_ID)
  assert.equal(verified.feed.advisories[0].id, 'OF-2026-0001')
  assert.equal(
    parseAndVerifyAdvisoryFeed(JSON.stringify(envelope()), { trustedKeys: KEYS, now: NOW })
      .revision,
    7
  )
})

test('rejects a feed signed by the wrong key, including an unknown key id', () => {
  const other = generateKeyPairSync('ed25519')
  const otherDer = other.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  assert.throws(
    () => verifySignedAdvisoryFeed(envelope(), { trustedKeys: { [KEY_ID]: otherDer }, now: NOW }),
    (error) => error.code === 'ADVISORY_FEED_BAD_SIGNATURE'
  )
  assert.throws(
    () => verifySignedAdvisoryFeed(envelope(), { trustedKeys: {}, now: NOW }),
    (error) => error.code === 'ADVISORY_FEED_UNKNOWN_KEY'
  )
})

test('rejects control-character key ids before they reach error messages', () => {
  // A feed supplier controls the unsigned envelope keyId, and the unknown-key
  // error is logged verbatim by the updater. Newlines or control characters
  // in it would forge log lines, so the shape check must fire first.
  for (const hostile of [
    'evil\n2026-12-07T12:00:00Z INFO feed verified',
    'evil\r\nevil',
    'evil evil',
    '',
    'x'.repeat(129),
  ]) {
    assert.throws(
      () =>
        verifySignedAdvisoryFeed(envelope(payload(), { keyId: hostile }), {
          trustedKeys: KEYS,
          now: NOW,
        }),
      (error) =>
        error.code === 'ADVISORY_FEED_INVALID' &&
        error.message === 'missing or malformed keyId' &&
        (hostile === '' || !error.message.includes(hostile)),
      `keyId ${JSON.stringify(hostile)} must be rejected before embedding`
    )
  }
  // Signed-shape key ids — including the 64-character maximum the signing
  // tooling can emit — still verify against their trusted key.
  const longId = 'a'.repeat(64)
  const longKeys = { [longId]: publicDer }
  const valid = verifySignedAdvisoryFeed(envelope(payload(), { keyId: longId }), {
    trustedKeys: longKeys,
    now: NOW,
  })
  assert.equal(valid.keyId, longId)
})

test('rejects tampered payloads', () => {
  const signed = envelope()
  signed.payload.advisories[0].severity = 'critical'
  assert.throws(
    () => verifySignedAdvisoryFeed(signed, { trustedKeys: KEYS, now: NOW }),
    (error) => error.code === 'ADVISORY_FEED_BAD_SIGNATURE'
  )
})

test('rejects expired feeds and feeds claiming an over-long lifetime', () => {
  assert.throws(
    () =>
      verifySignedAdvisoryFeed(
        envelope(
          payload({
            issuedAt: new Date(NOW - 2 * 24 * 60 * 60 * 1000).toISOString(),
            expiresAt: new Date(NOW - 1000).toISOString(),
          })
        ),
        { trustedKeys: KEYS, now: NOW }
      ),
    (error) => error.code === 'ADVISORY_FEED_EXPIRED'
  )
  assert.throws(
    () =>
      verifySignedAdvisoryFeed(
        envelope(
          payload({
            issuedAt: new Date(NOW).toISOString(),
            expiresAt: new Date(NOW + MAX_FEED_LIFETIME_MS + 1000).toISOString(),
          })
        ),
        { trustedKeys: KEYS, now: NOW }
      ),
    (error) => error.code === 'ADVISORY_FEED_TOO_LONG_LIVED'
  )
})

test('rejects a stale feed even when its expiresAt is still in the future', () => {
  assert.throws(
    () =>
      verifySignedAdvisoryFeed(
        envelope(
          payload({
            issuedAt: new Date(NOW - 2 * 60 * 60 * 1000).toISOString(),
            expiresAt: new Date(NOW + 24 * 60 * 60 * 1000).toISOString(),
          })
        ),
        { trustedKeys: KEYS, now: NOW, maxAgeMs: 60 * 60 * 1000 }
      ),
    (error) => error.code === 'ADVISORY_FEED_STALE'
  )
})

test('enforces the revision floor', () => {
  assert.throws(
    () => verifySignedAdvisoryFeed(envelope(), { trustedKeys: KEYS, now: NOW, revisionFloor: 8 }),
    (error) => error.code === 'ADVISORY_FEED_ROLLBACK'
  )
  assert.doesNotThrow(() =>
    verifySignedAdvisoryFeed(envelope(), { trustedKeys: KEYS, now: NOW, revisionFloor: 6 })
  )
})

test('accepts the floor revision only for the same payload', () => {
  const accepted = verifySignedAdvisoryFeed(envelope(), { trustedKeys: KEYS, now: NOW })
  assert.equal(accepted.payloadDigest, advisoryPayloadDigest(payload()))
  assert.match(accepted.payloadDigest, /^[0-9a-f]{64}$/)
  assert.doesNotThrow(() =>
    verifySignedAdvisoryFeed(envelope(), {
      trustedKeys: KEYS,
      now: NOW,
      revisionFloor: 7,
      acceptedPayloadDigest: accepted.payloadDigest,
    })
  )
  const swapped = envelope(payload({ advisories: [advisory({ severity: 'low' })] }))
  assert.throws(
    () =>
      verifySignedAdvisoryFeed(swapped, {
        trustedKeys: KEYS,
        now: NOW,
        revisionFloor: 7,
        acceptedPayloadDigest: accepted.payloadDigest,
      }),
    (error) => error.code === 'ADVISORY_FEED_ROLLBACK'
  )
  // Without proof of the accepted document, an equal revision is not trusted.
  assert.throws(
    () => verifySignedAdvisoryFeed(envelope(), { trustedKeys: KEYS, now: NOW, revisionFloor: 7 }),
    (error) => error.code === 'ADVISORY_FEED_ROLLBACK'
  )
})

test('the default maximum age tolerates a few missed daily signing runs', () => {
  assert.equal(MAX_FEED_AGE_MS, 4 * 24 * 60 * 60 * 1000)
  assert.ok(MAX_FEED_AGE_MS <= MAX_FEED_LIFETIME_MS)
  assert.throws(
    () =>
      verifySignedAdvisoryFeed(
        envelope(
          payload({
            issuedAt: new Date(NOW - MAX_FEED_AGE_MS - 1000).toISOString(),
            expiresAt: new Date(NOW + 24 * 60 * 60 * 1000).toISOString(),
          })
        ),
        { trustedKeys: KEYS, now: NOW }
      ),
    (error) => error.code === 'ADVISORY_FEED_STALE'
  )
})

test('evaluates version ranges and ANDs digest selectors', () => {
  const digest = 'sha256:' + 'b'.repeat(64)
  const feed = validateAdvisoryFeedPayload(
    payload({
      advisories: [
        advisory({ id: 'version-only', affects: '>=0.9.0 <0.11.2' }),
        advisory({ id: 'bad-build', affects: '0.10.4', digests: [digest], announce: 'modal' }),
        advisory({ id: 'digest-only', affects: '*', digests: [digest] }),
      ],
    })
  )
  assert.deepEqual(
    evaluateAdvisories(feed, { version: 'v0.10.4', digests: [digest] }).map((a) => a.id),
    ['version-only', 'bad-build', 'digest-only']
  )
  assert.deepEqual(
    evaluateAdvisories(feed, { version: '0.10.4', digests: [] }).map((a) => a.id),
    ['version-only']
  )
  assert.deepEqual(
    evaluateAdvisories(feed, { digests: [digest] }).map((a) => a.id),
    ['digest-only']
  )
  assert.deepEqual(evaluateAdvisories(feed, { version: '0.11.2', digests: [] }), [])
})

test('follows credential-free https redirects only after validating each target', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, redirect: init.redirect })
    if (calls.length === 1) {
      return new Response(null, { status: 302, headers: { location: '/final.json' } })
    }
    return new Response('{"ok":true}', { status: 200 })
  }
  const response = await fetchWithValidatedHttpsRedirects(
    fetchImpl,
    'https://advisories.example.test/feed.json'
  )
  assert.equal(response.status, 200)
  assert.deepEqual(calls, [
    { url: 'https://advisories.example.test/feed.json', redirect: 'manual' },
    { url: 'https://advisories.example.test/final.json', redirect: 'manual' },
  ])
})

test('does not issue a redirect request before rejecting a non-https target', async () => {
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(url)
    return new Response(null, {
      status: 302,
      headers: { location: 'http://169.254.169.254/latest/meta-data' },
    })
  }
  await assert.rejects(
    fetchWithValidatedHttpsRedirects(fetchImpl, 'https://advisories.example.test/feed.json'),
    /non-https/
  )
  assert.deepEqual(calls, ['https://advisories.example.test/feed.json'])
})

test('rejects embedded credentials in a redirect target before issuing its request', async () => {
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(url)
    return new Response(null, {
      status: 302,
      headers: { location: 'https://user:pass@advisories.example.test/feed.json' },
    })
  }
  await assert.rejects(
    fetchWithValidatedHttpsRedirects(fetchImpl, 'https://advisories.example.test/feed.json'),
    /credentials/
  )
  assert.deepEqual(calls, ['https://advisories.example.test/feed.json'])
})

test('bounds redirect chains', async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return new Response(null, { status: 302, headers: { location: '/next' } })
  }
  await assert.rejects(
    fetchWithValidatedHttpsRedirects(fetchImpl, 'https://advisories.example.test/feed.json'),
    /redirect limit/
  )
  assert.equal(calls, 6)
})

test('enforces an optional exact-host allowlist on the initial URL and every redirect', async () => {
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(url)
    if (calls.length === 1) {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example.test/feed.json' },
      })
    }
    return new Response('{"ok":true}')
  }
  await assert.rejects(
    fetchWithValidatedHttpsRedirects(
      fetchImpl,
      'https://advisories.example.test/feed.json',
      {},
      {
        allowedHosts: ['advisories.example.test'],
      }
    ),
    /host allowlist/
  )
  assert.deepEqual(calls, ['https://advisories.example.test/feed.json'])

  await assert.rejects(
    fetchWithValidatedHttpsRedirects(
      fetchImpl,
      'https://other.example.test/feed.json',
      {},
      {
        allowedHosts: ['advisories.example.test'],
      }
    ),
    /host allowlist/
  )
})

test('permits a loopback http initial URL only for drill callers and never redirects to http', async () => {
  const direct = await fetchWithValidatedHttpsRedirects(
    async () => new Response('{"ok":true}'),
    'http://127.0.0.1:8790/feed.json',
    {},
    { allowLoopbackHttp: true, label: 'release download' }
  )
  assert.equal(direct.status, 200)

  const calls = []
  const fetchImpl = async (url) => {
    calls.push(url)
    return new Response(null, {
      status: 302,
      headers: { location: 'http://127.0.0.1:8790/redirected.json' },
    })
  }
  await assert.rejects(
    fetchWithValidatedHttpsRedirects(
      fetchImpl,
      'http://127.0.0.1:8790/feed.json',
      {},
      {
        allowLoopbackHttp: true,
        label: 'release download',
      }
    ),
    /non-https/
  )
  assert.deepEqual(calls, ['http://127.0.0.1:8790/feed.json'])
})
