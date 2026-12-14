/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
import { generateKeyPairSync, sign } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { advisoryFeedSigningBytes, advisoryPayloadDigest } from 'openflare-advisory-feed'
import {
  AdvisoryService,
  advisoryConfigFromEnv,
  normalizeAdvisoryFeedUrl,
  type AdvisoryFeedConfig,
} from './advisories.js'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'advisory-admin-token-0123456789abcdef'
const NOW = Date.parse('2026-12-07T12:00:00Z')
const DIGEST = `sha256:${'a'.repeat(64)}`

const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const publicDer = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
const other = generateKeyPairSync('ed25519')
const otherPublicDer = other.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
const KEY_ID = 'test-advisory-key'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

function advisory(overrides: Record<string, unknown> = {}) {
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

function feed(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    revision: 5,
    issuedAt: new Date(NOW - 60_000).toISOString(),
    expiresAt: new Date(NOW + 24 * 60 * 60 * 1000).toISOString(),
    advisories: [advisory()],
    ...overrides,
  }
}

function signed(payload: ReturnType<typeof feed>, key = privateKey, keyId = KEY_ID) {
  const unsigned = {
    schemaVersion: 1,
    algorithm: 'ed25519',
    keyId,
    payload,
  }
  return {
    ...unsigned,
    signature: sign(null, advisoryFeedSigningBytes(unsigned), key).toString('base64url'),
  }
}

function config(overrides: Partial<AdvisoryFeedConfig> = {}): AdvisoryFeedConfig {
  return {
    enabled: true,
    feedUrl: 'https://advisories.example.test/feed.json',
    trustedKeys: { [KEY_ID]: publicDer },
    installedVersion: 'v0.10.4',
    installedDigests: [],
    refreshMs: 6 * 60 * 60 * 1000,
    ...overrides,
  }
}

