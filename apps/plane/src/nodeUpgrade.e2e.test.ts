/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Remote-node upgrade API, capability reporting and version-skew placement
 * gate against real Postgres. Requires DATABASE_URL; skipped otherwise.
 */
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'node-upgrade-e2e-token'
const TEST_SECRETS_CIPHER = createSecretsCipher('test-secrets-cipher-key-0001')
const PLANE_VERSION = 'v2.2.0'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('remote node upgrade e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = randomUUID().slice(0, 8)
  const cell = `upg-${suffix}`
  const team = `upg-team-${suffix}`
  const base = `/api/v1/cells/${cell}`
  const json = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
  let previousVersion: string | undefined

  beforeAll(async () => {
    previousVersion = process.env.OPENFLARE_VERSION
    process.env.OPENFLARE_VERSION = PLANE_VERSION
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      secrets: TEST_SECRETS_CIPHER,
      signing: resolvePlaneSigningKey('node-upgrade-signing-secret-0123456789'),
    })
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    await pool.query('insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)', [
      cell,
      createHash('sha256').update(TOKEN).digest('hex'),
    ])
    expect(
      (await call('POST', '/api/v1/teams', { teamId: team, name: 'Node upgrade' })).status
    ).toBe(201)
  })

  afterAll(async () => {
    if (previousVersion === undefined) delete process.env.OPENFLARE_VERSION
    else process.env.OPENFLARE_VERSION = previousVersion
    await pool.query('delete from plane_cell_ops where cell_id=$1', [cell])
    await pool.query('delete from plane_publications where cell_id=$1', [cell])
    await pool.query('delete from plane_workers where cluster_id=$1', [cell])
    await pool.query('delete from plane_cells where cell_id=$1', [cell])
    await pool.query('delete from plane_teams where team_id=$1', [team])
    await pool.end()
  })

  async function call(
    method: string,
    path: string,
    body?: unknown,
    requestId?: string
  ): Promise<any> {
    const res = await app.request(path, {
      method,
      headers: requestId ? { ...json, 'Idempotency-Key': requestId } : json,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function setCapabilities(capabilities: Record<string, unknown>): Promise<void> {
    await pool.query('update plane_cells set capabilities=$2::jsonb where cluster_id=$1', [
      cell,
      JSON.stringify({ cron: true, assets: true, ...capabilities }),
    ])
  }

  async function nodeUpgradeRowCounts(): Promise<{ total: number; pending: number }> {
    const { rows } = await pool.query(
      `select count(*)::int as total,
              count(*) filter (where status='PENDING')::int as pending
         from plane_cell_ops
        where cell_id=$1 and kind='NODE_UPGRADE'`,
      [cell]
    )
    return { total: Number(rows[0].total), pending: Number(rows[0].pending) }
  }

  async function clearNodeUpgrades(): Promise<void> {
    await pool.query(`delete from plane_cell_ops where cell_id=$1 and kind='NODE_UPGRADE'`, [cell])
  }

  it('lists version skew and refuses non-node-updater or mismatched-version upgrades', async () => {
    await setCapabilities({ trainVersion: 'v2.0.0' })
    const listed = await call('GET', '/api/v1/cells')
    const listedCell = (listed.body.data.cells as any[]).find((c) => c.cellId === cell)
    expect(listed.body.data.planeVersion).toBe(PLANE_VERSION)
    expect(listedCell.trainVersion).toBe('v2.0.0')
    expect(listedCell.placementGate.allowed).toBe(false)
    expect(listedCell.placementGate.reason).toMatch(/more than one minor version behind/)
    expect(listedCell.placementBlockedReason).toBe(listedCell.placementGate.reason)
    expect(listedCell.canUpgrade).toBe(false)

    const skewed = await call('POST', `${base}/workers`, { teamId: team, name: 'blocked' })
    expect(skewed.status).toBe(409)
    expect(skewed.body.error.code).toBe('OF_CELL_VERSION_SKEW')

    const mismatch = await call('POST', `${base}/upgrade`, { version: 'v2.1.0' })
    expect(mismatch.status).toBe(409)
    expect(mismatch.body.error.code).toBe('OF_CELL_UPGRADE_PLANE_VERSION_MISMATCH')

    const missing = await call('POST', `${base}/upgrade`, { version: PLANE_VERSION })
    expect(missing.status).toBe(409)
    expect(missing.body.error.code).toBe('OF_CELL_CAPABILITY_MISSING')

    // One minor behind is inside the skew window again.
    await setCapabilities({ trainVersion: 'v2.1.0' })
    const allowed = await call('POST', `${base}/workers`, { teamId: team, name: 'allowed' })
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(201)
  })

  it('enforces one pending node upgrade, returns an op id and records the ACK result', async () => {
    await setCapabilities({ nodeUpdater: true, trainVersion: 'v2.1.0' })
    const start = (id: string) => call('POST', `${base}/upgrade`, { version: PLANE_VERSION }, id)
    const started = await start('roll_a')
    expect(started.status).toBe(202)
    const opId = started.body.data.opId as string
    expect(opId).toBeTruthy()
    expect(started.body.data.statusUrl).toBe(`/api/v1/cells/${cell}/ops/${opId}`)

    const pending = await call('GET', `${base}/ops/${opId}`)
    expect(pending.body.data.op.kind).toBe('NODE_UPGRADE')
    expect(pending.body.data.op.status).toBe('PENDING')

    const duplicate = await call('POST', `${base}/upgrade`, { version: PLANE_VERSION })
    expect(duplicate.status).toBe(409)
    expect(duplicate.body.error.code).toBe('OF_CELL_UPGRADE_IN_PROGRESS')

    const pulled = await app.request(
      `/api/internal/clusters/${cell}/of/cell-ops?kind=NODE_UPGRADE&limit=5`,
      { headers: { authorization: `Bearer ${TOKEN}` } }
    )
    const pulledBody = (await pulled.json()) as any
    expect(pulledBody.data.ops).toHaveLength(1)
    expect(pulledBody.data.ops[0].payload).toEqual({ version: PLANE_VERSION })
    const seq = pulledBody.data.ops[0].seq as number

    const ack = await app.request(`/api/internal/clusters/${cell}/of/cell-ops/ack`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({
        acks: [{ seq, status: 'DONE', result: { trainVersion: PLANE_VERSION } }],
      }),
    })
    expect((await ack.json()).data.acked).toBe(1)

    const done = await call('GET', `${base}/ops/${opId}`)
    expect(done.body.data.op.status).toBe('DONE')
    const detail = await call('GET', base)
    expect(detail.body.data.trainVersion).toBe(PLANE_VERSION)
    expect(detail.body.data.lastUpgrade.status).toBe('DONE')
    expect(detail.body.data.lastUpgrade.version).toBe(PLANE_VERSION)
    expect((await start('roll_a')).body.data.opId).toBe(opId)
    const next = await start('roll_b')
    expect(next.status).toBe(202)
    expect(next.body.data.opId).not.toBe(opId)
    expect((await start('roll_b')).body.data.opId).toBe(next.body.data.opId)
  })

  it('reports node updater capabilities and validates trainVersion', async () => {
    const report = await app.request(
      `/api/internal/clusters/${cell}/of/node-updater/capabilities`,
      {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ trainVersion: 'v2.1.0' }),
      }
    )
    expect(report.status).toBe(200)
    const detail = await call('GET', base)
    expect(detail.body.data.capabilities.nodeUpdater).toBe(true)
    expect(detail.body.data.capabilities.cron).toBe(true)
    expect(detail.body.data.trainVersion).toBe('v2.1.0')

    const invalid = await app.request(
      `/api/internal/clusters/${cell}/of/node-updater/capabilities`,
      {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ trainVersion: 'latest' }),
      }
    )
    expect(invalid.status).toBe(400)
  })

  it('preserves the last trusted train and suspends placement through recovery', async () => {
    const report = (body: unknown) =>
      app.request(`/api/internal/clusters/${cell}/of/node-updater/capabilities`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify(body),
      })
    await setCapabilities({ nodeUpdater: true, trainVersion: 'v2.1.0' })
    expect((await report({ trainVersionVerified: false })).status).toBe(200)
    await createPlaneStore(pool).recordCellCapabilities(cell, { cron: true, assets: true })
    const held = (await call('GET', base)).body.data
    expect(held.trainVersion).toBe('v2.1.0')
    expect(held.placementGate.allowed).toBe(false)
    expect(
      (await call('POST', `${base}/workers`, { teamId: team, name: 'recovering' })).status
    ).toBe(409)
    expect((await report({ trainVersion: PLANE_VERSION })).status).toBe(200)
    const recovered = (await call('GET', base)).body.data
    expect(recovered.trainVersion).toBe(PLANE_VERSION)
    expect(recovered.placementGate.allowed).toBe(true)
  })

  it('keeps the node updater capability across a desired-state ACK that omits it', async () => {
    const report = await app.request(
      `/api/internal/clusters/${cell}/of/node-updater/capabilities`,
      { method: 'POST', headers: json, body: JSON.stringify({ trainVersion: 'v2.1.0' }) }
    )
    expect(report.status).toBe(200)
    // The cell controller's ACK replaces its own bits but never mentions the
    // updater's; those must survive it.
    await createPlaneStore(pool).recordCellCapabilities(cell, { cron: false, assets: true })
    const detail = await call('GET', base)
    expect(detail.body.data.capabilities.cron).toBe(false)
    expect(detail.body.data.capabilities.nodeUpdater).toBe(true)
    expect(detail.body.data.trainVersion).toBe('v2.1.0')
  })

  it('refuses fresh upgrades on a LOST cell and creates no work on readmission', async () => {
    await setCapabilities({ nodeUpdater: true, trainVersion: 'v2.1.0' })
    await clearNodeUpgrades()
    expect((await call('PUT', `${base}/status`, { status: 'ACTIVE' })).status).toBe(200)
    const declared = await call('POST', `${base}/declare-lost`, {
      expectLastPollBefore: '1970-01-01T00:00:00.000Z',
      reason: 'node upgrade guard test',
    })
    expect(declared.status, JSON.stringify(declared.body)).toBe(200)

    const rejected = await call(
      'POST',
      `${base}/upgrade`,
      { version: PLANE_VERSION },
      `lost-fresh-${suffix}`
    )
    expect(rejected.status).toBe(409)
    expect(rejected.body.error.code).toBe('OF_CELL_LOST')
    expect(await nodeUpgradeRowCounts()).toEqual({ total: 0, pending: 0 })

    const readmitted = await call('PUT', `${base}/status`, { status: 'ACTIVE' })
    expect(readmitted.status, JSON.stringify(readmitted.body)).toBe(200)
    expect(await nodeUpgradeRowCounts()).toEqual({ total: 0, pending: 0 })
  })

  it('replays a retained Idempotency-Key without enqueueing a duplicate after a lost response or status change', async () => {
    await setCapabilities({ nodeUpdater: true, trainVersion: 'v2.1.0' })
    await clearNodeUpgrades()
    expect((await call('PUT', `${base}/status`, { status: 'ACTIVE' })).status).toBe(200)
    const active = await call('GET', base)
    const activeGeneration = active.body.data.statusGeneration as number
    const key = `replay-key-${suffix}`
    const body = {
      version: PLANE_VERSION,
      ifStatus: { status: 'ACTIVE', generation: activeGeneration },
    }
    const accepted = await call('POST', `${base}/upgrade`, body, key)
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(202)
    const opId = accepted.body.data.opId as string
    expect(await nodeUpgradeRowCounts()).toEqual({ total: 1, pending: 1 })

    // Simulate a lost response: retrying the same key returns the same op and
    // leaves the database row count unchanged.
    const replayed = await call('POST', `${base}/upgrade`, body, key)
    expect(replayed.status).toBe(202)
    expect(replayed.body.data.opId).toBe(opId)
    expect(await nodeUpgradeRowCounts()).toEqual({ total: 1, pending: 1 })

    // Once the cell is lost the retained key still replays the original op,
    // while a fresh key is refused and cannot enqueue more work.
    const declared = await call('POST', `${base}/declare-lost`, {
      expectLastPollBefore: '1970-01-01T00:00:00.000Z',
      reason: 'replay guard test',
    })
    expect(declared.status, JSON.stringify(declared.body)).toBe(200)
    await setCapabilities({ nodeUpdater: false, trainVersion: 'v2.1.0' })
    const replayAfterLoss = await call('POST', `${base}/upgrade`, body, key)
    expect(replayAfterLoss.status).toBe(202)
    expect(replayAfterLoss.body.data.opId).toBe(opId)
    expect(await nodeUpgradeRowCounts()).toEqual({ total: 1, pending: 1 })

    const freshAfterLoss = await call(
      'POST',
      `${base}/upgrade`,
      { version: PLANE_VERSION },
      `fresh-after-loss-${suffix}`
    )
    expect(freshAfterLoss.status).toBe(409)
    expect(freshAfterLoss.body.error.code).toBe('OF_CELL_LOST')
    expect(await nodeUpgradeRowCounts()).toEqual({ total: 1, pending: 1 })

    const readmitted = await call('PUT', `${base}/status`, { status: 'ACTIVE' })
    expect(readmitted.status, JSON.stringify(readmitted.body)).toBe(200)
    expect(await nodeUpgradeRowCounts()).toEqual({ total: 1, pending: 1 })
  })

  it('enforces the ifStatus generation precondition while preserving manual upgrades', async () => {
    await setCapabilities({ nodeUpdater: true, trainVersion: 'v2.1.0' })
    await clearNodeUpgrades()
    const restored = await call('PUT', `${base}/status`, { status: 'ACTIVE' })
    expect(restored.status).toBe(200)
    const active = await call('GET', base)
    const activeGeneration = active.body.data.statusGeneration as number

    const drained = await call('PUT', `${base}/status`, { status: 'DRAINING' })
    expect(drained.status).toBe(200)
    const firstDrainGeneration = drained.body.data.statusGeneration as number
    expect(firstDrainGeneration).toBeGreaterThan(activeGeneration)

    const staleStatus = await call(
      'POST',
      `${base}/upgrade`,
      {
        version: PLANE_VERSION,
        ifStatus: { status: 'ACTIVE', generation: activeGeneration },
      },
      `stale-status-${suffix}`
    )
    expect(staleStatus.status).toBe(409)
    expect(staleStatus.body.error.code).toBe('OF_CELL_STATUS_CHANGED')
    expect(await nodeUpgradeRowCounts()).toEqual({ total: 0, pending: 0 })

    const staleGeneration = await call(
      'POST',
      `${base}/upgrade`,
      {
        version: PLANE_VERSION,
        ifStatus: { status: 'DRAINING', generation: activeGeneration },
      },
      `stale-generation-${suffix}`
    )
    expect(staleGeneration.status).toBe(409)
    expect(staleGeneration.body.error.code).toBe('OF_CELL_STATUS_CHANGED')
    expect(await nodeUpgradeRowCounts()).toEqual({ total: 0, pending: 0 })

    const manual = await call(
      'POST',
      `${base}/upgrade`,
      { version: PLANE_VERSION },
      `manual-draining-${suffix}`
    )
    expect(manual.status, JSON.stringify(manual.body)).toBe(202)
    expect(await nodeUpgradeRowCounts()).toEqual({ total: 1, pending: 1 })
    await clearNodeUpgrades()

    expect((await call('PUT', `${base}/status`, { status: 'ACTIVE' })).status).toBe(200)
    const drainedAgain = await call('PUT', `${base}/status`, { status: 'DRAINING' })
    expect(drainedAgain.status).toBe(200)
    const secondDrainGeneration = drainedAgain.body.data.statusGeneration as number
    expect(secondDrainGeneration).toBeGreaterThan(firstDrainGeneration)

    // Returning to the same status string with a newer generation still
    // rejects the old DRAINING generation.
    const staleCycle = await call(
      'POST',
      `${base}/upgrade`,
      {
        version: PLANE_VERSION,
        ifStatus: { status: 'DRAINING', generation: firstDrainGeneration },
      },
      `stale-drain-cycle-${suffix}`
    )
    expect(staleCycle.status).toBe(409)
    expect(staleCycle.body.error.code).toBe('OF_CELL_STATUS_CHANGED')
    expect(await nodeUpgradeRowCounts()).toEqual({ total: 0, pending: 0 })

    const guarded = await call(
      'POST',
      `${base}/upgrade`,
      {
        version: PLANE_VERSION,
        ifStatus: { status: 'DRAINING', generation: secondDrainGeneration },
      },
      `guarded-draining-${suffix}`
    )
    expect(guarded.status, JSON.stringify(guarded.body)).toBe(202)
    expect(await nodeUpgradeRowCounts()).toEqual({ total: 1, pending: 1 })
  })
})
