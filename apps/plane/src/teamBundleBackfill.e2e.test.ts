/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Team bundle quota backfill and admission proof behavior.
 *
 * Covers the durable legacy-backfill marker (upgrade and quota re-enablement),
 * proof reuse inside one deploy-source transaction, query counts, and
 * concurrent admissions at the quota boundary. Requires DATABASE_URL; skipped
 * otherwise.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool, type PoolClient } from 'pg'
import { buildRuntimeBundle, bundleKeyFor, type BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'bundle-backfill-token-0123456789'
const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex')

class MemoryBundles implements BundleStore {
  readonly objects = new Map<string, Uint8Array>()
  async put(key: string, body: Uint8Array) {
    this.objects.set(key, body)
    return { key, sha256: sha256(body) }
  }
  async has(key: string) {
    return this.objects.has(key)
  }
  async delete(key: string) {
    this.objects.delete(key)
  }
  async get(key: string) {
    const body = this.objects.get(key)
    if (!body) return null
    return {
      stream: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(body)
          controller.close()
        },
      }),
      bytes: body.byteLength,
    }
  }
}

const sourceText = (label: string) =>
  `// ${label}\nexport default { fetch() { return new Response('ok') } }\n`
const sourceBody = (label: string) => ({
  modules: [{ name: 'main.js', type: 'esModule', text: sourceText(label) }],
  compatibilityDate: '2025-04-01',
  compatibilityFlags: ['nodejs_compat'],
})
const expectedBundle = (label: string) =>
  buildRuntimeBundle({
    mainModule: 'main.js',
    modules: [{ name: 'main.js', type: 'esModule', text: sourceText(label) }],
    compatibilityDate: '2025-04-01',
    compatibilityFlags: ['nodejs_compat'],
  })

