/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Explicit LOST cell declaration: freshness fencing, empty replacement
 * publication, placement refusal and the operator-controlled return to ACTIVE.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore, SnapshotSigningContext } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { secretContexts } from './secretContexts.js'
import { testMetricsStore } from './metrics/testing.js'
import { MemoryContainerUploadStore } from './containerUploadStore.js'
import { databaseNow } from './testing/databaseNow.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'cells-lost-e2e-token'
const DIGEST = `sha256:${'e'.repeat(64)}`
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('lost cells e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let signing: SnapshotSigningContext
  let secretsCipher: ReturnType<typeof createSecretsCipher>
  const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`
  const cell = `lost-cell-${suffix}`
  const team = `lost-team-${suffix}`
  const containerName = `lostapp${suffix}`

  async function call(method: string, path: string, body?: unknown) {
    const res = await app.request(path, {
      method,
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? (JSON.parse(text) as any) : null }
  }

  async function latestPublication(cellId: string) {
    const { rows } = await pool.query(
      `select revision, cause, envelope from plane_publications
        where cell_id=$1 order by revision desc limit 1`,
      [cellId]
    )
    expect(rows).toHaveLength(1)
    return rows[0] as any
  }

  function containerEntries(publication: any, containerId: string) {
    return (publication.envelope.payload.tenants ?? []).flatMap((tenant: any) =>
      (tenant.standaloneContainers ?? []).filter((row: any) => row.containerId === containerId)
    )
  }

  async function cellRenderInputs() {
    const res = await app.request(`/api/internal/clusters/${cell}/of/render-inputs`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    expect(res.status).toBe(200)
    return (await res.json()) as any
  }

  function cellGet(path: string) {
    return app.request(path, { headers: { authorization: `Bearer ${TOKEN}` } })
  }

  function internalTenantDataPaths() {
    return [
      `/api/internal/clusters/${cell}/of/r2-mounts/missing-mount?team=${team}`,
      `/api/internal/clusters/${cell}/of/bundles/${'a'.repeat(64)}`,
    ]
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    const store = createPlaneStore(pool)
    signing = resolvePlaneSigningKey('cells-lost-signing-secret-0000000001')
    secretsCipher = createSecretsCipher('cells-lost-secrets-key-000000000001')
    app = createApp({
      store,
      pool,
      adminToken: TOKEN,
      signing,
      secrets: secretsCipher,
      bundleStore: new NoBundles(),
      metrics: testMetricsStore(),
      containerUploadStore: new MemoryContainerUploadStore(),
      defaultWorkerDomain: 'apps.example.test',
      resolveImageDigest: async (image) =>
        image.includes('@') ? image : `${image.replace(/:[^:/]+$/, '')}@${DIGEST}`,
    })
    await pool.query(
      `insert into plane_cells (cell_id, cluster_id, capabilities)
       values ($1,$1,$2::jsonb)`,
      [
        cell,
        JSON.stringify({
          standaloneContainers: true,
          containerStoppedState: true,
          containerVolumeBackup: true,
        }),
      ]
    )
    await pool.query(`insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)`, [
      cell,
      sha256(TOKEN),
    ])
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: team })).status).toBe(201)
  }, 60_000)

  afterAll(async () => {
    await pool.end()
  })

  it('refuses the declaration while the cell authenticated after the freshness fence', async () => {
    const pollAt = '2026-02-03T04:05:06.000Z'
    await pool.query('update plane_cells set last_poll_at=$2 where cluster_id=$1', [cell, pollAt])
    const refused = await call('POST', `/api/v1/cells/${cell}/declare-lost`, {
      expectLastPollBefore: '2026-02-03T04:05:05.999Z',
      reason: 'maybe partitioned',
    })
    expect(refused.status, JSON.stringify(refused.body)).toBe(409)
    expect(refused.body.error.code).toBe('OF_CELL_LOST_FRESHNESS_MISMATCH')
    const row = await pool.query('select status from plane_cells where cluster_id=$1', [cell])
    expect(row.rows[0].status).toBe('ACTIVE')
  })

  it('refuses a freshness fence later than the control plane clock', async () => {
    const refused = await call('POST', `/api/v1/cells/${cell}/declare-lost`, {
      expectLastPollBefore: new Date(Date.now() + 10 * 60_000).toISOString(),
      reason: 'fence from the future',
    })
    expect(refused.status, JSON.stringify(refused.body)).toBe(400)
    expect(refused.body.error.code).toBe('OF_CELL_LOST_FENCE_IN_FUTURE')
    const row = await pool.query(
      'select status, lost_reason from plane_cells where cluster_id=$1',
      [cell]
    )
    expect(row.rows[0]).toMatchObject({ status: 'ACTIVE', lost_reason: null })
  })

  it('publishes an empty replacement, refuses new placements and clears loss on ACTIVE', async () => {
    const created = await call('POST', `/api/v1/cells/${cell}/teams/${team}/containers`, {
      name: containerName,
      image: 'ghcr.io/acme/api:1.2.3',
      ports: [{ name: 'http', containerPort: 8080 }],
      instance: 'basic',
      volumes: [{ name: 'data', mountPath: '/data', sizeGb: 1 }],
    })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const containerId = created.body.data.container.containerId as string
    await pool.query(
      'insert into plane_container_secrets (container_id, key, value) values ($1,$2,$3)',
      [
        containerId,
        'API_KEY',
        secretsCipher.encrypt(
          'lost-cell-secret-value',
          secretContexts.containerSecret(containerId, 'API_KEY')
        ),
      ]
    )
    // Baseline: the cell credential passes auth on the tenant-data routes
    // (an unknown mount or digest is a plain 404, not a credential refusal).
    for (const path of internalTenantDataPaths()) {
      const res = await cellGet(path)
      expect(res.status, path).toBe(404)
    }
    const beforeInputs = await cellRenderInputs()
    expect(beforeInputs.tenants[team].secrets[`ctrsec:${containerId}:API_KEY`]).toBe(
      'lost-cell-secret-value'
    )

    // PostgreSQL stores timestamptz at microsecond precision while the cells
    // API exposes the millisecond precision of a JS Date. The exact value read
    // back must therefore be usable as an equality fence, not refused as if
    // the hidden sub-millisecond digits were a newer poll.
    await pool.query('update plane_cells set last_poll_at=$2 where cluster_id=$1', [
      cell,
      '2026-02-03T04:05:06.123456Z',
    ])
    const observedBeforeLoss = await call('GET', `/api/v1/cells/${cell}`)
    expect(observedBeforeLoss.status).toBe(200)
    const exactObservedFence = observedBeforeLoss.body.data.lastPollAt as string
    expect(exactObservedFence).toBe('2026-02-03T04:05:06.123Z')

    const invalid = await call('POST', `/api/v1/cells/${cell}/declare-lost`, {
      expectLastPollBefore: exactObservedFence,
      reason: 'cell destroyed',
      unexpected: true,
    })
    expect(invalid.status).toBe(400)

    const declared = await call('POST', `/api/v1/cells/${cell}/declare-lost`, {
      expectLastPollBefore: exactObservedFence,
      reason: 'cell destroyed by host loss',
    })
    expect(declared.status, JSON.stringify(declared.body)).toBe(200)
    expect(declared.body.data).toMatchObject({
      cellId: cell,
      status: 'LOST',
      lostReason: 'cell destroyed by host loss',
      lostDeclaredBy: 'admin:master',
    })
    expect(declared.body.data.publicationRevision).toEqual(expect.any(Number))
    const firstGeneration = await pool.query(
      'select lost_generation from plane_cells where cluster_id=$1',
      [cell]
    )
    expect(Number(firstGeneration.rows[0].lost_generation)).toBe(1)

    const lossPublication = await latestPublication(cell)
    expect(Number(lossPublication.revision)).toBe(declared.body.data.publicationRevision)
    expect(lossPublication.cause).toBe('CELL_DECLARE_LOST')
    expect(containerEntries(lossPublication, containerId)).toEqual([])
    expect(lossPublication.envelope.payload.tenants ?? []).toEqual([])
    const lostInputs = await cellRenderInputs()
    expect(lostInputs.tenants).toEqual({})

    // The LOST cell's credential still converges on the empty projection...
    const lostDesired = await cellGet(`/api/internal/clusters/${cell}/of/desired`)
    expect(lostDesired.status).toBe(200)
    const lostEnvelope = (await lostDesired.json()) as any
    expect(Number(lostEnvelope.revision)).toBe(declared.body.data.publicationRevision)
    // The poll is still stamped, so a later declaration needs a fresh fence.
    const stamped = await pool.query('select last_poll_at from plane_cells where cluster_id=$1', [
      cell,
    ])
    expect(stamped.rows[0].last_poll_at.getTime()).toBeGreaterThan(Date.parse(exactObservedFence))
    const lostAck = await app.request(`/api/internal/clusters/${cell}/of/desired/ack`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    // Past auth: an empty ack is rejected as a payload, not as a lost cell.
    expect(lostAck.status).toBe(400)
    // ...but no longer reaches tenant secrets or data.
    for (const path of internalTenantDataPaths()) {
      const res = await cellGet(path)
      expect(res.status, path).toBe(403)
      expect(((await res.json()) as any).error.code, path).toBe('OF_CELL_LOST')
    }

    for (const path of ['/api/v1/cells', `/api/v1/cells/${cell}`]) {
      const read = await call('GET', path)
      expect(read.status).toBe(200)
      const row = path.endsWith('/cells')
        ? read.body.data.cells.find((entry: any) => entry.cellId === cell)
        : read.body.data
      expect(row).toMatchObject({
        status: 'LOST',
        lostReason: 'cell destroyed by host loss',
        lostDeclaredBy: 'admin:master',
      })
      expect(row.lostDeclaredAt).toEqual(expect.any(String))
    }

    const placement = await call('POST', `/api/v1/cells/${cell}/teams/${team}/containers`, {
      name: `refused${suffix}`,
      image: 'ghcr.io/acme/api:1.2.3',
      ports: [{ name: 'http', containerPort: 8080 }],
      instance: 'basic',
    })
    expect(placement.status).toBe(409)
    expect(placement.body.error.code).toBe('OF_CELL_LOST')

    const workerPlacement = await call('POST', `/api/v1/cells/${cell}/workers`, {
      teamId: team,
      name: `lostworker${suffix}`,
    })
    expect(workerPlacement.status).toBe(409)
    expect(workerPlacement.body.error.code).toBe('OF_CELL_LOST')

    // LOST blocks new placements, but it is not a control-plane freeze lock:
    // the operator can still stop/start or clean up an existing incarnation.
    // Those mutations take effect in the real projection if the cell is
    // deliberately reactivated later.
    const stopped = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/containers/${containerName}/stop`
    )
    expect(stopped.status, JSON.stringify(stopped.body)).toBe(200)
    const started = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/containers/${containerName}/start`
    )
    expect(started.status, JSON.stringify(started.body)).toBe(200)

    const audit = await pool.query(
      `select actor_kind, actor_id, details from plane_audit_events
        where action='cell.declare_lost' and resource_id=$1 and outcome='success'`,
      [cell]
    )
    expect(audit.rows).toHaveLength(1)
    expect(audit.rows[0]).toMatchObject({ actor_kind: 'admin' })
    expect(audit.rows[0].details).toMatchObject({
      reason: 'cell destroyed by host loss',
      expectLastPollBefore: exactObservedFence,
      publicationRevision: declared.body.data.publicationRevision,
    })

    const active = await call('PUT', `/api/v1/cells/${cell}/status`, { status: 'ACTIVE' })
    expect(active.status, JSON.stringify(active.body)).toBe(200)
    expect(active.body.data.publicationRevision).toEqual(expect.any(Number))
    const restoredPublication = await latestPublication(cell)
    expect(Number(restoredPublication.revision)).toBe(active.body.data.publicationRevision)
    expect(restoredPublication.cause).toBe('CELL_STATUS_ACTIVE')
    expect(containerEntries(restoredPublication, containerId)).toHaveLength(1)
    for (const path of internalTenantDataPaths()) {
      const res = await cellGet(path)
      expect(res.status, path).toBe(404)
    }
    const activeInputs = await cellRenderInputs()
    expect(activeInputs.tenants[team].secrets[`ctrsec:${containerId}:API_KEY`]).toBe(
      'lost-cell-secret-value'
    )
    const cleared = await call('GET', `/api/v1/cells/${cell}`)
    expect(cleared.body.data).toMatchObject({
      status: 'ACTIVE',
      lostReason: null,
      lostDeclaredBy: null,
      lostDeclaredAt: null,
    })
    const clearAudit = await pool.query(
      `select actor_kind, actor_id, details from plane_audit_events
        where action='cell.clear_lost' and resource_id=$1 and outcome='success'`,
      [cell]
    )
    expect(clearAudit.rows).toHaveLength(1)
    expect(clearAudit.rows[0]).toMatchObject({ actor_kind: 'admin', actor_id: 'master' })
    expect(clearAudit.rows[0].details).toMatchObject({
      reason: 'cell destroyed by host loss',
      lostDeclaredBy: 'admin:master',
      publicationRevision: active.body.data.publicationRevision,
    })
    expect(clearAudit.rows[0].details.lostDeclaredAt).toEqual(expect.any(String))

    // Reactivating directly into DRAINING still republishes the real
    // projection. Unlike ACTIVE, DRAINING keeps the last declaration metadata
    // as operator diagnosis while new placements remain refused.
    const relost = await call('POST', `/api/v1/cells/${cell}/declare-lost`, {
      expectLastPollBefore: await databaseNow(pool),
      reason: 'second destruction during reactivation test',
    })
    expect(relost.status, JSON.stringify(relost.body)).toBe(200)
    const secondGeneration = await pool.query(
      'select lost_generation from plane_cells where cluster_id=$1',
      [cell]
    )
    expect(Number(secondGeneration.rows[0].lost_generation)).toBe(2)
    const draining = await call('PUT', `/api/v1/cells/${cell}/status`, { status: 'DRAINING' })
    expect(draining.status, JSON.stringify(draining.body)).toBe(200)
    const drainingPublication = await latestPublication(cell)
    expect(drainingPublication.cause).toBe('CELL_STATUS_DRAINING')
    expect(containerEntries(drainingPublication, containerId)).toHaveLength(1)
    const drainingRead = await call('GET', `/api/v1/cells/${cell}`)
    expect(drainingRead.body.data).toMatchObject({
      status: 'DRAINING',
      lostReason: 'second destruction during reactivation test',
    })
    expect(drainingRead.body.data.lostDeclaredBy).toEqual(expect.any(String))
    expect(drainingRead.body.data.lostDeclaredAt).toEqual(expect.any(String))

    // The DRAINING detour must not bypass the clear audit: the metadata is
    // still the operator's loss declaration, so activating the cell records
    // who cleared that declaration even though no fresh publication is needed.
    const reactivated = await call('PUT', `/api/v1/cells/${cell}/status`, { status: 'ACTIVE' })
    expect(reactivated.status, JSON.stringify(reactivated.body)).toBe(200)
    expect(reactivated.body.data.publicationRevision).toBeNull()
    const reactivatedRead = await call('GET', `/api/v1/cells/${cell}`)
    expect(reactivatedRead.body.data).toMatchObject({
      status: 'ACTIVE',
      lostReason: null,
      lostDeclaredBy: null,
      lostDeclaredAt: null,
    })
    const allClearAudit = await pool.query(
      `select details from plane_audit_events
        where action='cell.clear_lost' and resource_id=$1 and outcome='success'
        order by id`,
      [cell]
    )
    expect(allClearAudit.rows).toHaveLength(2)
    expect(allClearAudit.rows[1].details).toMatchObject({
      reason: 'second destruction during reactivation test',
      publicationRevision: null,
    })
    expect(allClearAudit.rows[1].details.lostDeclaredBy).toEqual(expect.any(String))
    expect(allClearAudit.rows[1].details.lostDeclaredAt).toEqual(expect.any(String))
  })
  it('fences delayed drain and readmission across loss and a return to ACTIVE', async () => {
    const id = `guard-${suffix}`
    const base = `/api/v1/cells/${id}`
    expect((await call('POST', '/api/v1/cells', { cellId: id })).status).toBe(201)
    const listed = (await call('GET', '/api/v1/cells')).body.data.cells.find(
      (row: { cellId: string }) => row.cellId === id
    )
    const active = { status: 'ACTIVE', generation: listed.statusGeneration }
    expect(active.generation).toEqual(expect.any(Number))
    const change = (status: string, ifStatus?: { status: string; generation: number }) =>
      call('PUT', base + '/status', { status, ifStatus })
    const lose = async () =>
      expect(
        (
          await call('POST', base + '/declare-lost', {
            expectLastPollBefore: '2026-01-01T00:00:00Z',
            reason: 'guard test',
          })
        ).status
      ).toBe(200)
    await lose()
    const empty = await latestPublication(id)
    const stale = await change('DRAINING', active)
    expect(stale.status).toBe(409)
    expect(stale.body.error.code).toBe('OF_CELL_STATUS_CHANGED')
    expect((await latestPublication(id)).revision).toBe(empty.revision)
    expect((await call('GET', base)).body.data.status).toBe('LOST')
    const restored = await change('ACTIVE')
    expect(restored.status).toBe(200)
    expect((await change('DRAINING', active)).status).toBe(409)
    const generation = restored.body.data.statusGeneration
    expect(generation).toBeGreaterThan(active.generation)
    expect((await change('DRAINING', { status: 'DRAINING', generation })).status).toBe(409)
    const drained = await change('DRAINING', { status: 'ACTIVE', generation })
    expect(drained.status).toBe(200)
    const guard = { status: 'DRAINING', generation: drained.body.data.statusGeneration }
    expect((await change('DRAINING', guard)).body.data.statusGeneration).toBe(guard.generation)
    await lose()
    expect((await change('ACTIVE', guard)).status).toBe(409)
    expect((await call('GET', base)).body.data.status).toBe('LOST')
  })
})
