/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Multi-server management e2e: cell endpoint registry, placement lifecycle
 * (draining), edge-token minting/rotation/revocation, and the edge route
 * index the cell-router fleet polls.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { rotateRouteIndexEpoch } from './edgeRouteIndex.js'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import type { BundleStore } from 'openflare-control'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'edge-ms-admin-token-0123456789abcdef'
const TEST_SECRETS_CIPHER = createSecretsCipher('test-secrets-cipher-key-0001')

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('multi-server management e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `ms-${suffix}`.slice(0, 60)
  const cellB = `msb-${suffix}`.slice(0, 60)
  const team = `team-${suffix}`.slice(0, 60)
  const auth = { authorization: `Bearer ${ADMIN}` }
  const json = { ...auth, 'content-type': 'application/json' }

  async function call(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = json
  ): Promise<any> {
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return {
      status: res.status,
      body: await res.json().catch(() => null),
      headers: res.headers,
    }
  }

  async function withQueryLog<T>(fn: () => Promise<T>): Promise<{ result: T; queries: string[] }> {
    const queries: string[] = []
    const original = pool.query
    ;(pool as any).query = (text: unknown, ...args: unknown[]) => {
      if (typeof text === 'string') queries.push(text)
      return (original as any).call(pool, text, ...args)
    }
    try {
      return { result: await fn(), queries }
    } finally {
      ;(pool as any).query = original
    }
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: ADMIN,
      secrets: TEST_SECRETS_CIPHER,
      signing: resolvePlaneSigningKey('edge-ms-signing-secret-0123456789abcdef'),
    })
    await call('POST', '/api/v1/cells', { cellId: cell })
    await call('POST', '/api/v1/cells', { cellId: cellB })
    await call('POST', '/api/v1/teams', { teamId: team, name: team })
  })

  afterAll(async () => {
    await pool.end()
  })

  it('validates endpoint shapes strictly', async () => {
    for (const endpoints of [
      [],
      ['no-port'],
      ['host:0'],
      ['host:99999'],
      ['http://host:80'],
      ['user@host:80'],
      ['host:80/path'],
      ['white space:80'],
      ['[12345::]:80'],
      ['UPPERCASE..com:80'],
      ['10.0.0.1:80', '10.0.0.1:80'],
      ['-bad-dns:80'],
    ]) {
      const res = await call('PUT', `/api/v1/cells/${cell}/endpoint`, { endpoints })
      expect(res.status, JSON.stringify(endpoints)).toBe(400)
    }
    const missing = await call('PUT', '/api/v1/cells/no-such-cell/endpoint', {
      endpoints: ['10.0.0.1:8080'],
    })
    expect(missing.status).toBe(404)
  })

  it('rejects address literals the runtime socket parser rejects', async () => {
    for (const endpoint of [
      '010.0.0.1:8080',
      '00.0.0.1:8080',
      '256.0.0.1:8080',
      '[fe80::1%lo0]:8080',
      '[FE80::1%Uplink0]:8080',
      '[::1%25lo]:8080',
    ]) {
      const res = await call('PUT', `/api/v1/cells/${cell}/endpoint`, { endpoints: [endpoint] })
      expect(res.status, endpoint).toBe(400)
      expect(res.body.error.message, endpoint).toContain('Invalid endpoints')
    }
  })

  it('registers, canonicalizes and reads back endpoints', async () => {
    const put = await call('PUT', `/api/v1/cells/${cell}/endpoint`, {
      endpoints: ['10.8.0.12:8080', '[fd00::1]:8080', 'Edge-Host.example.com:443'],
    })
    expect(put.status).toBe(200)
    expect(put.body.data.endpoints).toEqual([
      '10.8.0.12:8080',
      '[fd00::1]:8080',
      'edge-host.example.com:443',
    ])

    const one = await call('GET', `/api/v1/cells/${cell}`)
    expect(one.body.data.endpoints).toContain('10.8.0.12:8080')
    expect(one.body.data.status).toBe('ACTIVE')

    const list = await call('GET', '/api/v1/cells')
    const row = list.body.data.cells.find((r: any) => r.cellId === cell)
    expect(row.endpoints).toContain('[fd00::1]:8080')

    const del = await call('DELETE', `/api/v1/cells/${cell}/endpoint`)
    expect(del.body.data.deleted).toBe(true)
    const delAgain = await call('DELETE', `/api/v1/cells/${cell}/endpoint`)
    expect(delAgain.body.data.deleted).toBe(false)
    // restore for later tests
    await call('PUT', `/api/v1/cells/${cell}/endpoint`, { endpoints: ['10.8.0.12:8080'] })
    await call('PUT', `/api/v1/cells/${cellB}/endpoint`, { endpoints: ['10.8.0.99:8080'] })
  })

  it('exposes the reported Durable Object placement store on cell reads', async () => {
    const store = {
      fingerprint: 'c'.repeat(64),
      snapshotsEnabled: true,
      walEnabled: true,
    }
    try {
      await pool.query('update plane_cells set capabilities=$2 where cell_id=$1', [
        cell,
        JSON.stringify({ cron: true, assets: true, doPlacementStore: store }),
      ])

      const detail = await call('GET', `/api/v1/cells/${cell}`)
      expect(detail.status).toBe(200)
      expect(detail.body.data.doPlacementStore).toEqual(store)

      const list = await call('GET', '/api/v1/cells')
      const row = list.body.data.cells.find((r: any) => r.cellId === cell)
      expect(row.doPlacementStore).toEqual(store)

      await pool.query('update plane_cells set capabilities=$2 where cell_id=$1', [
        cell,
        JSON.stringify({
          cron: true,
          assets: true,
          doPlacementStore: { ...store, fingerprint: 'not-hex' },
        }),
      ])
      const malformed = await call('GET', `/api/v1/cells/${cell}`)
      expect(malformed.body.data.doPlacementStore).toBeNull()
    } finally {
      await pool.query('update plane_cells set capabilities=null where cell_id=$1', [cell])
    }
  })

  it('enforces draining placement lifecycle', async () => {
    const worker = { teamId: team, name: `w${suffix.slice(-8)}` }
    const create = () => call('POST', `/api/v1/cells/${cell}/workers`, worker)

    const drain = await call('PUT', `/api/v1/cells/${cell}/status`, { status: 'DRAINING' })
    expect(drain.status).toBe(200)
    const refused = await create()
    expect(refused.status).toBe(409)
    expect(refused.body.error.code).toBe('OF_CELL_DRAINING')

    const activate = await call('PUT', `/api/v1/cells/${cell}/status`, { status: 'ACTIVE' })
    expect(activate.status).toBe(200)
    const allowed = await create()
    expect(allowed.status).toBe(201)

    const missingCell = await call('PUT', '/api/v1/cells/no-such-cell/status', {
      status: 'DRAINING',
    })
    expect(missingCell.status).toBe(404)

    // Lazy-creation semantics: a never-registered cell still accepts workers.
    const lazy = await call('POST', `/api/v1/cells/lazy-${suffix.slice(-8)}/workers`, {
      teamId: team,
      name: `l${suffix.slice(-8)}`,
    })
    expect(lazy.status).toBe(201)
  })

  it('mints, lists, rotates and revokes edge tokens', async () => {
    const mintA = await call('POST', '/api/v1/edge/tokens')
    expect(mintA.status).toBe(201)
    expect(mintA.body.data.token).toMatch(/^[0-9a-f]{64}$/)
    const hashA = mintA.body.data.tokenHash
    expect(hashA).toBe(createHash('sha256').update(mintA.body.data.token).digest('hex'))

    const mintB = await call('POST', '/api/v1/edge/tokens')
    const list = await call('GET', '/api/v1/edge/tokens')
    const hashes = list.body.data.tokens.map((t: any) => t.tokenHash)
    expect(hashes).toContain(hashA)
    expect(hashes).toContain(mintB.body.data.tokenHash)
    // plaintext is never listed
    expect(JSON.stringify(list.body)).not.toContain(mintA.body.data.token)

    // rotation overlap: both tokens authenticate
    for (const t of [mintA.body.data.token, mintB.body.data.token]) {
      const ok = await call('GET', '/api/internal/edge/route-index', undefined, {
        authorization: `Bearer ${t}`,
      })
      expect(ok.status).toBe(200)
    }

    const revoke = await call('DELETE', `/api/v1/edge/tokens/${hashA}`)
    expect(revoke.status).toBe(200)
    const gone = await call('GET', '/api/internal/edge/route-index', undefined, {
      authorization: `Bearer ${mintA.body.data.token}`,
    })
    expect(gone.status).toBe(401)
    const stillValid = await call('GET', '/api/internal/edge/route-index', undefined, {
      authorization: `Bearer ${mintB.body.data.token}`,
    })
    expect(stillValid.status).toBe(200)
    const revokeAgain = await call('DELETE', `/api/v1/edge/tokens/${hashA}`)
    expect(revokeAgain.status).toBe(404)
  })

  it('serves enrollment-info with signing key material', async () => {
    const res = await call('GET', '/api/v1/enrollment-info')
    expect(res.status).toBe(200)
    expect(res.body.data.signingKeyId).toMatch(/^[0-9a-f]{24}$/)
    expect(res.body.data.signingPublicKey.length).toBeGreaterThan(40)
    const unauth = await call('GET', '/api/v1/enrollment-info', undefined, {})
    expect(unauth.status).toBe(401)
  })

  it('rejects unauthenticated route-index reads', async () => {
    const none = await call('GET', '/api/internal/edge/route-index', undefined, {})
    expect(none.status).toBe(401)
    const bad = await call('GET', '/api/internal/edge/route-index', undefined, {
      authorization: 'Bearer wrong-token',
    })
    expect(bad.status).toBe(401)
    // a cell pull token must not read the edge index either
    const cellTokenMint = await call('POST', `/api/v1/cells/${cell}/token`)
    const asCell = await call('GET', '/api/internal/edge/route-index', undefined, {
      authorization: `Bearer ${cellTokenMint.body.data.token}`,
    })
    expect(asCell.status).toBe(401)
  })

  it('serves a route index joining hostnames, placement and endpoints', async () => {
    const mint = await call('POST', '/api/v1/edge/tokens')
    const edgeAuth = { authorization: `Bearer ${mint.body.data.token}` }

    const first = await call('GET', '/api/internal/edge/route-index', undefined, edgeAuth)
    expect(first.status).toBe(200)
    const firstEtag = first.headers.get('etag')
    expect(firstEtag).toMatch(/^"route-index-[^"]+"$/)
    const cells = first.body.data.cells
    expect(cells.find((r: any) => r.cellId === cell)?.endpoints).toEqual(['10.8.0.12:8080'])
    expect(cells.find((r: any) => r.cellId === cellB)?.endpoints).toEqual(['10.8.0.99:8080'])

    const unchanged = await withQueryLog(() =>
      call('GET', '/api/internal/edge/route-index', undefined, {
        ...edgeAuth,
        'if-none-match': firstEtag as string,
      })
    )
    expect(unchanged.result.status).toBe(304)
    expect(unchanged.result.headers.get('etag')).toBe(firstEtag)
    expect(unchanged.queries.some((sql) => sql.includes('plane_route_index_state'))).toBe(true)
    expect(unchanged.queries.some((sql) => sql.includes('from plane_hostnames'))).toBe(false)
    expect(unchanged.queries.some((sql) => sql.includes('from plane_cell_endpoints'))).toBe(false)

    // the worker created in the draining test has no hostname row (no
    // defaultWorkerDomain in this app), so bind one explicitly.
    const workerName = `w${suffix.slice(-8)}`
    const host = `${workerName}.ms-test.example.com`
    const bind = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${workerName}/hostnames`,
      { hostname: host }
    )
    expect(bind.status).toBe(201)
    expect(bind.body.data.status).toBe('PENDING')

    // An unverified custom claim is not served by any cell, so it must not
    // steer edge traffic either: the index is unchanged until verification.
    const pending = await call('GET', '/api/internal/edge/route-index', undefined, edgeAuth)
    expect(pending.body.data.routes.some((r: any) => r.hostname === host)).toBe(false)
    expect(pending.body.data.version).toBe(first.body.data.version)
    expect(pending.headers.get('etag')).not.toBe(firstEtag)
    await pool.query("update plane_hostnames set status='VERIFIED' where hostname=$1", [host])

    const second = await call('GET', '/api/internal/edge/route-index', undefined, {
      ...edgeAuth,
      'if-none-match': firstEtag as string,
    })
    expect(second.status).toBe(200)
    expect(second.headers.get('etag')).not.toBe(firstEtag)
    const route = second.body.data.routes.find((r: any) => r.hostname === host)
    expect(route).toBeDefined()
    expect(route.cellId).toBe(cell)
    expect(second.body.data.version).not.toBe(first.body.data.version)

    // stable content => stable version, served without rerunning the joins
    const cached = await withQueryLog(() =>
      call('GET', '/api/internal/edge/route-index', undefined, edgeAuth)
    )
    const third = cached.result
    expect(third.body.data.version).toBe(second.body.data.version)
    expect(cached.queries.some((sql) => sql.includes('from plane_hostnames'))).toBe(false)
    expect(cached.queries.some((sql) => sql.includes('from plane_cell_endpoints'))).toBe(false)
    const revalidated = await call('GET', '/api/internal/edge/route-index', undefined, {
      ...edgeAuth,
      'if-none-match': second.headers.get('etag') as string,
    })
    expect(revalidated.status).toBe(304)

    // A restore rewinds the counters to the snapshot values. The next plane
    // boot rotates the epoch; the same counters must then produce a new ETag
    // so a router holding the pre-restore validator refetches instead of
    // accepting a stale 304.
    await rotateRouteIndexEpoch(pool)
    const afterRestore = await call('GET', '/api/internal/edge/route-index', undefined, edgeAuth)
    expect(afterRestore.status).toBe(200)
    expect(afterRestore.headers.get('etag')).not.toBe(third.headers.get('etag'))
    expect(afterRestore.body.data.version).toBe(third.body.data.version)
    const stale = await call('GET', '/api/internal/edge/route-index', undefined, {
      ...edgeAuth,
      'if-none-match': third.headers.get('etag') as string,
    })
    expect(stale.status).toBe(200)
  })

  it('returns ordered cell enrollment times from cell list and detail', async () => {
    // Creation order and cell_id order disagree on purpose: enrolledAt must
    // report when each cell joined, not derive from its identifier.
    const first = `enroll-z-${suffix}`.slice(0, 60)
    const second = `enroll-a-${suffix}`.slice(0, 60)
    try {
      expect((await call('POST', '/api/v1/cells', { cellId: first })).status).toBe(201)
      // Ensure the two enrollments land in distinct milliseconds.
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect((await call('POST', '/api/v1/cells', { cellId: second })).status).toBe(201)

      const list = await call('GET', '/api/v1/cells')
      const firstRow = list.body.data.cells.find((r: any) => r.cellId === first)
      const secondRow = list.body.data.cells.find((r: any) => r.cellId === second)
      expect(typeof firstRow.enrolledAt).toBe('string')
      expect(typeof secondRow.enrolledAt).toBe('string')
      expect(new Date(firstRow.enrolledAt).toISOString()).toBe(firstRow.enrolledAt)
      expect(new Date(secondRow.enrolledAt).toISOString()).toBe(secondRow.enrolledAt)
      expect(Date.parse(firstRow.enrolledAt)).toBeLessThan(Date.parse(secondRow.enrolledAt))

      const detail = await call('GET', `/api/v1/cells/${first}`)
      expect(detail.status).toBe(200)
      expect(detail.body.data.enrolledAt).toBe(firstRow.enrolledAt)
    } finally {
      await pool.query('delete from plane_cells where cell_id = any($1::text[])', [[first, second]])
    }
  })
})
