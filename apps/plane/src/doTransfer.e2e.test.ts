/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Durable Object transfer lifecycle e2e: catalog rows move atomically with
 * their server-minted storage identity while active references and chained
 * lineage fail closed.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { bundleKeyFor, type BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createSecretsCipher } from './secretsCipher.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'do-transfer-e2e-token'
const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')

class MemoryBundles implements BundleStore {
  readonly objects = new Map<string, Uint8Array>()
  async put(key: string, body: Uint8Array) {
    const digest = sha256(body)
    this.objects.set(digest, body)
    return { key: key ?? bundleKeyFor(digest), sha256: digest }
  }
  async get(key: string) {
    const body = this.objects.get(key.slice(key.lastIndexOf('/') + 1))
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
  async has(key: string) {
    return this.objects.has(key.slice(key.lastIndexOf('/') + 1))
  }
}

maybe('durable object transfer lifecycle e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `dot-${suffix}`
  const team = `team-${suffix}`
  const source = 'source'
  const dest = 'dest'
  const third = 'third'
  const sourceId = `${team}:${source}`
  const auth = { authorization: `Bearer ${TOKEN}` }
  const json = { ...auth, 'content-type': 'application/json' }
  const bundle = new TextEncoder().encode('export default { fetch: () => new Response("ok") }')
  const digest = sha256(bundle)

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      secrets: createSecretsCipher('do-transfer-test-secrets-key'),
      signing: resolvePlaneSigningKey('do-transfer-signing-secret-0123456789'),
      activationAckTimeoutMs: 0,
    })
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cell]
    )
    await pool.query(
      'insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2) on conflict (cell_id) do nothing',
      [cell, createHash('sha256').update(TOKEN).digest('hex')]
    )
  })
  afterAll(async () => {
    await pool.end()
  })

  async function call(method: string, path: string, body?: unknown): Promise<any> {
    const res = await app.request(path, {
      method,
      headers: json,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }
  const classes = async (worker: string) =>
    (
      await call(
        'GET',
        `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/durable-object-classes`
      )
    ).body.data.classes
  const migrate = (worker: string, body: unknown) =>
    call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/durable-object-classes/migrations`,
      body
    )
  const createVersion = async (
    worker: string,
    versionId: string,
    bindings: unknown[] = [],
    activate = false
  ) => {
    const created = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/versions`,
      {
        versionId,
        bundleSha256: digest,
        bundleBytes: bundle.byteLength,
        bindings,
      }
    )
    if (created.status !== 201 || !activate) return created
    return call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/versions/${versionId}/activate`,
      {}
    )
  }

  it('moves transfer rows atomically and fails unsafe shapes closed', async () => {
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'DOT' })).status).toBe(201)
    for (const name of [source, dest, third]) {
      expect(
        (await call('POST', `/api/v1/cells/${cell}/workers`, { teamId: team, name })).status
      ).toBe(201)
    }
    expect(
      (
        await app.request(`/api/v1/cells/${cell}/bundles/${digest}`, {
          method: 'PUT',
          headers: auth,
          body: bundle,
        })
      ).status
    ).toBe(201)

    const legacy = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${source}/durable-object-classes`,
      { className: 'LegacyDO', enableSql: false }
    )
    expect(legacy.status).toBe(201)
    const legacyKey = legacy.body.data.uniqueKey
    const path = (worker: string) =>
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/durable-object-classes/migrations`
    const move = { transferredClasses: [{ from: 'LegacyDO', fromScript: source, to: 'MovedDO' }] }
    const preview = await call('POST', path(dest) + '/preview', move)
    expect(preview.status).toBe(200)
    expect(preview.body.data.before).toEqual([
      expect.objectContaining({ workerId: sourceId, uniqueKey: legacyKey }),
    ])
    expect(preview.body.data.after).toEqual([
      expect.objectContaining({ className: 'MovedDO', uniqueKey: legacyKey }),
    ])
    expect(await classes(source)).toHaveLength(1)
    expect((await call('GET', path(dest))).body.data.migrations).toEqual([])
    const guarded = (digest: string) =>
      app.request(path(dest), {
        method: 'POST',
        headers: { ...json, 'x-preview-digest': digest },
        body: JSON.stringify(move),
      })
    expect((await guarded('outdated')).status).toBe(409)
    expect((await guarded(preview.body.data.digest)).status).toBe(200)
    for (const name of [source, dest]) {
      const events = await call('GET', path(name))
      expect(events.body.data.migrations).toEqual([
        expect.objectContaining({
          changes: move,
          workerId: `${team}:${dest}`,
          ackStatus: 'PENDING',
        }),
      ])
    }
    expect(await classes(source)).toEqual([])
    expect(await classes(dest)).toEqual([
      expect.objectContaining({
        className: 'MovedDO',
        uniqueKey: legacyKey,
        enableSql: false,
        transferFromWorkerId: sourceId,
      }),
    ])

    const destBinding = {
      name: 'MOVED_DO',
      type: 'DO',
      resourceId: `${team}:${dest}:MovedDO`,
      permissionRead: true,
      permissionWrite: true,
    }
    expect((await createVersion(dest, `dest-${suffix}`, [destBinding])).status).toBe(201)
    expect(
      (
        await call(
          'POST',
          `/api/v1/cells/${cell}/teams/${team}/workers/${dest}/versions/dest-${suffix}/activate`,
          {}
        )
      ).status
    ).toBe(202)
    expect(
      (await call('POST', `/api/v1/cells/${cell}/publish`, { cause: 'DO_TRANSFER' })).status
    ).toBe(201)
    const desiredRes = await app.request(`/api/internal/clusters/${cell}/of/desired`, {
      headers: auth,
    })
    expect(desiredRes.status).toBe(200)
    const desired = (await desiredRes.json()) as any
    const destServed = desired.payload.tenants
      .flatMap((tenant: any) => tenant.workers)
      .find((worker: any) => worker.workerId === `${team}:${dest}`)
    expect(destServed.durableObjectClasses).toEqual([
      expect.objectContaining({
        className: 'MovedDO',
        enableSql: false,
        fromWorkerId: sourceId,
      }),
    ])
    expect(
      (
        await migrate(third, {
          transferredClasses: [{ from: 'MovedDO', fromScript: dest, to: 'ChainedDO' }],
        })
      ).status
    ).toBe(409)
    expect(
      (
        await migrate(dest, {
          transferredClasses: [{ from: 'MissingDO', fromScript: source, to: 'OtherDO' }],
        })
      ).status
    ).toBe(404)
    expect(
      (await call('DELETE', `/api/v1/cells/${cell}/teams/${team}/workers/${source}`)).status
    ).toBe(409)

    const bound = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${source}/durable-object-classes`,
      { className: 'BoundDO' }
    )
    expect(bound.status).toBe(201)
    const boundKey = bound.body.data.uniqueKey
    const sourceBinding = {
      name: 'BOUND_DO',
      type: 'DO',
      resourceId: `${sourceId}:BoundDO`,
      permissionRead: true,
      permissionWrite: true,
    }
    expect((await createVersion(source, `bound-${suffix}`, [sourceBinding], true)).status).toBe(202)
    expect(
      (
        await migrate(dest, {
          transferredClasses: [{ from: 'BoundDO', fromScript: source, to: 'BoundMovedDO' }],
        })
      ).status
    ).toBe(409)
    expect((await createVersion(source, `unbound-${suffix}`, [], true)).status).toBe(202)
    expect(
      (
        await migrate(dest, {
          transferredClasses: [{ from: 'BoundDO', fromScript: source, to: 'BoundMovedDO' }],
        })
      ).status
    ).toBe(200)
    expect((await classes(dest)).find((row: any) => row.className === 'BoundMovedDO')).toEqual(
      expect.objectContaining({ uniqueKey: boundKey, transferFromWorkerId: sourceId })
    )
    const rollback = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${source}/versions/bound-${suffix}/activate`,
      {}
    )
    expect(rollback.status).toBe(409)

    const direct = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${source}/durable-object-classes`,
      { className: 'DirectDO', enableSql: false }
    )
    expect(direct.status).toBe(201)
    const movedDirect = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${dest}/durable-object-classes`,
      { className: 'DirectDO', transferFromWorkerId: sourceId }
    )
    expect(movedDirect.status).toBe(201)
    expect(movedDirect.body.data).toEqual(
      expect.objectContaining({
        className: 'DirectDO',
        uniqueKey: direct.body.data.uniqueKey,
        enableSql: false,
        transferFromWorkerId: sourceId,
      })
    )
    const repeatDirect = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${dest}/durable-object-classes`,
      { className: 'DirectDO', transferFromWorkerId: sourceId }
    )
    expect(repeatDirect.status).toBe(201)
    expect(repeatDirect.body.data.uniqueKey).toBe(direct.body.data.uniqueKey)
    expect(
      (
        await call(
          'POST',
          `/api/v1/cells/${cell}/teams/${team}/workers/${dest}/durable-object-classes`,
          { className: 'DirectDO', transferFromWorkerId: sourceId, enableSql: true }
        )
      ).status
    ).toBe(409)

    expect(
      (
        await migrate(dest, {
          newSqliteClasses: ['AdditiveDO'],
          transferredClasses: [{ from: 'DirectDO', fromScript: dest, to: 'MixedDO' }],
        })
      ).status
    ).toBe(400)

    const race = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${source}/durable-object-classes`,
      { className: 'RaceDO' }
    )
    expect(race.status).toBe(201)
    const raceBinding = {
      name: 'RACE_DO',
      type: 'DO',
      resourceId: `${sourceId}:RaceDO`,
      permissionRead: true,
      permissionWrite: true,
    }
    expect((await createVersion(source, `race-${suffix}`, [raceBinding])).status).toBe(201)
    const [raceActivation, raceTransfer] = await Promise.all([
      call(
        'POST',
        `/api/v1/cells/${cell}/teams/${team}/workers/${source}/versions/race-${suffix}/activate`,
        {}
      ),
      migrate(third, {
        transferredClasses: [{ from: 'RaceDO', fromScript: source, to: 'RacedDO' }],
      }),
    ])
    expect([
      [200, 409],
      [202, 409],
    ]).toContainEqual([raceActivation.status, raceTransfer.status].sort())
    if (raceTransfer.status === 200) {
      expect((await classes(third)).find((row: any) => row.className === 'RacedDO')).toEqual(
        expect.objectContaining({ uniqueKey: race.body.data.uniqueKey })
      )
    } else {
      expect((await classes(source)).some((row: any) => row.className === 'RaceDO')).toBe(true)
    }

    for (const name of ['del-source', 'del-dest']) {
      expect(
        (await call('POST', `/api/v1/cells/${cell}/workers`, { teamId: team, name })).status
      ).toBe(201)
    }
    const deleteRaceClass = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/del-source/durable-object-classes`,
      { className: 'DeleteRaceDO' }
    )
    expect(deleteRaceClass.status).toBe(201)
    const [deleteWorker, deleteRaceTransfer] = await Promise.all([
      call('DELETE', `/api/v1/cells/${cell}/teams/${team}/workers/del-source`),
      migrate('del-dest', {
        transferredClasses: [
          { from: 'DeleteRaceDO', fromScript: 'del-source', to: 'DeleteRacedDO' },
        ],
      }),
    ])
    expect(
      [deleteWorker.status, deleteRaceTransfer.status].filter((status) => status === 200)
    ).toHaveLength(1)
    if (deleteRaceTransfer.status === 200) {
      expect(deleteWorker.status).toBe(409)
      expect(
        (await classes('del-dest')).find((row: any) => row.className === 'DeleteRacedDO')
      ).toEqual(expect.objectContaining({ uniqueKey: deleteRaceClass.body.data.uniqueKey }))
    } else {
      expect(deleteWorker.status).toBe(200)
      expect([400, 404]).toContain(deleteRaceTransfer.status)
    }
  })

  it('mints signed tombstones for explicit class and worker deletion', async () => {
    for (const name of ['del-class', 'del-worker', 'del-owner', 'del-consumer']) {
      expect(
        (await call('POST', `/api/v1/cells/${cell}/workers`, { teamId: team, name })).status
      ).toBe(201)
    }
    const desired = async () => {
      const res = await app.request(`/api/internal/clusters/${cell}/of/desired`, {
        headers: auth,
      })
      expect(res.status).toBe(200)
      return (await res.json()) as any
    }

    const direct = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/del-class/durable-object-classes`,
      { className: 'DoomedDO' }
    )
    expect(direct.status).toBe(201)
    const directKey = direct.body.data.uniqueKey
    const directDelete = await call(
      'DELETE',
      `/api/v1/cells/${cell}/teams/${team}/workers/del-class/durable-object-classes/DoomedDO`
    )
    expect(directDelete.status).toBe(200)
    expect(directDelete.body.data.revision).toEqual(expect.any(Number))
    let payload = (await desired()).payload
    expect(payload.deletions).toContainEqual(
      expect.objectContaining({
        tenantId: team,
        workerId: `${team}:del-class`,
        classKey: directKey,
        revision: directDelete.body.data.revision,
      })
    )

    expect((await migrate('del-class', { newClasses: ['AdditiveDO'] })).status).toBe(200)
    const additive = (await classes('del-class')).find((row: any) => row.className === 'AdditiveDO')
    expect(additive.uniqueKey).toMatch(/^[0-9a-f]{64}$/)
    expect((await migrate('del-class', { deletedClasses: ['AdditiveDO'] })).status).toBe(200)

    const migrated = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/del-class/durable-object-classes`,
      { className: 'MigratedDO' }
    )
    expect(migrated.status).toBe(201)
    const migratedKey = migrated.body.data.uniqueKey
    const migrationDelete = await migrate('del-class', { deletedClasses: ['MigratedDO'] })
    expect(migrationDelete.status).toBe(200)
    payload = (await desired()).payload
    expect(payload.deletions).toContainEqual(
      expect.objectContaining({
        tenantId: team,
        workerId: `${team}:del-class`,
        classKey: migratedKey,
        revision: migrationDelete.body.data.revision,
      })
    )

    for (const name of ['tomb-src', 'tomb-dst']) {
      expect(
        (await call('POST', `/api/v1/cells/${cell}/workers`, { teamId: team, name })).status
      ).toBe(201)
    }
    const moving = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/tomb-src/durable-object-classes`,
      { className: 'MovingDO' }
    )
    expect(moving.status).toBe(201)
    const movingKey = moving.body.data.uniqueKey
    expect(
      (
        await migrate('tomb-dst', {
          transferredClasses: [{ from: 'MovingDO', fromScript: 'tomb-src', to: 'MovedAwayDO' }],
        })
      ).status
    ).toBe(200)
    const movedDelete = await call(
      'DELETE',
      `/api/v1/cells/${cell}/teams/${team}/workers/tomb-dst/durable-object-classes/MovedAwayDO`
    )
    expect(movedDelete.status).toBe(200)
    payload = (await desired()).payload
    for (const worker of ['tomb-src', 'tomb-dst']) {
      expect(payload.deletions).toContainEqual(
        expect.objectContaining({
          tenantId: team,
          workerId: `${team}:${worker}`,
          classKey: movingKey,
          revision: movedDelete.body.data.revision,
        })
      )
    }

    for (const name of ['tomb-wsrc', 'tomb-wdst']) {
      expect(
        (await call('POST', `/api/v1/cells/${cell}/workers`, { teamId: team, name })).status
      ).toBe(201)
    }
    const workerMoving = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/tomb-wsrc/durable-object-classes`,
      { className: 'WorkerMovingDO' }
    )
    expect(workerMoving.status).toBe(201)
    const workerMovingKey = workerMoving.body.data.uniqueKey
    expect(
      (
        await migrate('tomb-wdst', {
          transferredClasses: [
            { from: 'WorkerMovingDO', fromScript: 'tomb-wsrc', to: 'WorkerMovedDO' },
          ],
        })
      ).status
    ).toBe(200)
    const transferredWorkerDelete = await call(
      'DELETE',
      `/api/v1/cells/${cell}/teams/${team}/workers/tomb-wdst`
    )
    expect(transferredWorkerDelete.status).toBe(200)
    payload = (await desired()).payload
    for (const worker of ['tomb-wsrc', 'tomb-wdst']) {
      expect(payload.deletions).toContainEqual(
        expect.objectContaining({
          tenantId: team,
          workerId: `${team}:${worker}`,
          classKey: workerMovingKey,
          revision: transferredWorkerDelete.body.data.revision,
        })
      )
    }

    const owned = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/del-worker/durable-object-classes`,
      { className: 'OwnedDO' }
    )
    expect(owned.status).toBe(201)
    const ownedKey = owned.body.data.uniqueKey
    const workerDelete = await call(
      'DELETE',
      `/api/v1/cells/${cell}/teams/${team}/workers/del-worker`
    )
    expect(workerDelete.status).toBe(200)
    payload = (await desired()).payload
    expect(payload.deletions).toContainEqual(
      expect.objectContaining({
        tenantId: team,
        workerId: `${team}:del-worker`,
        classKey: ownedKey,
        revision: workerDelete.body.data.revision,
      })
    )
    expect(
      payload.deletions.find((d: any) => d.workerId === `${team}:del-worker` && !d.classKey)
    ).toBeFalsy()
    expect(
      (await call('POST', `/api/v1/cells/${cell}/workers`, { teamId: team, name: 'del-worker' }))
        .status
    ).toBe(201)
    const recreated = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/del-worker/durable-object-classes`,
      { className: 'OwnedDO' }
    )
    expect(recreated.status).toBe(201)
    expect(recreated.body.data.uniqueKey).not.toBe(ownedKey)
    payload = (await desired()).payload
    expect(
      payload.deletions.some(
        (d: any) =>
          d.workerId === `${team}:del-worker` && d.classKey === recreated.body.data.uniqueKey
      )
    ).toBe(false)

    const shared = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/del-owner/durable-object-classes`,
      { className: 'SharedDO' }
    )
    expect(shared.status).toBe(201)
    expect((await createVersion('del-owner', `owner-${suffix}`, [], true)).status).toBe(202)
    const consumerBinding = {
      name: 'SHARED_DO',
      type: 'DO',
      resourceId: `${team}:del-owner:SharedDO`,
      permissionRead: true,
      permissionWrite: true,
    }
    const consumerCreated = await createVersion(
      'del-consumer',
      `consumer-${suffix}`,
      [consumerBinding],
      true
    )
    expect(consumerCreated.status, JSON.stringify(consumerCreated.body)).toBe(202)
    expect(
      (
        await call(
          'DELETE',
          `/api/v1/cells/${cell}/teams/${team}/workers/del-owner/durable-object-classes/SharedDO`
        )
      ).status
    ).toBe(409)
    expect(
      (await call('DELETE', `/api/v1/cells/${cell}/teams/${team}/workers/del-owner`)).status
    ).toBe(409)

    const consumerUnbound = await createVersion(
      'del-consumer',
      `consumer-unbound-${suffix}`,
      [],
      true
    )
    expect(consumerUnbound.status, JSON.stringify(consumerUnbound.body)).toBe(202)
    expect(
      (
        await call(
          'DELETE',
          `/api/v1/cells/${cell}/teams/${team}/workers/del-owner/durable-object-classes/SharedDO`
        )
      ).status
    ).toBe(200)
    expect(
      (await call('DELETE', `/api/v1/cells/${cell}/teams/${team}/workers/del-owner`)).status
    ).toBe(200)
    expect(
      (
        await call(
          'POST',
          `/api/v1/cells/${cell}/teams/${team}/workers/del-consumer/versions/consumer-${suffix}/activate`,
          {}
        )
      ).status
    ).toBe(409)

    for (const name of ['race-owner', 'race-consumer']) {
      expect(
        (await call('POST', `/api/v1/cells/${cell}/workers`, { teamId: team, name })).status
      ).toBe(201)
    }
    expect(
      (
        await call(
          'POST',
          `/api/v1/cells/${cell}/teams/${team}/workers/race-owner/durable-object-classes`,
          { className: 'RaceDO' }
        )
      ).status
    ).toBe(201)
    expect((await createVersion('race-owner', `race-owner-${suffix}`, [], true)).status).toBe(202)
    const raceBinding = {
      name: 'RACE_DO',
      type: 'DO',
      resourceId: `${team}:race-owner:RaceDO`,
      permissionRead: true,
      permissionWrite: true,
    }
    const raceCreated = await createVersion('race-consumer', `race-consumer-${suffix}`, [
      raceBinding,
    ])
    expect(raceCreated.status, JSON.stringify(raceCreated.body)).toBe(201)
    const [raceActivate, raceDelete] = await Promise.all([
      call(
        'POST',
        `/api/v1/cells/${cell}/teams/${team}/workers/race-consumer/versions/race-consumer-${suffix}/activate`,
        {}
      ),
      call('DELETE', `/api/v1/cells/${cell}/teams/${team}/workers/race-owner`),
    ])
    expect(
      [raceActivate, raceDelete].filter((result) => result.status === 200 || result.status === 202),
      JSON.stringify({ activate: raceActivate, delete: raceDelete })
    ).toHaveLength(1)
  })
})
