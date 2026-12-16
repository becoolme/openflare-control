/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Standalone container metrics route: instances are summed by default, one
 * instance on request, team credentials are scoped, and deleting the
 * container drops its series.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import type { Point } from './metrics/types.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'container-metrics-e2e-token'
const DIGEST = 'sha256:' + 'a'.repeat(64)
const MIN = 60_000

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('container metrics e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const metrics = testMetricsStore()
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const tag = suffix.replace(/-/g, '').slice(-12)
  const cell = `cm-${suffix}`
  const team = `cm-team-${suffix}`
  const otherTeam = `cm-other-${suffix}`
  const base = `/api/v1/cells/${cell}/teams/${team}/containers`
  const slot = Math.floor(Date.now() / MIN) * MIN - 3 * MIN
  let containerId = ''

  async function call(method: string, path: string, body?: unknown, auth = `Bearer ${TOKEN}`) {
    const res = await app.request(path, {
      method,
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? (JSON.parse(text) as any) : null }
  }

  const window = () => `from=${slot - 2 * MIN}&to=${slot + 3 * MIN}`
  const seriesOf = (res: any, metric: string) =>
    res.body.data.series.find((s: any) => s.metric === metric)
  const at = (res: any, metric: string, t = slot) =>
    seriesOf(res, metric)?.points.find((p: any) => p.t === t)?.v

  function writeInstance(instance: string, scale: number, inCell = cell) {
    const labels = { container_id: containerId, team_id: team, instance, cell: inCell }
    const pts: Point[] = [
      ['cpu_seconds', 'counter', 6 * scale],
      ['net_rx_bytes', 'counter', 100 * scale],
      ['net_tx_bytes', 'counter', 200 * scale],
      ['blk_read_bytes', 'counter', 10 * scale],
      ['blk_write_bytes', 'counter', 20 * scale],
      ['memory_bytes', 'gauge', 1000 * scale],
      ['memory_max_bytes', 'gauge', 4000 * scale],
    ].map(([metric, kind, value]) => ({
      metric: metric as string,
      kind: kind as 'gauge' | 'counter',
      labels,
      ts: slot,
      value: value as number,
    }))
    metrics.write('container', pts)
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics,
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      secrets: createSecretsCipher('test-secrets-cipher-key-0001'),
      signing: resolvePlaneSigningKey('cmetrics-signing-secret-0123456789abcdef'),
      defaultWorkerDomain: 'apps.example.test',
      resolveImageDigest: async (image) => `${image.replace(/:[^:/]+$/, '')}@${DIGEST}`,
    })
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict do nothing',
      [cell]
    )
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
         on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cell, createHash('sha256').update(TOKEN).digest('hex')]
    )
    await pool.query(
      `update plane_cells set capabilities='{"standaloneContainers":true}'::jsonb where cell_id=$1`,
      [cell]
    )
    for (const t of [team, otherTeam])
      expect((await call('POST', '/api/v1/teams', { teamId: t, name: t })).status).toBe(201)
    const created = await call('POST', base, {
      name: 'api',
      image: 'ghcr.io/acme/api:1.2.3',
      ports: [{ name: 'http', containerPort: 8080 }],
      instance: 'basic',
    })
    expect(created.status).toBe(201)
    containerId = created.body.data.container.containerId
    expect(containerId).toBeTruthy()
    writeInstance('i1', 1)
    writeInstance('i2', 2)
    // A stale copy left on another cell mid-move must not be summed in.
    writeInstance('i1', 100, `${cell}-old`)
    writeInstance('i3', 100, `${cell}-old`)
  })
  afterAll(async () => {
    await pool.end()
  })

  it('sums instances and lists them', async () => {
    const res = await call('GET', `${base}/api/metrics?${window()}&step=60000`)
    expect(res.status).toBe(200)
    expect(res.body.data.instances).toEqual(['i1', 'i2'])
    expect(at(res, 'cpu_cores')).toBeCloseTo(18 / 60)
    expect(at(res, 'memory_bytes')).toBe(3000)
    expect(at(res, 'memory_max_bytes')).toBe(12000)
    expect(at(res, 'net_rx_bytes')).toBe(300)
    expect(at(res, 'net_tx_bytes')).toBe(600)
    expect(at(res, 'blk_read_bytes')).toBe(30)
    expect(at(res, 'blk_write_bytes')).toBe(60)
    expect(at(res, 'cpu_cores', slot - MIN)).toBeNull()
  })

  it('divides cpu by the step the store used, not the one requested', async () => {
    // a 5-minute request over a short window still reads the raw tier (1m)
    const res = await call('GET', `${base}/api/metrics?${window()}&step=1000`)
    expect(res.status).toBe(200)
    expect(at(res, 'cpu_cores')).toBeCloseTo(18 / 60)
  })

  it('filters to one instance', async () => {
    const res = await call('GET', `${base}/api/metrics?${window()}&instance=i2`)
    expect(res.status).toBe(200)
    expect(at(res, 'cpu_cores')).toBeCloseTo(12 / 60)
    expect(at(res, 'memory_bytes')).toBe(2000)
    expect(res.body.data.instances).toEqual(['i2'])
  })

  it('validates the window', async () => {
    expect((await call('GET', `${base}/api/metrics?from=5&to=5`)).status).toBe(400)
    expect((await call('GET', `${base}/api/metrics?from=0&to=${400 * 86_400_000}`)).status).toBe(
      400
    )
    expect((await call('GET', `${base}/api/metrics?step=abc`)).status).toBe(400)
  })

  it('returns 404 for an unknown container', async () => {
    expect((await call('GET', `${base}/nope/metrics`)).status).toBe(404)
  })

  it('scopes team credentials', async () => {
    const member = async (login: string, teamId: string) => {
      const res = await call('POST', '/api/v1/members', { login, teamId, role: 'viewer' })
      expect(res.status).toBe(201)
      return `Bearer ${res.body.data.credential}`
    }
    const own = await member(`cmo${tag}`, team)
    const foreign = await member(`cmf${tag}`, otherTeam)
    expect((await call('GET', `${base}/api/metrics?${window()}`, undefined, own)).status).toBe(200)
    expect([403, 404]).toContain(
      (await call('GET', `${base}/api/metrics?${window()}`, undefined, foreign)).status
    )
  })

  it('drops the series when the container is deleted', async () => {
    expect((await call('DELETE', `${base}/api`)).status).toBe(200)
    expect(
      metrics.query('container', {
        metric: 'cpu_seconds',
        match: { container_id: containerId },
        from: slot - 2 * MIN,
        to: slot + 3 * MIN,
      })
    ).toEqual([])
  })

  it('still deletes the container when the metrics delete fails', async () => {
    const created = await call('POST', base, {
      name: 'flaky',
      image: 'ghcr.io/acme/api:1.2.3',
      ports: [{ name: 'http', containerPort: 8080 }],
      instance: 'basic',
    })
    expect(created.status).toBe(201)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const original = metrics.deleteSeries.bind(metrics)
    metrics.deleteSeries = () => {
      throw new Error('disk full')
    }
    try {
      expect((await call('DELETE', `${base}/flaky`)).status).toBe(200)
    } finally {
      metrics.deleteSeries = original
    }
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
    expect((await call('GET', `${base}/flaky`)).status).toBe(404)
  })
})