/** Pool proxy that records every SQL text sent through pool or client query. */
function trackPool(pool: Pool, queries: string[]): Pool {
  const record = (sql: unknown) => {
    queries.push(
      typeof sql === 'string' ? sql : ((sql as { text?: string } | null)?.text ?? String(sql))
    )
  }
  return new Proxy(pool, {
    get(target, prop, receiver) {
      if (prop === 'query') {
        return (sql: unknown, ...rest: unknown[]) => {
          record(sql)
          return (target.query as (...args: unknown[]) => unknown)(sql, ...rest)
        }
      }
      if (prop === 'connect') {
        return async (...args: unknown[]) => {
          const client = await (target.connect as (...a: unknown[]) => Promise<PoolClient>)(...args)
          return new Proxy(client, {
            get(c, p) {
              if (p === 'query') {
                return (sql: unknown, ...rest: unknown[]) => {
                  record(sql)
                  return (c.query as (...args: unknown[]) => unknown)(sql, ...rest)
                }
              }
              const value = Reflect.get(c, p, c)
              return typeof value === 'function' ? value.bind(c) : value
            },
          })
        }
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

const sqlBackfills = (sql: readonly string[]) =>
  sql.filter((text) => text.includes('plane_team_bundles') && text.includes('plane_versions'))
const sqlClaimChecks = (sql: readonly string[]) =>
  sql.filter((text) => text.includes('select 1 from plane_team_bundles where team_id=$1'))
const sqlUsageSums = (sql: readonly string[]) =>
  sql.filter((text) => text.includes('sum(bytes)') && text.includes('plane_team_bundles'))

maybe('team bundle quota backfill', () => {
  let pool: Pool
  const bundles = new MemoryBundles()
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `bf-${suffix}`
  const worker = 'app'
  const base = `/api/v1/cells/${cell}`
  const auth = { authorization: `Bearer ${TOKEN}` }
  const json = { ...auth, 'content-type': 'application/json' }

  const appWith = (quota: number, queries?: string[]) => {
    const appPool = queries ? trackPool(pool, queries) : pool
    return createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(appPool),
      pool: appPool,
      bundleStore: bundles,
      adminToken: TOKEN,
      signing: resolvePlaneSigningKey('bundle-backfill-signing-secret-0123456789'),
      secrets: createSecretsCipher('bundle-backfill-secrets-key-000001'),
      teamBundleQuotaBytes: quota,
    })
  }

  async function call(
    app: ReturnType<typeof createApp>,
    method: string,
    path: string,
    body?: unknown
  ): Promise<{ status: number; body: any }> {
    const res = await app.request(path, {
      method,
      headers: json,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  const claimRows = async (teamId: string) =>
    (
      await pool.query(
        'select digest, bytes from plane_team_bundles where team_id=$1 order by digest',
        [teamId]
      )
    ).rows as Array<{ digest: string; bytes: string }>
  const markerCount = async (teamId: string) =>
    Number(
      (
        await pool.query(
          'select count(*)::int as n from plane_team_bundle_backfills where team_id=$1',
          [teamId]
        )
      ).rows[0].n
    )

  async function provision(teamId: string, app: ReturnType<typeof createApp>) {
    expect((await call(app, 'POST', '/api/v1/teams', { teamId, name: teamId })).status).toBe(201)
    expect(
      (
        await call(app, 'POST', `/api/v1/cells/${cell}/workers`, {
          teamId,
          name: worker,
        })
      ).status
    ).toBe(201)
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    const provisionApp = appWith(1024 * 1024 * 1024)
    expect((await call(provisionApp, 'POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    await pool.query(
      `insert into plane_cells (cell_id, cluster_id, capabilities)
       values ($1,$1,$2::jsonb)
       on conflict (cell_id) do update set capabilities=$2::jsonb`,
      [cell, JSON.stringify({ cron: true, assets: true, kv: true, jsonBindings: true })]
    )
  })
  afterAll(async () => {
    await pool.end()
  })

  it('does not repeat the backfill or usage scan inside one deploy-source transaction', async () => {
    const tag = `${suffix}-once`
    const team = `bf-once-${suffix}`
    const bundle = expectedBundle('once-' + tag)
    const quota = bundle.bytes.length * 4
    const queries: string[] = []
    const app = appWith(quota, queries)
    await provision(team, app)
    queries.length = 0
    const path = `${base}/teams/${team}/workers/${worker}/deploy-source`

    const first = await call(app, 'POST', path, sourceBody('once-' + tag))
    expect(first.status, JSON.stringify(first.body)).toBe(201)
    expect(sqlBackfills(queries)).toHaveLength(1)
    expect(sqlClaimChecks(queries)).toHaveLength(1)
    expect(sqlUsageSums(queries)).toHaveLength(1)
    expect(await markerCount(team)).toBe(1)
    expect((await claimRows(team)).map((row) => Number(row.bytes))).toEqual([bundle.bytes.length])

    queries.length = 0
    const again = await call(app, 'POST', path, {
      ...sourceBody('once-' + tag),
      baseVersionId: first.body.data.version.versionId,
    })
    expect([200, 201]).toContain(again.status)
    // The marker skips the legacy scan and an already-claimed digest skips
    // the usage scan; the second claim call reused the pre-claim proof.
    expect(sqlBackfills(queries)).toHaveLength(0)
    expect(sqlClaimChecks(queries)).toHaveLength(1)
    expect(sqlUsageSums(queries)).toHaveLength(0)

    // Direct version admission still runs its own claim, using the durable
    // marker to skip the legacy scan but still charging the new digest.
    const raw = new TextEncoder().encode(`/* direct-${tag} */`)
    const digest = sha256(raw)
    await pool.query('insert into plane_bundle_objects (digest, bytes) values ($1,$2)', [
      digest,
      raw.byteLength,
    ])
    await bundles.put(bundleKeyFor(digest), raw)
    queries.length = 0
    const direct = await call(app, 'POST', `${base}/teams/${team}/workers/${worker}/versions`, {
      versionId: `direct-${tag}`,
      bundleSha256: digest,
      bundleBytes: raw.byteLength,
    })
    expect(direct.status, JSON.stringify(direct.body)).toBe(201)
    expect(sqlBackfills(queries)).toHaveLength(0)
    expect(sqlClaimChecks(queries)).toHaveLength(1)
    expect(sqlUsageSums(queries)).toHaveLength(1)
    expect(await claimRows(team)).toHaveLength(2)
  })

  it('charges legacy versions once on upgrade and keeps the quota enforced', async () => {
    const team = `bf-legacy-${suffix}`
    const legacyA = sha256(`legacy-a-${suffix}`)
    const legacyB = sha256(`legacy-b-${suffix}`)
    const legacyBytes = 10
    const tag = `${suffix}-up`
    const firstBundle = expectedBundle('lead-' + tag)
    const quota = firstBundle.bytes.length + legacyBytes * 2
    const app = appWith(quota)
    await provision(team, app)
    await pool.query(
      `insert into plane_bundle_objects (digest, bytes) values ($1,$2),($3,$2)
       on conflict (digest) do nothing`,
      [legacyA, legacyBytes, legacyB]
    )
    // Two versions share digest A: the backfill charges the digest once.
    await pool.query(
      `insert into plane_versions (version_id, worker_id, bundle_sha256, bindings_fingerprint, row)
       values ($1,$2,$3,'fp-1','{}'::jsonb),
              ($4,$2,$3,'fp-2','{}'::jsonb),
              ($5,$2,$6,'fp-3','{}'::jsonb)`,
      [
        `legacy-v1-${suffix}`,
        `${team}:${worker}`,
        legacyA,
        `legacy-v2-${suffix}`,
        `legacy-v3-${suffix}`,
        legacyB,
      ]
    )
    const path = `${base}/teams/${team}/workers/${worker}/deploy-source`

    const admitted = await call(app, 'POST', path, sourceBody('lead-' + tag))
    expect(admitted.status, JSON.stringify(admitted.body)).toBe(201)
    const claims = await claimRows(team)
    expect(claims).toHaveLength(3)
    const bits = Object.fromEntries(claims.map((row) => [row.digest, Number(row.bytes)] as const))
    expect(bits[legacyA]).toBe(legacyBytes)
    expect(bits[legacyB]).toBe(legacyBytes)
    expect(bits[firstBundle.digest]).toBe(firstBundle.bytes.length)
    expect(Number(claims.reduce((sum, row) => sum + Number(row.bytes), 0))).toBe(quota)
    expect(await markerCount(team)).toBe(1)

    const refused = await call(app, 'POST', path, sourceBody('next-' + tag))
    expect(refused.status).toBe(409)
    expect(refused.body.error.code).toBe('TEAM_BUNDLE_QUOTA_EXCEEDED')

    const redeploy = await call(app, 'POST', path, {
      ...sourceBody('lead-' + tag),
      baseVersionId: admitted.body.data.version.versionId,
    })
    expect([200, 201]).toContain(redeploy.status)
  })

  it('folds in versions created while the quota was disabled when it is re-enabled', async () => {
    const team = `bf-reenable-${suffix}`
    const tag = `${suffix}-re`
    const bundle = expectedBundle('reen-' + tag + '-1')
    const quota = bundle.bytes.length * 3
    const enabled = appWith(quota)
    const disabled = appWith(0)
    await provision(team, enabled)
    const path = `${base}/teams/${team}/workers/${worker}/deploy-source`

    const first = await call(enabled, 'POST', path, sourceBody('reen-' + tag + '-1'))
    expect(first.status, JSON.stringify(first.body)).toBe(201)
    expect(await markerCount(team)).toBe(1)

    const second = await call(disabled, 'POST', path, sourceBody('reen-' + tag + '-2'))
    expect(second.status, JSON.stringify(second.body)).toBe(201)
    // Disabled admission creates no claim and invalidates the marker.
    expect(await claimRows(team)).toHaveLength(1)
    expect(await markerCount(team)).toBe(0)

    const third = await call(enabled, 'POST', path, sourceBody('reen-' + tag + '-3'))
    expect(third.status, JSON.stringify(third.body)).toBe(201)
    // The re-enabled admission backfilled the version from the disabled
    // window and then charged its own version: all three are claimed.
    expect(await claimRows(team)).toHaveLength(3)
    expect(await markerCount(team)).toBe(1)

    const fourth = await call(enabled, 'POST', path, sourceBody('reen-' + tag + '-4'))
    expect(fourth.status).toBe(409)
    expect(fourth.body.error.code).toBe('TEAM_BUNDLE_QUOTA_EXCEEDED')
    expect(await claimRows(team)).toHaveLength(3)
  })

  it('serializes concurrent deployments at the quota boundary', async () => {
    const team = `bf-race-${suffix}`
    const tag = `${suffix}-r`
    const bundle = expectedBundle('race-' + tag + '-1')
    const quota = bundle.bytes.length
    const app = appWith(quota)
    await provision(team, app)
    const path = `${base}/teams/${team}/workers/${worker}/deploy-source`

    const [one, two] = await Promise.all([
      call(app, 'POST', path, sourceBody('race-' + tag + '-1')),
      call(app, 'POST', path, sourceBody('race-' + tag + '-2')),
    ])
    const statuses = [one.status, two.status].sort((a, b) => a - b)
    expect(statuses).toEqual([201, 409])
    const refused = one.status === 409 ? one : two
    expect(refused.body.error.code).toBe('TEAM_BUNDLE_QUOTA_EXCEEDED')
    const claims = await claimRows(team)
    expect(claims).toHaveLength(1)
    expect(Number(claims[0]!.bytes)).toBe(quota)

    const winner = one.status === 201 ? one : two
    const winnerLabel = one.status === 201 ? `race-${tag}-1` : `race-${tag}-2`
    const redeploy = await call(app, 'POST', path, {
      ...sourceBody(winnerLabel),
      baseVersionId: winner.body.data.version.versionId,
    })
    expect([200, 201]).toContain(redeploy.status)
  })
})
