/**
 * Manual cron trigger ("Run now") API e2e. The endpoint validates the
 * selector against the worker's active version and enqueues a `CRON_RUN`
 * cell op; the wire shape the cell pulls, the expiry default, the ack
 * round-trip and the member-role authorization are all part of the op
 * contract the future cell-side executor consumes.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { CRON_RUN_DEFAULT_TTL_S } from './admin/cronRun.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'cronrun-e2e-token'

maybe('cron run (manual trigger) API e2e', () => {
  const suffix = Math.random().toString(16).slice(2, 10)
  const cell = `cronrun-cell-${suffix}`
  const team = `cronrun-team-${suffix}`
  const base = `/api/v1/cells/${cell}`
  const json = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
  let pool: Pool
  let app: ReturnType<typeof createApp>

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: { put: async () => ({ key: 'x', sha256: 'x' }), get: async () => null } as never,
      adminToken: TOKEN,
      secrets: createSecretsCipher('test-secrets-cipher-key-0001'),
      signing: resolvePlaneSigningKey('e2e-signing-secret-0123456789abcdef'),
    })
    // The cell has acked with its inventory: null capabilities fail closed
    // (#911), so a cron-carrying deploy needs the reported `cron` bit.
    await pool.query(
      `insert into plane_cells (cell_id, cluster_id, capabilities) values ($1,$1,$2)
         on conflict (cell_id) do nothing`,
      [cell, { cron: true, assets: true }]
    )
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
         on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cell, createHash('sha256').update(TOKEN).digest('hex')]
    )
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'CronRun' })).status).toBe(
      201
    )
  })
  afterAll(async () => {
    await pool.end()
  })

  async function call(method: string, path: string, body?: unknown, headers = json) {
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function createWorker(name: string) {
    const res = await call('POST', `${base}/workers`, { teamId: team, name })
    expect(res.status).toBe(201)
  }
  async function deploy(name: string, crons: { scheduleId: string; expression: string }[] = []) {
    const res = await call('POST', `${workerPath(name)}/deploy-source`, {
      modules: [
        {
          name: 'main.js',
          type: 'esModule',
          text: 'export default{fetch(){return new Response("ok")}}',
        },
      ],
      crons,
    })
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300)
    return res
  }
  const workerPath = (name: string) => `${base}/teams/${team}/workers/${name}`

  it('validates the selector shape before touching worker state', async () => {
    await createWorker('val-w')
    await deploy('val-w', [{ scheduleId: 'five', expression: '*/5 * * * *' }])
    const path = `${workerPath('val-w')}/cron/run`
    // neither selector, both selectors, stray keys, malformed values
    expect((await call('POST', path, {})).status).toBe(400)
    expect((await call('POST', path, { scheduleId: 'five', expression: '* * * * *' })).status).toBe(
      400
    )
    expect((await call('POST', path, { scheduleId: 'five', stray: 1 })).status).toBe(400)
    expect((await call('POST', path, { expression: 'not a cron' })).status).toBe(400)
    expect((await call('POST', path, { expression: '* * * *' })).status).toBe(400)
    expect((await call('POST', path, { scheduleId: 'bad id!' })).status).toBe(400)
    expect((await call('POST', path, { expression: '* * * * *', expiresAt: -1 })).status).toBe(400)
    // unknown worker / unknown schedule / missing active version
    expect(
      (await call('POST', `${workerPath('missing')}/cron/run`, { scheduleId: 'five' })).status
    ).toBe(404)
    expect((await call('POST', path, { scheduleId: 'never-configured' })).status).toBe(404)
    await createWorker('undeployed-w')
    expect(
      (await call('POST', `${workerPath('undeployed-w')}/cron/run`, { scheduleId: 'five' })).status
    ).toBe(409)
    expect(
      (await call('POST', `${workerPath('undeployed-w')}/cron/run`, { expression: '* * * * *' }))
        .status
    ).toBe(409)
  })

  it('enqueues a CRON_RUN op for a configured schedule with the run-now expiry default', async () => {
    await createWorker('sched-w')
    await deploy('sched-w', [
      { scheduleId: 'five', expression: '*/5 * * * *' },
      { scheduleId: 'hourly', expression: '0 * * * *' },
    ])
    const before = Math.floor(Date.now() / 1000)
    const res = await call('POST', `${workerPath('sched-w')}/cron/run`, { scheduleId: 'five' })
    expect(res.status, JSON.stringify(res.body)).toBe(202)
    expect(res.body.data.channel).toBe('cell')
    const opId = res.body.data.opId as string
    const {
      rows: [op],
    } = await pool.query('select * from plane_cell_ops where id=$1', [opId])
    expect(op.kind).toBe('CRON_RUN')
    expect(op.worker_id).toBe(`${team}:sched-w`)
    expect(op.resource_key).toBe('five')
    // the payload carries only the selector — identity is resolved
    // cell-side from the signed desired, never from the op
    expect(op.payload).toEqual({ scheduleId: 'five' })
    const expiry = Math.floor(new Date(op.expires_at as string).getTime() / 1000)
    expect(expiry - before).toBeGreaterThan(CRON_RUN_DEFAULT_TTL_S - 30)
    expect(expiry - before).toBeLessThan(CRON_RUN_DEFAULT_TTL_S + 30)
  })

  it('enqueues an adhoc expression run and honors a caller expiry override', async () => {
    await createWorker('adhoc-w')
    await deploy('adhoc-w') // no configured triggers — test-scheduled still valid
    const override = Math.floor(Date.now() / 1000) + 3600
    const res = await call('POST', `${workerPath('adhoc-w')}/cron/run`, {
      expression: '15 3 * * MON-FRI',
      expiresAt: override,
    })
    expect(res.status).toBe(202)
    const {
      rows: [op],
    } = await pool.query('select * from plane_cell_ops where id=$1', [res.body.data.opId])
    expect(op.kind).toBe('CRON_RUN')
    expect(op.resource_key).toBe('')
    expect(op.payload).toEqual({ expression: '15 3 * * MON-FRI' })
    expect(Math.floor(new Date(op.expires_at as string).getTime() / 1000)).toBe(override)
  })

  it('serves the op on the internal cell channel and completes the ack round-trip', async () => {
    await createWorker('wire-w')
    await deploy('wire-w', [{ scheduleId: 'five', expression: '*/5 * * * *' }])
    const res = await call('POST', `${workerPath('wire-w')}/cron/run`, { scheduleId: 'five' })
    expect(res.status).toBe(202)
    const opId = res.body.data.opId as string

    const pull = await app.request(`/api/internal/clusters/${cell}/of/cell-ops`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    expect(pull.status).toBe(200)
    const ops = ((await pull.json()) as never as { data: { ops: Record<string, unknown>[] } }).data
      .ops
    const wire = ops.find((op) => op.id === opId)
    expect(wire).toMatchObject({
      kind: 'CRON_RUN',
      workerId: `${team}:wire-w`,
      resourceKey: 'five',
      payload: { scheduleId: 'five' },
    })
    expect(typeof wire!.expiresAt).toBe('number')

    // the cell reports the terminal outcome; the unified op lookup surfaces it
    const ack = await app.request(`/api/internal/clusters/${cell}/of/cell-ops/ack`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        acks: [
          {
            seq: wire!.seq,
            status: 'DONE',
            result: {
              delivered: true,
              outcome: 'ok',
              cron: '*/5 * * * *',
              scheduledTime: '2026-12-05T10:23:41.000Z',
            },
          },
        ],
      }),
    })
    expect(ack.status).toBe(200)
    const lookup = await call('GET', `${base}/ops/${opId}`)
    expect(lookup.status).toBe(200)
    expect(lookup.body.data.op.status).toBe('DONE')
    expect(lookup.body.data.op.result).toMatchObject({ outcome: 'ok' })
  })

  it('accepts CRON_RUN on the generic cell-ops endpoint but still rejects caller-injected scope', async () => {
    await createWorker('generic-w')
    await deploy('generic-w', [{ scheduleId: 'five', expression: '*/5 * * * *' }])
    const ok = await call('POST', `${base}/cell-ops`, {
      kind: 'CRON_RUN',
      workerId: `${team}:generic-w`,
      resourceKey: 'five',
      payload: { scheduleId: 'five' },
    })
    expect(ok.status, JSON.stringify(ok.body)).toBe(201)
    const {
      rows: [op],
    } = await pool.query(
      'select team_id, submitter_kind, submitter_id, submitter_label from plane_cell_ops where id=$1',
      [ok.body.data.opId]
    )
    expect(op).toEqual({
      team_id: team,
      submitter_kind: 'admin',
      submitter_id: 'master',
      submitter_label: null,
    })
    const scoped = await call('POST', `${base}/cell-ops`, {
      kind: 'CRON_RUN',
      workerId: `${team}:generic-w`,
      payload: { scheduleId: 'five', tenantId: 'other-tenant' },
    })
    expect(scoped.status).toBe(400)
    // unknown kinds still fail at the boundary instead of sitting PENDING forever
    const unknown = await call('POST', `${base}/cell-ops`, {
      kind: 'CRON_RUNN',
      workerId: `${team}:generic-w`,
      payload: {},
    })
    expect(unknown.status).toBe(400)
  })

  it('authorizes team members by role: deployer may trigger, viewer may not', async () => {
    await createWorker('member-w')
    await deploy('member-w', [{ scheduleId: 'five', expression: '*/5 * * * *' }])
    const path = `${workerPath('member-w')}/cron/run`
    const mk = async (login: string, role: string) => {
      const res = await call('POST', '/api/v1/members', { login, teamId: team, role })
      expect(res.status, JSON.stringify(res.body)).toBe(201)
      return {
        authorization: `Bearer ${res.body.data.credential}`,
        'content-type': 'application/json',
      }
    }
    const deployer = await mk(`dep${suffix.slice(0, 6)}`, 'deployer')
    const viewer = await mk(`view${suffix.slice(0, 6)}`, 'viewer')
    expect((await call('POST', path, { scheduleId: 'five' }, deployer)).status).toBe(202)
    const denied = await call('POST', path, { scheduleId: 'five' }, viewer)
    expect(denied.status).toBe(403)
  })
})
