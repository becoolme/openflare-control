/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Metric alert state in Postgres and the alert list route: admin sees every
 * alert, a team member only their own team's, host/cell alerts are admin-only.
 */
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { Hono } from 'hono'
import { registerMetricsRoutes } from './admin/metrics.js'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { pgAlertStateStore, type AlertEvent } from './metrics/alerts.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'metric-alerts-e2e-token'

maybe('metric alerts e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const tag = suffix.replace(/-/g, '').slice(-12)
  const teamA = `alert-a-${suffix}`
  const teamB = `alert-b-${suffix}`

  async function call(path: string, auth = `Bearer ${TOKEN}`, method = 'GET', body?: unknown) {
    const res = await app.request(path, {
      method,
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? (JSON.parse(text) as any) : null }
  }

  const event = (over: Partial<AlertEvent>): AlertEvent => ({
    rule: 'container_mem',
    subject: `container:${teamA}:ctr:i1`,
    teamId: teamA,
    state: 'firing',
    startedAt: Date.UTC(2026, 5, 1, 12, 0, 0, 123),
    detail: { instance: 'i1', nested: { n: 1 } },
    ...over,
  })

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    await pool.query('delete from plane_metric_alerts')
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: {
        put: async () => ({ key: 'x', sha256: 'f'.repeat(64) }),
        get: async () => null,
      },
      adminToken: TOKEN,
      secrets: createSecretsCipher('test-secrets-cipher-key-0001'),
    })
    for (const t of [teamA, teamB]) {
      expect((await call('/api/v1/teams', undefined, 'POST', { teamId: t, name: t })).status).toBe(
        201
      )
    }
  })
  afterAll(async () => {
    await pool.query('delete from plane_metric_alerts')
    await pool.end()
  })

  it('round-trips an alert through pgAlertStateStore unchanged', async () => {
    const state = pgAlertStateStore(pool)
    const firing = event({})
    await state.save(firing)
    const loaded = await state.load()
    expect([...loaded.values()]).toEqual([firing])

    const resolved = event({ state: 'resolved' })
    await state.save(resolved)
    expect([...(await state.load()).values()]).toEqual([resolved])
    const [row] = (
      await pool.query('select resolved_at, last_notified_at from plane_metric_alerts')
    ).rows
    expect(row.resolved_at).not.toBeNull()
    expect(row.last_notified_at).not.toBeNull()
    await pool.query('delete from plane_metric_alerts')
  })

  it('prunes only resolved alerts older than the cutoff', async () => {
    const state = pgAlertStateStore(pool)
    await state.save(event({ subject: 'old-resolved', state: 'resolved' }))
    await state.save(event({ subject: 'new-resolved', state: 'resolved' }))
    await state.save(event({ subject: 'old-firing' }))
    await pool.query(
      `update plane_metric_alerts set resolved_at = now() - interval '40 days'
        where subject = 'old-resolved'`
    )
    await state.prune!(Date.now() - 30 * 86_400_000)
    const left = (await pool.query('select subject from plane_metric_alerts')).rows
    expect(left.map((r) => r.subject).sort()).toEqual(['new-resolved', 'old-firing'])
    await pool.query('delete from plane_metric_alerts')
  })

  it('refuses a caller that is neither the admin token nor a member', async () => {
    // Mounted without the /api/v1 auth middleware: the route itself must not
    // fall through to the unfiltered list for an unknown credential.
    const bare = new Hono()
    // Stand-in for the middleware's master verdict, which the route reads.
    bare.use('*', async (c, next) => {
      if (c.req.header('authorization') === `Bearer ${TOKEN}`) c.set('masterPrincipal', true)
      await next()
    })
    registerMetricsRoutes(bare, { pool, adminToken: TOKEN, metrics: testMetricsStore() } as any)
    bare.onError((err: any, c) => c.json({ error: err.message }, err.status ?? 500))
    const res = await bare.request('/api/v1/metrics/alerts', {
      headers: { authorization: 'Bearer ofw_' + '0'.repeat(64) },
    })
    expect(res.status).toBe(403)
    const ok = await bare.request('/api/v1/metrics/alerts', {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    expect(ok.status).toBe(200)
  })

  it('scopes the alert list by credential', async () => {
    const state = pgAlertStateStore(pool)
    await state.save(event({}))
    await state.save(
      event({ subject: `container:${teamB}:ctr:i1`, teamId: teamB, detail: { instance: 'i1' } })
    )
    await state.save(
      event({ subject: `container:${teamA}:old:i1`, state: 'resolved', detail: { instance: 'i1' } })
    )
    await state.save(event({ rule: 'disk_full', subject: 'host:n1:/', teamId: null, detail: {} }))

    const admin = await call('/api/v1/metrics/alerts')
    expect(admin.status).toBe(200)
    expect(admin.body.data.alerts.map((a: any) => a.subject).sort()).toEqual(
      [`container:${teamA}:ctr:i1`, `container:${teamB}:ctr:i1`, 'host:n1:/'].sort()
    )
    const all = await call('/api/v1/metrics/alerts?state=all')
    expect(all.body.data.alerts).toHaveLength(4)

    const created = await call('/api/v1/members', undefined, 'POST', {
      login: `al${tag}`,
      teamId: teamA,
      role: 'viewer',
    })
    expect(created.status).toBe(201)
    const member = `Bearer ${created.body.data.credential}`
    const mine = await call('/api/v1/metrics/alerts', member)
    expect(mine.status).toBe(200)
    expect(mine.body.data.alerts.map((a: any) => a.subject)).toEqual([`container:${teamA}:ctr:i1`])
    const mineAll = await call('/api/v1/metrics/alerts?state=all', member)
    expect(mineAll.body.data.alerts.map((a: any) => a.teamId)).toEqual([teamA, teamA])

    expect((await call('/api/v1/metrics/alerts?state=nope')).status).toBe(400)
    expect((await call('/api/v1/metrics/alerts', 'Bearer wrong')).status).toBe(401)

    const key = await call('/api/v1/api-keys', undefined, 'POST', {
      label: `al-${suffix}`,
      scopes: ['workers:read'],
    })
    expect((await call('/api/v1/metrics/alerts', `Bearer ${key.body.data.key.token}`)).status).toBe(
      403
    )
  })
})