function responseFor(envelope: unknown) {
  return async () =>
    new Response(JSON.stringify(envelope), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
}

maybe('signed release advisories', () => {
  let pool: Pool
  let service: AdvisoryService
  let app: ReturnType<typeof createApp>

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    service = new AdvisoryService(pool, config(), {
      fetchImpl: responseFor(signed(feed())),
      now: () => NOW,
    })
    app = createApp({
      store: createPlaneStore(pool),
      pool,
      metrics: testMetricsStore(),
      bundleStore: new NoBundles(),
      adminToken: ADMIN,
      secrets: createSecretsCipher('advisory-test-secrets-key-000000000001'),
      advisories: service,
    })
  })

  afterAll(async () => {
    await pool.query('delete from plane_advisory_feed_state')
    await pool.query('delete from plane_advisory_dismissals')
    await pool.end()
  })

  beforeEach(async () => {
    await pool.query('delete from plane_advisory_feed_state')
    await pool.query('delete from plane_advisory_dismissals')
  })

  async function call(method: string, path: string) {
    const res = await app.request(path, {
      method,
      headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
    })
    return { status: res.status, body: (await res.json().catch(() => null)) as any }
  }

  it('rejects non-https feed URLs and accepts operator key overrides', () => {
    expect(() => normalizeAdvisoryFeedUrl('http://example.test/feed.json')).toThrow(/https/)
    expect(
      advisoryConfigFromEnv({
        OPENFLARE_ADVISORY_FEED_URL: 'https://example.test/feed.json',
        OPENFLARE_ADVISORY_PUBLIC_KEYS: JSON.stringify({ [KEY_ID]: publicDer }),
        OPENFLARE_VERSION: 'v0.10.4',
        OPENFLARE_IMAGE_DIGESTS: JSON.stringify({ plane: DIGEST }),
      })
    ).toMatchObject({
      enabled: true,
      installedVersion: 'v0.10.4',
      installedDigests: [DIGEST],
      trustedKeys: { [KEY_ID]: publicDer },
    })
  })

  it('serves affecting advisories and records per-actor dismissal', async () => {
    const first = await call('GET', '/api/v1/system/advisories')
    expect(first.status).toBe(200)
    expect(first.body.data).toMatchObject({
      status: 'ok',
      installedVersion: 'v0.10.4',
      feed: { revision: 5, keyId: KEY_ID },
    })
    expect(first.body.data.advisories).toHaveLength(1)
    expect(first.body.data.advisories[0]).toMatchObject({ id: 'OF-2026-0001', dismissed: false })

    expect((await call('POST', '/api/v1/system/advisories/OF-2026-0001/dismiss')).status).toBe(200)
    expect((await call('POST', '/api/v1/system/advisories/bad%20id/dismiss')).status).toBe(400)
    const dismissed = await call('GET', '/api/v1/system/advisories')
    expect(dismissed.body.data.advisories[0].dismissed).toBe(true)

    // A different administrator still sees the notice.
    await service.setDismissed('member:another', 'OF-2026-0001', false)
    await expect(service.current('member:another')).resolves.toMatchObject({
      advisories: [expect.objectContaining({ dismissed: false })],
    })
    expect((await call('DELETE', '/api/v1/system/advisories/OF-2026-0001/dismiss')).status).toBe(
      200
    )
  })

  it('reports a neutral unavailable status for an untrusted signature', async () => {
    const untrusted = new AdvisoryService(
      pool,
      config({ trustedKeys: { [KEY_ID]: otherPublicDer } }),
      { fetchImpl: responseFor(signed(feed())), now: () => NOW }
    )
    const state = await untrusted.current('admin:master')
    expect(state.status).toBe('unavailable')
    expect(state.feed).toBeNull()
    expect(state.advisories).toEqual([])
    expect(state.error).toContain('unavailable')
  })

  it('refuses a revision rollback and keeps the highest revision', async () => {
    const newer = signed(feed({ revision: 5 }))
    await service.refresh()
    const stale = new AdvisoryService(pool, config(), {
      fetchImpl: responseFor(signed(feed({ revision: 4 }))),
      now: () => NOW,
    })
    await expect(stale.refresh()).rejects.toMatchObject({ code: 'ADVISORY_FEED_ROLLBACK' })
    const state = await stale.current()
    expect(state.status).toBe('ok')
    expect(state.feed?.revision).toBe(5)
    expect(newer.payload.revision).toBe(5)
  })

  it('keeps the maximal revision when concurrent refreshes race', async () => {
    // Replica race: both services read the floor before either writes, then
    // the older envelope lands last. The compare-and-set must keep revision 7.
    await service.refresh() // floor at revision 5
    let releaseOlder!: (response: Response) => void
    let releaseNewer!: (response: Response) => void
    const olderFetch = () =>
      new Promise<Response>((resolve) => {
        releaseOlder = resolve
      })
    const newerFetch = () =>
      new Promise<Response>((resolve) => {
        releaseNewer = resolve
      })
    const older = new AdvisoryService(pool, config(), { fetchImpl: olderFetch, now: () => NOW })
    const newer = new AdvisoryService(pool, config(), { fetchImpl: newerFetch, now: () => NOW })
    // Both refreshes read the floor (5) before either envelope resolves.
    const olderRefresh = older.refresh().catch(() => {})
    const newerRefresh = newer.refresh().catch(() => {})
    // Wait until both fetches are in flight, then land the newer revision
    // first and the replayed older revision last.
    while (!releaseNewer || !releaseOlder) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    releaseNewer(
      new Response(JSON.stringify(signed(feed({ revision: 7 }))), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    )
    await newerRefresh
    releaseOlder(
      new Response(JSON.stringify(signed(feed({ revision: 6 }))), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    )
    await olderRefresh
    const stored = await pool.query('select revision from plane_advisory_feed_state where id=1')
    expect(Number(stored.rows[0]?.revision)).toBe(7)
  })

  it('keeps the first payload when equal revisions with different digests race', async () => {
    await service.refresh() // floor at revision 5
    let releaseFirst!: (response: Response) => void
    let releaseReplacement!: (response: Response) => void
    const firstFetch = () =>
      new Promise<Response>((resolve) => {
        releaseFirst = resolve
      })
    const replacementFetch = () =>
      new Promise<Response>((resolve) => {
        releaseReplacement = resolve
      })
    const first = new AdvisoryService(pool, config(), { fetchImpl: firstFetch, now: () => NOW })
    const replacement = new AdvisoryService(pool, config(), {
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
    expect(await firstRefresh).toBeUndefined()
    releaseReplacement(
      new Response(
        JSON.stringify(signed(feed({ revision: 6, advisories: [advisory({ severity: 'low' })] }))),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    )
    expect(await replacementRefresh).toBeUndefined()
    const stored = await pool.query(
      'select revision, envelope from plane_advisory_feed_state where id=1'
    )
    expect(Number(stored.rows[0]?.revision)).toBe(6)
    expect((stored.rows[0]?.envelope as any).payload.advisories[0].severity).toBe('critical')
  })

  it('accepts the stored document again but refuses a different one at the same revision', async () => {
    await service.refresh()
    await service.refresh()
    const swapped = new AdvisoryService(pool, config(), {
      fetchImpl: responseFor(
        signed(feed({ revision: 5, advisories: [advisory({ severity: 'low' })] }))
      ),
      now: () => NOW,
    })
    await expect(swapped.refresh()).rejects.toMatchObject({ code: 'ADVISORY_FEED_ROLLBACK' })
    const state = await swapped.current()
    expect(state.status).toBe('ok')
    expect(state.feed?.revision).toBe(5)
    expect(state.advisories[0]?.severity).toBe('high')
  })

  it('backfills a missing stored digest so an unchanged feed can refresh in place', async () => {
    const envelope = signed(feed({ revision: 8 }))
    await pool.query(
      `insert into plane_advisory_feed_state (id, revision, envelope, issued_at, expires_at, fetched_at)
       values (1,$1,$2,$3,$4,now() - interval '1 hour')`,
      [8, JSON.stringify(envelope), envelope.payload.issuedAt, envelope.payload.expiresAt]
    )
    const legacy = new AdvisoryService(pool, config(), {
      fetchImpl: responseFor(envelope),
      now: () => NOW,
    })
    await legacy.refresh()
    const stored = await pool.query(
      `select payload_digest, fetched_at > now() - interval '5 minutes' as freshly_fetched
         from plane_advisory_feed_state where id=1`
    )
    expect(stored.rows[0]?.payload_digest).toBe(advisoryPayloadDigest(envelope.payload))
    expect(stored.rows[0]?.freshly_fetched).toBe(true)
  })

  it('hides an expired stored feed without losing the revision floor', async () => {
    const expired = signed(
      feed({
        revision: 9,
        issuedAt: new Date(NOW - 2 * 24 * 60 * 60 * 1000).toISOString(),
        expiresAt: new Date(NOW - 60_000).toISOString(),
      })
    )
    await pool.query(
      `insert into plane_advisory_feed_state (id, revision, envelope, issued_at, expires_at, fetched_at)
       values (1,$1,$2,$3,$4,now())`,
      [9, JSON.stringify(expired), expired.payload.issuedAt, expired.payload.expiresAt]
    )
    const state = await new AdvisoryService(pool, config(), {
      fetchImpl: async () => new Response('{}', { status: 500 }),
      now: () => NOW,
    }).current()
    expect(state.status).toBe('unavailable')
    expect(state.advisories).toEqual([])
    // A lower revision is still refused after the document expired.
    const rollback = new AdvisoryService(pool, config(), {
      fetchImpl: responseFor(signed(feed({ revision: 8 }))),
      now: () => NOW,
    })
    await expect(rollback.refresh()).rejects.toMatchObject({ code: 'ADVISORY_FEED_ROLLBACK' })
  })

  it('matches version and digest selectors together', async () => {
    const digestTargeted = new AdvisoryService(
      pool,
      config({ installedVersion: '0.10.4', installedDigests: [DIGEST] }),
      {
        fetchImpl: responseFor(
          signed(
            feed({
              advisories: [
                advisory(),
                advisory({
                  id: 'OF-2026-0002',
                  affects: '0.10.4',
                  digests: [DIGEST],
                  announce: 'modal',
                  fixedIn: '0.11.2',
                  remediation: 'Upgrade to **0.11.2** and restart.',
                }),
              ],
            })
          )
        ),
        now: () => NOW,
      }
    )
    const state = await digestTargeted.current()
    expect(state.advisories.map((item) => item.id)).toEqual(['OF-2026-0001', 'OF-2026-0002'])
    expect(state.advisories[1]).toMatchObject({ matchedBy: 'version+digest', fixedIn: '0.11.2' })
  })
})
